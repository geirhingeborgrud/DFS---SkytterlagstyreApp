'use strict';
/**
 * Enkel Word-generator (.docx) uten eksterne biblioteker. Tar samme blokker som ./pdf.js.
 * Dokumentet bruker Words egne stiler (Overskrift 1–3), så innholdsfortegnelse og navigering virker.
 */
const zlib = require('node:zlib');
const { decodePng } = require('./pdf');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // Tegn Word ikke tåler i XML
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** Tekst med linjeskift → w:r med w:br */
function runs(text, { bold = false, italic = false, size = null, color = null } = {}) {
  const rpr = [bold ? '<w:b/>' : '', italic ? '<w:i/>' : '', color ? `<w:color w:val="${color}"/>` : '', size ? `<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/>` : ''].join('');
  return String(text ?? '').split('\n').map((line, i) => `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${esc(line)}</w:t></w:r>`).join('');
}
const para = (inner, { style = null, indent = null, spacingAfter = null, keepNext = false, align = null } = {}) => {
  const ppr = [style ? `<w:pStyle w:val="${style}"/>` : '', keepNext ? '<w:keepNext/>' : '', spacingAfter !== null ? `<w:spacing w:after="${spacingAfter}"/>` : '', indent ? `<w:ind w:left="${indent}" w:hanging="${Math.min(indent, 284)}"/>` : '', align ? `<w:jc w:val="${align}"/>` : ''].join('');
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${inner}</w:p>`;
};

function imageSize(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let p = 2;
    while (p < buf.length && buf[p] === 0xff) {
      const m = buf[p + 1]; const len = buf.readUInt16BE(p + 2);
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: buf.readUInt16BE(p + 7), h: buf.readUInt16BE(p + 5), ext: 'jpeg' };
      p += 2 + len;
    }
    return null;
  }
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    try { if (!decodePng(buf)) return null; } catch { return null; }
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), ext: 'png' };
  }
  return null;
}

function toDocx(blocks, { title = '', author = '' } = {}) {
  const media = [];
  const image = (img, maxW, maxH) => {
    if (!img || !img.data) return '';
    const size = imageSize(img.data);
    if (!size) return '';
    const s = Math.min(maxW / size.w, maxH / size.h, 1);
    const cx = Math.round(size.w * s * 9525); const cy = Math.round(size.h * s * 9525);
    const n = media.length + 1;
    media.push({ name: `image${n}.${size.ext}`, data: img.data, id: `rIdImg${n}` });
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Bilde ${n}"/>`
      + `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">`
      + `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${n}" name="image${n}"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="rIdImg${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>`
      + '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  };
  const noBorders = '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>';
  const cell = (inner, w, extra = '') => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${extra}</w:tcPr>${inner || '<w:p/>'}</w:tc>`;
  const FULL = 9638; // A4 minus marger, i twips

  const body = [];
  for (const b of blocks) {
    if (b.head) {
      const own = image(b.head.own, 110, 56);
      const left = `${own ? para(own, { spacingAfter: 60 }) : ''}${para(runs(b.head.title, { bold: true, size: 12 }), { spacingAfter: 0 })}${b.head.subtitle ? para(runs(b.head.subtitle, { size: 9, color: '5F6577' }), { spacingAfter: 0 }) : ''}`;
      const right = para(image(b.head.parent, 130, 56), { align: 'right', spacingAfter: 0 });
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="${FULL}" w:type="dxa"/>${noBorders}</w:tblPr><w:tblGrid><w:gridCol w:w="6638"/><w:gridCol w:w="3000"/></w:tblGrid>`
        + `<w:tr>${cell(left, 6638, '<w:vAlign w:val="center"/>')}${cell(right, 3000, '<w:vAlign w:val="center"/>')}</w:tr></w:tbl>`);
      body.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="12" w:space="1" w:color="000000"/></w:pBdr><w:spacing w:after="240"/></w:pPr></w:p>');
    } else if (b.h1) body.push(para(runs(b.h1), { style: 'Heading1', keepNext: true }));
    else if (b.h2) body.push(para(runs(b.h2), { style: 'Heading2', keepNext: true }));
    else if (b.h3) body.push(para(runs(b.h3), { style: 'Heading3', keepNext: true }));
    else if (b.li !== undefined) body.push(para(runs(`•\t${b.li}`), { indent: 360, spacingAfter: 40 }));
    else if (b.check !== undefined) body.push(para(runs(`${b.done ? '☒' : '☐'}\t${b.check}`), { indent: 360, spacingAfter: 40 }));
    else if (b.note !== undefined) body.push(para(runs(b.note, { italic: true, size: 9.5, color: '5F6577' })));
    else if (b.small !== undefined) body.push(para(runs(b.small, { size: 9, color: '5F6577' }), { spacingAfter: 60 }));
    else if (b.p !== undefined) body.push(para(runs(b.p)));
    else if (b.meta) {
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="${FULL}" w:type="dxa"/>${noBorders}</w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="7638"/></w:tblGrid>`
        + b.meta.map(([k, v]) => `<w:tr>${cell(para(runs(k, { bold: true }), { spacingAfter: 40 }), 2000)}${cell(para(runs(v || '–'), { spacingAfter: 40 }), 7638)}</w:tr>`).join('')
        + '</w:tbl>');
      body.push(para('', { spacingAfter: 120 }));
    } else if (b.table) {
      const { head = [], rows = [], widths } = b.table;
      const n = Math.max(head.length, ...rows.map((r) => r.length));
      const fr = widths || Array(n).fill(1);
      const tot = fr.reduce((a, c) => a + c, 0);
      const ws = fr.map((f) => Math.round((f / tot) * FULL));
      const borders = '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="CCD0DA"/><w:bottom w:val="single" w:sz="4" w:color="CCD0DA"/><w:insideH w:val="single" w:sz="4" w:color="CCD0DA"/><w:left w:val="nil"/><w:right w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>';
      const row = (cells, header) => `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells.map((c, i) => cell(para(runs(c, { bold: header, size: 9 }), { spacingAfter: 0 }), ws[i], header ? '<w:shd w:val="clear" w:color="auto" w:fill="EDEFF4"/>' : '')).join('')}</w:tr>`;
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="${FULL}" w:type="dxa"/>${borders}<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${ws.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`
        + (head.length ? row(head, true) : '') + rows.map((r) => row(r.map((c) => c ?? ''), false)).join('') + '</w:tbl>');
      body.push(para('', { spacingAfter: 120 }));
    } else if (b.sign) {
      const cols = Math.min(b.sign.length, 2) || 1;
      const w = Math.floor(FULL / cols);
      const rowsOf = [];
      for (let i = 0; i < b.sign.length; i += cols) rowsOf.push(b.sign.slice(i, i + cols));
      body.push(para('', { spacingAfter: 600 }));
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="${FULL}" w:type="dxa"/>${noBorders}</w:tblPr><w:tblGrid>${Array(cols).fill(`<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`
        + rowsOf.map((r) => `<w:tr>${r.map((name) => cell(`<w:p><w:pPr><w:pBdr><w:top w:val="single" w:sz="6" w:space="1" w:color="000000"/></w:pBdr><w:ind w:right="500"/><w:spacing w:after="600"/></w:pPr>${runs(name, { size: 9.5 })}</w:p>`, w)).join('')}</w:tr>`).join('')
        + '</w:tbl>');
    } else if (b.hr) body.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="CCD0DA"/></w:pBdr></w:pPr></w:p>');
    else if (b.space) body.push(para('', { spacingAfter: Math.round(b.space * 20) }));
  }

  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${ns}><w:body>${body.join('')}`
    + '<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>';
  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:ftr ${ns}><w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9638"/></w:tabs></w:pPr>${runs(title, { size: 8, color: '737985' })}`
    + `<w:r><w:rPr><w:sz w:val="16"/><w:color w:val="737985"/></w:rPr><w:tab/><w:t xml:space="preserve">Side </w:t></w:r><w:r><w:rPr><w:sz w:val="16"/><w:color w:val="737985"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;
  const heading = (id, name, size, before) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="80"/><w:outlineLvl w:val="${Number(id.slice(-1)) - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`
    + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="nb-NO"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + heading('Heading1', 'heading 1', 36, 120) + heading('Heading2', 'heading 2', 27, 280) + heading('Heading3', 'heading 3', 23, 200)
    + '</w:styles>';
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
    + media.map((m) => `<Relationship Id="${m.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`).join('')
    + '</Relationships>';
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
    + `<dc:title>${esc(title)}</dc:title><dc:creator>${esc(author)}</dc:creator><dc:language>nb-NO</dc:language><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created></cp:coreProperties>`;
  const files = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>'],
    ['docProps/core.xml', core],
    ['word/document.xml', documentXml],
    ['word/styles.xml', stylesXml],
    ['word/footer1.xml', footerXml],
    ['word/_rels/document.xml.rels', rels],
    ...media.map((m) => [`word/media/${m.name}`, m.data]),
  ];
  return zipSync(files.map(([name, data]) => ({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') })));
}

/** Liten zip-skriver i minnet (for .docx). */
function zipSync(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const deflated = zlib.deflateRawSync(e.data);
    const crc = zlib.crc32(e.data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(deflated.length, 18); h.writeUInt32LE(e.data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    parts.push(h, name, deflated);
    central.push({ name, crc, csize: deflated.length, usize: e.data.length, offset });
    offset += 30 + name.length + deflated.length;
  }
  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x0800, 8); h.writeUInt16LE(8, 10);
    h.writeUInt16LE(0, 12); h.writeUInt16LE(0x21, 14); h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.csize, 20); h.writeUInt32LE(c.usize, 24);
    h.writeUInt16LE(c.name.length, 28); h.writeUInt32LE(c.offset, 42);
    parts.push(h, c.name);
    offset += 46 + c.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - cdStart, 12); end.writeUInt32LE(cdStart, 16);
  parts.push(end);
  return Buffer.concat(parts);
}

module.exports = { toDocx };
