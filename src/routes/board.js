'use strict';
const express = require('express');
const multer = require('multer');
const { logActivity, tx } = require('../db');
const auth = require('../auth');
const { requireLogin, requireRole, verifyCsrf } = auth;
const { str, int, asArray, BOARD_CORE, BOARD_ROLES, ROLE_LABELS, fullName } = require('../helpers');
const security = require('../security');
const { parseVerv, matchMember, readUpload } = require('../verv-import');
const { issueInvite, baseUrl } = require('./auth');

const router = express.Router();
router.use(requireLogin);

const ROLES = ['admin', 'styre', 'les', 'valg'];

/** Styremedlemmer (medlemmer med styreverv), med verv og ev. tilknyttet bruker. */
function boardMembers(db) {
  const rows = db.prepare(`SELECT m.*, GROUP_CONCAT(r.role) AS roles, u.id AS user_id, u.last_seen
                           FROM members m JOIN member_roles r ON r.member_id = m.id
                           LEFT JOIN users u ON u.member_id = m.id AND u.active = 1
                           WHERE m.active = 1
                           GROUP BY m.id`).all();
  const order = (roles) => Math.min(...roles.map((r) => (BOARD_CORE.includes(r) ? BOARD_CORE.indexOf(r) : 99)));
  return rows
    .map((m) => ({ ...m, roles: m.roles.split(',').sort((a, b) => order([a]) - order([b])) }))
    .sort((a, b) => order(a.roles) - order(b.roles) || fullName(a).localeCompare(fullName(b), 'nb'));
}

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const board = boardMembers(db);
  const { platform } = req.ctx;
  const users = db.prepare(`SELECT u.id, u.name, u.email, u.phone, u.role, u.active, u.last_seen, u.member_id
                            FROM users u ORDER BY u.active DESC, u.name`).all()
    .map((u) => {
      const a = platform.account(u.id) || {};
      return {
        ...u,
        has_password: !!a.password_hash,
        totp_enabled: a.totp_enabled || 0,
        passkeys: a.id ? platform.passkeyCount(a.id) : 0,
        locked: security.isLocked(a),
        otherOrgs: platform.membershipCount(u.id) - 1,
      };
    });
  const linkedIds = new Set(users.map((u) => u.member_id).filter(Boolean));
  const members = db.prepare('SELECT id, first_name, last_name, email FROM members WHERE active = 1 ORDER BY last_name, first_name').all();
  const unlinkedBoard = board.filter((m) => !linkedIds.has(m.id));
  res.render('board', { title: 'Styret', board, users, members, unlinkedBoard, committees: committeeList(db), inviteLink: req.session.inviteLink || null });
  delete req.session.inviteLink;
});

function committeeList(db) {
  return db.prepare('SELECT * FROM committees ORDER BY sort, name').all().map((c) => ({
    ...c,
    members: db.prepare(`SELECT cm.role, m.id, m.first_name, m.last_name, m.email, m.phone FROM committee_members cm
                         JOIN members m ON m.id = cm.member_id WHERE cm.committee_id = ?
                         ORDER BY cm.role != 'Leder', m.last_name, m.first_name`).all(c.id),
  }));
}

function ensureCommittee(db, name) {
  const existing = db.prepare('SELECT id FROM committees WHERE name = ?').get(name);
  if (existing) return existing.id;
  const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM committees').get().n;
  return Number(db.prepare('INSERT INTO committees (name, sort) VALUES (?, ?)').run(name, sort).lastInsertRowid);
}

// ---- Utvalg -------------------------------------------------------------------

// ---- Vervhistorikk og statistikk over styremedlemmer ----
const history = require('../board-history');

router.get('/verv', (req, res) => {
  const { db } = req.ctx;
  const members = db.prepare('SELECT id, first_name, last_name, active FROM members ORDER BY active DESC, last_name, first_name').all();
  res.render('board-history', { title: 'Verv gjennom årene', st: history.stats(db), terms: history.terms(db).reverse(), members });
});

const yearOk = (v) => (/^\d{4}$/.test(String(v || '').trim()) && Number(v) >= 1900 && Number(v) <= 2100 ? Number(v) : null);

