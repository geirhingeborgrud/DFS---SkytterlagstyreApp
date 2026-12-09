'use strict';
/**
 * Økonomi på forsiden og under /okonomi:
 *  - saldo på bankkontoer og fond, med dato
 *  - resultat hittil i regnskapsåret (mot samme periode i fjor) og balanse i store trekk
 *  - ubetalte inngående og utgående fakturaer, og hva som forfaller de neste 3 månedene
 *
 * Tallene hentes fra Tripletex når koblingen er satt opp (se tripletex.js), ellers fører kasserer dem inn.
 */
const { getSetting, setSetting } = require('./db');
const { today } = require('./helpers');
const { addDays } = require('./calendar');
const accounting = require('./accounting');

const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'mai', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'des'];

function summary(db) {
  try { return JSON.parse(getSetting(db, 'econ_summary', 'null')); } catch { return null; }
}
function saveSummary(db, s) { setSetting(db, 'econ_summary', JSON.stringify(s)); }

function addMonthsFirst(date, n) {
  const y = Number(date.slice(0, 4)); const m = Number(date.slice(5, 7)) - 1 + n;
  return `${y + Math.floor(m / 12)}-${String((((m % 12) + 12) % 12) + 1).padStart(2, '0')}-01`;
}

/** Alt forsiden og økonomisiden trenger. */
function overview(db, now = today()) {
  const accounts = db.prepare('SELECT * FROM econ_accounts ORDER BY sort, id').all();
  const unpaid = db.prepare('SELECT * FROM econ_invoices WHERE paid_at IS NULL ORDER BY due_date IS NULL, due_date, id').all();
  const sum = (rows) => rows.reduce((n, r) => n + (r.amount || 0), 0);
  const dir = (d) => unpaid.filter((i) => i.direction === d);
  const overdue = (d) => dir(d).filter((i) => i.due_date && i.due_date < now);
  // Forfall neste 3 måneder: denne måneden og de to neste
  const first = `${now.slice(0, 7)}-01`;
  const next3 = [0, 1, 2].map((k) => {
    const from = addMonthsFirst(first, k); const to = addDays(addMonthsFirst(first, k + 1), -1);
    const inMonth = (d) => dir(d).filter((i) => i.due_date && i.due_date >= (k === 0 ? now : from) && i.due_date <= to);
    return { label: `${MONTHS_SHORT[Number(from.slice(5, 7)) - 1]} ${from.slice(0, 4)}`, from, to, inn: sum(inMonth('inn')), ut: sum(inMonth('ut')), innCount: inMonth('inn').length, utCount: inMonth('ut').length };
  });
  const withBalance = accounts.filter((a) => a.balance !== null && a.balance !== undefined);
  return {
    system: accounting.system(db),
    accounts,
    total: withBalance.length ? withBalance.reduce((n, a) => n + a.balance, 0) : null,
    totalDate: withBalance.length ? withBalance.map((a) => a.balance_date).filter(Boolean).sort()[0] || null : null,
    summary: summary(db),
    unpaid: { inn: dir('inn'), ut: dir('ut'), innSum: sum(dir('inn')), utSum: sum(dir('ut')) },
    overdue: { inn: overdue('inn'), ut: overdue('ut'), innSum: sum(overdue('inn')), utSum: sum(overdue('ut')) },
    next3,
    lastSync: getSetting(db, 'tripletex_last_sync', ''),
    syncError: getSetting(db, 'tripletex_error', ''),
    hasData: withBalance.length > 0 || unpaid.length > 0 || !!summary(db),
  };
}

/** Beløp i hele kroner med mellomrom som tusenskille: 12 345 kr */
function kr(n, { sign = false } = {}) {
  if (n === null || n === undefined || Number.isNaN(n)) return '–';
  const r = Math.round(n);
  const s = Math.abs(r).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${r < 0 ? '−' : sign && r > 0 ? '+' : ''}${s} kr`;
}

module.exports = { overview, summary, saveSummary, kr };
