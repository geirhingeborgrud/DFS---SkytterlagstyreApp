'use strict';
/**
 * Simulert passkey-enhet for tester: lager nøkkelpar og svarer på utfordringer slik en mobil eller PC gjør.
 */
const crypto = require('node:crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** Minimal CBOR-koder (heltall, byte-/tekststrenger og kart) */
function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') { const b = Buffer.from(value, 'utf8'); return Buffer.concat([head(3, b.length), b]); }
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error('cbor: type støttes ikke');
}

class SoftAuthenticator {
  constructor({ origin, rpId, userVerified = true }) {
    this.origin = origin;
    this.rpId = rpId;
    this.userVerified = userVerified;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    this.publicJwk = publicKey.export({ format: 'jwk' });
    this.credentialId = crypto.randomBytes(16);
    this.counter = 0;
  }

  authData({ attested }) {
    const flags = 0x01 | (this.userVerified ? 0x04 : 0) | (attested ? 0x40 : 0);
    const head = Buffer.alloc(37);
    crypto.createHash('sha256').update(this.rpId).digest().copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(++this.counter, 33);
    if (!attested) return head;
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(this.publicJwk.x, 'base64url')], [-3, Buffer.from(this.publicJwk.y, 'base64url')]]));
    const len = Buffer.alloc(2); len.writeUInt16BE(this.credentialId.length);
    return Buffer.concat([head, Buffer.alloc(16), len, this.credentialId, cose]);
  }

  clientData(type, challenge, origin = this.origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** Svar på navigator.credentials.create() */
  create(options, { name } = {}) {
    const clientDataJSON = this.clientData('webauthn.create', options.challenge);
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData({ attested: true })]]));
    return { id: b64u(this.credentialId), name, response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject) } };
  }

  /** Svar på navigator.credentials.get() */
  get(options, { origin } = {}) {
    const clientDataJSON = this.clientData('webauthn.get', options.challenge, origin);
    const authenticatorData = this.authData({ attested: false });
    const signed = Buffer.concat([authenticatorData, crypto.createHash('sha256').update(clientDataJSON).digest()]);
    const signature = crypto.sign('sha256', signed, this.privateKey);
    return {
      id: b64u(this.credentialId),
      response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature), userHandle: null },
    };
  }
}

module.exports = { SoftAuthenticator, cbor };
