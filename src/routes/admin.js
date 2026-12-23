'use strict';
const { FISCAL_OPTIONS, fiscalStart } = require('../fiscal');
const express = require('express');
const { requireRecentAuth } = require('../security');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');
const { setSetting, getSetting, logActivity } = require('../db');
const { requireLogin, requireRole, verifyCsrf } = require('../auth');
const { str, int, ORG_NOUNS } = require('../helpers');
const { sendBackup } = require('../backup');
const { buildReadable } = require('../readable-export');
const { beretningBlocks } = require('./yearly');
const { currentFiscalYear } = require('../fiscal');
const appVersion = require('../version');

const accounting = require('../accounting');
const router = express.Router();
router.use(requireLogin, requireRole('admin'));

router.get('/', (req, res) => {
  const { db, mailer } = req.ctx;
  const folders = db.prepare(`SELECT f.*, p.name AS parent_name, (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id) AS docs
                              FROM folders f LEFT JOIN folders p ON p.id = f.parent_id
                              WHERE f.parent_id IS NULL OR p.parent_id IS NULL
                              ORDER BY COALESCE(p.sort, f.sort), f.parent_id IS NOT NULL, f.sort, f.name`).all();
  const log = db.prepare(`SELECT a.*, u.name AS user_name FROM activity_log a LEFT JOIN users u ON u.id = a.user_id
                          ORDER BY a.id DESC LIMIT 100`).all();
  const lastBackup = getSetting(db, 'last_backup');
  const reminders = db.prepare('SELECT * FROM reminders ORDER BY sort, id').all();
  const workLogCategories = require('../work-log').categories(db);
  res.render('admin', { title: 'Administrasjon', accountingSystem: accounting.system(db), ACCOUNTING_SYSTEMS: accounting.SYSTEMS, folders, log, reminders, workLogCategories, lastBackup: lastBackup ? JSON.parse(lastBackup) : null, addons: req.ctx.platform.addons(req.ctx.org.id), ADDONS: req.ctx.platform.ADDONS, ADDON_STATUS: req.ctx.platform.ADDON_STATUS, addonApproval: req.ctx.platform.addonApproval, FISCAL_OPTIONS, fiscalStart: fiscalStart(db), smtp: mailer.configured, mailFrom: mailer.from });
});

// Innloggingslogg: forsøk for kontoer som er med i denne organisasjonen (siste 90 dager)
router.get('/innlogginger', (req, res) => {
  const { db, platform, org } = req.ctx;
  const ids = db.prepare('SELECT id, name FROM users').all();
  const names = new Map(ids.map((u) => [u.id, u.name]));
  const onlyFailed = req.query.vis === 'feil';
  const events = ids.length ? platform.db.prepare(`SELECT * FROM login_events
      WHERE account_id IN (${ids.map(() => '?').join(',')})
        AND (org_id IS NULL OR org_id = ?)
        AND at >= datetime('now', '-90 days') ${onlyFailed ? "AND result <> 'ok'" : ''}
      ORDER BY id DESC LIMIT 300`).all(...ids.map((u) => u.id), org.id) : [];
  const { describeAgent } = require('../security');
  res.render('admin-logins', {
    title: 'Innloggingslogg',
    onlyFailed,
    events: events.map((e) => ({ ...e, name: names.get(e.account_id) || 'Ukjent', device: describeAgent(e.user_agent || '') })),
    failed24h: events.filter((e) => e.result !== 'ok' && Date.parse(`${e.at}Z`) > Date.now() - 24 * 3600 * 1000).length,
  });
});

router.post('/innstillinger', (req, res) => {
  const { db } = req.ctx;
  const club = str(req.body.club);
  if (club) {
    setSetting(db, 'club_name', club);
    req.ctx.platform.renameOrg(req.ctx.org.id, club);
  }
  if (ORG_NOUNS[req.body.org_noun]) setSetting(db, 'org_noun', req.body.org_noun);
  if (FISCAL_OPTIONS[req.body.fiscal_start]) setSetting(db, 'fiscal_start_month', String(Number(req.body.fiscal_start)));
  if (req.body.accounting_system) accounting.setSystem(db, req.body.accounting_system, req.body.accounting_other);
  logActivity(db, req.user.id, 'innstillinger', club);
  req.flash('ok', 'Innstillingene er lagret.');
  res.redirect('/admin');
});

