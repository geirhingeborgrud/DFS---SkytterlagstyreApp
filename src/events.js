'use strict';
/**
 * Kalender: egne hendelser med ansvarlige, og hendelser hentet fra Outlook (eller Google/Apple) via publisert ICS-lenke.
 *
 * Ansvarlige får e-post når de settes på en hendelse eller hendelsen endres/avlyses, og påminnelse
 * 3 uker og 1 uke før – samme regel som for faste oppgaver i årshjulet.
 */
const dns = require('node:dns').promises;
const net = require('node:net');
const { getSetting, logActivity } = require('./db');
const { fmtDate, today } = require('./helpers');
const { addDays, meetingIcs } = require('./calendar');
const { parseIcs } = require('./ics');

const REMIND_DAYS = { '3u': 21, '1u': 7 };
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const WINDOW = { back: 90, ahead: 400 }; // dager bakover og framover som hentes fra abonnerte kalendere

// ---- Egne hendelser -------------------------------------------------------------------

const startDate = (e) => e.starts_at.slice(0, 10);
const startTime = (e) => (e.all_day ? null : e.starts_at.slice(11, 16) || null);

function people(db, eventId) {
  return db.prepare(`SELECT u.id, u.name, u.email FROM calendar_event_people p JOIN users u ON u.id = p.user_id
                     WHERE p.event_id = ? AND u.active = 1 ORDER BY u.name`).all(eventId);
}

function whenText(e) {
  const end = e.ends_at;
  if (e.all_day) return end && end.slice(0, 10) !== startDate(e) ? `${fmtDate(startDate(e))}–${fmtDate(end.slice(0, 10))} (hele dagen)` : `${fmtDate(startDate(e))} (hele dagen)`;
  const t = `${fmtDate(startDate(e))} kl. ${startTime(e)}`;
  if (!end) return t;
  return end.slice(0, 10) === startDate(e) ? `${t}–${end.slice(11, 16)}` : `${t} – ${fmtDate(end.slice(0, 10))} kl. ${end.slice(11, 16)}`;
}

/** .ics-vedlegg til e-posten, så hendelsen kan legges rett i Outlook/Google/Apple. */
function icsFor(e, to, baseUrl) {
  const startsAt = e.all_day ? `${startDate(e)}T00:00` : e.starts_at;
  const endsAt = e.all_day ? `${addDays((e.ends_at || e.starts_at).slice(0, 10), 1)}T00:00` : e.ends_at;
  return meetingIcs({ uid: `hendelse-${e.id}@styreappen`, title: e.title, startsAt, endsAt, location: e.location,
    details: e.description, url: baseUrl ? `${baseUrl}/kalender/hendelse/${e.id}` : null, attendees: to.filter((p) => p.email) });
}

/**
 * E-post til ansvarlige. kind: 'ny' (satt som ansvarlig), 'endret', 'avlyst' eller '3u'/'1u' (påminnelse).
 * Returnerer mottakerne som fikk e-post.
 */
async function notify({ db, mailer, baseUrl, event, to, kind }) {
  const recipients = to.filter((p) => p.email);
  if (!recipients.length || !mailer) return [];
  const club = getSetting(db, 'club_name', 'Foreningen');
  const base = (baseUrl || '').replace(/\/$/, '');
  const left = Math.round((Date.parse(`${startDate(event)}T12:00:00Z`) - Date.parse(`${today()}T12:00:00Z`)) / 86400000);
  const intro = {
    ny: 'Du er satt som ansvarlig for en hendelse i kalenderen:',
    endret: 'En hendelse du er ansvarlig for, er endret:',
    avlyst: 'En hendelse du var ansvarlig for, er avlyst og fjernet fra kalenderen:',
    '3u': `Påminnelse: hendelsen du er ansvarlig for, er om ${left} dager.`,
    '1u': `Påminnelse: hendelsen du er ansvarlig for, er ${left === 0 ? 'i dag' : left === 1 ? 'i morgen' : `om ${left} dager`}.`,
  }[kind];
  const text = [
    'Hei!', '', intro, '',
    `  ${event.title}`,
    `  Når: ${whenText(event)}`,
    event.location ? `  Hvor: ${event.location}` : null,
    event.meet_url ? `  Videomøte: ${event.meet_url}` : null,
    event.description ? `\n${event.description}` : null,
    '',
    `Ansvarlige: ${to.map((p) => p.name).join(', ')}`,
    kind !== 'avlyst' && base ? `Åpne i styreappen: ${base}/kalender/hendelse/${event.id}` : null,
    '',
    kind === 'avlyst' ? null : 'Du får påminnelse på e-post 3 uker og 1 uke før. Kalenderfilen i vedlegget kan legges rett i Outlook, Google eller Apple Kalender.',
    '',
    `Hilsen styreappen for ${club}`,
  ].filter((l) => l !== null).join('\n');
  const subject = `${club}: ${{ ny: 'Ny hendelse', endret: 'Endret', avlyst: 'Avlyst', '3u': 'Påminnelse', '1u': 'Påminnelse' }[kind]} – ${event.title} (${fmtDate(startDate(event))})`;
  const attachments = kind === 'avlyst' ? [] : [{ filename: 'hendelse.ics', content: icsFor(event, to, base), contentType: 'text/calendar; charset=utf-8' }];
  await mailer.send({ to: recipients.map((p) => p.email), subject, text, attachments });
  return recipients;
}

