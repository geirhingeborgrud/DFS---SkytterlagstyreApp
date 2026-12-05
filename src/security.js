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
      httpOnly: true, sameSite: 'lax', secure: !!req.ctx.secureCookies, maxAge: 400 * 24 * 3600 * 1000, path: '/',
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
  const { db, mailer } = req.ctx;
  if (!user || !user.email || !mailer) return;
  const club = db ? getSetting(db, 'club_name', 'Skytterlaget') : 'StyreAppen';
  const text = `Hei ${user.name}!\n\n${lines.join('\n')}\n\nTidspunkt: ${nowText()}\n\n`
    + 'Var dette ikke deg? Bytt passord med en gang under «Min profil» (eller «Glemt passord» på innloggingssiden), og kontakt administrator.\n\n'
    + `Hilsen StyreAppen${db ? ` for ${club}` : ''}`;
  try {
    await mailer.send({ to: user.email, subject: `${club}: ${subject}`, text });
  } catch (e) {
    if (db) logActivity(db, user.id, 'varsel-feilet', `${subject}: ${e.message}`);
  }
}

/** Logger kontoen ut av alle økter (unntatt eventuelt én). orgId: bare økter i den organisasjonen. */
function endSessions(req, accountId, exceptSid = null, orgId = null) {
  const db = req.ctx.platform.db;
  for (const s of db.prepare('SELECT sid, data FROM sessions').all()) {
    if (s.sid === exceptSid) continue;
    try {
      const d = JSON.parse(s.data);
      if (d.userId === accountId && (!orgId || d.orgId === orgId)) db.prepare('DELETE FROM sessions WHERE sid = ?').run(s.sid);
    } catch { /* ugyldig økt – ignorer */ }
  }
}

/** Velger organisasjon ved innlogging: ønsket, sist brukte, eller den eneste. null = brukeren må velge. */
function pickOrg(platform, account, wanted = null) {
  const orgs = platform.accountOrgs(account.id);
  const ids = orgs.map((o) => o.id);
  if (wanted && ids.includes(wanted)) return wanted;
  return orgs.length === 1 ? orgs[0].id : null;
}

/**
 * Fullfører innlogging: ny økt-ID (hindrer «session fixation»), husker enheten og varsler ved ny enhet.
 * trustDevice: enheten registreres uten varsel (første oppsett og invitasjon).
 * orgId: organisasjonen brukeren skal inn i (f.eks. fra invitasjonen). Har kontoen flere, velger brukeren selv.
 */
function completeLogin(req, res, account, { trustDevice = false, flash = null, redirect = '/', activity = 'innlogging', orgId = null } = {}) {
  const { platform } = req.ctx;
  const pdb = platform.db;
  const dev = deviceId(req, res);
  const hash = crypto.createHash('sha256').update(dev).digest('hex');
  const ua = String(req.get('user-agent') || '').slice(0, 300);
  const known = pdb.prepare('SELECT id FROM account_devices WHERE account_id = ? AND device_hash = ?').get(account.id, hash);
  const hasDevices = pdb.prepare('SELECT 1 FROM account_devices WHERE account_id = ? LIMIT 1').get(account.id);
  const chosen = pickOrg(platform, account, orgId);
  const odb = chosen ? platform.orgDb(chosen) : null;
  if (known) {
    pdb.prepare("UPDATE account_devices SET last_seen = datetime('now'), user_agent = ?, ip = ? WHERE id = ?").run(ua, req.ip, known.id);
  } else {
    pdb.prepare('INSERT INTO account_devices (account_id, device_hash, user_agent, ip) VALUES (?, ?, ?, ?)').run(account.id, hash, ua, req.ip);
    // Kontoer som fantes før denne funksjonen kom, har ingen kjente enheter: første enhet registreres uten varsel
    if (!trustDevice && hasDevices) {
      if (odb) logActivity(odb, account.id, 'ny-enhet', describeAgent(ua));
      notifyUser({ ctx: { ...req.ctx, db: odb } }, account, 'innlogging fra en ny enhet', [
        'Det er nettopp logget inn på kontoen din i StyreAppen fra en enhet vi ikke har sett før.',
        '',
        `Enhet: ${describeAgent(ua)}`,
        `IP-adresse: ${req.ip}`,
      ]);
    }
  }
  return new Promise((resolve) => {
    req.session.regenerate(() => {
      req.session.userId = account.id;
      req.session.lastActivity = Date.now();
      if (chosen) {
        req.session.orgId = chosen;
        pdb.prepare('UPDATE accounts SET last_org_id = ? WHERE id = ?').run(chosen, account.id);
        platform.syncUser(chosen, account.id);
        logActivity(odb, account.id, activity, null);
      } else {
        req.session.afterOrg = redirect;
      }
      if (flash) req.flash('ok', flash);
      res.redirect(chosen ? redirect : '/organisasjon');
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

module.exports = { pickOrg, completeLogin, notifyUser, endSessions, idleTimeout, describeAgent, deviceId, IDLE_HOURS, IDLE_MS };
