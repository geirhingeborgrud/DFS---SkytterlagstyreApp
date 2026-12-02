'use strict';
const express = require('express');
const { setSetting, logActivity, tx } = require('../db');
const auth = require('../auth');
const { str } = require('../helpers');
const shooter = require('../shooterid');
const totp = require('../totp');
const security = require('../security');
const QRCode = require('qrcode');

const router = express.Router();

function baseUrl(req) {
  return req.app.locals.ctx.baseUrl || `${req.protocol}://${req.get('host')}`;
}

/** Lager invitasjons-/tilbakestillingslenke (gyldig i 7 dager). */
function issueInvite(db, userId) {
  const token = auth.newToken();
  const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  db.prepare('UPDATE users SET invite_token = ?, invite_expires = ? WHERE id = ?').run(token, expires, userId);
  return token;
}

// ---- Første gangs oppsett -------------------------------------------------

router.get('/oppsett', (req, res) => {
  const { db } = req.app.locals.ctx;
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return res.redirect('/');
  res.render('setup', { title: 'Oppsett', values: {} });
});

router.post('/oppsett', (req, res) => {
  const { db } = req.app.locals.ctx;
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return res.redirect('/');
  const values = { club: str(req.body.club), name: str(req.body.name), email: str(req.body.email), shooter_id: shooter.cleanShooterId(req.body.shooter_id) || null };
  const pwErr = auth.validatePassword(req.body.password);
  let error = null;
  if (!values.club || !values.name || !values.email) error = 'Fyll ut alle felt.';
  else if (values.shooter_id && !shooter.validShooterId(values.shooter_id)) error = 'Skytter-ID består av 3–10 siffer.';
  else if (pwErr) error = pwErr;
  else if (req.body.password !== req.body.password2) error = 'Passordene er ikke like.';
  if (error) return res.status(400).render('setup', { title: 'Oppsett', values, error });

  const id = tx(db, () => {
    setSetting(db, 'club_name', values.club);
    const parts = values.name.split(/\s+/);
    const last = parts.length > 1 ? parts.pop() : '';
    const m = db.prepare('INSERT INTO members (first_name, last_name, email, shooter_id) VALUES (?, ?, ?, ?)').run(parts.join(' '), last, values.email, values.shooter_id);
    const r = db.prepare("INSERT INTO users (name, email, password_hash, role, member_id) VALUES (?, ?, ?, 'admin', ?)")
      .run(values.name, values.email, auth.hashPassword(req.body.password), m.lastInsertRowid);
    return Number(r.lastInsertRowid);
  });
  logActivity(db, id, 'oppsett', `Opprettet ${values.club}`);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  security.completeLogin(req, res, user, {
    trustDevice: true, activity: 'innlogging',
    flash: `Velkommen! ${values.club} er satt opp. Slå på tofaktorinnlogging først. Deretter importerer du medlemmer under «Medlemmer», setter verv og gir styret tilgang under «Styret».`,
  });
});

// ---- Innlogging -----------------------------------------------------------

router.get('/logg-inn', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { title: 'Logg inn', email: '' });
});

router.post('/logg-inn', (req, res) => {
  const { db } = req.app.locals.ctx;
  const email = str(req.body.email) || '';
  const key = `${req.ip}|${email.toLowerCase()}`;
  if (auth.tooManyAttempts(key)) {
    return res.status(429).render('login', { title: 'Logg inn', email, error: 'For mange forsøk. Vent 15 minutter og prøv igjen.' });
  }
  // Innlogging med e-post eller DFS Skytter-ID
  const sid = shooter.cleanShooterId(email);
  const user = shooter.validShooterId(sid)
    ? db.prepare('SELECT u.* FROM users u JOIN members m ON m.id = u.member_id WHERE m.shooter_id = ?').get(sid)
    : db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !user.active || !auth.verifyPassword(req.body.password || '', user.password_hash)) {
    auth.registerFailure(key);
    return res.status(401).render('login', { title: 'Logg inn', email, error: 'Feil e-post eller passord.' });
  }
  auth.clearFailures(key);
  const returnTo = req.session.returnTo;
  const redirect = returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  if (user.totp_enabled) {
    // Passordet stemmer – be om kode fra mobilappen før brukeren slippes inn
    return req.session.regenerate(() => {
      req.session.pending2fa = { userId: user.id, at: Date.now(), redirect };
      res.redirect('/logg-inn/kode');
    });
  }
  security.completeLogin(req, res, user, { redirect });
});

// ---- Tofaktor ved innlogging ------------------------------------------------------

const PENDING_MS = 10 * 60 * 1000;
function pendingUser(req) {
  const p = req.session.pending2fa;
  if (!p || Date.now() - p.at > PENDING_MS) return null;
  const u = req.app.locals.ctx.db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(p.userId);
  return u && u.totp_enabled ? u : null;
}

