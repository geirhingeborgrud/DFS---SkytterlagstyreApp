'use strict';
/**
 * Enkel PDF-generator uten eksterne biblioteker (A4, Helvetica, norske tegn).
 *
 * Tar samme blokkformat som Word-generatoren (se ./blocks.js):
 *   { head: { title, subtitle, own, parent } }   brevhode med logoer (own/parent: { data, mime })
 *   { h1 } { h2 } { h3 } { p } { li } { check, done } { note } { small }
 *   { meta: [[etikett, verdi], …] }   { table: { head: [...], rows: [[...]], widths: [andeler] } }
 *   { sign: ['Navn', …] }   { hr: true }   { space: pt }
 *
 * Bilder: JPEG og PNG (8 bit, med eller uten gjennomsiktighet). Andre formater hoppes over.
 */
const zlib = require('node:zlib');

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = { left: 56, right: 56, top: 56, bottom: 64 };
const TEXT_W = PAGE_W - M.left - M.right;

// Tegnbredder (1/1000 em) fra Adobes AFM-filer for Helvetica og Helvetica-Bold, tegn 32–126
const W_REG = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const W_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
const W_EXTRA = { 'æ': [889, 889], 'ø': [611, 611], 'å': [556, 556], 'Æ': [1000, 1000], 'Ø': [778, 778], 'Å': [667, 722], '–': [556, 556], '—': [1000, 1000], '«': [556, 556], '»': [556, 556], '•': [350, 350], '·': [278, 278], '’': [222, 278], '‘': [222, 278], '“': [333, 500], '”': [333, 500], '…': [1000, 1000], '§': [556, 556], '°': [400, 400], '€': [556, 556], 'é': [556, 556], 'è': [556, 556], 'ü': [556, 611], 'ö': [556, 611], 'ä': [556, 556], 'Ö': [778, 778], 'Ä': [667, 722], 'Ü': [722, 722], '×': [584, 584], '½': [834, 834] };

// Unicode → WinAnsiEncoding
const WIN = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };
function encodeChar(ch) {
  const c = ch.codePointAt(0);
  if (c >= 32 && c < 127) return c;
  if (WIN[ch]) return WIN[ch];
  if (c >= 0xa0 && c <= 0xff) return c;
  return 0x3f; // ?
}
function charWidth(ch, bold) {
  const c = ch.codePointAt(0);
  if (c >= 32 && c < 127) return (bold ? W_BOLD : W_REG)[c - 32];
  if (W_EXTRA[ch]) return W_EXTRA[ch][bold ? 1 : 0];
  return 556;
}
const textWidth = (s, size, bold) => [...s].reduce((w, ch) => w + charWidth(ch, bold), 0) * size / 1000;
const hex = (s) => `<${[...s].map((ch) => encodeChar(ch).toString(16).padStart(2, '0')).join('')}>`;