// Sikkerhetskopi: database (og vedlegg) som zip. POST + CSRF, slik at nedlasting ikke kan utløses av en lenke.
router.post('/sikkerhetskopi', requireRecentAuth, async (req, res, next) => {
  const { db, files } = req.ctx;
  const withUploads = req.body.vedlegg === '1';
  const readableOnly = req.body.type === 'lesbar';
  const wantReadable = readableOnly || req.body.lesbar === '1';
  const clubName = res.locals.clubName;
  // Årsberetninger: årene som har avsnitt fra valgkomité/ungdomsleder/revisor, pluss inneværende regnskapsår
  const years = [...new Set([currentFiscalYear(db), ...db.prepare('SELECT DISTINCT year FROM report_sections').all().map((r) => r.year)])].sort((a, b) => b - a);
  const readable = wantReadable ? () => buildReadable(db, files, { clubName, version: appVersion.label, beretningBlocks, years, parentName: res.locals.parentOrg }) : null;
  try {
    const r = await sendBackup(res, { db, files, clubName, version: appVersion.label, withUploads, readable, readableOnly });
    const what = readableOnly ? 'lesbar kopi' : `${withUploads ? 'database og vedlegg' : 'bare database'}${wantReadable ? ' + lesbar kopi' : ''}`;
    setSetting(db, 'last_backup', JSON.stringify({ at: new Date().toISOString(), by: req.user.name, withUploads, what, bytes: r.bytes }));
    logActivity(db, req.user.id, 'sikkerhetskopi', what);
  } catch (err) {
    if (res.headersSent) { res.destroy(err); return; }
    if (err.status === 413) { req.flash('error', err.message); return res.redirect('/admin'); }
    next(err);
  }
});

// ---- Tilvalg: organisasjonen velger, plattformadministrator godkjenner ------------
router.post('/tilvalg/:key', async (req, res, next) => {
  try {
    const { platform, mailer, org, db } = req.ctx;
    const addon = platform.ADDONS[req.params.key];
    if (!addon) return res.redirect('/admin#tilvalg');
    const before = (platform.addons(org.id)[req.params.key] || {}).status;
    if (req.body.action === 'av') {
      // Tilvalget gjelder hele organisasjonen: vis advarsel og krev bekreftelse før det slås av
      if (before === 'godkjent' && req.body.bekreft !== '1') {
        return res.render('addon-off', { title: `Slå av ${addon.name}?`, key: req.params.key, addon });
      }
      if (before === 'godkjent' || before === 'sokt') {
        platform.decideAddon(org.id, req.params.key, false, req.user.id);
        platform.audit(req.user.id, 'tilvalg-slått-av', `${org.name}: ${addon.name}`);
        logActivity(db, req.user.id, 'tilvalg', `Slo av tilvalget ${addon.name}`);
        req.flash('warn', `Tilvalget «${addon.name}» er slått av for hele organisasjonen. Funksjonene for skytterlag er utilgjengelige til tilvalget slås på igjen. Data som er registrert, beholdes.`);
      }
      return res.redirect('/admin#tilvalg');
    }
    const status = platform.requestAddon(org.id, req.params.key, req.user.id);
    if (status === 'godkjent' && before !== 'godkjent') {
      platform.audit(req.user.id, 'tilvalg-slått-på', `${org.name}: ${addon.name}`);
      logActivity(db, req.user.id, 'tilvalg', `Slo på tilvalget ${addon.name}`);
      req.flash('ok', `Tilvalget «${addon.name}» er tatt i bruk.`);
    }
    if (status === 'sokt' && before !== 'sokt') {
      platform.audit(req.user.id, 'tilvalg-søkt', `${org.name}: ${addon.name}`);
      logActivity(db, req.user.id, 'tilvalg', `Søkte om tilvalget ${addon.name}`);
      // Varsle plattformadministratorene
      const admins = platform.db.prepare('SELECT email, name FROM accounts WHERE platform_admin = 1').all();
      const base = req.ctx.baseUrl || `${req.protocol}://${req.get('host')}`;
      for (const a of admins) {
        try {
          await mailer.send({ to: a.email, subject: `StyreAppen: ${org.name} søker om tilvalget ${addon.name}`,
            text: `Hei ${a.name}!\n\n${req.user.name} i ${org.name} har valgt tilvalget «${addon.name}».\n\nGodkjenn eller avslå under Plattform:\n${base}/plattform#tilvalg` });
        } catch { /* vises uansett under Plattform */ }
      }
      req.flash('ok', `Tilvalget «${addon.name}» er valgt. Det tas i bruk når plattformadministrator har godkjent det.`);
    }
    res.redirect('/admin#tilvalg');
  } catch (e) { next(e); }
});

