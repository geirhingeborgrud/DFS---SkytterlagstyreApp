'use strict';
// Meldinger: grupper med saker. Hver sak har en tittel, en tråd og status «Uavklart»/«Avklart».
// Faste grupper: «Styret» og én per utvalg. Medlemmene følger styret og utvalgene automatisk,
// og flere kan legges til for hånd. Grupper opprettes av administrator og deladministratorer.
const { BOARD_CORE } = require('./helpers');

const BODY_MAX = 8000;
const TITLE_MAX = 140;
const STATUS = { uavklart: 'Uavklart', avklart: 'Avklart' };

const active = "u.active = 1 AND u.role != 'valg'";

/** Brukere som sitter i styret (verv i BOARD_CORE). */
function boardUserIds(db) {
  const ph = BOARD_CORE.map(() => '?').join(',');
  return db.prepare(`SELECT DISTINCT u.id FROM users u JOIN member_roles r ON r.member_id = u.member_id
                     WHERE ${active} AND r.role IN (${ph})`).all(...BOARD_CORE).map((r) => r.id);
}

function committeeUserIds(db, committeeId) {
  return db.prepare(`SELECT DISTINCT u.id FROM users u JOIN committee_members cm ON cm.member_id = u.member_id
                     WHERE ${active} AND cm.committee_id = ?`).all(committeeId).map((r) => r.id);
}

/** Medlemmer som kommer automatisk (faste grupper). */
function autoMemberIds(db, group) {
  if (group.kind === 'styret') return boardUserIds(db);
  if (group.kind === 'utvalg' && group.committee_id) return committeeUserIds(db, group.committee_id);
  return [];
}

function manualMemberIds(db, groupId) {
  return db.prepare(`SELECT m.user_id AS id FROM msg_group_members m JOIN users u ON u.id = m.user_id
                     WHERE m.group_id = ? AND ${active}`).all(groupId).map((r) => r.id);
}

function memberIds(db, group) {
  return [...new Set([...autoMemberIds(db, group), ...manualMemberIds(db, group.id)])];
}

/** Medlemmer med navn, og om de er med automatisk. */
function members(db, group) {
  const auto = new Set(autoMemberIds(db, group));
  const ids = memberIds(db, group);
  if (!ids.length) return [];
  return db.prepare(`SELECT id, name, member_id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`).all(...ids)
    .map((u) => ({ ...u, auto: auto.has(u.id) }));
}

function isMember(db, group, userId) {
  return memberIds(db, group).includes(userId);
}

/** Oppretter og holder de faste gruppene i takt med styret og utvalgene. */
function ensureAutoGroups(db) {
  if (!db.prepare("SELECT 1 FROM msg_groups WHERE kind = 'styret'").get()) {
    db.prepare("INSERT INTO msg_groups (name, description, kind, scope) VALUES ('Styret', 'Alle i styret. Oppdateres automatisk.', 'styret', 'styret')").run();
  }
  const groups = db.prepare("SELECT * FROM msg_groups WHERE kind = 'utvalg'").all();
  for (const c of db.prepare('SELECT id, name FROM committees').all()) {
    const g = groups.find((x) => x.committee_id === c.id);
    if (!g) {
      db.prepare("INSERT INTO msg_groups (name, description, kind, scope, committee_id) VALUES (?, 'Alle i utvalget. Oppdateres automatisk.', 'utvalg', ?, ?)")
        .run(c.name, `utvalg:${c.id}`, c.id);
    } else if (g.name !== c.name || g.archived_at) {
      db.prepare('UPDATE msg_groups SET name = ?, archived_at = NULL WHERE id = ?').run(c.name, g.id);
    }
  }
  // Utvalget er slettet: gruppen arkiveres (sakene beholdes)
  db.prepare("UPDATE msg_groups SET archived_at = datetime('now') WHERE kind = 'utvalg' AND committee_id IS NULL AND archived_at IS NULL").run();
}

// ---- Deladministratorer ----

/** Alle områder: styret og hvert utvalg. */
function scopes(db) {
  return [{ key: 'styret', name: 'Styret' }]
    .concat(db.prepare('SELECT id, name FROM committees ORDER BY sort, name').all().map((c) => ({ key: `utvalg:${c.id}`, name: c.name })));
}

