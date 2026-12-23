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
 * @param {ReturnType<import('./platform').openPlatform>} opts.platform  Organisasjoner, kontoer og økter
 * @param {ReturnType<import('./mailer').createMailer>} opts.mailer
 * @param {string} [opts.sessionSecret]
 * @param {string} [opts.baseUrl]  Offentlig adresse, brukes i lenker i e-post
 * @param {boolean} [opts.secureCookies]
 */
function createApp({ platform, mailer, sessionSecret, baseUrl, secureCookies = false }) {
  const app = express();
  app.locals.ctx = { platform, mailer, baseUrl, secureCookies };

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
  // Kalenderen som abonnement (Google, Outlook, telefon): /ics/<org>/<hemmelig nøkkel>.ics – uten innlogging
  app.get('/ics/:orgId/:token.ics', (req, res) => {
    const org = platform.org(Number(req.params.orgId));
    const db = org && org.status === 'aktiv' ? platform.orgDb(org.id) : null;
    const want = db ? getSetting(db, 'calendar_ics_token', '') : '';
    const got = String(req.params.token || '');
    if (!want || want.length !== got.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got))) return res.status(404).type('text/plain').send('Fant ikke kalenderen.');
    const { feedIcs, addDays } = require('./calendar');
    const now = helpers.today();
    const base = (baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.set('Cache-Control', 'private, max-age=900').type('text/calendar; charset=utf-8')
      .send(feedIcs(db, { name: getSetting(db, 'club_name', org.name), baseUrl: base, from: addDays(now, -60), to: addDays(now, 400) }));
  });
  // Antall uleste varsler for appmerket i iOS-appen. Nøkkelen gir bare antallet, ikke innhold,
  // og berører ikke innloggingen (så automatisk utlogging virker som før).
  app.get('/app/uleste/:orgId/:token', (req, res) => {
    const org = platform.org(Number(req.params.orgId));
    const db = org && org.status === 'aktiv' ? platform.orgDb(org.id) : null;
    const n = db ? require('./notifications').countForBadgeToken(db, req.params.token) : null;
    res.set('Cache-Control', 'no-store');
    if (n === null) return res.status(404).json({ error: 'ukjent' });
    res.json({ unread: n });
  });
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(express.json({ limit: '100kb' })); // passkeys

  app.use(session({
    store: new SqliteStore(platform.db),
    secret: sessionSecret || crypto.randomBytes(32).toString('hex'),
    name: 'styreapp.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: secureCookies, maxAge: security.IDLE_MS },
  }));
  // Automatisk utlogging etter en periode uten aktivitet (SESSION_IDLE_HOURS, standard 8 timer)
  app.use(security.idleTimeout);

  /*
   * Organisasjon for denne forespørselen. req.ctx.db er organisasjonens egen database.
   * Innlogget: organisasjonen brukeren har valgt (req.session.orgId).
   * Ikke innlogget: den eneste organisasjonen hvis det bare finnes én (for navn og logo på innloggingssiden).
   */
  app.use((req, res, next) => {
    req.user = null;
    req.account = null;
    let orgId = null;
    if (req.session.userId) {
      const acc = platform.account(req.session.userId);
      if (!acc) { delete req.session.userId; delete req.session.orgId; }
      else {
        req.account = acc;
        orgId = req.session.orgId || null;
        const o = orgId && platform.org(orgId);
        if (!o || o.status !== 'aktiv' || !platform.isMember(acc.id, orgId)) { orgId = null; delete req.session.orgId; }
      }
    } else if (req.session.pending2fa) {
      // Passordet er godtatt: vis organisasjonen (standardvalget) på neste steg
      const acc = platform.account(req.session.pending2fa.userId);
      if (acc) orgId = security.displayOrg(platform, acc);
    } else {
      const orgs = platform.orgs();
      if (orgs.length === 1) orgId = orgs[0].id;
    }
    const org = orgId ? platform.org(orgId) : null;
    const db = org ? platform.orgDb(org.id) : null;
    req.ctx = { platform, mailer, baseUrl, secureCookies, org, db, uploadDir: org ? platform.uploadDir(org.id) : null, files: org ? platform.files(org.id) : null };

    if (req.account && db) {
      const u = db.prepare('SELECT id, name, email, role, phone, active, member_id, last_seen FROM users WHERE id = ?').get(req.account.id);
      if (u && u.active) {
        u.totp_enabled = req.account.totp_enabled;
        u.secondFactor = platform.hasSecondFactor(req.account);
        u.platformAdmin = !!req.account.platform_admin;
        u.boardRoles = u.member_id
          ? db.prepare('SELECT role FROM member_roles WHERE member_id = ?').all(u.member_id).map((r) => r.role)
          : [];
        // Oppdater «sist sett» maks én gang i minuttet (brukes for «pålogget nå»)
        if (!u.last_seen || Date.now() - u.last_seen > 60 * 1000) {
          db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(Date.now(), u.id);
        }
        u.shooterId = u.member_id ? (db.prepare('SELECT shooter_id FROM members WHERE id = ?').get(u.member_id) || {}).shooter_id || null : null;
        req.user = u;
      } else {
        delete req.session.orgId;
        req.ctx = { ...req.ctx, org: null, db: null, uploadDir: null, files: null };
      }
    }
    const cdb = req.ctx.db;
    // DFS Skytter-ID brukes bare når organisasjonen har fått godkjent tilvalget «Skytterlag»
    req.ctx.useShooterId = !!(cdb && req.ctx.org && platform.hasAddon(req.ctx.org.id, 'skytterlag'));
    const myOrgs = req.account ? platform.accountOrgs(req.account.id) : [];
    Object.assign(res.locals, helpers, {
      currentUser: req.user,
      currentAccount: req.account,
      currentOrg: req.ctx.org,
      // Lagets navn og logo vises på innloggingssidene først når vi vet hvem brukeren er
      orgRevealed: !!(req.account || req.session.pending2fa),
      myOrgs,
      ORG_TYPES: platform.ORG_TYPES,
      useShooterId: req.ctx.useShooterId,
      // «Forening» fram til tilvalget «Skytterlag» er slått på
      orgWord: helpers.orgWords(req.ctx.useShooterId, cdb ? getSetting(cdb, 'org_noun', 'forening') : 'forening'),
      ROLE_LABELS: helpers.orgWords(req.ctx.useShooterId, cdb ? getSetting(cdb, 'org_noun', 'forening') : 'forening').roleLabels,
      orgNoun: cdb ? getSetting(cdb, 'org_noun', 'forening') : 'forening',
      ADDONS: platform.ADDONS,
      HIGHLIGHT_KINDS: require('./highlights').KINDS,
      DISCIPLINES: require('./member-stats').DISCIPLINES,
      guessDiscipline: require('./member-stats').guessDiscipline,
      canWrite: auth.canWrite(req.user),
      unreadNotifications: req.user && cdb ? require('./notifications').unreadCount(cdb, req.user.id) : 0,
      hasBoardRole: (...roles) => auth.hasBoardRole(req.user, ...roles),
      clubName: cdb ? getSetting(cdb, 'club_name', helpers.orgWords(req.ctx.useShooterId, getSetting(cdb, 'org_noun', 'forening')).Def) : 'StyreAppen',
      hasLogo: !!(cdb && getSetting(cdb, 'logo_file')),
      logoVersion: cdb ? getSetting(cdb, 'logo_file', '').slice(0, 8) : '',
      // Hovedorganisasjon (DFS, NVBF, Norges speiderforbund, NROF …) med egen logo i innkalling og protokoll
      parentOrg: cdb ? getSetting(cdb, 'parent_org_name', platform.PARENT_ORGS[req.ctx.org && req.ctx.org.org_type] || '') : '',
      hasParentLogo: !!(cdb && getSetting(cdb, 'parent_logo_file')),
      parentLogoVersion: cdb ? getSetting(cdb, 'parent_logo_file', '').slice(0, 8) : '',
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

  // Organisasjonens logo (offentlig, vises på innloggingssiden)
  app.get('/logo', (req, res) => {
    const { db, files } = req.ctx;
    const file = db && getSetting(db, 'logo_file');
    if (!file || !files.exists(file)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=300');
    res.type(getSetting(db, 'logo_mime', 'image/png')).send(files.read(file));
  });

  // Hovedorganisasjonens logo (lagret av laget selv)
  app.get('/logo/hovedorganisasjon', (req, res) => {
    const { db, files } = req.ctx;
    const file = db && getSetting(db, 'parent_logo_file');
    if (!file || !files.exists(file)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=300');
    res.type(getSetting(db, 'parent_logo_mime', 'image/png')).send(files.read(file));
  });

  // Sikkerhet, sikkerhetskopi og personvern (åpen side, også før innlogging)
  let securityHtml = null;
  app.get('/sikkerhet', (req, res) => {
    if (!securityHtml) {
      securityHtml = require('./markdown').render(fs.readFileSync(path.join(__dirname, '..', 'docs', 'sikkerhet-og-personvern.md'), 'utf8'));
    }
    res.render('security', { title: 'Sikkerhet og personvern', body: securityHtml });
  });

  // Første gangs oppsett: ingen organisasjoner => send til /oppsett
  app.use((req, res, next) => {
    if (!platform.db.prepare('SELECT 1 FROM accounts LIMIT 1').get() && !req.path.startsWith('/oppsett')) return res.redirect('/oppsett');
    next();
  });

  // Innlogget, men ingen organisasjon valgt: velg organisasjon først
  const NO_ORG_OK = /^\/(organisasjon|plattform|logg-ut|bekreft|sikkerhet|static\/|versjon)(\/|$)/;
  app.use((req, res, next) => {
    if (req.account && !req.user && !NO_ORG_OK.test(req.path)) {
      if (req.method !== 'GET') return res.redirect('/organisasjon');
      return res.redirect('/organisasjon');
    }
    next();
  });

  // Alle med skrivetilgang må ha tofaktor (kode fra app eller passkey): send til oppsett før noe annet
  const TWO_FACTOR_EXEMPT = /^\/(profil\/(tofaktor|passkey)|bekreft|logg-ut|static\/|logo|versjon|sikkerhet|organisasjon)/;
  app.use((req, res, next) => {
    if (req.user && auth.twoFactorRequired(req.user) && !req.user.secondFactor && !TWO_FACTOR_EXEMPT.test(req.path)) {
      if (req.method !== 'GET') return res.status(403).render('error', { title: 'Tofaktor kreves', message: 'Du må slå på tofaktorinnlogging (kode fra mobilappen eller passkey) før du kan gjøre endringer.' });
      return res.redirect('/profil/tofaktor');
    }
    next();
  });

  // Be innloggede brukere uten DFS Skytter-ID om å registrere den (kan utsettes til neste innlogging)
  const SHOOTER_ID_EXEMPT = /^\/(skytter-id|logg-ut|profil|bekreft|static\/|logo|versjon|sikkerhet|organisasjon|plattform|invitasjon\/)/;
  app.use((req, res, next) => {
    if (req.user && req.ctx.useShooterId && !req.user.shooterId && !req.session.skipShooterId && req.method === 'GET' && !SHOOTER_ID_EXEMPT.test(req.path)) {
      req.session.afterShooterId = req.originalUrl;
      return res.redirect('/skytter-id');
    }
    next();
  });

  // Valgkomiteen ser bare styret/utvalg, medlemmer og SkytterNorge (pluss egen profil)
  const VALG_ALLOWED = /^\/(styret\/?$|styret\/verv\/?$|stillinger\/valgkomite(\/|$)|arsdokumenter\/(\d+\/)?beretning(\/|$)|medlemmer(\/|$)|skytternorge(\/|$)|dokumenter\/\d+(\/last-ned)?$|profil|skytter-id|logg-ut|bekreft|static\/|logo|versjon|sikkerhet|organisasjon|invitasjon\/|glemt-passord|logg-inn|oppsett)/;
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
  app.use(require('./routes/passkeys'));
  app.use(require('./routes/orgs'));
  app.use(require('./routes/dashboard'));
  app.use('/dokumenter', require('./routes/documents'));
  app.use('/avtaler', require('./routes/agreements'));
  app.use('/notater', require('./routes/notes'));
  app.use('/frister', require('./routes/highlights'));
  app.use('/sok', require('./routes/search'));
  app.use('/okonomi', require('./routes/economy'));
  app.use('/kalender', require('./routes/calendar'));
  app.use('/moter', require('./routes/meetings')('styremote'));
  app.use('/arsmoter', require('./routes/meetings')('arsmote'));
  app.use('/arsdokumenter', require('./routes/yearly'));
  app.use('/arshjul', require('./routes/annual'));
  app.use('/oppgaver', require('./routes/tasks'));
  app.use('/varsler', require('./routes/notifications'));
  app.use('/meldinger', require('./routes/messages'));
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
