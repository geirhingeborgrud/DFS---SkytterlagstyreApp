'use strict';
/**
 * Notater og e-post: korte notater, og e-post fra laget/foreningens innboks (f.eks. Outlook).
 * E-post legges inn ved å lime inn teksten, eller ved å laste opp meldingen som .eml
 * (Outlook: dra e-posten til skrivebordet, eller «Lagre som»; Gmail: «Last ned melding»).
 * Ved lagring kan notatet markeres på forsiden som frist eller viktig avtalepunkt.
 */
const express = require('express');
const multer = require('multer');
const { requireLogin, requireRole, verifyCsrf } = require('../auth');
const { logActivity, tx } = require('../db');
const { str, int } = require('../helpers');
const { parseEml } = require('../eml');
const hl = require('../highlights');

const router = express.Router();
router.use(requireLogin);

const MAX_FILES = 20;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: MAX_FILES } });
const KINDS = { notat: 'Notat', epost: 'E-post' };

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const kind = KINDS[req.query.type] ? req.query.type : null;
  const rows = db.prepare(`SELECT n.id, n.kind, n.title, n.from_addr, n.sent_at, n.created_at, u.name AS created_name,
                                  (SELECT COUNT(*) FROM highlights h WHERE h.source_type = 'notat' AND h.source_id = n.id AND h.done_at IS NULL) AS open_points
                           FROM notes n LEFT JOIN users u ON u.id = n.created_by ${kind ? 'WHERE n.kind = ?' : ''}
                           ORDER BY COALESCE(n.sent_at, n.created_at) DESC, n.id DESC LIMIT 500`).all(...(kind ? [kind] : []));
  res.render('notes/list', { title: 'Notater og e-post', rows, kind });
});

router.get('/ny', requireRole('styre'), (req, res) => {
  res.render('notes/form', { title: 'Nytt notat eller e-post', n: { kind: req.query.type === 'epost' ? 'epost' : 'notat' }, maxFiles: MAX_FILES });
});

function insert(db, n, body, userId) {
  const id = Number(db.prepare('INSERT INTO notes (kind, title, body, from_addr, to_addr, sent_at, file_name, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(n.kind, n.title, n.body, n.from_addr, n.to_addr, n.sent_at, n.file_name, userId).lastInsertRowid);
  hl.fromForm(db, body, { sourceType: 'notat', sourceId: id, defaultTitle: n.title, userId });
  return id;
}

router.post('/ny', requireRole('styre'), upload.array('eml', MAX_FILES), verifyCsrf, (req, res) => {
  const { db } = req.ctx;
  const files = (req.files || []).filter((f) => f.size > 0);
  const formErr = (error, n = {}) => res.status(400).render('notes/form', { title: 'Nytt notat eller e-post', n: { kind: 'notat', ...n }, error, maxFiles: MAX_FILES });

  if (files.length) {
    const bad = files.filter((f) => !/\.eml$/i.test(f.originalname) && f.mimetype !== 'message/rfc822');
    if (bad.length) {
      const msg = bad.some((f) => /\.msg$/i.test(f.originalname))
        ? 'Outlook-filer (.msg) kan ikke leses ennå. Lagre e-posten som .eml, eller lim inn teksten.'
        : `Bare e-postfiler (.eml) kan lastes opp her: ${bad.map((f) => f.originalname).join(', ')}.`;
      return formErr(msg, { kind: 'epost' });
    }
    const ids = tx(db, () => files.map((f) => {
      const m = parseEml(f.buffer);
      return insert(db, {
        kind: 'epost', title: m.subject.slice(0, 300), body: [m.cc ? `Kopi: ${m.cc}` : '', m.text].filter(Boolean).join('\n\n'),
        from_addr: m.from || null, to_addr: m.to || null, sent_at: m.date, file_name: f.originalname,
      }, req.body, req.user.id);
    }));
    logActivity(db, req.user.id, 'epost-lagret', `${ids.length} e-post`);
    req.flash('ok', ids.length === 1 ? 'E-posten er lagret.' : `${ids.length} e-poster er lagret.`);
    return res.redirect(ids.length === 1 ? `/notater/${ids[0]}` : '/notater?type=epost');
  }

  const n = {
    kind: req.body.kind === 'epost' ? 'epost' : 'notat',
    title: str(req.body.title), body: str(req.body.body),
    from_addr: str(req.body.from_addr), to_addr: str(req.body.to_addr),
    sent_at: hl.validDate(str(req.body.sent_at)), file_name: null,
  };
  if (!n.title) return formErr('Skriv en tittel eller et emne, eller last opp en .eml-fil.', n);
  if (n.kind === 'notat') { n.from_addr = null; n.to_addr = null; }
  const id = tx(db, () => insert(db, n, req.body, req.user.id));
  logActivity(db, req.user.id, n.kind === 'epost' ? 'epost-lagret' : 'notat-lagret', n.title);
  req.flash('ok', `${KINDS[n.kind]} «${n.title}» er lagret.`);
  res.redirect(`/notater/${id}`);
});

function load(req, res) {
  const n = req.ctx.db.prepare('SELECT n.*, u.name AS created_name FROM notes n LEFT JOIN users u ON u.id = n.created_by WHERE n.id = ?').get(int(req.params.id));
  if (!n) { res.status(404).render('error', { title: 'Fant ikke notatet', message: 'Notatet finnes ikke.' }); return null; }
  return n;
}

router.get('/:id', (req, res) => {
  const n = load(req, res); if (!n) return;
  res.render('notes/show', { title: n.title, n, hls: hl.forSource(req.ctx.db, 'notat', n.id) });
});

router.post('/:id/slett', requireRole('styre'), (req, res) => {
  const { db } = req.ctx;
  const n = load(req, res); if (!n) return;
  tx(db, () => {
    hl.removeForSource(db, 'notat', n.id);
    db.prepare('DELETE FROM notes WHERE id = ?').run(n.id);
  });
  logActivity(db, req.user.id, 'notat-slettet', n.title);
  req.flash('ok', `«${n.title}» er slettet.`);
  res.redirect('/notater');
});

module.exports = router;
