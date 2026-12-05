'use strict';
/**
 * Innhold til utskrift, PDF og Word: møteprotokoll, innkalling, oppgaver, årshjul, arbeidslogg,
 * styret og utvalg, stillingsinstrukser. Alt bygges som blokker (se ./pdf.js) og kan gjøres om til
 * PDF med toPdf og til Word med toDocx.
 */
const { getSetting } = require('../db');
const { fullName, fmtDate, fmtLocal, caseNo, BOARD_ROLES, MONTHS, TASK_STATUS, MEETING_STATUS } = require('../helpers');
const tpl = require('../meeting-template');
const sections = require('../report-sections');
const { fiscalPeriod } = require('../fiscal');
const { toPdf } = require('./pdf');
const { toDocx } = require('./docx');

const LOGO_OK = ['image/png', 'image/jpeg'];

/** Brevhode: lagets navn, hovedorganisasjon og logoer. parentDefault: standardnavn ut fra organisasjonstypen. */
function brand(db, files, { parentDefault = '' } = {}) {
  const clubName = getSetting(db, 'club_name', 'Laget');
  const parentName = getSetting(db, 'parent_org_name', parentDefault) || '';
  const logo = (prefix) => {
    const file = getSetting(db, `${prefix}_file`);
    if (!file || !files || !files.exists(file) || !LOGO_OK.includes(getSetting(db, `${prefix}_mime`, 'image/png'))) return null;
    try { return { data: files.read(file) }; } catch { return null; }
  };
  return { clubName, parentName, own: logo('logo'), parent: logo('parent_logo') };
}

const head = (b) => ({ head: { title: b.clubName, subtitle: b.parentName ? `Tilsluttet ${b.parentName}` : '', own: b.own, parent: b.parent } });
const who = (list) => list.map((p) => p.name + (p.role ? ` (${p.role})` : '')).join(', ');

function autoBlocks(it, auto) {
  if (it.auto === 'forrige-protokoll') {
    return [{ note: auto.prev ? `Forrige møte: ${auto.prev.title} ${fmtDate(auto.prev.starts_at.slice(0, 10))}` : 'Ingen tidligere gjennomførte styremøter er registrert.' }];
  }
  if (it.auto === 'oppfolging') {
    const out = [];
    if (auto.openDecisions.length) {
      out.push({ p: 'Vedtak som ikke er fulgt opp:' });
      for (const d of auto.openDecisions) out.push({ li: `Sak ${caseNo(d)} ${d.title} – ${d.responsible}${d.due_date ? `, frist ${fmtDate(d.due_date)}` : ''}` });
    }
    if (auto.openTasks.length) {
      out.push({ p: 'Åpne oppgaver:' });
      for (const t of auto.openTasks) out.push({ li: `${t.title}${t.assignee_name ? ` – ${t.assignee_name}` : ''}${t.due_date ? `, frist ${fmtDate(t.due_date)}` : ''}` });
    }
    return out.length ? out : [{ note: 'Ingen åpne vedtak eller oppgaver.' }];
  }
  return [];
}

