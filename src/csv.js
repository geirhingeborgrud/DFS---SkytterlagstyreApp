'use strict';

/** Dekoder bytes som UTF-8, og faller tilbake til Windows-1252 (typisk Excel-eksport). */
function decode(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

/** Enkel CSV-parser med støtte for anførselstegn. Oppdager ; , eller tab som skilletegn. */
function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = [';', ',', '\t'].map((d) => [d, firstLine.split(d).length]);
  const delim = counts.sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

function norm(h) {
  return h.toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a').replace(/[^a-z0-9]/g, '');
}

const HEADER_MAP = {
  shooter_id: ['skytterid', 'skytternr', 'skytternummer', 'skytteridnr', 'medlemsnr', 'medlemsnummer', 'personid', 'id'],
  first_name: ['fornavn'],
  last_name: ['etternavn'],
  name: ['navn', 'fulltnavn'],
  birth_date: ['fodselsdato', 'fodt', 'fodselsdag'],
  email: ['epost', 'epostadresse', 'email', 'mail'],
  phone: ['mobil', 'mobilnr', 'telefon', 'tlf', 'mobiltelefon'],
  address: ['adresse', 'gateadresse'],
  postal_code: ['postnr', 'postnummer'],
  city: ['poststed', 'sted'],
  class: ['klasse', 'skytterklasse'],
  paid: ['betalt', 'kontingentbetalt', 'betaltkontingent', 'sistbetalt', 'betaltar', 'kontingentar', 'betalingsdato', 'betaltdato', 'kontingent', 'kontingentstatus', 'innbetalt', 'innbetalingsdato', 'betalingsstatus'],
  paid_year: ['ar', 'arstall', 'sesong', 'medlemsar'],
};

function toIsoDate(s) {
  if (!s) return null;
  s = s.trim();
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

/**
 * Gjør om en medlemsliste (CSV eksportert fra MittDFS eller regneark) til medlemsobjekter.
 * Returnerer { members, unknownHeaders }.
 */
function membersFromCsv(buf) {
  return membersFromRows(parseCsv(decode(buf)));
}

// ---- HTML (lagret side fra MittDFS) ----------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', aelig: 'æ', oslash: 'ø', aring: 'å', AElig: 'Æ', Oslash: 'Ø', Aring: 'Å', eacute: 'é' };
function htmlText(s) {
  return s
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Alle tabeller i et HTML-dokument som lister av rader. */
function htmlTables(html) {
  const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  const tables = [];
  for (const t of clean.match(/<table[\s\S]*?<\/table>/gi) || []) {
    const rows = [];
    for (const tr of t.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
      const cells = (tr.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || []).map((c) => htmlText(c.replace(/^<t[hd][^>]*>|<\/t[hd]>$/gi, '')));
      if (cells.some((c) => c)) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

/** Hvor mange kolonneoverskrifter i raden appen kjenner igjen. */
function knownHeaders(row) {
  return row.map(norm).filter((h) => Object.values(HEADER_MAP).some((list) => list.includes(h))).length;
}

/**
 * Leser medlemmer fra CSV, innlimt tabell (fra nettleser) eller lagret HTML-side.
 * Velger den tabellen som har flest kjente kolonneoverskrifter.
 */
function membersFromAny(buf) {
  const text = decode(buf);
  if (/<table/i.test(text)) {
    const tables = htmlTables(text)
      .map((rows) => {
        // Overskriften er ikke alltid første rad – bruk raden med flest kjente kolonnenavn blant de første
        let best = 0;
        rows.slice(0, 5).forEach((r, i) => { if (knownHeaders(r) > knownHeaders(rows[best])) best = i; });
        return rows.slice(best);
      })
      .filter((rows) => knownHeaders(rows[0]) >= 2)
      .sort((a, b) => knownHeaders(b[0]) - knownHeaders(a[0]) || b.length - a.length);
    if (tables.length) return { ...membersFromRows(tables[0]), source: 'html' };
    return { members: [], unknownHeaders: [], source: 'html' };
  }
  return { ...membersFromRows(parseCsv(text)), source: 'tekst' };
}

function membersFromRows(rows) {
  if (rows.length < 2) return { members: [], unknownHeaders: [] };
  const headers = rows[0].map(norm);
  const col = {};
  const unknownHeaders = [];
  headers.forEach((h, i) => {
    const key = Object.keys(HEADER_MAP).find((k) => HEADER_MAP[k].includes(h));
    if (key && col[key] === undefined) col[key] = i;
    else if (!key) unknownHeaders.push(rows[0][i]);
  });
  const get = (r, k) => (col[k] !== undefined ? (r[col[k]] || '').trim() || null : null);
  const members = [];
  for (const r of rows.slice(1)) {
    let first = get(r, 'first_name');
    let last = get(r, 'last_name');
    const name = get(r, 'name');
    if ((!first || !last) && name) {
      if (name.includes(',')) { [last, first] = name.split(',').map((s) => s.trim()); }
      else { const p = name.split(/\s+/); last = p.length > 1 ? p.pop() : ''; first = p.join(' '); }
    }
    if (!first && !last) continue;
    members.push({
      shooter_id: get(r, 'shooter_id'),
      first_name: first || '',
      last_name: last || '',
      birth_date: toIsoDate(get(r, 'birth_date')),
      email: get(r, 'email'),
      phone: get(r, 'phone'),
      address: get(r, 'address'),
      postal_code: get(r, 'postal_code'),
      city: get(r, 'city'),
      class: get(r, 'class'),
      paid: get(r, 'paid'),
      paid_year: get(r, 'paid_year'),
    });
  }
  return { members, unknownHeaders };
}

module.exports = { parseCsv, membersFromCsv, membersFromAny, htmlTables, toIsoDate, decode };
