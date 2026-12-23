'use strict';
/**
 * Passkeys (WebAuthn) uten eksterne avhengigheter.
 *
 * Registrering: nettleseren lager et nøkkelpar på enheten (fingeravtrykk, ansikt eller PIN).
 * Vi lagrer bare den offentlige nøkkelen. Innlogging: enheten signerer en tilfeldig utfordring,
 * og vi sjekker signaturen. Passkeys er knyttet til adressen (domenet) og kan ikke brukes på falske sider.
 *
 * Vi ber om attestasjon «none» og krever brukerverifisering (UV), slik at passkey alene er tofaktor:
 * noe du har (enheten) + noe du er/vet (fingeravtrykk/PIN).
 */
const crypto = require('node:crypto');

const ALG = { ES256: -7, RS256: -257, EdDSA: -8 };
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const CHALLENGE_MS = 5 * 60 * 1000;

const b64u = {
  encode: (buf) => Buffer.from(buf).toString('base64url'),
  decode: (s) => Buffer.from(String(s || ''), 'base64url'),
};

// ---- Minimal CBOR-dekoder (det WebAuthn trenger: tall, byte- og tekststrenger, lister og kart) ----

function decodeCbor(buf) {
  let pos = 0;
  function readLength(info) {
    if (info < 24) return info;
    if (info === 24) return buf.readUInt8(pos++);
    if (info === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (info === 27) { const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v; }
    throw new Error('Ugyldig CBOR-lengde');
  }
  function item() {
    if (pos >= buf.length) throw new Error('CBOR slutter for tidlig');
    const first = buf.readUInt8(pos++);
    const major = first >> 5;
    const info = first & 0x1f;
    switch (major) {
      case 0: return readLength(info);
      case 1: return -1 - readLength(info);
      case 2: { const n = readLength(info); const v = buf.subarray(pos, pos + n); pos += n; if (v.length !== n) throw new Error('CBOR slutter for tidlig'); return Buffer.from(v); }
      case 3: { const n = readLength(info); const v = buf.toString('utf8', pos, pos + n); pos += n; return v; }
      case 4: { const n = readLength(info); const a = []; for (let i = 0; i < n; i++) a.push(item()); return a; }
      case 5: { const n = readLength(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(); m.set(k, item()); } return m; }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        throw new Error('CBOR-type støttes ikke');
      default: throw new Error('CBOR-type støttes ikke');
    }
  }
  const value = item();
  return { value, length: pos };
}

/** COSE-nøkkel (kart) → Node KeyObject + algoritme. */
function coseToKey(cose) {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === ALG.ES256) {
    if (cose.get(-1) !== 1) throw new Error('Bare P-256 støttes');
    return { alg, key: crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64u.encode(cose.get(-2)), y: b64u.encode(cose.get(-3)) } }) };
  }
  if (kty === 3 && alg === ALG.RS256) {
    return { alg, key: crypto.createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: b64u.encode(cose.get(-1)), e: b64u.encode(cose.get(-2)) } }) };
  }
  if (kty === 1 && alg === ALG.EdDSA && cose.get(-1) === 6) {
    return { alg, key: crypto.createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: b64u.encode(cose.get(-2)) } }) };
  }
  throw new Error('Nøkkeltypen støttes ikke');
}

function parseAuthData(buf) {
  if (buf.length < 37) throw new Error('For kort autentiseringsdata');
  const out = { rpIdHash: buf.subarray(0, 32), flags: buf.readUInt8(32), signCount: buf.readUInt32BE(33) };
  if (out.flags & FLAG_AT) {
    const credLen = buf.readUInt16BE(53);
    out.credentialId = Buffer.from(buf.subarray(55, 55 + credLen));
    const { value } = decodeCbor(buf.subarray(55 + credLen));
    out.cose = value;
  }
  return out;
}

/** Ny utfordring (lagres i økten og brukes én gang). */
function newChallenge(session, purpose) {
  const challenge = b64u.encode(crypto.randomBytes(32));
  session.webauthn = { challenge, purpose, at: Date.now() };
  return challenge;
}

function takeChallenge(session, purpose) {
  const c = session.webauthn;
  delete session.webauthn;
  if (!c || c.purpose !== purpose || Date.now() - c.at > CHALLENGE_MS) throw new Error('Utfordringen er utløpt. Prøv igjen.');
  return c.challenge;
}

function checkClientData(clientDataJSON, { type, challenge, origin }) {
  let cd;
  try { cd = JSON.parse(b64u.decode(clientDataJSON).toString('utf8')); } catch { throw new Error('Ugyldige klientdata'); }
  if (cd.type !== type) throw new Error('Feil type');
  if (cd.challenge !== challenge) throw new Error('Feil utfordring');
  if (cd.origin !== origin) throw new Error(`Feil adresse (${cd.origin})`);
  return cd;
}

