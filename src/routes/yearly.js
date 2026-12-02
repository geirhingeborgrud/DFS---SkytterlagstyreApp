'use strict';
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { tx, logActivity, ensureSubfolder } = require('../db');
const { requireLogin, requireRole } = require('../auth');
const { hasLevel } = require('../permissions');
const { int, today, fullName, ageOn, fmtDate, fmtLocal, caseNo, BOARD_ROLES, BOARD_CORE } = require('../helpers');
const { toRtf } = require('../rtf');
const { boardMembers } = require('./board');
const sections = require('../report-sections');
const { fiscalPeriod, currentFiscalYear } = require('../fiscal');

const router = express.Router();
router.use(requireLogin);

/** Nøkkeltall for et år, brukt både i oversikten og i utkastene. */
/** Nøkkeltall for regnskapsåret som slutter i `year` (valgt under Administrasjon). */
function yearStats(db, year) {
  const period = fiscalPeriod(db, year);
  const { from } = period;
  const end = period.to;
  // Datoer/tidspunkt lagres som tekst («YYYY-MM-DD» eller «YYYY-MM-DDTHH:MM»): sammenlign på de ti første tegnene
  const inP = (col) => `substr(${col},1,10) BETWEEN '${from}' AND '${end}'`;
  const members = db.prepare('SELECT * FROM members WHERE active = 1').all();
  const ages = { under17: 0, '17-20': 0, '21-54': 0, '55+': 0, ukjent: 0 };
  const classes = {};
  for (const m of members) {
    const a = ageOn(m.birth_date, end);
    if (a == null) ages.ukjent++;
    else if (a < 17) ages.under17++;
    else if (a <= 20) ages['17-20']++;
    else if (a <= 54) ages['21-54']++;
    else ages['55+']++;
    const c = m.class || 'Ikke oppgitt';
    classes[c] = (classes[c] || 0) + 1;
  }
  const boardMeetings = db.prepare(`SELECT * FROM meetings WHERE type = 'styremote' AND ${inP('starts_at')} AND status = 'gjennomfort' ORDER BY starts_at`).all();
  const plannedMeetings = db.prepare(`SELECT COUNT(*) AS n FROM meetings WHERE type = 'styremote' AND ${inP('starts_at')} AND status != 'avlyst'`).get().n;
  const annualMeetings = db.prepare(`SELECT * FROM meetings WHERE type = 'arsmote' AND ${inP('starts_at')} ORDER BY starts_at`).all();
  const items = db.prepare(`SELECT i.* FROM meeting_items i JOIN meetings m ON m.id = i.meeting_id
                            WHERE m.type = 'styremote' AND ${inP('m.starts_at')} ORDER BY m.starts_at, i.number`).all();
  const trainings = db.prepare(`SELECT discipline, COUNT(*) AS n FROM trainings WHERE ${inP('date')} GROUP BY discipline ORDER BY n DESC`).all();
  const competitions = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM competition_participants p WHERE p.competition_id = c.id) AS participants
                                   FROM competitions c WHERE ${inP('c.date')} ORDER BY c.date`).all();
  const ammo = db.prepare(`SELECT a.name, a.unit,
                             SUM(CASE WHEN t.kind = 'kjop' THEN t.quantity ELSE 0 END) AS bought,
                             SUM(CASE WHEN t.kind = 'salg' THEN t.quantity ELSE 0 END) AS sold
                           FROM ammo_transactions t JOIN ammo_types a ON a.id = t.ammo_type_id
                           WHERE ${inP('t.date')} GROUP BY a.id ORDER BY a.name`).all();
  const weapons = db.prepare("SELECT kind, COUNT(*) AS n FROM weapons WHERE status != 'avhendet' GROUP BY kind").all();
  return {
    period, memberCount: members.length, ages, classes, boardMeetings, plannedMeetings, annualMeetings, items,
    trainings, trainingCount: trainings.reduce((s, t) => s + t.n, 0), competitions, ammo,
    rifles: (weapons.find((w) => w.kind === 'rifle') || {}).n || 0,
    parts: (weapons.find((w) => w.kind === 'del') || {}).n || 0,
  };
}

function folders(db, year) {
  return {
    melding: ensureSubfolder(db, 'arsmeldinger', String(year)),
    rapport: ensureSubfolder(db, 'arsrapport', String(year)),
  };
}

/** Årsmeldingen/-beretningen skrives normalt tidlig i året for fjoråret. */
function defaultYear(db) { return currentFiscalYear(db); }
/** Visningsnavn for regnskapsåret: «2026» (kalenderår) eller «2025/26». */
function yearName(db, year) { return fiscalPeriod(db, year).name; }
function validYear(y) { return y && y >= 2000 && y <= 2100; }

router.get('/', (req, res) => {
  const { db } = req.app.locals.ctx;
  const current = Number(today().slice(0, 4));
  const year = int(req.query.ar) || defaultYear(db);
  const f = res.locals.canWrite ? folders(db, year) : {
    melding: (db.prepare("SELECT f.id FROM folders f JOIN folders p ON p.id = f.parent_id WHERE p.key = 'arsmeldinger' AND f.name = ?").get(String(year)) || {}).id,
    rapport: (db.prepare("SELECT f.id FROM folders f JOIN folders p ON p.id = f.parent_id WHERE p.key = 'arsrapport' AND f.name = ?").get(String(year)) || {}).id,
  };
  const docsIn = (folderId) => (folderId ? db.prepare('SELECT * FROM documents WHERE folder_id = ? ORDER BY updated_at DESC').all(folderId).filter((d) => hasLevel(db, req.user, d, 'read')) : []);
  const years = [];
  for (let y = current + 1; y >= current - 5; y--) years.push(y);
  const sectionList = sections.SECTION_KEYS.map((key) => {
    const sec = sections.getSection(db, year, key);
    return { key, ...sections.SECTIONS[key], status: sections.sectionStatus(sec), canEdit: sections.canEditSection(req.user, key) };
  });
  res.render('yearly', { title: `Årsmelding og årsberetning ${yearName(db, year)}`, year, years, yearName: (y) => yearName(db, y), stats: yearStats(db, year), folderIds: f, meldingDocs: docsIn(f.melding), rapportDocs: docsIn(f.rapport), sectionList });
});

function meldingBlocks(db, year, clubName) {
  const s = yearStats(db, year);
  const board = boardMembers(db);
  const b = [];
  b.push({ h1: `Årsmelding ${s.period.name}` }, { p: clubName }, { note: `Regnskapsår ${s.period.label}. Utkast generert ${fmtDate(today())} fra styreappen. Tekst i [hakeparentes] fylles ut av styret.` });

  b.push({ h2: '1. Styrets sammensetning' });
  if (board.length) for (const m of board) b.push({ li: `${m.roles.filter((r) => BOARD_CORE.includes(r)).map((r) => BOARD_ROLES[r]).join(', ') || m.roles.map((r) => BOARD_ROLES[r]).join(', ')}: ${fullName(m)}` });
  else b.push({ p: '[Fyll inn styrets medlemmer og verv]' });
  const others = db.prepare(`SELECT m.*, GROUP_CONCAT(r.role) AS roles FROM members m JOIN member_roles r ON r.member_id = m.id
                             WHERE r.role IN ('revisor','valgkomite') GROUP BY m.id`).all();
  if (others.length) {
    b.push({ p: 'Andre tillitsvalgte:' });
    for (const m of others) b.push({ li: `${m.roles.split(',').map((r) => BOARD_ROLES[r]).join(', ')}: ${fullName(m)}` });
  }

  b.push({ h2: '2. Medlemmer' });
  b.push({ p: `Laget hadde ${s.memberCount} aktive medlemmer (alder regnet per ${fmtDate(s.period.to)}).` });
  b.push({ li: `Under 17 år: ${s.ages.under17}` }, { li: `17–20 år: ${s.ages['17-20']}` }, { li: `21–54 år: ${s.ages['21-54']}` }, { li: `55 år og eldre: ${s.ages['55+']}` });
  if (s.ages.ukjent) b.push({ li: `Uten registrert fødselsdato: ${s.ages.ukjent}` });

  b.push({ h2: '3. Styrets arbeid' });
  b.push({ p: `Styret har i perioden ${s.period.label} avholdt ${s.boardMeetings.length} styremøter${s.plannedMeetings > s.boardMeetings.length ? ` (${s.plannedMeetings} planlagt totalt)` : ''} og behandlet ${s.items.length} saker.` });
  if (s.items.length) {
    b.push({ p: 'Viktige saker:' });
    for (const it of s.items) b.push({ li: `Sak ${caseNo(it)} ${it.title}${it.decision ? ` – ${it.decision.split('\n')[0]}` : ''}` });
  }
  b.push({ p: '[Kommenter de viktigste sakene styret har arbeidet med]' });

  b.push({ h2: '4. Årsmøte' });
  if (s.annualMeetings.length) for (const m of s.annualMeetings) b.push({ p: `Årsmøtet ble avholdt ${fmtLocal(m.starts_at)}${m.location ? `, ${m.location}` : ''}.` });
  else b.push({ p: '[Dato og sted for årsmøtet]' });

  b.push({ h2: '5. Trening og aktivitet' });
  b.push({ p: `Det er gjennomført ${s.trainingCount} treninger i perioden ${s.period.label}.` });
  for (const t of s.trainings) b.push({ li: `${t.discipline || 'Uten kategori'}: ${t.n}` });
  b.push({ p: '[Beskriv sesongen, ungdomsarbeid, kurs og dugnader]' });

  b.push({ h2: '6. Stevner' });
  if (s.competitions.length) {
    for (const c of s.competitions) b.push({ li: `${fmtDate(c.date)} ${c.name}${c.location ? `, ${c.location}` : ''}${c.own_event ? ' (eget arrangement)' : ''} – ${c.participants} deltakere fra laget` });
  } else b.push({ p: '[Stevner laget har arrangert og deltatt på]' });
  b.push({ p: '[Gode resultater, premier og ferdighetsmerker]' });

  b.push({ h2: '7. Skytebane, våpen og ammunisjon' });
  b.push({ p: `Laget har ${s.rifles} rifler og ${s.parts} våpendeler registrert i våpenregisteret.` });
  for (const a of s.ammo) b.push({ li: `${a.name}: kjøpt ${a.bought || 0} ${a.unit}, solgt ${a.sold || 0} ${a.unit}` });
  b.push({ p: '[Status for skytebanen, vedlikehold og sikkerhet]' });

  b.push({ h2: '8. Økonomi' });
  b.push({ p: '[Kort omtale av regnskap og økonomi. Regnskap og revisors beretning legges fram som egne saker.]' });

  b.push({ h2: '9. Avslutning' });
  b.push({ p: '[Takk til medlemmer, dugnadsfolk og samarbeidspartnere]' });
  b.push({ p: `Sted/dato: ____________________` });
  b.push({ sign: board.length ? board.map((m) => `${fullName(m)} (${BOARD_ROLES[m.roles[0]]})`) : ['Styreleder', 'Nestleder', 'Kasserer', 'Sekretær'] });
  return b;
}

function beretningBlocks(db, year, clubName) {
  const s = yearStats(db, year);
  const b = [];
  b.push({ h1: `Årsberetning ${s.period.name}` }, { p: clubName }, { note: `Regnskapsår ${s.period.label}. Nøkkeltall hentet ${fmtDate(today())} fra styreappen. Avsnittene fra valgkomiteen, ungdomsleder og revisor tas bare med når de er godkjent.` });
  b.push({ h2: '1. Medlemstall' }, { p: `Aktive medlemmer: ${s.memberCount}` });
  b.push({ li: `Under 17 år: ${s.ages.under17}` }, { li: `17–20 år: ${s.ages['17-20']}` }, { li: `21–54 år: ${s.ages['21-54']}` }, { li: `55 år og eldre: ${s.ages['55+']}` });
  b.push({ p: 'Medlemmer per klasse:' });
  for (const [c, n] of Object.entries(s.classes).sort()) b.push({ li: `${c}: ${n}` });
  b.push({ h2: '2. Tillitsvalgte' });
  for (const m of boardMembers(db)) b.push({ li: `${m.roles.map((r) => BOARD_ROLES[r]).join(', ')}: ${fullName(m)}` });
  b.push({ h2: '3. Aktivitet' });
  b.push({ li: `Styremøter: ${s.boardMeetings.length}` }, { li: `Behandlede styresaker: ${s.items.length}` }, { li: `Treninger: ${s.trainingCount}` }, { li: `Stevner (deltatt/arrangert): ${s.competitions.length}` });
  b.push({ h2: '4. Våpen og ammunisjon' });
  b.push({ li: `Rifler: ${s.rifles}` }, { li: `Våpendeler: ${s.parts}` });
  for (const a of s.ammo) b.push({ li: `${a.name}: kjøpt ${a.bought || 0}, solgt ${a.sold || 0} ${a.unit}` });
  let n = 5;
  for (const key of ['ungdom', 'valgkomite', 'revisjon']) b.push(...sections.sectionBlocks(sections.getSection(db, year, key), key, n++));
  return b;
}

/** Lagrer RTF som nytt dokument, eller ny versjon av eksisterende utkast med samme tittel. */
function saveDraft(db, uploadDir, user, folderId, title, rtf) {
  const stored = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(uploadDir, stored), rtf);
  const fileName = `${title}.rtf`;
  return tx(db, () => {
    let doc = db.prepare('SELECT * FROM documents WHERE folder_id = ? AND title = ?').get(folderId, title);
    if (!doc) {
      const r = db.prepare("INSERT INTO documents (title, description, folder_id, owner_id, default_access) VALUES (?, ?, ?, ?, 'edit')")
        .run(title, 'Utkast til hoveddokument. Last ned, rediger i Word og last opp ny versjon.', folderId, user.id);
      doc = { id: Number(r.lastInsertRowid) };
    }
    const v = db.prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM document_versions WHERE document_id = ?').get(doc.id).v;
    const r = db.prepare(`INSERT INTO document_versions (document_id, version, stored_name, original_name, mime, size, note, uploaded_by)
                          VALUES (?, ?, ?, ?, 'application/rtf', ?, 'Generert fra styreappen', ?)`)
      .run(doc.id, v, stored, fileName, Buffer.byteLength(rtf), user.id);
    db.prepare("UPDATE documents SET current_version_id = ?, updated_at = datetime('now') WHERE id = ?").run(r.lastInsertRowid, doc.id);
    return doc.id;
  });
}

router.post('/:year/utkast', requireRole('styre'), (req, res) => {
  const { db, uploadDir } = req.app.locals.ctx;
  const year = int(req.params.year);
  if (!year || year < 2000 || year > 2100) return res.redirect('/arsdokumenter');
  const f = folders(db, year);
  const isRapport = req.body.type === 'rapport';
  const title = isRapport ? `Årsberetning ${yearName(db, year)} – utkast` : `Årsmelding ${yearName(db, year)} – utkast`;
  const blocks = isRapport ? beretningBlocks(db, year, res.locals.clubName) : meldingBlocks(db, year, res.locals.clubName);
  const id = saveDraft(db, uploadDir, req.user, isRapport ? f.rapport : f.melding, title, toRtf(blocks));
  logActivity(db, req.user.id, isRapport ? 'arsberetning-utkast' : 'arsmelding-utkast', String(year));
  req.flash('ok', `${title} er laget (RTF – åpnes i Word). Last ned, rediger og last opp ny versjon på dokumentet.`);
  res.redirect(`/dokumenter/${id}`);
});

// ---- Årsberetningen og avsnittene fra valgkomité, ungdomsleder og revisor -----------

router.get('/beretning/:section', (req, res) => {
  const year = validYear(int(req.query.ar)) ? int(req.query.ar) : defaultYear(req.app.locals.ctx.db);
  res.redirect(`/arsdokumenter/${year}/beretning/${encodeURIComponent(req.params.section)}`);
});

router.get('/:year/beretning', (req, res) => {
  const { db } = req.app.locals.ctx;
  const year = int(req.params.year);
  if (!validYear(year)) return res.redirect('/arsdokumenter');
  res.render('yearly-report', { title: `Årsberetning ${yearName(db, year)}`, year, blocks: beretningBlocks(db, year, res.locals.clubName) });
});

function loadSection(req, res) {
  const year = int(req.params.year);
  const key = req.params.section;
  if (!validYear(year) || !sections.SECTIONS[key]) {
    res.status(404).render('error', { title: 'Ikke funnet', message: 'Avsnittet finnes ikke.' });
    return null;
  }
  return { year, key, def: sections.SECTIONS[key], canEdit: sections.canEditSection(req.user, key) };
}

router.get('/:year/beretning/:section', (req, res) => {
  const { db } = req.app.locals.ctx;
  const ctx = loadSection(req, res);
  if (!ctx) return;
  const sec = sections.getSection(db, ctx.year, ctx.key);
  const status = sections.sectionStatus(sec);
  let draft = null;
  if (ctx.canEdit) {
    draft = (!sec || req.query.mal === '1' || sec.draft_text == null)
      ? sections.template(db, ctx.key, ctx.year, res.locals.clubName, yearStats(db, ctx.year))
      : sec.draft_text;
  }
  const signed = !!(sec && sec.signatures.some((x) => x.userId === req.user.id));
  const years = [];
  const current = Number(today().slice(0, 4));
  for (let y = current + 1; y >= current - 5; y--) years.push(y);
  res.render('yearly-section', {
    title: `${ctx.def.title} ${yearName(db, ctx.year)}`, yearName: (y) => yearName(db, y), ...ctx, sec, status, draft, signed, years, fromTemplate: req.query.mal === '1',
    signatureText: sections.signatureText(sec),
    ammoStock: ctx.key === 'revisjon' ? sections.ammoStockAt(db, fiscalPeriod(db, ctx.year).to) : null,
    period: fiscalPeriod(db, ctx.year),
  });
});

router.post('/:year/beretning/:section', (req, res) => {
  const { db } = req.app.locals.ctx;
  const ctx = loadSection(req, res);
  if (!ctx) return;
  if (!ctx.canEdit) {
    return res.status(403).render('error', { title: 'Ingen tilgang', message: `Bare ${ctx.def.author.toLowerCase()} kan skrive og godkjenne ${ctx.def.title.toLowerCase()}.` });
  }
  const url = `/arsdokumenter/${ctx.year}/beretning/${ctx.key}`;
  const action = String(req.body.action || 'lagre');
  const text = typeof req.body.text === 'string' ? req.body.text.replace(/\r\n/g, '\n').trim() : null;
  const now = new Date().toISOString();
  const sig = () => ({ userId: req.user.id, name: req.user.name, title: ctx.def.signLabel, place: String(req.body.place || '').trim().slice(0, 80), at: now });
  db.prepare('INSERT OR IGNORE INTO report_sections (year, section) VALUES (?, ?)').run(ctx.year, ctx.key);
  const sec = sections.getSection(db, ctx.year, ctx.key);

  if (action === 'lagre' || action === 'godkjenn') {
    if (!text) { req.flash('error', 'Teksten kan ikke være tom.'); return res.redirect(url); }
    db.prepare('UPDATE report_sections SET draft_text = ?, draft_by = ?, draft_at = ? WHERE id = ?').run(text, req.user.id, now, sec.id);
    if (action === 'lagre') {
      logActivity(db, req.user.id, 'beretning-utkast', `${ctx.def.title} ${ctx.year}`);
      req.flash('ok', sec.approved_text != null
        ? 'Endringene er lagret som utkast. Årsberetningen viser fortsatt den forrige godkjente teksten til du godkjenner på nytt.'
        : 'Utkastet er lagret. Det publiseres i årsberetningen først når det er godkjent.');
      return res.redirect(url);
    }
    if (req.body.confirm !== '1') { req.flash('error', 'Kryss av for at teksten er klar til å publiseres i årsberetningen.'); return res.redirect(url); }
    db.prepare('UPDATE report_sections SET approved_text = ?, approved_at = ?, signatures = ? WHERE id = ?')
      .run(text, now, JSON.stringify([sig()]), sec.id);
    logActivity(db, req.user.id, 'beretning-godkjent', `${ctx.def.title} ${ctx.year}`);
    req.flash('ok', `${ctx.def.title} er godkjent og publisert i årsberetningen for ${yearName(db, ctx.year)}.`);
    return res.redirect(url);
  }
  if (action === 'medsigner') {
    if (sec.approved_text == null || sections.sectionStatus(sec).key !== 'godkjent') { req.flash('error', 'Det er ingen godkjent tekst uten ventende endringer å signere.'); return res.redirect(url); }
    if (!sec.signatures.some((x) => x.userId === req.user.id)) {
      db.prepare('UPDATE report_sections SET signatures = ? WHERE id = ?').run(JSON.stringify([...sec.signatures, sig()]), sec.id);
      logActivity(db, req.user.id, 'beretning-signert', `${ctx.def.title} ${ctx.year}`);
    }
    req.flash('ok', 'Du har signert.');
    return res.redirect(url);
  }
  if (action === 'trekk') {
    db.prepare("UPDATE report_sections SET approved_text = NULL, approved_at = NULL, signatures = '[]', draft_text = COALESCE(draft_text, approved_text) WHERE id = ?").run(sec.id);
    logActivity(db, req.user.id, 'beretning-trukket', `${ctx.def.title} ${ctx.year}`);
    req.flash('ok', 'Godkjenningen er trukket tilbake. Avsnittet er fjernet fra årsberetningen til det godkjennes på nytt.');
    return res.redirect(url);
  }
  return res.redirect(url);
});

module.exports = router;
module.exports.yearStats = yearStats;
module.exports.beretningBlocks = beretningBlocks;