router.post('/verv', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const role = BOARD_ROLES[req.body.role] ? req.body.role : null;
  const from = yearOk(req.body.from_year); const to = yearOk(req.body.to_year);
  const memberId = int(req.body.member_id) || null;
  const name = str(req.body.name);
  if (!role || !from || !to || to < from || (!memberId && !name)) {
    req.flash('error', 'Velg person (eller skriv navnet), verv, og fra og til år.');
    return res.redirect('/styret/verv#legg-til');
  }
  const m = memberId ? db.prepare('SELECT first_name, last_name FROM members WHERE id = ?').get(memberId) : null;
  db.prepare("INSERT INTO role_terms (member_id, name, role, from_date, to_date, source, note) VALUES (?, ?, ?, ?, ?, 'manuell', ?)")
    .run(m ? memberId : null, m ? `${m.first_name} ${m.last_name}` : name, role, `${from}-01-01`, `${to}-12-31`, str(req.body.note));
  logActivity(db, req.user.id, 'verv-historikk', `${m ? fullName(m) : name}: ${BOARD_ROLES[role]} ${from}–${to}`);
  req.flash('ok', 'Vervet er lagt til i historikken.');
  res.redirect('/styret/verv#legg-til');
});

router.post('/verv/:id', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const t = /^\d+$/.test(req.params.id) && db.prepare('SELECT * FROM role_terms WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.redirect('/styret/verv');
  if (req.body.action === 'slett') {
    if (!t.to_date) { req.flash('error', 'Vervet er aktivt. Fjern vervet på medlemmet først.'); return res.redirect('/styret/verv#historikk'); }
    db.prepare('DELETE FROM role_terms WHERE id = ?').run(t.id);
    req.flash('ok', 'Slettet fra historikken.');
    return res.redirect('/styret/verv#historikk');
  }
  const from = yearOk(req.body.from_year);
  const to = t.to_date ? yearOk(req.body.to_year) : null; // aktive verv har ingen sluttdato
  if (!from || (t.to_date && (!to || to < from))) { req.flash('error', 'Skriv gyldige årstall.'); return res.redirect('/styret/verv#historikk'); }
  const fromDate = Number(String(t.from_date || '').slice(0, 4)) === from ? t.from_date : `${from}-01-01`;
  const toDate = t.to_date ? (Number(t.to_date.slice(0, 4)) === to ? t.to_date : `${to}-12-31`) : null;
  db.prepare('UPDATE role_terms SET from_date = ?, to_date = ? WHERE id = ?').run(fromDate, toDate, t.id);
  req.flash('ok', 'Lagret.');
  res.redirect('/styret/verv#historikk');
});

router.post('/utvalg', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const name = str(req.body.name);
  if (name) ensureCommittee(db, name);
  res.redirect('/styret#utvalg');
});

router.post('/utvalg/:id', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const c = db.prepare('SELECT * FROM committees WHERE id = ?').get(int(req.params.id));
  if (!c) return res.redirect('/styret#utvalg');
  if (req.body.delete === '1') {
    db.prepare('DELETE FROM committees WHERE id = ?').run(c.id);
    logActivity(db, req.user.id, 'utvalg-slettet', c.name);
  } else if (str(req.body.member_id)) {
    const mid = int(req.body.member_id);
    if (db.prepare('SELECT 1 FROM members WHERE id = ?').get(mid)) {
      db.prepare(`INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, ?)
                  ON CONFLICT(committee_id, member_id) DO UPDATE SET role = excluded.role`).run(c.id, mid, str(req.body.role) || 'Medlem');
    }
  } else if (str(req.body.remove_member)) {
    db.prepare('DELETE FROM committee_members WHERE committee_id = ? AND member_id = ?').run(c.id, int(req.body.remove_member));
  } else if (str(req.body.name)) {
    try { db.prepare('UPDATE committees SET name = ?, description = ? WHERE id = ?').run(str(req.body.name), str(req.body.description), c.id); }
    catch { req.flash('error', 'Et utvalg med det navnet finnes allerede.'); }
  }
  res.redirect('/styret#utvalg');
});

// ---- Les inn verv fra MittDFS -------------------------------------------------

const textUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

router.get('/importer-verv', requireRole('admin'), (req, res) => {
  res.render('verv-import', { title: 'Les inn styre og utvalg fra MittDFS', text: '', rows: null });
});

