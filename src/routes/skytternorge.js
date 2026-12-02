'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');
const { tx, logActivity, getSetting, setSetting, folderIdByKey, ensureSubfolder } = require('../db');
const { hasLevel } = require('../permissions');
const { requireLogin, requireRole, verifyCsrf } = require('../auth');
const { str, int, today, asArray } = require('../helpers');
const sb = require('../skytterbok');

/**
 * SkytterNorge: Skytterboka (visning + tekstsøk), Skytebaneguiden og kurskalender.
 */
const router = express.Router();
router.use(requireLogin);

const DEFAULT_RANGE_GUIDE = 'https://skytebaneguide.no/';
const COURSE_TYPES = ['Skyteleder', 'Standplassleder', 'Baneleder', 'Instruktør', 'Trener', 'Dommer', 'Våpenkurs / sikkerhetskurs', 'Lagsleder / tillitsvalgt', 'Annet'];
const PART_STATUS = { pameldt: 'Påmeldt', bestatt: 'Bestått', ikke_bestatt: 'Ikke bestått', trukket: 'Trukket' };

function safeUrl(u) {
  const s = str(u);
  if (!s) return null;
  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try { const x = new URL(withProto); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; }
}

// ---- Skytterboka ------------------------------------------------------------

const uploaders = new Map();
function pdfUpload(req, res, next) {
  const dir = req.app.locals.ctx.uploadDir;
  if (!uploaders.has(dir)) {
    uploaders.set(dir, multer({
      storage: multer.diskStorage({ destination: dir, filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex')) }),
      limits: { fileSize: 200 * 1024 * 1024, files: 1 },
      defParamCharset: 'utf8',
    }));
  }
  uploaders.get(dir).single('pdf')(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).render('error', { title: 'For stor fil', message: 'PDF-en er for stor (maks 200 MB).' });
    }
    if (err) return next(err);
    let ok = false;
    verifyCsrf(req, res, () => { ok = true; });
    if (ok) return next();
    if (req.file) fs.rm(req.file.path, { force: true }, () => {});
  });
}

function books(db) {
  return db.prepare(`SELECT b.*, (SELECT COUNT(*) FROM reference_pages p WHERE p.book_id = b.id) AS indexed_pages
                     FROM reference_books b ORDER BY b.year DESC, b.id DESC`).all();
}

router.get('/', (req, res) => res.redirect('/skytternorge/skytterboka'));

router.get('/skytterboka', (req, res) => {
  const { db } = req.app.locals.ctx;
  const all = books(db);
  const bookId = int(req.query.bok);
  const current = all.find((b) => b.id === bookId) || all[0] || null;
  const q = str(req.query.q);
  const scope = req.query.alle === '1' ? null : current && current.id;
  const result = q ? sb.search(db, q, { bookId: scope }) : null;
  res.render('skytternorge/skytterboka', {
    title: 'Skytterboka', books: all, current, q, result, searchAll: req.query.alle === '1',
    embed: current && sb.issuuEmbed(current.issuu_url), issuuPage: sb.issuuPage,
  });
});

router.post('/skytterboka', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const title = str(req.body.title);
  const issuu = safeUrl(req.body.issuu_url);
  if (!title) { req.flash('error', 'Gi boka et navn, f.eks. «Skytterboka 2028».'); return res.redirect('/skytternorge/skytterboka'); }
  if (req.body.issuu_url && (!issuu || !sb.parseIssuu(issuu))) {
    req.flash('error', 'Issuu-lenken må ha formen https://issuu.com/<utgiver>/docs/<dokument>.'); return res.redirect('/skytternorge/skytterboka');
  }
  const r = db.prepare('INSERT INTO reference_books (title, year, issuu_url) VALUES (?, ?, ?)').run(title, int(req.body.year), issuu);
  logActivity(db, req.user.id, 'skytterbok-opprettet', title);
  res.redirect(`/skytternorge/skytterboka?bok=${r.lastInsertRowid}`);
});

