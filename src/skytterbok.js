'use strict';
/**
 * Søk i Skytterboka (eller andre oppslagsverk) lastet opp som PDF.
 * Teksten hentes ut side for side ved opplasting og lagres i reference_pages,
 * slik at et søk kan svare med hvilke sider en tekst står på.
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let pdfjsPromise;
function pdfjs() {
  if (!pdfjsPromise) {
    const file = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'legacy', 'build', 'pdf.mjs');
    pdfjsPromise = import(pathToFileURL(file).href);
  }
  return pdfjsPromise;
}

/** Henter ut tekst fra hver side i en PDF. Returnerer [{ page, text }]. */
async function extractPages(buffer) {
  const lib = await pdfjs();
  const task = lib.getDocument({
    data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0,
  });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let text = '';
      for (const item of tc.items) {
        if (typeof item.str !== 'string') continue;
        text += item.str + (item.hasEOL ? '\n' : ' ');
      }
      pages.push({ page: i, text: cleanText(text) });
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return pages;
}

function cleanText(t) {
  return t
    .replace(/­/g, '') // myk bindestrek
    .replace(/(\p{L})-\s*\n\s*(\p{Ll})/gu, '$1$2') // orddeling over linjeskift: «skyte-\nleder» → «skyteleder»
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Normalisert tekst for søk: små bokstaver og enkle mellomrom (samme lengde-mapping som visningstekst). */
function normalize(t) {
  // Tegn for tegn, slik at indeksene i normalisert tekst svarer til originalteksten
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (/\s/.test(c)) { out += ' '; continue; }
    const l = c.toLowerCase();
    out += l.length === 1 ? l : c;
  }
  return out;
}

/** Deler søket i termer; «sitat i anførselstegn» søkes som uttrykk. */
function parseQuery(q) {
  const terms = [];
  const re = /"([^"]+)"|«([^»]+)»|(\S+)/g;
  let m;
  while ((m = re.exec(q || ''))) {
    const t = normalize((m[1] || m[2] || m[3]).trim()).replace(/^[.,;:!?()]+|[.,;:!?()]+$/g, '').replace(/\s+/g, ' ');
    if (t.length >= 2 && !terms.includes(t)) terms.push(t);
  }
  return terms.slice(0, 8);
}

function countAll(hay, needle) {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) { n++; i = hay.indexOf(needle, i + needle.length); }
  return n;
}

/**
 * Lager inntil `max` utdrag rundt treffene. Hvert utdrag er en liste segmenter
 * [{ text, hit }] slik at visningen kan utheve treff uten rå HTML.
 */
function snippets(text, norm, terms, { max = 3, radius = 90 } = {}) {
  const hits = [];
  for (const t of terms) {
    let i = norm.indexOf(t);
    while (i !== -1) { hits.push([i, i + t.length]); i = norm.indexOf(t, i + t.length); }
  }
  hits.sort((a, b) => a[0] - b[0]);
  const windows = [];
  for (const [s, e] of hits) {
    const last = windows[windows.length - 1];
    if (last && s - radius <= last.end) { last.end = Math.max(last.end, e + radius); last.hits.push([s, e]); }
    else windows.push({ start: Math.max(0, s - radius), end: e + radius, hits: [[s, e]] });
    if (windows.length > max) break;
  }
  return windows.slice(0, max).map((w) => {
    const end = Math.min(text.length, w.end);
    // Juster til ordgrenser
    let start = w.start;
    if (start > 0) { const sp = text.indexOf(' ', start); if (sp !== -1 && sp < w.hits[0][0]) start = sp + 1; }
    let stop = end;
    if (stop < text.length) { const sp = text.lastIndexOf(' ', stop); if (sp > w.hits[w.hits.length - 1][1]) stop = sp; }
    const segs = [];
    let pos = start;
    for (const [s, e] of w.hits) {
      if (s < pos) continue;
      if (s > pos) segs.push({ text: text.slice(pos, s), hit: false });
      segs.push({ text: text.slice(s, Math.min(e, stop)), hit: true });
      pos = e;
    }
    if (pos < stop) segs.push({ text: text.slice(pos, stop), hit: false });
    for (const sg of segs) sg.text = sg.text.replace(/\s+/g, ' ');
    return { before: start > 0, after: stop < text.length, segs };
  });
}

/**
 * Søker i én bok eller alle. Sider der alle termer finnes kommer først (fullt treff);
 * finnes ingen slike, vises sider med minst én av termene (delvis treff).
 */
function search(db, q, { bookId } = {}) {
  const terms = parseQuery(q);
  if (!terms.length) return { terms, results: [], partial: false, total: 0 };
  const books = new Map(db.prepare('SELECT * FROM reference_books').all().map((b) => [b.id, b]));
  const rows = bookId
    ? db.prepare('SELECT book_id, page, text, norm FROM reference_pages WHERE book_id = ? ORDER BY page').all(bookId)
    : db.prepare('SELECT book_id, page, text, norm FROM reference_pages ORDER BY book_id, page').all();
  const full = [];
  const any = [];
  for (const r of rows) {
    const counts = terms.map((t) => countAll(r.norm, t));
    const found = counts.filter((c) => c > 0).length;
    if (!found) continue;
    const hit = { book: books.get(r.book_id), page: r.page, counts, score: counts.reduce((a, b) => a + b, 0), found, row: r };
    (found === terms.length ? full : any).push(hit);
  }
  const partial = !full.length && terms.length > 1;
  const list = (full.length ? full : any)
    .sort((a, b) => b.found - a.found || (b.book.year || 0) - (a.book.year || 0) || a.page - b.page);
  const results = list.map((h) => ({
    book: h.book,
    page: h.page,
    printedPage: h.page - (h.book.page_offset || 0),
    counts: h.counts,
    score: h.score,
    snippets: snippets(h.row.text, h.row.norm, terms),
  }));
  return { terms, results, partial, total: results.reduce((s, r) => s + r.score, 0) };
}

// ---- Issuu ------------------------------------------------------------------

/** Plukker ut bruker og dokumentnavn fra en issuu.com/<bruker>/docs/<dokument>-lenke. */
function parseIssuu(url) {
  const m = /^https?:\/\/(?:www\.)?issuu\.com\/([^/?#]+)\/docs\/([^/?#]+)/i.exec(url || '');
  return m ? { user: m[1], doc: m[2] } : null;
}
function issuuEmbed(url) {
  const p = parseIssuu(url);
  return p ? `https://e.issuu.com/embed.html?d=${encodeURIComponent(p.doc)}&u=${encodeURIComponent(p.user)}` : null;
}
function issuuPage(url, page) {
  const p = parseIssuu(url);
  return p ? `https://issuu.com/${encodeURIComponent(p.user)}/docs/${encodeURIComponent(p.doc)}/${page}` : null;
}

module.exports = { extractPages, normalize, parseQuery, snippets, search, cleanText, parseIssuu, issuuEmbed, issuuPage };
