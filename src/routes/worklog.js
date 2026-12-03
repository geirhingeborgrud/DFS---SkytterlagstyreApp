'use strict';
/**
 * Arbeidslogg (/arbeidslogg): utført arbeid med loggnummer, dato, hvem, innhold, kategori og eventuelt oppgavenummer.
 * Tillitsvalgte og Skytterlagadmin fører inn; Revisor leser og kan eksportere.
 */
const express = require('express');
const { requireLogin, requireRole } = require('../auth');
const { str, int, today, fmtDate, fmtDateTime } = require('../helpers');
const { logActivity } = require('../db');
const { fiscalPeriod, fiscalYearOf, currentFiscalYear } = require('../fiscal');
const { csv } = require('../readable-export');
const workLog = require('../work-log');

const router = express.Router();
router.use(requireLogin);

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Leser filtrene fra adressen. Uten valgt år vises regnskapsåret vi er i nå. */
function readFilters(req) {
  const { db } = req.app.locals.ctx;
  const q = req.query;
  const allYears = q.ar === 'alle';
  const year = allYears ? null : (int(q.ar) || fiscalYearOf(db, today()));
  return {
    allYears,
    year,
    period: year ? fiscalPeriod(db, year) : null,
    category: int(q.kategori),
    person: int(q.person),
    task: int(q.oppgave),
    search: str(q.sok),
  };
}