router.post('/skytterboka/:id', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const b = db.prepare('SELECT * FROM reference_books WHERE id = ?').get(int(req.params.id));
  if (!b) return res.redirect('/skytternorge/skytterboka');
  if (req.body.delete === '1') {
    db.prepare('DELETE FROM reference_books WHERE id = ?').run(b.id);
    logActivity(db, req.user.id, 'skytterbok-slettet', b.title);
    req.flash('ok', `«${b.title}» er fjernet fra SkytterNorge. En opplastet PDF ligger fortsatt under Dokumenter.`);
    return res.redirect('/skytternorge/skytterboka');
  }
  const issuu = safeUrl(req.body.issuu_url);
  if (req.body.issuu_url && (!issuu || !sb.parseIssuu(issuu))) {
    req.flash('error', 'Issuu-lenken må ha formen https://issuu.com/<utgiver>/docs/<dokument>.');
    return res.redirect(`/skytternorge/skytterboka?bok=${b.id}`);
  }
  db.prepare('UPDATE reference_books SET title = ?, year = ?, issuu_url = ?, page_offset = ? WHERE id = ?')
    .run(str(req.body.title) || b.title, int(req.body.year), issuu, int(req.body.page_offset) || 0, b.id);
  req.flash('ok', 'Lagret.');
  res.redirect(`/skytternorge/skytterboka?bok=${b.id}`);
});

/** Laster opp PDF, lagrer den i Dokumenter → Skytterboka og indekserer teksten side for side. */
router.post('/skytterboka/:id/pdf', requireRole('styre'), pdfUpload, async (req, res, next) => {
  const { db } = req.app.locals.ctx;
  const b = db.prepare('SELECT * FROM reference_books WHERE id = ?').get(int(req.params.id));
  const cleanup = () => req.file && fs.rm(req.file.path, { force: true }, () => {});
  try {
    if (!b) { cleanup(); return res.redirect('/skytternorge/skytterboka'); }
    if (!req.file) { req.flash('error', 'Velg en PDF-fil.'); return res.redirect(`/skytternorge/skytterboka?bok=${b.id}`); }
    const buf = await fs.promises.readFile(req.file.path);
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      cleanup(); req.flash('error', 'Filen er ikke en PDF.'); return res.redirect(`/skytternorge/skytterboka?bok=${b.id}`);
    }
    let pages;
    try { pages = await sb.extractPages(buf); } catch (e) {
      cleanup(); req.flash('error', `Kunne ikke lese PDF-en: ${e.message}`); return res.redirect(`/skytternorge/skytterboka?bok=${b.id}`);
    }
    const withText = pages.filter((p) => p.text.length > 0).length;
    tx(db, () => {
      // Lagre PDF-en som dokument (ny versjon hvis boka har en fra før)
      let docId = b.document_id && db.prepare('SELECT id FROM documents WHERE id = ?').get(b.document_id) ? b.document_id : null;
      if (!docId) {
        docId = Number(db.prepare("INSERT INTO documents (title, description, folder_id, owner_id, default_access) VALUES (?, ?, ?, ?, 'read')")
          .run(b.title, 'Søkbar under SkytterNorge → Skytterboka.', folderIdByKey(db, 'skytterboka'), req.user.id).lastInsertRowid);
      }
      const v = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM document_versions WHERE document_id = ?').get(docId).v;
      const vr = db.prepare(`INSERT INTO document_versions (document_id, version, stored_name, original_name, mime, size, uploaded_by)
                             VALUES (?, ?, ?, ?, 'application/pdf', ?, ?)`).run(docId, v, req.file.filename, req.file.originalname, req.file.size, req.user.id);
      db.prepare("UPDATE documents SET current_version_id = ?, updated_at = datetime('now') WHERE id = ?").run(vr.lastInsertRowid, docId);

      db.prepare('DELETE FROM reference_pages WHERE book_id = ?').run(b.id);
      const ins = db.prepare('INSERT INTO reference_pages (book_id, page, text, norm) VALUES (?, ?, ?, ?)');
      for (const p of pages) ins.run(b.id, p.page, p.text, sb.normalize(p.text));
      db.prepare("UPDATE reference_books SET document_id = ?, page_count = ?, indexed_at = datetime('now') WHERE id = ?").run(docId, pages.length, b.id);
    });
    logActivity(db, req.user.id, 'skytterbok-indeksert', `${b.title}: ${pages.length} sider`);
    if (!withText) req.flash('error', `PDF-en er lagret (${pages.length} sider), men inneholder ingen søkbar tekst – den er trolig skannet som bilder.`);
    else req.flash('ok', `${b.title} er klar for søk: ${withText} av ${pages.length} sider har tekst.`);
    res.redirect(`/skytternorge/skytterboka?bok=${b.id}`);
  } catch (e) { cleanup(); next(e); }
});