/** Steg 1: tolk innlimt tekst eller fil og vis forhåndsvisning med forslag til medlem og verv. */
router.post('/importer-verv', requireRole('admin'), textUpload.single('file'), verifyCsrf, (req, res) => {
  const { db } = req.ctx;
  const text = req.file ? readUpload(req.file.buffer) : String(req.body.text || '');
  const parsed = parseVerv(text);
  if (!parsed.length) {
    return res.status(400).render('verv-import', { title: 'Les inn styre og utvalg fra MittDFS', text, rows: null, error: 'Fant ingen navn med verv i teksten. Se eksemplene under.' });
  }
  const rows = parsed.map((r) => {
    const m = matchMember(db, r);
    return { ...r, memberId: m.member ? m.member.id : null, how: m.how || null, ambiguous: m.ambiguous || 0 };
  });
  req.session.vervImport = rows;
  const members = db.prepare('SELECT id, first_name, last_name, shooter_id FROM members WHERE active = 1 ORDER BY last_name, first_name').all();
  res.render('verv-import', { title: 'Les inn styre og utvalg fra MittDFS', text, rows, members });
});

/** Steg 2: lagre verv og utvalgsmedlemskap for radene som er valgt. */
router.post('/importer-verv/lagre', requireRole('admin'), (req, res) => {
  const { db } = req.ctx;
  const rows = req.session.vervImport;
  if (!Array.isArray(rows)) { req.flash('error', 'Forhåndsvisningen er utløpt. Lim inn teksten på nytt.'); return res.redirect('/styret/importer-verv'); }
  const chosen = asArray(req.body.include).map(Number);
  const pick = req.body.member || {};
  const replace = req.body.replace === '1';
  const result = { roles: 0, committees: 0, skipped: 0 };
  tx(db, () => {
    const selected = rows.map((r, i) => ({ ...r, memberId: int(pick[i]) || null, include: chosen.includes(i) }))
      .filter((r) => r.include && r.memberId && db.prepare('SELECT 1 FROM members WHERE id = ?').get(r.memberId));
    result.skipped = rows.length - selected.length;
    if (replace) {
      // Erstatt alle styreverv og medlemskap i utvalgene som finnes i innlesingen
      db.prepare(`DELETE FROM member_roles WHERE role IN (${Object.keys(BOARD_ROLES).map(() => '?').join(',')})`).run(...Object.keys(BOARD_ROLES));
      for (const name of new Set(selected.filter((r) => r.committee).map((r) => r.committee))) {
        const c = db.prepare('SELECT id FROM committees WHERE name = ?').get(name);
        if (c) db.prepare('DELETE FROM committee_members WHERE committee_id = ?').run(c.id);
      }
    }
    for (const r of selected) {
      if (r.boardRole && BOARD_ROLES[r.boardRole]) {
        result.roles += db.prepare('INSERT OR IGNORE INTO member_roles (member_id, role) VALUES (?, ?)').run(r.memberId, r.boardRole).changes;
        if (r.shooterId && req.ctx.useShooterId) db.prepare('UPDATE members SET shooter_id = COALESCE(shooter_id, ?) WHERE id = ? AND NOT EXISTS (SELECT 1 FROM members WHERE shooter_id = ?)').run(r.shooterId, r.memberId, r.shooterId);
      } else if (r.committee) {
        const cid = ensureCommittee(db, r.committee);
        db.prepare(`INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, ?)
                    ON CONFLICT(committee_id, member_id) DO UPDATE SET role = excluded.role`).run(cid, r.memberId, r.committeeRole || 'Medlem');
        result.committees++;
      }
    }
  });
  delete req.session.vervImport;
  logActivity(db, req.user.id, 'verv-importert', JSON.stringify(result));
  req.flash('ok', `Lest inn: ${result.roles} styreverv og ${result.committees} plasser i utvalg${result.skipped ? ` (${result.skipped} rader hoppet over)` : ''}.${replace ? ' Tidligere verv ble erstattet.' : ''}`);
  res.redirect('/styret');
});

