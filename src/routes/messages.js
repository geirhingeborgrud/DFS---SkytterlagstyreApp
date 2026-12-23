'use strict';
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const multer = require('multer');
const { requireLogin, verifyCsrf } = require('../auth');
const { str, int, asArray } = require('../helpers');
const msg = require('../messages');
const { vervOf } = require('../notifications');

const router = express.Router();
router.use(requireLogin);

const MAX_FILES = 5;
const MAX_FILE = 15 * 1024 * 1024;

// Vedlegg krypteres mens de lastes opp. CSRF sjekkes etter at skjemaet er lest.
const uploaders = new Map();
function upload(req, res, next) {
  const dir = req.ctx.uploadDir;
  if (!uploaders.has(dir)) {
    uploaders.set(dir, multer({
      storage: req.ctx.files.multerStorage(() => crypto.randomBytes(16).toString('hex')),
      limits: { fileSize: MAX_FILE, files: MAX_FILES },
      defParamCharset: 'utf8',
    }));
  }
  uploaders.get(dir).array('files', MAX_FILES)(req, res, (err) => {
    if (err) {
      req.flash('error', err.code === 'LIMIT_FILE_SIZE' ? 'En fil er for stor (maks 15 MB).' : err.code === 'LIMIT_FILE_COUNT' ? `Maks ${MAX_FILES} vedlegg per melding.` : 'Kunne ikke laste opp vedlegget.');
      let back = '/meldinger';
      try { const u = new URL(req.get('referer') || ''); if (u.host === req.get('host') && u.pathname.startsWith('/meldinger/')) back = u.pathname; } catch { /* ugyldig referer */ }
      for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {});
      return res.redirect(back);
    }
    let ok = false;
    verifyCsrf(req, res, () => { ok = true; });
    if (ok) return next();
    for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {});
  });
}
const uploaded = (req) => (req.files || []).map((f) => ({ stored_name: f.filename, original_name: f.originalname, mime: f.mimetype, size: f.size }));

function denied(res, message = 'Du er ikke med i denne gruppen.') {
  return res.status(403).render('error', { title: 'Ingen tilgang', message });
}

function loadGroup(req) {
  return req.ctx.db.prepare('SELECT * FROM msg_groups WHERE id = ?').get(int(req.params.id));
}

function loadCase(req) {
  const { db } = req.ctx;
  const kase = db.prepare('SELECT * FROM msg_cases WHERE id = ?').get(int(req.params.id));
  if (!kase) return {};
  return { kase, group: db.prepare('SELECT * FROM msg_groups WHERE id = ?').get(kase.group_id) };
}

/** Personer som kan få direktemelding: alle aktive unntatt valgkomiteen og en selv. */
const recipients = (db, userId) => db.prepare("SELECT id, name FROM users WHERE active = 1 AND role != 'valg' AND id != ? ORDER BY name").all(userId);

