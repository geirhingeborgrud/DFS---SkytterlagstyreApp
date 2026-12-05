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

router.get('/plattform', requireAccount, requirePlatformAdmin, (req, res) => {
  const { platform } = req.ctx;
  const orgs = platform.orgs({ all: true }).map((o) => ({
    ...o,
    users: platform.db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE org_id = ?').get(o.id).n,
  }));
  res.render('orgs/platform', { title: 'Plattform', orgs, values: {}, inviteLink: req.session.platformInvite || null });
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
      const orgs = platform.orgs({ all: true }).map((o) => ({ ...o, users: platform.db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE org_id = ?').get(o.id).n }));
      return res.status(400).render('orgs/platform', { title: 'Plattform', orgs, values, error, inviteLink: null });
    }
    const orgId = platform.createOrg({ name: values.name, orgType: values.org_type });
    const { accountId } = platform.addMember(orgId, { name: values.admin_name, email: values.admin_email, role: 'admin' });
    const acc = platform.account(accountId);
    const odb = platform.orgDb(orgId);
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
  platform.db.prepare('UPDATE orgs SET name = ?, org_type = ?, status = ? WHERE id = ?').run(name, orgType, status, o.id);
  const odb = platform.orgDb(o.id);
  odb.prepare("INSERT INTO settings (key, value) VALUES ('club_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
  req.flash('ok', status === 'avsluttet' ? `${name} er avsluttet. Ingen kan logge inn der lenger.` : `${name} er lagret.`);
  res.redirect('/plattform');
});

module.exports = router;
module.exports.requirePlatformAdmin = requirePlatformAdmin;
module.exports.requireLogin = auth.requireLogin;