const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

/** Lagrer eller fjerner et logobilde. prefix: 'logo' (egen) eller 'parent_logo' (hovedorganisasjonen). Returnerer feilmelding eller null. */
function storeLogo(req, prefix) {
  const { db } = req.ctx;
  const old = getSetting(db, `${prefix}_file`);
  if (req.body.remove === '1') {
    setSetting(db, `${prefix}_file`, null);
  } else {
    if (!req.file || !LOGO_TYPES.includes(req.file.mimetype)) return 'Velg et bilde i formatet PNG, JPG, WebP eller GIF.';
    const name = `${prefix.replace('_', '-')}-${crypto.randomBytes(8).toString('hex')}`;
    req.ctx.files.write(name, req.file.buffer);
    setSetting(db, `${prefix}_file`, name);
    setSetting(db, `${prefix}_mime`, req.file.mimetype);
  }
  if (old) req.ctx.files.remove(old);
  return null;
}

router.post('/logo', logoUpload.single('logo'), verifyCsrf, (req, res) => {
  const err = storeLogo(req, 'logo');
  if (err) { req.flash('error', err); return res.redirect('/admin'); }
  logActivity(req.ctx.db, req.user.id, 'logo-endret', null);
  req.flash('ok', req.body.remove === '1' ? 'Logoen er fjernet.' : 'Logoen er lagret.');
  res.redirect('/admin');
});

/** Hovedorganisasjonen: navn og logo som vises i innkalling og protokoll. */
router.post('/hovedorganisasjon', logoUpload.single('logo'), verifyCsrf, (req, res) => {
  const { db } = req.ctx;
  setSetting(db, 'parent_org_name', str(req.body.parent_name) || '');
  if (req.file || req.body.remove === '1') {
    const err = storeLogo(req, 'parent_logo');
    if (err) { req.flash('error', err); return res.redirect('/admin#hovedorganisasjon'); }
  }
  logActivity(db, req.user.id, 'hovedorganisasjon-endret', str(req.body.parent_name));
  req.flash('ok', 'Hovedorganisasjonen er lagret.');
  res.redirect('/admin#hovedorganisasjon');
});

router.post('/mapper', (req, res) => {
  const { db } = req.ctx;
  const name = str(req.body.name);
  const parentId = int(req.body.parent_id);
  if (name && !db.prepare('SELECT 1 FROM folders WHERE name = ? AND parent_id IS ?').get(name, parentId)) {
    const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM folders WHERE parent_id IS ?').get(parentId).n;
    db.prepare('INSERT INTO folders (name, parent_id, sort) VALUES (?, ?, ?)').run(name, parentId, sort);
  }
  res.redirect('/admin#mapper');
});

router.post('/mapper/:id', (req, res) => {
  const { db } = req.ctx;
  const name = str(req.body.name);
  if (name) {
    try {
      db.prepare('UPDATE folders SET name = ?, sort = ? WHERE id = ?').run(name, int(req.body.sort) ?? 0, int(req.params.id));
    } catch { req.flash('error', 'Navnet er allerede i bruk.'); }
  }
  res.redirect('/admin#mapper');
});

router.post('/mapper/:id/slett', (req, res) => {
  const { db } = req.ctx;
  const f = db.prepare('SELECT * FROM folders WHERE id = ?').get(int(req.params.id));
  if (f && f.key) { req.flash('error', 'Systemmapper kan ikke slettes.'); return res.redirect('/admin#mapper'); }
  if (f && db.prepare('SELECT 1 FROM folders WHERE parent_id = ?').get(f.id)) { req.flash('error', 'Mappen har undermapper. Slett dem først.'); return res.redirect('/admin#mapper'); }
  // Dokumenter i mappen blir liggende uten mappe (ON DELETE SET NULL)
  if (f) db.prepare('DELETE FROM folders WHERE id = ?').run(f.id);
  res.redirect('/admin#mapper');
});

module.exports = router;
