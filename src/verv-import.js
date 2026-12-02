'use strict';
/**
 * Leser styre, verv og utvalg fra tekst kopiert fra MittDFS (eller en CSV/Excel-eksport).
 *
 * MittDFS har ikke et åpent API, og sidene krever innlogging. I stedet markerer styret
 * oversikten over tillitsvalgte på mittdfs.no, kopierer (Ctrl+C) og limer den inn i appen.
 * Parseren er tolerant for formatet:
 *  - tabeller (tab, semikolon) med eller uten overskriftsrad (Verv/Rolle, Navn/Fornavn/Etternavn, Skytter-ID, Utvalg)
 *  - linjer som «Leder: Ola Hansen», «Ola Hansen – Kasserer», «Kasserer  Ola Hansen»
 *  - overskrifter som «Styret», «Stevneutvalg», «Valgkomité» som gjelder for linjene under
 */
const { decode } = require('./csv');

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const plain = (s) => norm(s).replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a').replace(/é/g, 'e');

/** Tolker et verv-navn til en av appens styreroller. */
function boardRoleFromText(text, { inBoard = true } = {}) {
  const t = plain(text);
  if (!t) return null;
  if (/valgkomit/.test(t)) return 'valgkomite';
  if (/revisor/.test(t)) return 'revisor';
  if (/(utvalg|komite|gruppe)/.test(t)) return null; // verv i utvalg, ikke styret
  if (/nestleder|nestformann|vise ?leder/.test(t)) return 'nestleder';
  if (/^(styre)?leder$|styreleder|^formann$|^president$/.test(t)) return inBoard ? 'styreleder' : null;
  if (/sekret/.test(t)) return 'sekretar';
  if (/kasserer|okonomiansvarlig|okonomileder/.test(t)) return 'kasserer';
  if (/ungdom/.test(t)) return 'ungdomsleder';
  if (/ammunisjon|ammo/.test(t) && !/vapen/.test(t)) return 'ammunisjonsansvarlig';
  if (/vapen/.test(t)) return 'vapenansvarlig';
  if (/bane(ansvarlig|sjef|leder)/.test(t)) return 'baneansvarlig';
  if (/vara/.test(t)) return 'varamedlem';
  if (/^styremedlem$|^medlem( av styret)?$|^styremedlem /.test(t)) return inBoard ? 'styremedlem' : null;
  return null;
}

/** Finner utvalgsnavn i en tekst («Leder stevneutvalg» → «Stevneutvalg»). */
function committeeFromText(text) {
  const m = /([A-Za-zÆØÅæøå-]*(?:utvalg|komité|komite|gruppe|råd))/i.exec(text || '');
  if (!m) return null;
  if (/^valgkomit/i.test(m[1])) return null; // valgkomiteen er et eget verv
  const name = m[1];
  return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
}

function isHeading(cells) {
  if (cells.length !== 1) return false;
  const t = cells[0];
  if (/\d/.test(t) || t.split(/\s+/).length > 4) return false;
  return /^(styre|styret|hovedstyre)$/i.test(t.trim()) || !!committeeFromText(t) || /^valgkomit/i.test(t) || /^revisor(er)?$/i.test(t);
}

function splitLine(line) {
  if (line.includes('\t')) return line.split('\t').map((c) => c.trim()).filter(Boolean);
  if (line.includes(';')) return line.split(';').map((c) => c.trim()).filter(Boolean);
  let m = /^([^:]{2,60}):\s*(.+)$/.exec(line);
  if (m) return [m[1].trim(), m[2].trim()];
  m = /^(.+?)\s+[–—-]\s+(.+)$/.exec(line);
  if (m) return [m[1].trim(), m[2].trim()];
  if (/\s{2,}/.test(line)) return line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
  return [line.trim()];
}

const HEADER = {
  role: ['verv', 'rolle', 'funksjon', 'tittel', 'oppgave'],
  name: ['navn', 'fulltnavn', 'person'],
  first: ['fornavn'],
  last: ['etternavn'],
  shooter: ['skytterid', 'skytternr', 'skytternummer', 'medlemsnr', 'medlemsnummer', 'id'],
  group: ['utvalg', 'gruppe', 'komite', 'organ', 'enhet'],
};
function headerKey(cell) {
  const c = plain(cell).replace(/[^a-z0-9]/g, '');
  return Object.keys(HEADER).find((k) => HEADER[k].includes(c)) || null;
}

