'use strict';
/**
 * Henter økonomitall fra Tripletex (API v2):
 *  - saldo på kontoene i econ_accounts (bokført saldo, f.eks. 1920 Driftskonto DNB)
 *  - resultat hittil i regnskapsåret og samme periode i fjor (kontoklasse 3–8), og balansen (eiendeler, gjeld, egenkapital)
 *  - ubetalte fakturaer: åpne poster på 1500 Kundefordringer (utgående) og 2400 Leverandørgjeld (inngående)
 *
 * Innlogging: integrasjonens «consumer token» (TRIPLETEX_CONSUMER_TOKEN på serveren) og organisasjonens
 * «employee token» (lages i Tripletex av en med tilgang, og lagres kryptert her) gir en sesjonsnøkkel.
 * TRIPLETEX_API_BASE kan peke til testmiljøet (https://api-test.tripletex.tech).
 */
const vault = require('./vault');
const { getSetting, setSetting, logActivity, tx } = require('./db');
const { today } = require('./helpers');
const { addDays } = require('./calendar');
const { fiscalPeriod, fiscalYearOf } = require('./fiscal');
const economy = require('./economy');
const budget = require('./budget');

const TIMEOUT_MS = 30_000;
const apiBase = () => (process.env.TRIPLETEX_API_BASE || 'https://tripletex.no').replace(/\/$/, '');
const consumerToken = () => process.env.TRIPLETEX_CONSUMER_TOKEN || '';
const hooks = { fetch: (...a) => fetch(...a) }; // kan byttes ut i tester

function setEmployeeToken(db, key, token) {
  const t = String(token || '').trim();
  if (!t) { setSetting(db, 'tripletex_employee_token', ''); return; }
  setSetting(db, 'tripletex_employee_token', vault.encrypt(key, Buffer.from(t, 'utf8')).toString('base64'));
}
function employeeToken(db, key) {
  const v = getSetting(db, 'tripletex_employee_token', '');
  if (!v) return '';
  try { return vault.decrypt(key, Buffer.from(v, 'base64')).toString('utf8'); } catch { return ''; }
}
const status = (db) => ({
  serverReady: !!consumerToken(),
  connected: !!getSetting(db, 'tripletex_employee_token', ''),
  lastSync: getSetting(db, 'tripletex_last_sync', ''),
  error: getSetting(db, 'tripletex_error', ''),
});