/** Felles data for innboksen: filtre, grupper og saker. group = vis bare én gruppe. */
function page(req, { group = null, kase = null, level }) {
  const { db } = req.ctx;
  const groups = msg.groupsFor(db, req.user.id);
  const directOnly = !group && req.query.gruppe === 'direkte';
  const picked = group || groups.find((g) => g.id === int(req.query.gruppe)) || null;
  const ids = picked ? [picked.id] : groups.filter((g) => !directOnly || g.direct).map((g) => g.id);
  const box = (f) => msg.inbox(db, req.user, { filter: f, groups, groupIds: ids, openId: kase && kase.id });
  // Uten valgt filter vises det som venter; er det ingenting, vises de uavklarte
  let filter = msg.INBOX_FILTERS.includes(req.query.vis) ? req.query.vis : group ? 'alle' : 'venter';
  let { list, counts } = box(filter);
  if (!req.query.vis && filter === 'venter' && !list.length) { filter = 'uavklart'; ({ list, counts } = box(filter)); }
  const groupKey = directOnly ? 'direkte' : picked ? String(picked.id) : '';
  const query = (over = {}) => {
    const q = new URLSearchParams({ vis: filter, ...(groupKey ? { gruppe: groupKey } : {}), ...over });
    for (const [k, v] of [...q]) if (!v) q.delete(k);
    return `?${q}`;
  };
  return {
    title: kase ? kase.title : picked ? picked.name : 'Meldinger',
    groups: groups.filter((g) => !g.direct), directUnread: groups.filter((g) => g.direct).reduce((n, g) => n + g.unread, 0),
    hasDirect: groups.some((g) => g.direct), hasGroups: groups.some((g) => !g.direct),
    picked, directOnly, kase, list, counts, filter, query, level, STATUS: msg.STATUS,
    people: recipients(db, req.user.id),
    canCreate: msg.canCreateGroups(db, req.user),
    canManageGroup: picked ? msg.canManage(db, req.user, picked) : false,
    pickedMembers: picked && !picked.direct ? msg.members(db, picked) : null,
    bodyMax: msg.BODY_MAX, titleMax: msg.TITLE_MAX,
  };
}

router.use((req, res, next) => { msg.ensureAutoGroups(req.ctx.db); next(); });

router.get('/', (req, res) => {
  res.render('messages', page(req, { level: 'inbox' }));
});

router.get('/gruppe/:id', (req, res) => {
  const group = loadGroup(req);
  if (!group || group.archived_at) return res.redirect('/meldinger');
  if (!msg.isMember(req.ctx.db, group, req.user.id)) return denied(res);
  res.render('messages', page(req, { group: { ...group, name: msg.displayName(req.ctx.db, group, req.user.id) }, level: 'inbox' }));
});

/** Ny sak fra innboksen: til en gruppe, eller som direktemelding til én person. */
router.post('/ny', upload, (req, res) => {
  const { db } = req.ctx;
  const [type, id] = String(req.body.til || '').split(':');
  const cleanup = () => { for (const f of req.files || []) fs.rm(f.path, { force: true }, () => {}); };
  const fail = (m) => { cleanup(); req.flash('error', m); return res.redirect('/meldinger#ny-sak'); };
  let group;
  if (type === 'person') {
    const other = recipients(db, req.user.id).find((u) => u.id === int(id));
    if (!other) return fail('Velg hvem meldingen skal til.');
    if (!str(req.body.body) && !(req.files || []).length) return fail('Skriv en melding eller legg ved en fil.');
    group = msg.directGroup(db, req.user.id, other.id);
  } else {
    group = db.prepare('SELECT * FROM msg_groups WHERE id = ? AND archived_at IS NULL').get(int(id));
    if (!group) return fail('Velg hvem meldingen skal til.');
    if (!msg.isMember(db, group, req.user.id)) { cleanup(); return denied(res); }
  }
  const title = str(req.body.title) || (group.direct ? msg.excerpt(str(req.body.body) || 'Vedlegg', 60) : null);
  const r = msg.createCase(db, { group, userId: req.user.id, title, body: req.body.body, files: uploaded(req) });
  if (!r) return fail('Saken må ha en tittel.');
  req.flash('ok', group.direct ? 'Meldingen er sendt.' : `Saken er opprettet${r.notified ? `, og ${r.notified === 1 ? 'én person' : r.notified + ' personer'} har fått varsel` : ''}.`);
  res.redirect(`/meldinger/sak/${r.id}`);
});

router.post('/gruppe/:id/sak', upload, (req, res) => {
  const { db } = req.ctx;
  const group = loadGroup(req);
  if (!group || group.archived_at || !msg.isMember(db, group, req.user.id)) return denied(res);
  const r = msg.createCase(db, { group, userId: req.user.id, title: req.body.title, body: req.body.body, files: uploaded(req) });
  if (!r) { req.flash('error', 'Saken må ha en tittel.'); return res.redirect(`/meldinger/gruppe/${group.id}#ny-sak`); }
  req.flash('ok', `Saken er opprettet${r.notified ? `, og ${r.notified === 1 ? 'én person' : r.notified + ' personer'} har fått varsel` : ''}.`);
  res.redirect(`/meldinger/sak/${r.id}`);
});