function query(db, f, { ignoreCategory = false } = {}) {
  let sql = `SELECT w.*, c.name AS category, uc.name AS created_name, uu.name AS updated_name, t.status AS task_status
             FROM work_log w
             LEFT JOIN work_log_categories c ON c.id = w.category_id
             LEFT JOIN users uc ON uc.id = w.created_by
             LEFT JOIN users uu ON uu.id = w.updated_by
             LEFT JOIN tasks t ON t.id = w.task_id
             WHERE 1 = 1`;
  const p = [];
  // Filtrert på oppgave: vis hele historikken for oppgaven, uansett år
  if (f.task) { sql += ' AND w.task_id = ?'; p.push(f.task); } else if (f.period) { sql += ' AND w.done_date BETWEEN ? AND ?'; p.push(f.period.from, f.period.to); }
  if (f.category && !ignoreCategory) { sql += ' AND w.category_id = ?'; p.push(f.category); }
  if (f.person) { sql += ' AND w.performed_by = ?'; p.push(f.person); }
  if (f.search) {
    const s = `%${f.search}%`;
    const n = int(f.search.replace(/^#/, ''));
    sql += ' AND (w.content LIKE ? OR w.reference LIKE ? OR w.task_title LIKE ? OR w.performed_name LIKE ?' + (n ? ' OR w.id = ? OR w.task_id = ?' : '') + ')';
    p.push(s, s, s, s);
    if (n) p.push(n, n);
  }
  sql += ' ORDER BY w.done_date DESC, w.id DESC';
  return db.prepare(sql).all(...p);
}

function yearOptions(db) {
  const years = new Set([fiscalYearOf(db, today())]);
  for (const r of db.prepare('SELECT DISTINCT substr(done_date, 1, 7) AS ym FROM work_log').all()) {
    if (/^\d{4}-\d{2}$/.test(r.ym)) years.add(fiscalYearOf(db, `${r.ym}-01`));
  }
  return [...years].sort((a, b) => b - a).map((y) => ({ y, name: fiscalPeriod(db, y).name }));
}

router.get('/', (req, res) => {
  const { db } = req.app.locals.ctx;
  const f = readFilters(req);
  const entries = query(db, f);
  const byCategory = new Map();
  for (const e of query(db, f, { ignoreCategory: true })) byCategory.set(e.category_id, (byCategory.get(e.category_id) || 0) + 1);
  const allCategories = workLog.categories(db, { all: true });
  const users = db.prepare('SELECT id, name FROM users WHERE active = 1 ORDER BY name').all();
  const tasks = db.prepare("SELECT id, title, status, category_id FROM tasks ORDER BY status = 'ferdig', id DESC LIMIT 300").all();
  const filterTask = f.task ? db.prepare('SELECT id, title, status FROM tasks WHERE id = ?').get(f.task) : null;
  res.render('worklog', {
    title: 'Arbeidslogg',
    f,
    entries,
    byCategory,
    categories: workLog.categories(db),
    allCategories,
    users,
    tasks,
    filterTask,
    years: yearOptions(db),
    currentYear: currentFiscalYear(db),
    canEdit: (e) => workLog.canEditEntry(req.user, e),
    now: today(),
    prefillTask: int(req.query.ny) ? f.task : null,
  });
});

router.get('/eksport.csv', (req, res) => {
  const { db } = req.app.locals.ctx;
  const f = readFilters(req);
  const rows = query(db, f).reverse();
  const body = csv(
    ['Nr.', 'Dato', 'Kategori', 'Innhold', 'Referanse', 'Oppgave nr.', 'Oppgave', 'Utført av', 'Kilde', 'Registrert', 'Registrert av', 'Endret', 'Endret av'],
    rows.map((e) => [e.id, fmtDate(e.done_date), e.category || '', e.content, e.reference, e.task_id, e.task_title, e.performed_name,
      e.source === 'oppgave' ? 'Ferdig oppgave' : 'Ført inn', fmtDateTime(e.created_at), e.created_name, e.updated_at ? fmtDateTime(e.updated_at) : '', e.updated_name]),
  );
  const name = f.task ? `arbeidslogg-oppgave-${f.task}` : `arbeidslogg-${f.period ? f.period.name.replace('/', '-') : 'alle'}`;
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}.csv"`);
  res.send(body);
});

/** Leser og sjekker felt fra skjemaet. Returnerer { values } eller { error }. */
function readEntry(req) {
  const { db } = req.app.locals.ctx;
  const date = str(req.body.done_date);
  if (!date || !ISO.test(date)) return { error: 'Velg en gyldig dato.' };
  if (date > today()) return { error: 'Datoen kan ikke være frem i tid. Arbeidsloggen er for arbeid som er utført.' };
  const content = str(req.body.content);
  if (!content) return { error: 'Skriv hva som ble gjort.' };
  const category = db.prepare('SELECT id FROM work_log_categories WHERE id = ?').get(int(req.body.category_id));
  if (!category) return { error: 'Velg en kategori.' };
  let performedBy = null;
  let performedName = str(req.body.performed_other);
  const u = int(req.body.performed_by) ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(int(req.body.performed_by)) : null;
  if (u) { performedBy = u.id; performedName = u.name; }
  if (!performedName) return { error: 'Velg hvem som utførte arbeidet, eller skriv navnet.' };
  const task = int(req.body.task_id) ? db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(int(req.body.task_id)) : null;
  if (int(req.body.task_id) && !task) return { error: `Fant ikke oppgave #${int(req.body.task_id)}.` };
  return {
    values: {
      date, content, category: category.id, performedBy, performedName,
      reference: str(req.body.reference), taskId: task ? task.id : null, taskTitle: task ? task.title : null,
    },
  };
}

function back(req, extra = '') {
  const q = new URLSearchParams();
  for (const k of ['ar', 'kategori', 'person', 'oppgave', 'sok']) if (str(req.body[`f_${k}`])) q.set(k, str(req.body[`f_${k}`]));
  const s = q.toString();
  return `/arbeidslogg${s ? `?${s}` : ''}${extra}`;
}

router.post('/', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const { values: v, error } = readEntry(req);
  if (error) { req.flash('error', error); return res.redirect(back(req)); }
  const r = db.prepare(`INSERT INTO work_log (done_date, category_id, performed_by, performed_name, content, reference, task_id, task_title, source, created_by)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manuell', ?)`)
    .run(v.date, v.category, v.performedBy, v.performedName, v.content, v.reference, v.taskId, v.taskTitle, req.user.id);
  logActivity(db, req.user.id, 'arbeidslogg', `#${r.lastInsertRowid}`);
  req.flash('ok', `Ført i arbeidsloggen som #${r.lastInsertRowid}.`);
  res.redirect(back(req, `#logg-${r.lastInsertRowid}`));
});

// ---- Kategorier (Skytterlagadmin) -------------------------------------------------