/** Bryter tekst i linjer som får plass innenfor bredden. Linjeskift i teksten beholdes. */
function wrap(text, size, bold, width) {
  const out = [];
  for (const para of String(text ?? '').replace(/\r/g, '').replace(/\t/g, '    ').split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      const cand = line + word;
      if (textWidth(cand.trimEnd(), size, bold) <= width || !line.trim()) {
        // Et ord som er lengre enn hele linjen deles
        if (!line.trim() && textWidth(cand, size, bold) > width) {
          let part = '';
          for (const ch of cand) {
            if (textWidth(part + ch, size, bold) > width && part) { out.push(part); part = ''; }
            part += ch;
          }
          line = part;
        } else line = cand;
      } else {
        out.push(line.trimEnd());
        line = /^\s+$/.test(word) ? '' : word;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

// ---- Bilder ------------------------------------------------------------------------

function jpegInfo(buf) {
  let p = 2;
  while (p < buf.length) {
    if (buf[p] !== 0xff) return null;
    const marker = buf[p + 1];
    const len = buf.readUInt16BE(p + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: buf.readUInt16BE(p + 5), w: buf.readUInt16BE(p + 7), comps: buf[p + 9] };
    }
    p += 2 + len;
  }
  return null;
}

/** Leser PNG (8 bit) til RGB/grå og egen alfakanal. */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  let p = 8;
  let ihdr; let plte; let trns;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!ihdr || ihdr.depth !== 8 || ihdr.interlace) return null;
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.color];
  if (!chans) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const { w, h } = ihdr;
  const stride = w * chans;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= chans ? px[y * stride + x - chans] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= chans && y > 0 ? px[(y - 1) * stride + x - chans] : 0;
      let v = src[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c; const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 0xff;
    }
  }
  const n = w * h;
  const gray = ihdr.color === 0 || ihdr.color === 4;
  const color = Buffer.alloc(n * (gray ? 1 : 3));
  let alpha = null;
  if (ihdr.color === 4 || ihdr.color === 6 || (ihdr.color === 3 && trns)) alpha = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    if (ihdr.color === 0) color[i] = px[i];
    else if (ihdr.color === 4) { color[i] = px[i * 2]; alpha[i] = px[i * 2 + 1]; }
    else if (ihdr.color === 2) px.copy(color, i * 3, i * 3, i * 3 + 3);
    else if (ihdr.color === 6) { px.copy(color, i * 3, i * 4, i * 4 + 3); alpha[i] = px[i * 4 + 3]; }
    else { const k = px[i]; if (plte) plte.copy(color, i * 3, k * 3, k * 3 + 3); if (alpha) alpha[i] = trns && k < trns.length ? trns[k] : 255; }
  }
  return { w, h, gray, color, alpha };
}

function loadImage(img) {
  if (!img || !img.data) return null;
  const buf = img.data;
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const info = jpegInfo(buf);
    return info ? { kind: 'jpeg', w: info.w, h: info.h, comps: info.comps, data: buf } : null;
  }
  try { const png = decodePng(buf); return png ? { kind: 'png', ...png } : null; } catch { return null; }
}

// ---- Oppsett av sider -----------------------------------------------------------------

