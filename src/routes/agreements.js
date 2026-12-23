'use strict';
/**
 * Inngåtte avtaler og kontrakter: avtalepart, periode, oppsigelse, vilkår og avtaledokument.
 * Ved lagring kan avtalen markeres på forsiden som frist (f.eks. oppsigelsesfrist) eller viktig avtalepunkt.
 */
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { logActivity, tx } = require('../db');
const { visibleDocuments, hasLevel } = require('../permissions');
const { str, int } = require('../helpers');
const hl = require('../highlights');

const router = express.Router();
router.use(requireLogin);

const FIELDS = ['title', 'counterparty', 'category', 'signed_date', 'start_date', 'end_date', 'notice', 'value', 'description'];
const DATES = ['signed_date', 'start_date', 'end_date'];

function fromBody(body) {
  const a = {};
  for (const f of FIELDS) a[f] = str(body[f]);
  for (const f of DATES) a[f] = hl.validDate(a[f]);
  a.document_id = int(body.document_id) || null;
  a.status = body.status === 'avsluttet' ? 'avsluttet' : 'aktiv';
  return a;
}

const formData = (req) => ({
  docs: visibleDocuments(req.ctx.db, req.user),
  categories: req.ctx.db.prepare("SELECT DISTINCT category FROM agreements WHERE category IS NOT NULL AND category != '' ORDER BY category").all().map((r) => r.category),
});

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const status = req.query.status === 'avsluttet' ? 'avsluttet' : req.query.status === 'alle' ? null : 'aktiv';
  const rows = db.prepare(`SELECT a.*, (SELECT COUNT(*) FROM highlights h WHERE h.source_type = 'avtale' AND h.source_id = a.id AND h.done_at IS NULL) AS open_points
                           FROM agreements a ${status ? 'WHERE a.status = ?' : ''} ORDER BY a.end_date IS NULL, a.end_date, a.title`).all(...(status ? [status] : []));
  res.render('agreements/list', { title: 'Avtaler', rows, status: status || 'alle' });
});

router.get('/ny', requireRole('styre'), (req, res) => {
  res.render('agreements/form', { title: 'Ny avtale', a: { status: 'aktiv' }, ...formData(req) });
});

function validate(a) {
  if (!a.title) return 'Avtalen må ha en tittel.';
  if (a.start_date && a.end_date && a.end_date < a.start_date) return 'Sluttdato kan ikke være før startdato.';
  return null;
}

/** Avtaledokumentet må være et dokument brukeren kan se. */
function checkDoc(req, a) {
  if (!a.document_id) return;
  const d = req.ctx.db.prepare('SELECT * FROM documents WHERE id = ?').get(a.document_id);
  if (!d || !hasLevel(req.ctx.db, req.user, d, 'read')) a.document_id = null;
}

router.post('/ny', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const a = fromBody(req.body);
  checkDoc(req, a);
  const error = validate(a);
  if (error) return res.status(400).render('agreements/form', { title: 'Ny avtale', a, error, ...formData(req) });
  const id = tx(db, () => {
    const newId = Number(db.prepare(`INSERT INTO agreements (${FIELDS.join(', ')}, document_id, status, created_by) VALUES (${FIELDS.map(() => '?').join(', ')}, ?, ?, ?)`)
      .run(...FIELDS.map((f) => a[f]), a.document_id, a.status, req.user.id).lastInsertRowid);
    hl.fromForm(db, req.body, { sourceType: 'avtale', sourceId: newId, defaultTitle: a.title, userId: req.user.id });
    return newId;
  });
  logActivity(db, req.user.id, 'avtale-opprettet', a.title);
  req.flash('ok', `Avtalen «${a.title}» er lagret.`);
  res.redirect(`/avtaler/${id}`);
});

function load(req, res) {
  const a = req.ctx.db.prepare(`SELECT a.*, u.name AS created_name FROM agreements a LEFT JOIN users u ON u.id = a.created_by WHERE a.id = ?`).get(int(req.params.id));
  if (!a) { res.status(404).render('error', { title: 'Fant ikke avtalen', message: 'Avtalen finnes ikke.' }); return null; }
  return a;
}

router.get('/:id', (req, res) => {
  const { db } = req.ctx;
  const a = load(req, res); if (!a) return;
  let doc = null;
  if (a.document_id) {
    const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(a.document_id);
    if (d && hasLevel(db, req.user, d, 'read')) doc = d;
  }
  res.render('agreements/show', { title: a.title, a, doc, hls: hl.forSource(db, 'avtale', a.id) });
});

router.get('/:id/rediger', requireRole('styre'), (req, res) => {
  const a = load(req, res); if (!a) return;
  res.render('agreements/form', { title: `Rediger ${a.title}`, a, ...formData(req) });
});

router.post('/:id/rediger', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const old = load(req, res); if (!old) return;
  const a = fromBody(req.body);
  checkDoc(req, a);
  const error = validate(a);
  if (error) return res.status(400).render('agreements/form', { title: `Rediger ${old.title}`, a: { ...a, id: old.id }, error, ...formData(req) });
  tx(db, () => {
    db.prepare(`UPDATE agreements SET ${FIELDS.map((f) => `${f} = ?`).join(', ')}, document_id = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(...FIELDS.map((f) => a[f]), a.document_id, a.status, old.id);
    hl.fromForm(db, req.body, { sourceType: 'avtale', sourceId: old.id, defaultTitle: a.title, userId: req.user.id });
  });
  logActivity(db, req.user.id, 'avtale-endret', a.title);
  req.flash('ok', 'Avtalen er lagret.');
  res.redirect(`/avtaler/${old.id}`);
});

router.post('/:id/slett', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const a = load(req, res); if (!a) return;
  tx(db, () => {
    hl.removeForSource(db, 'avtale', a.id);
    db.prepare('DELETE FROM agreements WHERE id = ?').run(a.id);
  });
  logActivity(db, req.user.id, 'avtale-slettet', a.title);
  req.flash('ok', `Avtalen «${a.title}» er slettet. Avtaledokumentet ligger fortsatt under Dokumenter.`);
  res.redirect('/avtaler');
});

module.exports = router;