/** Hele teksten på én side (for å lese treffet i sammenheng). */
router.get('/skytterboka/:id/side/:page', (req, res) => {
  const { db } = req.app.locals.ctx;
  const b = db.prepare('SELECT * FROM reference_books WHERE id = ?').get(int(req.params.id));
  const page = int(req.params.page);
  const p = b && db.prepare('SELECT * FROM reference_pages WHERE book_id = ? AND page = ?').get(b.id, page);
  if (!p) return res.status(404).render('error', { title: 'Ikke funnet', message: 'Siden finnes ikke.' });
  const q = str(req.query.q);
  const terms = sb.parseQuery(q);
  const segs = terms.length ? sb.snippets(p.text, p.norm, terms, { max: 1, radius: 1e9 })[0] : null;
  res.render('skytternorge/page', {
    title: `${b.title} – side ${page}`, book: b, page, q, text: p.text, segs, printedPage: page - (b.page_offset || 0),
    prev: page > 1 ? page - 1 : null, next: page < (b.page_count || 0) ? page + 1 : null, issuuPage: sb.issuuPage,
  });
});

// ---- Skytebaneguiden -------------------------------------------------------

router.get('/skytebaneguide', (req, res) => {
  const { db } = req.app.locals.ctx;
  res.render('skytternorge/rangeguide', {
    title: 'Skytebaneguiden',
    guideUrl: getSetting(db, 'range_guide_url', DEFAULT_RANGE_GUIDE),
    ownRange: getSetting(db, 'own_range_url', ''),
  });
});

router.post('/skytebaneguide', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const guide = safeUrl(req.body.guide_url) || DEFAULT_RANGE_GUIDE;
  setSetting(db, 'range_guide_url', guide);
  setSetting(db, 'own_range_url', safeUrl(req.body.own_range_url) || '');
  req.flash('ok', 'Lenkene er lagret.');
  res.redirect('/skytternorge/skytebaneguide');
});

// ---- Standplassleder ----------------------------------------------------------

const DISCIPLINES = { bane: 'Bane', felt: 'Felt', annet: 'Annet' };
/** Hvilke hold/baner instruksene i hver gren gjelder for. */
const DISCIPLINE_SCOPE = {
  bane: 'Gjelder 100 m, 200 m og 300 m ute, og innendørs 15 m og 50 m.',
  felt: 'Gjelder feltskyting (finfelt og grovfelt).',
  annet: '',
};

function loadProgram(req, res) {
  const p = req.app.locals.ctx.db.prepare(`SELECT r.*, u.name AS reviewed_by_name, e.name AS updated_by_name FROM range_programs r
                                          LEFT JOIN users u ON u.id = r.reviewed_by LEFT JOIN users e ON e.id = r.updated_by
                                          WHERE r.id = ?`).get(int(req.params.id));
  if (!p) res.status(404).render('error', { title: 'Ikke funnet', message: 'Programmet finnes ikke.' });
  return p;
}

/** Egen dokumentmappe per program under «Standplasslederinstrukser». */
function programFolder(db, p) {
  if (p.folder_id && db.prepare('SELECT 1 FROM folders WHERE id = ?').get(p.folder_id)) return p.folder_id;
  const id = ensureSubfolder(db, 'standplassleder', `${DISCIPLINES[p.discipline]} – ${p.name}`);
  db.prepare('UPDATE range_programs SET folder_id = ? WHERE id = ?').run(id, p.id);
  return id;
}

router.get('/standplassleder', (req, res) => {
  const { db } = req.app.locals.ctx;
  const programs = db.prepare(`SELECT r.*, (SELECT COUNT(*) FROM documents d WHERE d.folder_id = r.folder_id) AS docs
                               FROM range_programs r ORDER BY r.sort, r.name`).all();
  const groups = Object.entries(DISCIPLINES).map(([k, label]) => ({ key: k, label, programs: programs.filter((p) => p.discipline === k) }))
    .filter((g) => g.programs.length || g.key !== 'annet');
  res.render('skytternorge/rangeofficer', { title: 'Standplassleder', groups, DISCIPLINES, DISCIPLINE_SCOPE });
});

router.post('/standplassleder', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const name = str(req.body.name);
  const discipline = DISCIPLINES[req.body.discipline] ? req.body.discipline : 'bane';
  if (!name) { req.flash('error', 'Gi programmet et navn.'); return res.redirect('/skytternorge/standplassleder'); }
  const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM range_programs').get().n;
  const r = db.prepare('INSERT INTO range_programs (discipline, name, description, search_terms, sort) VALUES (?, ?, ?, ?, ?)')
    .run(discipline, name, str(req.body.description), `standplassleder ${name.toLowerCase()}`, sort);
  logActivity(db, req.user.id, 'standplassleder-program', name);
  res.redirect(`/skytternorge/standplassleder/${r.lastInsertRowid}`);
});

