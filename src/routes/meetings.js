'use strict';
const express = require('express');
const { tx, logActivity, ensureSubfolder } = require('../db');
const { requireLogin, requireRole } = require('../auth');
const { hasLevel, visibleDocuments } = require('../permissions');
const { str, int, today, asArray, caseNo } = require('../helpers');
const { googleCalendarUrl, meetingIcs, attendeeList } = require('../calendar');
const { baseUrl } = require('./auth');
const tpl = require('../meeting-template');
const hl = require('../highlights');

const STATUSES = ['planlagt', 'gjennomfort', 'avlyst'];
const MEET_RE = /^https:\/\/meet\.google\.com\/[a-z0-9-]+(\?.*)?$/i;

/**
 * Møtemodul. Brukes både for styremøter (/moter) og årsmøter (/arsmoter).
 * Hvert møte får en egen dokumentmappe: «Styremøter/2026-11-20 Styremøte» eller «Årsmøter/Årsmøte 2027».
 */
module.exports = function meetingsRouter(type) {
  const router = express.Router();
  router.use(requireLogin);

  const base = type === 'arsmote' ? '/arsmoter' : '/moter';
  const cfg = type === 'arsmote'
    ? { list: 'Årsmøter', one: 'Årsmøte', defaultTitle: 'Årsmøte', parentKey: 'arsmoter' }
    : { list: 'Styremøter', one: 'Styremøte', defaultTitle: 'Styremøte', parentKey: 'styremoter' };

  function folderName(m) {
    return type === 'arsmote' ? `${m.title} ${m.starts_at.slice(0, 4)}`.replace(/(\d{4}) \1$/, '$1') : `${m.starts_at.slice(0, 10)} ${m.title}`;
  }

  function loadMeeting(req, res) {
    const m = req.ctx.db.prepare('SELECT * FROM meetings WHERE id = ? AND type = ?').get(int(req.params.id), type);
    if (!m) res.status(404).render('error', { title: 'Ikke funnet', message: 'Møtet finnes ikke.' });
    return m;
  }

  function meetingData(db, user, m) {
    const items = db.prepare('SELECT * FROM meeting_items WHERE meeting_id = ? ORDER BY sort, number').all(m.id);
    const linked = db.prepare(`SELECT d.* FROM documents d JOIN meeting_documents md ON md.document_id = d.id
                               WHERE md.meeting_id = ? ORDER BY d.title`).all(m.id);
    const inFolder = m.folder_id ? db.prepare('SELECT * FROM documents WHERE folder_id = ? ORDER BY title').all(m.folder_id) : [];
    const seen = new Set();
    const all = [...inFolder, ...linked].filter((d) => (seen.has(d.id) ? false : seen.add(d.id)));
    const docs = all.filter((d) => hasLevel(db, user, d, 'read')).map((d) => ({ ...d, inFolder: d.folder_id === m.folder_id }));
    const hiddenDocs = all.length - docs.length;
    const tasks = db.prepare(`SELECT t.*, u.name AS assignee_name FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
                              WHERE t.meeting_id = ? ORDER BY t.due_date`).all(m.id);
    const attendees = attendeeList(db, m.id);
    const people = tpl.participants(db, m.id);
    const auto = tpl.autoContent(db, m);
    // Frister og avtalepunkter på forsiden, per sak
    const hlByItem = {};
    for (const h of db.prepare(`SELECT h.* FROM highlights h JOIN meeting_items i ON i.id = h.source_id
                                WHERE h.source_type = 'sak' AND i.meeting_id = ? ORDER BY h.done_at IS NOT NULL, h.due_date IS NULL, h.due_date, h.id`).all(m.id)) {
      (hlByItem[h.source_id] ||= []).push(h);
    }
    return { items, docs, hiddenDocs, tasks, attendees, people, auto, hlByItem };
  }

  function calendarDetails(req, m, items) {
    const lines = [];
    if (m.meet_url) lines.push(`Google Meet: ${m.meet_url}`, '');
    if (items.length) lines.push('Saksliste:', ...items.map((it) => `Sak ${caseNo(it)} ${it.title}`), '');
    lines.push(`Sakspapirer: ${baseUrl(req)}${base}/${m.id}`);
    return lines.join('\n');
  }

  router.get('/', (req, res) => {
    const { db } = req.ctx;
    const now = today();
    const upcoming = db.prepare("SELECT * FROM meetings WHERE type = ? AND substr(starts_at,1,10) >= ? AND status != 'gjennomfort' ORDER BY starts_at").all(type, now);
    const past = db.prepare("SELECT * FROM meetings WHERE type = ? AND NOT (substr(starts_at,1,10) >= ? AND status != 'gjennomfort') ORDER BY starts_at DESC").all(type, now);
    const extra = {};
    if (type === 'styremote') {
      extra.sharedFolders = db.prepare("SELECT * FROM folders WHERE key IN ('storre-saker','referat-eksterne','annet') ORDER BY sort").all();
    } else {
      extra.sharedFolders = db.prepare("SELECT * FROM folders WHERE key = 'innkallinger'").all();
    }
    res.render('meetings/list', { title: cfg.list, upcoming, past, base, cfg, ...extra });
  });

  router.get('/ny', requireRole('styre'), (req, res) => {
    res.render('meetings/form', { title: `Nytt ${cfg.one.toLowerCase()}`, meeting: { title: cfg.defaultTitle, status: 'planlagt', use_template: '1' }, base, cfg, hasTemplate: type === 'styremote' });
  });

  // ---- Møtemal (styremøter) ---------------------------------------------------

  if (type === 'styremote') {
    router.get('/mal', requireRole('styre'), (req, res) => {
      res.render('meetings/template', { title: 'Mal for styremøter', rows: tpl.getTemplate(req.ctx.db, type), KINDS: tpl.ITEM_KINDS, AUTO: tpl.AUTO, base, cfg });
    });

    router.post('/mal', requireRole('styre'), (req, res) => {
      const { db } = req.ctx;
      const titles = asArray(req.body.title);
      const kinds = asArray(req.body.kind);
      const autos = asArray(req.body.auto);
      const descs = asArray(req.body.description);
      const sorts = asArray(req.body.sort);
      const rows = titles.map((title, i) => ({ title, kind: kinds[i], auto: autos[i], description: descs[i], sort: Number(sorts[i]) || i + 1 }))
        .sort((a, b) => a.sort - b.sort);
      const clean = tpl.cleanTemplate(rows);
      if (!clean.length) { req.flash('error', 'Malen må ha minst én sak.'); return res.redirect(`${base}/mal`); }
      tpl.saveTemplate(db, type, clean);
      logActivity(db, req.user.id, 'motemal-endret', `${clean.length} saker`);
      req.flash('ok', 'Malen er lagret. Den brukes for nye styremøter.');
      res.redirect(`${base}/mal`);
    });

    router.post('/mal/standard', requireRole('styre'), (req, res) => {
      tpl.resetTemplate(req.ctx.db, type);
      req.flash('ok', 'Malen er satt tilbake til standard.');
      res.redirect(`${base}/mal`);
    });
  }

  router.post('/ny', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const startsAt = str(req.body.starts_at);
    if (!startsAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(startsAt)) {
      return res.status(400).render('meetings/form', { title: `Nytt ${cfg.one.toLowerCase()}`, meeting: req.body, base, cfg, hasTemplate: type === 'styremote', error: 'Oppgi dato og klokkeslett.' });
    }
    const meetUrl = str(req.body.meet_url);
    if (meetUrl && !MEET_RE.test(meetUrl)) {
      return res.status(400).render('meetings/form', { title: `Nytt ${cfg.one.toLowerCase()}`, meeting: req.body, base, cfg, hasTemplate: type === 'styremote', error: 'Google Meet-lenken må starte med https://meet.google.com/' });
    }
    const id = tx(db, () => {
      const m = { title: str(req.body.title) || cfg.defaultTitle, starts_at: startsAt };
      const folderId = ensureSubfolder(db, cfg.parentKey, folderName(m));
      const r = db.prepare('INSERT INTO meetings (type, title, starts_at, ends_at, location, meet_url, notes, folder_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(type, m.title, startsAt, str(req.body.ends_at), str(req.body.location), meetUrl, str(req.body.notes), folderId, req.user.id);
      const mid = Number(r.lastInsertRowid);
      // Styremøter: inviter alle med styreverv som standard, og legg inn malens saker
      if (type === 'styremote') {
        tpl.addBoard(db, mid);
        if (req.body.use_template === '1') tpl.applyTemplate(db, { id: mid, type, starts_at: startsAt });
      }
      return mid;
    });
    logActivity(db, req.user.id, `${type}-opprettet`, startsAt);
    req.flash('ok', `${cfg.one} er opprettet med egen dokumentmappe. Legg til saker, deltakere og Google Meet, og send innkalling.`);
    res.redirect(`${base}/${id}`);
  });

  router.get('/:id', (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const data = meetingData(db, req.user, m);
    const shownIds = new Set(data.docs.map((d) => d.id));
    const availableDocs = res.locals.canWrite ? visibleDocuments(db, req.user).filter((d) => !shownIds.has(d.id)) : [];
    const users = db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name').all();
    const attendeeIds = new Set(data.attendees.map((a) => a.id));
    const members = res.locals.canWrite
      ? db.prepare(`SELECT m.id, m.first_name, m.last_name, m.email, EXISTS(SELECT 1 FROM member_roles r WHERE r.member_id = m.id) AS has_role
                    FROM members m WHERE m.active = 1 ORDER BY has_role DESC, m.last_name, m.first_name`).all()
        .filter((mm) => !attendeeIds.has(mm.id))
      : [];
    const gcal = googleCalendarUrl({
      title: `${m.title} – ${res.locals.clubName}`,
      startsAt: m.starts_at, endsAt: m.ends_at,
      location: m.meet_url || m.location,
      details: calendarDetails(req, m, data.items),
      guests: data.attendees.filter((a) => a.email).map((a) => a.email),
    });
    const folder = m.folder_id ? db.prepare('SELECT * FROM folders WHERE id = ?').get(m.folder_id) : null;
    const committees = res.locals.canWrite ? db.prepare('SELECT id, name FROM committees ORDER BY sort, name').all() : [];
    res.render('meetings/show', { title: m.title, meeting: m, ...data, availableDocs, users, members, committees, gcal, folder, base, cfg,
      KINDS: tpl.ITEM_KINDS, ATTENDANCE: tpl.ATTENDANCE, hasTemplate: type === 'styremote' });
  });

  router.get('/:id/kalender.ics', (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const { items, attendees } = meetingData(db, req.user, m);
    const ics = meetingIcs({
      uid: `mote-${m.id}@styreapp`,
      title: `${m.title} – ${res.locals.clubName}`,
      startsAt: m.starts_at, endsAt: m.ends_at,
      location: [m.location, m.meet_url].filter(Boolean).join(' / '),
      details: calendarDetails(req, m, items),
      url: m.meet_url || `${baseUrl(req)}${base}/${m.id}`,
      organizer: { name: req.user.name, email: req.user.email },
      attendees: attendees.filter((a) => a.email),
    });
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${type}-${m.starts_at.slice(0, 10)}.ics"`);
    res.send(ics);
  });

  router.get('/:id/protokoll', (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    res.render('meetings/minutes', { title: `Protokoll – ${m.title}`, meeting: m, ...meetingData(db, req.user, m), base, cfg, print: true, KINDS: tpl.ITEM_KINDS });
  });

  router.get('/:id/innkalling', (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    res.render('meetings/agenda', { title: `Innkalling – ${m.title}`, meeting: m, ...meetingData(db, req.user, m), base, cfg, print: true, KINDS: tpl.ITEM_KINDS });
  });

  router.get('/:id/rediger', requireRole('styre'), (req, res) => {
    const m = loadMeeting(req, res);
    if (!m) return;
    res.render('meetings/form', { title: `Rediger ${cfg.one.toLowerCase()}`, meeting: m, base, cfg });
  });

  router.post('/:id/rediger', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const startsAt = str(req.body.starts_at) || m.starts_at;
    const status = STATUSES.includes(req.body.status) ? req.body.status : m.status;
    const meetUrl = str(req.body.meet_url);
    if (meetUrl && !MEET_RE.test(meetUrl)) {
      return res.status(400).render('meetings/form', { title: `Rediger ${cfg.one.toLowerCase()}`, meeting: { ...m, ...req.body }, base, cfg, error: 'Google Meet-lenken må starte med https://meet.google.com/' });
    }
    db.prepare('UPDATE meetings SET title = ?, starts_at = ?, ends_at = ?, location = ?, meet_url = ?, status = ?, notes = ? WHERE id = ?')
      .run(str(req.body.title) || m.title, startsAt, str(req.body.ends_at), str(req.body.location), meetUrl, status, str(req.body.notes), m.id);
    req.flash('ok', 'Møtet er oppdatert.');
    res.redirect(`${base}/${m.id}`);
  });

  router.post('/:id/meet', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const meetUrl = str(req.body.meet_url);
    if (meetUrl && !MEET_RE.test(meetUrl)) {
      req.flash('error', 'Lim inn en lenke som starter med https://meet.google.com/');
    } else {
      db.prepare('UPDATE meetings SET meet_url = ? WHERE id = ?').run(meetUrl, m.id);
      req.flash('ok', meetUrl ? 'Google Meet-lenken er lagret.' : 'Google Meet-lenken er fjernet.');
    }
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/slett', requireRole('admin'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    tx(db, () => {
      db.prepare("DELETE FROM highlights WHERE source_type = 'sak' AND source_id IN (SELECT id FROM meeting_items WHERE meeting_id = ?)").run(m.id);
      db.prepare('DELETE FROM meetings WHERE id = ?').run(m.id);
    });
    logActivity(db, req.user.id, `${type}-slettet`, `${m.title} ${m.starts_at}`);
    req.flash('ok', 'Møtet er slettet. Dokumentmappen er beholdt.');
    res.redirect(base);
  });

  // ---- Deltakere ------------------------------------------------------------

  router.post('/:id/deltakere', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const ins = db.prepare('INSERT OR IGNORE INTO meeting_attendees (meeting_id, member_id) VALUES (?, ?)');
    for (const id of asArray(req.body.member_ids).map(Number)) {
      if (db.prepare('SELECT 1 FROM members WHERE id = ?').get(id)) ins.run(m.id, id);
    }
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/deltakere/styret', requireRole('styre'), (req, res) => {
    const m = loadMeeting(req, res);
    if (!m) return;
    const n = tpl.addBoard(req.ctx.db, m.id);
    req.flash('ok', n ? `${n} fra styret er lagt til.` : 'Hele styret er allerede med.');
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/deltakere/utvalg', requireRole('styre'), (req, res) => {
    const m = loadMeeting(req, res);
    if (!m) return;
    const n = tpl.addCommittee(req.ctx.db, m.id, int(req.body.committee_id));
    req.flash('ok', n ? `${n} fra utvalget er lagt til.` : 'Ingen nye deltakere fra utvalget.');
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  /** Oppmøte for alle deltakere og gjester i ett skjema: felt «a<medlem-id>» og «g<gjest-id>». */
  router.post('/:id/oppmote', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    tx(db, () => {
      for (const [key, value] of Object.entries(req.body)) {
        if (!tpl.ATTENDANCE[value]) continue;
        const mm = /^a(\d+)$/.exec(key);
        const gm = /^g(\d+)$/.exec(key);
        if (mm) db.prepare('UPDATE meeting_attendees SET status = ? WHERE meeting_id = ? AND member_id = ?').run(value, m.id, Number(mm[1]));
        if (gm) db.prepare('UPDATE meeting_guests SET status = ? WHERE meeting_id = ? AND id = ?').run(value, m.id, Number(gm[1]));
      }
      db.prepare('UPDATE meetings SET chair = ?, secretary = ? WHERE id = ?').run(str(req.body.chair), str(req.body.secretary), m.id);
    });
    req.flash('ok', 'Oppmøte og møteledelse er lagret.');
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/gjester', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const name = str(req.body.name);
    if (name) {
      const status = tpl.ATTENDANCE[req.body.status] ? req.body.status : 'til_stede';
      db.prepare('INSERT INTO meeting_guests (meeting_id, name, role, email, status) VALUES (?, ?, ?, ?, ?)')
        .run(m.id, name, str(req.body.role), str(req.body.email), status);
    }
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/gjester/:guestId/fjern', requireRole('styre'), (req, res) => {
    const m = loadMeeting(req, res);
    if (!m) return;
    req.ctx.db.prepare('DELETE FROM meeting_guests WHERE id = ? AND meeting_id = ?').run(int(req.params.guestId), m.id);
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  router.post('/:id/deltakere/:memberId/fjern', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    db.prepare('DELETE FROM meeting_attendees WHERE meeting_id = ? AND member_id = ?').run(m.id, int(req.params.memberId));
    res.redirect(`${base}/${m.id}#deltakere`);
  });

  // ---- Saker (saksnummer løper per år: 1/26, 2/26 …) -----------------------

  router.post('/:id/saker', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const title = str(req.body.title);
    if (!title) { req.flash('error', 'Saken må ha en tittel.'); return res.redirect(`${base}/${m.id}`); }
    // Nye saker legges foran «Eventuelt»
    const itemId = tpl.addItem(db, m, { title, description: str(req.body.description), kind: tpl.ITEM_KINDS[req.body.kind] ? req.body.kind : 'vedtak' });
    if (hl.fromForm(db, req.body, { sourceType: 'sak', sourceId: itemId, defaultTitle: title, userId: req.user.id })) req.flash('ok', 'Saken er lagt til, og vises på forsiden.');
    res.redirect(`${base}/${m.id}#saker`);
  });

  router.post('/:id/saker/:itemId', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const item = db.prepare('SELECT * FROM meeting_items WHERE id = ? AND meeting_id = ?').get(int(req.params.itemId), m.id);
    if (!item) return res.redirect(`${base}/${m.id}`);
    const kind = tpl.ITEM_KINDS[req.body.kind] ? req.body.kind : item.kind;
    db.prepare('UPDATE meeting_items SET title = ?, description = ?, decision = ?, kind = ?, responsible = ?, due_date = ? WHERE id = ?')
      .run(str(req.body.title) || item.title, str(req.body.description), str(req.body.decision), kind, str(req.body.responsible), str(req.body.due_date), item.id);
    const marked = hl.fromForm(db, req.body, { sourceType: 'sak', sourceId: item.id, defaultTitle: str(req.body.decision) || str(req.body.title) || item.title, userId: req.user.id });
    req.flash('ok', `Sak ${caseNo(item)} er lagret${marked ? ', og vises på forsiden' : ''}.`);
    res.redirect(`${base}/${m.id}#sak-${item.id}`);
  });

  /** Markerer et vedtak fra et tidligere møte som fulgt opp (fra oppfølgingssaken i dette møtet). */
  router.post('/:id/vedtak/:itemId/fulgt-opp', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const item = db.prepare(`SELECT i.* FROM meeting_items i JOIN meetings mm ON mm.id = i.meeting_id WHERE i.id = ? AND mm.type = ?`).get(int(req.params.itemId), type);
    if (item) {
      db.prepare("UPDATE meeting_items SET followed_up_at = datetime('now') WHERE id = ?").run(item.id);
      req.flash('ok', `Vedtak i sak ${caseNo(item)} er markert som fulgt opp.`);
    }
    res.redirect(`${base}/${m.id}#saker`);
  });

  router.post('/:id/saker/:itemId/slett', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const itemId = int(req.params.itemId);
    tx(db, () => {
      if (db.prepare('DELETE FROM meeting_items WHERE id = ? AND meeting_id = ?').run(itemId, m.id).changes) hl.removeForSource(db, 'sak', itemId);
    });
    res.redirect(`${base}/${m.id}#saker`);
  });

  // ---- Dokumenter og oppgaver ------------------------------------------------

  router.post('/:id/dokumenter', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(int(req.body.document_id));
    if (doc && hasLevel(db, req.user, doc, 'read')) {
      db.prepare('INSERT OR IGNORE INTO meeting_documents (meeting_id, document_id) VALUES (?, ?)').run(m.id, doc.id);
    }
    res.redirect(`${base}/${m.id}#dokumenter`);
  });

  router.post('/:id/dokumenter/:docId/fjern', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    db.prepare('DELETE FROM meeting_documents WHERE meeting_id = ? AND document_id = ?').run(m.id, int(req.params.docId));
    res.redirect(`${base}/${m.id}#dokumenter`);
  });

  router.post('/:id/oppgaver', requireRole('styre'), (req, res) => {
    const { db } = req.ctx;
    const m = loadMeeting(req, res);
    if (!m) return;
    const title = str(req.body.title);
    if (title) {
      db.prepare('INSERT INTO tasks (title, due_date, assignee_id, meeting_id, year, created_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(title, str(req.body.due_date), int(req.body.assignee_id), m.id, Number(m.starts_at.slice(0, 4)), req.user.id);
    }
    res.redirect(`${base}/${m.id}#oppgaver`);
  });

  return router;
};

