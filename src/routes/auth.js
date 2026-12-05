'use strict';
/**
 * Innlogging og konto. Kontoer (e-post, passord, tofaktor, invitasjoner) ligger i plattformdatabasen og er felles
 * for alle organisasjoner personen er med i. Rollen i hver organisasjon ligger i organisasjonens egen database.
 */
const express = require('express');
const { setSetting, logActivity } = require('../db');
const auth = require('../auth');
const { str } = require('../helpers');
const shooter = require('../shooterid');
const totp = require('../totp');
const security = require('../security');
const QRCode = require('qrcode');

const router = express.Router();

function baseUrl(req) {
  return req.ctx.baseUrl || `${req.protocol}://${req.get('host')}`;
}

/** Lager invitasjons-/tilbakestillingslenke (gyldig i 7 dager) for en konto. orgId = organisasjonen lenken gjelder. */
function issueInvite(platform, accountId, orgId = null) {
  const token = auth.newToken();
  const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  platform.db.prepare('UPDATE accounts SET invite_token = ?, invite_expires = ?, invite_org_id = COALESCE(?, invite_org_id) WHERE id = ?')
    .run(token, expires, orgId, accountId);
  return token;
}

/** Konto med aktiv tilgang til minst én organisasjon (eller plattformadministrator). */
function usable(platform, acc) {
  return !!acc && (!!acc.platform_admin || platform.accountOrgs(acc.id).length > 0);
}

/** Finn konto ut fra e-post eller DFS Skytter-ID (Skytter-ID slås opp i organisasjonenes medlemsregistre). */
function findAccount(platform, login) {
  const sid = shooter.cleanShooterId(login);
  if (!shooter.validShooterId(sid)) return platform.accountByEmail(login);
  // DFS Skytter-ID kan bare brukes av skytterlag – andre foreninger logger inn med e-post
  for (const o of platform.orgs().filter((x) => x.org_type === 'skytterlag')) {
    const u = platform.orgDb(o.id).prepare('SELECT u.id FROM users u JOIN members m ON m.id = u.member_id WHERE m.shooter_id = ? AND u.active = 1').get(sid);
    if (u) return platform.account(u.id);
  }
  return null;
}

/** Ledetekst på innloggingen: Skytter-ID nevnes bare når et skytterlag kan logge inn her. */
function loginLabel(req) {
  const orgs = req.ctx.org ? [req.ctx.org] : req.ctx.platform.orgs();
  const shooters = orgs.filter((o) => o.org_type === 'skytterlag').length;
  if (!shooters) return { label: 'E-post', hint: null };
  if (shooters === orgs.length) return { label: 'E-post eller DFS Skytter-ID', hint: null };
  return { label: 'E-post', hint: 'Medlemmer i skytterlag kan også bruke DFS Skytter-ID.' };
}

// ---- Første gangs oppsett -------------------------------------------------

router.get('/oppsett', (req, res) => {
  if (req.ctx.platform.db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) return res.redirect('/');
  res.render('setup', { title: 'Oppsett', values: {} });
});

router.post('/oppsett', (req, res) => {
  const { platform } = req.ctx;
  if (platform.db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) return res.redirect('/');
  const values = { club: str(req.body.club), name: str(req.body.name), email: str(req.body.email), shooter_id: shooter.cleanShooterId(req.body.shooter_id) || null };
  const pwErr = auth.validatePassword(req.body.password, { email: values.email, name: values.name, clubName: values.club });
  let error = null;
  if (!values.club || !values.name || !values.email) error = 'Fyll ut alle felt.';
  else if (values.shooter_id && !shooter.validShooterId(values.shooter_id)) error = 'Skytter-ID består av 3–10 siffer.';
  else if (pwErr) error = pwErr;
  else if (req.body.password !== req.body.password2) error = 'Passordene er ikke like.';
  if (error) return res.status(400).render('setup', { title: 'Oppsett', values, error });

  const orgId = platform.createOrg({ name: values.club, orgType: 'skytterlag' });
  const db = platform.orgDb(orgId);
  const parts = values.name.split(/\s+/);
  const last = parts.length > 1 ? parts.pop() : '';
  const memberId = Number(db.prepare('INSERT INTO members (first_name, last_name, email, shooter_id) VALUES (?, ?, ?, ?)')
    .run(parts.join(' '), last, values.email, values.shooter_id).lastInsertRowid);
  const { accountId } = platform.addMember(orgId, { name: values.name, email: values.email, role: 'admin', memberId });
  platform.db.prepare('UPDATE accounts SET password_hash = ?, platform_admin = 1 WHERE id = ?').run(auth.hashPassword(req.body.password), accountId);
  setSetting(db, 'club_name', values.club);
  logActivity(db, accountId, 'oppsett', `Opprettet ${values.club}`);
  security.completeLogin(req, res, platform.account(accountId), {
    trustDevice: true, activity: 'innlogging', orgId,
    flash: `Velkommen! ${values.club} er satt opp. Slå på tofaktorinnlogging først. Deretter importerer du medlemmer under «Medlemmer», setter verv og gir styret tilgang under «Styret».`,
  });
});