async function sendInvite(req, res, user) {
  const { platform, mailer, org } = req.ctx;
  const acc = platform.account(user.id);
  let link;
  let text;
  if (acc && acc.password_hash) {
    // Personen har allerede konto (f.eks. fra et annet styre): bare fortell at tilgangen er gitt
    link = `${baseUrl(req)}/logg-inn`;
    text = `Hei ${user.name}!\n\n${req.user.name} har gitt deg tilgang til StyreAppen for ${res.locals.clubName}.\n\nLogg inn som vanlig med kontoen du har fra før:\n${link}\n\nEr du med i flere styrer, velger du organisasjon etter innlogging.\n\nMed vennlig hilsen\n${res.locals.clubName}`;
  } else {
    const token = issueInvite(platform, user.id, org.id);
    link = `${baseUrl(req)}/invitasjon/${token}`;
    text = `Hei ${user.name}!\n\n${req.user.name} har gitt deg tilgang til StyreAppen for ${res.locals.clubName}.\n\nVelg passord her (lenken er gyldig i 7 dager):\n${link}\n\nMed vennlig hilsen\n${res.locals.clubName}`;
  }
  let sent = false;
  try {
    const r = await mailer.send({ to: user.email, subject: `Invitasjon til StyreAppen for ${res.locals.clubName}`, text });
    sent = r.status === 'sendt';
  } catch (e) {
    console.error('Invitasjon feilet:', e.message);
  }
  // Vis alltid lenken til admin, slik at den kan deles manuelt ved behov
  req.session.inviteLink = { name: user.name, link, sent };
}

/** Gi innloggingstilgang – enten fra et medlem i registeret eller med navn/e-post direkte. */
router.post('/brukere', requireRole('admin'), security.requireRecentAuth, async (req, res, next) => {
  try {
    const { db, platform, org } = req.ctx;
    const member = int(req.body.member_id) ? db.prepare('SELECT * FROM members WHERE id = ?').get(int(req.body.member_id)) : null;
    const name = str(req.body.name) || (member && fullName(member));
    const email = str(req.body.email) || (member && member.email);
    const role = ROLES.includes(req.body.role) ? req.body.role : 'styre';
    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      req.flash('error', 'Oppgi navn og gyldig e-postadresse (eller velg et medlem som har e-post registrert).');
      return res.redirect('/styret');
    }
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
      req.flash('error', 'Det finnes allerede en bruker med denne e-postadressen.'); return res.redirect('/styret');
    }
    if (member && db.prepare('SELECT 1 FROM users WHERE member_id = ?').get(member.id)) {
      req.flash('error', 'Dette medlemmet har allerede en bruker.'); return res.redirect('/styret');
    }
    const { accountId } = platform.addMember(org.id, { name, email, role, phone: member ? member.phone : null, memberId: member ? member.id : null });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(accountId);
    await sendInvite(req, res, user);
    logActivity(db, req.user.id, 'bruker-opprettet', `${user.name} (${role})`);
    req.flash('ok', `${user.name} har fått tilgang.`);
    res.redirect('/styret');
  } catch (e) { next(e); }
});

router.post('/brukere/:id/inviter', requireRole('admin'), async (req, res, next) => {
  try {
    const user = req.ctx.db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(int(req.params.id));
    if (!user) return res.redirect('/styret');
    await sendInvite(req, res, user);
    res.redirect('/styret');
  } catch (e) { next(e); }
});

