'use strict';
/**
 * Påminnelser på forsiden (/paminnelser).
 *  - Tillitsvalgte og Skytterlagadmin trykker «Sjekket»: tidspunkt og navn lagres, og det føres i arbeidsloggen.
 *  - Skytterlagadmin legger til, endrer, skjuler og sletter påminnelser (vises under Administrasjon).
 */
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { str, int, today, asArray, BOARD_ROLES } = require('../helpers');
const { logActivity } = require('../db');
const workLog = require('../work-log');

const router = express.Router();
router.use(requireLogin);

/** Ansvarlige verv fra avkrysningsboksene, lagret kommaseparert. */
const responsible = (v) => asArray(v).filter((k) => BOARD_ROLES[k]).join(',') || null;

function categoryId(db, v) {
  const id = int(v);
  return id && db.prepare('SELECT 1 FROM work_log_categories WHERE id = ?').get(id) ? id : null;
}

router.post('/:id/sjekket', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const r = db.prepare('SELECT * FROM reminders WHERE id = ? AND active = 1').get(int(req.params.id));
  if (!r) return res.redirect('/');
  const note = str(req.body.note);
  db.prepare("UPDATE reminders SET last_checked_at = datetime('now'), last_checked_by = ?, last_checked_name = ? WHERE id = ?")
    .run(req.user.id, req.user.name, r.id);
  const entry = db.prepare(`INSERT INTO work_log (done_date, category_id, performed_by, performed_name, content, source, created_by)
                            VALUES (?, ?, ?, ?, ?, 'manuell', ?)`)
    .run(today(), r.category_id || workLog.defaultTaskCategory(db), req.user.id, req.user.name,
      `Påminnelse sjekket: ${r.text}${note ? `\n${note}` : ''}`, req.user.id).lastInsertRowid;
  req.flash('ok', `«${r.text}» er markert som sjekket og ført i arbeidsloggen som #${entry}.`);
  res.redirect('/#paminnelser');
});

// ---- Skytterlagadmin -----------------------------------------------------------------

router.post('/', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const text = str(req.body.text);
  if (!text) { req.flash('error', 'Skriv teksten i påminnelsen.'); return res.redirect('/admin#paminnelser'); }
  const sort = int(req.body.sort) ?? db.prepare('SELECT COALESCE(MAX(sort), 0) + 10 AS n FROM reminders').get().n;
  db.prepare('INSERT INTO reminders (text, details, sort, category_id, responsible) VALUES (?, ?, ?, ?, ?)')
    .run(text, str(req.body.details), sort, categoryId(db, req.body.category_id), responsible(req.body.responsible));
  logActivity(db, req.user.id, 'paminnelse-ny', text);
  req.flash('ok', 'Påminnelsen er lagt til og vises på forsiden.');
  res.redirect('/admin#paminnelser');
});

router.post('/:id', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(int(req.params.id));
  if (!r) return res.redirect('/admin#paminnelser');
  db.prepare('UPDATE reminders SET text = ?, details = ?, sort = ?, category_id = ?, active = ?, responsible = ? WHERE id = ?')
    .run(str(req.body.text) || r.text, str(req.body.details), int(req.body.sort) ?? r.sort, categoryId(db, req.body.category_id),
      req.body.active === '1' ? 1 : 0, responsible(req.body.responsible), r.id);
  req.flash('ok', req.body.active === '1' ? 'Påminnelsen er lagret og vises på forsiden.' : 'Påminnelsen er lagret og vises ikke på forsiden.');
  res.redirect('/admin#paminnelser');
});

router.post('/:id/slett', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(int(req.params.id));
  if (r) {
    db.prepare('DELETE FROM reminders WHERE id = ?').run(r.id);
    logActivity(db, req.user.id, 'paminnelse-slettet', r.text);
    req.flash('ok', 'Påminnelsen er slettet.');
  }
  res.redirect('/admin#paminnelser');
});

module.exports = router;
