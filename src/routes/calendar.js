'use strict';
/**
 * Kalender (/kalender):
 *  - månedsvisning med alle hendelser (møter, treninger, stevner, kurs, frister, egne hendelser og Outlook)
 *  - egne hendelser som i Google Kalender, med ansvarlige som får e-post (ved ny/endret/avlyst, og 3 uker og 1 uke før)
 *  - /kalender/outlook: abonnér på Outlook-kalendere (publisert ICS-lenke); hentes hver time
 */
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { monthGrid, eventsBetween, addDays, TYPES, googleCalendarUrl } = require('../calendar');
const { int, str, today, asArray } = require('../helpers');
const { logActivity, tx } = require('../db');
const { baseUrl } = require('./auth');
const ev = require('../events');

const router = express.Router();
router.use(requireLogin);

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const now = today();
  let year = int(req.query.ar) || Number(now.slice(0, 4));
  let month = int(req.query.mnd) || Number(now.slice(5, 7));
  if (month < 1 || month > 12) month = Number(now.slice(5, 7));
  const selected = asArray(req.query.vis).filter((t) => TYPES[t]);
  const types = selected.length ? selected : null;
  const weeks = monthGrid(db, year, month, { types });
  const prev = month === 1 ? { ar: year - 1, mnd: 12 } : { ar: year, mnd: month - 1 };
  const next = month === 12 ? { ar: year + 1, mnd: 1 } : { ar: year, mnd: month + 1 };
  const upcoming = eventsBetween(db, now, addDays(now, 60), { types }).slice(0, 40);
  const feeds = db.prepare('SELECT id, name, last_sync_at, last_error FROM calendar_feeds WHERE active = 1 ORDER BY name').all();
  res.render('calendar', { title: 'Kalender', weeks, year, month, prev, next, now, TYPES, selected, upcoming, feeds });
});

// ---- Egne hendelser -------------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const users = (db) => db.prepare("SELECT id, name, email FROM users WHERE active = 1 AND role != 'valg' ORDER BY name").all();

function fromBody(body) {
  const allDay = body.all_day === '1';
  const sd = str(body.start_date); const st = str(body.start_time);
  const ed = str(body.end_date) || sd; const et = str(body.end_time);
  const e = {
    title: str(body.title), all_day: allDay ? 1 : 0, location: str(body.location), description: str(body.description),
    meet_url: str(body.meet_url), start_date: sd, start_time: st, end_date: str(body.end_date), end_time: et,
  };
  let error = null;
  if (!e.title) error = 'Hendelsen må ha en tittel.';
  else if (!DATE.test(sd || '')) error = 'Velg dato.';
  else if (!allDay && !TIME.test(st || '')) error = 'Velg klokkeslett, eller kryss av for «Hele dagen».';
  else if (ed && !DATE.test(ed)) error = 'Ugyldig sluttdato.';
  else if (!allDay && et && !TIME.test(et)) error = 'Ugyldig sluttid.';
  else if (e.meet_url && !/^https:\/\/\S+$/.test(e.meet_url)) error = 'Lenken til videomøtet må begynne med https://.';
  e.starts_at = allDay ? sd : `${sd}T${st}`;
  e.ends_at = allDay ? (ed && ed !== sd ? ed : null) : (et ? `${ed}T${et}` : null);
  if (!error && e.ends_at && e.ends_at < e.starts_at) error = 'Slutt kan ikke være før start.';
  e.people = asArray(body.people).map(int).filter(Boolean);
  return { e, error };
}

const formView = (e) => ({
  ...e,
  start_date: e.start_date ?? (e.starts_at || '').slice(0, 10),
  start_time: e.start_time ?? (e.all_day ? '' : (e.starts_at || '').slice(11, 16)),
  end_date: e.end_date ?? (e.ends_at || '').slice(0, 10),
  end_time: e.end_time ?? (e.all_day ? '' : (e.ends_at || '').slice(11, 16)),
});