router.get('/sak/:id', (req, res) => {
  const { db } = req.ctx;
  const { kase, group } = loadCase(req);
  if (!kase) return res.redirect('/meldinger');
  if (!msg.isMember(db, group, req.user.id)) return denied(res);
  msg.markRead(db, kase.id, req.user.id);
  const task = kase.task_id ? db.prepare('SELECT id, title, status FROM tasks WHERE id = ?').get(kase.task_id) : null;
  const members = msg.members(db, group);
  res.render('messages', {
    ...page(req, { kase, level: 'thread' }),
    group: { ...group, name: msg.displayName(db, group, req.user.id) },
    thread: msg.thread(db, kase.id).map((m) => ({ ...m, author_verv: vervOf(db, m.author_member_id) })), task, members,
    resolvedBy: kase.resolved_by ? (db.prepare('SELECT name FROM users WHERE id = ?').get(kase.resolved_by) || {}).name : null,
    unreadNotifications: require('../notifications').unreadCount(db, req.user.id),
  });
});

router.post('/sak/:id', upload, (req, res) => {
  const { db } = req.ctx;
  const { kase, group } = loadCase(req);
  if (!kase || !msg.isMember(db, group, req.user.id)) return denied(res);
  const r = msg.addMessage(db, { kase, group, userId: req.user.id, body: req.body.body, files: uploaded(req) });
  if (!r) { req.flash('error', 'Skriv en melding eller legg ved en fil.'); return res.redirect(`/meldinger/sak/${kase.id}#svar`); }
  // Et nytt svar i en avklart sak åpner den igjen
  if (kase.status === 'avklart' && req.body.reopen === '1') {
    db.prepare("UPDATE msg_cases SET status = 'uavklart', resolved_by = NULL, resolved_at = NULL WHERE id = ?").run(kase.id);
    msg.addSystem(db, kase.id, req.user.id, `${req.user.name} åpnet saken igjen`);
  }
  res.redirect(`/meldinger/sak/${kase.id}#melding-${r.id}`);
});

router.post('/sak/:id/status', (req, res) => {
  const { db } = req.ctx;
  const { kase, group } = loadCase(req);
  if (!kase || !msg.isMember(db, group, req.user.id)) return denied(res);
  const status = req.body.status === 'avklart' ? 'avklart' : 'uavklart';
  if (status !== kase.status) {
    if (status === 'avklart') db.prepare("UPDATE msg_cases SET status = 'avklart', resolved_by = ?, resolved_at = datetime('now') WHERE id = ?").run(req.user.id, kase.id);
    else db.prepare("UPDATE msg_cases SET status = 'uavklart', resolved_by = NULL, resolved_at = NULL WHERE id = ?").run(kase.id);
    msg.addSystem(db, kase.id, req.user.id, status === 'avklart' ? `${req.user.name} merket saken som avklart` : `${req.user.name} åpnet saken igjen`);
    req.flash('ok', status === 'avklart' ? 'Saken er merket som avklart.' : 'Saken er åpnet igjen.');
  }
  res.redirect(`/meldinger/sak/${kase.id}`);
});