/**
 * Deladministratorer per område: valgt av administrator, pluss automatisk
 * styreleder for styret og lederen i hvert utvalg.
 */
function deladmins(db) {
  const out = {};
  const add = (scope, u, auto) => {
    const list = (out[scope] ||= []);
    const found = list.find((x) => x.id === u.id);
    if (found) { found.auto = found.auto || auto; found.manual = found.manual || !auto; } else list.push({ id: u.id, name: u.name, auto, manual: !auto });
  };
  for (const u of db.prepare(`SELECT DISTINCT u.id, u.name FROM users u JOIN member_roles r ON r.member_id = u.member_id
                              WHERE ${active} AND r.role = 'styreleder'`).all()) add('styret', u, true);
  for (const u of db.prepare(`SELECT DISTINCT u.id, u.name, cm.committee_id FROM users u JOIN committee_members cm ON cm.member_id = u.member_id
                              WHERE ${active} AND lower(cm.role) IN ('leder', 'utvalgsleder')`).all()) add(`utvalg:${u.committee_id}`, u, true);
  for (const u of db.prepare(`SELECT d.scope, u.id, u.name FROM msg_deladmins d JOIN users u ON u.id = d.user_id WHERE ${active}`).all()) add(u.scope, u, false);
  return out;
}

/** Områdene brukeren styrer. Administrator styrer alle. */
function managedScopes(db, user) {
  if (!user) return [];
  if (user.role === 'admin') return scopes(db).map((s) => s.key);
  const all = deladmins(db);
  return Object.keys(all).filter((k) => all[k].some((u) => u.id === user.id));
}

function canCreateGroups(db, user) {
  return managedScopes(db, user).length > 0;
}

function canManage(db, user, group) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return !!group.scope && managedScopes(db, user).includes(group.scope);
}

function setDeladmin(db, scope, userId, on) {
  if (on) db.prepare('INSERT OR IGNORE INTO msg_deladmins (scope, user_id) VALUES (?, ?)').run(scope, userId);
  else db.prepare('DELETE FROM msg_deladmins WHERE scope = ? AND user_id = ?').run(scope, userId);
}

// ---- Grupper og saker for en bruker ----

/** Gruppene brukeren er med i, med antall saker med uleste meldinger. */
function groupsFor(db, userId) {
  const groups = db.prepare("SELECT * FROM msg_groups WHERE archived_at IS NULL ORDER BY CASE kind WHEN 'styret' THEN 0 WHEN 'utvalg' THEN 1 ELSE 2 END, name").all();
  return groups.filter((g) => isMember(db, g, userId)).map((g) => ({ ...g, unread: unreadCases(db, g.id, userId) }));
}

const UNREAD = `EXISTS (SELECT 1 FROM msg_messages mm WHERE mm.case_id = c.id AND mm.kind = 'melding' AND mm.user_id IS NOT ?
                 AND mm.id > COALESCE((SELECT last_read_id FROM msg_reads r WHERE r.case_id = c.id AND r.user_id = ?), 0))`;

function unreadCases(db, groupId, userId) {
  return db.prepare(`SELECT COUNT(*) AS n FROM msg_cases c WHERE c.group_id = ? AND ${UNREAD}`).get(groupId, userId, userId).n;
}

/** Saker i en eller flere grupper. filter: 'uavklart' | 'avklart' | 'alle'. */
function cases(db, groupIds, userId, filter = 'alle') {
  if (!groupIds.length) return [];
  const where = filter === 'uavklart' || filter === 'avklart' ? 'AND c.status = ?' : '';
  const params = [userId, userId, ...groupIds];
  if (where) params.push(filter);
  return db.prepare(`SELECT c.*, g.name AS group_name, ${UNREAD} AS unread,
      (SELECT COUNT(*) FROM msg_messages mm WHERE mm.case_id = c.id AND mm.kind = 'melding') AS count,
      (SELECT u.name FROM msg_messages mm LEFT JOIN users u ON u.id = mm.user_id WHERE mm.case_id = c.id AND mm.kind = 'melding' ORDER BY mm.id DESC LIMIT 1) AS last_name,
      (SELECT mm.body FROM msg_messages mm WHERE mm.case_id = c.id AND mm.kind = 'melding' ORDER BY mm.id DESC LIMIT 1) AS last_body
    FROM msg_cases c JOIN msg_groups g ON g.id = c.group_id
    WHERE c.group_id IN (${groupIds.map(() => '?').join(',')}) ${where}
    ORDER BY c.last_at DESC, c.id DESC LIMIT 200`).all(...params);
}