router.get('/standplassleder/:id', (req, res) => {
  const { db } = req.app.locals.ctx;
  const p = loadProgram(req, res);
  if (!p) return;
  const folderId = res.locals.canWrite ? programFolder(db, p) : p.folder_id;
  const docs = folderId ? db.prepare('SELECT * FROM documents WHERE folder_id = ? ORDER BY title').all(folderId).filter((d) => hasLevel(db, req.user, d, 'read')) : [];
  // Treff i Skytterboka (nyeste indekserte utgave) for programmets søkeord
  const book = db.prepare(`SELECT * FROM reference_books b WHERE EXISTS (SELECT 1 FROM reference_pages p WHERE p.book_id = b.id)
                           ORDER BY b.year DESC, b.id DESC LIMIT 1`).get();
  const terms = p.search_terms || p.name;
  const hits = book && terms ? sb.search(db, terms, { bookId: book.id }) : null;
  res.render('skytternorge/rangeofficer-program', {
    title: `Standplassleder – ${p.name}`, program: p, docs, folderId, book, hits, terms, DISCIPLINES, DISCIPLINE_SCOPE, issuuPage: sb.issuuPage,
  });
});

router.get('/standplassleder/:id/skriv-ut', (req, res) => {
  const p = loadProgram(req, res);
  if (!p) return;
  res.render('skytternorge/rangeofficer-print', { title: `Standplassleder – ${p.name}`, program: p, DISCIPLINES, DISCIPLINE_SCOPE, print: true });
});

router.post('/standplassleder/:id', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const p = loadProgram(req, res);
  if (!p) return;
  if (req.body.delete === '1') {
    db.prepare('DELETE FROM range_programs WHERE id = ?').run(p.id);
    logActivity(db, req.user.id, 'standplassleder-slettet', p.name);
    req.flash('ok', `«${p.name}» er fjernet. Dokumentmappen er beholdt.`);
    return res.redirect('/skytternorge/standplassleder');
  }
  const instruction = req.body.instruction != null ? String(req.body.instruction).replace(/\r\n/g, '\n').trim() || null : p.instruction;
  const changed = instruction !== p.instruction;
  const reviewed = req.body.reviewed === '1';
  db.prepare(`UPDATE range_programs SET discipline = ?, name = ?, description = ?, instruction = ?, source = ?, search_terms = ?,
              updated_at = CASE WHEN ? THEN datetime('now') ELSE updated_at END, updated_by = CASE WHEN ? THEN ? ELSE updated_by END,
              reviewed_at = CASE WHEN ? THEN datetime('now') WHEN ? THEN NULL ELSE reviewed_at END,
              reviewed_by = CASE WHEN ? THEN ? WHEN ? THEN NULL ELSE reviewed_by END
              WHERE id = ?`)
    .run(DISCIPLINES[req.body.discipline] ? req.body.discipline : p.discipline, str(req.body.name) || p.name, str(req.body.description),
      instruction, str(req.body.source), str(req.body.search_terms), changed ? 1 : 0, changed ? 1 : 0, req.user.id,
      // Endret tekst uten ny kontroll nullstiller «kontrollert»
      reviewed ? 1 : 0, changed ? 1 : 0, reviewed ? 1 : 0, req.user.id, changed ? 1 : 0, p.id);
  logActivity(db, req.user.id, 'standplassleder-endret', `${p.name}${changed ? ' (instruks endret)' : ''}${reviewed ? ' (kontrollert)' : ''}`);
  req.flash('ok', reviewed ? 'Lagret og markert som kontrollert mot gjeldende regelverk.' : 'Lagret.');
  res.redirect(`/skytternorge/standplassleder/${p.id}`);
});

// ---- Kurskalender ----------------------------------------------------------

const COURSE_FIELDS = ['title', 'course_type', 'date', 'end_date', 'start_time', 'location', 'organizer', 'signup_deadline', 'url', 'notes'];
function courseFromBody(body) {
  const c = {};
  for (const f of COURSE_FIELDS) c[f] = str(body[f]);
  c.url = c.url ? safeUrl(c.url) : null;
  return c;
}