function renderForm(req, res, e, error, status = 200) {
  res.status(status).render('calendar-event-form', { title: e.id ? `Rediger ${e.title}` : 'Ny hendelse', e: formView(e), users: users(req.ctx.db), error });
}

/** Lagrer ansvarlige; returnerer { added, kept } (brukerobjekter). Bare aktive brukere kan settes. */
function savePeople(db, eventId, ids) {
  const valid = new Set(users(db).map((u) => u.id));
  const before = new Set(db.prepare('SELECT user_id FROM calendar_event_people WHERE event_id = ?').all(eventId).map((r) => r.user_id));
  db.prepare('DELETE FROM calendar_event_people WHERE event_id = ?').run(eventId);
  const ins = db.prepare('INSERT OR IGNORE INTO calendar_event_people (event_id, user_id) VALUES (?, ?)');
  for (const id of ids) if (valid.has(id)) ins.run(eventId, id);
  const now = ev.people(db, eventId);
  return { added: now.filter((p) => !before.has(p.id)), kept: now.filter((p) => before.has(p.id)), all: now };
}

/** Sender e-post og legger en melding i flash. Feil i e-posten stopper ikke lagringen. */
async function mail(req, event, to, kind) {
  if (!to.length) return;
  try {
    const sent = await ev.notify({ db: req.ctx.db, mailer: req.ctx.mailer, baseUrl: baseUrl(req), event, to, kind });
    if (sent.length) req.flash('ok', `E-post er sendt til ${sent.map((p) => p.name).join(', ')}.`);
  } catch (err) {
    req.flash('warn', `Hendelsen er lagret, men e-posten kunne ikke sendes: ${err.message}`);
  }
}

router.get('/ny', requireRole('styre'), (req, res) => {
  const d = DATE.test(req.query.dato || '') ? req.query.dato : today();
  renderForm(req, res, { start_date: d, start_time: '18:00', end_date: d, end_time: '19:00', people: [req.user.id] });
});