router.get('/logg-inn/kode', (req, res) => {
  if (!pendingUser(req)) return res.redirect('/logg-inn');
  res.render('login-code', { title: 'Kode fra mobilappen' });
});

router.post('/logg-inn/kode', (req, res) => {
  const { db } = req.app.locals.ctx;
  const user = pendingUser(req);
  if (!user) {
    req.flash('warn', 'Innloggingen tok for lang tid. Logg inn på nytt.');
    return res.redirect('/logg-inn');
  }
  const key = `2fa|${user.id}`;
  if (auth.tooManyAttempts(key)) {
    return res.status(429).render('login-code', { title: 'Kode fra mobilappen', error: 'For mange feil koder. Vent 15 minutter og prøv igjen.' });
  }
  const code = String(req.body.code || '').trim();
  let ok = false;
  let usedRecovery = false;
  const step = totp.verify(user.totp_secret, code, { lastStep: user.totp_last_step });
  if (step != null) {
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, user.id);
    ok = true;
  } else if (/[A-Za-z]/.test(code)) {
    const left = totp.useRecoveryCode(JSON.parse(user.totp_recovery || '[]'), code);
    if (left) {
      db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(left), user.id);
      ok = true;
      usedRecovery = left.length;
    }
  }
  if (!ok) {
    auth.registerFailure(key);
    return res.status(401).render('login-code', { title: 'Kode fra mobilappen', error: 'Feil kode. Sjekk at klokken på mobilen er riktig, og bruk den nyeste koden.' });
  }
  auth.clearFailures(key);
  const { redirect } = req.session.pending2fa;
  if (usedRecovery !== false) {
    logActivity(db, user.id, 'reservekode-brukt', `${usedRecovery} igjen`);
    security.notifyUser(req, user, 'reservekode brukt', [`En reservekode for tofaktorinnlogging ble brukt for å logge inn. Du har ${usedRecovery} reservekoder igjen.`]);
  }
  security.completeLogin(req, res, user, {
    redirect,
    flash: usedRecovery !== false ? `Du logget inn med en reservekode. Du har ${usedRecovery} igjen. Lag nye under Min profil → Tofaktorinnlogging.` : null,
  });
});

router.post('/logg-ut', (req, res) => {
  req.session.destroy(() => res.redirect('/logg-inn'));
});

// ---- Glemt passord ----------------------------------------------------------

router.get('/glemt-passord', (req, res) => {
  res.render('forgot', { title: 'Glemt passord' });
});

router.post('/glemt-passord', async (req, res, next) => {
  try {
    const { db, mailer } = req.app.locals.ctx;
    const email = str(req.body.email);
    const user = email && db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(email);
    if (user) {
      const token = issueInvite(db, user.id);
      const link = `${baseUrl(req)}/invitasjon/${token}`;
      await mailer.send({
        to: user.email,
        subject: `${res.locals.clubName}: tilbakestill passord`,
        text: `Hei ${user.name}!\n\nBruk lenken under for å velge nytt passord (gyldig i 7 dager):\n${link}\n\nHar du ikke bedt om dette, kan du se bort fra e-posten.`,
      });
      logActivity(db, user.id, 'glemt-passord', null);
    }
    // Samme svar uansett, så man ikke kan sjekke hvilke adresser som finnes
    req.flash('ok', 'Hvis adressen er registrert, er det sendt en lenke for å velge nytt passord. Kontakt administrator hvis du ikke mottar den.');
    res.redirect('/logg-inn');
  } catch (e) { next(e); }
});

// ---- Invitasjon / sett passord --------------------------------------------

function findInvite(db, token) {
  if (!token) return null;
  const u = db.prepare('SELECT * FROM users WHERE invite_token = ? AND active = 1').get(token);
  if (!u || !u.invite_expires || new Date(u.invite_expires) < new Date()) return null;
  return u;
}

router.get('/invitasjon/:token', (req, res) => {
  const u = findInvite(req.app.locals.ctx.db, req.params.token);
  if (!u) return res.status(404).render('error', { title: 'Ugyldig lenke', message: 'Lenken er ugyldig eller utløpt. Be administrator om en ny.' });
  res.render('set-password', { title: 'Velg passord', invitee: u, token: req.params.token, shooterId: shooter.userShooterId(req.app.locals.ctx.db, u) });
});

