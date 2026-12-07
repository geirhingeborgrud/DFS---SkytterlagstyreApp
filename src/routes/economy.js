'use strict';
/**
 * Økonomi (/okonomi): saldo på bankkontoer og fond, resultat, balanse og ubetalte fakturaer.
 * Alle i styret og revisor kan se. Kasserer, styreleder og administrator fører inn tall og kobler til Tripletex.
 */
const express = require('express');
const { requireLogin, requireBoardRole } = require('../auth');
const { requireRecentAuth } = require('../security');
const { logActivity } = require('../db');
const { str, int, today } = require('../helpers');
const economy = require('../economy');
const tripletex = require('../tripletex');
const accounting = require('../accounting');

const router = express.Router();
router.use(requireLogin);
const canEdit = requireBoardRole('kasserer', 'styreleder');
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** «12 345,50», «-1 200» eller «12345.5» → tall. Tomt → null. */
function amount(v) {
  const s = String(v ?? '').replace(/[\s ]|kr/gi, '').replace(/−/g, '-');
  if (!s) return null;
  const norm = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

router.get('/', (req, res) => {
  const { db } = req.ctx;
  res.render('economy', { title: 'Økonomi', o: economy.overview(db), kr: economy.kr, now: today(), tt: tripletex.status(db) });
});

router.get('/rediger', canEdit, (req, res) => {
  const { db } = req.ctx;
  res.render('economy-edit', { title: 'Før inn økonomitall', o: economy.overview(db), kr: economy.kr, now: today(), tt: tripletex.status(db),
    invoices: db.prepare("SELECT * FROM econ_invoices WHERE source = 'manuell' ORDER BY paid_at IS NOT NULL, due_date, id").all() });
});

router.post('/kontoer', canEdit, (req, res) => {
  const { db } = req.ctx;
  for (const a of db.prepare('SELECT * FROM econ_accounts').all()) {
    const k = `a${a.id}_`;
    if (req.body[`${k}delete`] === '1') { db.prepare('DELETE FROM econ_accounts WHERE id = ?').run(a.id); continue; }
    const bal = amount(req.body[`${k}balance`]);
    const date = DATE.test(req.body[`${k}date`] || '') ? req.body[`${k}date`] : a.balance_date;
    const changed = bal !== a.balance;
    db.prepare('UPDATE econ_accounts SET name = ?, kind = ?, ledger_number = ?, balance = ?, balance_date = ?, source = ?, sort = ? WHERE id = ?')
      .run(str(req.body[`${k}name`]) || a.name, req.body[`${k}kind`] === 'fond' ? 'fond' : 'bank', int(req.body[`${k}ledger`]) || null, bal,
        bal === null ? null : (changed && !DATE.test(req.body[`${k}date`] || '') ? today() : date), changed ? 'manuell' : a.source, int(req.body[`${k}sort`]) ?? a.sort, a.id);
  }
  const name = str(req.body.new_name);
  if (name) {
    const bal = amount(req.body.new_balance);
    db.prepare("INSERT INTO econ_accounts (name, kind, ledger_number, balance, balance_date, sort) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 10 FROM econ_accounts))")
      .run(name, req.body.new_kind === 'fond' ? 'fond' : 'bank', int(req.body.new_ledger) || null, bal, bal === null ? null : (DATE.test(req.body.new_date || '') ? req.body.new_date : today()));
  }
  logActivity(db, req.user.id, 'okonomi-kontoer', 'Saldo og kontoer oppdatert');
  req.flash('ok', 'Kontoene er lagret.');
  res.redirect('/okonomi/rediger#kontoer');
});

router.post('/tall', canEdit, (req, res) => {
  const { db } = req.ctx;
  const f = (k) => amount(req.body[k]);
  const income = f('income'); const costs = f('costs');
  const assets = f('assets'); const liabilities = f('liabilities');
  economy.saveSummary(db, {
    asOf: DATE.test(req.body.as_of || '') ? req.body.as_of : today(), source: 'manuell',
    income, costs, result: income !== null && costs !== null ? income - costs : f('result'),
    assets, liabilities, equity: assets !== null && liabilities !== null ? assets - liabilities : null,
    prev: f('prev_result') !== null ? { result: f('prev_result') } : null,
    budget: f('budget_result') !== null ? { result: f('budget_result') } : null,
  });
  logActivity(db, req.user.id, 'okonomi-tall', 'Resultat og balanse oppdatert');
  req.flash('ok', 'Resultat og balanse er lagret.');
  res.redirect('/okonomi/rediger#tall');
});

router.post('/fakturaer', canEdit, (req, res) => {
  const { db } = req.ctx;
  const a = amount(req.body.amount);
  if (a === null || !(req.body.direction === 'inn' || req.body.direction === 'ut')) { req.flash('error', 'Velg inngående eller utgående, og skriv beløpet.'); return res.redirect('/okonomi/rediger#fakturaer'); }
  db.prepare('INSERT INTO econ_invoices (direction, party, number, description, amount, invoice_date, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.body.direction, str(req.body.party), str(req.body.number), str(req.body.description), a,
      DATE.test(req.body.invoice_date || '') ? req.body.invoice_date : null, DATE.test(req.body.due_date || '') ? req.body.due_date : null);
  req.flash('ok', 'Fakturaen er lagt til.');
  res.redirect('/okonomi/rediger#fakturaer');
});

router.post('/fakturaer/:id/betalt', canEdit, (req, res) => {
  req.ctx.db.prepare("UPDATE econ_invoices SET paid_at = CASE WHEN paid_at IS NULL THEN date('now') ELSE NULL END WHERE id = ? AND source = 'manuell'").run(int(req.params.id));
  res.redirect('/okonomi/rediger#fakturaer');
});

router.post('/fakturaer/:id/slett', canEdit, (req, res) => {
  req.ctx.db.prepare("DELETE FROM econ_invoices WHERE id = ? AND source = 'manuell'").run(int(req.params.id));
  res.redirect('/okonomi/rediger#fakturaer');
});

// ---- Tripletex -------------------------------------------------------------------------

router.post('/tripletex', canEdit, requireRecentAuth, async (req, res) => {
  const { db, platform, org } = req.ctx;
  const token = str(req.body.employee_token);
  if (!token) { req.flash('error', 'Lim inn employee token fra Tripletex.'); return res.redirect('/okonomi/rediger#tripletex'); }
  tripletex.setEmployeeToken(db, platform.dataKey(org.id), token);
  accounting.setSystem(db, 'tripletex');
  logActivity(db, req.user.id, 'tripletex-koblet', 'Employee token lagret');
  const r = await tripletex.sync(db, platform.dataKey(org.id));
  req.flash(r.ok ? 'ok' : 'warn', r.ok ? 'Koblet til Tripletex, og tallene er hentet.' : `Nøkkelen er lagret, men tallene kunne ikke hentes: ${r.error}`);
  res.redirect('/okonomi/rediger#tripletex');
});

router.post('/tripletex/hent', canEdit, async (req, res) => {
  const { db, platform, org } = req.ctx;
  const r = await tripletex.sync(db, platform.dataKey(org.id));
  req.flash(r.ok ? 'ok' : 'warn', r.ok ? 'Tallene er hentet fra Tripletex.' : `Kunne ikke hente fra Tripletex: ${r.error}`);
  res.redirect(req.body.back === 'okonomi' ? '/okonomi' : '/okonomi/rediger#tripletex');
});

router.post('/tripletex/koble-fra', canEdit, (req, res) => {
  const { db, platform, org } = req.ctx;
  tripletex.setEmployeeToken(db, platform.dataKey(org.id), '');
  logActivity(db, req.user.id, 'tripletex-frakoblet', '');
  req.flash('ok', 'Tripletex er koblet fra. Tallene som er hentet, står til dere endrer dem.');
  res.redirect('/okonomi/rediger#tripletex');
});

module.exports = router;
module.exports.amount = amount;