/** Protokoll eller innkalling for et møte. kind: 'protokoll' | 'innkalling' */
function meetingBlocks(db, m, b, kind = 'protokoll') {
  const items = db.prepare('SELECT * FROM meeting_items WHERE meeting_id = ? ORDER BY sort, number').all(m.id);
  const people = tpl.participants(db, m.id);
  const auto = tpl.autoContent(db, m);
  const blocks = [head(b), { h1: `${kind === 'protokoll' ? 'Protokoll' : 'Innkalling'} – ${m.title}` }];
  const meta = [['Tid', `${fmtLocal(m.starts_at)}${m.ends_at ? `–${fmtLocal(m.ends_at).split(' ').pop()}` : ''}`],
    ['Sted', [m.location, m.meet_url ? (kind === 'protokoll' ? 'Google Meet' : m.meet_url) : null].filter(Boolean).join(' / ') || (kind === 'protokoll' ? '–' : 'Avklares')]];
  if (kind === 'protokoll') {
    const present = people.present.filter((p) => !p.guest);
    const guests = people.present.filter((p) => p.guest);
    if (present.length) meta.push(['Til stede', who(present)]);
    if (people.absent.length) meta.push(['Forfall', who(people.absent)]);
    if (guests.length) meta.push(['Andre til stede', who(guests)]);
    if (people.invited.length) meta.push(['Innkalt', who(people.invited)]);
    if (m.chair) meta.push(['Møteleder', m.chair]);
    if (m.secretary) meta.push(['Referent', m.secretary]);
    meta.push(['Status', MEETING_STATUS[m.status] || m.status]);
  } else {
    const invited = [...people.members, ...people.guests];
    if (invited.length) meta.push(['Innkalt', who(invited)]);
  }
  blocks.push({ meta });
  if (kind === 'protokoll' && m.notes) blocks.push({ p: m.notes });
  if (kind === 'innkalling') blocks.push({ h2: 'Saksliste' });
  if (!items.length) blocks.push({ note: kind === 'protokoll' ? 'Ingen saker registrert.' : 'Sakslisten kommer.' });
  for (const it of items) {
    blocks.push({ [kind === 'protokoll' ? 'h2' : 'h3']: `Sak ${caseNo(it)} ${it.title}` });
    blocks.push({ small: tpl.ITEM_KINDS[it.kind] || 'Sak' });
    if (it.description) blocks.push({ p: it.description });
    blocks.push(...autoBlocks(it, auto));
    if (kind === 'protokoll') {
      if (it.decision || it.kind === 'vedtak' || it.kind === 'fast') blocks.push({ p: `Vedtak: ${it.decision || ''}` });
      if (it.responsible) blocks.push({ small: `Ansvarlig: ${it.responsible}${it.due_date ? ` · frist ${fmtDate(it.due_date)}` : ''}` });
    }
  }
  if (kind === 'protokoll') {
    const tasks = db.prepare(`SELECT t.*, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id WHERE t.meeting_id = ? ORDER BY t.due_date`).all(m.id);
    if (tasks.length) {
      blocks.push({ h2: 'Oppfølging' });
      for (const t of tasks) blocks.push({ check: `${t.title}${t.assignee ? ` – ${t.assignee}` : ''}${t.due_date ? ` (frist ${fmtDate(t.due_date)})` : ''}`, done: t.status === 'ferdig' });
    }
    blocks.push({ sign: [m.chair || 'Møteleder', m.secretary || 'Referent'] });
  } else {
    blocks.push({ space: 8 }, { note: 'Eventuelle forfall meldes til leder.' });
  }
  return blocks;
}

function tasksBlocks(db, b) {
  const tasks = db.prepare(`SELECT t.*, u.name AS assignee FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
                            ORDER BY t.status = 'ferdig', t.due_date IS NULL, t.due_date, t.id`).all();
  const blocks = [head(b), { h1: 'Oppgaver' }];
  const open = tasks.filter((t) => t.status !== 'ferdig');
  const done = tasks.filter((t) => t.status === 'ferdig');
  const table = (list) => ({ table: { head: ['Oppgave', 'Ansvarlig', 'Frist', 'Status'], rows: list.map((t) => [t.title, t.assignee || '', t.due_date ? fmtDate(t.due_date) : '', TASK_STATUS[t.status] || t.status]), widths: [5, 2.2, 1.4, 1.3] } });
  blocks.push({ h2: `Åpne (${open.length})` }, open.length ? table(open) : { note: 'Ingen åpne oppgaver.' });
  blocks.push({ h2: `Ferdige (${done.length})` }, done.length ? table(done) : { note: 'Ingen ferdige oppgaver.' });
  return blocks;
}

function wheelBlocks(db, b) {
  const annual = db.prepare('SELECT * FROM annual_items ORDER BY month, day IS NULL, day, id').all();
  const blocks = [head(b), { h1: 'Årshjul' }];
  for (let mo = 1; mo <= 12; mo++) {
    const rows = annual.filter((a) => a.month === mo);
    if (!rows.length) continue;
    const name = MONTHS[mo - 1];
    blocks.push({ h2: name.charAt(0).toUpperCase() + name.slice(1) });
    blocks.push({ table: { head: ['Dag', 'Aktivitet', 'Ansvarlig'], rows: rows.map((a) => [a.day ? `${a.day}.` : '', a.description ? `${a.title}\n${a.description}` : a.title, a.responsible || '']), widths: [0.7, 6, 2.3] } });
  }
  if (!annual.length) blocks.push({ note: 'Årshjulet er tomt.' });
  return blocks;
}

function worklogBlocks(db, b) {
  const rows = db.prepare(`SELECT w.*, c.name AS category FROM work_log w LEFT JOIN work_log_categories c ON c.id = w.category_id
                           ORDER BY w.done_date DESC, w.id DESC`).all();
  return [head(b), { h1: 'Arbeidslogg' },
    rows.length ? { table: { head: ['Dato', 'Kategori', 'Hva', 'Utført av'], rows: rows.map((e) => [fmtDate(e.done_date), e.category || '', e.content || '', e.performed_name || '']), widths: [1.3, 1.8, 5, 1.9] } } : { note: 'Arbeidsloggen er tom.' }];
}