// ---- Innlogging -----------------------------------------------------------

/**
 * Innlogging i to steg: først e-post (eller Skytter-ID), så passord.
 * Steg 1 slår ikke opp kontoen, så siden avslører ikke om e-posten finnes.
 * Lagets navn og logo vises først når passordet er godtatt.
 * Skjema med både e-post og passord (f.eks. fra passordbehandler) godtas også direkte.
 */
const loginPage = (req, extra = {}) => ({
  title: 'Logg inn', email: req.session.loginEmail || '', step: req.session.loginEmail ? 'passord' : 'epost', ...loginLabel(req), ...extra,
});

router.get('/logg-inn', (req, res) => {
  if (req.account) return res.redirect('/');
  if (req.query.bytt !== undefined) { delete req.session.loginEmail; return res.redirect('/logg-inn'); }
  res.render('login', loginPage(req, { intro: !req.session.loginEmail }));
});

router.post('/logg-inn', (req, res) => {
  const { platform } = req.ctx;
  const email = str(req.body.email) || req.session.loginEmail || '';
  if (req.body.password === undefined) {
    if (!email) return res.status(400).render('login', loginPage(req, { error: 'Skriv inn e-postadressen din.' }));
    req.session.loginEmail = email.slice(0, 200);
    return res.redirect('/logg-inn');
  }
  const key = `${req.ip}|${email.toLowerCase()}`;
  if (auth.tooManyAttempts(key)) {
    return res.status(429).render('login', loginPage(req, { email, step: 'passord', error: 'For mange forsøk. Vent 15 minutter og prøv igjen.' }));
  }
  const acc = findAccount(platform, email);
  const loginError = 'Feil e-post eller passord. Etter mange feil forsøk sperres kontoen i en time, og eieren får beskjed på e-post.';
  if (!usable(platform, acc) || security.isLocked(acc) || !auth.verifyPassword(req.body.password || '', acc.password_hash)) {
    auth.registerFailure(key);
    if (usable(platform, acc)) {
      if (security.isLocked(acc)) platform.logLogin({ accountId: acc.id, result: 'sperret', method: 'passord', ip: req.ip, userAgent: req.get('user-agent') });
      else security.registerAccountFailure(req, acc, 'feil-passord');
    }
    return res.status(401).render('login', loginPage(req, { email, step: 'passord', error: loginError }));
  }
  auth.clearFailures(key);
  const returnTo = req.session.returnTo;
  const redirect = returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  if (platform.hasSecondFactor(acc)) {
    // Passordet stemmer – be om kode fra mobilappen eller passkey før brukeren slippes inn
    return req.session.regenerate(() => {
      req.session.pending2fa = { userId: acc.id, at: Date.now(), redirect };
      res.redirect('/logg-inn/kode');
    });
  }
  security.completeLogin(req, res, acc, { redirect });
});

// ---- Tofaktor ved innlogging ------------------------------------------------------

const PENDING_MS = 10 * 60 * 1000;
function pendingAccount(req) {
  const p = req.session.pending2fa;
  if (!p || Date.now() - p.at > PENDING_MS) return null;
  const acc = req.ctx.platform.account(p.userId);
  return acc && req.ctx.platform.hasSecondFactor(acc) && usable(req.ctx.platform, acc) && !security.isLocked(acc) ? acc : null;
}

function codePage(req, acc, extra = {}) {
  return { title: 'Bekreft innlogging', hasTotp: !!acc.totp_enabled, hasPasskey: req.ctx.platform.passkeyCount(acc.id) > 0, ...extra };
}

router.get('/logg-inn/kode', (req, res) => {
  const acc = pendingAccount(req);
  if (!acc) return res.redirect('/logg-inn');
  res.render('login-code', codePage(req, acc));
});

