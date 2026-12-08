'use strict';
/** Budsjett: lages fra mal, føres for hånd eller regnes ut fra Tripletex-tall per konto, og vises for alle i styret. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const budget = require('../src/budget');
const tripletex = require('../src/tripletex');
const { fiscalPeriod } = require('../src/fiscal');
const { today } = require('../src/helpers');

let app;
let A;
const PW = 'blå-hval-svømmer-fort';

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Budsjettlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
});
after(() => app.close());

const year = () => budget.currentYear(app.db);
const lineId = (name) => app.db.prepare('SELECT id FROM budget_lines WHERE name = ?').get(name).id;

test('kontonumre tolkes, og feil gir forståelig melding', () => {
  assert.deepEqual(budget.parseAccounts('3200, 3400 – 3440; 7770').ranges, [[3200, 3200], [3400, 3440], [7770, 7770]]);
  assert.equal(budget.parseAccounts('3400-3440').text, '3400-3440');
  assert.match(budget.parseAccounts('32').error, /ikke et kontonummer/);
  assert.match(budget.parseAccounts('3500-3400').error, /ikke et gyldig/);
  assert.deepEqual(budget.overlaps([{ name: 'A', accounts: '6800-6899' }, { name: 'B', accounts: '6860' }]), [['A', 'B']]);
});

test('budsjett fra mal, ført for hånd: rest, over budsjett og endringslogg etter vedtak', async () => {
  const y = year();
  let page = await A.get(`/okonomi/budsjett/${y}`);
  assert.match(page.text, /Det er ikke laget budsjett/);
  const r = await A.submit('/okonomi/budsjett/ny', { year: y, from: 'mal' });
  assert.match(r.text, /Budsjettet er laget/);
  const ammo = lineId('Innkjøp av ammunisjon'); const kont = lineId('Medlemskontingent');
  await A.submit(`/okonomi/budsjett/${y}`, {
    [`l${ammo}_name`]: 'Innkjøp av ammunisjon', [`l${ammo}_kind`]: 'kostnad', [`l${ammo}_accounts`]: '4000-4099', [`l${ammo}_amount`]: '70 000', [`l${ammo}_actual`]: '76900', [`l${ammo}_sort`]: '10',
    [`l${kont}_name`]: 'Medlemskontingent', [`l${kont}_kind`]: 'inntekt', [`l${kont}_accounts`]: '3200', [`l${kont}_amount`]: '96000', [`l${kont}_actual`]: '98 400', [`l${kont}_sort`]: '10',
    new0_name: 'Jubileum', new0_kind: 'kostnad', new0_amount: '5000', new0_accounts: '',
    status: 'vedtatt', approved_on: today(), actual_as_of: today(), done: '1',
  });
  page = await A.get(`/okonomi/budsjett/${y}`);
  assert.match(page.text, /Vedtatt/);
  assert.match(page.text, /1 post er over budsjett:<\/strong>\s*Innkjøp av ammunisjon \(\+6\s900 kr\)/);
  assert.match(page.text, /−6\s900/, 'igjen er negativt');
  assert.match(page.text, /\+2\s400 over/, 'kontingent over budsjett er bra');
  assert.match(page.text, /Jubileum/);

  // Ugyldig konto lagres ikke
  const bad = await A.submit(`/okonomi/budsjett/${y}`, { [`l${ammo}_name`]: 'Innkjøp av ammunisjon', [`l${ammo}_accounts`]: '40x', [`l${ammo}_amount`]: '1' });
  assert.match(bad.text, /ikke et kontonummer/);
  assert.equal(app.db.prepare('SELECT amount FROM budget_lines WHERE id = ?').get(ammo).amount, 70000);

  // Endring etter vedtak logges
  await A.submit(`/okonomi/budsjett/${y}`, { [`l${ammo}_name`]: 'Innkjøp av ammunisjon', [`l${ammo}_kind`]: 'kostnad', [`l${ammo}_accounts`]: '4000-4099', [`l${ammo}_amount`]: '80000', status: 'vedtatt' });
  page = await A.get(`/okonomi/budsjett/${y}`);
  assert.match(page.text, /Innkjøp av ammunisjon: 70\s000 → 80\s000 kr/);
});

test('regnskap per post fra Tripletex-tall per måned, og kontoer uten post', async () => {
  const y = year();
  const p = fiscalPeriod(app.db, y);
  const m1 = p.from.slice(0, 7);
  budget.saveLedgerMonths(app.db, { [m1]: [
    { account: { number: 4020, name: 'Ammunisjon' }, balanceChange: 30000 },
    { account: { number: 3200, name: 'Kontingent' }, balanceChange: -50000 },
    { account: { number: 6950, name: 'Diverse' }, balanceChange: 1200 },
    { account: { number: 1920, name: 'Bank' }, balanceChange: 999 },
  ] });
  const rep = budget.report(app.db, y);
  assert.equal(rep.fromLedger, true);
  const ammo = rep.ut.rows.find((l) => l.name === 'Innkjøp av ammunisjon');
  assert.equal(ammo.actual, 30000);
  assert.equal(ammo.left, 50000);
  assert.equal(rep.inn.rows.find((l) => l.name === 'Medlemskontingent').actual, 50000);
  assert.deepEqual(rep.ut.other.map((o) => o.account), [6950]);
  assert.equal(rep.ut.actual, 31200, 'kostnader uten post telles med i summen');

  const page = await A.get(`/okonomi/budsjett/${y}`);
  assert.match(page.text, /Ikke i budsjettet/);
  const detail = await A.get(`/okonomi/budsjett/${y}/post/${ammo.id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /<svg class="bchart"/);
  assert.match(detail.text, /Igjen av 80\s000\skr/);
  app.db.prepare('DELETE FROM econ_ledger_months').run();
});

test('Tripletex-hentingen lagrer bevegelse per måned', async () => {
  process.env.TRIPLETEX_CONSUMER_TOKEN = 'consumer-test';
  const original = tripletex.hooks.fetch;
  const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  tripletex.hooks.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/v2/token/session/:create') return json({ value: { token: 's' } });
    if (u.pathname === '/v2/balanceSheet') return json({ values: [{ account: { number: 3200, name: 'Kontingent' }, balanceChange: -100, balanceOut: -100 }] });
    if (u.pathname === '/v2/ledger/account') return json({ values: [] });
    return json({ values: [] });
  };
  try {
    tripletex.setEmployeeToken(app.db, app.platform.dataKey(1), 'nøkkel');
    const r = await tripletex.sync(app.db, app.platform.dataKey(1));
    assert.equal(r.ok, true, r.error);
    const months = app.db.prepare('SELECT COUNT(*) AS n FROM econ_ledger_months WHERE account = 3200').get().n;
    const cur = budget.monthRanges(fiscalPeriod(app.db, year()).from, today()).length;
    assert.equal(months, cur + 12, 'dette året til nå, og hele fjoråret');
  } finally {
    tripletex.hooks.fetch = original;
    delete process.env.TRIPLETEX_CONSUMER_TOKEN;
    tripletex.setEmployeeToken(app.db, app.platform.dataKey(1), '');
    app.db.prepare('DELETE FROM econ_ledger_months').run();
  }
});

test('alle i styret ser budsjettet, bare kasserer/styreleder/admin endrer', async () => {
  const db = app.db;
  const ada = db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get();
  for (const role of ['styre', 'les']) {
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, ada.id);
    try {
      assert.equal((await A.get(`/okonomi/budsjett/${year()}`)).status, 200);
      assert.equal((await A.get(`/okonomi/budsjett/${year()}/rediger`)).status, 403);
      assert.equal((await A.post(`/okonomi/budsjett/${year()}`, { status: 'utkast' })).status, 403);
    } finally {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ada.id);
    }
  }
});
