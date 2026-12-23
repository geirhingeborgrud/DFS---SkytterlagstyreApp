'use strict';
/**
 * Passkeys: innlogging med fingeravtrykk, ansikt eller PIN på mobil/PC (WebAuthn).
 *
 *  - /logg-inn/passkey        logg inn uten passord (eller som andre steg etter passord)
 *  - /bekreft/passkey         bekreft at det er deg før en følsom handling
 *  - /profil/passkey          legg til og fjern passkeys (krever ny bekreftelse)
 *
 * Nettleseren snakker med serveren med JSON (public/passkey.js). Svarene er vanlige omdirigeringer,
 * slik at skriptet bare følger dem.
 */
const express = require('express');
const { logActivity } = require('../db');
const auth = require('../auth');
const security = require('../security');
const webauthn = require('../webauthn');
const { str, int } = require('../helpers');
const { baseUrl, usable, reauthNext } = require('./auth');

const router = express.Router();

function rp(req) {
  return webauthn.relyingParty(baseUrl(req));
}

function findCredential(platform) {
  return (credentialId) => platform.db.prepare('SELECT * FROM passkeys WHERE credential_id = ?').get(credentialId) || null;
}

function markUsed(platform, credentialId, signCount) {
  platform.db.prepare("UPDATE passkeys SET sign_count = ?, last_used = datetime('now') WHERE credential_id = ?").run(signCount, credentialId);
}

/** Tilbake til siden passkeyen ble lagt til fra (Min profil eller oppsett av tofaktor). */
function backTo(req) {
  try {
    if (new URL(req.get('referer') || '/', 'http://x').pathname === '/profil/tofaktor') return '/profil/tofaktor';
  } catch { /* standard */ }
  return '/profil#passkeys';
}

