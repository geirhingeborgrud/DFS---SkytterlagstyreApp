'use strict';
/**
 * Frister og viktige avtalepunkter (forsiden):
 *  - /frister                     alle punkter, åpne og ferdige
 *  - /frister/:id/ferdig          kryss av (forsvinner fra forsiden)
 *  - /frister/:id/gjenapne        åpne igjen
 *  - /frister/:id/fjern           fjern punktet (kilden beholdes)
 *  - /frister/ny                  legg til punkt fra en kilde (sak, avtale, notat) uten å lagre kilden på nytt
 */
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { logActivity } = require('../db');
const { int } = require('../helpers');
const hl = require('../highlights');

const router = express.Router();
router.use(requireLogin);

const back = (req) => {
  const b = String(req.body.back || '');
  return b.startsWith('/') && !b.startsWith('//') ? b : '/frister';
};

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const rows = db.prepare(`SELECT h.*, u.name AS done_name FROM highlights h LEFT JOIN users u ON u.id = h.done_by
                           ORDER BY h.done_at IS NOT NULL, h.kind, h.due_date IS NULL, h.due_date, h.id`).all()
    .map((h) => ({ ...h, source: hl.source(db, h) }));
  res.render('highlights', { title: 'Frister og avtalepunkter', open: rows.filter((h) => !h.done_at), done: rows.filter((h) => h.done_at) });
});

const SOURCE_TABLE = { sak: 'meeting_items', avtale: 'agreements', notat: 'notes' };

router.post('/ny', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const sourceType = String(req.body.source_type || '');
  const sourceId = int(req.body.source_id);
  const table = SOURCE_TABLE[sourceType];
  if (!table || !sourceId || !db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(sourceId)) {
    req.flash('error', 'Fant ikke kilden til punktet.');
    return res.redirect(back(req));
  }
  const h = hl.fromForm(db, { ...req.body, hl_on: '1' }, { sourceType, sourceId, userId: req.user.id });
  if (!h) req.flash('error', 'Skriv en kort tekst for punktet.');
  else {
    logActivity(db, req.user.id, 'forsiden', `${hl.KINDS[h.kind]}: ${h.title}`);
    req.flash('ok', `«${h.title}» vises nå på forsiden.`);
  }
  res.redirect(back(req));
});

function load(req, res) {
  const h = req.ctx.db.prepare('SELECT * FROM highlights WHERE id = ?').get(int(req.params.id));
  if (!h) { res.redirect(back(req)); return null; }
  return h;
}

router.post('/:id/ferdig', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const h = load(req, res); if (!h) return;
  db.prepare("UPDATE highlights SET done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.id, h.id);
  logActivity(db, req.user.id, 'forsiden', `${hl.KINDS[h.kind]} ferdig: ${h.title}`);
  req.flash('ok', `«${h.title}» er krysset av og vises ikke lenger på forsiden.`);
  res.redirect(back(req));
});

router.post('/:id/gjenapne', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const h = load(req, res); if (!h) return;
  db.prepare('UPDATE highlights SET done_at = NULL, done_by = NULL WHERE id = ?').run(h.id);
  res.redirect(back(req));
});

router.post('/:id/fjern', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const h = load(req, res); if (!h) return;
  db.prepare('DELETE FROM highlights WHERE id = ?').run(h.id);
  logActivity(db, req.user.id, 'forsiden', `Fjernet ${hl.KINDS[h.kind].toLowerCase()}: ${h.title}`);
  req.flash('ok', `«${h.title}» er fjernet fra forsiden.`);
  res.redirect(back(req));
});

module.exports = router;
