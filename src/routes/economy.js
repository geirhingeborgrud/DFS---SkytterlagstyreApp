'use strict';
/**
 * Økonomi (/okonomi): saldo på bankkontoer og fond, resultat, balanse og ubetalte fakturaer.
 * Alle i styret og revisor kan se. Kasserer, styreleder og administrator fører inn tall og kobler til Tripletex.
 */
const express = require('express');
const { requireLogin, requireBoardRole } = require('../auth');
const { requireRecentAuth } = require('../security');
const { logActivity, tx } = require('../db');
const { str, int, today } = require('../helpers');
const economy = require('../economy');
const tripletex = require('../tripletex');
const accounting = require('../accounting');
const budget = require('../budget');
const { fiscalPeriod } = require('../fiscal');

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

// ---- Budsjett --------------------------------------------------------------------------
// Alle som ser økonomien, ser budsjettet. Kasserer, styreleder og administrator lager og endrer det.

const yearParam = (v) => (/^\d{4}$/.test(String(v)) ? Number(v) : null);

function budgetNav(db) {
  const cur = budget.currentYear(db);
  const ys = budget.years(db);
  const yearsShown = [...new Set([...ys.map((y) => y.year), cur])].sort((a, b) => b - a)
    .map((y) => ({ year: y, name: fiscalPeriod(db, y).name, exists: ys.some((x) => x.year === y) }));
  return { cur, yearsShown };
}

router.get('/budsjett', (req, res) => {
  const { db } = req.ctx;
  const cur = budget.currentYear(db);
  if (budget.get(db, cur)) return res.redirect(`/okonomi/budsjett/${cur}`);
  const latest = budget.years(db)[0];
  if (latest && latest.year > cur) return res.redirect(`/okonomi/budsjett/${latest.year}`);
  res.redirect(`/okonomi/budsjett/${cur}`);
});

router.get('/budsjett/:year', (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.params.year);
  if (!year) return res.redirect('/okonomi/budsjett');
  const rep = budget.report(db, year);
  const period = fiscalPeriod(db, year);
  res.render('budget', {
    title: `Budsjett ${period.name}`, year, period, rep, kr: economy.kr, nav: budgetNav(db),
    prevExists: !!budget.get(db, year - 1), prevLedger: budget.hasLedger(db, fiscalPeriod(db, year - 1)),
    changes: rep ? budget.changes(db, rep.budget.id) : [], STATUS: budget.STATUS,
  });
});

router.post('/budsjett/ny', canEdit, (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.body.year);
  const cur = budget.currentYear(db);
  if (!year || year < cur - 5 || year > cur + 1) { req.flash('error', 'Velg et regnskapsår.'); return res.redirect('/okonomi/budsjett'); }
  const from = ['mal', 'kopi', 'regnskap'].includes(req.body.from) ? req.body.from : 'mal';
  budget.create(db, year, from);
  logActivity(db, req.user.id, 'budsjett-opprettet', `Budsjett ${fiscalPeriod(db, year).name} (${from})`);
  req.flash('ok', 'Budsjettet er laget. Juster postene og beløpene.');
  res.redirect(`/okonomi/budsjett/${year}/rediger`);
});

router.get('/budsjett/:year/rediger', canEdit, (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.params.year);
  const b = year && budget.get(db, year);
  if (!b) return res.redirect('/okonomi/budsjett');
  const ls = budget.lines(db, b.id);
  res.render('budget-edit', {
    title: `Rediger budsjett ${fiscalPeriod(db, year).name}`, year, period: fiscalPeriod(db, year), b, lines: ls,
    fromLedger: budget.hasLedger(db, fiscalPeriod(db, year)), overlaps: budget.overlaps(ls), KINDS: budget.KINDS, now: today(),
  });
});

