'use strict';
/**
 * Innlogging, enheter og sikkerhetsvarsler.
 *
 *  - completeLogin: ny økt-ID, husker enheten og sender e-post ved innlogging fra en ny enhet
 *  - notifyUser:    e-post til brukeren ved sikkerhetsendringer (passord, tilgangsnivå, tofaktor)
 *  - endSessions:   logger brukeren ut overalt (f.eks. når passordet endres eller tofaktor nullstilles)
 *  - idle timeout:  automatisk utlogging etter en periode uten aktivitet (standard 8 timer)
 */
const crypto = require('node:crypto');
const { logActivity, getSetting } = require('./db');

const DEVICE_COOKIE = 'styreapp.dev';
const IDLE_HOURS = Number(process.env.SESSION_IDLE_HOURS) > 0 ? Number(process.env.SESSION_IDLE_HOURS) : 8;
const IDLE_MS = IDLE_HOURS * 3600 * 1000;

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** Fast, tilfeldig ID for nettleseren (egen informasjonskapsel som overlever utlogging). */
function deviceId(req, res) {
  let id = readCookie(req, DEVICE_COOKIE);
  if (!id || !/^[A-Za-z0-9_-]{20,64}$/.test(id)) {
    id = crypto.randomBytes(24).toString('base64url');
    res.cookie(DEVICE_COOKIE, id, {
      httpOnly: true, sameSite: 'lax', secure: !!req.app.locals.ctx.secureCookies, maxAge: 400 * 24 * 3600 * 1000, path: '/',
    });
  }
  return id;
}

/** Kort beskrivelse av nettleser og operativsystem fra User-Agent. */
function describeAgent(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'ukjent nettleser';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'ukjent system';
  return `${browser} på ${os}`;
}

function nowText() {
  return new Date().toLocaleString('nb-NO', { timeZone: 'Europe/Oslo', dateStyle: 'long', timeStyle: 'short' });
}

/** Sender sikkerhetsvarsel på e-post. Feil i utsending stopper aldri selve handlingen. */
async function notifyUser(req, user, subject, lines) {
  const { db, mailer } = req.app.locals.ctx;
  if (!user || !user.email || !mailer) return;
  const club = getSetting(db, 'club_name', 'Skytterlaget');
  const text = `Hei ${user.name}!\n\n${lines.join('\n')}\n\nTidspunkt: ${nowText()}\n\n`
    + 'Var dette ikke deg? Bytt passord med en gang under «Min profil» (eller «Glemt passord» på innloggingssiden), og kontakt skytterlagets administrator.\n\n'
    + `Hilsen styreappen for ${club}`;
  try {
    await mailer.send({ to: user.email, subject: `${club}: ${subject}`, text });
  } catch (e) {
    logActivity(db, user.id, 'varsel-feilet', `${subject}: ${e.message}`);
  }
}

/** Logger brukeren ut av alle økter (unntatt eventuelt én). */
function endSessions(db, userId, exceptSid = null) {
  for (const s of db.prepare('SELECT sid, data FROM sessions').all()) {
    if (s.sid === exceptSid) continue;
    try {
      if (JSON.parse(s.data).userId === userId) db.prepare('DELETE FROM sessions WHERE sid = ?').run(s.sid);
    } catch { /* ugyldig økt – ignorer */ }
  }
}

/**
 * Fullfører innlogging: ny økt-ID (hindrer «session fixation»), husker enheten og varsler ved ny enhet.
 * trustDevice: enheten registreres uten varsel (første oppsett og invitasjon).
 */
function completeLogin(req, res, user, { trustDevice = false, flash = null, redirect = '/', activity = 'innlogging' } = {}) {
  const { db } = req.app.locals.ctx;
  const dev = deviceId(req, res);
  const hash = crypto.createHash('sha256').update(dev).digest('hex');
  const ua = String(req.get('user-agent') || '').slice(0, 300);
  const known = db.prepare('SELECT id FROM user_devices WHERE user_id = ? AND device_hash = ?').get(user.id, hash);
  const hasDevices = db.prepare('SELECT 1 FROM user_devices WHERE user_id = ? LIMIT 1').get(user.id);
  if (known) {
    db.prepare("UPDATE user_devices SET last_seen = datetime('now'), user_agent = ?, ip = ? WHERE id = ?").run(ua, req.ip, known.id);
  } else {
    db.prepare('INSERT INTO user_devices (user_id, device_hash, user_agent, ip) VALUES (?, ?, ?, ?)').run(user.id, hash, ua, req.ip);
    // Brukere som fantes før denne funksjonen kom, har ingen kjente enheter: første enhet registreres uten varsel
    if (!trustDevice && hasDevices) {
      logActivity(db, user.id, 'ny-enhet', describeAgent(ua));
      notifyUser(req, user, 'innlogging fra en ny enhet', [
        'Det er nettopp logget inn på kontoen din i styreappen fra en enhet vi ikke har sett før.',
        '',
        `Enhet: ${describeAgent(ua)}`,
        `IP-adresse: ${req.ip}`,
      ]);
    }
  }
  return new Promise((resolve) => {
    req.session.regenerate(() => {
      req.session.userId = user.id;
      req.session.lastActivity = Date.now();
      logActivity(db, user.id, activity, null);
      if (flash) req.flash('ok', flash);
      res.redirect(redirect);
      resolve();
    });
  });
}

/** Middleware: logg ut etter IDLE_HOURS uten aktivitet. */
function idleTimeout(req, res, next) {
  if (!req.session || !req.session.userId) return next();
  const last = req.session.lastActivity || Date.now();
  if (Date.now() - last > IDLE_MS) {
    return req.session.regenerate(() => {
      req.session.flash = { type: 'warn', text: `Du ble logget ut etter ${IDLE_HOURS} timer uten aktivitet. Logg inn på nytt.` };
      if (req.method === 'GET') req.session.returnTo = req.originalUrl;
      res.redirect('/logg-inn');
    });
  }
  req.session.lastActivity = Date.now();
  next();
}

module.exports = { completeLogin, notifyUser, endSessions, idleTimeout, describeAgent, deviceId, IDLE_HOURS, IDLE_MS };