router.post('/logg-inn/kode', (req, res) => {
  const pdb = req.ctx.platform.db;
  const acc = pendingAccount(req);
  if (!acc) {
    req.flash('warn', 'Innloggingen tok for lang tid. Logg inn på nytt.');
    return res.redirect('/logg-inn');
  }
  const key = `2fa|${acc.id}`;
  if (auth.tooManyAttempts(key)) {
    return res.status(429).render('login-code', codePage(req, acc, { error: 'For mange feil koder. Vent 15 minutter og prøv igjen.' }));
  }
  const code = String(req.body.code || '').trim();
  let ok = false;
  let usedRecovery = false;
  const step = acc.totp_enabled ? totp.verify(acc.totp_secret, code, { lastStep: acc.totp_last_step }) : null;
  if (step != null) {
    pdb.prepare('UPDATE accounts SET totp_last_step = ? WHERE id = ?').run(step, acc.id);
    ok = true;
  } else if (acc.totp_enabled && /[A-Za-z]/.test(code)) {
    const left = totp.useRecoveryCode(JSON.parse(acc.totp_recovery || '[]'), code);
    if (left) {
      pdb.prepare('UPDATE accounts SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(left), acc.id);
      ok = true;
      usedRecovery = left.length;
    }
  }
  if (!ok) {
    auth.registerFailure(key);
    if (security.registerAccountFailure(req, acc, 'feil-kode')) {
      delete req.session.pending2fa;
      req.flash('error', 'For mange feil forsøk. Kontoen er sperret i en time, og du har fått e-post om det.');
      return res.redirect('/logg-inn');
    }
    return res.status(401).render('login-code', codePage(req, acc, { error: 'Feil kode. Sjekk at klokken på mobilen er riktig, og bruk den nyeste koden.' }));
  }
  auth.clearFailures(key);
  const { redirect, orgId } = req.session.pending2fa;
  if (usedRecovery !== false) {
    security.notifyUser(req, acc, 'reservekode brukt', [`En reservekode for tofaktorinnlogging ble brukt for å logge inn. Du har ${usedRecovery} reservekoder igjen.`]);
  }
  security.completeLogin(req, res, acc, {
    redirect,
    orgId: orgId || null,
    activity: usedRecovery !== false ? 'reservekode-brukt' : 'innlogging',
    method: usedRecovery !== false ? 'passord+reservekode' : 'passord+kode',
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
    const { platform, mailer } = req.ctx;
    const acc = platform.accountByEmail(str(req.body.email));
    if (usable(platform, acc)) {
      const token = issueInvite(platform, acc.id);
      const link = `${baseUrl(req)}/invitasjon/${token}`;
      await mailer.send({
        to: acc.email,
        subject: 'StyreAppen: tilbakestill passord',
        text: `Hei ${acc.name}!\n\nBruk lenken under for å velge nytt passord (gyldig i 7 dager):\n${link}\n\nHar du ikke bedt om dette, kan du se bort fra e-posten.`,
      });
    }
    // Samme svar uansett, så man ikke kan sjekke hvilke adresser som finnes
    req.flash('ok', 'Hvis adressen er registrert, er det sendt en lenke for å velge nytt passord. Kontakt administrator hvis du ikke mottar den.');
    res.redirect('/logg-inn');
  } catch (e) { next(e); }
});

// ---- Invitasjon / sett passord --------------------------------------------

function findInvite(platform, token) {
  if (!token) return null;
  const acc = platform.db.prepare('SELECT * FROM accounts WHERE invite_token = ?').get(token);
  if (!acc || !acc.invite_expires || new Date(acc.invite_expires) < new Date() || !usable(platform, acc)) return null;
  return acc;
}

/** Organisasjonen invitasjonen gjelder, og brukeren der (Skytter-ID spørres bare om i skytterlag). */
function inviteContext(platform, acc) {
  const orgs = platform.accountOrgs(acc.id);
  const org = orgs.find((o) => o.id === acc.invite_org_id) || (orgs.length === 1 ? orgs[0] : null);
  if (!org || org.org_type !== 'skytterlag') return { org, db: null, user: null };
  const db = platform.orgDb(org.id);
  return { org, db, user: db.prepare('SELECT * FROM users WHERE id = ?').get(acc.id) };
}

router.get('/invitasjon/:token', (req, res) => {
  const { platform } = req.ctx;
  const acc = findInvite(platform, req.params.token);
  if (!acc) return res.status(404).render('error', { title: 'Ugyldig lenke', message: 'Lenken er ugyldig eller utløpt. Be administrator om en ny.' });
  const ic = inviteContext(platform, acc);
  res.render('set-password', { title: 'Velg passord', invitee: acc, token: req.params.token, askShooterId: !!ic.db, shooterId: ic.db ? shooter.userShooterId(ic.db, ic.user) : null });
});

router.post('/invitasjon/:token', (req, res) => {
  const { platform } = req.ctx;
  const acc = findInvite(platform, req.params.token);
  if (!acc) return res.status(404).render('error', { title: 'Ugyldig lenke', message: 'Lenken er ugyldig eller utløpt. Be administrator om en ny.' });
  const ic = inviteContext(platform, acc);
  const existingId = ic.db ? shooter.userShooterId(ic.db, ic.user) : null;
  let err = auth.validatePassword(req.body.password, { email: acc.email, name: acc.name, clubName: ic.org && ic.org.name }) || (req.body.password !== req.body.password2 ? 'Passordene er ikke like.' : null);
  if (!err && ic.db && !existingId && str(req.body.shooter_id)) {
    const r = shooter.saveShooterId(ic.db, ic.user, req.body.shooter_id);
    if (r.error) err = r.error;
  }
  if (err) return res.status(400).render('set-password', { title: 'Velg passord', invitee: acc, token: req.params.token, askShooterId: !!ic.db, shooterId: existingId, shooterValue: req.body.shooter_id, error: err });
  const hadPassword = !!acc.password_hash;
  // Nytt passord låser også opp en sperret konto
  platform.db.prepare('UPDATE accounts SET password_hash = ?, invite_token = NULL, invite_expires = NULL, failed_logins = 0, locked_until = NULL WHERE id = ?')
    .run(auth.hashPassword(req.body.password), acc.id);
  if (ic.org) logActivity(platform.orgDb(ic.org.id), acc.id, hadPassword ? 'passord-tilbakestilt' : 'passord-satt', null);
  if (hadPassword) {
    // Glemt passord: logg ut andre økter og varsle
    security.endSessions(req, acc.id);
    security.notifyUser(req, acc, 'passordet ditt er endret', ['Passordet til kontoen din i StyreAppen er nettopp endret via lenken for glemt passord.']);
  }
  const orgId = ic.org ? ic.org.id : null;
  if (platform.hasSecondFactor(acc)) {
    // Tofaktor gjelder fortsatt: be om kode eller passkey før innlogging
    return req.session.regenerate(() => {
      req.session.pending2fa = { userId: acc.id, at: Date.now(), redirect: '/', orgId };
      req.flash('ok', 'Passordet er lagret. Bekreft med koden fra mobilappen eller passkey for å logge inn.');
      res.redirect('/logg-inn/kode');
    });
  }
  security.completeLogin(req, res, acc, { trustDevice: !hadPassword, orgId, method: 'invitasjon', flash: 'Passordet er lagret. Velkommen!' });
});

// ---- DFS Skytter-ID ---------------------------------------------------------

router.get('/skytter-id', auth.requireLogin, (req, res) => {
  if (req.user.shooterId) return res.redirect('/');
  res.render('shooter-id', { title: 'DFS Skytter-ID', value: '' });
});

router.post('/skytter-id', auth.requireLogin, (req, res) => {
  const { db } = req.ctx;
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
  const pdb = req.ctx.platform.db;
  const devices = pdb.prepare('SELECT * FROM account_devices WHERE account_id = ? ORDER BY last_seen DESC LIMIT 10').all(req.user.id)
    .map((d) => ({ ...d, label: security.describeAgent(d.user_agent) }));
  const recoveryLeft = JSON.parse(req.account.totp_recovery || '[]').length;
  const passkeys = pdb.prepare('SELECT id, name, created_at, last_used FROM passkeys WHERE account_id = ? ORDER BY created_at').all(req.user.id);
  const logins = pdb.prepare('SELECT * FROM login_events WHERE account_id = ? ORDER BY id DESC LIMIT 10').all(req.user.id)
    .map((e) => ({ ...e, label: security.describeAgent(e.user_agent || '') }));
  res.render('profile', { title: 'Min profil', devices, recoveryLeft, passkeys, logins, idleHours: security.IDLE_HOURS, maxDays: security.MAX_SESSION_DAYS });
});

router.post('/profil', auth.requireLogin, (req, res) => {
  const { db, platform } = req.ctx;
  const name = str(req.body.name);
  if (!name) { req.flash('error', 'Navn kan ikke være tomt.'); return res.redirect('/profil'); }
  platform.db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(name, req.user.id);
  for (const o of platform.accountOrgs(req.user.id)) platform.syncUser(o.id, req.user.id);
  db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(str(req.body.phone), req.user.id);
  req.flash('ok', 'Profilen er oppdatert.');
  res.redirect('/profil');
});

router.post('/profil/skytter-id', auth.requireLogin, (req, res) => {
  const r = shooter.saveShooterId(req.ctx.db, req.user, req.body.shooter_id);
  if (r.error) req.flash('error', r.error); else req.flash('ok', 'Skytter-ID er lagret.');
  res.redirect('/profil');
});

router.post('/profil/passord', auth.requireLogin, (req, res) => {
  const { db, platform } = req.ctx;
  if (!auth.verifyPassword(req.body.current || '', req.account.password_hash)) {
    req.flash('error', 'Nåværende passord er feil.'); return res.redirect('/profil');
  }
  const err = auth.validatePassword(req.body.password, { email: req.account.email, name: req.account.name, clubName: req.ctx.org && req.ctx.org.name }) || (req.body.password !== req.body.password2 ? 'Passordene er ikke like.' : null);
  if (err) { req.flash('error', err); return res.redirect('/profil'); }
  req.session.authAt = Date.now();
  platform.db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(auth.hashPassword(req.body.password), req.user.id);
  logActivity(db, req.user.id, 'passord-endret', null);
  // Logg ut alle andre steder brukeren er innlogget
  security.endSessions(req, req.user.id, req.sessionID);
  security.notifyUser(req, req.user, 'passordet ditt er endret', ['Passordet til kontoen din i StyreAppen er nettopp endret. Du er logget ut på alle andre enheter.']);
  req.flash('ok', 'Passordet er endret. Du er logget ut på alle andre enheter.');
  res.redirect('/profil');
});

// ---- Tofaktorinnlogging (Min profil) ----------------------------------------------

function freshAccount(req) { return req.ctx.platform.account(req.user.id); }

router.get('/profil/tofaktor', auth.requireLogin, async (req, res, next) => {
  try {
    const a = freshAccount(req);
    const required = auth.twoFactorRequired(req.user);
    if (a.totp_enabled) {
      return res.render('two-factor', { title: 'Tofaktorinnlogging', enabled: true, required, recoveryLeft: JSON.parse(a.totp_recovery || '[]').length });
    }
    if (!req.session.totpSetup) req.session.totpSetup = totp.newSecret();
    const secret = req.session.totpSetup;
    const url = totp.otpauthUrl(secret, a.email, 'StyreAppen');
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.render('two-factor', { title: 'Tofaktorinnlogging', enabled: false, required, secret, secretGroups: secret.match(/.{1,4}/g).join(' '), qr });
  } catch (e) { next(e); }
});

router.post('/profil/tofaktor', auth.requireLogin, (req, res) => {
  const { db, platform } = req.ctx;
  const pdb = platform.db;
  const a = freshAccount(req);
  const action = String(req.body.action || '');
  const back = () => res.redirect('/profil/tofaktor');

  if (action === 'aktiver') {
    const secret = req.session.totpSetup;
    if (a.totp_enabled || !secret) return back();
    const step = totp.verify(secret, req.body.code);
    if (step == null) { req.flash('error', 'Koden stemte ikke. Skann QR-koden på nytt eller skriv inn nøkkelen, og bruk den nyeste koden fra appen.'); return back(); }
    const rec = totp.newRecoveryCodes();
    pdb.prepare('UPDATE accounts SET totp_secret = ?, totp_enabled = 1, totp_last_step = ?, totp_recovery = ? WHERE id = ?')
      .run(secret, step, JSON.stringify(rec.hashes), a.id);
    delete req.session.totpSetup;
    logActivity(db, a.id, 'tofaktor-aktivert', null);
    security.notifyUser(req, a, 'tofaktorinnlogging er slått på', ['Tofaktorinnlogging er slått på for kontoen din. Fra nå av trenger du både passord og kode fra mobilappen for å logge inn.']);
    return res.render('two-factor-codes', { title: 'Reservekoder', codes: rec.codes, first: true });
  }

  // Resten krever gyldig kode fra appen (eller reservekode ved avslåing)
  const step = a.totp_enabled ? totp.verify(a.totp_secret, req.body.code, { lastStep: a.totp_last_step }) : null;
  if (step == null) { req.flash('error', 'Feil kode fra mobilappen.'); return back(); }
  pdb.prepare('UPDATE accounts SET totp_last_step = ? WHERE id = ?').run(step, a.id);

  if (action === 'reservekoder') {
    const rec = totp.newRecoveryCodes();
    pdb.prepare('UPDATE accounts SET totp_recovery = ? WHERE id = ?').run(JSON.stringify(rec.hashes), a.id);
    logActivity(db, a.id, 'tofaktor-nye-reservekoder', null);
    security.notifyUser(req, a, 'nye reservekoder', ['Det er laget nye reservekoder for tofaktorinnlogging. De gamle virker ikke lenger.']);
    return res.render('two-factor-codes', { title: 'Reservekoder', codes: rec.codes, first: false });
  }
  if (action === 'slaav') {
    if (auth.twoFactorRequired(req.user) && platform.passkeyCount(a.id) === 0) { req.flash('error', 'Rollen din krever tofaktorinnlogging. Den kan ikke slås av før du har lagt til en passkey.'); return back(); }
    if (!auth.verifyPassword(req.body.password || '', a.password_hash)) { req.flash('error', 'Feil passord.'); return back(); }
    pdb.prepare('UPDATE accounts SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, totp_recovery = NULL WHERE id = ?').run(a.id);
    logActivity(db, a.id, 'tofaktor-deaktivert', null);
    security.notifyUser(req, a, 'tofaktorinnlogging er slått av', ['Tofaktorinnlogging er slått av for kontoen din. Nå holder det med passord for å logge inn.']);
    req.flash('ok', 'Tofaktorinnlogging er slått av.');
    return res.redirect('/profil');
  }
  return back();
});

// ---- Bekreft at det er deg (før følsomme handlinger) -------------------------------

function reauthNext(req) {
  const n = req.session.reauthNext;
  return n && n.startsWith('/') && !n.startsWith('//') ? n : '/';
}

router.get('/bekreft', auth.requireLogin, (req, res) => {
  if (req.query.neste && String(req.query.neste).startsWith('/') && !String(req.query.neste).startsWith('//')) req.session.reauthNext = String(req.query.neste);
  res.render('reauth', { title: 'Bekreft at det er deg', hasTotp: !!req.account.totp_enabled, hasPasskey: req.ctx.platform.passkeyCount(req.account.id) > 0, minutes: security.REAUTH_MINUTES });
});

router.post('/bekreft', auth.requireLogin, (req, res) => {
  const { platform } = req.ctx;
  const acc = platform.account(req.account.id);
  const key = `reauth|${acc.id}`;
  const fail = (error) => {
    auth.registerFailure(key);
    if (security.registerAccountFailure(req, acc, error.includes('kode') ? 'feil-kode' : 'feil-passord')) {
      return req.session.destroy(() => res.redirect('/logg-inn'));
    }
    return res.status(401).render('reauth', { title: 'Bekreft at det er deg', hasTotp: !!acc.totp_enabled, hasPasskey: platform.passkeyCount(acc.id) > 0, minutes: security.REAUTH_MINUTES, error });
  };
  if (auth.tooManyAttempts(key)) return fail('For mange forsøk. Vent 15 minutter.');
  if (!auth.verifyPassword(req.body.password || '', acc.password_hash)) return fail('Feil passord.');
  if (acc.totp_enabled) {
    const step = totp.verify(acc.totp_secret, req.body.code, { lastStep: acc.totp_last_step });
    if (step == null) return fail('Feil kode fra mobilappen.');
    platform.db.prepare('UPDATE accounts SET totp_last_step = ? WHERE id = ?').run(step, acc.id);
  }
  auth.clearFailures(key);
  req.session.authAt = Date.now();
  const next = reauthNext(req);
  delete req.session.reauthNext;
  req.flash('ok', 'Takk! Gjør endringen på nytt.');
  res.redirect(next);
});

module.exports = router;
module.exports.reauthNext = reauthNext;
module.exports.usable = usable;
module.exports.issueInvite = issueInvite;
module.exports.baseUrl = baseUrl;