router.post('/ny', requireRole('styre'), async (req, res) => {
  const { db } = req.ctx;
  const { e, error } = fromBody(req.body);
  if (error) return renderForm(req, res, e, error, 400);
  const { id, people } = tx(db, () => {
    const newId = Number(db.prepare(`INSERT INTO calendar_events (title, starts_at, ends_at, all_day, location, description, meet_url, created_by)
                                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(e.title, e.starts_at, e.ends_at, e.all_day, e.location, e.description, e.meet_url, req.user.id).lastInsertRowid);
    return { id: newId, people: savePeople(db, newId, e.people) };
  });
  logActivity(db, req.user.id, 'hendelse-ny', `${e.title} ${e.starts_at}`);
  req.flash('ok', `«${e.title}» er lagt i kalenderen.`);
  if (req.body.notify === '1') await mail(req, load(db, id), people.all, 'ny');
  res.redirect(`/kalender/hendelse/${id}`);
});

const load = (db, id) => db.prepare('SELECT e.*, u.name AS created_name FROM calendar_events e LEFT JOIN users u ON u.id = e.created_by WHERE e.id = ?').get(id);

function find(req, res) {
  const e = load(req.ctx.db, int(req.params.id));
  if (!e) res.status(404).render('error', { title: 'Fant ikke hendelsen', message: 'Hendelsen finnes ikke, eller er slettet.' });
  return e;
}

router.get('/hendelse/:id', (req, res) => {
  const e = find(req, res); if (!e) return;
  const who = ev.people(req.ctx.db, e.id);
  const startsAt = e.all_day ? `${e.starts_at.slice(0, 10)}T09:00` : e.starts_at;
  const gcal = googleCalendarUrl({ title: e.title, startsAt, endsAt: e.all_day ? null : e.ends_at, location: e.location, details: e.description, guests: who.map((p) => p.email).filter(Boolean) });
  const sent = req.ctx.db.prepare('SELECT * FROM calendar_event_reminders_sent WHERE event_id = ? ORDER BY sent_at').all(e.id);
  res.render('calendar-event', { title: e.title, e, who, when: ev.whenText(e), gcal, sent });
});

router.get('/hendelse/:id/hendelse.ics', (req, res) => {
  const e = find(req, res); if (!e) return;
  const { meetingIcs } = require('../calendar');
  const startsAt = e.all_day ? `${e.starts_at.slice(0, 10)}T00:00` : e.starts_at;
  const endsAt = e.all_day ? `${addDays((e.ends_at || e.starts_at).slice(0, 10), 1)}T00:00` : e.ends_at;
  res.type('text/calendar').attachment('hendelse.ics')
    .send(meetingIcs({ uid: `hendelse-${e.id}@styreappen`, title: e.title, startsAt, endsAt, location: e.location, details: e.description }));
});

router.get('/hendelse/:id/rediger', requireRole('styre'), (req, res) => {
  const e = find(req, res); if (!e) return;
  renderForm(req, res, { ...e, people: ev.people(req.ctx.db, e.id).map((p) => p.id) });
});

router.post('/hendelse/:id/rediger', requireRole('styre'), async (req, res) => {
  const { db } = req.ctx;
  const old = find(req, res); if (!old) return;
  const { e, error } = fromBody(req.body);
  if (error) return renderForm(req, res, { ...e, id: old.id }, error, 400);
  const people = tx(db, () => {
    db.prepare(`UPDATE calendar_events SET title = ?, starts_at = ?, ends_at = ?, all_day = ?, location = ?, description = ?, meet_url = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(e.title, e.starts_at, e.ends_at, e.all_day, e.location, e.description, e.meet_url, old.id);
    // Ny dato: påminnelsene sendes på nytt for den nye datoen
    if (old.starts_at.slice(0, 10) !== e.starts_at.slice(0, 10)) db.prepare('DELETE FROM calendar_event_reminders_sent WHERE event_id = ?').run(old.id);
    return savePeople(db, old.id, e.people);
  });
  logActivity(db, req.user.id, 'hendelse-endret', `${e.title} ${e.starts_at}`);
  req.flash('ok', 'Hendelsen er lagret.');
  if (req.body.notify === '1') {
    const fresh = load(db, old.id);
    const changed = ['title', 'starts_at', 'ends_at', 'all_day', 'location', 'meet_url', 'description'].some((k) => String(old[k] ?? '') !== String(fresh[k] ?? ''));
    await mail(req, fresh, people.added, 'ny');
    if (changed) await mail(req, fresh, people.kept, 'endret');
  }
  res.redirect(`/kalender/hendelse/${old.id}`);
});

router.post('/hendelse/:id/slett', requireRole('styre'), async (req, res) => {
  const { db } = req.ctx;
  const e = find(req, res); if (!e) return;
  const who = ev.people(db, e.id);
  db.prepare('DELETE FROM calendar_events WHERE id = ?').run(e.id);
  logActivity(db, req.user.id, 'hendelse-slettet', `${e.title} ${e.starts_at}`);
  req.flash('ok', `«${e.title}» er fjernet fra kalenderen.`);
  if (req.body.notify === '1' && e.starts_at.slice(0, 10) >= today()) await mail(req, e, who, 'avlyst');
  res.redirect('/kalender');
});

// ---- Abonnement: appens kalender i Google, Outlook og på telefonen -------------------------

function icsToken(db, renew = false) {
  const { getSetting, setSetting } = require('../db');
  let t = getSetting(db, 'calendar_ics_token', '');
  if (!t || renew) { t = require('node:crypto').randomBytes(24).toString('base64url'); setSetting(db, 'calendar_ics_token', t); }
  return t;
}

router.get('/abonner', (req, res) => {
  const { db, org } = req.ctx;
  const base = baseUrl(req).replace(/\/$/, '');
  const url = `${base}/ics/${org.id}/${icsToken(db)}.ics`;
  res.render('calendar-subscribe', {
    title: 'Kalenderen i Google, Outlook og på telefonen', url,
    webcal: url.replace(/^https?:/, 'webcal:'),
    google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(url.replace(/^https?:/, 'webcal:'))}`,
  });
});

router.post('/abonner/ny-lenke', requireRole('admin'), (req, res) => {
  icsToken(req.ctx.db, true);
  logActivity(req.ctx.db, req.user.id, 'kalender-lenke-fornyet', 'Ny abonnementslenke for kalenderen');
  req.flash('ok', 'Ny lenke er laget. Den gamle virker ikke lenger – alle må abonnere på nytt.');
  res.redirect('/kalender/abonner');
});

// ---- Hendelser fra Outlook ------------------------------------------------------------

router.get('/ekstern/:id', (req, res) => {
  const e = req.ctx.db.prepare('SELECT e.*, f.name AS feed FROM calendar_feed_events e JOIN calendar_feeds f ON f.id = e.feed_id WHERE e.id = ?').get(int(req.params.id));
  if (!e) return res.status(404).render('error', { title: 'Fant ikke hendelsen', message: 'Hendelsen finnes ikke lenger i Outlook-kalenderen.' });
  res.render('calendar-external', { title: e.title, e });
});

router.get('/outlook', requireRole('admin'), (req, res) => {
  const feeds = req.ctx.db.prepare('SELECT * FROM calendar_feeds ORDER BY name').all();
  res.render('calendar-feeds', { title: 'Kalendere fra Outlook', feeds });
});

router.post('/outlook', requireRole('admin'), async (req, res) => {
  const { db } = req.ctx;
  const name = str(req.body.name) || 'Outlook';
  const url = ev.normalizeUrl(req.body.url);
  if (!url) { req.flash('error', 'Lim inn ICS-lenken fra Outlook (den begynner med https:// og slutter ofte på .ics).'); return res.redirect('/kalender/outlook'); }
  const id = Number(db.prepare('INSERT INTO calendar_feeds (name, url, created_by) VALUES (?, ?, ?)').run(name, url, req.user.id).lastInsertRowid);
  const r = await ev.syncFeed(db, db.prepare('SELECT * FROM calendar_feeds WHERE id = ?').get(id));
  logActivity(db, req.user.id, 'kalender-abonnement', name);
  if (r.ok) req.flash('ok', `«${name}» er lagt til med ${r.count} hendelser. Kalenderen hentes på nytt hver time.`);
  else req.flash('warn', `«${name}» er lagt til, men kunne ikke hentes: ${r.error}`);
  res.redirect('/kalender/outlook');
});

router.post('/outlook/:id/hent', requireRole('styre'), async (req, res) => {
  const { db } = req.ctx;
  const f = db.prepare('SELECT * FROM calendar_feeds WHERE id = ?').get(int(req.params.id));
  if (f) {
    const r = await ev.syncFeed(db, f);
    req.flash(r.ok ? 'ok' : 'warn', r.ok ? `«${f.name}» er oppdatert (${r.count} hendelser).` : `«${f.name}» kunne ikke hentes: ${r.error}`);
  }
  res.redirect(req.body.back === 'kalender' ? '/kalender' : '/kalender/outlook');
});

router.post('/outlook/:id', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const f = db.prepare('SELECT * FROM calendar_feeds WHERE id = ?').get(int(req.params.id));
  if (f) {
    db.prepare('UPDATE calendar_feeds SET name = ?, active = ? WHERE id = ?').run(str(req.body.name) || f.name, req.body.active === '1' ? 1 : 0, f.id);
    req.flash('ok', 'Lagret.');
  }
  res.redirect('/kalender/outlook');
});

router.post('/outlook/:id/slett', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const f = db.prepare('SELECT * FROM calendar_feeds WHERE id = ?').get(int(req.params.id));
  if (f) {
    db.prepare('DELETE FROM calendar_feeds WHERE id = ?').run(f.id);
    logActivity(db, req.user.id, 'kalender-abonnement-slettet', f.name);
    req.flash('ok', `«${f.name}» er fjernet. Hendelsene derfra vises ikke lenger.`);
  }
  res.redirect('/kalender/outlook');
});

module.exports = router;
