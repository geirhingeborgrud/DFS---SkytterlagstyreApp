'use strict';
/** Vervhistorikk: føres automatisk når verv endres, kan suppleres for hånd, og gir statistikk over styret. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const history = require('../src/board-history');

let app;
let A;
const PW = 'blå-hval-svømmer-fort';
const Y = new Date().getFullYear();

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Vervlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
});
after(() => app.close());

const member = (first, last) => Number(app.db.prepare('INSERT INTO members (first_name, last_name) VALUES (?, ?)').run(first, last).lastInsertRowid);
const setRoles = async (id, roles) => {
  const m = app.db.prepare('SELECT * FROM members WHERE id = ?').get(id);
  await A.get(`/medlemmer/${id}`);
  await A.submit(`/medlemmer/${id}`, { first_name: m.first_name, last_name: m.last_name, active: '1', roles_submitted: '1', roles });
};
const termsOf = (id) => app.db.prepare('SELECT role, from_date, to_date FROM role_terms WHERE member_id = ? ORDER BY id').all(id).map((t) => ({ ...t }));

test('verv føres i historikken automatisk, og å lagre på nytt gir ikke nye perioder', async () => {
  const kari = member('Kari', 'Kasserer');
  await setRoles(kari, ['kasserer']);
  await setRoles(kari, ['kasserer']);
  assert.deepEqual(termsOf(kari).map((t) => [t.role, t.to_date]), [['kasserer', null]]);
  // Kari har vært kasserer siden 2020 og blir styreleder
  app.db.prepare("UPDATE role_terms SET from_date = '2020-03-01' WHERE member_id = ?").run(kari);
  await setRoles(kari, ['styreleder']);
  const t = termsOf(kari);
  assert.equal(t.length, 2);
  assert.equal(t[0].role, 'kasserer');
  assert.ok(t[0].to_date, 'kasserervervet er avsluttet');
  assert.deepEqual([t[1].role, t[1].to_date], ['styreleder', null]);
});

test('tidligere verv legges inn for hånd, og statistikken viser verv og personer', async () => {
  await A.get('/styret/verv');
  await A.submit('/styret/verv', { name: 'Gamle Gunnar', role: 'styreleder', from_year: '2012', to_year: '2019', note: 'årsberetningene' });
  const bad = await A.submit('/styret/verv', { name: 'X', role: 'styreleder', from_year: '2020', to_year: '2010' });
  assert.match(bad.text, /fra og til år/);

  const st = history.stats(app.db);
  const leder = st.roles.find((r) => r.role === 'styreleder');
  assert.equal(leder.count, 2);
  assert.deepEqual(leder.current.map((h) => h.name), ['Kari Kasserer']);
  const gunnar = st.persons.find((p) => p.name === 'Gamle Gunnar');
  assert.equal(gunnar.boardYearCount, 8);
  assert.equal(st.persons[0].name, 'Gamle Gunnar', 'lengst i styret først');
  const kari = st.persons.find((p) => p.name === 'Kari Kasserer');
  assert.match(kari.roles.map((r) => r.label + ' ' + r.span).join(' · '), new RegExp(`Styreleder ${Y} · Kasserer 2020–${Y}`));
  assert.equal(st.totals.everBoard, 2);
  assert.equal(st.timeline.find((y) => y.year === 2015).cells.styreleder[0], 'Gamle Gunnar');

  const page = (await A.get('/styret/verv')).text;
  assert.match(page, /Gamle Gunnar \(2012–2019\)/);
  assert.match((await A.get('/styret')).text, /href="\/styret\/verv"/);

  // Rett årstall og slett en manuell periode
  const id = app.db.prepare("SELECT id FROM role_terms WHERE name = 'Gamle Gunnar'").get().id;
  await A.submit(`/styret/verv/${id}`, { from_year: '2011', to_year: '2019', action: 'lagre' });
  assert.equal(app.db.prepare('SELECT from_date FROM role_terms WHERE id = ?').get(id).from_date, '2011-01-01');
  await A.submit(`/styret/verv/${id}`, { action: 'slett' });
  assert.equal(app.db.prepare('SELECT 1 FROM role_terms WHERE id = ?').get(id), undefined);
});

test('valgkomiteen ser historikken, men kan ikke endre den', async () => {
  const ada = app.db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get().id;
  app.db.prepare("UPDATE users SET role = 'valg' WHERE id = ?").run(ada);
  try {
    assert.equal((await A.get('/styret/verv')).status, 200);
    assert.equal((await A.post('/styret/verv', { name: 'X', role: 'kasserer', from_year: '2001', to_year: '2002' })).status, 403);
  } finally {
    app.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ada);
  }
});