router.post('/invitasjon/:token', (req, res) => {
  const { db } = req.app.locals.ctx;
  const u = findInvite(db, req.params.token);
  if (!u) return res.status(404).render('error', { title: 'Ugyldig lenke', message: 'Lenken er ugyldig eller utløpt. Be administrator om en ny.' });
  const existingId = shooter.userShooterId(db, u);
  let err = auth.validatePassword(req.body.password) || (req.body.password !== req.body.password2 ? 'Passordene er ikke like.' : null);
  if (!err && !existingId && str(req.body.shooter_id)) {
    const r = shooter.saveShooterId(db, u, req.body.shooter_id);
    if (r.error) err = r.error;
  }
  if (err) return res.status(400).render('set-password', { title: 'Velg passord', invitee: u, token: req.params.token, shooterId: existingId, shooterValue: req.body.shooter_id, error: err });
  const hadPassword = !!u.password_hash;
  db.prepare('UPDATE users SET password_hash = ?, invite_token = NULL, invite_expires = NULL WHERE id = ?')
    .run(auth.hashPassword(req.body.password), u.id);
  logActivity(db, u.id, hadPassword ? 'passord-tilbakestilt' : 'passord-satt', null);
  if (hadPassword) {
    // Glemt passord: logg ut andre økter og varsle
    security.endSessions(db, u.id);
    security.notifyUser(req, u, 'passordet ditt er endret', ['Passordet til kontoen din i styreappen er nettopp endret via lenken for glemt passord.']);
  }
  if (u.totp_enabled) {
    // Tofaktor gjelder fortsatt: be om kode før innlogging
    return req.session.regenerate(() => {
      req.session.pending2fa = { userId: u.id, at: Date.now(), redirect: '/' };
      req.flash('ok', 'Passordet er lagret. Skriv inn koden fra mobilappen for å logge inn.');
      res.redirect('/logg-inn/kode');
    });
  }
  security.completeLogin(req, res, u, { trustDevice: !hadPassword, flash: 'Passordet er lagret. Velkommen!' });
});

// ---- DFS Skytter-ID ---------------------------------------------------------

router.get('/skytter-id', auth.requireLogin, (req, res) => {
  if (req.user.shooterId) return res.redirect('/');
  res.render('shooter-id', { title: 'DFS Skytter-ID', value: '' });
});

router.post('/skytter-id', auth.requireLogin, (req, res) => {
  const { db } = req.app.locals.ctx;
  const next = req.session.afterShooterId && req.session.afterShooterId.startsWith('/') && !req.session.afterShooterId.startsWith('//') ? req.session.afterShooterId : '/';
  if (req.body.later === '1') {
    // Spør igjen ved neste innlogging
    req.session.skipShooterId = true;
    delete req.session.afterShooterId;
    return res.redirect(next);
  }
  const r = shooter.saveShooterId(db, req.user, req.body.shooter_id);
  if (r.error) return res.status(400).render('shooter-id', { title: 'DFS Skytter-ID', value: req.body.shooter_id || '', error: r.error });
  logActivity(db, req.user.id, 'skytterid-registrert', shooter.cleanShooterId(req.body.shooter_id));
  delete req.session.afterShooterId;
  req.flash('ok', 'Skytter-ID er lagret. Takk!');
  res.redirect(next);
});

// ---- Min profil -----------------------------------------------------------

router.get('/profil', auth.requireLogin, (req, res) => {
  const { db } = req.app.locals.ctx;
  const devices = db.prepare('SELECT * FROM user_devices WHERE user_id = ? ORDER BY last_seen DESC LIMIT 10').all(req.user.id)
    .map((d) => ({ ...d, label: security.describeAgent(d.user_agent) }));
  const recoveryLeft = JSON.parse(db.prepare('SELECT totp_recovery FROM users WHERE id = ?').get(req.user.id).totp_recovery || '[]').length;
  res.render('profile', { title: 'Min profil', devices, recoveryLeft, idleHours: security.IDLE_HOURS });
});

router.post('/profil', auth.requireLogin, (req, res) => {
  const { db } = req.app.locals.ctx;
  const name = str(req.body.name);
  if (!name) { req.flash('error', 'Navn kan ikke være tomt.'); return res.redirect('/profil'); }
  db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, str(req.body.phone), req.user.id);
  req.flash('ok', 'Profilen er oppdatert.');
  res.redirect('/profil');
});

router.post('/profil/skytter-id', auth.requireLogin, (req, res) => {
  const r = shooter.saveShooterId(req.app.locals.ctx.db, req.user, req.body.shooter_id);
  if (r.error) req.flash('error', r.error); else req.flash('ok', 'Skytter-ID er lagret.');
  res.redirect('/profil');
});

