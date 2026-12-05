'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');

const { getSetting } = require('./db');
const { SqliteStore } = require('./session-store');
const auth = require('./auth');
const helpers = require('./helpers');
const { LEVEL_LABELS } = require('./permissions');
const reportSections = require('./report-sections');
const security = require('./security');
const appVersion = require('./version');

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {ReturnType<import('./mailer').createMailer>} opts.mailer
 * @param {string} opts.uploadDir
 * @param {string} [opts.sessionSecret]
 * @param {string} [opts.baseUrl]  Offentlig adresse, brukes i lenker i e-post
 * @param {boolean} [opts.secureCookies]
 */
function createApp({ db, mailer, uploadDir, sessionSecret, baseUrl, secureCookies = false }) {
  fs.mkdirSync(uploadDir, { recursive: true });
  const app = express();
  app.locals.ctx = { db, mailer, uploadDir, baseUrl, secureCookies };

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    // HSTS: når appen nås over HTTPS, skal nettleseren aldri bruke vanlig HTTP mot den igjen (1 år)
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; frame-src https://e.issuu.com https://issuu.com https://skytebaneguide.no https://www.skytebaneguide.no");
    next();
  });

  // Versjonsinfo (offentlig, uten personopplysninger) – nyttig for å sjekke hva som kjører
  app.get('/versjon', (req, res) => {
    res.json({ version: appVersion.version, commit: appVersion.commit, startedAt: appVersion.startedAt });
  });

  app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  app.use(session({
    store: new SqliteStore(db),
    secret: sessionSecret || crypto.randomBytes(32).toString('hex'),
    name: 'styreapp.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: secureCookies, maxAge: security.IDLE_MS },
  }));
  // Automatisk utlogging etter en periode uten aktivitet (SESSION_IDLE_HOURS, standard 8 timer)
  app.use(security.idleTimeout);

  // Last inn innlogget bruker og felles visningsvariabler
  app.use((req, res, next) => {
    req.user = null;
    if (req.session.userId) {
      const u = db.prepare('SELECT id, name, email, role, phone, active, member_id, last_seen, totp_enabled FROM users WHERE id = ?').get(req.session.userId);
      if (u && u.active) {
        u.boardRoles = u.member_id
          ? db.prepare('SELECT role FROM member_roles WHERE member_id = ?').all(u.member_id).map((r) => r.role)
          : [];
        // Oppdater «sist sett» maks én gang i minuttet (brukes for «pålogget nå»)
        if (!u.last_seen || Date.now() - u.last_seen > 60 * 1000) {
          db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), u.id);
        }
        u.shooterId = u.member_id ? (db.prepare('SELECT shooter_id FROM members WHERE id = ?').get(u.member_id) || {}).shooter_id || null : null;
        req.user = u;
      } else delete req.session.userId;
    }
    Object.assign(res.locals, helpers, {
      currentUser: req.user,
      canWrite: auth.canWrite(req.user),
      hasBoardRole: (...roles) => auth.hasBoardRole(req.user, ...roles),
      clubName: getSetting(db, 'club_name', 'Skytterlaget'),
      hasLogo: !!getSetting(db, 'logo_file'),
      logoVersion: getSetting(db, 'logo_file', '').slice(0, 8),
      path: req.path,
      LEVEL_LABELS,
      reportSections: reportSections.editableSections(req.user),
      REPORT_SECTIONS: reportSections.SECTIONS,
      appVersion,
      flash: req.session.flash || null,
      csrfToken: () => auth.csrfToken(req),
      title: '',
    });
    delete req.session.flash;
    req.flash = (type, text) => { req.session.flash = { type, text }; };
    next();
  });

  // Lagets logo (offentlig, vises på innloggingssiden)
  app.get('/logo', (req, res) => {
    const file = getSetting(db, 'logo_file');
    if (!file) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=300');
    res.sendFile(path.join(uploadDir, file), { headers: { 'Content-Type': getSetting(db, 'logo_mime', 'image/png') } });
  });

  // Sikkerhet, sikkerhetskopi og personvern (åpen side, også før innlogging)
  let securityHtml = null;
  app.get('/sikkerhet', (req, res) => {
    if (!securityHtml) {
      securityHtml = require('./markdown').render(fs.readFileSync(path.join(__dirname, '..', 'docs', 'sikkerhet-og-personvern.md'), 'utf8'));
    }
    res.render('security', { title: 'Sikkerhet og personvern', body: securityHtml });
  });

  // Første gangs oppsett: ingen brukere => send til /oppsett
  app.use((req, res, next) => {
    const hasUsers = db.prepare('SELECT 1 FROM users LIMIT 1').get();
    if (!hasUsers && !req.path.startsWith('/oppsett')) return res.redirect('/oppsett');
    next();
  });

  // Skytterlagadmin må ha tofaktorinnlogging: send til oppsett før noe annet
  const TWO_FACTOR_EXEMPT = /^\/(profil\/tofaktor|logg-ut|static\/|logo|versjon|sikkerhet)/;
  app.use((req, res, next) => {
    if (req.user && req.user.role === 'admin' && !req.user.totp_enabled && !TWO_FACTOR_EXEMPT.test(req.path)) {
      if (req.method !== 'GET') return res.status(403).render('error', { title: 'Tofaktor kreves', message: 'Skytterlagadmin må slå på tofaktorinnlogging før de kan gjøre endringer.' });
      return res.redirect('/profil/tofaktor');
    }
    next();
  });

  // Be innloggede brukere uten DFS Skytter-ID om å registrere den (kan utsettes til neste innlogging)
  const SHOOTER_ID_EXEMPT = /^\/(skytter-id|logg-ut|profil|static\/|logo|versjon|sikkerhet|invitasjon\/)/;
  app.use((req, res, next) => {
    if (req.user && !req.user.shooterId && !req.session.skipShooterId && req.method === 'GET' && !SHOOTER_ID_EXEMPT.test(req.path)) {
      req.session.afterShooterId = req.originalUrl;
      return res.redirect('/skytter-id');
    }
    next();
  });

  // Valgkomiteen ser bare styret/utvalg, medlemmer og SkytterNorge (pluss egen profil)
  const VALG_ALLOWED = /^\/(styret\/?$|stillinger\/valgkomite(\/|$)|arsdokumenter\/(\d+\/)?beretning(\/|$)|medlemmer(\/|$)|skytternorge(\/|$)|dokumenter\/\d+(\/last-ned)?$|profil|skytter-id|logg-ut|static\/|logo|versjon|sikkerhet|invitasjon\/|glemt-passord|logg-inn|oppsett)/;
  app.use((req, res, next) => {
    if (!req.user || req.user.role !== 'valg') return next();
    if (req.path === '/') return res.redirect('/styret');
    if (VALG_ALLOWED.test(req.path)) return next();
    return res.status(403).render('error', { title: 'Ingen tilgang', message: 'Valgkomiteen har tilgang til styret og utvalg, medlemmer og SkytterNorge.' });
  });

  // CSRF for vanlige skjema (multipart-ruter sjekker selv etter opplasting)
  app.use((req, res, next) => {
    if (req.is('multipart/form-data')) return next();
    return auth.verifyCsrf(req, res, next);
  });

  app.use(require('./routes/auth'));
  app.use(require('./routes/dashboard'));
  app.use('/dokumenter', require('./routes/documents'));
  app.use('/kalender', require('./routes/calendar'));
  app.use('/moter', require('./routes/meetings')('styremote'));
  app.use('/arsmoter', require('./routes/meetings')('arsmote'));
  app.use('/arsdokumenter', require('./routes/yearly'));
  app.use('/arshjul', require('./routes/annual'));
  app.use('/oppgaver', require('./routes/tasks'));
  app.use('/arbeidslogg', require('./routes/worklog'));
  app.use('/paminnelser', require('./routes/reminders'));
  app.use('/epost', require('./routes/email'));
  app.use('/styret', require('./routes/board'));
  app.use('/medlemmer', require('./routes/members'));
  app.use('/vapen', require('./routes/weapons'));
  app.use('/treninger', require('./routes/trainings'));
  app.use('/stevner', require('./routes/competitions'));
  app.use('/stillinger', require('./routes/positions'));
  app.use('/skytternorge', require('./routes/skytternorge'));
  app.use('/admin', require('./routes/admin'));

  app.use((req, res) => {
    res.status(404).render('error', { title: 'Ikke funnet', message: 'Siden finnes ikke.' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).render('error', { title: 'For stor fil', message: 'Filen er for stor (maks 25 MB).' });
    }
    console.error(err);
    res.status(500).render('error', { title: 'Feil', message: 'Noe gikk galt. Prøv igjen.' });
  });

  return app;
}

module.exports = { createApp };
