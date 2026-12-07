'use strict';
/**
 * Økonomi: saldo, resultat, balanse og fakturaer – ført for hånd eller hentet fra Tripletex (simulert),
 * og økonomien på forsiden bare for kasserer og styreleder.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const tripletex = require('../src/tripletex');
const { amount } = require('../src/routes/economy');
const { addDays } = require('../src/calendar');
const { today } = require('../src/helpers');

let app;
let A;
const PW = 'blå-hval-svømmer-fort';

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Økonomilaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
});
after(() => app.close());

const setKasserer = (on) => {
  const db = app.db;
  const u = db.prepare("SELECT * FROM users WHERE email = 'ada@example.com'").get();
  let mid = u.member_id;
  if (!mid) {
    mid = Number(db.prepare("INSERT INTO members (first_name, last_name, email) VALUES ('Ada', 'Admin', 'ada@example.com')").run().lastInsertRowid);
    db.prepare('UPDATE users SET member_id = ? WHERE id = ?').run(mid, u.id);
  }
  if (on) db.prepare("INSERT OR IGNORE INTO member_roles (member_id, role) VALUES (?, 'kasserer')").run(mid);
  else db.prepare("DELETE FROM member_roles WHERE member_id = ? AND role = 'kasserer'").run(mid);
};

test('beløp skrives på norsk: mellomrom, komma og minus', () => {
  assert.equal(amount('12 345,50'), 12345.5);
  assert.equal(amount('−1 200 kr'), -1200);
  assert.equal(amount('1.234,5'), 1234.5);
  assert.equal(amount('12345.5'), 12345.5);
  assert.equal(amount(''), null);
  assert.equal(amount('abc'), null);
});

test('Tripletex-fortegn: inntekter og gjeld er kredit (negative)', () => {
  const r = (number, change, out) => ({ account: { number }, balanceChange: change, balanceOut: out });
  const f = tripletex.figures([r(1920, 0, 150000), r(1500, 0, 5000), r(2400, 0, -8000), r(2050, 0, -100000), r(3200, -60000, -60000), r(6300, 20000, 20000), r(8040, -500, -500)]);
  assert.deepEqual(f, { income: 60000, costs: 20000, finance: 500, result: 40500, assets: 155000, liabilities: 8000, equity: 147000 });
});

test('kasserer fører inn saldo, resultat og fakturaer; vises på forsiden bare for kasserer og styreleder', async () => {
  // Uten verv: ingen økonomi på forsiden, men siden finnes
  assert.doesNotMatch((await A.get('/')).text, /Saldo bank og fond/);
  assert.equal((await A.get('/okonomi')).status, 200);
  setKasserer(true);

  const edit = await A.get('/okonomi/rediger');
  assert.match(edit.text, /Driftskonto DNB/);
  assert.match(edit.text, /Fond DNB/);
  const [drift, fond] = app.db.prepare('SELECT * FROM econ_accounts ORDER BY sort').all();
  await A.post('/okonomi/kontoer', { [`a${drift.id}_name`]: 'Driftskonto DNB', [`a${drift.id}_kind`]: 'bank', [`a${drift.id}_ledger`]: '1920', [`a${drift.id}_balance`]: '84 250,00', [`a${drift.id}_date`]: '2026-12-01', [`a${drift.id}_sort`]: '10',
    [`a${fond.id}_name`]: 'Fond DNB', [`a${fond.id}_kind`]: 'fond', [`a${fond.id}_balance`]: '250 000', [`a${fond.id}_date`]: '2026-11-30', [`a${fond.id}_sort`]: '20' });
  await A.post('/okonomi/tall', { as_of: '2026-12-01', income: '310 000', costs: '275 500', assets: '360 000', liabilities: '12 000', prev_result: '20 000' });
  await A.post('/okonomi/fakturaer', { direction: 'inn', party: 'Bærum kommune', amount: '12 000', due_date: addDays(today(), -3) });
  await A.post('/okonomi/fakturaer', { direction: 'ut', party: 'Medlem Ola', amount: '1 500', due_date: addDays(today(), 10) });

  const dash = (await A.get('/')).text;
  assert.match(dash, /Saldo bank og fond/);
  assert.match(dash, /334 250 kr/);
  assert.match(dash, /34 500 kr/, 'resultat = inntekter − kostnader');
  assert.match(dash, /1 forfalt/);
  const page = (await A.get('/okonomi')).text;
  assert.match(page, /Bærum kommune/);
  assert.match(page, /forfalt/);
  assert.match(page, /348 000 kr/, 'egenkapital = eiendeler − gjeld');
  assert.match(page, /samarbeider i dag med Tripletex/);

  const inv = app.db.prepare("SELECT id FROM econ_invoices WHERE party = 'Bærum kommune'").get();
  await A.post(`/okonomi/fakturaer/${inv.id}/betalt`, {});
  assert.doesNotMatch((await A.get('/')).text, /1 forfalt/);
  setKasserer(false);
});

test('Tripletex: nøkkelen lagres kryptert, tallene hentes og erstatter tidligere hentede', async () => {
  setKasserer(true);
  process.env.TRIPLETEX_CONSUMER_TOKEN = 'consumer-test';
  const calls = [];
  const original = tripletex.hooks.fetch;
  const due = addDays(today(), 20);
  tripletex.hooks.fetch = async (url, opts) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, auth: opts.headers.authorization, method: opts.method });
    const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v2/token/session/:create') {
      assert.equal(u.searchParams.get('employeeToken'), 'hemmelig-ansatt-nøkkel');
      return json({ value: { token: 'sesjon-123' } });
    }
    if (u.pathname === '/v2/balanceSheet') {
      const thisYear = u.searchParams.get('dateFrom').startsWith(today().slice(0, 4));
      const r = (number, change, out) => ({ account: { number }, balanceChange: change, balanceOut: out });
      return json({ values: thisYear ? [r(1920, 0, 91000), r(2400, 0, -4500), r(3200, -200000, -200000), r(6300, 150000, 150000)] : [r(3200, -180000, -180000), r(6300, 170000, 170000)] });
    }
    if (u.pathname === '/v2/ledger/account') return json({ values: [{ id: Number(u.searchParams.get('number')) * 10, number: Number(u.searchParams.get('number')) }] });
    if (u.pathname === '/v2/ledger/posting/openPost') {
      if (u.searchParams.get('accountId') === '24000') return json({ values: [{ id: 1, date: today(), amount: -4500, invoiceNumber: '77', termOfPayment: due, supplier: { name: 'Skiveleverandøren AS' } }] });
      return json({ values: [{ id: 2, date: today(), amount: 900, invoiceNumber: '1001', termOfPayment: due, customer: { name: 'Kari Medlem' } }, { id: 3, date: today(), amount: -400, invoiceNumber: '1001' }] });
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };
  try {
    await A.get('/okonomi/rediger');
    const r = await A.submit('/okonomi/tripletex', { employee_token: 'hemmelig-ansatt-nøkkel' });
    assert.match(r.text, /Koblet til Tripletex, og tallene er hentet/);
    assert.doesNotMatch(app.db.prepare("SELECT value FROM settings WHERE key = 'tripletex_employee_token'").get().value, /hemmelig/);
    assert.equal(calls.find((c) => c.path === '/v2/balanceSheet').auth, `Basic ${Buffer.from('0:sesjon-123').toString('base64')}`);

    const drift = app.db.prepare("SELECT * FROM econ_accounts WHERE ledger_number = 1920").get();
    assert.equal(drift.balance, 91000);
    assert.equal(drift.source, 'tripletex');
    const inv = app.db.prepare("SELECT direction, party, amount, due_date FROM econ_invoices WHERE source = 'tripletex' ORDER BY direction").all().map((r) => ({ ...r }));
    assert.deepEqual(inv, [{ direction: 'inn', party: 'Skiveleverandøren AS', amount: 4500, due_date: due }, { direction: 'ut', party: 'Kari Medlem', amount: 500, due_date: due }]);
    const page = (await A.get('/okonomi')).text;
    assert.match(page, /Hentet fra Tripletex/);
    assert.match(page, /50 000 kr/, 'resultat i år');
    assert.match(page, /10 000 kr/, 'resultat i fjor');

    // Feil nøkkel gir forståelig melding, og tallene beholdes
    tripletex.hooks.fetch = async () => ({ ok: false, status: 401, text: async () => '{"message":"Unauthorized"}' });
    const bad = await A.submit('/okonomi/tripletex/hent', {});
    assert.match(bad.text, /Tripletex godtok ikke nøkkelen/);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM econ_invoices WHERE source = 'tripletex'").get().n, 2);
  } finally {
    tripletex.hooks.fetch = original;
    delete process.env.TRIPLETEX_CONSUMER_TOKEN;
    setKasserer(false);
  }
});

test('bare kasserer, styreleder og administrator fører inn tall; valgkomiteen ser ikke økonomien', async () => {
  const db = app.db;
  const ada = db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get();
  db.prepare("UPDATE users SET role = 'styre' WHERE id = ?").run(ada.id);
  try {
    assert.equal((await A.get('/okonomi')).status, 200);
    assert.equal((await A.get('/okonomi/rediger')).status, 403);
    assert.equal((await A.post('/okonomi/tall', { income: '1' })).status, 403);
    db.prepare("UPDATE users SET role = 'valg' WHERE id = ?").run(ada.id);
    assert.equal((await A.get('/okonomi')).status, 403);
  } finally {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ada.id);
  }
});
