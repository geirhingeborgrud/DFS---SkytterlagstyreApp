'use strict';
/** Medlemsoversikt: antall, betalt kontingent de to siste årene og fordeling i skytterklassene. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const ms = require('../src/member-stats');
const { today } = require('../src/helpers');

let app;
let A;
const PW = 'blå-hval-svømmer-fort';
const Y = Number(today().slice(0, 4));

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Medlemslaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
});
after(() => app.close());

test('klasser og betalingsår tolkes', () => {
  assert.equal(ms.normalizeClass('Klasse 3'), '3');
  assert.equal(ms.normalizeClass('eldre junior'), 'EJ');
  assert.equal(ms.normalizeClass('Veteran'), 'V55');
  assert.equal(ms.normalizeClass(''), null);
  assert.equal(ms.paidYear('15.02.2025'), 2025);
  assert.equal(ms.paidYear('Ja', '2026-04-01'), 2026);
  assert.equal(ms.paidYear('Nei'), null);
});

test('import med «Sist betalt», avkrysning i listen og oversikten', async () => {
  app.db.prepare('UPDATE members SET active = 0').run(); // bare de importerte teller
  const csv = ['Fornavn;Etternavn;Klasse;Sist betalt',
    `Anne;Ås;3;${Y}`, `Bjørn;Berg;Klasse 3;${Y - 1}`, `Cato;Ca;V55;${Y - 3}`, 'Dina;Dal;J;', 'Erik;Eng;;'].join('\n');
  await A.get('/medlemmer/import');
  const r = await A.submit('/medlemmer/import', { file: { blob: new Blob([csv], { type: 'text/csv' }), name: 'm.csv' } }, { multipart: true });
  assert.match(r.text, /betalt kontingent registrert for 3/);

  let page = (await A.get('/medlemmer/oversikt')).text;
  const tile = (label) => new RegExp(`${label}</span><span class="tile-value">(\\d+)<`).exec(page)[1];
  assert.equal(tile('Aktive medlemmer'), '5');
  assert.equal(tile(`Betalt ${Y - 1} eller ${Y}`), '2');
  assert.equal(tile(`Betalt ${Y}`), '1');
  assert.equal(tile('Ikke betalt på to år'), '3');
  assert.match(page, /Klasse 3[\s\S]*?<span class="cb-n num">2 /, 'to i klasse 3');
  assert.match(page, /Ikke registrert[\s\S]*?<span class="cb-n num">1 /);
  assert.ok(page.indexOf('>Junior') < page.indexOf('>Klasse 3') && page.indexOf('>Klasse 3') < page.indexOf('>Veteran 55'), 'fast rekkefølge');

  const id = (n) => app.db.prepare('SELECT id FROM members WHERE first_name = ?').get(n).id;
  await A.submit('/medlemmer/betalt', { ids: [id('Dina'), id('Erik')], year: Y });
  page = (await A.get('/medlemmer/oversikt')).text;
  assert.equal(tile(`Betalt ${Y}`), '3');
  assert.equal(tile('Ikke betalt på to år'), '1');

  // Angre på medlemssiden
  await A.get(`/medlemmer/${id('Erik')}`);
  await A.submit(`/medlemmer/${id('Erik')}/betalt`, { year: Y, paid: '0' });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM member_payments WHERE member_id = ?').get(id('Erik')).n, 0);
  const show = (await A.get(`/medlemmer/${id('Bjørn')}`)).text;
  assert.match(show, new RegExp(`${Y - 1}: <span class="badge ok">betalt`));
});

test('bare kontingent: «Ja» med årskolonne, ingen nye medlemmer', async () => {
  const csv = ['Navn;År;Betalt', `Ås, Anne;${Y - 1};Ja`, `Ukjent, Ulf;${Y};Ja`].join('\n');
  const before = app.db.prepare('SELECT COUNT(*) AS n FROM members').get().n;
  await A.get('/medlemmer/import');
  const r = await A.submit('/medlemmer/import', { only_paid: '1', file: { blob: new Blob([csv], { type: 'text/csv' }), name: 'k.csv' } }, { multipart: true });
  assert.match(r.text, /Kontingent hentet: 1 betalinger registrert, 1 i listen fant ikke noe medlem/);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM members').get().n, before);
  const anne = app.db.prepare("SELECT id FROM members WHERE first_name = 'Anne'").get().id;
  assert.deepEqual(app.db.prepare('SELECT year FROM member_payments WHERE member_id = ? ORDER BY year').all(anne).map((x) => x.year), [Y - 1, Y]);
});

test('stevnedeltakelse per år og disiplin', async () => {
  const db = app.db;
  const id = (n) => db.prepare('SELECT id FROM members WHERE first_name = ?').get(n).id;
  const comp = (name, date, disc) => Number(db.prepare('INSERT INTO competitions (name, date, discipline) VALUES (?, ?, ?)').run(name, date, disc).lastInsertRowid);
  const add = (c, ...names) => names.forEach((n) => db.prepare('INSERT INTO competition_participants (competition_id, member_id) VALUES (?, ?)').run(c, id(n)));
  add(comp('Feltstevne Vestre', `${Y - 1}-05-01`, null), 'Anne', 'Bjørn');
  add(comp('Kretsstevne', `${Y - 1}-06-01`, 'bane'), 'Anne');
  add(comp('Skogsløp', `${Y}-09-01`, null), 'Anne', 'Bjørn', 'Cato');
  add(comp('Vinterstevne', `${Y}-01-10`, null), 'Dina');
  const cs = require('../src/member-stats').competitionStats(db);
  const y0 = cs.years.find((y) => y.year === Y); const y1 = cs.years.find((y) => y.year === Y - 1);
  assert.equal(y1.starts.felt, 2, 'felt gjettet ut fra navnet');
  assert.equal(y1.starts.bane, 1);
  assert.equal(y1.shooters, 2);
  assert.equal(y0.starts.skogslop, 3);
  assert.equal(y0.starts[''], 1, 'ikke angitt');
  assert.equal(cs.top[0].first_name, 'Anne');
  const page = (await A.get('/medlemmer/stevner')).text;
  assert.match(page, /Ikke angitt/);
  assert.match(page, /Skogsløp/);
  assert.match((await A.get('/medlemmer')).text, /href="\/medlemmer\/stevner"/);
});