function thread(db, caseId) {
  const msgs = db.prepare(`SELECT m.*, u.name AS author_name, u.member_id AS author_member_id
                           FROM msg_messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.case_id = ? ORDER BY m.id`).all(caseId);
  const files = db.prepare(`SELECT f.* FROM msg_files f JOIN msg_messages m ON m.id = f.message_id WHERE m.case_id = ? ORDER BY f.id`).all(caseId);
  return msgs.map((m) => ({ ...m, files: files.filter((f) => f.message_id === m.id) }));
}

function markRead(db, caseId, userId) {
  const last = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM msg_messages WHERE case_id = ?').get(caseId).id;
  db.prepare(`INSERT INTO msg_reads (case_id, user_id, last_read_id) VALUES (?, ?, ?)
              ON CONFLICT(case_id, user_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`).run(caseId, userId, last);
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE case_id = ? AND user_id = ? AND read_at IS NULL").run(caseId, userId);
}

function excerpt(text, n = 140) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/**
 * Ny melding i en sak. Alle i gruppen unntatt forfatteren får varsel.
 * Har mottakeren allerede et ulest varsel om saken, oppdateres det i stedet for å lage et nytt.
 */
function addMessage(db, { kase, group, userId, body, files = [] }) {
  const text = String(body || '').trim().slice(0, BODY_MAX);
  if (!text && !files.length) return null;
  const id = Number(db.prepare("INSERT INTO msg_messages (case_id, user_id, kind, body) VALUES (?, ?, 'melding', ?)").run(kase.id, userId, text).lastInsertRowid);
  const insFile = db.prepare('INSERT INTO msg_files (message_id, stored_name, original_name, mime, size) VALUES (?, ?, ?, ?, ?)');
  for (const f of files) insFile.run(id, f.stored_name, f.original_name, f.mime || null, f.size || null);
  db.prepare("UPDATE msg_cases SET last_at = datetime('now') WHERE id = ?").run(kase.id);
  markRead(db, kase.id, userId);
  const preview = excerpt(text || `Vedlegg: ${files.map((f) => f.original_name).join(', ')}`);
  const existing = db.prepare("SELECT id FROM notifications WHERE user_id = ? AND case_id = ? AND read_at IS NULL");
  const update = db.prepare("UPDATE notifications SET actor_id = ?, text = ?, created_at = datetime('now') WHERE id = ?");
  const insert = db.prepare("INSERT INTO notifications (user_id, kind, actor_id, case_id, text) VALUES (?, 'melding', ?, ?, ?)");
  let notified = 0;
  for (const uid of memberIds(db, group)) {
    if (uid === userId) continue;
    const n = existing.get(uid, kase.id);
    if (n) update.run(userId, preview, n.id); else insert.run(uid, userId, kase.id, preview);
    notified++;
  }
  return { id, notified };
}

/** Systemlinje i tråden (avklart, gjenåpnet, gjort til oppgave). Gir ikke varsel. */
function addSystem(db, caseId, userId, body) {
  db.prepare("INSERT INTO msg_messages (case_id, user_id, kind, body) VALUES (?, ?, 'system', ?)").run(caseId, userId, body);
}

function createCase(db, { group, userId, title, body, files }) {
  const t = String(title || '').trim().slice(0, TITLE_MAX);
  if (!t) return null;
  const id = Number(db.prepare('INSERT INTO msg_cases (group_id, title, created_by) VALUES (?, ?, ?)').run(group.id, t, userId).lastInsertRowid);
  const kase = db.prepare('SELECT * FROM msg_cases WHERE id = ?').get(id);
  const r = addMessage(db, { kase, group, userId, body, files });
  if (!r) markRead(db, id, userId);
  return { id, notified: r ? r.notified : 0 };
}

module.exports = {
  BODY_MAX, TITLE_MAX, STATUS,
  boardUserIds, committeeUserIds, memberIds, members, isMember, ensureAutoGroups,
  scopes, deladmins, managedScopes, canCreateGroups, canManage, setDeladmin,
  groupsFor, unreadCases, cases, thread, markRead, addMessage, addSystem, createCase,
};