router.get('/kurs', (req, res) => {
  const { db } = req.app.locals.ctx;
  const now = today();
  const all = db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM course_participants p WHERE p.course_id = c.id AND p.status != 'trukket') AS participants,
      (SELECT COUNT(*) FROM course_participants p WHERE p.course_id = c.id AND p.status = 'bestatt') AS passed
    FROM courses c ORDER BY c.date`).all();
  // Oversikt over hvem i laget som har bestått hvilke kurs
  const qualified = db.prepare(`SELECT c.course_type, m.id AS member_id, m.first_name, m.last_name, MAX(c.date) AS date
                                FROM course_participants p JOIN courses c ON c.id = p.course_id JOIN members m ON m.id = p.member_id
                                WHERE p.status = 'bestatt' AND m.active = 1
                                GROUP BY c.course_type, m.id ORDER BY c.course_type, m.last_name`).all();
  const byType = {};
  for (const q of qualified) (byType[q.course_type || 'Annet'] ||= []).push(q);
  res.render('skytternorge/courses', {
    title: 'Kurskalender', upcoming: all.filter((c) => (c.end_date || c.date) >= now), past: all.filter((c) => (c.end_date || c.date) < now).reverse(),
    byType, COURSE_TYPES, now, dfsCourseUrl: getSetting(db, 'dfs_course_url', ''),
  });
});

router.post('/kurs/lenke', requireRole('styre'), (req, res) => {
  setSetting(req.app.locals.ctx.db, 'dfs_course_url', safeUrl(req.body.dfs_course_url) || '');
  req.flash('ok', 'Lenken er lagret.');
  res.redirect('/skytternorge/kurs');
});

router.post('/kurs', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const c = courseFromBody(req.body);
  if (!c.title || !c.date) { req.flash('error', 'Oppgi kursnavn og dato.'); return res.redirect('/skytternorge/kurs'); }
  const r = db.prepare(`INSERT INTO courses (${COURSE_FIELDS.join(', ')}) VALUES (${COURSE_FIELDS.map(() => '?').join(', ')})`).run(...COURSE_FIELDS.map((f) => c[f]));
  logActivity(db, req.user.id, 'kurs-opprettet', c.title);
  res.redirect(`/skytternorge/kurs/${r.lastInsertRowid}`);
});

router.get('/kurs/:id', (req, res) => {
  const { db } = req.app.locals.ctx;
  const c = db.prepare('SELECT * FROM courses WHERE id = ?').get(int(req.params.id));
  if (!c) return res.status(404).render('error', { title: 'Ikke funnet', message: 'Kurset finnes ikke.' });
  const participants = db.prepare(`SELECT p.*, m.first_name, m.last_name, m.shooter_id, m.email FROM course_participants p
                                   JOIN members m ON m.id = p.member_id WHERE p.course_id = ? ORDER BY m.last_name, m.first_name`).all(c.id);
  const ids = new Set(participants.map((p) => p.member_id));
  const members = res.locals.canWrite
    ? db.prepare('SELECT id, first_name, last_name FROM members WHERE active = 1 ORDER BY last_name, first_name').all().filter((m) => !ids.has(m.id))
    : [];
  res.render('skytternorge/course', { title: c.title, course: c, participants, members, COURSE_TYPES, PART_STATUS });
});

router.post('/kurs/:id', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const old = db.prepare('SELECT * FROM courses WHERE id = ?').get(int(req.params.id));
  if (!old) return res.redirect('/skytternorge/kurs');
  if (req.body.delete === '1') {
    db.prepare('DELETE FROM courses WHERE id = ?').run(old.id);
    req.flash('ok', 'Kurset er slettet.');
    return res.redirect('/skytternorge/kurs');
  }
  const c = courseFromBody(req.body);
  c.title = c.title || old.title;
  c.date = c.date || old.date;
  db.prepare(`UPDATE courses SET ${COURSE_FIELDS.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`).run(...COURSE_FIELDS.map((f) => c[f]), old.id);
  req.flash('ok', 'Kurset er lagret.');
  res.redirect(`/skytternorge/kurs/${old.id}`);
});

router.post('/kurs/:id/deltakere', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const id = int(req.params.id);
  for (const mid of asArray(req.body.member_ids).map(Number)) {
    db.prepare('INSERT OR IGNORE INTO course_participants (course_id, member_id) SELECT ?, id FROM members WHERE id = ?').run(id, mid);
  }
  res.redirect(`/skytternorge/kurs/${id}#deltakere`);
});

router.post('/kurs/:id/deltakere/:memberId', requireRole('styre'), (req, res) => {
  const { db } = req.app.locals.ctx;
  const id = int(req.params.id);
  if (req.body.remove === '1') {
    db.prepare('DELETE FROM course_participants WHERE course_id = ? AND member_id = ?').run(id, int(req.params.memberId));
  } else if (PART_STATUS[req.body.status]) {
    db.prepare('UPDATE course_participants SET status = ? WHERE course_id = ? AND member_id = ?').run(req.body.status, id, int(req.params.memberId));
  }
  res.redirect(`/skytternorge/kurs/${id}#deltakere`);
});

module.exports = router;
module.exports.PART_STATUS = PART_STATUS;