function jsonOnly(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

// ---- Innlogging ---------------------------------------------------------------------

router.get('/logg-inn/passkey/valg', jsonOnly, (req, res) => {
  res.json(webauthn.authenticationOptions(req.session, { rpId: rp(req).rpId }));
});

router.post('/logg-inn/passkey', (req, res) => {
  const { platform } = req.ctx;
  const fail = (msg) => { req.flash('error', msg); res.redirect(req.session.pending2fa ? '/logg-inn/kode' : '/logg-inn'); };
  let result;
  try {
    result = webauthn.verifyAuthentication(req.session, req.body, { ...rp(req), findCredential: findCredential(platform) });
  } catch (e) {
    platform.logLogin({ result: 'feil-passkey', method: 'passkey', ip: req.ip, userAgent: req.get('user-agent') });
    return fail(`Innlogging med passkey mislyktes: ${e.message}`);
  }
  const cred = findCredential(platform)(result.credentialId);
  const acc = platform.account(cred.account_id);
  if (!usable(platform, acc)) return fail('Kontoen har ikke tilgang til noen organisasjon.');
  markUsed(platform, result.credentialId, result.signCount);
  // Var passordet allerede godkjent for samme konto, gjelder redirect og organisasjon derfra
  const pending = req.session.pending2fa && req.session.pending2fa.userId === acc.id ? req.session.pending2fa : null;
  const returnTo = req.session.returnTo;
  const redirect = pending ? pending.redirect : (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');
  security.completeLogin(req, res, acc, { redirect, orgId: pending ? pending.orgId || null : null, method: 'passkey' });
});

// ---- Bekreft at det er deg ------------------------------------------------------------

router.get('/bekreft/passkey/valg', auth.requireLogin, jsonOnly, (req, res) => {
  const ids = req.ctx.platform.db.prepare('SELECT credential_id FROM passkeys WHERE account_id = ?').all(req.account.id).map((r) => r.credential_id);
  res.json(webauthn.authenticationOptions(req.session, { rpId: rp(req).rpId, purpose: 'bekreft', allow: ids }));
});

router.post('/bekreft/passkey', auth.requireLogin, (req, res) => {
  const { platform } = req.ctx;
  try {
    const own = (id) => {
      const c = findCredential(platform)(id);
      return c && c.account_id === req.account.id ? c : null;
    };
    const r = webauthn.verifyAuthentication(req.session, req.body, { ...rp(req), purpose: 'bekreft', findCredential: own });
    markUsed(platform, r.credentialId, r.signCount);
  } catch (e) {
    req.flash('error', `Bekreftelsen mislyktes: ${e.message}`);
    return res.redirect('/bekreft');
  }
  req.session.authAt = Date.now();
  const next = reauthNext(req);
  delete req.session.reauthNext;
  req.flash('ok', 'Takk! Gjør endringen på nytt.');
  res.redirect(next);
});

// ---- Min profil: legg til og fjern -------------------------------------------------------

router.get('/profil/passkey/valg', auth.requireLogin, security.requireRecentAuth, jsonOnly, (req, res) => {
  const { platform } = req.ctx;
  const existing = platform.db.prepare('SELECT credential_id FROM passkeys WHERE account_id = ?').all(req.account.id).map((r) => r.credential_id);
  res.json(webauthn.registrationOptions(req.session, { rpId: rp(req).rpId, rpName: 'StyreAppen', account: req.account, existing }));
});

router.post('/profil/passkey', auth.requireLogin, security.requireRecentAuth, (req, res) => {
  const { platform, db } = req.ctx;
  let reg;
  try {
    reg = webauthn.verifyRegistration(req.session, req.body, rp(req));
  } catch (e) {
    req.flash('error', `Passkey ble ikke lagt til: ${e.message}`);
    return res.redirect(backTo(req));
  }
  if (findCredential(platform)(reg.credentialId)) {
    req.flash('warn', 'Denne passkeyen er allerede lagt til.');
    return res.redirect(backTo(req));
  }
  const name = (str(req.body && req.body.name) || security.describeAgent(req.get('user-agent') || '')).slice(0, 60);
  platform.db.prepare('INSERT INTO passkeys (account_id, credential_id, public_key, alg, sign_count, name) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.account.id, reg.credentialId, reg.publicKey, reg.alg, reg.signCount, name);
  logActivity(db, req.account.id, 'passkey-lagt-til', name);
  security.notifyUser(req, req.account, 'ny passkey er lagt til', [`En ny passkey («${name}») er lagt til på kontoen din. Den kan brukes til å logge inn uten passord.`]);
  req.flash('ok', `Passkey «${name}» er lagt til. Neste gang kan du logge inn med fingeravtrykk, ansikt eller PIN.`);
  res.redirect('/profil#passkeys');
});

router.post('/profil/passkey/:id/slett', auth.requireLogin, security.requireRecentAuth, (req, res) => {
  const { platform, db } = req.ctx;
  const pk = platform.db.prepare('SELECT * FROM passkeys WHERE id = ? AND account_id = ?').get(int(req.params.id), req.account.id);
  if (!pk) return res.redirect('/profil#passkeys');
  const acc = platform.account(req.account.id);
  if (auth.twoFactorRequired(req.user) && !acc.totp_enabled && platform.passkeyCount(acc.id) <= 1) {
    req.flash('error', 'Rollen din krever tofaktor. Slå på kode fra mobilappen eller legg til en annen passkey før du fjerner denne.');
    return res.redirect('/profil#passkeys');
  }
  platform.db.prepare('DELETE FROM passkeys WHERE id = ?').run(pk.id);
  logActivity(db, acc.id, 'passkey-fjernet', pk.name);
  security.notifyUser(req, acc, 'en passkey er fjernet', [`Passkeyen «${pk.name}» er fjernet fra kontoen din.`]);
  req.flash('ok', `Passkey «${pk.name}» er fjernet.`);
  res.redirect('/profil#passkeys');
});

module.exports = router;
