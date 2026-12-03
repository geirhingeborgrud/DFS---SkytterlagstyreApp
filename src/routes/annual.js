'use strict';
const express = require('express');
const { tx, logActivity } = require('../db');
const { requireLogin, requireRole } = require('../auth');
const { str, int, today } = require('../helpers');
const annual = require('../annual');
const { fiscalYearOf, fiscalPeriod } = require('../fiscal');

const router = express.Router();
router.use(requireLogin);

function itemFromBody(body) {
  const month = int(body.month);
  const day = int(body.day);
  return {
    month: month >= 1 && month <= 12 ? month : null,
    day: day >= 1 && day <= 31 ? day : null,
    title: str(body.title),
    description: str(body.description),
    ring: annual.RING_KEYS.includes(body.ring) ? body.ring : 'styret',
  };
}

router.get('/', (req, res) => {
  const { db } = req.app.locals.ctx;
  const items = db.prepare('SELECT * FROM annual_items ORDER BY month, day IS NULL, day, id').all();
  const fy = int(req.query.ar) || fiscalYearOf(db, today());
  const wheel = annual.wheelSvg(db, fy);
  // Månedskortene i samme rekkefølge som hjulet (første måned i regnskapsåret først)
  const start = wheel.period.start;
  const byMonth = Array.from({ length: 12 }, (_, i) => {
    const month = ((start - 1 + i) % 12) + 1;
    return { month, items: items.filter((it) => it.month === month) };
  });
  const year = Number(today().slice(0, 4));
  const generated = db.prepare('SELECT DISTINCT year FROM tasks WHERE annual_item_id IS NOT NULL ORDER BY year').all().map((r) => r.year);
  const fyOptions = [fy - 1, fy, fy + 1].map((y) => ({ y, name: fiscalPeriod(db, y).name }));
  res.render('annual', {
    title: 'Årshjul', byMonth, currentMonth: Number(today().slice(5, 7)), year, generated, wheel, fy, fyOptions,
    soon: annual.upcoming(db, { days: 21 }), RING_LABELS: annual.RING_LABELS, RING_KEYS: annual.RING_KEYS, ringLabel: annual.ringLabel,
  });
});

router.post('/', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const it = itemFromBody(req.body);
  if (!it.month || !it.title) { req.flash('error', 'Oppgi måned og tittel.'); return res.redirect('/arshjul'); }
  db.prepare('INSERT INTO annual_items (month, day, title, description, responsible, ring) VALUES (?, ?, ?, ?, ?, ?)')
    .run(it.month, it.day, it.title, it.description, annual.ringLabel(it.ring), it.ring);
  res.redirect(`/arshjul#m${it.month}`);
});

/** Lager oppgaver for et år fra årshjulet (hopper over aktiviteter som allerede er generert). */
router.post('/generer', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const year = int(req.body.year);
  if (!year || year < 2000 || year > 2100) { req.flash('error', 'Ugyldig år.'); return res.redirect('/arshjul'); }
  const items = db.prepare('SELECT * FROM annual_items').all();
  let created = 0;
  tx(db, () => {
    for (const it of items) {
      const exists = db.prepare('SELECT 1 FROM tasks WHERE annual_item_id = ? AND year = ?').get(it.id, year);
      if (exists) continue;
      const lastDay = new Date(Date.UTC(year, it.month, 0)).getUTCDate();
      const day = Math.min(it.day || lastDay, lastDay);
      const due = `${year}-${String(it.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const desc = [it.description, `Ansvarlig: ${annual.ringLabel(it.ring)}`].filter(Boolean).join('\n');
      // Tildel oppgaven til den som har vervet (styret → styreleder), hvis det er én person
      const who = db.prepare(`SELECT DISTINCT u.id FROM users u JOIN member_roles r ON r.member_id = u.member_id
                              WHERE r.role = ? AND u.active = 1`).all(it.ring === 'styret' || !it.ring ? 'styreleder' : it.ring);
      db.prepare('INSERT INTO tasks (title, description, due_date, annual_item_id, year, created_by, assignee_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(it.title, desc || null, due, it.id, year, req.user.id, who.length === 1 ? who[0].id : null);
      created++;
    }
  });
  logActivity(db, req.user.id, 'arshjul-generert', `${year}: ${created} oppgaver`);
  req.flash('ok', created ? `${created} oppgaver er opprettet for ${year}. Fordel ansvar under «Oppgaver».` : `Alle aktiviteter for ${year} finnes allerede som oppgaver.`);
  res.redirect(`/oppgaver?ar=${year}`);
});

router.post('/:id', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const it = itemFromBody(req.body);
  if (!it.month || !it.title) { req.flash('error', 'Oppgi måned og tittel.'); return res.redirect('/arshjul'); }
  db.prepare('UPDATE annual_items SET month = ?, day = ?, title = ?, description = ?, responsible = ?, ring = ? WHERE id = ?')
    .run(it.month, it.day, it.title, it.description, annual.ringLabel(it.ring), it.ring, int(req.params.id));
  req.flash('ok', 'Aktiviteten er lagret.');
  res.redirect(`/arshjul#m${it.month}`);
});

router.post('/:id/slett', requireRole('styre'), (req, res) => {
  req.app.locals.ctx.db.prepare('DELETE FROM annual_items WHERE id = ?').run(int(req.params.id));
  res.redirect('/arshjul');
});

module.exports = router;
