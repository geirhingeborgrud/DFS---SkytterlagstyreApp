'use strict';
/**
 * Lesbar kopi av styreappen – kan åpnes uten appen:
 *
 *   Lesbar/Start her.md          oversikt med lenker (startside i Obsidian)
 *   Lesbar/Dokumenter/…          gjeldende versjon av alle dokumenter, i samme mappetre som i appen
 *   Lesbar/*.csv                 medlemmer, styret/utvalg, våpen, ammunisjon, utlån, arbeidslogg (åpnes i Excel)
 *   Lesbar/Møter/…/*.md          møter med saksliste, vedtak, notater og lenker til dokumentene
 *   Lesbar/Årsberetning/*.md     årsberetninger med godkjente avsnitt
 *   Lesbar/Stillingsinstrukser/  sjekklister per verv
 *   Lesbar/Utlånserklæringer/    utfylte erklæringer
 *   Lesbar/Årshjul.md, Oppgaver.md
 *
 * I tillegg som PDF (og Word der det gir mening), med lagets og hovedorganisasjonens logo i brevhodet:
 *   møteprotokoller og innkallinger, årsberetninger og stillingsinstrukser (PDF og Word),
 *   oppgaver, årshjul, arbeidslogg og styret og utvalg (PDF),
 *   utlånserklæringer og elektronisk signerte avsnitt (Signerte dokumenter/) som PDF,
 *   og en PDF-kopi av opplastede Word-, Excel- og PowerPoint-filer når LibreOffice finnes på serveren.
 * PDF- og Word-filene lages først når zip-filen skrives, én om gangen.
 *
 * Markdown-filene bruker vanlige relative lenker, slik at både Obsidian og andre programmer kan følge dem.
 */
const path = require('node:path');
const fs = require('node:fs');
const content = require('./docgen/content');
const { fiscalPeriod } = require('./fiscal');
const office = require('./docgen/office');
const { fullName, fmtDate, fmtLocal, caseNo, BOARD_ROLES, MONTHS, TASK_STATUS, MEETING_STATUS, WEAPON_STATUS, AMMO_KIND } = require('./helpers');

const ROOT = 'Lesbar';

/** Gyldig fil-/mappenavn på Windows, Mac og Linux. */
function safeName(s, fallback = 'Uten navn') {
  const clean = String(s || '').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  return (clean || fallback).slice(0, 120);
}

/** Relativ markdown-lenke fra en .md-fil til en annen fil i eksporten. */
function link(fromFile, toFile, text) {
  const rel = path.posix.relative(path.posix.dirname(fromFile), toFile);
  const href = rel.split('/').map((p) => p.replace(/%/g, '%25').replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/');
  return `[${String(text).replace(/[[\]]/g, '')}](${href})`;
}

/** CSV med semikolon og BOM, slik norsk Excel åpner den riktig (æøå og kolonner). */
function csv(header, rows) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header, ...rows].map((r) => r.map(cell).join(';'));
  return Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');
}

const yaml = (obj) => `---\n${Object.entries(obj).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n`;
const md = (s) => Buffer.from(s, 'utf8');

