'use strict';
/**
 * Leser e-post lagret som .eml (Outlook, Apple Mail, Thunderbird, Gmail «Last ned melding»).
 * Henter avsender, mottakere, dato, emne og teksten. Vedlegg tas ikke med.
 * Uten avhengigheter: MIME multipart, base64, quoted-printable, RFC 2047-kodede overskrifter og vanlige tegnsett.
 */

function decodeBytes(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try { return new TextDecoder(cs === 'latin1' ? 'iso-8859-1' : cs).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

function qpToBytes(s, header = false) {
  if (header) s = s.replace(/_/g, ' ');
  s = s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; } else {
      const b = Buffer.from(s[i], 'latin1'); out.push(b[0]);
    }
  }
  return Buffer.from(out);
}

/** =?utf-8?B?…?= og =?iso-8859-1?Q?…?= i overskrifter */
function decodeWords(s) {
  return String(s || '').replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs, enc, text) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : qpToBytes(text, true);
    return decodeBytes(bytes, cs);
  });
}

/** Overskrifter med rå UTF-8 (uten koding) leses som UTF-8 når bytene er gyldige. */
function utf8IfValid(s) {
  if (!/[\x80-\xff]/.test(s)) return s;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'latin1')); } catch { return s; }
}

/** Deler i overskrifter og kropp (rå, latin1-streng, så bytene beholdes). */
function splitPart(raw) {
  const m = /\r?\n\r?\n/.exec(raw);
  const headText = m ? raw.slice(0, m.index) : raw;
  const body = m ? raw.slice(m.index + m[0].length) : '';
  const headers = {};
  for (const line of headText.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) {
      const k = line.slice(0, i).trim().toLowerCase();
      if (!(k in headers)) headers[k] = utf8IfValid(line.slice(i + 1).trim());
    }
  }
  return { headers, body };
}

const param = (value, name) => {
  const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(value || '');
  return m ? (m[2] !== undefined ? m[2] : m[1]) : null;
};

function bodyText(part) {
  const enc = (part.headers['content-transfer-encoding'] || '').toLowerCase();
  const raw = part.body;
  const bytes = enc === 'base64' ? Buffer.from(raw.replace(/\s+/g, ''), 'base64') : enc === 'quoted-printable' ? qpToBytes(raw) : Buffer.from(raw, 'latin1');
  return decodeBytes(bytes, param(part.headers['content-type'], 'charset'));
}

function htmlToText(html) {
  return html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Finner beste tekstdel: text/plain foretrekkes, ellers text/html gjort om til tekst. */
function findText(part, depth = 0) {
  const type = (part.headers['content-type'] || 'text/plain').toLowerCase();
  const disposition = (part.headers['content-disposition'] || '').toLowerCase();
  if (type.startsWith('multipart/') && depth < 8) {
    const boundary = param(part.headers['content-type'], 'boundary');
    if (!boundary) return null;
    const pieces = part.body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*\\r?\\n?`)).slice(1);
    const found = pieces.filter((p) => p.trim()).map((p) => findText(splitPart(p), depth + 1)).filter(Boolean);
    return found.find((f) => f.type === 'plain') || found.find((f) => f.type === 'html') || null;
  }
  if (disposition.startsWith('attachment')) return null;
  if (type.startsWith('text/plain')) return { type: 'plain', text: bodyText(part) };
  if (type.startsWith('text/html')) return { type: 'html', text: htmlToText(bodyText(part)) };
  return null;
}

/** Dato fra Date-overskriften som «YYYY-MM-DD HH:MM» (norsk tid), eller null. */
function fmtDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('nb-NO', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** Leser en .eml-fil (Buffer). Returnerer { subject, from, to, cc, date, text }. */
function parseEml(buf) {
  const top = splitPart(Buffer.from(buf).toString('latin1'));
  const t = findText(top);
  return {
    subject: decodeWords(top.headers.subject || '').trim() || '(uten emne)',
    from: decodeWords(top.headers.from || '').trim(),
    to: decodeWords(top.headers.to || '').trim(),
    cc: decodeWords(top.headers.cc || '').trim(),
    date: top.headers.date ? fmtDate(top.headers.date) : null,
    text: t ? t.text.replace(/\r\n/g, '\n').trim() : '',
  };
}

module.exports = { parseEml, decodeWords, htmlToText };