router.post('/budsjett/:year', canEdit, (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.params.year);
  const b = year && budget.get(db, year);
  if (!b) return res.redirect('/okonomi/budsjett');
  const back = `/okonomi/budsjett/${year}/rediger`;
  const before = budget.lines(db, b.id);
  const errors = [];
  const acc = (v, name) => { const p = budget.parseAccounts(v); if (p.error) { errors.push(`${name}: ${p.error}`); return null; } return p.text || null; };
  const kind = (v) => (v === 'inntekt' ? 'inntekt' : 'kostnad');
  const ops = [];
  for (const l of before) {
    const k = `l${l.id}_`;
    if (req.body[`${k}delete`] === '1') { ops.push(() => db.prepare('DELETE FROM budget_lines WHERE id = ?').run(l.id)); continue; }
    const name = str(req.body[`${k}name`]) || l.name;
    const has = (f) => req.body[`${k}${f}`] !== undefined; // felt som ikke er med i skjemaet, beholdes
    const vals = [has('kind') ? kind(req.body[`${k}kind`]) : l.kind, name, has('accounts') ? acc(req.body[`${k}accounts`], name) : l.accounts,
      has('amount') ? amount(req.body[`${k}amount`]) ?? 0 : l.amount, has('actual') ? amount(req.body[`${k}actual`]) : l.actual_manual,
      has('note') ? str(req.body[`${k}note`]) || null : l.note, int(req.body[`${k}sort`]) ?? l.sort, l.id];
    ops.push(() => db.prepare('UPDATE budget_lines SET kind = ?, name = ?, accounts = ?, amount = ?, actual_manual = ?, note = ?, sort = ? WHERE id = ?').run(...vals));
  }
  for (const i of [0, 1, 2]) {
    const name = str(req.body[`new${i}_name`]);
    if (!name) continue;
    const vals = [b.id, kind(req.body[`new${i}_kind`]), name, acc(req.body[`new${i}_accounts`], name), amount(req.body[`new${i}_amount`]) ?? 0];
    ops.push(() => db.prepare("INSERT INTO budget_lines (budget_id, kind, name, accounts, amount, sort) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 10 FROM budget_lines WHERE budget_id = ? AND kind = ?))").run(...vals, b.id, vals[1]));
  }
  if (errors.length) { req.flash('error', errors.join(' ')); return res.redirect(back); }
  const status = req.body.status === 'vedtatt' ? 'vedtatt' : 'utkast';
  const approved = status === 'vedtatt' ? (DATE.test(req.body.approved_on || '') ? req.body.approved_on : b.approved_on || today()) : null;
  const asOf = DATE.test(req.body.actual_as_of || '') ? req.body.actual_as_of : b.actual_as_of;
  tx(db, () => {
    ops.forEach((op) => op());
    db.prepare("UPDATE budgets SET status = ?, approved_on = ?, actual_as_of = ?, note = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, approved, asOf || null, str(req.body.note) || null, b.id);
    budget.logChanges(db, b, req.user.id, before, budget.lines(db, b.id));
    if (b.status !== status) {
      db.prepare('INSERT INTO budget_changes (budget_id, user_id, text) VALUES (?, ?, ?)').run(b.id, req.user.id,
        status === 'vedtatt' ? `Markert som vedtatt ${approved.split('-').reverse().join('.')}` : 'Satt tilbake til utkast');
    }
  });
  logActivity(db, req.user.id, 'budsjett-endret', `Budsjett ${fiscalPeriod(db, year).name}`);
  req.flash('ok', 'Budsjettet er lagret.');
  res.redirect(req.body.done === '1' ? `/okonomi/budsjett/${year}` : back);
});

router.post('/budsjett/:year/slett', canEdit, requireRecentAuth, (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.params.year);
  const b = year && budget.get(db, year);
  if (!b) return res.redirect('/okonomi/budsjett');
  db.prepare('DELETE FROM budgets WHERE id = ?').run(b.id);
  logActivity(db, req.user.id, 'budsjett-slettet', `Budsjett ${fiscalPeriod(db, year).name}`);
  req.flash('ok', 'Budsjettet er slettet.');
  res.redirect('/okonomi/budsjett');
});

router.get('/budsjett/:year/post/:id', (req, res) => {
  const { db } = req.ctx;
  const year = yearParam(req.params.year);
  if (!year || !/^\d+$/.test(req.params.id)) return res.redirect('/okonomi/budsjett');
  const d = budget.lineDetail(db, year, Number(req.params.id));
  if (!d) return res.redirect(`/okonomi/budsjett/${year}`);
  res.render('budget-line', { title: d.line.name, year, d, kr: economy.kr, chart: chartSvg(d) });
});

/** Linjediagram (SVG) for én post: regnskap akkumulert, budsjettet jevnt fordelt, og i fjor. */
function chartSvg(d) {
  const W = 640; const H = 260; const L = 56; const R = 100; const T = 16; const B = 28;
  const vals = [d.line.amount || 0, ...(d.cum || []).filter((v) => v != null), ...(d.prevCum || [])].map(Math.abs);
  const max = Math.max(1, ...vals) * 1.08;
  const step = niceStep(max / 3);
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + ((W - L - R) * (i + 1)) / 12;
  const y = (v) => T + (H - T - B) * (1 - Math.max(0, v) / top);
  const pathOf = (arr) => {
    let p = `M${x(-1)},${y(0)}`;
    arr.forEach((v, i) => { if (v == null) return; p += ` L${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    return p;
  };
  const kshort = (v) => (v >= 1000 ? `${Math.round(v / 100) / 10} k`.replace('.', ',') : String(Math.round(v)));
  const ticks = []; for (let t = 0; t <= top + 0.5; t += step) ticks.push(t);
  const lastIdx = d.cum ? d.cum.reduce((k, v, i) => (v != null ? i : k), -1) : -1;
  const over = d.line.kind === 'kostnad' && d.line.actual > d.line.amount;
  return {
    W, H,
    grid: ticks.map((t) => ({ y: y(t), label: t ? kshort(t) : '0' })),
    months: d.months.map((m, i) => ({ x: x(i) - (W - L - R) / 24, label: m.label })),
    L, R,
    budget: { x1: x(-1), y1: y(0), x2: x(11), y2: y(d.line.amount || 0), label: `${kshort(d.line.amount || 0)} budsjett` },
    prev: d.prevCum ? { path: pathOf(d.prevCum), x: x(11) + 6, y: y(d.prevCum[11]) + 4, label: `${kshort(d.prevCum[11])} i fjor` } : null,
    cur: d.cum && lastIdx >= 0 ? { path: pathOf(d.cum), cx: x(lastIdx), cy: y(d.cum[lastIdx]), label: kshort(d.cum[lastIdx]), over } : null,
  };
}
function niceStep(v) {
  const p = 10 ** Math.floor(Math.log10(v || 1));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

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