async function call(url, { method = 'GET', auth } = {}) {
  const res = await hooks.fetch(url, { method, headers: { accept: 'application/json', ...(auth ? { authorization: `Basic ${auth}` } : {}) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* ikke JSON */ }
  if (!res.ok) {
    const msg = body && (body.message || (body.validationMessages && body.validationMessages.map((v) => v.message).join(' ')));
    const err = new Error(res.status === 401 || res.status === 403 ? 'Tripletex godtok ikke nøkkelen. Lag en ny employee token i Tripletex og lim den inn på nytt.' : `Tripletex svarte med feil ${res.status}${msg ? `: ${msg}` : ''}.`);
    err.status = res.status;
    throw err;
  }
  return body;
}

async function session(employee) {
  const q = new URLSearchParams({ consumerToken: consumerToken(), employeeToken: employee, expirationDate: addDays(today(), 1) });
  const r = await call(`${apiBase()}/v2/token/session/:create?${q}`, { method: 'PUT' });
  const token = r && r.value && r.value.token;
  if (!token) throw new Error('Fikk ikke logget inn i Tripletex.');
  return Buffer.from(`0:${token}`).toString('base64');
}

const get = (auth, path, params) => call(`${apiBase()}/v2${path}?${new URLSearchParams(params)}`, { auth });

/** Saldobalanse for kontoene 1000–8999 i perioden [from, to] (to er inkludert). */
async function balanceSheet(auth, from, to) {
  const r = await get(auth, '/balanceSheet', { dateFrom: from, dateTo: addDays(to, 1), accountNumberFrom: 1000, accountNumberTo: 8999, count: 10000,
    fields: 'account(id,number,name),balanceIn,balanceChange,balanceOut' });
  return (r && r.values) || [];
}

/** Resultat og balanse fra saldobalansen. Tripletex fører inntekter og gjeld som negative tall (kredit). */
function figures(rows) {
  const n = (r) => (r.account && r.account.number) || 0;
  const sum = (lo, hi, f) => rows.filter((r) => n(r) >= lo && n(r) <= hi).reduce((s, r) => s + (Number(r[f]) || 0), 0);
  const income = -sum(3000, 3999, 'balanceChange');
  const costs = sum(4000, 7999, 'balanceChange');
  const finance = -sum(8000, 8799, 'balanceChange');
  const assets = sum(1000, 1999, 'balanceOut');
  const liabilities = -sum(2100, 2999, 'balanceOut');
  return { income, costs, finance, result: income - costs + finance, assets, liabilities, equity: assets - liabilities };
}

/** Åpne poster på en konto, slått sammen per faktura (delbetalinger trekkes fra). */
async function openInvoices(auth, accountNumber, date) {
  const acc = await get(auth, '/ledger/account', { number: String(accountNumber), fields: 'id,number' });
  const id = acc && acc.values && acc.values[0] && acc.values[0].id;
  if (!id) return [];
  const r = await get(auth, '/ledger/posting/openPost', { date: addDays(date, 1), accountId: id, sorted: 'false', count: 5000,
    fields: 'id,date,description,amount,invoiceNumber,termOfPayment,customer(name),supplier(name)' });
  const groups = new Map();
  for (const p of (r && r.values) || []) {
    const key = p.invoiceNumber || `post-${p.id}`;
    const g = groups.get(key) || { number: p.invoiceNumber || null, amount: 0, party: null, description: null, invoice_date: null, due_date: null };
    g.amount += Number(p.amount) || 0;
    g.party = g.party || (p.customer && p.customer.name) || (p.supplier && p.supplier.name) || null;
    if (!g.invoice_date || (p.date && p.date < g.invoice_date)) { g.invoice_date = p.date || g.invoice_date; g.description = p.description || g.description; }
    if (p.termOfPayment) g.due_date = p.termOfPayment;
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => Math.abs(g.amount) >= 0.5);
}

/**
 * Henter tallene og lagrer dem. key = organisasjonens datanøkkel (for den krypterte nøkkelen).
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function sync(db, key, { now = today() } = {}) {
  try {
    if (!consumerToken()) throw new Error('Tripletex-koblingen er ikke satt opp på serveren ennå (TRIPLETEX_CONSUMER_TOKEN).');
    const employee = employeeToken(db, key);
    if (!employee) throw new Error('Lim inn employee token fra Tripletex først.');
    const auth = await session(employee);
    const fy = fiscalPeriod(db, fiscalYearOf(db, now));
    const prevFrom = fiscalPeriod(db, fiscalYearOf(db, now) - 1).from;
    const prevTo = `${Number(now.slice(0, 4)) - 1}${now.slice(4)}`.replace(/-02-29$/, '-02-28');
    const [cur, prev, kunder, leverandorer] = await Promise.all([
      balanceSheet(auth, fy.from, now), balanceSheet(auth, prevFrom, prevTo),
      openInvoices(auth, 1500, now), openInvoices(auth, 2400, now),
    ]);
    const f = figures(cur); const p = figures(prev);
    // Bevegelse per konto per måned, til budsjettet: dette regnskapsåret, og fjoråret én gang i uken
    const prevYear = fiscalPeriod(db, fiscalYearOf(db, now) - 1);
    const lastPrev = Date.parse(getSetting(db, 'tripletex_prev_months_sync', '') || 0) || 0;
    const ranges = budget.monthRanges(fy.from, now < fy.to ? now : fy.to)
      .concat(Date.now() - lastPrev > 7 * 24 * 3600 * 1000 ? budget.monthRanges(prevYear.from, prevYear.to) : []);
    const byMonth = {};
    for (let i = 0; i < ranges.length; i += 4) {
      const part = ranges.slice(i, i + 4);
      const res = await Promise.all(part.map((r) => balanceSheet(auth, r.from, r.to)));
      part.forEach((r, k) => { byMonth[r.month] = res[k]; });
    }
    tx(db, () => {
      for (const a of db.prepare('SELECT * FROM econ_accounts WHERE ledger_number IS NOT NULL').all()) {
        const row = cur.find((r) => r.account && r.account.number === a.ledger_number);
        db.prepare("UPDATE econ_accounts SET balance = ?, balance_date = ?, source = 'tripletex' WHERE id = ?").run(row ? Number(row.balanceOut) || 0 : 0, now, a.id);
      }
      db.prepare("DELETE FROM econ_invoices WHERE source = 'tripletex'").run();
      const ins = db.prepare("INSERT INTO econ_invoices (direction, party, number, description, amount, invoice_date, due_date, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'tripletex')");
      for (const i of kunder) ins.run('ut', i.party, i.number, i.description, i.amount, i.invoice_date, i.due_date);
      for (const i of leverandorer) ins.run('inn', i.party, i.number, i.description, -i.amount, i.invoice_date, i.due_date);
      economy.saveSummary(db, { asOf: now, source: 'tripletex', period: { from: fy.from, name: fy.name }, ...f,
        prev: { income: p.income, costs: p.costs, result: p.result, to: prevTo } });
      budget.saveLedgerMonths(db, byMonth);
      if (ranges.some((r) => r.month === prevYear.to.slice(0, 7))) setSetting(db, 'tripletex_prev_months_sync', new Date().toISOString());
      setSetting(db, 'tripletex_last_sync', new Date().toISOString());
      setSetting(db, 'tripletex_error', '');
    });
    return { ok: true };
  } catch (err) {
    const msg = err.name === 'TimeoutError' ? 'Tripletex svarte ikke i tide. Prøv igjen senere.' : err.message;
    setSetting(db, 'tripletex_error', msg);
    logActivity(db, null, 'tripletex-feilet', msg);
    return { ok: false, error: msg };
  }
}

/** Henter på nytt hvis det er mer enn 3 timer siden sist (kjøres hver time av serveren). */
async function syncIfDue(db, key) {
  if (!consumerToken() || !getSetting(db, 'tripletex_employee_token', '')) return null;
  const last = Date.parse(getSetting(db, 'tripletex_last_sync', '') || 0) || 0;
  if (Date.now() - last < 3 * 60 * 60 * 1000) return null;
  return sync(db, key);
}

module.exports = { sync, syncIfDue, status, setEmployeeToken, figures, hooks };