/**
 * Tolker teksten til rader: { line, name, shooterId, roleText, group, boardRole, committee, committeeRole }
 */
function parseVerv(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/ /g, ' ').trim()).filter(Boolean);
  const rows = [];
  let header = null;
  let group = null; // null = styret / ukjent
  lines.forEach((line, i) => {
    const cells = splitLine(line);
    if (i === 0 || !header) {
      const keys = cells.map(headerKey);
      if (keys.filter(Boolean).length >= 2) { header = keys; return; }
    }
    if (isHeading(cells)) {
      group = /^(styre|styret|hovedstyre)$/i.test(cells[0]) ? null : cells[0];
      return;
    }
    let name = null; let shooterId = null; let roleText = null; let rowGroup = group;
    if (header) {
      const get = (k) => { const idx = header.indexOf(k); return idx !== -1 ? cells[idx] || null : null; };
      name = get('name') || [get('first'), get('last')].filter(Boolean).join(' ') || null;
      shooterId = get('shooter');
      roleText = get('role');
      rowGroup = get('group') || group;
    } else {
      const rest = [];
      for (const c of cells) {
        if (!shooterId && /^\d{3,10}$/.test(c.replace(/\s/g, ''))) shooterId = c.replace(/\s/g, '');
        else if (!roleText && (boardRoleFromText(c) || committeeFromText(c) || /^(leder|medlem|nestleder|sekretær|vara(medlem)?|styremedlem)$/i.test(c))) roleText = c;
        else rest.push(c);
      }
      name = rest.join(' ').trim() || null;
    }
    if (!name) return;
    if (shooterId) shooterId = shooterId.replace(/\D/g, '') || null;
    name = name.replace(/\s+/g, ' ').trim();
    // «Etternavn, Fornavn» → «Fornavn Etternavn»
    if (/^[^,]+,\s*[^,]+$/.test(name)) { const [l, f] = name.split(',').map((x) => x.trim()); name = `${f} ${l}`; }

    const committee = (rowGroup && !/^(styre|styret)$/i.test(rowGroup) && !/^valgkomit|^revisor/i.test(rowGroup))
      ? (committeeFromText(rowGroup) || rowGroup) : committeeFromText(roleText);
    let boardRole = null; let committeeRole = null;
    if (committee) {
      committeeRole = (roleText || 'Medlem').replace(new RegExp(committee, 'i'), '').replace(/\s+(i|av)\s*$/i, '').trim() || 'Medlem';
      committeeRole = committeeRole.charAt(0).toUpperCase() + committeeRole.slice(1);
    } else {
      boardRole = boardRoleFromText(roleText) || (rowGroup && /^valgkomit/i.test(rowGroup) ? 'valgkomite' : null)
        || (rowGroup && /^revisor/i.test(rowGroup) ? 'revisor' : null);
    }
    rows.push({ line, name, shooterId, roleText, group: rowGroup, boardRole, committee, committeeRole });
  });
  return rows;
}

/** Finner medlem: Skytter-ID først, deretter entydig navn. */
function matchMember(db, row) {
  if (row.shooterId) {
    const m = db.prepare('SELECT * FROM members WHERE shooter_id = ?').get(row.shooterId);
    if (m) return { member: m, how: 'Skytter-ID' };
  }
  const n = plain(row.name);
  const all = db.prepare('SELECT * FROM members').all();
  const hits = all.filter((m) => plain(`${m.first_name} ${m.last_name}`) === n || plain(`${m.last_name} ${m.first_name}`) === n);
  if (hits.length === 1) return { member: hits[0], how: 'navn' };
  if (hits.length > 1) {
    const active = hits.filter((m) => m.active);
    if (active.length === 1) return { member: active[0], how: 'navn' };
    return { member: null, ambiguous: hits.length };
  }
  return { member: null };
}

function readUpload(buf) {
  return decode(buf);
}

module.exports = { parseVerv, matchMember, boardRoleFromText, committeeFromText, readUpload };