router.post('/kategorier', requireRole('admin'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const name = str(req.body.name);
  if (!name) { req.flash('error', 'Kategorien må ha et navn.'); return res.redirect('/arbeidslogg#kategorier'); }
  if (db.prepare('SELECT 1 FROM work_log_categories WHERE name = ? COLLATE NOCASE').get(name)) {
    req.flash('error', `Kategorien «${name}» finnes allerede.`);
    return res.redirect('/arbeidslogg#kategorier');
  }
  const sort = int(req.body.sort) ?? db.prepare('SELECT COALESCE(MAX(sort), 0) + 10 AS n FROM work_log_categories').get().n;
  db.prepare('INSERT INTO work_log_categories (name, description, sort) VALUES (?, ?, ?)').run(name, str(req.body.description), sort);
  req.flash('ok', `Kategorien «${name}» er lagt til.`);
  res.redirect('/arbeidslogg#kategorier');
});

router.post('/kategorier/:id', requireRole('admin'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const c = db.prepare('SELECT * FROM work_log_categories WHERE id = ?').get(int(req.params.id));
  if (!c) return res.redirect('/arbeidslogg#kategorier');
  const name = str(req.body.name) || c.name;
  if (db.prepare('SELECT 1 FROM work_log_categories WHERE name = ? COLLATE NOCASE AND id != ?').get(name, c.id)) {
    req.flash('error', `Kategorien «${name}» finnes allerede.`);
    return res.redirect('/arbeidslogg#kategorier');
  }
  db.prepare('UPDATE work_log_categories SET name = ?, description = ?, sort = ?, active = ? WHERE id = ?')
    .run(name, str(req.body.description), int(req.body.sort) ?? c.sort, req.body.active === '0' ? 0 : 1, c.id);
  req.flash('ok', `Kategorien «${name}» er lagret.`);
  res.redirect('/arbeidslogg#kategorier');
});

// ---- Endre og slette logglinjer ---------------------------------------------------

router.post('/:id', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const e = db.prepare('SELECT * FROM work_log WHERE id = ?').get(int(req.params.id));
  if (!e) return res.redirect(back(req));
  if (!workLog.canEditEntry(req.user, e)) {
    return res.status(403).render('error', { title: 'Ingen tilgang', message: 'Bare den som førte inn linjen, den som utførte arbeidet, eller Skytterlagadmin kan endre den.' });
  }
  const { values: v, error } = readEntry(req);
  if (error) { req.flash('error', error); return res.redirect(back(req, `#logg-${e.id}`)); }
  // En linje fra en ferdig oppgave forblir koblet til oppgaven
  if (e.source === 'oppgave') { v.taskId = e.task_id; v.taskTitle = e.task_title; }
  db.prepare(`UPDATE work_log SET done_date = ?, category_id = ?, performed_by = ?, performed_name = ?, content = ?, reference = ?, task_id = ?, task_title = ?,
              updated_by = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(v.date, v.category, v.performedBy, v.performedName, v.content, v.reference, v.taskId, v.taskTitle, req.user.id, e.id);
  // Det som sto før, tas vare på i aktivitetsloggen, så endringer kan spores
  logActivity(db, req.user.id, 'arbeidslogg-endret', `#${e.id} før endring: ${e.done_date} · ${e.performed_name || ''} · ${e.content}${e.reference ? ` · ref. ${e.reference}` : ''}`.slice(0, 2000));
  req.flash('ok', `Logglinje #${e.id} er lagret.`);
  res.redirect(back(req, `#logg-${e.id}`));
});

router.post('/:id/slett', requireRole('admin'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const e = db.prepare('SELECT * FROM work_log WHERE id = ?').get(int(req.params.id));
  if (e) {
    db.prepare('DELETE FROM work_log WHERE id = ?').run(e.id);
    logActivity(db, req.user.id, 'arbeidslogg-slettet', `#${e.id}: ${e.done_date} · ${e.performed_name || ''} · ${e.content}`.slice(0, 2000));
    req.flash('ok', `Logglinje #${e.id} er slettet.`);
  }
  res.redirect(back(req));
});

module.exports = router;
