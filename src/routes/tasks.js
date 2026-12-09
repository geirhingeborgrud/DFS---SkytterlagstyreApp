'use strict';
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { str, int, today } = require('../helpers');
const workLog = require('../work-log');
const notifications = require('../notifications');

const router = express.Router();
router.use(requireLogin);

const STATUSES = ['apen', 'pagar', 'ferdig'];

function safeBack(req, fallback) {
  try {
    const u = new URL(req.get('referer') || '');
    if (u.host === req.get('host')) return u.pathname + u.search;
  } catch { /* ugyldig referer */ }
  return fallback;
}

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const year = int(req.query.ar);
  const mine = req.query.mine === '1';
  const showDone = req.query.ferdige === '1';
  let sql = `SELECT t.*, u.name AS assignee_name, m.title AS meeting_title, c.name AS category_name,
                    (SELECT COUNT(*) FROM work_log w WHERE w.task_id = t.id) AS log_count
             FROM tasks t LEFT JOIN work_log_categories c ON c.id = t.category_id LEFT JOIN users u ON u.id = t.assignee_id LEFT JOIN meetings m ON m.id = t.meeting_id WHERE 1=1`;
  const params = [];
  if (year) { sql += ' AND (t.year = ? OR substr(t.due_date,1,4) = ?)'; params.push(year, String(year)); }
  if (mine) { sql += ' AND t.assignee_id = ?'; params.push(req.user.id); }
  if (!showDone) sql += " AND t.status != 'ferdig'";
  sql += ' ORDER BY t.due_date IS NULL, t.due_date, t.id';
  const tasks = db.prepare(sql).all(...params);
  const users = db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name').all();
  const years = db.prepare("SELECT DISTINCT y FROM (SELECT COALESCE(year, CAST(substr(due_date,1,4) AS INTEGER)) AS y FROM tasks) WHERE y IS NOT NULL ORDER BY y DESC").all().map((r) => r.y);
  res.render('tasks', { title: 'Oppgaver', commentCounts: notifications.counts(db), tasks, users, years, year, mine, showDone, now: today(), categories: workLog.categories(req.ctx.db, { all: true }) });
});

/** Én oppgave med kommentarer. Varsler om oppgaven merkes som lest når den åpnes. */
router.get('/:id', (req, res) => {
  const { db } = req.ctx;
  if (!/^\d+$/.test(req.params.id)) return res.redirect('/oppgaver');
  const task = db.prepare(`SELECT t.*, u.name AS assignee_name, c.name AS created_by_name, m.title AS meeting_title
                           FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id LEFT JOIN users c ON c.id = t.created_by
                           LEFT JOIN meetings m ON m.id = t.meeting_id WHERE t.id = ?`).get(int(req.params.id));
  if (!task) { req.flash('error', 'Fant ikke oppgaven.'); return res.redirect('/oppgaver'); }
  notifications.markTaskRead(db, req.user.id, task.id);
  const following = notifications.followers(db, task);
  const people = notifications.recipientsPool(db).filter((u) => u.id !== req.user.id)
    .map((u) => ({ ...u, verv: notifications.vervOf(db, u.member_id), follows: following.has(u.id) }));
  res.render('task', {
    title: task.title, task, comments: notifications.comments(db, task.id), people, now: today(),
    unreadNotifications: notifications.unreadCount(db, req.user.id), bodyMax: notifications.BODY_MAX,
  });
});

/** Ny kommentar. Alle som kan se oppgavene kan kommentere. */
router.post('/:id/kommentar', (req, res) => {
  const { db } = req.ctx;
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(int(req.params.id));
  if (!task) return res.redirect('/oppgaver');
  const extra = [].concat(req.body.varsle || []).map(int).filter(Boolean);
  const r = notifications.addComment(db, { task, userId: req.user.id, body: req.body.body, extraIds: extra });
  if (!r) { req.flash('error', 'Skriv en kommentar først.'); return res.redirect(`/oppgaver/${task.id}#ny-kommentar`); }
  req.flash('ok', r.notified ? `Kommentaren er lagt inn, og ${r.notified === 1 ? 'én person' : r.notified + ' personer'} har fått varsel.` : 'Kommentaren er lagt inn.');
  res.redirect(`/oppgaver/${task.id}#kommentar-${r.id}`);
});

/** Den som skrev kommentaren, eller en administrator, kan slette den. */
router.post('/:id/kommentar/:cid/slett', (req, res) => {
  const { db } = req.ctx;
  const c = db.prepare('SELECT * FROM task_comments WHERE id = ? AND task_id = ?').get(int(req.params.cid), int(req.params.id));
  if (!c) return res.redirect(`/oppgaver/${int(req.params.id)}`);
  if (c.user_id !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).render('error', { title: 'Ingen tilgang', message: 'Du kan bare slette dine egne kommentarer.' });
  }
  db.prepare('DELETE FROM task_comments WHERE id = ?').run(c.id);
  req.flash('ok', 'Kommentaren er slettet.');
  res.redirect(`/oppgaver/${c.task_id}#kommentarer`);
});

router.post('/', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const title = str(req.body.title);
  if (!title) { req.flash('error', 'Oppgaven må ha en tittel.'); return res.redirect('/oppgaver'); }
  const due = str(req.body.due_date);
  db.prepare('INSERT INTO tasks (title, description, due_date, assignee_id, year, created_by, category_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(title, str(req.body.description), due, int(req.body.assignee_id), due ? Number(due.slice(0, 4)) : null, req.user.id, categoryId(db, req.body.category_id));
  res.redirect('/oppgaver');
});

function categoryId(db, v) {
  const id = int(v);
  return id && db.prepare('SELECT 1 FROM work_log_categories WHERE id = ?').get(id) ? id : null;
}

/** Ny status: fører ferdige oppgaver i arbeidsloggen (og fjerner linjen hvis oppgaven åpnes igjen). */
function setStatus(req, task, status) {
  const { db } = req.ctx;
  const msg = workLog.onTaskStatus(db, task, status, req.user);
  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id);
  if (msg) req.flash('ok', msg);
}

/** Statusendring kan gjøres av styret, eller av den oppgaven er tildelt. */
router.post('/:id/status', (req, res) => {
  const { db } = req.ctx;
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(int(req.params.id));
  if (!t) return res.redirect('/oppgaver');
  if (!res.locals.canWrite && t.assignee_id !== req.user.id) {
    return res.status(403).render('error', { title: 'Ingen tilgang', message: 'Du kan bare endre dine egne oppgaver.' });
  }
  if (STATUSES.includes(req.body.status) && req.body.status !== t.status) setStatus(req, t, req.body.status);
  res.redirect(safeBack(req, '/oppgaver'));
});

router.post('/:id', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(int(req.params.id));
  if (!t) return res.redirect('/oppgaver');
  const status = STATUSES.includes(req.body.status) ? req.body.status : t.status;
  db.prepare('UPDATE tasks SET title = ?, description = ?, due_date = ?, assignee_id = ?, category_id = ? WHERE id = ?')
    .run(str(req.body.title) || t.title, str(req.body.description), str(req.body.due_date), int(req.body.assignee_id), categoryId(db, req.body.category_id), t.id);
  req.flash('ok', 'Oppgaven er lagret.');
  if (status !== t.status) setStatus(req, db.prepare('SELECT * FROM tasks WHERE id = ?').get(t.id), status);
  res.redirect('/oppgaver');
});

router.post('/:id/slett', requireRole('styre'), (req, res) => {
  req.ctx.db.prepare('DELETE FROM tasks WHERE id = ?').run(int(req.params.id));
  res.redirect('/oppgaver');
});

module.exports = router;
