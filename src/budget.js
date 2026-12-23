'use strict';
/**
 * Budsjett per regnskapsår, sammenlignet med regnskapet.
 *
 * Hver post (inntekt eller kostnad) knyttes til kontonumre i regnskapet, f.eks. «3200, 3400-3440».
 * Med Tripletex hentes bevegelsen per konto per måned (econ_ledger_months), og regnskapet per post
 * regnes ut av seg selv. Uten Tripletex fører kasserer inn «regnskap hittil» per post.
 *
 * Budsjettet fordeles jevnt over året: der posten «burde være nå» er andelen av regnskapsåret som er gått.
 */
const { getSetting, tx } = require('./db');
const { today } = require('./helpers');
const { addDays } = require('./calendar');
const { fiscalPeriod, fiscalYearOf } = require('./fiscal');

const KINDS = { inntekt: 'Inntekter', kostnad: 'Kostnader' };
const STATUS = { utkast: 'Utkast', vedtatt: 'Vedtatt' };
const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'mai', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'des'];

/** Vanlige poster for et skytterlag. Kontonumrene må tilpasses lagets kontoplan. */
const TEMPLATE = [
  ['inntekt', 'Medlemskontingent', '3200'],
  ['inntekt', 'Startkontingent stevner', '3210'],
  ['inntekt', 'Salg av ammunisjon', '3000-3099'],
  ['inntekt', 'Tilskudd (LAM, kommune, Grasrotandel)', '3400-3499'],
  ['inntekt', 'Sponsorer og reklame', '3600-3699'],
  ['inntekt', 'Dugnad og andre inntekter', '3900-3999'],
  ['kostnad', 'Innkjøp av ammunisjon', '4000-4099'],
  ['kostnad', 'Baneleie og strøm', '6300-6399'],
  ['kostnad', 'Skiver og materiell', '6500-6599'],
  ['kostnad', 'Vedlikehold bane og klubbhus', '6600-6699'],
  ['kostnad', 'Kurs og ungdom', '6860-6869'],
  ['kostnad', 'Kontor, bank og programvare', '6800-6859, 6870-6899, 7770'],
  ['kostnad', 'Premier', '7320'],
  ['kostnad', 'Kontingent DFS og krets', '7400-7499'],
  ['kostnad', 'Forsikring', '7500-7599'],
];

// ---- Kontonumre ----

