'use strict';
const express = require('express');
const notifications = require('../notifications');
const { requireLogin } = require('../auth');
const { visibleDocuments } = require('../permissions');
const { eventsBetween, addDays } = require('../calendar');
const { today, BOARD_ROLES, fullName } = require('../helpers');
const { boardMembers } = require('./board');
const yearWheel = require('../annual');

const hl = require('../highlights');
const economy = require('../economy');
const router = express.Router();

/**
 * Forsiden. To visninger:
 *  - «Min oversikt» (standard): det som venter på deg (ditt ansvar, dine oppgaver og hendelser), så frister,
 *    neste 30 dager og resten. Kasserer og styreleder ser økonomien øverst.
 *  - «Styret»: alt for hele styret – alle påminnelser, alle åpne oppgaver, styret og hvem som er pålogget.
 * Valget huskes for økten. På mobil er seksjonene sammenleggbare.
 */
router.get('/', requireLogin, (req, res) => {
  const { db } = req.ctx;
  const now = today();
  const month = Number(now.slice(5, 7));
  const year = Number(now.slice(0, 4));
  if (req.query.vis === 'styret' || req.query.vis === 'meg') req.session.dashView = req.query.vis;
  const view = req.session.dashView === 'styret' ? 'styret' : 'meg';
  const myRoles = req.user.boardRoles || [];

  const upcoming = eventsBetween(db, now, addDays(now, 30)).slice(0, 12);
  const board = boardMembers(db);
  const online = db.prepare('SELECT id, name, last_seen, member_id FROM users WHERE active = 1 AND last_seen > ? ORDER BY name')
    .all(Date.now() - 5 * 60 * 1000);
  const myTasks = db.prepare(`SELECT * FROM tasks WHERE assignee_id = ? AND status != 'ferdig'
                              ORDER BY due_date IS NULL, due_date LIMIT 8`).all(req.user.id);
  const allTasks = view === 'styret' ? db.prepare(`SELECT t.*, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
                              WHERE t.status != 'ferdig' ORDER BY t.due_date IS NULL, t.due_date LIMIT 12`).all() : [];
  const overdue = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status != 'ferdig' AND due_date < ?`).get(now).n;
  const annual = db.prepare('SELECT * FROM annual_items WHERE month = ? ORDER BY day, id').all(month);
  const docs = visibleDocuments(db, req.user).slice(0, 6);
  const lowAmmo = db.prepare(`SELECT a.name, a.unit, a.min_stock,
      COALESCE((SELECT SUM(CASE t.kind WHEN 'kjop' THEN t.quantity WHEN 'salg' THEN -t.quantity ELSE t.quantity END)
                FROM ammo_transactions t WHERE t.ammo_type_id = a.id), 0) AS stock
      FROM ammo_types a WHERE a.active = 1 AND a.min_stock IS NOT NULL`).all().filter((a) => a.stock < a.min_stock);
  const newMessages = notifications.list(db, req.user.id, { limit: 5, unreadOnly: true });
  // Hendelser i kalenderen der du er ansvarlig, neste 30 dager
  const myEvents = db.prepare(`SELECT e.* FROM calendar_events e JOIN calendar_event_people p ON p.event_id = e.id
                               WHERE p.user_id = ? AND substr(e.starts_at, 1, 10) BETWEEN ? AND ? ORDER BY e.starts_at`).all(req.user.id, now, addDays(now, 30));

  // Hvem som har ansvaret: vervene, med navnet på den som har vervet nå
  const holders = {};
  for (const h of db.prepare(`SELECT r.role, m.first_name, m.last_name FROM member_roles r JOIN members m ON m.id = r.member_id
                              WHERE m.active = 1 ORDER BY m.last_name, m.first_name`).all()) (holders[h.role] ||= []).push(fullName(h));
  const reminders = db.prepare('SELECT * FROM reminders WHERE active = 1 ORDER BY sort, id').all().map((r) => {
    const roles = String(r.responsible || '').split(',').filter((k) => BOARD_ROLES[k]);
    return { ...r, who: roles.map((k) => ({ label: BOARD_ROLES[k], names: holders[k] || [] })), mine: roles.some((k) => myRoles.includes(k)) };
  });
  // Økonomien vises på forsiden for kasserer og styreleder
  const showEconomy = myRoles.some((r) => r === 'kasserer' || r === 'styreleder');
  res.render('dashboard', {
    title: 'Oversikt', view, highlights: hl.openItems(db), reminders, soon: yearWheel.upcoming(db, { now, days: 21 }), ringLabel: yearWheel.ringLabel,
    upcoming, board, online, myTasks, newMessages, allTasks, myEvents, overdue, annual, docs, lowAmmo, month, year, now,
    econ: showEconomy ? economy.overview(db, now) : null, kr: economy.kr,
  });
});

module.exports = router;
