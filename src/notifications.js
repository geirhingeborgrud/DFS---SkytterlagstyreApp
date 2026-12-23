'use strict';
// Kommentarer på oppgaver og varsler i appen.
// En kommentar varsler den som har oppgaven, den som opprettet den, alle som har
// kommentert før, og dem forfatteren krysser av for. Forfatteren selv varsles ikke.
const crypto = require('node:crypto');
const { BOARD_ROLES } = require('./helpers');

const BODY_MAX = 4000;
const TOKEN_IDLE_DAYS = 60;

/** Verv i styret eller utvalg, til visning ved navnet. */
function vervOf(db, memberId) {
  if (!memberId) return '';
  const board = db.prepare('SELECT role FROM member_roles WHERE member_id = ?').all(memberId)
    .map((r) => BOARD_ROLES[r.role]).filter(Boolean);
  if (board.length) return board.join(', ');
  const com = db.prepare(`SELECT cm.role, c.name FROM committee_members cm JOIN committees c ON c.id = cm.committee_id
                          WHERE cm.member_id = ? ORDER BY c.sort, c.name`).all(memberId);
  return com.map((c) => `${c.role}, ${c.name}`).join(' · ');
}

/** Brukere som kan lese oppgaver og få varsler (alle aktive unntatt valgkomiteen). */
function recipientsPool(db) {
  return db.prepare("SELECT id, name, member_id FROM users WHERE active = 1 AND role != 'valg' ORDER BY name").all();
}

function comments(db, taskId) {
  return db.prepare(`SELECT c.*, u.name AS author_name, u.member_id AS author_member_id
                     FROM task_comments c LEFT JOIN users u ON u.id = c.user_id
                     WHERE c.task_id = ? ORDER BY c.id`).all(taskId)
    .map((c) => ({ ...c, author_verv: vervOf(db, c.author_member_id) }));
}

function counts(db) {
  const out = {};
  for (const r of db.prepare('SELECT task_id, COUNT(*) AS n FROM task_comments GROUP BY task_id').all()) out[r.task_id] = r.n;
  return out;
}

/** Hvem som følger oppgaven: ansvarlig, oppretter og tidligere kommentatorer. */
function followers(db, task) {
  const ids = new Set([task.assignee_id, task.created_by].filter(Boolean));
  for (const r of db.prepare('SELECT DISTINCT user_id FROM task_comments WHERE task_id = ? AND user_id IS NOT NULL').all(task.id)) ids.add(r.user_id);
  return ids;
}

function excerpt(text, n = 140) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/**
 * Lagrer en kommentar og varsler dem som følger oppgaven, pluss `extraIds`.
 * Returnerer { id, notified } der notified er antall som fikk varsel.
 */
function addComment(db, { task, userId, body, extraIds = [] }) {
  const text = String(body || '').trim().slice(0, BODY_MAX);
  if (!text) return null;
  const allowed = new Set(recipientsPool(db).map((u) => u.id));
  const to = followers(db, task);
  for (const id of extraIds) to.add(Number(id));
  to.delete(userId);
  const id = Number(db.prepare('INSERT INTO task_comments (task_id, user_id, body) VALUES (?, ?, ?)').run(task.id, userId, text).lastInsertRowid);
  const ins = db.prepare("INSERT INTO notifications (user_id, kind, actor_id, task_id, comment_id, text) VALUES (?, 'kommentar', ?, ?, ?, ?)");
  let notified = 0;
  for (const uid of to) {
    if (!allowed.has(uid)) continue;
    ins.run(uid, userId, task.id, id, excerpt(text));
    notified++;
  }
  return { id, notified };
}

function unreadCount(db, userId) {
  return db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId).n;
}

function list(db, userId, { limit = 100, unreadOnly = false } = {}) {
  return db.prepare(`SELECT n.*, a.name AS actor_name, a.member_id AS actor_member_id, t.title AS task_title,
                            mc.title AS case_title, mg.name AS group_name
                     FROM notifications n LEFT JOIN users a ON a.id = n.actor_id LEFT JOIN tasks t ON t.id = n.task_id
                     LEFT JOIN msg_cases mc ON mc.id = n.case_id LEFT JOIN msg_groups mg ON mg.id = mc.group_id
                     WHERE n.user_id = ? ${unreadOnly ? 'AND n.read_at IS NULL' : ''}
                     ORDER BY n.id DESC LIMIT ?`).all(userId, limit)
    .map((n) => ({ ...n, actor_verv: vervOf(db, n.actor_member_id) }));
}

function get(db, userId, id) {
  return db.prepare('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(id, userId);
}

function markRead(db, userId, id) {
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE id = ? AND user_id = ? AND read_at IS NULL").run(id, userId);
}

function markTaskRead(db, userId, taskId) {
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE task_id = ? AND user_id = ? AND read_at IS NULL").run(taskId, userId);
}

function markAllRead(db, userId) {
  db.prepare("UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(userId);
}

// ---- Nøkkel for appmerket i iOS-appen ----

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Lager en ny nøkkel for brukeren. Beholder de fem nyeste (én per enhet). */
function issueBadgeToken(db, userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO app_badge_tokens (user_id, token_hash) VALUES (?, ?)').run(userId, hash(token));
  db.prepare(`DELETE FROM app_badge_tokens WHERE user_id = ? AND id NOT IN
              (SELECT id FROM app_badge_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 5)`).run(userId, userId);
  return token;
}

/** Antall uleste for nøkkelen, eller null hvis nøkkelen er ukjent, utløpt eller brukeren ikke er aktiv. */
function countForBadgeToken(db, token) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(String(token || ''))) return null;
  db.prepare(`DELETE FROM app_badge_tokens WHERE COALESCE(last_used_at, created_at) < datetime('now', ?)`).run(`-${TOKEN_IDLE_DAYS} days`);
  const row = db.prepare(`SELECT b.id, b.user_id FROM app_badge_tokens b JOIN users u ON u.id = b.user_id
                          WHERE b.token_hash = ? AND u.active = 1 AND u.role != 'valg'`).get(hash(token));
  if (!row) return null;
  db.prepare("UPDATE app_badge_tokens SET last_used_at = datetime('now') WHERE id = ?").run(row.id);
  return unreadCount(db, row.user_id);
}

function revokeBadgeTokens(db, userId) {
  db.prepare('DELETE FROM app_badge_tokens WHERE user_id = ?').run(userId);
}

module.exports = {
  BODY_MAX, vervOf, recipientsPool, comments, counts, followers, addComment,
  unreadCount, list, get, markRead, markTaskRead, markAllRead,
  issueBadgeToken, countForBadgeToken, revokeBadgeTokens,
};
