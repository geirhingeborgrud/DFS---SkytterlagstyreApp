'use strict';
/**
 * Kommentarer på oppgaver og varsler i appen: hvem som varsles, bjella med antall,
 * Varslinger-siden, lest/ulest, sletting, og nøkkelen iOS-appen bruker for appmerket.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');

let app;
let A; // Ada, administrator
let K; // Kari, styremedlem (kasserer)
let L; // Lars, utvalgsmedlem med lesetilgang
const PW = 'rød-ekorn-hopper-langt';
const ids = {};

async function enable2fa(c) {
  const page = await c.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await c.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
}

async function invite(first, last, email, role) {
  const mid = Number(app.db.prepare('INSERT INTO members (first_name, last_name, email) VALUES (?, ?, ?)').run(first, last, email).lastInsertRowid);
  await A.get('/styret');
  await A.submit('/styret/brukere', { member_id: mid, role });
  const tok = app.platform.db.prepare('SELECT invite_token FROM accounts WHERE email = ?').get(email).invite_token;
  const c = new Client(app.base);
  await c.get(`/invitasjon/${tok}`);
  const r = await c.post(`/invitasjon/${tok}`, { password: PW, password2: PW });
  assert.equal(r.status, 302);
  if (role !== 'les') await enable2fa(c);
  return { c, mid, uid: app.db.prepare('SELECT id FROM users WHERE email = ?').get(email).id };
}

const unreadBadge = (html) => { const m = /data-unread="(\d*)"/.exec(html); return m ? m[1] : null; };

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Kommentarlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  await enable2fa(A);
  ids.ada = app.db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get().id;

  const kari = await invite('Kari', 'Nordmann', 'kari@example.com', 'styre');
  K = kari.c; ids.kari = kari.uid;
  app.db.prepare("INSERT INTO member_roles (member_id, role) VALUES (?, 'kasserer')").run(kari.mid);

  const lars = await invite('Lars', 'Utvalg', 'lars@example.com', 'les');
  L = lars.c; ids.lars = lars.uid;
  const com = Number(app.db.prepare("INSERT INTO committees (name) VALUES ('Ungdomsutvalget')").run().lastInsertRowid);
  app.db.prepare("INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, 'Leder')").run(com, lars.mid);

  // Ada oppretter en oppgave til Kari
  await A.get('/oppgaver');
  await A.post('/oppgaver', { title: 'Søke driftstilskudd', assignee_id: ids.kari, due_date: '2027-02-01' });
  ids.task = app.db.prepare("SELECT id FROM tasks WHERE title = 'Søke driftstilskudd'").get().id;
});
after(() => app.close());

test('oppgavesiden viser kommentarfeltet, og oppgavelisten lenker dit', async () => {
  const list = await A.get('/oppgaver');
  assert.match(list.text, new RegExp(`href="/oppgaver/${ids.task}#kommentarer">💬 Kommenter`));
  const page = await A.get(`/oppgaver/${ids.task}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Ingen kommentarer ennå/);
  assert.match(page.text, /Varsel går til: Kari Nordmann/);
  assert.match(page.text, /name="varsle" value="\d+"> Lars Utvalg <span class="muted small">\(Leder, Ungdomsutvalget\)/);
});

test('kommentar varsler ansvarlig, ikke forfatteren; bjella viser antall', async () => {
  await A.get(`/oppgaver/${ids.task}`);
  const r = await A.post(`/oppgaver/${ids.task}/kommentar`, { body: 'Fristen er 1. februar.\nHusk regnskapet for i fjor.' });
  assert.equal(r.status, 302);
  assert.match(r.location, new RegExp(`^/oppgaver/${ids.task}#kommentar-\\d+$`));
  const flash = await A.get(r.location);
  assert.match(flash.text, /én person har fått varsel/);
  assert.match(flash.text, /Fristen er 1\. februar\.\nHusk regnskapet/);
  assert.equal(unreadBadge(flash.text), '0', 'forfatteren får ikke varsel');

  const home = await K.get('/');
  assert.equal(unreadBadge(home.text), '1');
  assert.match(home.text, /class="bell-count">1</);
  assert.match(home.text, /Nye meldinger/);
  assert.match(home.text, /<strong>Ada Admin<\/strong>/);
  assert.match(home.text, /kommenterte oppgaven «Søke driftstilskudd»/);
  assert.equal(unreadBadge((await L.get('/')).text), '0', 'Lars følger ikke oppgaven');
});

test('Varslinger-siden: avsender, tidspunkt og lenke; åpning merker som lest', async () => {
  const page = await K.get('/varsler');
  assert.match(page.text, /class="msg unread"/);
  assert.match(page.text, /«Fristen er 1\. februar\. Husk regnskapet for i fjor\.»/);
  assert.match(page.text, /<time class="msg-time" datetime="[^"]+">\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}<\/time>/);
  const nid = /href="\/varsler\/(\d+)"/.exec(page.text)[1];
  const open = await K.get(`/varsler/${nid}`);
  assert.equal(open.status, 302);
  assert.match(open.location, new RegExp(`^/oppgaver/${ids.task}#kommentar-\\d+$`));
  const after = await K.get('/varsler');
  assert.doesNotMatch(after.text, /class="msg unread"/);
  assert.equal(unreadBadge(after.text), '0');
  // Andres varsler kan ikke åpnes
  const other = await A.get(`/varsler/${nid}`);
  assert.equal(other.location, '/varsler');
});

test('svar varsler tidligere kommentatorer og valgte personer; utvalgsmedlem kan svare', async () => {
  await K.get(`/oppgaver/${ids.task}`);
  await K.post(`/oppgaver/${ids.task}/kommentar`, { body: 'Lars, kan ungdomsutvalget skrive et avsnitt?', varsle: [ids.lars] });
  assert.equal(unreadBadge((await A.get('/oppgaver')).text), '1', 'Ada opprettet og har kommentert');
  assert.equal(unreadBadge((await L.get('/oppgaver')).text), '1', 'Lars ble valgt');

  const page = await L.get(`/oppgaver/${ids.task}`);
  assert.equal(unreadBadge(page.text), '0', 'å åpne oppgaven merker varslene som lest');
  assert.match(page.text, /<strong>Kari Nordmann<\/strong> <span class="muted small">· Kasserer<\/span>/);
  assert.doesNotMatch(page.text, /\/kommentar\/\d+\/slett/, 'Lars kan ikke slette andres kommentarer');
  const r = await L.post(`/oppgaver/${ids.task}/kommentar`, { body: 'Ja, det ordner vi.' });
  assert.equal(r.status, 302);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(ids.kari).n, 1);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(ids.ada).n, 2);

  const empty = await L.post(`/oppgaver/${ids.task}/kommentar`, { body: '   ' });
  assert.match(empty.location, /#ny-kommentar$/);
});

test('slette kommentar: bare egen (eller administrator); varselet forsvinner', async () => {
  const c = app.db.prepare("SELECT id FROM task_comments WHERE body = 'Ja, det ordner vi.'").get();
  await K.get(`/oppgaver/${ids.task}`);
  const denied = await K.post(`/oppgaver/${ids.task}/kommentar/${c.id}/slett`, {});
  assert.equal(denied.status, 403);
  await L.get(`/oppgaver/${ids.task}`);
  const ok = await L.post(`/oppgaver/${ids.task}/kommentar/${c.id}/slett`, {});
  assert.equal(ok.status, 302);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE comment_id = ?').get(c.id).n, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(ids.ada).n, 1);
});

test('merk alle som lest', async () => {
  await A.get('/varsler');
  const r = await A.submit('/varsler/les-alle', {});
  assert.match(r.text, /Alle varsler er merket som lest/);
  assert.equal(unreadBadge(r.text), '0');
});

test('appmerket: nøkkel krever egen header, gir bare antallet og virker uten innlogging', async () => {
  assert.equal((await K.get('/varsler/app-nokkel')).status, 400);
  K.headers['x-styreappen'] = 'ios';
  const r = await K.getJson('/varsler/app-nokkel');
  delete K.headers['x-styreappen'];
  assert.equal(r.status, 200);
  const url = new URL(r.json.url);
  assert.match(url.pathname, /^\/app\/uleste\/\d+\/[A-Za-z0-9_-]{32}$/);

  const anon = new Client(app.base);
  const zero = await anon.getJson(url.pathname);
  assert.deepEqual(zero.json, { unread: 0 });
  assert.equal(zero.headers.get('set-cookie'), null, 'ingen økt');

  await A.get(`/oppgaver/${ids.task}`);
  await A.post(`/oppgaver/${ids.task}/kommentar`, { body: 'Sendt inn!' });
  assert.deepEqual((await anon.getJson(url.pathname)).json, { unread: 1 });

  assert.equal((await anon.get(url.pathname.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')))).status, 404);
  app.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(ids.kari);
  assert.equal((await anon.get(url.pathname)).status, 404, 'deaktivert bruker');
  app.db.prepare('UPDATE users SET active = 1 WHERE id = ?').run(ids.kari);
});

test('sletting av oppgaven fjerner kommentarer og varsler', async () => {
  await A.get('/oppgaver');
  await A.post(`/oppgaver/${ids.task}/slett`, {});
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 0);
});