function checkAuthFlags(ad, rpId) {
  if (!crypto.timingSafeEqual(ad.rpIdHash, crypto.createHash('sha256').update(rpId).digest())) throw new Error('Feil domene');
  if (!(ad.flags & FLAG_UP)) throw new Error('Brukeren var ikke til stede');
  if (!(ad.flags & FLAG_UV)) throw new Error('Enheten bekreftet ikke brukeren (fingeravtrykk, ansikt eller PIN kreves)');
}

/** Valg til navigator.credentials.create() */
function registrationOptions(session, { rpId, rpName, account, existing = [] }) {
  return {
    challenge: newChallenge(session, 'registrering'),
    rp: { id: rpId, name: rpName },
    user: { id: b64u.encode(Buffer.from(`acc:${account.id}`)), name: account.email, displayName: account.name },
    pubKeyCredParams: [{ type: 'public-key', alg: ALG.ES256 }, { type: 'public-key', alg: ALG.EdDSA }, { type: 'public-key', alg: ALG.RS256 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
    timeout: 120000,
    excludeCredentials: existing.map((id) => ({ type: 'public-key', id })),
  };
}

/** Sjekker svaret fra navigator.credentials.create(). Returnerer det som skal lagres. */
function verifyRegistration(session, body, { rpId, origin }) {
  const challenge = takeChallenge(session, 'registrering');
  const r = (body && body.response) || {};
  checkClientData(r.clientDataJSON, { type: 'webauthn.create', challenge, origin });
  const { value: att } = decodeCbor(b64u.decode(r.attestationObject));
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new Error('Ugyldig attestasjon');
  const ad = parseAuthData(att.get('authData'));
  checkAuthFlags(ad, rpId);
  if (!ad.credentialId || !ad.cose) throw new Error('Mangler nøkkel');
  const { alg, key } = coseToKey(ad.cose);
  return {
    credentialId: b64u.encode(ad.credentialId),
    publicKey: key.export({ format: 'der', type: 'spki' }).toString('base64'),
    alg,
    signCount: ad.signCount,
  };
}

/** Valg til navigator.credentials.get() – tom liste: nettleseren viser passkeys for dette domenet. */
function authenticationOptions(session, { rpId, purpose = 'innlogging', allow = [] }) {
  return {
    challenge: newChallenge(session, purpose),
    rpId,
    userVerification: 'required',
    timeout: 120000,
    allowCredentials: allow.map((id) => ({ type: 'public-key', id })),
  };
}

/**
 * Sjekker svaret fra navigator.credentials.get().
 * findCredential(credentialId) → { public_key, alg, sign_count } eller null.
 * Returnerer { credentialId, signCount }.
 */
function verifyAuthentication(session, body, { rpId, origin, purpose = 'innlogging', findCredential }) {
  const challenge = takeChallenge(session, purpose);
  const r = (body && body.response) || {};
  const credentialId = String((body && body.id) || '');
  const stored = credentialId && findCredential(credentialId);
  if (!stored) throw new Error('Ukjent passkey. Den kan være slettet.');
  checkClientData(r.clientDataJSON, { type: 'webauthn.get', challenge, origin });
  const authData = b64u.decode(r.authenticatorData);
  const ad = parseAuthData(authData);
  checkAuthFlags(ad, rpId);
  const signed = Buffer.concat([authData, crypto.createHash('sha256').update(b64u.decode(r.clientDataJSON)).digest()]);
  const key = crypto.createPublicKey({ key: Buffer.from(stored.public_key, 'base64'), format: 'der', type: 'spki' });
  const ok = stored.alg === ALG.EdDSA
    ? crypto.verify(null, signed, key, b64u.decode(r.signature))
    : crypto.verify('sha256', signed, key, b64u.decode(r.signature));
  if (!ok) throw new Error('Signaturen stemmer ikke');
  // Teller som går bakover kan bety at nøkkelen er kopiert
  if (ad.signCount !== 0 && stored.sign_count !== 0 && ad.signCount <= stored.sign_count) throw new Error('Passkey-telleren gikk bakover. Kontakt administrator.');
  return { credentialId, signCount: ad.signCount };
}

/** Domene og opprinnelse for passkeys, ut fra offentlig adresse. */
function relyingParty(base) {
  const u = new URL(base);
  return { rpId: u.hostname, origin: u.origin };
}

module.exports = {
  ALG, b64u, decodeCbor, parseAuthData, coseToKey, relyingParty,
  registrationOptions, verifyRegistration, authenticationOptions, verifyAuthentication,
};
