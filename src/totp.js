'use strict';
/**
 * Tofaktorinnlogging med engangskoder (TOTP, RFC 6238) – virker med Google Authenticator,
 * Microsoft Authenticator, Authy, 1Password, Bitwarden o.l.
 *
 *  - hemmelig nøkkel: 20 tilfeldige byte, base32-kodet
 *  - kode: 6 siffer, nytt hvert 30. sekund, HMAC-SHA1
 *  - godtar én periode før/etter (klokkeavvik), og samme kode kan ikke brukes to ganger
 *  - reservekoder: 10 engangskoder som lagres som hash
 */
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30;
const DIGITS = 6;

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function newSecret() { return base32Encode(crypto.randomBytes(20)); }

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const num = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(num % 10 ** DIGITS).padStart(DIGITS, '0');
}

function currentStep(now = Date.now()) { return Math.floor(now / 1000 / STEP); }

/** Gjeldende kode (brukes i tester og ved oppsett). */
function generate(secret, now = Date.now()) { return codeAt(secret, currentStep(now)); }

/**
 * Sjekker en kode. Returnerer perioden (step) koden hørte til, eller null.
 * lastStep: siste godkjente periode – koder fra den eller eldre avvises (ingen gjenbruk).
 */
function verify(secret, code, { lastStep = null, now = Date.now(), window = 1 } = {}) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return null;
  const step = currentStep(now);
  for (let d = -window; d <= window; d++) {
    const s = step + d;
    if (lastStep != null && s <= lastStep) continue;
    const expected = codeAt(secret, s);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c))) return s;
  }
  return null;
}

/** Lenke som mobilappen leser fra QR-koden. */
function otpauthUrl(secret, account, issuer) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
}

// ---- Reservekoder ----------------------------------------------------------------

const hashCode = (c) => crypto.createHash('sha256').update(String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');

/** 10 koder på formen ABCD-EFGH. Returnerer { codes (vises én gang), hashes (lagres) }. */
function newRecoveryCodes(n = 10) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const codes = [];
  for (let i = 0; i < n; i++) {
    const bytes = crypto.randomBytes(8);
    let s = '';
    for (const b of bytes) s += chars[b % chars.length];
    codes.push(`${s.slice(0, 4)}-${s.slice(4)}`);
  }
  return { codes, hashes: codes.map(hashCode) };
}

/** Sjekker en reservekode mot lagrede hasher. Returnerer gjenværende hasher, eller null hvis koden er ugyldig. */
function useRecoveryCode(hashes, code) {
  const h = hashCode(code);
  const i = (hashes || []).indexOf(h);
  if (i < 0) return null;
  return hashes.filter((_, j) => j !== i);
}

module.exports = { newSecret, generate, verify, otpauthUrl, newRecoveryCodes, useRecoveryCode, base32Encode, base32Decode };
