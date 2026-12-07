'use strict';
const express = require('express');
const { requireLogin } = require('../auth');
const { visibleDocuments } = require('../permissions');
const { monthGrid, eventsBetween, addDays } = require('../calendar');
const { today, BOARD_ROLES, fullName } = require('../helpers');
const { boardMembers } = require('./board');
const yearWheel = require('../annual');

const hl = require('../highlights');
const router = express.Router();

router.get('/', requireLogin, (req, res) => {
  const { db } = req.ctx;
  const now = today();
  const month = Number(now.slice(5, 7));
  const year = Number(now.slice(0, 4));

  const weeks = monthGrid(db, year, month);
  const upcoming = eventsBetween(db, now, addDays(now, 30)).slice(0, 8);
  const board = boardMembers(db);
  const online = db.prepare('SELECT id, name, last_seen, member_id FROM users WHERE active = 1 AND last_seen > ? ORDER BY name')
    .all(Date.now() - 5 * 60 * 1000);
  const myTasks = db.prepare(`SELECT * FROM tasks WHERE assignee_id = ? AND status != 'ferdig'
                              ORDER BY due_date IS NULL, due_date LIMIT 8`).all(req.user.id);
  const overdue = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status != 'ferdig' AND due_date < ?`).get(now).n;
  const annual = db.prepare('SELECT * FROM annual_items WHERE month = ? ORDER BY day, id').all(month);
  const docs = visibleDocuments(db, req.user).slice(0, 6);
  const lowAmmo = db.prepare(`SELECT a.name, a.unit, a.min_stock,
      COALESCE((SELECT SUM(CASE t.kind WHEN 'kjop' THEN t.quantity WHEN 'salg' THEN -t.quantity ELSE t.quantity END)
                FROM ammo_transactions t WHERE t.ammo_type_id = a.id), 0) AS stock
      FROM ammo_types a WHERE a.active = 1 AND a.min_stock IS NOT NULL`).all().filter((a) => a.stock < a.min_stock);

  // Hvem som har ansvaret: vervene, med navnet på den som har vervet nå
  const holders = {};
  for (const h of db.prepare(`SELECT r.role, m.first_name, m.last_name FROM member_roles r JOIN members m ON m.id = r.member_id
                              WHERE m.active = 1 ORDER BY m.last_name, m.first_name`).all()) (holders[h.role] ||= []).push(fullName(h));
  const myRoles = req.user.boardRoles || [];
  const reminders = db.prepare('SELECT * FROM reminders WHERE active = 1 ORDER BY sort, id').all().map((r) => {
    const roles = String(r.responsible || '').split(',').filter((k) => BOARD_ROLES[k]);
    return { ...r, who: roles.map((k) => ({ label: BOARD_ROLES[k], names: holders[k] || [] })), mine: roles.some((k) => myRoles.includes(k)) };
  });
  res.render('dashboard', { title: 'Oversikt', highlights: hl.openItems(db), reminders, soon: yearWheel.upcoming(db, { now, days: 21 }), ringLabel: yearWheel.ringLabel, weeks, upcoming, board, online, myTasks, overdue, annual, docs, lowAmmo, month, year, now });
});

module.exports = router;
