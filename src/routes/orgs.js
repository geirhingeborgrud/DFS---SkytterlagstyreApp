'use strict';
/**
 * Organisasjoner:
 *  - /organisasjon            velg (eller bytt) organisasjon når kontoen er med i flere styrer
 *  - /plattform               plattformadministrator oppretter organisasjoner og gir første administrator tilgang
 *
 * Plattformadministrator ser bare navn, type og antall brukere, ikke innholdet i organisasjonene.
 */
const express = require('express');
const { requireRecentAuth } = require('../security');
const { logActivity } = require('../db');
const auth = require('../auth');
const { str, int } = require('../helpers');
const { issueInvite, baseUrl } = require('./auth');
const serverBackup = require('../server-backup');
const { sendBackup } = require('../backup');
const { buildReadable } = require('../readable-export');
const appVersion = require('../version');

const router = express.Router();

function requireAccount(req, res, next) {
  if (req.account) return next();
  req.session.returnTo = req.originalUrl;
  return res.redirect('/logg-inn');
}

function requirePlatformAdmin(req, res, next) {
  if (req.account && req.account.platform_admin) {
    // Plattformadministrator må alltid ha tofaktor
    if (!req.account.totp_enabled) {
      req.flash('warn', 'Slå på tofaktorinnlogging før du administrerer plattformen.');
      return res.redirect(req.user ? '/profil/tofaktor' : '/organisasjon');
    }
    return next();
  }
  return res.status(403).render('error', { title: 'Ingen tilgang', message: 'Dette krever plattformadministrator.' });
}

router.get('/organisasjon', requireAccount, (req, res) => {
  const orgs = req.ctx.platform.accountOrgs(req.account.id);
  res.render('orgs/choose', { title: 'Velg organisasjon', orgs });
});

router.post('/organisasjon/:id', requireAccount, (req, res) => {
  const { platform } = req.ctx;
  const id = int(req.params.id);
  const org = platform.accountOrgs(req.account.id).find((o) => o.id === id);
  if (!org) return res.redirect('/organisasjon');
  req.session.orgId = org.id;
  platform.db.prepare('UPDATE accounts SET last_org_id = ? WHERE id = ?').run(org.id, req.account.id);
  platform.syncUser(org.id, req.account.id);
  logActivity(platform.orgDb(org.id), req.account.id, 'innlogging', 'valgte organisasjon');
  delete req.session.skipShooterId;
  const next = req.session.afterOrg && req.session.afterOrg.startsWith('/') && !req.session.afterOrg.startsWith('//') ? req.session.afterOrg : '/';
  delete req.session.afterOrg;
  res.redirect(next);
});

// ---- Plattformadministrator ------------------------------------------------------

function platformOrgs(platform) {
  return platform.orgs({ all: true }).map((o) => ({
    ...o,
    users: platform.db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE org_id = ?').get(o.id).n,
    backups: serverBackup.listBackups(platform.backupDir, o.id),
    addons: platform.addons(o.id),
  }));
}

router.get('/plattform', requireAccount, requirePlatformAdmin, (req, res) => {
  const { platform } = req.ctx;
  const log = platform.db.prepare(`SELECT l.*, a.name AS account_name FROM platform_log l LEFT JOIN accounts a ON a.id = l.account_id
                                   ORDER BY l.id DESC LIMIT 30`).all();
  res.render('orgs/platform', { title: 'Plattform', orgs: platformOrgs(platform), log, values: {}, inviteLink: req.session.platformInvite || null, addonApproval: platform.addonApproval });
  delete req.session.platformInvite;
});

