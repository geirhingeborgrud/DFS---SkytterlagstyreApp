'use strict';
const express = require('express');
const { requireRecentAuth } = require('../security');
const multer = require('multer');
const { tx, logActivity } = require('../db');
const { requireLogin, requireRole, verifyCsrf } = require('../auth');
const { str, int, asArray, BOARD_ROLES, fullName, today } = require('../helpers');
const { membersFromAny, toIsoDate } = require('../csv');
const { getSetting, setSetting } = require('../db');
const memberStats = require('../member-stats');

const DEFAULT_MITTDFS_MEMBERS_URL = 'https://mittdfs.no/hovedside/vkskl/medlemmer/';

const router = express.Router();
// Medlemsregisteret inneholder personopplysninger – kun for styret
// Alle innloggede (også revisor) kan lese; endringer krever tillitsvalgt eller mer
router.use(requireLogin, (req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? next() : requireRole('styre')(req, res, next)));

// Skytterlag (tilvalget «Skytterlag»): medlemsregisteret hentes i sin helhet fra MittDFS.
// Da kan medlemmer ikke legges til eller endres her, og kontingent registreres bare ved import.
const fromMittDfs = (req) => !!req.ctx.useShooterId;
function notInMittDfsOrgs(req, res, next) {
  if (!fromMittDfs(req)) return next();
  req.flash('warn', 'Medlemmer og kontingent hentes fra MittDFS. Endre i MittDFS og importer på nytt.');
  res.redirect('/medlemmer');
}

const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

const FIELDS = ['shooter_id', 'first_name', 'last_name', 'birth_date', 'email', 'phone', 'address', 'postal_code', 'city', 'class', 'notes'];

function fromBody(body) {
  const m = {};
  for (const f of FIELDS) m[f] = str(body[f]);
  m.birth_date = toIsoDate(m.birth_date) || m.birth_date;
  return m;
}

function setRoles(db, memberId, roles) {
  db.prepare('DELETE FROM member_roles WHERE member_id = ?').run(memberId);
  for (const r of roles) if (BOARD_ROLES[r]) db.prepare('INSERT INTO member_roles (member_id, role) VALUES (?, ?)').run(memberId, r);
}

