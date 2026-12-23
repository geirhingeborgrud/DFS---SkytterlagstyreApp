'use strict';
/**
 * Regnskapsår. Skytterlaget velger selv: 1.1–31.12, 1.10–30.9 (vanligst, følger skytteråret i DFS) eller 1.11–31.10.
 * Et regnskapsår navngis etter året det slutter i: regnskapsår 2026 med start 1.10 er 01.10.2025–30.09.2026.
 */
const { getSetting } = require('./db');
const { today } = require('./helpers');

const FISCAL_OPTIONS = {
  1: '1. januar – 31. desember',
  10: '1. oktober – 30. september (vanligst)',
  11: '1. november – 31. oktober',
};
const DEFAULT_START = 10;

function fiscalStart(db) {
  const v = Number(getSetting(db, 'fiscal_start_month', String(DEFAULT_START)));
  return FISCAL_OPTIONS[v] ? v : DEFAULT_START;
}

const pad = (n) => String(n).padStart(2, '0');
const dmy = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** Periode for regnskapsåret som slutter i `year`. */
function fiscalPeriod(db, year) {
  const start = fiscalStart(db);
  let from;
  let to;
  if (start === 1) { from = `${year}-01-01`; to = `${year}-12-31`; } else {
    from = `${year - 1}-${pad(start)}-01`;
    const endMonth = start - 1;
    const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
    to = `${year}-${pad(endMonth)}-${pad(lastDay)}`;
  }
  const calendar = start === 1;
  return { start, from, to, year, calendar, label: `${dmy(from)}–${dmy(to)}`, name: calendar ? String(year) : `${year - 1}/${String(year).slice(2)}` };
}

/** Regnskapsåret som er aktuelt for årsmelding/-beretning nå (det som nettopp er avsluttet eller pågår). */
function currentFiscalYear(db) {
  const now = today();
  const y = Number(now.slice(0, 4));
  const m = Number(now.slice(5, 7));
  if (fiscalStart(db) === 1) return m <= 3 ? y - 1 : y; // årsmøte tidlig på året for fjoråret
  return y; // regnskapsåret slutter i høst; årsmøtet holdes samme høst
}

/** Regnskapsåret en dato hører til. */
function fiscalYearOf(db, isoDate) {
  const start = fiscalStart(db);
  const y = Number(isoDate.slice(0, 4));
  const m = Number(isoDate.slice(5, 7));
  return start !== 1 && m >= start ? y + 1 : y;
}

module.exports = { FISCAL_OPTIONS, DEFAULT_START, fiscalStart, fiscalPeriod, currentFiscalYear, fiscalYearOf };
