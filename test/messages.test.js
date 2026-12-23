'use strict';
/**
 * Meldinger: grupper med saker. Faste grupper for styret og utvalgene, tilgang bare for medlemmer,
 * saker med status, vedlegg, varsler (ett ulest varsel per sak), gjør til oppgave, innboks med
 * «Venter på meg», direktemeldinger, og hvem som kan opprette grupper (alle i styret).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');

let app;
let A; let K; let P; let L; let M;
const PW = 'rød-ekorn-hopper-langt';
const ids = {};

async function enable2fa(c) {
  const page = await c.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await c.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
}

async function invite(first, last, email, role, verv) {
  const mid = Number(app.db.prepare('INSERT INTO members (first_name, last_name, email) VALUES (?, ?, ?)').run(first, last, email).lastInsertRowid);
  if (verv) app.db.prepare('INSERT INTO member_roles (member_id, role) VALUES (?, ?)').run(mid, verv);
  await A.get('/styret');
  await A.submit('/styret/brukere', { member_id: mid, role });
  const tok = app.platform.db.prepare('SELECT invite_token FROM accounts WHERE email = ?').get(email).invite_token;
  const c = new Client(app.base);
  await c.get(`/invitasjon/${tok}`);
  assert.equal((await c.post(`/invitasjon/${tok}`, { password: PW, password2: PW })).status, 302);
  if (role !== 'les') await enable2fa(c);
  ids[first] = app.db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  ids[`m${first}`] = mid;
  return c;
}

const badge = (html) => (/data-unread="(\d*)"/.exec(html) || [])[1];
const groupId = (name) => app.db.prepare('SELECT id FROM msg_groups WHERE name = ?').get(name).id;
const unreadFor = (who) => app.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(ids[who]).n;

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Meldingslaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  await enable2fa(A);
  K = await invite('Kari', 'Nordmann', 'kari@example.com', 'styre', 'styreleder');
  P = await invite('Per', 'Hansen', 'per@example.com', 'styre', 'sekretar');
  L = await invite('Lars', 'Utvalg', 'lars@example.com', 'les');
  M = await invite('Mona', 'Medlem', 'mona@example.com', 'styre');
  const com = Number(app.db.prepare("INSERT INTO committees (name) VALUES ('Ungdomsutvalget')").run().lastInsertRowid);
  ids.com = com;
  app.db.prepare("INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, 'Leder')").run(com, ids.mLars);
});
after(() => app.close());

test('faste grupper: Styret og utvalget, med medlemmer fra vervene; menyen har Meldinger', async () => {
  const page = await K.get('/meldinger');
  assert.equal(page.status, 200);
  assert.match(page.text, /href="\/meldinger"[^>]*>Meldinger</);
  assert.match(page.text, /<span>Styret<\/span>/);
  assert.doesNotMatch(page.text, /<span>Ungdomsutvalget<\/span>/, 'Kari er ikke i utvalget');
  assert.match((await L.get('/meldinger')).text, /<span>Ungdomsutvalget<\/span>/);
  const m = await M.get('/meldinger');
  assert.match(m.text, /Du er ikke med i noen grupper ennå/);
  assert.equal((await M.get(`/meldinger/gruppe/${groupId('Styret')}`)).status, 403);
});

test('ny sak med vedlegg: alle i gruppen unntatt forfatteren får varsel', async () => {
  const g = groupId('Styret');
  await K.get(`/meldinger/gruppe/${g}`);
  const r = await K.post(`/meldinger/gruppe/${g}/sak`, {
    title: 'Faktura fra Norma', body: 'Fakturaen er 2 400 kr høyere enn tilbudet. Er det frakt?',
    files: { blob: new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), name: 'Faktura 20871.pdf' },
  }, { multipart: true });
  assert.equal(r.status, 302);
  ids.case = Number(r.location.split('/').pop());
  const page = await K.get(r.location);
  assert.match(page.text, /én person har fått varsel/);
  assert.match(page.text, /<h2>Faktura fra Norma<\/h2><span class="st uavklart">Uavklart<\/span>/);
  assert.match(page.text, /📎 Faktura 20871\.pdf/);
  assert.equal(unreadFor('Per'), 1);
  assert.equal(unreadFor('Kari'), 0);

  const home = await P.get('/');
  assert.equal(badge(home.text), '1');
  assert.match(home.text, /skrev i saken «Faktura fra Norma» · Styret/);
  const list = await P.get('/meldinger');
  assert.match(list.text, /<span>Styret<\/span><b class="n"[^>]*>1<\/b>/);
  assert.match(list.text, /class="case-row\s+unread"/);
});

test('flere meldinger i samme sak gir bare ett ulest varsel; åpning merker lest', async () => {
  await K.get(`/meldinger/sak/${ids.case}`);
  await K.post(`/meldinger/sak/${ids.case}`, { body: 'Og hvem bestilte de ekstra kartongene?' }, { multipart: true });
  assert.equal(unreadFor('Per'), 1);
  const n = app.db.prepare('SELECT * FROM notifications WHERE user_id = ? AND read_at IS NULL').get(ids.Per);
  assert.match(n.text, /hvem bestilte/);

  const v = await P.get('/varsler');
  const nid = /href="\/varsler\/(\d+)"/.exec(v.text)[1];
  const open = await P.get(`/varsler/${nid}`);
  assert.equal(open.location, `/meldinger/sak/${ids.case}`);
  const sak = await P.get(open.location);
  assert.equal(badge(sak.text), '0');
  assert.match(sak.text, /<strong>Kari Nordmann<\/strong> <span class="muted small">· Styreleder<\/span>/);
  assert.equal(unreadFor('Per'), 0);

  await P.post(`/meldinger/sak/${ids.case}`, { body: 'Det var meg, til skyteskolen.' }, { multipart: true });
  assert.equal(unreadFor('Kari'), 1);
});

test('vedlegg kan bare åpnes av medlemmer i gruppen', async () => {
  const f = app.db.prepare('SELECT id FROM msg_files').get();
  const ok = await P.get(`/meldinger/fil/${f.id}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.text, '%PDF-1.4 test');
  assert.match(ok.headers.get('content-disposition'), /Faktura 20871\.pdf/);
  assert.equal((await M.get(`/meldinger/fil/${f.id}`)).status, 403);
  assert.equal((await L.get(`/meldinger/sak/${ids.case}`)).status, 403);
});

test('merk avklart og åpne igjen, med linje i tråden; filteret skiller', async () => {
  await P.get(`/meldinger/sak/${ids.case}`);
  const r = await P.submit(`/meldinger/sak/${ids.case}/status`, { status: 'avklart' });
  assert.match(r.text, /Per Hansen merket saken som avklart/);
  assert.match(r.text, /avklart av Per Hansen/);
  assert.doesNotMatch((await P.get('/meldinger?vis=uavklart')).text, /<strong>Faktura fra Norma/);
  assert.match((await P.get('/meldinger?vis=alle')).text, /<strong>Faktura fra Norma/);
  // Svar med «Åpne saken igjen»
  await P.post(`/meldinger/sak/${ids.case}`, { body: 'Fikk kreditnota, så vi må se på den igjen.', reopen: '1' }, { multipart: true });
  assert.equal(app.db.prepare('SELECT status FROM msg_cases WHERE id = ?').get(ids.case).status, 'uavklart');
});

test('gjør saken til oppgave (krever skrivetilgang)', async () => {
  await K.get(`/meldinger/sak/${ids.case}`);
  const r = await K.submit(`/meldinger/sak/${ids.case}/oppgave`, { title: 'Betale Norma', assignee_id: ids.Per, due_date: '2027-01-10' });
  const t = app.db.prepare("SELECT * FROM tasks WHERE title = 'Betale Norma'").get();
  assert.equal(t.assignee_id, ids.Per);
  assert.match(t.description, new RegExp(`/meldinger/sak/${ids.case}`));
  assert.match(r.text, new RegExp(`gjorde saken til oppgave #${t.id}`));
  assert.match(r.text, new RegExp(`href="/oppgaver/${t.id}"`));

  // Lars (lesetilgang) kan ikke opprette oppgaver
  const g = groupId('Ungdomsutvalget');
  await L.get(`/meldinger/gruppe/${g}`);
  const c = await L.post(`/meldinger/gruppe/${g}/sak`, { title: 'Politiattester', body: 'Hvem mangler?' }, { multipart: true });
  const cid = Number(c.location.split('/').pop());
  await L.get(`/meldinger/sak/${cid}`);
  assert.equal((await L.post(`/meldinger/sak/${cid}/oppgave`, {})).status, 403);
});

test('opprette grupper: alle i styret, utvalgsleder for sitt utvalg; den som oppretter kan endre', async () => {
  const pp = await P.get('/meldinger/grupper');
  assert.equal(pp.status, 200);
  assert.match(pp.text, /<option value="styret">Styret<\/option>/);
  assert.match(pp.text, /value="utvalg:/);
  const r = await P.post('/meldinger/grupper', { name: 'Økonomi', scope: 'styret', members: [ids.Kari] });
  assert.equal(r.status, 302);
  const g = groupId('Økonomi');
  assert.deepEqual(app.db.prepare('SELECT user_id FROM msg_group_members WHERE group_id = ? ORDER BY user_id').all(g).map((x) => x.user_id), [ids.Kari, ids.Per].sort((a, b) => a - b));
  assert.equal((await P.get(`/meldinger/grupper/${g}`)).status, 200, 'Per opprettet gruppen');
  assert.equal((await K.get(`/meldinger/grupper/${g}`)).status, 200, 'styreleder er deladministrator');
  assert.equal((await M.get(`/meldinger/grupper/${g}`)).status, 403, 'Mona opprettet den ikke');
  assert.equal((await P.get(`/meldinger/grupper/${groupId('Styret')}`)).status, 403, 'faste grupper styres av deladministratorer');

  // Lars er leder i utvalget (lesetilgang holder)
  await L.get('/meldinger/grupper');
  assert.equal((await L.post('/meldinger/grupper', { name: 'Feil', scope: 'styret' })).status, 403);
  assert.equal((await L.post('/meldinger/grupper', { name: 'Trenere', scope: `utvalg:${ids.com}`, members: [ids.Mona] })).status, 302);
  assert.match((await M.get('/meldinger')).text, /<span>Trenere<\/span>/);

  // Administrator gjør Per til deladministrator for styret
  const ap = await A.get('/meldinger/grupper');
  assert.match(ap.text, /Deladministratorer/);
  assert.match(ap.text, /Kari Nordmann <span class="badge">automatisk<\/span>/);
  await A.post('/meldinger/deladmin', { scope: 'styret', user_id: ids.Per });
  assert.equal((await P.get(`/meldinger/grupper/${groupId('Styret')}`)).status, 200);
  await A.post('/meldinger/deladmin', { scope: 'styret', user_id: ids.Per, action: 'fjern' });
  assert.equal((await P.get(`/meldinger/grupper/${groupId('Styret')}`)).status, 403);
  await P.get('/meldinger');
  assert.equal((await P.post('/meldinger/deladmin', { scope: 'styret', user_id: ids.Per })).status, 403);
});

test('faste grupper følger utvalget: nytt medlem og nytt navn; ekstra medlem for hånd', async () => {
  app.db.prepare("INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, 'Medlem')").run(ids.com, ids.mMona);
  app.db.prepare("UPDATE committees SET name = 'Ungdom og rekruttering' WHERE id = ?").run(ids.com);
  const m = await M.get('/meldinger');
  assert.match(m.text, /<span>Ungdom og rekruttering<\/span>/);
  assert.match(m.text, /Politiattester/);

  const g = groupId('Ungdom og rekruttering');
  await K.get('/meldinger');
  assert.equal((await K.get(`/meldinger/grupper/${g}`)).status, 403, 'Kari styrer ikke utvalget');
  await A.get(`/meldinger/grupper/${g}`);
  await A.post(`/meldinger/grupper/${g}`, { members: [ids.Kari] });
  assert.match((await K.get('/meldinger')).text, /<span>Ungdom og rekruttering<\/span>/);
});

test('søk i meldinger: bare i grupper man er med i, også vedleggsnavn', async () => {
  const p = await P.get('/sok?q=kartongene%20bestilte');
  assert.match(p.text, /<h2>Meldinger <span/);
  assert.match(p.text, new RegExp(`href="/meldinger/sak/${ids.case}#melding-\\d+"><strong>Faktura fra Norma</strong>`));
  assert.match(p.text, /Styret · Uavklart · \d+ meldinger/);
  assert.match(p.text, /<mark>bestilte<\/mark>/);
  assert.match((await P.get('/sok?q=20871')).text, /\(vedlegg: Faktura <mark>20871<\/mark>\.pdf\)/);
  // Mona er ikke med i Styret
  assert.doesNotMatch((await M.get('/sok?q=kartongene')).text, /Faktura fra Norma/);
  // Bare meldinger
  const only = await M.get('/sok?q=politiattester&i=meldinger');
  assert.match(only.text, /Politiattester/);
  assert.match(only.text, /Ungdom og rekruttering · Uavklart/);
});

test('innboks: «Venter på meg» viser uleste saker og saker der man er nevnt med @navn', async () => {
  const g = groupId('Styret');
  const waits = async (c) => /<strong>Dato for årsmøtet</.test((await c.get('/meldinger?vis=venter')).text);
  await K.get('/meldinger');
  const c = await K.post('/meldinger/ny', { til: `gruppe:${g}`, title: 'Dato for årsmøtet', body: 'Passer 12. mars?' }, { multipart: true });
  const url = c.location;
  assert.equal(await waits(P), true, 'ulest');
  assert.equal(await waits(K), false, 'Kari skrev sist selv');
  assert.match((await P.get(`${url}?vis=venter`)).text, /<strong>Dato for årsmøtet</, 'åpen sak blir stående i listen');
  assert.equal(await waits(P), false, 'lest, og ikke spurt');
  await K.get(url);
  await K.post(url, { body: '@Per Olsen har sagt ja.' }, { multipart: true });
  app.db.prepare("INSERT INTO users (name, email, role) VALUES ('Per Olsen', 'olsen@example.com', 'les')").run();
  await P.get(url);
  assert.equal(await waits(P), false, '@Per Olsen er en annen');
  await K.post(url, { body: 'Hva sier du, @per?' }, { multipart: true });
  await P.get(url);
  assert.equal(await waits(P), true, 'nevnt og ikke svart');
  await P.post(url, { body: 'Passer fint.' }, { multipart: true });
  assert.equal(await waits(P), false, 'har svart');
  assert.equal((await M.post('/meldinger/ny', { til: `gruppe:${g}`, title: 'Nei' }, { multipart: true })).status, 403);
});

test('direktemelding: bare de to ser den, samme samtale brukes igjen, venter til den er besvart', async () => {
  await K.get('/meldinger');
  const r = await K.post('/meldinger/ny', { til: `person:${ids.Mona}`, title: '', body: 'Kan du ta nøklene på torsdag?' }, { multipart: true });
  assert.equal(r.status, 302);
  assert.equal(unreadFor('Mona'), 1);
  const inbox = await M.get('/meldinger');
  assert.match(inbox.text, /Direkte · Kari Nordmann/);
  assert.match(inbox.text, /<strong>Kan du ta nøklene på torsdag\?</);
  assert.match((await M.get(r.location)).text, /Direktemelding med Kari Nordmann/);
  assert.match((await M.get('/meldinger?vis=venter')).text, /<strong>Kan du ta nøklene/, 'lest, men ikke besvart');
  for (const c of [A, P]) {
    assert.equal((await c.get(r.location)).status, 403);
    assert.doesNotMatch((await c.get('/meldinger?vis=alle')).text, /nøklene/);
    assert.doesNotMatch((await c.get('/sok?q=torsdag')).text, /nøklene/);
  }
  const g = app.db.prepare('SELECT id FROM msg_groups WHERE direct = 1').all();
  assert.equal((await A.get(`/meldinger/grupper/${g[0].id}`)).status, 403, 'administrator kan ikke legge seg til');
  assert.doesNotMatch((await A.get('/meldinger/grupper')).text, /Kari Nordmann og Mona/);
  await M.get('/meldinger');
  await M.post('/meldinger/ny', { til: `person:${ids.Kari}`, title: 'Nøkler', body: 'Ja.' }, { multipart: true });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM msg_groups WHERE direct = 1').get().n, 1);
  // Til seg selv eller uten tekst går ikke
  const before = app.db.prepare('SELECT COUNT(*) AS n FROM msg_cases').get().n;
  await M.post('/meldinger/ny', { til: `person:${ids.Mona}`, body: 'x' }, { multipart: true });
  await M.post('/meldinger/ny', { til: `person:${ids.Kari}`, body: '' }, { multipart: true });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM msg_cases').get().n, before);
});