function render(blocks, { title = '', footer = '' } = {}) {
  const pages = [];
  const images = [];
  let ops = null;
  let y = 0;
  const newPage = () => { ops = []; pages.push(ops); y = PAGE_H - M.top; };
  newPage();
  const need = (h) => { if (y - h < M.bottom) newPage(); };
  const text = (s, x, yy, size, font = 'F1', rgb = null) => {
    ops.push(`BT ${rgb ? `${rgb} rg ` : ''}/${font} ${size} Tf ${x.toFixed(2)} ${yy.toFixed(2)} Td ${hex(s)} Tj ET`);
  };
  const lines = (s, { size = 10.5, font = 'F1', indent = 0, gap = 4, lead = 1.38, rgb = null, width = TEXT_W - indent, prefix = null }) => {
    const bold = font === 'F2';
    const ls = wrap(s, size, bold, width - (prefix ? 14 : 0));
    ls.forEach((l, i) => {
      need(size * lead);
      y -= size * lead;
      if (prefix && i === 0) text(prefix, M.left + indent, y, size, 'F1', rgb);
      text(l, M.left + indent + (prefix ? 14 : 0), y, size, font, rgb);
    });
    y -= gap;
  };
  const placeImage = (img, x, top, maxW, maxH) => {
    const im = loadImage(img);
    if (!im) return 0;
    const s = Math.min(maxW / im.w, maxH / im.h, 1);
    const w = im.w * s; const h = im.h * s;
    const name = `Im${images.length + 1}`;
    images.push({ name, im });
    ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${(top - h).toFixed(2)} cm /${name} Do Q`);
    return { w, h };
  };

  for (const b of blocks) {
    if (b.head) {
      const top = y;
      let x = M.left;
      let hh = 0;
      if (b.head.own) { const r = placeImage(b.head.own, x, top, 110, 56); if (r) { x += r.w + 12; hh = Math.max(hh, r.h); } }
      if (b.head.parent) { const im = loadImage(b.head.parent); if (im) { const s = Math.min(130 / im.w, 56 / im.h, 1); const r = placeImage(b.head.parent, PAGE_W - M.right - im.w * s, top, 130, 56); hh = Math.max(hh, r.h); } }
      const ty = top - 15;
      if (b.head.title) text(b.head.title, x, ty, 12, 'F2');
      if (b.head.subtitle) text(b.head.subtitle, x, ty - 14, 9, 'F1', '0.35 0.37 0.42');
      y = top - Math.max(hh, 34) - 10;
      ops.push(`0 0 0 RG 1.2 w ${M.left} ${y.toFixed(2)} m ${PAGE_W - M.right} ${y.toFixed(2)} l S`);
      y -= 18;
    } else if (b.h1) { need(40); lines(b.h1, { size: 18, font: 'F2', gap: 8 }); }
    else if (b.h2) { need(46); y -= 8; lines(b.h2, { size: 13.5, font: 'F2', gap: 4 }); }
    else if (b.h3) { need(40); y -= 4; lines(b.h3, { size: 11.5, font: 'F2', gap: 3 }); }
    else if (b.li !== undefined) lines(b.li, { indent: 10, prefix: '•', gap: 2 });
    else if (b.check !== undefined) lines(b.check, { indent: 10, prefix: b.done ? '[x]' : '[  ]', gap: 2 });
    else if (b.note !== undefined) lines(b.note, { size: 9.5, font: 'F3', rgb: '0.35 0.37 0.42' });
    else if (b.small !== undefined) lines(b.small, { size: 9, rgb: '0.35 0.37 0.42', gap: 3 });
    else if (b.p !== undefined) lines(b.p, {});
    else if (b.meta) {
      const lw = Math.max(...b.meta.map(([k]) => textWidth(k, 10, true))) + 14;
      for (const [k, v] of b.meta) {
        const ls = wrap(v || '–', 10, false, TEXT_W - lw);
        need(ls.length * 14);
        y -= 14; text(k, M.left, y, 10, 'F2');
        ls.forEach((l, i) => { if (i) y -= 14; text(l, M.left + lw, y, 10); });
      }
      y -= 10;
    } else if (b.table) {
      const { head = [], rows = [], widths } = b.table;
      const n = Math.max(head.length, ...rows.map((r) => r.length));
      const fr = widths || Array(n).fill(1);
      const total = fr.reduce((a, c) => a + c, 0);
      const cw = fr.map((f) => (f / total) * TEXT_W);
      const size = 9;
      const row = (cells, bold) => {
        const wrapped = cells.map((c, i) => wrap(c ?? '', size, bold, cw[i] - 6));
        const h = Math.max(...wrapped.map((w) => w.length)) * size * 1.3 + 6;
        if (y - h < M.bottom) { newPage(); if (!bold && head.length) row(head, true); }
        let x = M.left;
        if (bold) ops.push(`0.93 0.94 0.96 rg ${M.left} ${(y - h).toFixed(2)} ${TEXT_W.toFixed(2)} ${h.toFixed(2)} re f 0 0 0 rg`);
        wrapped.forEach((ls, i) => {
          ls.forEach((l, j) => text(l, x + 3, y - 3 - size * 1.05 - j * size * 1.3, size, bold ? 'F2' : 'F1'));
          x += cw[i];
        });
        y -= h;
        ops.push(`0.8 0.82 0.86 RG 0.5 w ${M.left} ${y.toFixed(2)} m ${PAGE_W - M.right} ${y.toFixed(2)} l S`);
      };
      if (head.length) row(head, true);
      for (const r of rows) row(r, false);
      y -= 10;
    } else if (b.sign) {
      need(70);
      y -= 46;
      const cols = Math.min(b.sign.length, 2) || 1;
      const w = (TEXT_W - (cols - 1) * 36) / cols;
      b.sign.forEach((name, i) => {
        if (i && i % cols === 0) { y -= 56; need(20); }
        const x = M.left + (i % cols) * (w + 36);
        ops.push(`0 0 0 RG 0.8 w ${x.toFixed(2)} ${y.toFixed(2)} m ${(x + w).toFixed(2)} ${y.toFixed(2)} l S`);
        text(name, x, y - 12, 9.5);
      });
      y -= 26;
    } else if (b.hr) {
      need(12); y -= 6;
      ops.push(`0.8 0.82 0.86 RG 0.5 w ${M.left} ${y.toFixed(2)} m ${PAGE_W - M.right} ${y.toFixed(2)} l S`);
      y -= 8;
    } else if (b.space) y -= b.space;
  }

  // Bunntekst med sidetall
  pages.forEach((p, i) => {
    const label = `Side ${i + 1} av ${pages.length}`;
    const left = footer || title;
    p.push(`BT 0.45 0.47 0.52 rg /F1 8 Tf ${M.left} 34 Td ${hex(left.length > 90 ? `${left.slice(0, 88)}…` : left)} Tj ET`);
    p.push(`BT 0.45 0.47 0.52 rg /F1 8 Tf ${(PAGE_W - M.right - textWidth(label, 8, false)).toFixed(2)} 34 Td ${hex(label)} Tj ET`);
  });
  return { pages, images };
}

// ---- Skriv PDF-filen ----------------------------------------------------------------------

function pdfString(s) {
  // Metadata som UTF-16BE med BOM
  const b = Buffer.from(`﻿${s}`, 'utf16le');
  b.swap16();
  return `<${b.toString('hex')}>`;
}

/** Lager en PDF av blokker. Returnerer Buffer. */
function toPdf(blocks, { title = '', author = '', footer = '' } = {}) {
  const { pages, images } = render(blocks, { title, footer });
  const objs = []; // [nummer] = Buffer | string
  const add = (body) => { objs.push(body); return objs.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const fonts = {
    F1: add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    F2: add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
    F3: add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>'),
  };
  const stream = (dict, data) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream')]);
  const imgRefs = {};
  for (const { name, im } of images) {
    if (im.kind === 'jpeg') {
      const cs = im.comps === 1 ? '/DeviceGray' : im.comps === 4 ? '/DeviceCMYK' : '/DeviceRGB';
      imgRefs[name] = add(stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode${im.comps === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : ''}`, im.data));
    } else {
      let smask = '';
      if (im.alpha) {
        const s = add(stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, zlib.deflateSync(im.alpha)));
        smask = ` /SMask ${s} 0 R`;
      }
      imgRefs[name] = add(stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace ${im.gray ? '/DeviceGray' : '/DeviceRGB'} /BitsPerComponent 8 /Filter /FlateDecode${smask}`, zlib.deflateSync(im.color)));
    }
  }
  const fontRes = Object.entries(fonts).map(([k, v]) => `/${k} ${v} 0 R`).join(' ');
  const pageIds = [];
  for (const p of pages) {
    const content = zlib.deflateSync(Buffer.from(p.join('\n'), 'latin1'));
    const c = add(stream('/Filter /FlateDecode', content));
    const used = Object.keys(imgRefs).filter((n) => p.some((op) => op.includes(`/${n} Do`)));
    const xo = used.length ? ` /XObject << ${used.map((n) => `/${n} ${imgRefs[n]} 0 R`).join(' ')} >>` : '';
    pageIds.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << ${fontRes} >>${xo} >> /Contents ${c} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const info = add(`<< /Title ${pdfString(title)} /Author ${pdfString(author)} /Producer (StyreAppen) /CreationDate (D:${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z) >>`);

  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0].length;
  const xref = [];
  objs.forEach((body, i) => {
    const buf = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n', 'latin1')]);
    xref.push(offset);
    parts.push(buf);
    offset += buf.length;
  });
  const xrefStart = offset;
  let tail = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of xref) tail += `${String(o).padStart(10, '0')} 00000 n \n`;
  tail += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  parts.push(Buffer.from(tail, 'latin1'));
  return Buffer.concat(parts);
}

module.exports = { toPdf, wrap, textWidth, decodePng };