router.get('/', (req, res) => {
  const { db } = req.ctx;
  const q = str(req.query.q);
  const showInactive = req.query.alle === '1';
  let sql = `SELECT m.*, GROUP_CONCAT(r.role) AS roles FROM members m LEFT JOIN member_roles r ON r.member_id = m.id WHERE 1=1`;
  const params = [];
  if (!showInactive) sql += ' AND m.active = 1';
  if (q) {
    sql += ` AND (m.first_name || ' ' || m.last_name LIKE ? OR m.shooter_id LIKE ? OR m.email LIKE ?)`;
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += ' GROUP BY m.id ORDER BY m.last_name, m.first_name';
  const members = db.prepare(sql).all(...params).map((m) => ({ ...m, roles: m.roles ? m.roles.split(',') : [] }));
  const paid = memberStats.paidYears(db);
  for (const m of members) m.paidYears = paid.has(m.id) ? [...paid.get(m.id)].sort((a, b) => b - a) : [];
  res.render('members/list', { title: 'Medlemmer', members, q, showInactive, now: today(), curYear: Number(today().slice(0, 4)) });
});

router.get('/oversikt', (req, res) => {
  res.render('members/overview', { title: 'Medlemsoversikt', stats: memberStats.stats(req.ctx.db) });
});

router.get('/stevner', (req, res) => {
  res.render('members/competitions', { title: 'Stevnedeltakelse', cs: memberStats.competitionStats(req.ctx.db) });
});

/** Merk flere medlemmer som betalt for et år (fra medlemslisten). */
router.post('/betalt', notInMittDfsOrgs, (req, res) => {
  const { db } = req.ctx;
  const year = int(req.body.year);
  const cur = Number(today().slice(0, 4));
  const ids = asArray(req.body.ids).map(int).filter(Boolean);
  if (!year || year < cur - 1 || year > cur || !ids.length) { req.flash('error', 'Velg medlemmer og år.'); return res.redirect('/medlemmer'); }
  tx(db, () => { for (const id of ids) if (db.prepare('SELECT 1 FROM members WHERE id = ?').get(id)) memberStats.setPaid(db, id, year, true); });
  logActivity(db, req.user.id, 'kontingent-betalt', `${ids.length} medlemmer for ${year}`);
  req.flash('ok', `${ids.length} ${ids.length === 1 ? 'medlem' : 'medlemmer'} merket som betalt for ${year}.`);
  res.redirect(req.body.back === 'oversikt' ? '/medlemmer/oversikt' : '/medlemmer');
});

router.get('/ny', requireRole('styre'), notInMittDfsOrgs, (req, res) => {
  res.render('members/form', { title: 'Nytt medlem', member: { active: 1 }, roles: [] });
});

router.post('/ny', notInMittDfsOrgs, (req, res) => {
  const { db } = req.ctx;
  const m = fromBody(req.body);
  if (!req.ctx.useShooterId) m.shooter_id = null; // Skytter-ID bare med tilvalget «Skytterlag»
  if (!m.first_name || !m.last_name) {
    return res.status(400).render('members/form', { title: 'Nytt medlem', member: m, roles: asArray(req.body.roles), error: 'Fornavn og etternavn må fylles ut.' });
  }
  if (m.shooter_id && db.prepare('SELECT 1 FROM members WHERE shooter_id = ?').get(m.shooter_id)) {
    return res.status(400).render('members/form', { title: 'Nytt medlem', member: m, roles: asArray(req.body.roles), error: 'Skytter-ID er allerede registrert.' });
  }
  const id = tx(db, () => {
    const r = db.prepare(`INSERT INTO members (${FIELDS.join(', ')}) VALUES (${FIELDS.map(() => '?').join(', ')})`).run(...FIELDS.map((f) => m[f]));
    if (req.user.role === 'admin') setRoles(db, r.lastInsertRowid, asArray(req.body.roles));
    return r.lastInsertRowid;
  });
  logActivity(db, req.user.id, 'medlem-opprettet', fullName(m));
  req.flash('ok', `${fullName(m)} er lagt til.`);
  res.redirect(`/medlemmer/${id}`);
});

router.get('/import', requireRole('styre'), (req, res) => {
  res.render('members/import', { title: 'Importer medlemmer', mittdfsUrl: getSetting(req.ctx.db, 'mittdfs_members_url', DEFAULT_MITTDFS_MEMBERS_URL) });
});

router.post('/import/lenke', (req, res) => {
  const u = String(req.body.url || '').trim();
  if (/^https:\/\/(www\.)?mittdfs\.no\//i.test(u)) setSetting(req.ctx.db, 'mittdfs_members_url', u);
  else req.flash('error', 'Lenken må være til mittdfs.no.');
  res.redirect('/medlemmer/import');
});

router.post('/import', csvUpload.single('file'), verifyCsrf, (req, res) => {
  const { db } = req.ctx;
  const pasted = String(req.body.text || '').trim();
  if (!req.file && !pasted) { req.flash('error', 'Last opp en fil eller lim inn medlemslisten.'); return res.redirect('/medlemmer/import'); }
  const { members, unknownHeaders } = membersFromAny(req.file && req.file.size ? req.file.buffer : Buffer.from(pasted, 'utf8'));
  if (!members.length) {
    req.flash('error', 'Fant ingen medlemmer. Sjekk at tabellen har kolonnenavn som «Fornavn», «Etternavn», «Skytter-ID», «E-post» (ta med overskriftsraden når du kopierer).');
    return res.redirect('/medlemmer/import');
  }
  const result = { created: 0, updated: 0 };
  const deactivateMissing = req.body.deactivate === '1';
  const seen = new Set();
  const onlyPaid = req.body.only_paid === '1';
  const markPaid = (id, v, yearCol) => {
    const y = memberStats.paidYear(v, today(), yearCol);
    if (y) { memberStats.setPaid(db, id, y, true, { source: 'import' }); result.paid = (result.paid || 0) + 1; }
  };
  tx(db, () => {
    for (const m of members) {
      if (!req.ctx.useShooterId) m.shooter_id = null; // Skytter-ID bare med tilvalget «Skytterlag»
      let existing = null;
      if (m.shooter_id) existing = db.prepare('SELECT * FROM members WHERE shooter_id = ?').get(m.shooter_id);
      if (!existing) {
        existing = db.prepare(`SELECT * FROM members WHERE lower(first_name) = lower(?) AND lower(last_name) = lower(?)
                               AND (birth_date IS ? OR birth_date IS NULL OR ? IS NULL)`).get(m.first_name, m.last_name, m.birth_date, m.birth_date);
      }
      if (onlyPaid) {
        // Bare kontingent: medlemsdata endres ikke, og ingen nye medlemmer legges til
        if (existing) { markPaid(existing.id, m.paid, m.paid_year); result.updated++; } else result.notFound = (result.notFound || 0) + 1;
        continue;
      }
      if (existing) {
        // Oppdater kun felt som har verdi i importen
        const upd = FIELDS.filter((f) => f !== 'notes' && m[f] != null);
        db.prepare(`UPDATE members SET ${upd.map((f) => `${f} = ?`).join(', ')}, active = 1 WHERE id = ?`).run(...upd.map((f) => m[f]), existing.id);
        seen.add(existing.id);
        markPaid(existing.id, m.paid, m.paid_year);
        result.updated++;
      } else {
        const cols = FIELDS.filter((f) => f !== 'notes');
        const r = db.prepare(`INSERT INTO members (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((f) => m[f]));
        seen.add(Number(r.lastInsertRowid));
        markPaid(Number(r.lastInsertRowid), m.paid, m.paid_year);
        result.created++;
      }
    }
    if (deactivateMissing && !onlyPaid) {
      const all = db.prepare('SELECT id FROM members WHERE active = 1').all();
      for (const { id } of all) {
        // Medlemmer med verv eller brukerkonto deaktiveres ikke automatisk
        const protectedMember = db.prepare('SELECT 1 FROM member_roles WHERE member_id = ? UNION SELECT 1 FROM users WHERE member_id = ?').get(id, id);
        if (!seen.has(id) && !protectedMember) { db.prepare('UPDATE members SET active = 0 WHERE id = ?').run(id); result.deactivated = (result.deactivated || 0) + 1; }
      }
    }
  });
  logActivity(db, req.user.id, 'medlemsimport', JSON.stringify(result));
  let msg = onlyPaid ? `Kontingent hentet: ${result.paid || 0} betalinger registrert` : `Import fullført: ${result.created} nye, ${result.updated} oppdatert`;
  if (onlyPaid && result.notFound) msg += `, ${result.notFound} i listen fant ikke noe medlem (importer medlemslisten først)`;
  if (result.deactivated) msg += `, ${result.deactivated} satt som inaktive`;
  if (result.paid && !onlyPaid) msg += `, betalt kontingent registrert for ${result.paid}`;
  if (unknownHeaders.length) msg += `. Ignorerte kolonner: ${unknownHeaders.join(', ')}`;
  req.flash('ok', msg + '.');
  res.redirect(onlyPaid ? '/medlemmer/oversikt' : '/medlemmer');
});

router.get('/eksport.csv', requireRecentAuth, (req, res) => {
  const { db } = req.ctx;
  const rows = db.prepare('SELECT * FROM members WHERE active = 1 ORDER BY last_name, first_name').all();
  const esc = (v) => (v == null ? '' : /[";\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const cols = [['shooter_id', 'Skytter-ID'], ['first_name', 'Fornavn'], ['last_name', 'Etternavn'], ['birth_date', 'Fødselsdato'], ['email', 'E-post'], ['phone', 'Mobil'],
    ['address', 'Adresse'], ['postal_code', 'Postnr'], ['city', 'Poststed'], ['class', 'Klasse']].filter(([f]) => f !== 'shooter_id' || req.ctx.useShooterId);
  const lines = [cols.map((c) => c[1]).join(';'), ...rows.map((m) => cols.map(([f]) => esc(m[f])).join(';'))];
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="medlemmer.csv"');
  res.send('﻿' + lines.join('\r\n'));
});

router.get('/:id', (req, res) => {
  const { db } = req.ctx;
  const member = db.prepare('SELECT * FROM members WHERE id = ?').get(int(req.params.id));
  if (!member) return res.status(404).render('error', { title: 'Ikke funnet', message: 'Medlemmet finnes ikke.' });
  const roles = db.prepare('SELECT role FROM member_roles WHERE member_id = ?').all(member.id).map((r) => r.role);
  const purchases = db.prepare(`SELECT t.*, a.name AS ammo_name, a.unit FROM ammo_transactions t JOIN ammo_types a ON a.id = t.ammo_type_id
                                WHERE t.member_id = ? ORDER BY t.date DESC`).all(member.id);
  const loans = db.prepare(`SELECT l.*, w.manufacturer, w.model, w.serial_number FROM loans l JOIN weapons w ON w.id = l.weapon_id
                            WHERE l.member_id = ? ORDER BY l.from_date DESC`).all(member.id);
  const competitions = db.prepare(`SELECT c.*, p.class AS p_class, p.result FROM competitions c JOIN competition_participants p ON p.competition_id = c.id
                                   WHERE p.member_id = ? ORDER BY c.date DESC`).all(member.id);
  const courses = db.prepare(`SELECT c.*, p.status FROM courses c JOIN course_participants p ON p.course_id = c.id
                              WHERE p.member_id = ? ORDER BY c.date DESC`).all(member.id);
  const user = db.prepare('SELECT id, role, last_seen FROM users WHERE member_id = ?').get(member.id);
  const committees = db.prepare(`SELECT c.id, c.name, cm.role FROM committee_members cm JOIN committees c ON c.id = cm.committee_id
                                 WHERE cm.member_id = ? ORDER BY c.name`).all(member.id);
  // Valgkomiteen skal ikke se våpen- og ammoregisteret
  const valg = req.user.role === 'valg';
  const payments = db.prepare('SELECT * FROM member_payments WHERE member_id = ? ORDER BY year DESC').all(member.id);
  res.render('members/show', { title: fullName(member), member, roles, payments, curYear: Number(today().slice(0, 4)), purchases: valg ? [] : purchases, loans: valg ? [] : loans, competitions, courses, committees, linkedUser: user });
});

router.post('/:id/betalt', (req, res, next) => (fromMittDfs(req) ? res.redirect(`/medlemmer/${int(req.params.id)}`) : next()), (req, res) => {
  const { db } = req.ctx;
  const member = db.prepare('SELECT id FROM members WHERE id = ?').get(int(req.params.id));
  const year = int(req.body.year);
  const cur = Number(today().slice(0, 4));
  if (!member || !year || year < cur - 5 || year > cur + 1) return res.redirect('/medlemmer');
  memberStats.setPaid(db, member.id, year, req.body.paid === '1');
  res.redirect(`/medlemmer/${member.id}#kontingent`);
});

router.post('/:id', (req, res) => {
  const { db } = req.ctx;
  const existing = db.prepare('SELECT * FROM members WHERE id = ?').get(int(req.params.id));
  if (!existing) return res.redirect('/medlemmer');
  if (fromMittDfs(req)) {
    // Opplysningene kommer fra MittDFS. Her lagres bare det som er appens eget: notater og verv.
    tx(db, () => {
      db.prepare('UPDATE members SET notes = ? WHERE id = ?').run(str(req.body.notes), existing.id);
      if (req.user.role === 'admin' && req.body.roles_submitted === '1') setRoles(db, existing.id, asArray(req.body.roles));
    });
    logActivity(db, req.user.id, 'medlem-endret', fullName(existing));
    req.flash('ok', 'Lagret.');
    return res.redirect(`/medlemmer/${existing.id}`);
  }
  const m = fromBody(req.body);
  if (!req.ctx.useShooterId) m.shooter_id = existing.shooter_id; // uten tilvalget skjules feltet, men verdien beholdes
  if (!m.first_name || !m.last_name) { req.flash('error', 'Fornavn og etternavn må fylles ut.'); return res.redirect(`/medlemmer/${existing.id}`); }
  if (m.shooter_id && db.prepare('SELECT 1 FROM members WHERE shooter_id = ? AND id != ?').get(m.shooter_id, existing.id)) {
    req.flash('error', 'Skytter-ID er allerede registrert på et annet medlem.'); return res.redirect(`/medlemmer/${existing.id}`);
  }
  tx(db, () => {
    db.prepare(`UPDATE members SET ${FIELDS.map((f) => `${f} = ?`).join(', ')}, active = ? WHERE id = ?`)
      .run(...FIELDS.map((f) => m[f]), req.body.active === '1' ? 1 : 0, existing.id);
    // Verv styrer tilganger (f.eks. våpenansvarlig) – kun administrator kan endre dem
    if (req.user.role === 'admin' && req.body.roles_submitted === '1') setRoles(db, existing.id, asArray(req.body.roles));
  });
  logActivity(db, req.user.id, 'medlem-endret', fullName(m));
  req.flash('ok', 'Medlemmet er lagret.');
  res.redirect(`/medlemmer/${existing.id}`);
});

module.exports = router;