/** Gjør saken om til en oppgave (krever skrivetilgang, som andre oppgaver). */
router.post('/sak/:id/oppgave', (req, res) => {
  const { db } = req.ctx;
  const { kase, group } = loadCase(req);
  if (!kase || !msg.isMember(db, group, req.user.id)) return denied(res);
  if (!res.locals.canWrite) return denied(res, 'Du har ikke tilgang til å opprette oppgaver.');
  if (kase.task_id && db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(kase.task_id)) return res.redirect(`/oppgaver/${kase.task_id}`);
  const assignee = int(req.body.assignee_id);
  const due = str(req.body.due_date);
  const desc = [str(req.body.description), `Fra saken «${kase.title}» i ${group.direct ? 'direktemeldinger' : `gruppen ${group.name}`}: /meldinger/sak/${kase.id}`].filter(Boolean).join('\n\n');
  const taskId = Number(db.prepare('INSERT INTO tasks (title, description, due_date, assignee_id, year, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(str(req.body.title) || kase.title, desc, due, assignee && msg.isMember(db, group, assignee) ? assignee : null, due ? Number(due.slice(0, 4)) : null, req.user.id).lastInsertRowid);
  db.prepare('UPDATE msg_cases SET task_id = ? WHERE id = ?').run(taskId, kase.id);
  msg.addSystem(db, kase.id, req.user.id, `${req.user.name} gjorde saken til oppgave #${taskId}`);
  req.flash('ok', `Oppgave #${taskId} er opprettet.`);
  res.redirect(`/meldinger/sak/${kase.id}`);
});

router.get('/fil/:id', (req, res) => {
  const { db, files } = req.ctx;
  const f = db.prepare(`SELECT f.*, c.group_id FROM msg_files f JOIN msg_messages m ON m.id = f.message_id
                        JOIN msg_cases c ON c.id = m.case_id WHERE f.id = ?`).get(int(req.params.id));
  if (!f) return res.status(404).render('error', { title: 'Ikke funnet', message: 'Vedlegget finnes ikke.' });
  const group = db.prepare('SELECT * FROM msg_groups WHERE id = ?').get(f.group_id);
  if (!msg.isMember(db, group, req.user.id)) return denied(res);
  if (!files.exists(f.stored_name)) return res.status(404).render('error', { title: 'Ikke funnet', message: 'Filen mangler på serveren.' });
  const inline = req.query.vis === '1' && /^(application\/pdf|image\/(png|jpeg|gif|webp))$/.test(f.mime || '');
  res.set('Content-Security-Policy', f.mime === 'application/pdf' && inline
    ? "default-src 'none'; object-src 'self'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'"
    : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
  const ascii = String(f.original_name || 'fil').replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.set({
    'Content-Type': f.mime || 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.original_name || 'fil')}`,
    'Cache-Control': 'private, no-store',
  });
  res.send(files.read(f.stored_name));
});

// ---- Grupper: opprette og styre (styret, utvalgsledere og deladministratorer) ----

function scopeName(db, key) {
  return (msg.scopes(db).find((s) => s.key === key) || {}).name || '–';
}

router.get('/grupper', (req, res) => {
  const { db } = req.ctx;
  if (!msg.canCreateGroups(db, req.user)) return denied(res, 'Bare styret og utvalgsledere kan opprette og endre grupper.');
  const groups = db.prepare("SELECT * FROM msg_groups WHERE direct = 0 ORDER BY archived_at IS NOT NULL, CASE kind WHEN 'styret' THEN 0 WHEN 'utvalg' THEN 1 ELSE 2 END, name").all()
    .filter((g) => msg.canManage(db, req.user, g))
    .map((g) => ({ ...g, scopeName: scopeName(db, g.scope), count: msg.memberIds(db, g).length, member: msg.isMember(db, g, req.user.id) }));
  const users = db.prepare("SELECT id, name FROM users WHERE active = 1 AND role != 'valg' ORDER BY name").all();
  res.render('messages-groups', {
    title: 'Grupper', groups, users, isAdmin: req.user.role === 'admin',
    scopes: msg.createScopes(db, req.user), allScopes: msg.scopes(db), deladmins: msg.deladmins(db),
  });
});

router.post('/grupper', (req, res) => {
  const { db } = req.ctx;
  const scope = str(req.body.scope);
  if (!msg.createScopes(db, req.user).some((s) => s.key === scope)) return denied(res, 'Du kan ikke opprette grupper for dette området.');
  const name = str(req.body.name);
  if (!name) { req.flash('error', 'Gruppen må ha et navn.'); return res.redirect('/meldinger/grupper'); }
  const id = Number(db.prepare("INSERT INTO msg_groups (name, description, kind, scope, created_by) VALUES (?, ?, 'egen', ?, ?)")
    .run(name.slice(0, 80), str(req.body.description), scope, req.user.id).lastInsertRowid);
  const ids = new Set(asArray(req.body.members).map(int).filter(Boolean));
  ids.add(req.user.id);
  const ins = db.prepare('INSERT OR IGNORE INTO msg_group_members (group_id, user_id) VALUES (?, ?)');
  for (const uid of ids) if (db.prepare("SELECT 1 FROM users WHERE id = ? AND active = 1 AND role != 'valg'").get(uid)) ins.run(id, uid);
  req.flash('ok', `Gruppen «${name}» er opprettet.`);
  res.redirect(`/meldinger/gruppe/${id}`);
});

router.get('/grupper/:id', (req, res) => {
  const { db } = req.ctx;
  const group = loadGroup(req);
  if (!group) return res.redirect('/meldinger/grupper');
  if (!msg.canManage(db, req.user, group)) return denied(res, 'Du kan ikke endre denne gruppen.');
  const users = db.prepare("SELECT id, name FROM users WHERE active = 1 AND role != 'valg' ORDER BY name").all();
  res.render('messages-group-form', { title: `Gruppe: ${group.name}`, group, members: msg.members(db, group), users, scopeName: scopeName(db, group.scope) });
});

router.post('/grupper/:id', (req, res) => {
  const { db } = req.ctx;
  const group = loadGroup(req);
  if (!group || !msg.canManage(db, req.user, group)) return denied(res, 'Du kan ikke endre denne gruppen.');
  if (req.body.action === 'arkiver' && group.kind === 'egen') {
    db.prepare("UPDATE msg_groups SET archived_at = CASE WHEN archived_at IS NULL THEN datetime('now') ELSE NULL END WHERE id = ?").run(group.id);
    req.flash('ok', group.archived_at ? 'Gruppen er tatt i bruk igjen.' : 'Gruppen er arkivert. Sakene er tatt vare på.');
    return res.redirect('/meldinger/grupper');
  }
  if (group.kind === 'egen' && str(req.body.name)) {
    db.prepare('UPDATE msg_groups SET name = ?, description = ? WHERE id = ?').run(str(req.body.name).slice(0, 80), str(req.body.description), group.id);
  }
  // Medlemmer lagt til for hånd. Faste medlemmer (styret/utvalget) styres av vervene.
  const want = new Set(asArray(req.body.members).map(int).filter(Boolean));
  db.prepare('DELETE FROM msg_group_members WHERE group_id = ?').run(group.id);
  const ins = db.prepare('INSERT OR IGNORE INTO msg_group_members (group_id, user_id) VALUES (?, ?)');
  for (const uid of want) if (db.prepare("SELECT 1 FROM users WHERE id = ? AND active = 1 AND role != 'valg'").get(uid)) ins.run(group.id, uid);
  req.flash('ok', 'Gruppen er lagret.');
  res.redirect(`/meldinger/grupper/${group.id}`);
});

/** Administrator velger deladministratorer for styret og hvert utvalg. */
router.post('/deladmin', (req, res) => {
  const { db } = req.ctx;
  if (req.user.role !== 'admin') return denied(res, 'Bare administrator kan velge deladministratorer.');
  const scope = str(req.body.scope);
  const uid = int(req.body.user_id);
  if (!msg.scopes(db).some((s) => s.key === scope) || !uid) return res.redirect('/meldinger/grupper#deladmin');
  msg.setDeladmin(db, scope, uid, req.body.action !== 'fjern');
  req.flash('ok', req.body.action === 'fjern' ? 'Deladministratoren er fjernet.' : 'Deladministratoren er lagt til.');
  res.redirect('/meldinger/grupper#deladmin');
});

module.exports = router;