router.post('/plattform/organisasjoner', requireAccount, requirePlatformAdmin, requireRecentAuth, async (req, res, next) => {
  try {
    const { platform, mailer } = req.ctx;
    const values = { name: str(req.body.name), org_type: str(req.body.org_type), admin_name: str(req.body.admin_name), admin_email: str(req.body.admin_email) };
    let error = null;
    if (!values.name) error = 'Skriv navnet på organisasjonen.';
    else if (!platform.ORG_TYPES[values.org_type]) error = 'Velg type organisasjon.';
    else if (!values.admin_name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.admin_email || '')) error = 'Oppgi navn og gyldig e-post for organisasjonens første administrator.';
    if (error) {
      return res.status(400).render('orgs/platform', { title: 'Plattform', orgs: platformOrgs(platform), log: [], values, error, inviteLink: null });
    }
    const orgId = platform.createOrg({ name: values.name, orgType: values.org_type });
    // Type skytterlag = tilvalget «Skytterlag» er slått på
    if (values.org_type === 'skytterlag') platform.decideAddon(orgId, 'skytterlag', true, req.account.id);
    const { accountId } = platform.addMember(orgId, { name: values.admin_name, email: values.admin_email, role: 'admin' });
    const acc = platform.account(accountId);
    const odb = platform.orgDb(orgId);
    platform.audit(req.account.id, 'organisasjon-opprettet', `${values.name} (${values.org_type})`);
    logActivity(odb, null, 'oppsett', `Organisasjonen ${values.name} er opprettet av plattformadministrator ${req.account.name}`);
    let link;
    let text;
    if (acc.password_hash) {
      link = `${baseUrl(req)}/logg-inn`;
      text = `Hei ${acc.name}!\n\nDu er administrator for ${values.name} i StyreAppen.\n\nLogg inn med kontoen du har fra før, og velg ${values.name}:\n${link}`;
    } else {
      link = `${baseUrl(req)}/invitasjon/${issueInvite(platform, accountId, orgId)}`;
      text = `Hei ${acc.name}!\n\nDu er administrator for ${values.name} i StyreAppen.\n\nVelg passord her (lenken er gyldig i 7 dager):\n${link}`;
    }
    let sent = false;
    try { sent = (await mailer.send({ to: acc.email, subject: `StyreAppen: ${values.name} er opprettet`, text })).status === 'sendt'; } catch { /* lenken vises under */ }
    req.session.platformInvite = { name: acc.name, org: values.name, link, sent };
    req.flash('ok', `${values.name} er opprettet, og ${acc.name} er administrator.`);
    res.redirect('/plattform');
  } catch (e) { next(e); }
});