/** Tildeler unike stier (legger til « (2)» ved like navn). */
function uniquePaths() {
  const used = new Set();
  return (p) => {
    let candidate = p;
    const ext = path.posix.extname(p);
    const base = p.slice(0, p.length - ext.length);
    for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

function folderPaths(db) {
  const folders = db.prepare('SELECT id, parent_id, name FROM folders').all();
  const byId = new Map(folders.map((f) => [f.id, f]));
  const cache = new Map();
  const pathOf = (id) => {
    if (!id || !byId.has(id)) return 'Uten mappe';
    if (cache.has(id)) return cache.get(id);
    const f = byId.get(id);
    const p = f.parent_id ? `${pathOf(f.parent_id)}/${safeName(f.name)}` : safeName(f.name);
    cache.set(id, p);
    return p;
  };
  return pathOf;
}

/**
 * @returns {{ entries: Array<{name, path?, data?, size}>, docPathById: Map<number,string> }}
 */
function buildReadable(db, files, { clubName, version, beretningBlocks, years = [], parentName = '', officePdf = true }) {
  const entries = [];
  const add = (name, data) => entries.push({ name: `${ROOT}/${name}`, data, size: data.length });
  const unique = uniquePaths();
  const folderOf = folderPaths(db);
  // PDF/Word lages når zip-filen skrives. Størrelsen er et anslag (brukes bare mot 4 GB-grensen).
  let brand;
  const getBrand = () => (brand ||= content.brand(db, files, { parentDefault: parentName }));
  const logoBytes = ['logo_file', 'parent_logo_file'].reduce((n, k) => {
    const f = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    try { return n + (f && files.exists(f.value) ? fs.statSync(files.path(f.value)).size : 0); } catch { return n; }
  }, 0);
  const printed = []; // { pdf, docx } stier relativt til Lesbar/, for startsiden
  const addPrinted = (base, makeBlocks, { title, word = true }) => {
    let blocks;
    const get = () => (blocks ||= makeBlocks());
    const meta = { title, author: clubName };
    const pdf = unique(`${base}.pdf`);
    entries.push({ name: `${ROOT}/${pdf}`, read: () => content.toPdf(get(), meta), size: 64 * 1024 + logoBytes * 2 });
    let docx = null;
    if (word) {
      docx = unique(`${base}.docx`);
      entries.push({ name: `${ROOT}/${docx}`, read: () => { const out = content.toDocx(get(), meta); blocks = null; return out; }, size: 32 * 1024 + logoBytes });
    }
    return { pdf, docx };
  };

  // ---- Dokumenter (gjeldende versjon) ------------------------------------------
  const docPathById = new Map(); // id -> sti relativt til Lesbar/
  const docs = db.prepare(`SELECT d.id, d.title, d.folder_id, v.stored_name, v.original_name, v.size
                           FROM documents d JOIN document_versions v ON v.id = d.current_version_id ORDER BY d.id`).all();
  for (const d of docs) {
    if (!files.exists(d.stored_name)) continue;
    const file = files.path(d.stored_name);
    const ext = path.extname(d.original_name || '') || '';
    const base = safeName(d.title || path.basename(d.original_name || '', ext));
    const rel = unique(`Dokumenter/${folderOf(d.folder_id)}/${base}${ext.toLowerCase() === path.extname(base).toLowerCase() ? '' : ext}`);
    docPathById.set(d.id, rel);
    const size = fs.statSync(file).size;
    entries.push({ name: `${ROOT}/${rel}`, path: file, read: () => files.readAsync(d.stored_name), size });
    if (officePdf && office.canConvert(d.original_name)) {
      const pdfRel = unique(`${rel.slice(0, rel.length - path.posix.extname(rel).length)}.pdf`);
      // null = konverteringen feilet; da hoppes PDF-kopien over
      entries.push({ name: `${ROOT}/${pdfRel}`, read: async () => office.officeToPdf(await files.readAsync(d.stored_name), d.original_name), size: size * 2 + 64 * 1024 });
    }
  }
  const docLink = (from, id, text) => (docPathById.has(id) ? link(from, docPathById.get(id), text) : text);

  // ---- Medlemmer, styret og utvalg (CSV) --------------------------------------
  const roleMap = new Map();
  for (const r of db.prepare('SELECT member_id, role FROM member_roles').all()) {
    if (!roleMap.has(r.member_id)) roleMap.set(r.member_id, []);
    roleMap.get(r.member_id).push(BOARD_ROLES[r.role] || r.role);
  }
  const members = db.prepare('SELECT * FROM members ORDER BY last_name, first_name').all();
  add('Medlemmer.csv', csv(
    ['Fornavn', 'Etternavn', 'Skytter-ID', 'Fødselsdato', 'Klasse', 'E-post', 'Mobil', 'Adresse', 'Postnr', 'Sted', 'Verv', 'Aktiv', 'Notat'],
    members.map((m) => [m.first_name, m.last_name, m.shooter_id, fmtDate(m.birth_date), m.class, m.email, m.phone, m.address, m.postal_code, m.city,
      (roleMap.get(m.id) || []).join(', '), m.active ? 'Ja' : 'Nei', m.notes]),
  ));
  const boardRows = [];
  for (const m of members) for (const r of roleMap.get(m.id) || []) boardRows.push(['Styret og verv', r, fullName(m), m.email, m.phone]);
  for (const c of db.prepare(`SELECT c.name, cm.role, m.* FROM committee_members cm JOIN committees c ON c.id = cm.committee_id
                              JOIN members m ON m.id = cm.member_id ORDER BY c.sort, c.name, m.last_name`).all()) {
    boardRows.push([c.name, c.role, fullName(c), c.email, c.phone]);
  }
  add('Styret og utvalg.csv', csv(['Gruppe', 'Verv', 'Navn', 'E-post', 'Mobil'], boardRows));

  // ---- Våpen, ammunisjon og utlån ---------------------------------------------
  add('Våpen og våpendeler.csv', csv(
    ['Type', 'Del', 'Fabrikat', 'Modell', 'Kaliber', 'Serienummer', 'Våpenkort', 'Innehaver iht. våpenkort', 'Oppbevaring', 'Status', 'Anskaffet', 'Notat'],
    db.prepare('SELECT * FROM weapons ORDER BY kind DESC, manufacturer, model').all().map((w) => [
      w.kind === 'rifle' ? 'Rifle' : 'Våpendel', w.part_type, w.manufacturer, w.model, w.caliber, w.serial_number, w.card_number, w.card_holder,
      w.storage, WEAPON_STATUS[w.status] || w.status, fmtDate(w.acquired_date), w.notes]),
  ));
  add('Ammunisjon – transaksjoner.csv', csv(
    ['Dato', 'Type', 'Ammunisjon', 'Antall', 'Enhet', 'Pris per enhet', 'Sum', 'Medlem', 'Motpart', 'Betalt', 'Notat'],
    db.prepare(`SELECT t.*, a.name AS ammo, a.unit, m.first_name, m.last_name FROM ammo_transactions t JOIN ammo_types a ON a.id = t.ammo_type_id
                LEFT JOIN members m ON m.id = t.member_id ORDER BY t.date, t.id`).all().map((t) => [
      fmtDate(t.date), AMMO_KIND[t.kind] || t.kind, t.ammo, t.quantity, t.unit, t.unit_price, t.unit_price != null ? t.unit_price * t.quantity : '',
      t.first_name ? fullName(t) : '', t.counterparty, t.kind === 'salg' ? (t.paid ? 'Ja' : 'Nei') : '', t.note]),
  ));
  const loans = db.prepare(`SELECT l.*, w.manufacturer, w.model, w.serial_number, m.first_name, m.last_name FROM loans l
                            JOIN weapons w ON w.id = l.weapon_id JOIN members m ON m.id = l.member_id ORDER BY l.from_date, l.id`).all();
  const loanFile = new Map();
  for (const l of loans) {
    const rel = unique(`Utlånserklæringer/${safeName(`${l.from_date} ${fullName(l)} – ${[l.manufacturer, l.model, l.serial_number].filter(Boolean).join(' ')}`)}.md`);
    loanFile.set(l.id, rel);
    add(rel, md(`${yaml({ type: 'utlån', låntaker: fullName(l), fra: l.from_date, til: l.to_date, status: l.status })}# Utlånserklæring – ${fullName(l)}\n\n${l.text}\n`));
    addPrinted(rel.slice(0, -3), () => content.loanBlocks(getBrand(), l), { title: `Utlånserklæring – ${fullName(l)}`, word: false });
  }
  add('Utlån.csv', csv(['Fra', 'Til', 'Låntaker', 'Våpen', 'Serienummer', 'Formål', 'Status', 'Returnert', 'Erklæring'],
    loans.map((l) => [fmtDate(l.from_date), fmtDate(l.to_date), fullName(l), [l.manufacturer, l.model].filter(Boolean).join(' '), l.serial_number,
      l.purpose, l.status, fmtDate(l.returned_at), loanFile.get(l.id)])));

  // ---- Arbeidslogg ----------------------------------------------------------------
  add('Arbeidslogg.csv', csv(
    ['Nr.', 'Dato', 'Kategori', 'Innhold', 'Referanse', 'Oppgave nr.', 'Oppgave', 'Utført av', 'Kilde', 'Registrert', 'Endret'],
    db.prepare(`SELECT w.*, c.name AS category FROM work_log w LEFT JOIN work_log_categories c ON c.id = w.category_id
                ORDER BY w.done_date, w.id`).all().map((e) => [e.id, fmtDate(e.done_date), e.category, e.content, e.reference, e.task_id,
      e.task_title, e.performed_name, e.source === 'oppgave' ? 'Ferdig oppgave' : 'Ført inn', e.created_at, e.updated_at]),
  ));

  // ---- Møter ------------------------------------------------------------------
  const meetingIndex = [];
  for (const m of db.prepare('SELECT * FROM meetings ORDER BY starts_at').all()) {
    const dir = m.type === 'arsmote' ? 'Møter/Årsmøter' : 'Møter/Styremøter';
    const rel = unique(`${dir}/${safeName(`${m.starts_at.slice(0, 10)} ${m.title}`)}.md`);
    const attendees = db.prepare(`SELECT m.* FROM meeting_attendees a JOIN members m ON m.id = a.member_id WHERE a.meeting_id = ? ORDER BY m.last_name`).all(m.id);
    const items = db.prepare('SELECT * FROM meeting_items WHERE meeting_id = ? ORDER BY sort, number').all(m.id);
    const mdocs = db.prepare(`SELECT d.id, d.title FROM meeting_documents md JOIN documents d ON d.id = md.document_id WHERE md.meeting_id = ? ORDER BY d.title`).all(m.id);
    const folderDocs = m.folder_id ? db.prepare('SELECT id, title FROM documents WHERE folder_id = ? ORDER BY title').all(m.folder_id) : [];
    const allDocs = [...mdocs, ...folderDocs.filter((d) => !mdocs.some((x) => x.id === d.id))];
    const tasks = db.prepare(`SELECT t.*, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.meeting_id = ? ORDER BY t.due_date`).all(m.id);
    let out = yaml({ type: m.type === 'arsmote' ? 'årsmøte' : 'styremøte', dato: m.starts_at.slice(0, 10), sted: m.location, status: MEETING_STATUS[m.status] || m.status });
    out += `# ${m.title}\n\n**Tid:** ${fmtLocal(m.starts_at)}${m.ends_at ? `–${fmtLocal(m.ends_at).slice(-5)}` : ''}  \n`;
    if (m.location) out += `**Sted:** ${m.location}  \n`;
    out += `**Status:** ${MEETING_STATUS[m.status] || m.status}\n\n`;
    if (attendees.length) out += `## Innkalt\n\n${attendees.map((a) => `- ${fullName(a)}`).join('\n')}\n\n`;
    out += '## Saksliste\n\n';
    if (!items.length) out += '*Ingen saker registrert.*\n\n';
    for (const it of items) {
      out += `### Sak ${caseNo(it)} ${it.title}\n\n`;
      if (it.description) out += `${it.description}\n\n`;
      if (it.decision) out += `**Vedtak:** ${it.decision}\n\n`;
    }
    if (m.notes) out += `## Notater / protokoll\n\n${m.notes}\n\n`;
    if (allDocs.length) out += `## Dokumenter\n\n${allDocs.map((d) => `- ${docLink(rel, d.id, d.title)}`).join('\n')}\n\n`;
    const base = rel.slice(0, -3);
    const prot = m.status === 'gjennomfort' ? addPrinted(`${base} – protokoll`, () => content.meetingBlocks(db, m, getBrand(), 'protokoll'), { title: `Protokoll – ${m.title}` }) : null;
    const inv = addPrinted(`${base} – innkalling`, () => content.meetingBlocks(db, m, getBrand(), 'innkalling'), { title: `Innkalling – ${m.title}` });
    const fmtLinks = (label, x) => `- ${label}: ${link(rel, x.pdf, 'PDF')}${x.docx ? ` · ${link(rel, x.docx, 'Word')}` : ''}`;
    out += `## Utskrift\n\n${[prot && fmtLinks('Protokoll', prot), fmtLinks('Innkalling', inv)].filter(Boolean).join('\n')}\n\n`;
    if (tasks.length) out += `## Oppgaver\n\n${tasks.map((t) => `- [${t.status === 'ferdig' ? 'x' : ' '}] ${t.title}${t.assignee ? ` – ${t.assignee}` : ''}${t.due_date ? ` (frist ${fmtDate(t.due_date)})` : ''}`).join('\n')}\n`;
    add(rel, md(out));
    meetingIndex.push({ rel, m });
  }

  // ---- Årsberetninger -----------------------------------------------------------
  const reportFiles = [];
  if (beretningBlocks) {
    for (const y of years) {
      const blocks = beretningBlocks(db, y, clubName);
      const title = blocks[0] && blocks[0].h1 ? blocks[0].h1 : `Årsberetning ${y}`;
      const rel = unique(`Årsberetning/${safeName(title)}.md`);
      const body = blocks.map((b) => {
        if (b.h1) return `# ${b.h1}\n`;
        if (b.h2) return `\n## ${b.h2}\n`;
        if (b.li) return `- ${b.li}`;
        if (b.note) return `\n*${b.note}*\n`;
        if (b.sign) return b.sign.map((s) => `\n______________________  \n${s}`).join('\n');
        return `\n${b.p || ''}\n`;
      }).join('\n');
      add(rel, md(`${yaml({ type: 'årsberetning', år: y })}${body}\n`));
      reportFiles.push(rel);
      const pr = addPrinted(rel.slice(0, -3), () => content.reportBlocks(getBrand(), beretningBlocks(db, y, clubName)), { title });
      printed.push({ label: title, ...pr });
    }
  }

  // ---- Signerte dokumenter (elektronisk godkjent og signert i appen) -------------
  const signedFiles = [];
  for (const row of db.prepare("SELECT * FROM report_sections WHERE approved_text IS NOT NULL AND signatures != '[]' ORDER BY year DESC, section").all()) {
    const label = `${content.sectionTitle(row.section)} ${fiscalPeriod(db, row.year).name}`;
    const pr = addPrinted(`Signerte dokumenter/${safeName(label)}`, () => content.signedSectionBlocks(db, getBrand(), row), { title: label, word: false });
    signedFiles.push({ label, ...pr });
  }

  // ---- Stillingsinstrukser (sjekklister) ----------------------------------------
  const positionFiles = [];
  const instrFolder = db.prepare("SELECT id FROM folders WHERE key = 'stillingsinstrukser'").get();
  for (const [role, label] of Object.entries(BOARD_ROLES)) {
    const lists = db.prepare('SELECT * FROM checklists WHERE role = ? ORDER BY sort, id').all(role);
    const holders = members.filter((m) => m.active && (roleMap.get(m.id) || []).includes(label));
    const sub = instrFolder ? db.prepare('SELECT id FROM folders WHERE parent_id = ? AND name = ?').get(instrFolder.id, label) : null;
    const pdocs = sub ? db.prepare('SELECT id, title FROM documents WHERE folder_id = ? ORDER BY title').all(sub.id) : [];
    if (!lists.length && !pdocs.length) continue;
    const rel = unique(`Stillingsinstrukser/${safeName(label)}.md`);
    let out = `${yaml({ type: 'stillingsinstruks', verv: label })}# ${label}\n\n`;
    out += `**Innehaver:** ${holders.map(fullName).join(', ') || '–'}\n\n`;
    if (pdocs.length) out += `## Instrukser og dokumenter\n\n${pdocs.map((d) => `- ${docLink(rel, d.id, d.title)}`).join('\n')}\n\n`;
    for (const l of lists) {
      out += `## ${l.title}\n\n`;
      for (const i of db.prepare('SELECT * FROM checklist_items WHERE checklist_id = ? ORDER BY sort, id').all(l.id)) {
        out += `- [${i.done_at ? 'x' : ' '}] ${i.text}${i.done_at ? ` *(utført ${fmtDate(i.done_at)})*` : ''}\n`;
      }
      out += '\n';
    }
    add(rel, md(out));
    positionFiles.push({ rel, label });
    const pr = addPrinted(rel.slice(0, -3), () => content.positionBlocks(db, getBrand(), role, holders), { title: `Stillingsinstruks – ${label}` });
    printed.push({ label: `Stillingsinstruks – ${label}`, ...pr });
  }

  // ---- Årshjul og oppgaver -------------------------------------------------------
  const annual = db.prepare('SELECT * FROM annual_items ORDER BY month, day IS NULL, day, id').all();
  let wheel = '# Årshjul\n\n';
  for (let mo = 1; mo <= 12; mo++) {
    const rows = annual.filter((a) => a.month === mo);
    if (!rows.length) continue;
    const mname = MONTHS[mo - 1];
    wheel += `## ${mname.charAt(0).toUpperCase() + mname.slice(1)}\n\n${rows.map((a) => `- ${a.day ? `${a.day}.: ` : ''}**${a.title}**${a.responsible ? ` (${a.responsible})` : ''}${a.description ? ` – ${a.description}` : ''}`).join('\n')}\n\n`;
  }
  add('Årshjul.md', md(wheel));
  const tasks = db.prepare(`SELECT t.*, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id ORDER BY t.status = 'ferdig', t.due_date IS NULL, t.due_date`).all();
  const lists = [
    ['Oppgaver', content.tasksBlocks], ['Årshjul', content.wheelBlocks], ['Arbeidslogg', content.worklogBlocks], ['Styret og utvalg', content.boardBlocks],
  ].map(([label, fn]) => ({ label, ...addPrinted(label, () => fn(db, getBrand()), { title: label, word: false }) }));
  add('Oppgaver.md', md(`# Oppgaver\n\n${tasks.map((t) => `- [${t.status === 'ferdig' ? 'x' : ' '}] ${t.title}${t.assignee ? ` – ${t.assignee}` : ''}${t.due_date ? ` (frist ${fmtDate(t.due_date)})` : ''} *${TASK_STATUS[t.status] || t.status}*`).join('\n') || '*Ingen oppgaver.*'}\n`));

  // ---- Startside -----------------------------------------------------------------
  const start = 'Start her.md';
  let index = `# ${clubName} – lesbar kopi\n\n`;
  index += `Eksportert fra styreappen ${new Date().toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' })} (${version}).\n\n`;
  index += '> Mappen kan åpnes direkte: dokumentene i Word/Excel/PDF-leser, CSV-filene i Excel, og hele mappen som et «vault» i Obsidian. ';
  index += 'Den er et arkiv – endringer her påvirker ikke appen.\n\n';
  index += '## Register\n\n';
  index += ['Medlemmer.csv', 'Styret og utvalg.csv', 'Våpen og våpendeler.csv', 'Ammunisjon – transaksjoner.csv', 'Utlån.csv', 'Arbeidslogg.csv'].map((f) => `- ${link(start, f, f)}`).join('\n');
  index += `\n- ${link(start, 'Årshjul.md', 'Årshjul')}\n- ${link(start, 'Oppgaver.md', 'Oppgaver')}\n\n`;
  index += `## PDF og Word\n\n${lists.map((x) => `- ${link(start, x.pdf, `${x.label} (PDF)`)}`).join('\n')}\n`;
  index += `${printed.map((x) => `- ${x.label}: ${link(start, x.pdf, 'PDF')}${x.docx ? ` · ${link(start, x.docx, 'Word')}` : ''}`).join('\n')}\n`;
  index += '- Møteprotokoller og innkallinger ligger som PDF og Word ved siden av hvert møte. Utlånserklæringene ligger også som PDF. Signerte protokoller kommer som PDF når signering av protokoller er tatt i bruk.\n\n';
  if (signedFiles.length) index += `## Signerte dokumenter\n\n${signedFiles.map((x) => `- ${link(start, x.pdf, x.label)}`).join('\n')}\n\n`;
  if (reportFiles.length) index += `## Årsberetning\n\n${reportFiles.map((r) => `- ${link(start, r, path.posix.basename(r, '.md'))}`).join('\n')}\n\n`;
  for (const [type, label] of [['arsmote', 'Årsmøter'], ['styremote', 'Styremøter']]) {
    const list = meetingIndex.filter((x) => x.m.type === type).reverse();
    if (list.length) index += `## ${label}\n\n${list.map((x) => `- ${link(start, x.rel, `${x.m.starts_at.slice(0, 10)} ${x.m.title}`)}`).join('\n')}\n\n`;
  }
  if (positionFiles.length) index += `## Stillingsinstrukser\n\n${positionFiles.map((p) => `- ${link(start, p.rel, p.label)}`).join('\n')}\n\n`;
  index += `## Dokumenter\n\n${docPathById.size === 1 ? '1 dokument' : `${docPathById.size} dokumenter`} i mappen *Dokumenter*, ordnet i de samme mappene som i appen. Dokumentene er også lenket fra møtene og stillingsinstruksene.\n`;
  add(start, md(index));
  // Obsidian: vis også Word/Excel/PDF i filoversikten, og bruk vanlige relative lenker for nye lenker
  add('.obsidian/app.json', md(JSON.stringify({ showUnsupportedFiles: true, newLinkFormat: 'relative', useMarkdownLinks: true }, null, 2)));

  return { entries, docCount: docPathById.size };
}

module.exports = { buildReadable, safeName, link, csv, ROOT };