/** «3200, 3400-3440» → [[3200,3200],[3400,3440]]. Ugyldige deler gir { error }. */
function parseAccounts(spec) {
  const s = String(spec || '').replace(/[–—]/g, '-').replace(/\s*-\s*/g, '-').trim();
  if (!s) return { ranges: [], text: '' };
  const ranges = [];
  for (const part of s.split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d{4})(?:-(\d{4}))?$/.exec(part);
    if (!m) return { error: `«${part}» er ikke et kontonummer (fire siffer, f.eks. 3200 eller 3400-3440).` };
    const lo = Number(m[1]); const hi = Number(m[2] || m[1]);
    if (lo < 1000 || hi > 8999 || hi < lo) return { error: `«${part}» er ikke et gyldig kontonummer eller intervall.` };
    ranges.push([lo, hi]);
  }
  return { ranges, text: ranges.map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`)).join(', ') };
}
const inRanges = (ranges, n) => ranges.some(([lo, hi]) => n >= lo && n <= hi);

// ---- Regnskapsåret ----

const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

function monthsOf(period) {
  const out = [];
  let y = Number(period.from.slice(0, 4)); let m = Number(period.from.slice(5, 7));
  for (let i = 0; i < 12; i++) {
    out.push({ key: `${y}-${String(m).padStart(2, '0')}`, label: MONTHS_SHORT[m - 1] });
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

/** Andel av regnskapsåret som er gått per dato (0–1). */
function yearFraction(period, asOf) {
  if (asOf < period.from) return 0;
  if (asOf >= period.to) return 1;
  return (days(period.from, asOf) + 1) / (days(period.from, period.to) + 1);
}

// ---- Regnskap fra Tripletex ----

/** Kontoer med bevegelse i perioden: Map(konto → {name, months: {YYYY-MM: rå beløp}}). */
function ledger(db, period) {
  const rows = db.prepare('SELECT * FROM econ_ledger_months WHERE month >= ? AND month <= ?').all(period.from.slice(0, 7), period.to.slice(0, 7));
  const map = new Map();
  for (const r of rows) {
    const a = map.get(r.account) || { name: r.name, months: {} };
    a.months[r.month] = (a.months[r.month] || 0) + r.amount;
    if (r.name) a.name = r.name;
    map.set(r.account, a);
  }
  return map;
}

/** Lagrer bevegelse per konto per måned. rowsByMonth: { 'YYYY-MM': balanceSheet-rader }. */
function saveLedgerMonths(db, rowsByMonth) {
  tx(db, () => {
    const del = db.prepare('DELETE FROM econ_ledger_months WHERE month = ?');
    const ins = db.prepare('INSERT INTO econ_ledger_months (account, month, name, amount) VALUES (?, ?, ?, ?) ON CONFLICT(account, month) DO UPDATE SET name = excluded.name, amount = excluded.amount');
    for (const [month, rows] of Object.entries(rowsByMonth)) {
      del.run(month);
      for (const r of rows) {
        const n = r.account && r.account.number;
        const v = Number(r.balanceChange) || 0;
        if (!n || n < 3000 || n > 8999 || Math.abs(v) < 0.005) continue;
        ins.run(n, month, r.account.name || null, v);
      }
    }
  });
}

/** Har vi tall fra Tripletex for perioden? */
const hasLedger = (db, period) => !!db.prepare('SELECT 1 FROM econ_ledger_months WHERE month >= ? AND month <= ? LIMIT 1').get(period.from.slice(0, 7), period.to.slice(0, 7));

// ---- Budsjett ----

const get = (db, year) => db.prepare('SELECT * FROM budgets WHERE year = ?').get(year);
const years = (db) => db.prepare('SELECT year, status FROM budgets ORDER BY year DESC').all();
const lines = (db, budgetId) => db.prepare("SELECT * FROM budget_lines WHERE budget_id = ? ORDER BY kind = 'kostnad', sort, id").all(budgetId);
const changes = (db, budgetId) => db.prepare(`SELECT c.*, u.name AS user_name FROM budget_changes c LEFT JOIN users u ON u.id = c.user_id
                                              WHERE c.budget_id = ? ORDER BY c.id DESC`).all(budgetId);

/** Regnskapsåret som pågår nå. */
const currentYear = (db, now = today()) => fiscalYearOf(db, now);

/**
 * Lager budsjett for året. from: 'mal' (vanlige poster), 'kopi' (fjorårets budsjett) eller
 * 'regnskap' (fjorårets poster eller malen, med beløp fra fjorårets regnskap).
 */
function create(db, year, from = 'mal') {
  if (get(db, year)) return get(db, year);
  return tx(db, () => {
    const id = Number(db.prepare('INSERT INTO budgets (year) VALUES (?)').run(year).lastInsertRowid);
    const prev = get(db, year - 1);
    let src = prev && (from === 'kopi' || from === 'regnskap') ? lines(db, prev.id).map((l) => [l.kind, l.name, l.accounts, l.amount, l.note]) : null;
    if (!src) src = TEMPLATE.map(([k, n, a]) => [k, n, a, 0, null]);
    if (from === 'regnskap') {
      const period = fiscalPeriod(db, year - 1);
      const led = ledger(db, period);
      const assigned = assign(src.map(([kind, , accounts], i) => ({ id: i, kind, accounts })), led);
      src = src.map((l, i) => [l[0], l[1], l[2], Math.round(sumAccounts(led, assigned.get(i) || [], l[0]) / 100) * 100, l[4]]);
    }
    const ins = db.prepare('INSERT INTO budget_lines (budget_id, kind, name, accounts, amount, note, sort) VALUES (?, ?, ?, ?, ?, ?, ?)');
    src.forEach(([kind, name, accounts, amount, note], i) => ins.run(id, kind, name, accounts || null, amount || 0, note || null, (i + 1) * 10));
    return get(db, year);
  });
}

/** Fordeler kontoene på postene. En konto hører til den første posten (i rekkefølge) som dekker den. */
function assign(budgetLines, led) {
  const out = new Map(budgetLines.map((l) => [l.id, []]));
  const parsed = budgetLines.map((l) => ({ l, ranges: parseAccounts(l.accounts).ranges || [] }));
  for (const acc of [...led.keys()].sort((a, b) => a - b)) {
    const hit = parsed.find((p) => inRanges(p.ranges, acc));
    if (hit) out.get(hit.l.id).push(acc);
  }
  return out;
}

/** Fortegn: inntekter føres som negative tall i regnskapet, vi viser dem som positive. */
const sign = (kind) => (kind === 'inntekt' ? -1 : 1);
function sumAccounts(led, accounts, kind, monthKey = null) {
  let s = 0;
  for (const a of accounts) {
    const m = led.get(a); if (!m) continue;
    for (const [k, v] of Object.entries(m.months)) if (!monthKey || k === monthKey) s += v;
  }
  return sign(kind) * s;
}

/** Kontoer som dekkes av mer enn én post (de telles bare på den første). */
function overlaps(budgetLines) {
  const out = [];
  const parsed = budgetLines.map((l) => ({ l, ranges: parseAccounts(l.accounts).ranges || [] }));
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const hit = parsed[i].ranges.some(([a, b]) => parsed[j].ranges.some(([c, d]) => a <= d && c <= b));
      if (hit) out.push([parsed[i].l.name, parsed[j].l.name]);
    }
  }
  return out;
}

/**
 * Alt budsjettsiden trenger for ett år: poster med budsjett, regnskap, igjen, andel brukt og status,
 * summer, og kontoer med bevegelse som ikke hører til noen post.
 */
function report(db, year, { now = today() } = {}) {
  const b = get(db, year);
  if (!b) return null;
  const period = fiscalPeriod(db, year);
  const prevPeriod = fiscalPeriod(db, year - 1);
  const fromLedger = hasLedger(db, period);
  const lastSync = getSetting(db, 'tripletex_last_sync', '');
  const asOfRaw = fromLedger ? (lastSync ? lastSync.slice(0, 10) : now) : (b.actual_as_of || null);
  const asOf = asOfRaw && asOfRaw > period.to ? period.to : asOfRaw;
  const frac = asOf ? yearFraction(period, asOf) : yearFraction(period, now);
  const led = fromLedger ? ledger(db, period) : new Map();
  const prevLed = ledger(db, prevPeriod);
  const hasPrev = prevLed.size > 0;
  const ls = lines(db, b.id);
  const assigned = assign(ls, led);
  const prevAssigned = assign(ls, prevLed);
  const prevBudget = get(db, year - 1);
  const prevManual = new Map(prevBudget && !hasPrev ? lines(db, prevBudget.id).filter((l) => l.actual_manual != null).map((l) => [`${l.kind}|${l.name}`, l.actual_manual]) : []);

  const rows = ls.map((l) => {
    const accounts = assigned.get(l.id) || [];
    const actual = fromLedger ? sumAccounts(led, accounts, l.kind) : l.actual_manual;
    const prev = hasPrev ? sumAccounts(prevLed, prevAssigned.get(l.id) || [], l.kind) : (prevManual.get(`${l.kind}|${l.name}`) ?? null);
    return decorate({ ...l, actual, prev, ledgerAccounts: accounts }, frac);
  });

  // Kontoer med bevegelse som ingen post dekker
  const covered = new Set([...assigned.values()].flat());
  const other = { inntekt: [], kostnad: [] };
  for (const [acc, m] of led) {
    if (covered.has(acc)) continue;
    const kind = acc >= 3000 && acc <= 3999 ? 'inntekt' : acc >= 4000 && acc <= 7999 ? 'kostnad' : null;
    if (!kind) continue;
    const v = sumAccounts(led, [acc], kind);
    if (Math.abs(v) >= 0.5) other[kind].push({ account: acc, name: m.name, amount: v });
  }

  const group = (kind) => {
    const r = rows.filter((x) => x.kind === kind);
    const otherSum = other[kind].reduce((s, o) => s + o.amount, 0);
    const budget = r.reduce((s, x) => s + (x.amount || 0), 0);
    const haveActual = r.some((x) => x.actual != null) || other[kind].length > 0;
    const actual = haveActual ? r.reduce((s, x) => s + (x.actual || 0), 0) + otherSum : null;
    const prevKnown = r.some((x) => x.prev != null);
    return { kind, label: KINDS[kind], rows: r, other: other[kind], otherSum, budget, actual, prev: prevKnown ? r.reduce((s, x) => s + (x.prev || 0), 0) : null };
  };
  const inn = group('inntekt'); const ut = group('kostnad');
  const over = rows.filter((x) => x.state === 'over');
  return {
    budget: b, period, frac, asOf, fromLedger, lastSync, hasPrev,
    inn, ut, over,
    result: { budget: inn.budget - ut.budget, actual: inn.actual != null || ut.actual != null ? (inn.actual || 0) - (ut.actual || 0) : null },
    leftToSpend: ut.actual != null ? ut.budget - ut.actual : null,
    overlaps: overlaps(ls),
  };
}

/** Regner ut andel, igjen og status for en post. */
function decorate(l, frac) {
  const amount = l.amount || 0;
  const actual = l.actual;
  const pct = actual == null || !amount ? null : actual / amount;
  let state = '';
  if (actual != null && amount) {
    if (l.kind === 'kostnad') state = actual > amount ? 'over' : actual > amount * (frac + 0.1) && frac < 1 ? 'foran' : 'ok';
    else state = actual >= amount ? 'nådd' : actual < amount * (frac - 0.1) ? 'etter' : 'ok';
  }
  return { ...l, pct, left: actual == null ? null : amount - actual, state, expected: amount * frac };
}

/** Én post med måned for måned (akkumulert) i år og i fjor, og nøkkeltall. */
function lineDetail(db, year, lineId, { now = today() } = {}) {
  const rep = report(db, year, { now });
  if (!rep) return null;
  const line = [...rep.inn.rows, ...rep.ut.rows].find((l) => l.id === lineId);
  if (!line) return null;
  const months = monthsOf(rep.period);
  const prevMonths = monthsOf(fiscalPeriod(db, year - 1));
  let cum = null; let prevCum = null;
  if (rep.fromLedger) {
    const led = ledger(db, rep.period);
    const lastMonth = (rep.asOf || now).slice(0, 7);
    let s = 0;
    cum = months.map((m) => { if (m.key > lastMonth) return null; s += sumAccounts(led, line.ledgerAccounts, line.kind, m.key); return s; });
  }
  if (rep.hasPrev) {
    const prevLed = ledger(db, fiscalPeriod(db, year - 1));
    const accs = assign([line], prevLed).get(line.id) || [];
    let s = 0;
    prevCum = prevMonths.map((m) => { s += sumAccounts(prevLed, accs, line.kind, m.key); return s; });
  }
  const elapsedMonths = Math.max(1, Math.round(rep.frac * 12));
  // Samme tid i fjor: akkumulert til og med samme måned i fjorårets regnskapsår
  const idx = cum ? cum.reduce((k, v, i) => (v != null ? i : k), -1) : Math.min(11, Math.max(0, Math.ceil(rep.frac * 12) - 1));
  return {
    rep, line, months, cum, prevCum,
    prevSameTime: prevCum && idx >= 0 && rep.frac < 1 ? prevCum[idx] : null,
    perMonth: line.actual != null ? line.actual / elapsedMonths : null,
    forecast: line.actual != null && rep.frac > 0 ? (rep.frac >= 1 ? line.actual : line.actual / rep.frac) : null,
  };
}

/** Lagrer endringer fra skjemaet. Er budsjettet vedtatt, logges endrede beløp. */
function logChanges(db, budget, userId, before, after) {
  if (budget.status !== 'vedtatt') return;
  const ins = db.prepare('INSERT INTO budget_changes (budget_id, user_id, text) VALUES (?, ?, ?)');
  const kr = (n) => Math.round(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const byId = new Map(before.map((l) => [l.id, l]));
  for (const l of after) {
    const o = byId.get(l.id);
    if (!o) ins.run(budget.id, userId, `Ny post: ${l.name} (${kr(l.amount)} kr)`);
    else if ((o.amount || 0) !== (l.amount || 0)) ins.run(budget.id, userId, `${l.name}: ${kr(o.amount)} → ${kr(l.amount)} kr`);
    byId.delete(l.id);
  }
  for (const o of byId.values()) ins.run(budget.id, userId, `Post slettet: ${o.name} (${kr(o.amount)} kr)`);
}

/** Månedene i perioden [from, to], med siste dag avgrenset av `upto`. */
function monthRanges(from, to) {
  const out = [];
  let start = from;
  while (start <= to) {
    const y = Number(start.slice(0, 4)); const m = Number(start.slice(5, 7));
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const end = addDays(next, -1);
    out.push({ month: start.slice(0, 7), from: start, to: end < to ? end : to });
    start = next;
  }
  return out;
}

module.exports = {
  KINDS, STATUS, TEMPLATE, MONTHS_SHORT,
  parseAccounts, yearFraction, monthsOf, monthRanges,
  ledger, saveLedgerMonths, hasLedger,
  get, years, lines, changes, currentYear, create, report, lineDetail, logChanges, overlaps,
};