router.post('/plattform/organisasjoner/:id', requireAccount, requirePlatformAdmin, requireRecentAuth, (req, res) => {
  const { platform } = req.ctx;
  const o = platform.org(int(req.params.id));
  if (!o) return res.redirect('/plattform');
  const status = req.body.status === 'avsluttet' ? 'avsluttet' : 'aktiv';
  const name = str(req.body.name) || o.name;
  const orgType = platform.ORG_TYPES[req.body.org_type] ? req.body.org_type : o.org_type;
  platform.db.prepare("UPDATE orgs SET name = ?, org_type = ?, status = ?, closed_at = CASE WHEN ? = 'avsluttet' THEN COALESCE(closed_at, datetime('now')) ELSE NULL END WHERE id = ?")
    .run(name, orgType, status, status, o.id);
  // Typen skytterlag følger tilvalget «Skytterlag»
  if (orgType !== o.org_type && (orgType === 'skytterlag' || o.org_type === 'skytterlag')) {
    platform.decideAddon(o.id, 'skytterlag', orgType === 'skytterlag', req.account.id);
    if (orgType !== 'skytterlag') platform.db.prepare('UPDATE orgs SET org_type = ? WHERE id = ?').run(orgType, o.id);
  }
  if (status !== o.status) platform.audit(req.account.id, status === 'avsluttet' ? 'organisasjon-avsluttet' : 'organisasjon-gjenåpnet', name);
  const odb = platform.orgDb(o.id);
  odb.prepare("INSERT INTO settings (key, value) VALUES ('club_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
  req.flash('ok', status === 'avsluttet' ? `${name} er avsluttet. Ingen kan logge inn der lenger.` : `${name} er lagret.`);
  res.redirect('/plattform');
});

// ---- Tilvalg: godkjenn, avslå eller slå av ------------------------------------------

router.post('/plattform/organisasjoner/:id/tilvalg/:key', requireAccount, requirePlatformAdmin, requireRecentAuth, (req, res) => {
  const { platform } = req.ctx;
  const o = platform.org(int(req.params.id));
  const addon = platform.ADDONS[req.params.key];
  if (!o || !addon) return res.redirect('/plattform');
  const approve = req.body.decision === 'godkjenn';
  platform.decideAddon(o.id, req.params.key, approve, req.account.id);
  platform.audit(req.account.id, approve ? 'tilvalg-godkjent' : 'tilvalg-avslått', `${o.name}: ${addon.name}`);
  logActivity(platform.orgDb(o.id), null, 'tilvalg', `${addon.name} ${approve ? 'godkjent' : 'avslått/slått av'} av plattformadministrator ${req.account.name}`);
  req.flash('ok', approve ? `${addon.name} er godkjent for ${o.name}.` : `${addon.name} er ikke lenger i bruk for ${o.name}.`);
  res.redirect('/plattform#tilvalg');
});

// ---- Sikkerhetskopi, gjenoppretting, eksport og sletting ------------------------------

function loadOrg(req, res) {
  const o = req.ctx.platform.org(int(req.params.id));
  if (!o) { res.redirect('/plattform'); return null; }
  return o;
}

/** Krever at navnet på organisasjonen er skrevet inn, som bekreftelse på at det er riktig organisasjon. */
function confirmedName(req, o) {
  return String(req.body.confirm || '').trim().toLowerCase() === o.name.trim().toLowerCase();
}

router.post('/plattform/organisasjoner/:id/kopi', requireAccount, requirePlatformAdmin, requireRecentAuth, async (req, res, next) => {
  try {
    const o = loadOrg(req, res); if (!o) return;
    const { platform } = req.ctx;
    const file = await serverBackup.backupOrg(platform, o.id, platform.backupDir);
    platform.audit(req.account.id, 'sikkerhetskopi', `${o.name}: ${require('node:path').basename(file)}`);
    req.flash('ok', `Ny sikkerhetskopi av ${o.name} er tatt.`);
    res.redirect('/plattform');
  } catch (e) { next(e); }
});

router.post('/plattform/organisasjoner/:id/gjenopprett', requireAccount, requirePlatformAdmin, requireRecentAuth, async (req, res, next) => {
  try {
    const o = loadOrg(req, res); if (!o) return;
    const { platform } = req.ctx;
    if (!confirmedName(req, o)) { req.flash('error', `Skriv navnet «${o.name}» for å bekrefte gjenopprettingen.`); return res.redirect('/plattform'); }
    const r = await serverBackup.restoreOrg(platform, o.id, platform.backupDir, String(req.body.file || ''));
    platform.audit(req.account.id, 'gjenopprettet', `${o.name} fra ${req.body.file} (kopi før: ${r.safety})`);
    logActivity(platform.orgDb(o.id), null, 'gjenopprettet', `Fra sikkerhetskopi ${req.body.file} av plattformadministrator ${req.account.name}`);
    req.flash('ok', `${o.name} er gjenopprettet fra ${req.body.file} (${r.uploads} vedlegg). Tilstanden før er lagret som ${r.safety}.`);
    res.redirect('/plattform');
  } catch (e) {
    req.flash('error', `Gjenopprettingen mislyktes: ${e.message}`);
    res.redirect('/plattform');
  }
});

// Full eksport til organisasjonen (f.eks. når den slutter): database, vedlegg og lesbar kopi, ukryptert
router.post('/plattform/organisasjoner/:id/eksport', requireAccount, requirePlatformAdmin, requireRecentAuth, async (req, res, next) => {
  const o = loadOrg(req, res); if (!o) return;
  const { platform } = req.ctx;
  const db = platform.orgDb(o.id);
  const files = platform.files(o.id);
  const { beretningBlocks } = require('./yearly');
  const { currentFiscalYear } = require('../fiscal');
  const years = [...new Set([currentFiscalYear(db), ...db.prepare('SELECT DISTINCT year FROM report_sections').all().map((r) => r.year)])].sort((a, b) => b - a);
  try {
    platform.audit(req.account.id, 'eksport', o.name);
    logActivity(db, null, 'eksport', `Full eksport tatt av plattformadministrator ${req.account.name}`);
    await sendBackup(res, {
      db, files, clubName: o.name, version: appVersion.label, withUploads: true,
      readable: () => buildReadable(db, files, { clubName: o.name, version: appVersion.label, beretningBlocks, years, parentName: platform.PARENT_ORGS[o.org_type] || '' }),
    });
  } catch (err) {
    if (res.headersSent) { res.destroy(err); return; }
    next(err);
  }
});

router.post('/plattform/organisasjoner/:id/slett', requireAccount, requirePlatformAdmin, requireRecentAuth, (req, res) => {
  const o = loadOrg(req, res); if (!o) return;
  const { platform } = req.ctx;
  if (o.status !== 'avsluttet') { req.flash('error', 'Avslutt organisasjonen først, og gi den en full eksport, før den slettes.'); return res.redirect('/plattform'); }
  if (!confirmedName(req, o)) { req.flash('error', `Skriv navnet «${o.name}» for å bekrefte slettingen.`); return res.redirect('/plattform'); }
  try {
    const r = serverBackup.deleteOrg(platform, o.id, platform.backupDir);
    platform.audit(req.account.id, 'organisasjon-slettet', `${r.name}: ${r.members} medlemskap, ${r.accounts} kontoer slettet, sikkerhetskopier slettet`);
    req.flash('ok', `${r.name} er slettet med alle data og sikkerhetskopier. ${r.accounts} kontoer som ikke var med i andre organisasjoner, er også slettet.`);
  } catch (e) {
    req.flash('error', `Slettingen mislyktes: ${e.message}`);
  }
  res.redirect('/plattform');
});

module.exports = router;
module.exports.requirePlatformAdmin = requirePlatformAdmin;
module.exports.requireLogin = auth.requireLogin;