router.post('/profil/passord', auth.requireLogin, (req, res) => {
  const { db } = req.app.locals.ctx;
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!auth.verifyPassword(req.body.current || '', row.password_hash)) {
    req.flash('error', 'Nåværende passord er feil.'); return res.redirect('/profil');
  }
  const err = auth.validatePassword(req.body.password) || (req.body.password !== req.body.password2 ? 'Passordene er ikke like.' : null);
  if (err) { req.flash('error', err); return res.redirect('/profil'); }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(req.body.password), req.user.id);
  logActivity(db, req.user.id, 'passord-endret', null);
  // Logg ut alle andre steder brukeren er innlogget
  security.endSessions(db, req.user.id, req.sessionID);
  security.notifyUser(req, req.user, 'passordet ditt er endret', ['Passordet til kontoen din i styreappen er nettopp endret. Du er logget ut på alle andre enheter.']);
  req.flash('ok', 'Passordet er endret. Du er logget ut på alle andre enheter.');
  res.redirect('/profil');
});

// ---- Tofaktorinnlogging (Min profil) ----------------------------------------------

function freshUser(req) { return req.app.locals.ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id); }

router.get('/profil/tofaktor', auth.requireLogin, async (req, res, next) => {
  try {
    const u = freshUser(req);
    if (u.totp_enabled) {
      return res.render('two-factor', { title: 'Tofaktorinnlogging', enabled: true, required: u.role === 'admin', recoveryLeft: JSON.parse(u.totp_recovery || '[]').length });
    }
    if (!req.session.totpSetup) req.session.totpSetup = totp.newSecret();
    const secret = req.session.totpSetup;
    const url = totp.otpauthUrl(secret, u.email, `Styreapp ${res.locals.clubName}`);
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.render('two-factor', { title: 'Tofaktorinnlogging', enabled: false, required: u.role === 'admin', secret, secretGroups: secret.match(/.{1,4}/g).join(' '), qr });
  } catch (e) { next(e); }
});

router.post('/profil/tofaktor', auth.requireLogin, (req, res) => {
  const { db } = req.app.locals.ctx;
  const u = freshUser(req);
  const action = String(req.body.action || '');
  const back = () => res.redirect('/profil/tofaktor');

  if (action === 'aktiver') {
    const secret = req.session.totpSetup;
    if (u.totp_enabled || !secret) return back();
    const step = totp.verify(secret, req.body.code);
    if (step == null) { req.flash('error', 'Koden stemte ikke. Skann QR-koden på nytt eller skriv inn nøkkelen, og bruk den nyeste koden fra appen.'); return back(); }
    const rec = totp.newRecoveryCodes();
    db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 1, totp_last_step = ?, totp_recovery = ? WHERE id = ?')
      .run(secret, step, JSON.stringify(rec.hashes), u.id);
    delete req.session.totpSetup;
    logActivity(db, u.id, 'tofaktor-aktivert', null);
    security.notifyUser(req, u, 'tofaktorinnlogging er slått på', ['Tofaktorinnlogging er slått på for kontoen din. Fra nå av trenger du både passord og kode fra mobilappen for å logge inn.']);
    return res.render('two-factor-codes', { title: 'Reservekoder', codes: rec.codes, first: true });
  }

  // Resten krever gyldig kode fra appen (eller reservekode ved avslåing)
  const step = u.totp_enabled ? totp.verify(u.totp_secret, req.body.code, { lastStep: u.totp_last_step }) : null;
  if (step == null) { req.flash('error', 'Feil kode fra mobilappen.'); return back(); }
  db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id);

  if (action === 'reservekoder') {
    const rec = totp.newRecoveryCodes();
    db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(rec.hashes), u.id);
    logActivity(db, u.id, 'tofaktor-nye-reservekoder', null);
    security.notifyUser(req, u, 'nye reservekoder', ['Det er laget nye reservekoder for tofaktorinnlogging. De gamle virker ikke lenger.']);
    return res.render('two-factor-codes', { title: 'Reservekoder', codes: rec.codes, first: false });
  }
  if (action === 'slaav') {
    if (u.role === 'admin') { req.flash('error', 'Skytterlagadmin må ha tofaktorinnlogging. Den kan ikke slås av.'); return back(); }
    if (!auth.verifyPassword(req.body.password || '', u.password_hash)) { req.flash('error', 'Feil passord.'); return back(); }
    db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, totp_recovery = NULL WHERE id = ?').run(u.id);
    logActivity(db, u.id, 'tofaktor-deaktivert', null);
    security.notifyUser(req, u, 'tofaktorinnlogging er slått av', ['Tofaktorinnlogging er slått av for kontoen din. Nå holder det med passord for å logge inn.']);
    req.flash('ok', 'Tofaktorinnlogging er slått av.');
    return res.redirect('/profil');
  }
  return back();
});

module.exports = router;
module.exports.issueInvite = issueInvite;
module.exports.baseUrl = baseUrl;