router.post('/brukere/:id', requireRole('admin'), security.requireRecentAuth, (req, res) => {
  const { db, platform, org } = req.ctx;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(int(req.params.id));
  if (!user) return res.redirect('/styret');
  const acc = platform.account(user.id);
  const role = ROLES.includes(req.body.role) ? req.body.role : user.role;
  const active = req.body.active === '1' ? 1 : 0;
  // Hindre at siste aktive administrator mister rettighetene
  if (user.role === 'admin' && (role !== 'admin' || !active)) {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
    if (admins <= 1) { req.flash('error', 'Laget må ha minst én aktiv administrator.'); return res.redirect('/styret'); }
  }
  const name = str(req.body.name) || user.name;
  const email = str(req.body.email) || user.email;
  const accountChange = name !== acc.name || email.toLowerCase() !== acc.email.toLowerCase();
  // Navn og e-post hører til kontoen. Er personen også med i andre organisasjoner, kan bare personen selv endre dem.
  if (accountChange && platform.membershipCount(user.id) > 1) {
    req.flash('error', `${user.name} er også med i andre organisasjoner. Navn og e-post endres av personen selv under «Min profil».`);
    return res.redirect('/styret');
  }
  if (email.toLowerCase() !== acc.email.toLowerCase() && platform.accountByEmail(email)) {
    req.flash('error', 'E-postadressen er i bruk av en annen bruker.'); return res.redirect('/styret');
  }
  const memberId = int(req.body.member_id);
  if (memberId && db.prepare('SELECT 1 FROM users WHERE member_id = ? AND id != ?').get(memberId, user.id)) {
    req.flash('error', 'Medlemmet er allerede koblet til en annen bruker.'); return res.redirect('/styret');
  }
  if (accountChange) {
    platform.db.prepare('UPDATE accounts SET name = ?, email = ? WHERE id = ?').run(name, email, user.id);
    platform.syncUser(org.id, user.id);
  }
  db.prepare('UPDATE users SET phone = ?, role = ?, active = ?, member_id = ? WHERE id = ?')
    .run(str(req.body.phone), role, active, memberId, user.id);
  if (!active) security.endSessions(req, user.id, null, org.id);
  logActivity(db, req.user.id, 'bruker-endret', `${user.name}: ${role}${active ? '' : ', deaktivert'}`);
  // Varsle brukeren om endret tilgangsnivå (til gammel adresse hvis e-posten også ble endret)
  if (role !== user.role) {
    security.notifyUser(req, user, 'tilgangsnivået ditt er endret', [
      `${req.user.name} har endret tilgangsnivået ditt i StyreAppen for ${res.locals.clubName} fra «${res.locals.ROLE_LABELS[user.role]}» til «${res.locals.ROLE_LABELS[role]}».`,
      ...(auth.twoFactorRequired({ role }) && !platform.hasSecondFactor(acc) ? ['', 'Med dette tilgangsnivået må du slå på tofaktorinnlogging (kode fra mobilappen eller passkey) neste gang du logger inn.'] : []),
    ]);
  }
  if (email.toLowerCase() !== user.email.toLowerCase()) {
    security.notifyUser(req, user, 'e-postadressen din er endret', [`${req.user.name} har endret e-postadressen for innlogging fra ${user.email} til ${email}.`]);
  }
  if (user.active && !active) {
    security.notifyUser(req, user, 'tilgangen din er stengt', [`${req.user.name} har deaktivert brukeren din i StyreAppen for ${res.locals.clubName}.`]);
  }
  req.flash('ok', `${user.name} er oppdatert.`);
  res.redirect('/styret');
});

router.post('/brukere/:id/nullstill-tofaktor', requireRole('admin'), security.requireRecentAuth, (req, res) => {
  const { db, platform } = req.ctx;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(int(req.params.id));
  if (!user || user.id === req.user.id) return res.redirect('/styret');
  // Tofaktor hører til kontoen. Er personen med i flere organisasjoner, må plattformadministrator nullstille.
  if (platform.membershipCount(user.id) > 1 && !req.user.platformAdmin) {
    req.flash('error', `${user.name} er også med i andre organisasjoner. Be plattformadministrator om å nullstille tofaktor.`);
    return res.redirect('/styret');
  }
  // Mistet mobil betyr ofte at passkeyen på mobilen også er borte: begge nullstilles
  platform.db.prepare('UPDATE accounts SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, totp_recovery = NULL WHERE id = ?').run(user.id);
  platform.db.prepare('DELETE FROM passkeys WHERE account_id = ?').run(user.id);
  security.endSessions(req, user.id);
  logActivity(db, req.user.id, 'tofaktor-nullstilt', user.name);
  security.notifyUser(req, user, 'tofaktorinnlogging er nullstilt', [
    `${req.user.name} har nullstilt tofaktorinnloggingen din (f.eks. fordi du har fått ny mobil).`,
    'Passkeys på kontoen er også fjernet.',
    'Sett opp tofaktor på nytt under Min profil → Tofaktorinnlogging. Den gamle oppføringen i autentiseringsappen kan slettes.',
  ]);
  req.flash('ok', `Tofaktor er nullstilt for ${user.name}, og brukeren er logget ut.`);
  res.redirect('/styret');
});

router.post('/brukere/:id/las-opp', requireRole('admin'), (req, res) => {
  const { db, platform } = req.ctx;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(int(req.params.id));
  if (!user) return res.redirect('/styret');
  platform.db.prepare('UPDATE accounts SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(user.id);
  logActivity(db, req.user.id, 'konto-låst-opp', user.name);
  req.flash('ok', `Kontoen til ${user.name} er låst opp.`);
  res.redirect('/styret');
});

module.exports = router;
module.exports.boardMembers = boardMembers;
module.exports.committeeList = committeeList;