/** Påminnelser 3 uker og 1 uke før egne hendelser med ansvarlige. Kjøres hver time av serveren. */
async function runReminders({ db, mailer, baseUrl, now = today() }) {
  let sent = 0;
  const rows = db.prepare(`SELECT e.* FROM calendar_events e WHERE substr(e.starts_at, 1, 10) BETWEEN ? AND ?
                           AND EXISTS (SELECT 1 FROM calendar_event_people p WHERE p.event_id = e.id)`).all(now, addDays(now, REMIND_DAYS['3u']));
  for (const e of rows) {
    const left = Math.round((Date.parse(`${startDate(e)}T12:00:00Z`) - Date.parse(`${now}T12:00:00Z`)) / 86400000);
    const kind = left > REMIND_DAYS['1u'] ? '3u' : '1u';
    // Hendelser lagt inn kort tid før: ingen 3-ukerspåminnelse etter at 1-ukesgrensen er passert
    if (db.prepare('SELECT 1 FROM calendar_event_reminders_sent WHERE event_id = ? AND start_date = ? AND kind = ?').get(e.id, startDate(e), kind)) continue;
    const to = people(db, e.id);
    try {
      await notify({ db, mailer, baseUrl, event: e, to, kind });
    } catch (err) {
      logActivity(db, null, 'hendelse-paminnelse-feilet', `${e.title}: ${err.message}`);
      continue;
    }
    db.prepare('INSERT OR IGNORE INTO calendar_event_reminders_sent (event_id, start_date, kind, recipients) VALUES (?, ?, ?, ?)')
      .run(e.id, startDate(e), kind, to.map((p) => p.name).join(', '));
    logActivity(db, null, 'hendelse-paminnelse', `${kind === '3u' ? '3 uker' : '1 uke'} før ${fmtDate(startDate(e))}: ${e.title} → ${to.map((p) => p.name).join(', ')}`);
    sent++;
  }
  return sent;
}

// ---- Abonnerte kalendere (Outlook m.fl.) ------------------------------------------------

/** Godtar https og webcal. Outlook: Innstillinger → Kalender → Delte kalendere → Publiser en kalender → ICS-lenken. */
function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:\/\//i, 'https://');
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return u.toString();
}

function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

/** Henter teksten i ICS-lenken. Bare offentlige adresser (ikke interne nett), maks 5 MB, 20 sekunder. */
async function fetchIcs(url) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:') throw new Error('Lenken må bruke https.');
    const addrs = await dns.lookup(u.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => privateAddress(a.address))) throw new Error('Adressen peker til et internt nett og kan ikke brukes.');
    const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'text/calendar, */*' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = new URL(res.headers.get('location'), current).toString(); continue; }
    if (!res.ok) throw new Error(`Kalenderen svarte med feil ${res.status}. Sjekk at kalenderen fortsatt er publisert.`);
    const reader = res.body.getReader();
    const chunks = []; let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) { reader.cancel(); throw new Error('Kalenderen er for stor (over 5 MB).'); }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  throw new Error('For mange videresendinger.');
}

const hooks = { fetchIcs }; // kan byttes ut i tester

/** Henter én abonnert kalender og erstatter hendelsene fra den. */
async function syncFeed(db, feed, { now = today() } = {}) {
  try {
    const text = await hooks.fetchIcs(feed.url);
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('Lenken ga ikke en kalender (ICS). Bruk ICS-lenken, ikke HTML-lenken.');
    const evs = parseIcs(text, { from: addDays(now, -WINDOW.back), to: addDays(now, WINDOW.ahead) });
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM calendar_feed_events WHERE feed_id = ?').run(feed.id);
      const ins = db.prepare(`INSERT INTO calendar_feed_events (feed_id, uid, title, date, time, end_date, end_time, all_day, location, description)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const e of evs) ins.run(feed.id, e.uid, e.title.slice(0, 300), e.date, e.time, e.endDate, e.endTime, e.allDay ? 1 : 0, e.location, e.description);
      db.prepare("UPDATE calendar_feeds SET last_sync_at = datetime('now'), last_error = NULL, event_count = ? WHERE id = ?").run(evs.length, feed.id);
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    return { ok: true, count: evs.length };
  } catch (err) {
    const msg = err.name === 'TimeoutError' ? 'Kalenderen svarte ikke i tide.' : err.message;
    db.prepare("UPDATE calendar_feeds SET last_sync_at = datetime('now'), last_error = ? WHERE id = ?").run(msg, feed.id);
    return { ok: false, error: msg };
  }
}

async function syncAll(db) {
  for (const f of db.prepare('SELECT * FROM calendar_feeds WHERE active = 1').all()) await syncFeed(db, f);
}

module.exports = { people, notify, runReminders, whenText, normalizeUrl, privateAddress, syncFeed, syncAll, hooks, REMIND_DAYS, startDate };