function boardBlocks(db, b) {
  const roles = db.prepare(`SELECT r.role, m.* FROM member_roles r JOIN members m ON m.id = r.member_id WHERE m.active = 1`).all();
  const order = Object.keys(BOARD_ROLES);
  roles.sort((x, y) => order.indexOf(x.role) - order.indexOf(y.role) || fullName(x).localeCompare(fullName(y), 'nb'));
  const blocks = [head(b), { h1: 'Styret og utvalg' }, { h2: 'Verv' }];
  blocks.push(roles.length ? { table: { head: ['Verv', 'Navn', 'E-post', 'Mobil'], rows: roles.map((r) => [BOARD_ROLES[r.role] || r.role, fullName(r), r.email || '', r.phone || '']), widths: [2, 2.5, 3, 1.5] } } : { note: 'Ingen verv registrert.' });
  for (const c of db.prepare('SELECT * FROM committees ORDER BY sort, name').all()) {
    const ms = db.prepare(`SELECT cm.role, m.* FROM committee_members cm JOIN members m ON m.id = cm.member_id WHERE cm.committee_id = ? ORDER BY m.last_name`).all(c.id);
    blocks.push({ h2: c.name });
    if (c.description) blocks.push({ p: c.description });
    blocks.push(ms.length ? { table: { head: ['Rolle', 'Navn', 'E-post', 'Mobil'], rows: ms.map((r) => [r.role || 'Medlem', fullName(r), r.email || '', r.phone || '']), widths: [2, 2.5, 3, 1.5] } } : { note: 'Ingen medlemmer.' });
  }
  return blocks;
}

function positionBlocks(db, b, role, holders) {
  const label = BOARD_ROLES[role];
  const blocks = [head(b), { h1: `Stillingsinstruks – ${label}` }, { meta: [['Innehaver', holders.map(fullName).join(', ') || '–']] }];
  for (const l of db.prepare('SELECT * FROM checklists WHERE role = ? ORDER BY sort, id').all(role)) {
    blocks.push({ h2: l.title });
    for (const i of db.prepare('SELECT * FROM checklist_items WHERE checklist_id = ? ORDER BY sort, id').all(l.id)) {
      blocks.push({ check: `${i.text}${i.done_at ? ` (utført ${fmtDate(i.done_at)})` : ''}`, done: !!i.done_at });
    }
  }
  return blocks;
}

/** Et elektronisk signert avsnitt (valgkomiteens innstilling, ungdomsleders beretning, revisjonsberetning). */
function signedSectionBlocks(db, b, row) {
  const def = sections.SECTIONS[row.section];
  const sec = { ...row, signatures: JSON.parse(row.signatures || '[]') };
  const blocks = [head(b), { h1: `${def.title} ${fiscalPeriod(db, row.year).name}` }];
  for (const para of String(row.approved_text || '').split(/\n{2,}/)) {
    const lines = para.split('\n');
    if (lines.every((l) => /^\s*[-•]\s+/.test(l))) lines.forEach((l) => blocks.push({ li: l.replace(/^\s*[-•]\s+/, '') }));
    else blocks.push({ p: para });
  }
  blocks.push({ space: 10 }, { h3: 'Elektronisk signatur' });
  blocks.push({ table: { head: ['Navn', 'Rolle', 'Sted', 'Signert'], rows: sec.signatures.map((x) => [x.name, x.title || def.signLabel, x.place || '', fmtLocal(x.at)]), widths: [3, 2.5, 2, 2] } });
  blocks.push({ small: `Godkjent ${fmtLocal(row.approved_at)}. Signert i styreappen med innlogget bruker.` });
  return blocks;
}

/** Utlånserklæring med signaturfelt. */
function loanBlocks(b, l) {
  const blocks = [head(b), { h1: `Utlånserklæring – ${fullName(l)}` },
    { meta: [['Våpen', [l.manufacturer, l.model, l.serial_number].filter(Boolean).join(' ')], ['Fra', fmtDate(l.from_date)], ['Til', l.to_date ? fmtDate(l.to_date) : '–'],
      ['Status', l.status === 'returnert' ? `Returnert ${fmtDate(l.returned_at)}` : 'Aktiv']] }];
  for (const para of String(l.text || '').split(/\n{2,}/)) blocks.push({ p: para });
  blocks.push({ sign: [`Låntaker: ${fullName(l)}`, `For ${b.clubName}`] });
  return blocks;
}

/** Årsberetning fra beretningBlocks (h1/h2/p/li/note/sign) med brevhode. */
const reportBlocks = (b, blocks) => [head(b), ...blocks];

const sectionTitle = (key) => (sections.SECTIONS[key] ? sections.SECTIONS[key].title : key);

/** Lager både PDF og Word. */
function render(blocks, { title, author, word = true }) {
  return { pdf: toPdf(blocks, { title, author }), docx: word ? toDocx(blocks, { title, author }) : null };
}

module.exports = { sectionTitle, brand, meetingBlocks, signedSectionBlocks, loanBlocks, tasksBlocks, wheelBlocks, worklogBlocks, boardBlocks, positionBlocks, reportBlocks, render, toPdf, toDocx };
