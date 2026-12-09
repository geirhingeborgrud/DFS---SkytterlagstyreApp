'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const { membersFromCsv } = require('../src/csv');
const { googleCalendarUrl, meetingIcs } = require('../src/calendar');
const { toRtf } = require('../src/rtf');
const { makePdf } = require('./pdf-fixture');
const totp = require('../src/totp');

let app;
const admin = () => new Client(app.base);
let A; // innlogget administrator
let ids = {};

before(async () => {
  app = await startApp();
  A = admin();
  await A.get('/oppsett');
  const r = await A.submit('/oppsett', { club: 'Østre Bærum Skytterlag', name: 'Ada Admin', email: 'ada@example.com', password: 'hemmelig-passord', password2: 'hemmelig-passord' });
  // Skytterlagadmin må sette opp tofaktor før noe annet
  assert.equal(r.status, 302);
  assert.equal(r.location, '/profil/tofaktor');
  await enableTwoFactor(A);
  const home = await A.get('/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Østre Bærum Skytterlag/);
  // Uten tilvalget «Skytterlag» finnes ikke Skytter-ID i appen
  assert.doesNotMatch((await A.get('/medlemmer/ny')).text, /Skytter-ID/);
  assert.doesNotMatch((await A.get('/profil')).text, /Skytter-ID/);
  assert.equal((await A.get('/skytter-id')).status, 404);
  // Laget slår på tilvalget (godkjenning er satt på pause, så det tas i bruk med en gang)
  const adminPage = await A.get('/admin');
  assert.match(adminPage.text, /Skytterlag \(DFS\)[\s\S]*Ikke valgt/);
  assert.equal((await A.post('/admin/tilvalg/skytterlag', {})).location, '/admin#tilvalg');
  // Nå blir brukerne bedt om Skytter-ID
  assert.equal((await A.get('/medlemmer')).location, '/skytter-id');
  await A.get('/skytter-id');
  assert.equal((await A.post('/skytter-id', { shooter_id: '9001' })).status, 302);
  assert.match((await A.get('/medlemmer')).text, /<th>Skytter-ID<\/th>/);
  assert.equal((await A.get('/medlemmer/ny')).location, '/medlemmer', 'medlemmer hentes fra MittDFS');
});
after(() => app.close());

let adaSecret;
/** Slår på tofaktor for innlogget bruker via skjemaet, slik en bruker gjør det. */
async function enableTwoFactor(client) {
  const page = await client.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  const done = await client.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
  assert.equal(done.status, 200);
  assert.match(done.text, /Reservekoder/);
  if (!adaSecret) { adaSecret = secret; secrets.set('ada@example.com', secret); }
  return { secret, codes: [...done.text.matchAll(/<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/g)].map((m) => m[1]) };
}

function inviteToken(email) {
  return app.platform.db.prepare('SELECT invite_token FROM accounts WHERE email = ?').get(email).invite_token;
}

/** Tofaktornøkler for testbrukere (e-post → hemmelighet) */
const secrets = new Map();

/** Skriver inn koden fra «mobilappen» etter passord. Nullstiller sist brukte steg så tester kan logge inn ofte. */
async function secondFactor(c, email) {
  const secret = secrets.get(email.toLowerCase());
  assert.ok(secret, `ingen tofaktornøkkel for ${email}`);
  app.platform.db.prepare('UPDATE accounts SET totp_last_step = NULL WHERE email = ?').run(email);
  await c.get('/logg-inn/kode');
  return c.post('/logg-inn/kode', { code: totp.generate(secret) });
}

async function loginAs(email, password = 'passord-som-er-langt') {
  const c = new Client(app.base);
  await c.get('/logg-inn');
  let r = await c.post('/logg-inn', { email, password });
  assert.equal(r.status, 302, `innlogging feilet for ${email}`);
  if (r.location === '/logg-inn/kode') {
    r = await secondFactor(c, email);
    assert.equal(r.status, 302, `tofaktor feilet for ${email}`);
  }
  return c;
}

async function invite(memberId, role) {
  await A.get('/styret');
  await A.submit('/styret/brukere', { member_id: memberId, role });
  const email = app.db.prepare('SELECT email FROM members WHERE id = ?').get(memberId).email;
  const c = new Client(app.base);
  const tok = inviteToken(email);
  assert.ok(tok, 'invitasjon mangler');
  await c.get(`/invitasjon/${tok}`);
  const r = await c.post(`/invitasjon/${tok}`, { password: 'passord-som-er-langt', password2: 'passord-som-er-langt' });
  assert.equal(r.status, 302);
  // Alle som kan endre noe, må ha tofaktor
  if (role !== 'les') {
    const { secret } = await enableTwoFactor(c);
    secrets.set(email.toLowerCase(), secret);
  }
  return c;
}

test('uinnlogget blir sendt til innlogging, og innloggingssiden viser ikke laget før passordet er godtatt', async () => {
  const c = new Client(app.base);
  const r = await c.get('/dokumenter');
  assert.equal(r.status, 302);
  assert.equal(r.location, '/logg-inn');
  const login = await c.get('/logg-inn');
  assert.doesNotMatch(login.text, /Østre Bærum/);
  assert.match(login.text, /<title>Logg inn – StyreAppen<\/title>/);
  const bad = await c.post('/logg-inn', { email: 'ada@example.com', password: 'feil' });
  assert.equal(bad.status, 401);
});

test('Sikkerhet og personvern vises både før og etter innlogging', async () => {
  const c = new Client(app.base);
  const open = await c.get('/sikkerhet');
  assert.equal(open.status, 200);
  assert.match(open.text, /<h1>Sikkerhet, sikkerhetskopi og personvern<\/h1>/);
  assert.match(open.text, /Databehandleravtale/);
  assert.match(open.text, /<table>/);
  assert.match(open.text, /Til innlogging/);
  const login = await c.get('/logg-inn');
  assert.match(login.text, /href="\/sikkerhet"/);
  const inside = await A.get('/sikkerhet');
  assert.equal(inside.status, 200);
  assert.match(inside.text, /Rutine for sletting/);
  assert.doesNotMatch(inside.text, /Til innlogging/);
});

test('POST uten CSRF-token avvises', async () => {
  const r = await fetch(`${app.base}/oppgaver`, { method: 'POST', headers: { cookie: A.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'title=x' });
  assert.equal(r.status, 403);
});

test('CSV-import fra MittDFS (semikolon, Windows-1252)', async () => {
  const csv = 'Skytter-ID;Fornavn;Etternavn;Fødselsdato;E-post;Mobil;Klasse\r\n'
    + '1001;Kari;Nordmann;05.03.1980;kari@example.com;90000001;5\r\n'
    + '1002;Ola;Hansen;12.11.2009;ola@example.com;90000002;ER\r\n'
    + '1003;Bjørn;Ås;01.01.1960;bjorn@example.com;;V65\r\n'
    + '1004;Siri;Lie;;siri@example.com;;3\r\n';
  const buf = Buffer.from(new TextEncoder().encode(csv));
  // Windows-1252-variant: æøå som enkeltbytes
  const latin = Buffer.from(csv, 'latin1');
  assert.equal(membersFromCsv(latin).members[2].first_name, 'Bjørn');
  await A.get('/medlemmer/import');
  const r = await A.submit('/medlemmer/import', { file: { blob: new Blob([buf], { type: 'text/csv' }), name: 'medlemmer.csv' } }, { multipart: true });
  assert.match(r.text, /4 nye, 0 oppdatert/);
  // Importer igjen – skal oppdatere, ikke duplisere
  await A.get('/medlemmer/import');
  const r2 = await A.submit('/medlemmer/import', { file: { blob: new Blob([buf], { type: 'text/csv' }), name: 'medlemmer.csv' } }, { multipart: true });
  assert.match(r2.text, /0 nye, 4 oppdatert/);
  const kari = app.db.prepare("SELECT * FROM members WHERE shooter_id = '1001'").get();
  assert.equal(kari.birth_date, '1980-03-05');
  ids.kari = kari.id;
  ids.ola = app.db.prepare("SELECT id FROM members WHERE shooter_id = '1002'").get().id;
  ids.bjorn = app.db.prepare("SELECT id FROM members WHERE shooter_id = '1003'").get().id;
  ids.siri = app.db.prepare("SELECT id FROM members WHERE shooter_id = '1004'").get().id;
});

test('admin setter flere verv på ett medlem, styreoversikt viser dem', async () => {
  await A.get(`/medlemmer/${ids.kari}`);
  const m = app.db.prepare('SELECT * FROM members WHERE id = ?').get(ids.kari);
  await A.submit(`/medlemmer/${ids.kari}`, { ...m, active: '1', roles_submitted: '1', roles: ['kasserer', 'vapenansvarlig'] });
  await A.get(`/medlemmer/${ids.bjorn}`);
  const b = app.db.prepare('SELECT * FROM members WHERE id = ?').get(ids.bjorn);
  await A.submit(`/medlemmer/${ids.bjorn}`, { ...b, active: '1', roles_submitted: '1', roles: ['styreleder'] });
  const roles = app.db.prepare('SELECT role FROM member_roles WHERE member_id = ? ORDER BY role').all(ids.kari).map((r) => r.role);
  assert.deepEqual(roles, ['kasserer', 'vapenansvarlig']);
  // Skytterlag: opplysningene kommer fra MittDFS og endres ikke her – bare notater og verv lagres
  const before = app.db.prepare('SELECT first_name, email FROM members WHERE id = ?').get(ids.kari);
  await A.submit(`/medlemmer/${ids.kari}`, { first_name: 'Endret', email: 'ny@example.com', notes: 'Har nøkkel til klubbhuset', roles_submitted: '1', roles: ['kasserer', 'vapenansvarlig'] });
  const after = app.db.prepare('SELECT first_name, email, notes FROM members WHERE id = ?').get(ids.kari);
  assert.equal(after.first_name, before.first_name);
  assert.equal(after.email, before.email);
  assert.equal(after.notes, 'Har nøkkel til klubbhuset');
  const list = (await A.get('/medlemmer')).text;
  assert.doesNotMatch(list, /href="\/medlemmer\/ny"/);
  assert.match(list, /hentes i sin helhet fra MittDFS/);
  assert.equal((await A.submit('/medlemmer/betalt', { ids: [ids.kari], year: new Date().getFullYear() })).status, 200);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM member_payments').get().n, 0, 'kontingent bare fra import');
  const page = await A.get('/styret');
  assert.match(page.text, /Kasserer/);
  assert.match(page.text, /Våpenansvarlig/);
  assert.match(page.text, /Styreleder/);
});

test('invitasjon, innlogging og «pålogget nå» på forsiden', async () => {
  const kari = await invite(ids.kari, 'styre');
  ids.kariClient = kari;
  const mine = await kari.get('/');
  assert.equal(mine.status, 200);
  assert.match(mine.text, /Til deg/);
  assert.doesNotMatch(mine.text, /Pålogget nå/, '«Min oversikt» er standard');
  // Visningen «Styret» viser hele styret og hvem som er pålogget, og huskes
  const home = await kari.get('/?vis=styret');
  assert.match(home.text, /Pålogget nå/);
  assert.match(home.text, /Kari Nordmann/);
  assert.match(home.text, /Ada Admin/);
  assert.match(home.text, /Åpne oppgaver i styret/);
  assert.match((await kari.get('/')).text, /Pålogget nå/);
  await kari.get('/?vis=meg');
});

test('dokumenttilganger: les / rediger / eier og «kun lesetilgang»', async () => {
  const revisor = await invite(ids.siri, 'les');
  const kari = ids.kariClient;
  await A.get('/dokumenter/ny');
  const folder = app.db.prepare("SELECT id FROM folders WHERE key = 'storre-saker'").get().id;
  const up = await A.post('/dokumenter/ny', { title: 'Budsjett 2027', folder_id: folder, default_access: 'read', file: { blob: new Blob(['hei']), name: 'budsjett æøå.txt' } }, { multipart: true });
  assert.equal(up.status, 302);
  const docId = Number(up.location.split('/').pop());
  ids.doc = docId;
  assert.equal(app.db.prepare('SELECT original_name FROM document_versions WHERE document_id = ?').get(docId).original_name, 'budsjett æøå.txt');

  // Styremedlem kan lese (standard), men ikke laste opp ny versjon
  assert.equal((await kari.get(`/dokumenter/${docId}`)).status, 200);
  const dl = await kari.get(`/dokumenter/${docId}/last-ned`);
  assert.equal(dl.text, 'hei');
  const denied = await kari.post(`/dokumenter/${docId}/ny-versjon`, { file: { blob: new Blob(['x']), name: 'x.txt' } }, { multipart: true });
  assert.equal(denied.status, 403);

  // Revisor leser dokumenter styret ser, men kan ikke endre dem
  assert.equal((await revisor.get(`/dokumenter/${docId}`)).status, 200);
  assert.equal((await revisor.post(`/dokumenter/${docId}/rediger`, { title: 'x' })).status, 403);
  // …men ikke private dokumenter (standardtilgang «ingen»)
  await A.get('/dokumenter/ny');
  const priv = await A.post('/dokumenter/ny', { title: 'Privat notat', default_access: 'none', file: { blob: new Blob(['p']), name: 'p.txt' } }, { multipart: true });
  const privId = Number(priv.location.split('/').pop());
  assert.equal((await revisor.get(`/dokumenter/${privId}`)).status, 404);
  assert.equal((await kari.get(`/dokumenter/${privId}`)).status, 404);

  // Eier gir Kari redigering og revisor lesing
  const kariUser = app.db.prepare('SELECT id FROM users WHERE member_id = ?').get(ids.kari).id;
  const revUser = app.db.prepare('SELECT id FROM users WHERE member_id = ?').get(ids.siri).id;
  await A.get(`/dokumenter/${docId}`);
  await A.post(`/dokumenter/${docId}/tilgang`, { default_access: 'read', [`perm_${kariUser}`]: 'edit', [`perm_${revUser}`]: 'read' });
  await kari.get(`/dokumenter/${docId}`);
  const ok = await kari.post(`/dokumenter/${docId}/ny-versjon`, { note: 'oppdatert', file: { blob: new Blob(['v2']), name: 'budsjett.txt' } }, { multipart: true });
  assert.equal(ok.status, 302);
  assert.equal((await revisor.get(`/dokumenter/${docId}`)).status, 200);
  // Rediger-nivå kan ikke slette
  assert.equal((await kari.post(`/dokumenter/${docId}/slett`, {})).status, 403);
  // Revisor kan ikke opprette dokumenter
  assert.equal((await revisor.get('/dokumenter/ny')).status, 403);
});

test('styremøte: egen mappe, styret invitert, Google Meet, kalender og innkalling', async () => {
  await A.get('/moter/ny');
  const r = await A.post('/moter/ny', { title: 'Styremøte', starts_at: '2026-12-03T18:00', location: 'Klubbhuset', meet_url: 'https://meet.google.com/abc-defg-hij' });
  assert.equal(r.status, 302);
  const id = Number(r.location.split('/').pop());
  ids.meeting = id;
  const m = app.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id);
  const folder = app.db.prepare('SELECT f.name, p.key FROM folders f JOIN folders p ON p.id = f.parent_id WHERE f.id = ?').get(m.folder_id);
  assert.equal(folder.key, 'styremoter');
  assert.equal(folder.name, '2026-12-03 Styremøte');
  const attendees = app.db.prepare('SELECT member_id FROM meeting_attendees WHERE meeting_id = ?').all(id).map((a) => a.member_id).sort();
  assert.deepEqual(attendees, [ids.kari, ids.bjorn].sort());

  await A.get(`/moter/${id}`);
  await A.post(`/moter/${id}/saker`, { title: 'Godkjenning av budsjett' });
  await A.post(`/moter/${id}/saker`, { title: 'Banedugnad' });
  await A.post(`/moter/${id}/deltakere`, { member_ids: [ids.ola] });
  const page = await A.get(`/moter/${id}`);
  assert.match(page.text, /Sak 1\/26 Godkjenning av budsjett/);
  assert.match(page.text, /Sak 2\/26 Banedugnad/);
  assert.match(page.text, /calendar\.google\.com/);
  assert.match(page.text, /ola%40example\.com/);

  const ics = await A.get(`/moter/${id}/kalender.ics`);
  assert.match(ics.text, /ATTENDEE;CN=Ola Hansen/);
  assert.match(ics.text, /meet\.google\.com\/abc-defg-hij/);

  const compose = await A.get(`/epost/ny?mote=${id}`);
  assert.match(compose.text, /Innkalling til styremøte 03\.12\.2026/);
  assert.match(compose.text, /Google Meet: https:\/\/meet\.google\.com\/abc-defg-hij/);

  const cal = await A.get('/kalender?ar=2026&mnd=12');
  assert.match(cal.text, /18:00 Styremøte/);
});

test('e-post til styret med valgte dokumenter som vedlegg', async () => {
  await A.get('/epost/ny');
  const before = app.sent.length;
  const r = await A.submit('/epost/ny', {
    recipients: [`m:${ids.kari}`, `m:${ids.bjorn}`], docs: [ids.doc], mode: 'vedlegg', subject: 'Budsjett', body: 'Se vedlagt.',
  });
  assert.match(r.text, /sendt til 2 mottaker/);
  const msg = app.sent[before];
  assert.equal(msg.to.length, 2);
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].filename, 'budsjett.txt');
});

test('årsmøte får mappe under Årsmøter', async () => {
  await A.get('/arsmoter/ny');
  const r = await A.post('/arsmoter/ny', { title: 'Årsmøte', starts_at: '2027-02-20T12:00' });
  const id = Number(r.location.split('/').pop());
  const m = app.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id);
  assert.equal(m.type, 'arsmote');
  const f = app.db.prepare('SELECT f.name, p.key FROM folders f JOIN folders p ON p.id = f.parent_id WHERE f.id = ?').get(m.folder_id);
  assert.deepEqual({ ...f }, { name: 'Årsmøte 2027', key: 'arsmoter' });
  assert.equal((await A.get('/moter/' + id)).status, 404, 'årsmøte skal ikke vises som styremøte');
});

test('våpenregister: kun admin/våpenansvarlig endrer; ammo-salg til skytter; utlån sendes', async () => {
  // Bjørn er styreleder (ikke våpenansvarlig) → får ikke registrere våpen
  const bjorn = await invite(ids.bjorn, 'styre');
  assert.equal((await bjorn.get('/vapen')).status, 200);
  assert.equal((await bjorn.get('/vapen/ny')).status, 403);

  // Kari er våpenansvarlig
  const kari = await loginAs('kari@example.com');
  await kari.get('/vapen/ny?type=rifle');
  const r = await kari.post('/vapen/ny', { kind: 'rifle', manufacturer: 'Sauer', model: '200 STR', caliber: '6,5×55', serial_number: 'S12345', card_number: 'VK-1', card: { blob: new Blob(['%PDF']), name: 'vapenkort.pdf' } }, { multipart: true });
  assert.equal(r.status, 302);
  const wid = Number(r.location.split('/').pop());
  const w = app.db.prepare('SELECT * FROM weapons WHERE id = ?').get(wid);
  assert.ok(w.card_document_id);
  assert.equal(app.db.prepare('SELECT f.key FROM documents d JOIN folders f ON f.id = d.folder_id WHERE d.id = ?').get(w.card_document_id).key, 'vapenkort');

  await kari.get('/vapen/ny?type=del');
  await kari.post('/vapen/ny', { kind: 'del', part_type: 'Pipe', manufacturer: 'Lothar Walther', caliber: '6,5×55', serial_number: 'P-9' }, { multipart: true });

  // Ammo: kjøp 1000, selg 200 til Ola
  await kari.get('/vapen/ammo');
  const type = app.db.prepare('SELECT id FROM ammo_types ORDER BY id LIMIT 1').get().id;
  await kari.post('/vapen/ammo', { kind: 'kjop', ammo_type_id: type, quantity: 1000, unit_price: '4,50', counterparty: 'Leverandør' });
  await kari.post('/vapen/ammo', { kind: 'salg', ammo_type_id: type, quantity: 200, unit_price: '6', member_id: ids.ola });
  const tooMany = await kari.submit('/vapen/ammo', { kind: 'salg', ammo_type_id: type, quantity: 5000, member_id: ids.ola });
  assert.match(tooMany.text, /bare 800/);
  const ammo = await kari.get('/vapen/ammo');
  assert.match(ammo.text, /800 skudd/);
  assert.match(ammo.text, /Ola Hansen/);

  // Utlån
  await kari.get('/vapen/utlan/ny');
  const lr = await kari.post('/vapen/utlan/ny', { weapon_id: wid, member_id: ids.ola, from_date: '2026-11-18', purpose: 'Sesongen 2027' });
  const loanId = Number(lr.location.split('/').pop());
  const loan = app.db.prepare('SELECT * FROM loans WHERE id = ?').get(loanId);
  assert.match(loan.text, /Ola Hansen/);
  assert.match(loan.text, /S12345/);
  assert.match(loan.text, /Østre Bærum Skytterlag/);
  assert.equal(app.db.prepare('SELECT status FROM weapons WHERE id = ?').get(wid).status, 'utlant');
  await kari.get(`/vapen/utlan/${loanId}`);
  const before = app.sent.length;
  await kari.post(`/vapen/utlan/${loanId}/send`, { to: 'ola@example.com' });
  assert.equal(app.sent[before].to.address, 'ola@example.com');
  assert.equal(app.sent[before].attachments.length, 1);
  assert.ok(app.db.prepare("SELECT 1 FROM documents d JOIN folders f ON f.id = d.folder_id WHERE f.key = 'utlan'").get());
  await kari.post(`/vapen/utlan/${loanId}/retur`, {});
  assert.equal(app.db.prepare('SELECT status FROM weapons WHERE id = ?').get(wid).status, 'aktiv');
});

test('treninger (ukentlig serie) og stevner vises i kalenderen', async () => {
  await A.get('/treninger');
  await A.post('/treninger', { title: 'Banetrening', date: '2026-12-01', start_time: '18:00', repeat: 4, discipline: 'Bane 100/200/300 m' });
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM trainings WHERE title = 'Banetrening'").get().n, 4);
  await A.get('/stevner');
  const r = await A.post('/stevner', { name: 'Julestevne', date: '2026-12-12', signup_deadline: '2026-12-05', own_event: '1' });
  const cid = Number(r.location.split('/').pop());
  await A.get(`/stevner/${cid}`);
  await A.post(`/stevner/${cid}/deltakere`, { member_ids: [ids.ola, ids.kari] });
  const cal = await A.get('/kalender?ar=2026&mnd=12');
  assert.match(cal.text, /Banetrening/);
  assert.match(cal.text, /Julestevne/);
  assert.match(cal.text, /Påmeldingsfrist: Julestevne/);
});

test('årsmelding og årsberetning: mappe per år og utkast som RTF', async () => {
  const page = await A.get('/arsdokumenter?ar=2026');
  assert.equal(page.status, 200);
  const r = await A.submit('/arsdokumenter/2026/utkast', { type: 'melding' });
  assert.match(r.text, /Årsmelding 2025\/26 – utkast/);
  const doc = app.db.prepare("SELECT d.*, f.name AS folder, p.key FROM documents d JOIN folders f ON f.id = d.folder_id JOIN folders p ON p.id = f.parent_id WHERE d.title = 'Årsmelding 2025/26 – utkast'").get();
  assert.equal(doc.folder, '2026');
  assert.equal(doc.key, 'arsmeldinger');
  const dl = await A.get(`/dokumenter/${doc.id}/last-ned`);
  assert.match(dl.text, /^\{\\rtf1/);
  assert.match(dl.text, /Styrets sammensetning/);
  // Nytt utkast gir ny versjon, ikke nytt dokument
  await A.get('/arsdokumenter?ar=2026');
  await A.post('/arsdokumenter/2026/utkast', { type: 'melding' });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?').get(doc.id).n, 2);
  await A.post('/arsdokumenter/2026/utkast', { type: 'rapport' });
  assert.ok(app.db.prepare("SELECT 1 FROM documents WHERE title = 'Årsberetning 2025/26 – utkast'").get());
});

test('stillingsinstrukser: sjekkliste som innehaver av vervet kan krysse av', async () => {
  await A.get('/stillinger/kasserer');
  await A.post('/stillinger/kasserer/sjekklister', { title: 'Årsavslutning', items: '- Avstemme bank\n- Sende regnskap til revisor' });
  const item = app.db.prepare("SELECT i.id FROM checklist_items i JOIN checklists c ON c.id = i.checklist_id WHERE c.role = 'kasserer' ORDER BY i.id LIMIT 1").get();
  const kari = await loginAs('kari@example.com');
  await kari.get('/stillinger/kasserer');
  await kari.post(`/stillinger/kasserer/punkt/${item.id}/kryss`, {});
  assert.ok(app.db.prepare('SELECT done_at FROM checklist_items WHERE id = ?').get(item.id).done_at);
  const list = await kari.get('/stillinger');
  assert.match(list.text, /1\/2 punkter utført/);
  // Revisor (kun lesetilgang, uten vervet) kan ikke krysse av
  const siri = await loginAs('siri@example.com');
  await siri.get('/stillinger/kasserer');
  assert.equal((await siri.post(`/stillinger/kasserer/punkt/${item.id}/kryss`, {})).status, 403);
});

test('logo lastes opp og vises på innloggingssiden', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await A.get('/admin');
  const r = await A.submit('/admin/logo', { logo: { blob: new Blob([png], { type: 'image/png' }), name: 'logo.png' } }, { multipart: true });
  assert.match(r.text, /Logoen er lagret/);
  // Lagets logo og navn vises ikke før vi vet hvem som logger inn …
  const anon = new Client(app.base);
  const login = await anon.get('/logg-inn');
  assert.doesNotMatch(login.text, /<img class="logo"/);
  assert.doesNotMatch(login.text, /Østre Bærum Skytterlag<\/h1>/);
  // … steg 1 (e-post) avslører heller ikke laget …
  await anon.post('/logg-inn', { email: 'ada@example.com' });
  const step2 = await anon.get('/logg-inn');
  assert.match(step2.text, /Logger inn som <strong>ada@example.com<\/strong>/);
  assert.doesNotMatch(step2.text, /<img class="logo"/);
  // … men når passordet er godtatt, vises laget på kodesteget
  assert.equal((await anon.post('/logg-inn', { password: 'hemmelig-passord' })).location, '/logg-inn/kode');
  const codeStep = await anon.get('/logg-inn/kode');
  assert.match(codeStep.text, /<img class="logo" src="\/logo/);
  assert.match(codeStep.text, /<h1>Østre Bærum Skytterlag<\/h1>/);
  const img = await fetch(`${app.base}/logo`);
  assert.equal(img.headers.get('content-type'), 'image/png');
});

test('alle hovedsider svarer 200 for administrator', async () => {
  for (const url of [`/dokumenter/${ids.doc}`, '/', '/kalender', '/moter', '/arsmoter', `/moter/${ids.meeting}/protokoll`, '/dokumenter', `/dokumenter?mappe=1`, '/oppgaver', '/arshjul',
    '/arsdokumenter', '/stillinger', '/epost', '/styret', '/medlemmer', `/medlemmer/${ids.ola}`, '/medlemmer/eksport.csv', '/vapen', '/vapen/ammo',
    '/vapen/utlan', '/vapen/utlan/mal', '/treninger', '/stevner', '/admin', '/profil']) {
    const r = await A.get(url);
    assert.equal(r.status, 200, `${url} ga ${r.status}`);
  }
});

test('versjonsnummer vises i appen og på /versjon', async () => {
  const pkg = require('../package.json');
  const r = await fetch(`${app.base}/versjon`);
  const v = await r.json();
  assert.equal(v.version, pkg.version);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  const home = await A.get('/');
  assert.match(home.text, new RegExp(`v${pkg.version.replace(/\./g, '\\.')}`));
  const login = await new Client(app.base).get('/logg-inn');
  assert.match(login.text, /class="app-version/);
});

test('SkytterNorge: Skytterboka indekseres fra PDF og søk viser hvilke sider teksten står på', async () => {
  const page = await A.get('/skytternorge/skytterboka');
  assert.equal(page.status, 200);
  assert.match(page.text, /Skytterboka 2027/);
  assert.match(page.text, /e\.issuu\.com\/embed\.html\?d=skytterboka_2027&amp;u=dfs\.no/);
  const book = app.db.prepare("SELECT * FROM reference_books WHERE title = 'Skytterboka 2027'").get();
  const pdf = makePdf([
    ['Skytterboka 2027', 'Innhold'],
    ['Skyteleder skal sikre banen', 'for skyting starter.'],
    ['Ungdomsarbeid og rekruttering'],
    ['Skytelederen har ansvar for sikkerheten.', 'Standplassleder bistår skyteleder.'],
  ]);
  const r = await A.submit(`/skytternorge/skytterboka/${book.id}/pdf`, { pdf: { blob: new Blob([pdf], { type: 'application/pdf' }), name: 'skytterboka_2027.pdf' } }, { multipart: true });
  assert.match(r.text, /klar for søk: 4 av 4 sider/);
  assert.equal(app.db.prepare('SELECT f.key FROM documents d JOIN folders f ON f.id = d.folder_id WHERE d.id = (SELECT document_id FROM reference_books WHERE id = ?)').get(book.id).key, 'skytterboka');

  // Ett ord som står flere steder → flere sider (delord treffer «Skytelederen»)
  const s1 = await A.get(`/skytternorge/skytterboka?bok=${book.id}&q=skyteleder`);
  assert.match(s1.text, /3 treff på 2 sider/);
  assert.match(s1.text, /id="treff-\d+-2"/);
  assert.match(s1.text, /id="treff-\d+-4"/);
  assert.match(s1.text, /<mark>Skyteleder<\/mark> skal sikre banen/);
  assert.match(s1.text, /issuu\.com\/dfs\.no\/docs\/skytterboka_2027\/4/);
  // Uttrykk i anførselstegn
  const s2 = await A.get(`/skytternorge/skytterboka?bok=${book.id}&q=${encodeURIComponent('"sikre banen"')}`);
  assert.match(s2.text, /1 treff på 1 side</);
  // Ingen side har begge ordene → delvise treff
  const s3 = await A.get(`/skytternorge/skytterboka?bok=${book.id}&q=${encodeURIComponent('ungdomsarbeid standplassleder')}`);
  assert.match(s3.text, /Ingen side har alle ordene/);
  const s4 = await A.get(`/skytternorge/skytterboka?bok=${book.id}&q=finnesikke`);
  assert.match(s4.text, /Fant ikke «finnesikke»/);
  // Hele siden med uthevet treff, også for bruker med kun lesetilgang
  const siri = await loginAs('siri@example.com');
  const full = await siri.get(`/skytternorge/skytterboka/${book.id}/side/4?q=ansvar`);
  assert.match(full.text, /<mark>ansvar<\/mark>/);
  assert.equal((await siri.post(`/skytternorge/skytterboka/${book.id}`, { title: 'x' })).status, 403);
  // Feil filtype avvises
  await A.get('/skytternorge/skytterboka');
  const bad = await A.submit(`/skytternorge/skytterboka/${book.id}/pdf`, { pdf: { blob: new Blob(['ikke pdf']), name: 'x.pdf' } }, { multipart: true });
  assert.match(bad.text, /ikke en PDF/);
});

test('SkytterNorge: standplasslederinstrukser per program for bane og felt', async () => {
  const list = await A.get('/skytternorge/standplassleder');
  assert.equal(list.status, 200);
  assert.match(list.text, /<h2>Bane<\/h2>/);
  assert.match(list.text, /<h2>Felt<\/h2>/);
  assert.match(list.text, /Felthurtig/);
  assert.match(list.text, /Mangler instruks/);
  const prog = app.db.prepare("SELECT * FROM range_programs WHERE name = 'Felthurtig'").get();
  // Egen mappe og treff fra Skytterboka (indeksert i testen over)
  const page = await A.get(`/skytternorge/standplassleder/${prog.id}`);
  assert.match(page.text, /I Skytterboka/);
  assert.match(page.text, /Side 4/);
  const folder = app.db.prepare('SELECT f.name, p.key FROM range_programs r JOIN folders f ON f.id = r.folder_id JOIN folders p ON p.id = f.parent_id WHERE r.id = ?').get(prog.id);
  assert.deepEqual({ ...folder }, { name: 'Bane – Felthurtig', key: 'standplassleder' });

  await A.post(`/skytternorge/standplassleder/${prog.id}`, { name: 'Felthurtig', discipline: 'bane', instruction: 'Kommando 1\nKommando 2', source: 'Skytterboka 2027, s. 4', search_terms: 'standplassleder', reviewed: '1' });
  let row = app.db.prepare('SELECT * FROM range_programs WHERE id = ?').get(prog.id);
  assert.equal(row.instruction, 'Kommando 1\nKommando 2');
  assert.ok(row.reviewed_at);
  // Endret tekst uten ny kontroll fjerner «kontrollert»
  await A.post(`/skytternorge/standplassleder/${prog.id}`, { name: 'Felthurtig', discipline: 'bane', instruction: 'Kommando 1 (endret)', source: 'Skytterboka 2027, s. 4' });
  row = app.db.prepare('SELECT * FROM range_programs WHERE id = ?').get(prog.id);
  assert.equal(row.reviewed_at, null);
  const print = await A.get(`/skytternorge/standplassleder/${prog.id}/skriv-ut`);
  assert.match(print.text, /Standplassleder – Felthurtig/);
  assert.match(print.text, /Kommando 1 \(endret\)/);
  // Kun lesetilgang: kan lese, ikke endre
  const siri = await loginAs('siri@example.com');
  assert.match((await siri.get(`/skytternorge/standplassleder/${prog.id}`)).text, /Kommando 1 \(endret\)/);
  assert.equal((await siri.post(`/skytternorge/standplassleder/${prog.id}`, { instruction: 'x' })).status, 403);
  // Nytt program for felt
  await A.get('/skytternorge/standplassleder');
  const r = await A.post('/skytternorge/standplassleder', { discipline: 'felt', name: 'Feltløype – minne', description: 'Test' });
  assert.equal(r.status, 302);
  assert.ok(app.db.prepare("SELECT 1 FROM range_programs WHERE discipline = 'felt' AND name = 'Feltløype – minne'").get());
});

test('SkytterNorge: Skytebaneguiden og kurskalender med kompetanseoversikt', async () => {
  const g = await A.get('/skytternorge/skytebaneguide');
  assert.match(g.text, /https:\/\/skytebaneguide\.no\//);
  await A.post('/skytternorge/skytebaneguide', { guide_url: 'https://skytebaneguide.no/', own_range_url: 'skytebaneguide.no/bane/123' });
  assert.match((await A.get('/skytternorge/skytebaneguide')).text, /https:\/\/skytebaneguide\.no\/bane\/123/);

  await A.get('/skytternorge/kurs');
  const r = await A.post('/skytternorge/kurs', { title: 'Skytelederkurs', course_type: 'Skyteleder', date: '2026-12-08', start_time: '18:00', signup_deadline: '2026-12-02', location: 'Klubbhuset' });
  const cid = Number(r.location.split('/').pop());
  await A.get(`/skytternorge/kurs/${cid}`);
  await A.post(`/skytternorge/kurs/${cid}/deltakere`, { member_ids: [ids.ola, ids.kari] });
  await A.post(`/skytternorge/kurs/${cid}/deltakere/${ids.ola}`, { status: 'bestatt' });
  const list = await A.get('/skytternorge/kurs');
  assert.match(list.text, /Kompetanse i laget/);
  assert.match(list.text, /Ola Hansen<\/a> <span class="muted">\(2026\)/);
  const cal = await A.get('/kalender?ar=2026&mnd=12');
  assert.match(cal.text, /18:00 Skytelederkurs/);
  assert.match(cal.text, /Påmeldingsfrist kurs: Skytelederkurs/);
  assert.match((await A.get(`/medlemmer/${ids.ola}`)).text, /Skytelederkurs[\s\S]*Bestått/);
});

test('DFS Skytter-ID: spørres om ved innlogging, kan ikke brukes til innlogging, og kan ikke kapre andres', async () => {
  // Ny bruker uten medlem og uten Skytter-ID
  await A.get('/styret');
  await A.post('/styret/brukere', { name: 'Per Ny', email: 'per@example.com', role: 'styre' });
  const tok = inviteToken('per@example.com');
  const per = new Client(app.base);
  const inv = await per.get(`/invitasjon/${tok}`);
  assert.match(inv.text, /DFS Skytter-ID/);
  // Andres Skytter-ID (Kari, annen e-post) avvises
  const bad = await per.post(`/invitasjon/${tok}`, { shooter_id: '1001', password: 'passord-som-er-langt', password2: 'passord-som-er-langt' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /annen e-postadresse/);
  // Uten Skytter-ID: passord lagres, men bruker blir spurt etter innlogging
  const ok = await per.post(`/invitasjon/${tok}`, { password: 'passord-som-er-langt', password2: 'passord-som-er-langt' });
  assert.equal(ok.status, 302);
  // Styremedlem må slå på tofaktor før noe annet (også før Skytter-ID)
  assert.equal((await per.get('/oppgaver')).location, '/profil/tofaktor');
  secrets.set('per@example.com', (await enableTwoFactor(per)).secret);
  const home = await per.get('/oppgaver');
  assert.equal(home.status, 302);
  assert.equal(home.location, '/skytter-id');
  const prompt = await per.get('/skytter-id');
  assert.match(prompt.text, /Registrer DFS Skytter-ID/);
  // «Senere» slipper brukeren videre til siden de skulle til
  const later = await per.post('/skytter-id', { later: '1' });
  assert.equal(later.location, '/oppgaver');
  assert.equal((await per.get('/oppgaver')).status, 200);
  // Ved ny innlogging spørres det igjen; nå registreres ID og et medlem opprettes
  const per2 = await loginAs('per@example.com');
  assert.equal((await per2.get('/')).location, '/skytter-id');
  await per2.get('/skytter-id');
  const saved = await per2.post('/skytter-id', { shooter_id: '55 66 77' });
  assert.equal(saved.status, 302);
  const m = app.db.prepare("SELECT m.* FROM users u JOIN members m ON m.id = u.member_id WHERE u.email = 'per@example.com'").get();
  assert.equal(m.shooter_id, '556677');
  assert.equal(m.first_name, 'Per');
  assert.equal((await per2.get('/')).status, 200);
  assert.match((await per2.get('/profil')).text, /556677/);
  // Skytter-ID kan ikke brukes til innlogging – bare e-post
  const c = new Client(app.base);
  await c.get('/logg-inn');
  assert.equal((await c.post('/logg-inn', { email: '556677', password: 'passord-som-er-langt' })).status, 401);
});

test('les inn styre og utvalg fra tekst kopiert fra MittDFS', async () => {
  const text = [
    'Styret',
    'Leder: Bjørn Ås',
    'Nestleder: Ada Admin',
    'Kasserer\tKari Nordmann\t1001',
    'Våpenansvarlig – Kari Nordmann',
    'Stevneutvalg',
    'Leder: Ola Hansen',
    'Medlem: Siri Lie',
    'Valgkomité',
    'Ukjent Person',
  ].join('\n');
  await A.get('/styret/importer-verv');
  const prev = await A.post('/styret/importer-verv', { text, file: { blob: new Blob([]), name: '' } }, { multipart: true });
  assert.equal(prev.status, 200);
  assert.match(prev.text, /Forhåndsvisning \(7 rader\)/);
  assert.match(prev.text, /Funnet via Skytter-ID/);
  assert.match(prev.text, /Stevneutvalg/);
  // Ta med alle rader med medlem; behold forslagene
  const rows = app.platform.db.prepare("SELECT data FROM sessions").all().map((x) => JSON.parse(x.data)).find((d) => d.vervImport).vervImport;
  const include = rows.map((r, i) => (r.memberId && (r.boardRole || r.committee) ? i : null)).filter((x) => x !== null);
  const member = {};
  rows.forEach((r, i) => { member[i] = r.memberId || ''; });
  const body = { include, replace: '1' };
  for (const [i, v] of Object.entries(member)) body[`member[${i}]`] = v;
  const done = await A.submit('/styret/importer-verv/lagre', body);
  assert.match(done.text, /Lest inn: 4 styreverv og 2 plasser i utvalg/);
  const rolesOf = (id) => app.db.prepare('SELECT role FROM member_roles WHERE member_id = ? ORDER BY role').all(id).map((r) => r.role);
  assert.deepEqual(rolesOf(ids.kari), ['kasserer', 'vapenansvarlig']);
  assert.deepEqual(rolesOf(ids.bjorn), ['styreleder']);
  const utv = app.db.prepare("SELECT m.first_name, cm.role FROM committees c JOIN committee_members cm ON cm.committee_id = c.id JOIN members m ON m.id = cm.member_id WHERE c.name = 'Stevneutvalg' ORDER BY cm.role").all();
  assert.deepEqual(utv.map((u) => `${u.first_name}:${u.role}`), ['Ola:Leder', 'Siri:Medlem']);
  const board = await A.get('/styret');
  assert.match(board.text, /<h3>Stevneutvalg<\/h3>/);
  // Ikke-administrator kan ikke lese inn verv
  const kari = await loginAs('kari@example.com');
  assert.equal((await kari.get('/styret/importer-verv')).status, 403);
});

test('medlemsimport fra lagret MittDFS-side (HTML) og innlimt tabell', async () => {
  const page = await A.get('/medlemmer/import');
  assert.match(page.text, /href="https:\/\/mittdfs\.no\/hovedside\/vkskl\/medlemmer\/"/);
  const html = `<html><body><nav><table><tr><td>Meny</td></tr></table></nav>
    <table class="members"><thead><tr><th>Skytter-ID</th><th>Fornavn</th><th>Etternavn</th><th>F&oslash;dt</th><th>E-post</th><th>Mobil</th></tr></thead>
    <tbody><tr><td>2001</td><td>Lise</td><td>B&aelig;kken</td><td>02.02.1990</td><td><a href="mailto:lise@example.com">lise@example.com</a></td><td>900 00 003</td></tr>
    <tr><td>1001</td><td>Kari</td><td>Nordmann</td><td>05.03.1980</td><td>kari.ny@example.com</td><td></td></tr></tbody></table></body></html>`;
  const r = await A.submit('/medlemmer/import', { text: '', file: { blob: new Blob([html], { type: 'text/html' }), name: 'medlemmer.html' } }, { multipart: true });
  assert.match(r.text, /1 nye, 1 oppdatert/);
  const lise = app.db.prepare("SELECT * FROM members WHERE shooter_id = '2001'").get();
  assert.equal(lise.last_name, 'Bækken');
  assert.equal(lise.birth_date, '1990-02-02');
  assert.equal(lise.email, 'lise@example.com');
  assert.equal(app.db.prepare("SELECT email FROM members WHERE shooter_id = '1001'").get().email, 'kari.ny@example.com');
  // Innlimt tabell fra nettleseren (tabulatorseparert)
  await A.get('/medlemmer/import');
  const pasted = 'Skytter-ID\tFornavn\tEtternavn\tE-post\n2002\tTor\tLund\ttor@example.com\n';
  const r2 = await A.submit('/medlemmer/import', { text: pasted, file: { blob: new Blob([]), name: '' } }, { multipart: true });
  assert.match(r2.text, /1 nye, 0 oppdatert/);
});

test('nivåer: Skytterlagadmin tildeler Tillitsvalgt/Revisor, og Revisor kan lese men ikke endre', async () => {
  const styret = await A.get('/styret');
  assert.match(styret.text, /Skytterlagadmin/);
  assert.match(styret.text, /Tillitsvalgt/);
  assert.match(styret.text, /Revisor/);
  const siri = await loginAs('siri@example.com');
  // Revisor leser medlemmer, våpen og ammo
  for (const url of ['/medlemmer', `/medlemmer/${ids.ola}`, '/vapen', '/vapen/ammo', '/vapen/utlan', '/moter']) {
    assert.equal((await siri.get(url)).status, 200, url);
  }
  const ms = await siri.get(`/medlemmer/${ids.ola}`);
  assert.doesNotMatch(ms.text, /action="\/medlemmer\/\d+"/);
  // …men kan ikke endre eller sende e-post
  assert.equal((await siri.get('/medlemmer/ny')).status, 403);
  assert.equal((await siri.get('/medlemmer/import')).status, 403);
  const m = app.db.prepare('SELECT * FROM members WHERE id = ?').get(ids.ola);
  assert.equal((await siri.post(`/medlemmer/${ids.ola}`, { ...m })).status, 403);
  assert.equal((await siri.post('/vapen/ammo', { kind: 'kjop', ammo_type_id: 1, quantity: 5 })).status, 403);
  assert.equal((await siri.get('/epost/ny')).status, 403);
  // Bare Skytterlagadmin kan endre nivåer
  const kari = await loginAs('kari@example.com');
  const siriUser = app.db.prepare('SELECT * FROM users WHERE email = ?').get('siri@example.com');
  assert.equal((await kari.post(`/styret/brukere/${siriUser.id}`, { role: 'admin', active: '1' })).status, 403);
  await A.get('/styret');
  await A.post(`/styret/brukere/${siriUser.id}`, { name: siriUser.name, email: siriUser.email, role: 'styre', active: '1', member_id: siriUser.member_id });
  assert.equal(app.db.prepare('SELECT role FROM users WHERE id = ?').get(siriUser.id).role, 'styre');
  await A.post(`/styret/brukere/${siriUser.id}`, { name: siriUser.name, email: siriUser.email, role: 'les', active: '1', member_id: siriUser.member_id });
  assert.equal(app.db.prepare('SELECT role FROM users WHERE id = ?').get(siriUser.id).role, 'les');
});

test('nivå Valgkomité: ser styret/utvalg, medlemmer med kontaktinfo og SkytterNorge – ikke noe annet', async () => {
  const siriUser = app.db.prepare('SELECT * FROM users WHERE email = ?').get('siri@example.com');
  const kari = await loginAs('kari@example.com');
  assert.equal((await kari.post(`/styret/brukere/${siriUser.id}`, { role: 'valg', active: '1' })).status, 403);
  await A.get('/styret');
  await A.post(`/styret/brukere/${siriUser.id}`, { name: siriUser.name, email: siriUser.email, role: 'valg', active: '1', member_id: siriUser.member_id });
  assert.equal(app.db.prepare('SELECT role FROM users WHERE id = ?').get(siriUser.id).role, 'valg');

  const siri = await loginAs('siri@example.com');
  // Valgkomiteen skriver innstillingen og må derfor ha tofaktor
  assert.equal((await siri.get('/')).location, '/profil/tofaktor');
  secrets.set('siri@example.com', (await enableTwoFactor(siri)).secret);
  const home = await siri.get('/');
  assert.equal(home.status, 302);
  assert.equal(home.headers.get('location'), '/styret');
  const styret = await siri.get('/styret');
  assert.equal(styret.status, 200);
  assert.match(styret.text, /Styret og utvalg/);
  assert.match(styret.text, /Valgkomité/);
  assert.doesNotMatch(styret.text, /href="\/dokumenter"/);
  const ola = app.db.prepare('SELECT * FROM members WHERE id = ?').get(ids.ola);
  const list = await siri.get('/medlemmer');
  assert.equal(list.status, 200);
  if (ola.email) assert.match(list.text, new RegExp(ola.email.replace('.', '\\.')));
  const show = await siri.get(`/medlemmer/${ids.ola}`);
  assert.equal(show.status, 200);
  assert.match(show.text, /E-post:/);
  assert.match(show.text, /Mobil:/);
  assert.doesNotMatch(show.text, /Ammunisjonskjøp/);
  for (const url of ['/skytternorge/skytterboka', '/skytternorge/skytebaneguide', '/skytternorge/standplassleder', '/skytternorge/kurs', '/profil']) {
    assert.equal((await siri.get(url)).status, 200, url);
  }
  for (const url of ['/kalender', '/moter', '/arsmoter', '/dokumenter', '/oppgaver', '/vapen', '/vapen/ammo', '/treninger', '/stevner', '/epost/ny', '/admin', '/styret/brukere', '/arsdokumenter', '/stillinger']) {
    assert.equal((await siri.get(url)).status, 403, url);
  }
  // Dokumenter som er delt direkte med brukeren kan leses, ellers ikke
  assert.equal((await siri.get(`/dokumenter/${ids.doc}`)).status, 200);
  app.db.prepare('DELETE FROM document_permissions WHERE document_id = ? AND user_id = ?').run(ids.doc, siriUser.id);
  assert.notEqual((await siri.get(`/dokumenter/${ids.doc}`)).status, 200);
  // Kan ikke endre noe
  assert.equal((await siri.post(`/medlemmer/${ids.ola}`, { ...ola })).status, 403);
  assert.equal((await siri.post('/skytternorge/kurs', { title: 'Test' })).status, 403);
});

test('årsberetning: valgkomité, ungdomsleder og revisor skriver og godkjenner egne avsnitt', async () => {
  const { canEditSection } = require('../src/report-sections');
  assert.equal(canEditSection({ role: 'les', boardRoles: [] }, 'revisjon'), true);
  assert.equal(canEditSection({ role: 'admin', boardRoles: [] }, 'revisjon'), false);
  assert.equal(canEditSection({ role: 'styre', boardRoles: ['valgkomite'] }, 'valgkomite'), true);

  const url = '/arsdokumenter/2026/beretning/valgkomite';
  const siri = await loginAs('siri@example.com'); // nivå Valgkomité
  const kari = await loginAs('kari@example.com'); // tillitsvalgt
  const redirect = await siri.get('/arsdokumenter/beretning/valgkomite?ar=2026');
  assert.equal(redirect.location, url);
  const page = await siri.get(url);
  assert.equal(page.status, 200);
  assert.match(page.text, /Valgkomiteens innstilling til årsmøtet høsten 2026/);
  assert.match(page.text, /href="\/arsdokumenter\/beretning\/valgkomite"/); // i menyen

  // Utkast er bare synlig for valgkomiteen
  await siri.post(url, { action: 'lagre', text: 'Styreleder: Bjørn Berg – gjenvalg' });
  assert.match((await siri.get(url)).text, /gjenvalg/);
  const report = await A.get('/arsdokumenter/2026/beretning');
  assert.doesNotMatch(report.text, /gjenvalg/);
  assert.match(report.text, /Valgkomiteens innstilling er ikke godkjent ennå/);
  assert.doesNotMatch((await A.get(url)).text, /gjenvalg/);
  // Styret og admin kan ikke skrive i innstillingen
  await A.get(url);
  assert.equal((await A.post(url, { action: 'lagre', text: 'x' })).status, 403);
  await kari.get(url);
  assert.equal((await kari.post(url, { action: 'godkjenn', text: 'x', confirm: '1' })).status, 403);

  // Godkjenning krever avkrysning
  await siri.get(url);
  await siri.post(url, { action: 'godkjenn', text: 'Styreleder: Bjørn Berg – gjenvalg' });
  assert.doesNotMatch((await A.get('/arsdokumenter/2026/beretning')).text, /gjenvalg/);
  await siri.post(url, { action: 'godkjenn', text: 'Styreleder: Bjørn Berg – gjenvalg', confirm: '1', place: 'Bærum' });
  let pub = (await A.get('/arsdokumenter/2026/beretning')).text;
  assert.match(pub, /gjenvalg/);
  assert.match(pub, /Godkjent elektronisk av Siri[^<]*Valgkomiteen[^<]*Bærum/);

  // Redigere godkjent innstilling: endringen publiseres først når den godkjennes på nytt
  await siri.get(url);
  await siri.post(url, { action: 'lagre', text: 'Styreleder: Kari Nordmann – ny' });
  pub = (await A.get('/arsdokumenter/2026/beretning')).text;
  assert.match(pub, /Bjørn Berg – gjenvalg/);
  assert.doesNotMatch(pub, /Kari Nordmann – ny/);
  assert.match((await siri.get(url)).text, /nye endringer venter på godkjenning/);
  await siri.post(url, { action: 'godkjenn', text: 'Styreleder: Kari Nordmann – ny', confirm: '1' });
  pub = (await A.get('/arsdokumenter/2026/beretning')).text;
  assert.match(pub, /Kari Nordmann – ny/);
  assert.doesNotMatch(pub, /Bjørn Berg – gjenvalg/);
  // Trekke tilbake
  await siri.get(url);
  await siri.post(url, { action: 'trekk' });
  assert.doesNotMatch((await A.get('/arsdokumenter/2026/beretning')).text, /Kari Nordmann – ny/);
  await siri.post(url, { action: 'godkjenn', text: 'Styreleder: Kari Nordmann – ny', confirm: '1' });

  // Ungdomsleder og revisor (her via verv)
  app.db.prepare("INSERT OR IGNORE INTO member_roles (member_id, role) VALUES (?, 'ungdomsleder'), (?, 'revisor')").run(ids.kari, ids.kari);
  const uurl = '/arsdokumenter/2026/beretning/ungdom';
  assert.match((await kari.get(uurl)).text, /Ungdomsutvalgets årsberetning for perioden 01\.10\.2025–30\.09\.2026/);
  await kari.post(uurl, { action: 'godkjenn', text: 'Ungdomsgruppen har hatt en god sesong.', confirm: '1' });
  await siri.get(uurl);
  assert.equal((await siri.post(uurl, { action: 'lagre', text: 'x' })).status, 403);
  const rurl = '/arsdokumenter/2026/beretning/revisjon';
  const tpl = (await kari.get(rurl)).text;
  assert.match(tpl, /REVISJONSBERETNING FOR ØSTRE BÆRUM SKYTTERLAG/);
  assert.match(tpl, /for perioden 01\.10\.2025 til 30\.09\.2026/);
  assert.match(tpl, /anbefaler at årsmøtet godkjenner årsregnskapet for Østre Bærum Skytterlag/);
  assert.match(tpl, /Ammunisjonsbeholdning per 30\.09\.2026/);
  assert.doesNotMatch(tpl, /Raumnes/);
  await kari.post(rurl, { action: 'godkjenn', text: 'Regnskapet er revidert uten merknader.', confirm: '1', place: 'Bærum' });
  pub = (await A.get('/arsdokumenter/2026/beretning')).text;
  assert.match(pub, /Ungdomsgruppen har hatt en god sesong/);
  assert.match(pub, /Regnskapet er revidert uten merknader/);
  assert.match(pub, /Kari Nordmann \(Revisor\), Bærum/);

  // Word-utkastet tar med de godkjente avsnittene
  await A.get('/arsdokumenter?ar=2026');
  await A.post('/arsdokumenter/2026/utkast', { type: 'rapport' });
  const doc = app.db.prepare("SELECT id FROM documents WHERE title = 'Årsberetning 2025/26 – utkast'").get();
  const rtf = (await A.get(`/dokumenter/${doc.id}/last-ned`)).text;
  assert.match(rtf, /Revisjonsberetning/);
  assert.match(rtf, /Regnskapet er revidert uten merknader/);
  app.db.prepare("DELETE FROM member_roles WHERE member_id = ? AND role IN ('ungdomsleder','revisor')").run(ids.kari);
});

test('instrukser: sjekklister og årshjul fra lagets instrukser, ammunisjonsansvarlig og standplassleder for bane', async () => {
  const lists = app.db.prepare('SELECT role, COUNT(i.id) AS n FROM checklists c JOIN checklist_items i ON i.checklist_id = c.id GROUP BY c.role').all();
  const n = Object.fromEntries(lists.map((l) => [l.role, l.n]));
  assert.ok(n.ammunisjonsansvarlig === 2 && n.ungdomsleder === 5 && n.valgkomite === 5, JSON.stringify(n));
  assert.ok(app.db.prepare("SELECT 1 FROM annual_items WHERE title = 'Hovedtelling av våpen, deler og ammunisjon' AND month = 9 AND day = 30").get());
  assert.ok(app.db.prepare("SELECT 1 FROM annual_items WHERE title = 'Årsmøte'").get(), 'standard årshjul skal fortsatt være lagt inn');
  const page = await A.get('/stillinger/ammunisjonsansvarlig');
  assert.equal(page.status, 200);
  assert.match(page.text, /Hovedtelling 30\.09/);
  // Ammunisjonsansvarlig kan registrere ammunisjon
  const { boardRoleFromText } = require('../src/verv-import');
  assert.equal(boardRoleFromText('Ammunisjonsansvarlig'), 'ammunisjonsansvarlig');
  assert.equal(boardRoleFromText('Våpen- og ammunisjonsansvarlig'), 'vapenansvarlig');
  const { hasBoardRole } = require('../src/auth');
  assert.equal(hasBoardRole({ role: 'styre', boardRoles: ['ammunisjonsansvarlig'] }, 'vapenansvarlig', 'ammunisjonsansvarlig', 'kasserer'), true);
  // Valgkomiteen ser og krysser av i sin egen sjekkliste, men ikke andres
  const siri = await loginAs('siri@example.com');
  assert.equal((await siri.get('/stillinger/valgkomite')).status, 200);
  assert.equal((await siri.get('/stillinger/kasserer')).status, 403);
  const item = app.db.prepare("SELECT i.id FROM checklist_items i JOIN checklists c ON c.id = i.checklist_id WHERE c.role = 'valgkomite' LIMIT 1").get();
  await siri.get('/stillinger/valgkomite');
  await siri.post(`/stillinger/valgkomite/punkt/${item.id}/kryss`, {});
  assert.ok(app.db.prepare('SELECT done_at FROM checklist_items WHERE id = ?').get(item.id).done_at);
  // Standplassleder: baneinstruksen gjelder 100/200/300 m og innendørs 15/50 m
  const spl = await A.get('/skytternorge/standplassleder');
  assert.match(spl.text, /Gjelder 100 m, 200 m og 300 m ute, og innendørs 15 m og 50 m/);
  assert.doesNotMatch(spl.text, /Innendørs \/ miniatyr 15 m/);
});

test('regnskapsår: velges under Administrasjon og styrer årsdokumenter og statistikk', async () => {
  const { fiscalPeriod, fiscalYearOf } = require('../src/fiscal');
  const { setSetting } = require('../src/db');
  const { yearStats } = require('../src/routes/yearly');
  // Standard er 1.10–30.9
  assert.deepEqual([fiscalPeriod(app.db, 2026).from, fiscalPeriod(app.db, 2026).to, fiscalPeriod(app.db, 2026).name], ['2025-10-01', '2026-09-30', '2025/26']);
  assert.equal(fiscalYearOf(app.db, '2025-10-01'), 2026);
  assert.equal(fiscalYearOf(app.db, '2025-09-30'), 2025);
  const t1 = app.db.prepare("INSERT INTO trainings (title, date, discipline) VALUES ('Høsttrening', '2025-11-04', 'Regnskapsårtest')").run().lastInsertRowid;
  const count = (y) => (yearStats(app.db, y).trainings.find((t) => t.discipline === 'Regnskapsårtest') || { n: 0 }).n;
  assert.equal(count(2026), 1);
  assert.equal(count(2025), 0);
  // Admin velger 1.11–31.10
  await A.get('/admin');
  assert.match((await A.get('/admin')).text, /1\. oktober – 30\. september \(vanligst\)/);
  await A.post('/admin/innstillinger', { club: 'Østre Bærum Skytterlag', fiscal_start: '11' });
  assert.deepEqual([fiscalPeriod(app.db, 2026).from, fiscalPeriod(app.db, 2026).to], ['2025-11-01', '2026-10-31']);
  assert.equal(count(2026), 1);
  // …og kalenderår: høsttreningen 2025 hører da til 2025
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Østre Bærum Skytterlag', fiscal_start: '1' });
  assert.equal(fiscalPeriod(app.db, 2026).name, '2026');
  assert.equal(count(2026), 0);
  assert.equal(count(2025), 1);
  const page = await A.get('/arsdokumenter?ar=2025');
  assert.match(page.text, /Regnskapsår 01\.01\.2025–31\.12\.2025/);
  assert.match((await A.get('/vapen/ammo?ar=2025')).text, /Regnskapsår 01\.01\.2025–31\.12\.2025/);
  // Ugyldig valg ignoreres
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Østre Bærum Skytterlag', fiscal_start: '7' });
  assert.equal(fiscalPeriod(app.db, 2026).start, 1);
  setSetting(app.db, 'fiscal_start_month', '10');
  app.db.prepare('DELETE FROM trainings WHERE id = ?').run(t1);
});

/** Leser en zip-fil (sentral katalog) og returnerer { navn: Buffer }. */
function unzip(buf) {
  const zlib = require('node:zlib');
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'mangler slutten av zip-filen');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(dataStart, dataStart + csize);
    const data = method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body);
    assert.equal(zlib.crc32(data), crc, `feil sjekksum for ${name}`);
    out[name] = data;
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

test('sikkerhetskopi: Skytterlagadmin laster ned database og vedlegg som zip', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  await A.get('/admin');
  assert.match((await A.get('/admin')).text, /Ingen sikkerhetskopi tatt ennå/);
  const full = await A.post('/admin/sikkerhetskopi', { vedlegg: '1' });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'application/zip');
  assert.match(full.headers.get('content-disposition'), /attachment; filename="styreapp-sikkerhetskopi-\d{4}-\d{2}-\d{2}\.zip"/);
  const files = unzip(full.buf);
  assert.match(files['LESMEG.txt'].toString(), /Slik legges kopien tilbake/);
  const uploads = Object.keys(files).filter((n) => n.startsWith('uploads/'));
  assert.equal(uploads.length, fs.readdirSync(app.platform.uploadDir(1)).length);
  assert.ok(uploads.length > 0);
  // Databasen i kopien kan åpnes, har dataene, men ingen innloggingsøkter
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-restore-'));
  fs.writeFileSync(path.join(dir, 'styreapp.db'), files['styreapp.db']);
  const copy = new DatabaseSync(path.join(dir, 'styreapp.db'));
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM members').get().n, app.db.prepare('SELECT COUNT(*) AS n FROM members').get().n);
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.ok(app.platform.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n > 0, 'appens egne økter skal ikke røres');
  copy.close();
  fs.rmSync(dir, { recursive: true, force: true });
  // Bare databasen
  await A.get('/admin');
  const small = await A.post('/admin/sikkerhetskopi', {});
  const smallFiles = unzip(small.buf);
  assert.deepEqual(Object.keys(smallFiles).sort(), ['LESMEG.txt', 'styreapp.db']);
  assert.match((await A.get('/admin')).text, /Sist tatt .* av Ada Admin \(bare database/);
  // Andre enn Skytterlagadmin får ikke kopi, og CSRF kreves
  const kari = await loginAs('kari@example.com');
  await kari.get('/');
  assert.equal((await kari.post('/admin/sikkerhetskopi', { vedlegg: '1' })).status, 403);
  const noCsrf = await fetch(app.base + '/admin/sikkerhetskopi', { method: 'POST', headers: { cookie: A.cookie }, body: new URLSearchParams({ vedlegg: '1' }), redirect: 'manual' });
  assert.equal(noCsrf.status, 403);
});

test('sikkerhetskopi: lesbar kopi for Word, Excel og Obsidian med lenker som virker', async () => {
  const path = require('node:path');
  await A.get('/admin');
  const r = await A.post('/admin/sikkerhetskopi', { vedlegg: '1', lesbar: '1' });
  assert.equal(r.status, 200);
  const files = unzip(r.buf);
  const names = Object.keys(files);
  assert.ok(files['styreapp.db'], 'databasen skal fortsatt være med');
  assert.ok(files['Lesbar/Start her.md']);
  assert.ok(files['Lesbar/.obsidian/app.json']);
  assert.match(files['LESMEG.txt'].toString(), /Open folder as vault/);
  // Excel: BOM, semikolon og æøå
  const members = files['Lesbar/Medlemmer.csv'].toString('utf8');
  assert.equal(members.charCodeAt(0), 0xfeff);
  assert.match(members, /^﻿Fornavn;Etternavn;Skytter-ID/);
  assert.match(members, /Bjørn/);
  for (const f of ['Styret og utvalg.csv', 'Våpen og våpendeler.csv', 'Ammunisjon – transaksjoner.csv', 'Utlån.csv', 'Årshjul.md', 'Oppgaver.md']) assert.ok(files[`Lesbar/${f}`], f);
  // Dokumenter med riktige navn i mappetreet
  const budget = names.find((n) => /^Lesbar\/Dokumenter\/Større saker\/Budsjett 2027\.txt$/.test(n));
  assert.ok(budget, names.filter((n) => n.includes('Dokumenter')).join('\n'));
  const docCount = app.db.prepare('SELECT COUNT(*) AS n FROM documents WHERE current_version_id IS NOT NULL').get().n;
  const docNames = names.filter((n) => n.startsWith('Lesbar/Dokumenter/'));
  // Opplastede Word/RTF-filer kan i tillegg få en PDF-kopi (når LibreOffice finnes)
  const officeCopies = docNames.filter((n) => n.endsWith('.pdf') && docNames.some((o) => o !== n && o.replace(/\.[^.]+$/, '') === n.slice(0, -4)));
  assert.equal(docNames.length - officeCopies.length, docCount);
  // PDF og Word: protokoller/innkallinger, årsberetning, stillingsinstrukser, lister og signerte dokumenter
  const isPdf = (n) => files[n] && files[n].subarray(0, 5).toString() === '%PDF-';
  const isDocx = (n) => files[n] && files[n].subarray(0, 2).toString() === 'PK' && files[n].includes(Buffer.from('word/document.xml'));
  for (const f of ['Oppgaver.pdf', 'Årshjul.pdf', 'Arbeidslogg.pdf', 'Styret og utvalg.pdf', 'Stillingsinstrukser/Ammunisjonsansvarlig.pdf']) assert.ok(isPdf(`Lesbar/${f}`), f);
  assert.ok(isDocx('Lesbar/Stillingsinstrukser/Ammunisjonsansvarlig.docx'));
  assert.ok(names.some((n) => /^Lesbar\/Møter\/Styremøter\/.* – innkalling\.pdf$/.test(n) && isPdf(n)));
  assert.ok(names.some((n) => /^Lesbar\/Møter\/Styremøter\/.* – innkalling\.docx$/.test(n) && isDocx(n)));
  assert.ok(names.some((n) => /^Lesbar\/Årsberetning\/.*\.pdf$/.test(n) && isPdf(n)));
  assert.ok(names.some((n) => /^Lesbar\/Utlånserklæringer\/.*\.pdf$/.test(n) && isPdf(n)));
  assert.ok(names.some((n) => /^Lesbar\/Signerte dokumenter\/Revisjonsberetning .*\.pdf$/.test(n) && isPdf(n)), names.filter((n) => n.includes('Signerte')).join());
  // Møter, årsberetning og stillingsinstrukser som notater
  const meeting = names.find((n) => n.startsWith('Lesbar/Møter/Styremøter/') && n.endsWith('.md'));
  assert.ok(meeting);
  assert.match(files[meeting].toString(), /^---\ntype: "styremøte"/);
  assert.match(files[meeting].toString(), /## Saksliste/);
  const report = names.find((n) => n.startsWith('Lesbar/Årsberetning/'));
  assert.match(files[report].toString(), /Regnskapet er revidert uten merknader/);
  assert.match(files['Lesbar/Stillingsinstrukser/Ammunisjonsansvarlig.md'].toString(), /- \[ \] Hovedtelling 30\.09/);
  // Alle lenker i notatene peker på filer (eller mappen Dokumenter) i kopien
  let checked = 0;
  for (const n of names.filter((x) => x.startsWith('Lesbar/') && x.endsWith('.md'))) {
    for (const m of files[n].toString().matchAll(/\]\(([^)]+)\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(n), decodeURIComponent(m[1])));
      assert.ok(files[target] || names.some((x) => x.startsWith(`${target}/`)), `brutt lenke i ${n}: ${m[1]}`);
      checked++;
    }
  }
  assert.ok(checked > 10, `for få lenker sjekket: ${checked}`);
  // Bare lesbar kopi: ingen database
  await A.get('/admin');
  const only = unzip((await A.post('/admin/sikkerhetskopi', { type: 'lesbar' })).buf);
  assert.ok(!only['styreapp.db']);
  assert.ok(!Object.keys(only).some((n) => n.startsWith('uploads/')));
  assert.ok(only['Lesbar/Start her.md']);
  assert.match((await A.get('/admin')).text, /lesbar kopi/);
});

test('sikkerhet: tofaktor ved innlogging, reservekoder og krav for Skytterlagadmin', async () => {
  // Ada (Skytterlagadmin med tofaktor) logger inn: passord alene slipper ikke inn
  const c = new Client(app.base);
  await c.get('/logg-inn');
  const step1 = await c.post('/logg-inn', { email: 'ada@example.com', password: 'hemmelig-passord' });
  assert.equal(step1.location, '/logg-inn/kode');
  assert.equal((await c.get('/')).location, '/logg-inn');
  await c.get('/logg-inn/kode');
  assert.equal((await c.post('/logg-inn/kode', { code: '000000' })).status, 401);
  const ok = await c.post('/logg-inn/kode', { code: totp.generate(adaSecret, Date.now() + 30000) });
  assert.equal(ok.location, '/');
  assert.equal((await c.get('/')).status, 200);
  // Samme kode kan ikke brukes på nytt
  const c2 = new Client(app.base);
  await c2.get('/logg-inn');
  await c2.post('/logg-inn', { email: 'ada@example.com', password: 'hemmelig-passord' });
  await c2.get('/logg-inn/kode');
  assert.equal((await c2.post('/logg-inn/kode', { code: totp.generate(adaSecret, Date.now() + 30000) })).status, 401);
  // Skytterlagadmin kan ikke slå av tofaktor
  await c.get('/profil/tofaktor');
  await c.post('/profil/tofaktor', { action: 'slaav', password: 'hemmelig-passord', code: totp.generate(adaSecret, Date.now() - 30000) });
  assert.equal(app.platform.db.prepare("SELECT totp_enabled FROM accounts WHERE email = 'ada@example.com'").get().totp_enabled, 1);

  // Kari (tillitsvalgt) har tofaktor fordi hun kan endre ting. Hun lager nye reservekoder og logger inn med én
  const kari = await loginAs('kari@example.com');
  assert.equal((await kari.get('/')).status, 200);
  const secret = secrets.get('kari@example.com');
  app.platform.db.prepare("UPDATE accounts SET totp_last_step = NULL WHERE email = 'kari@example.com'").run();
  await kari.get('/profil/tofaktor');
  const fresh = await kari.post('/profil/tofaktor', { action: 'reservekoder', code: totp.generate(secret) });
  const codes = [...fresh.text.matchAll(/<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/g)].map((m) => m[1]);
  assert.equal(codes.length, 10);
  // Tofaktor kan ikke slås av når rollen krever det (og hun ikke har passkey)
  app.platform.db.prepare("UPDATE accounts SET totp_last_step = NULL WHERE email = 'kari@example.com'").run();
  await kari.get('/profil/tofaktor');
  await kari.post('/profil/tofaktor', { action: 'slaav', password: 'passord-som-er-langt', code: totp.generate(secret) });
  assert.equal(app.platform.db.prepare("SELECT totp_enabled FROM accounts WHERE email = 'kari@example.com'").get().totp_enabled, 1);
  const k2 = new Client(app.base);
  await k2.get('/logg-inn');
  await k2.post('/logg-inn', { email: 'kari@example.com', password: 'passord-som-er-langt' });
  await k2.get('/logg-inn/kode');
  assert.equal((await k2.post('/logg-inn/kode', { code: codes[0].toLowerCase() })).location, '/');
  const k3 = new Client(app.base);
  await k3.get('/logg-inn');
  await k3.post('/logg-inn', { email: 'kari@example.com', password: 'passord-som-er-langt' });
  await k3.get('/logg-inn/kode');
  assert.equal((await k3.post('/logg-inn/kode', { code: codes[0] })).status, 401, 'reservekoder er engangskoder');
  // Skytterlagadmin nullstiller tofaktor for Kari (mistet mobil) – Kari logges ut og varsles
  const kariId = app.db.prepare("SELECT id FROM users WHERE email = 'kari@example.com'").get().id;
  app.sent.length = 0;
  await A.get('/styret');
  await A.post(`/styret/brukere/${kariId}/nullstill-tofaktor`, {});
  assert.equal(app.platform.db.prepare('SELECT totp_enabled FROM accounts WHERE id = ?').get(kariId).totp_enabled, 0);
  assert.equal((await k2.get('/')).location, '/logg-inn');
  assert.ok(app.sent.some((m) => m.to === 'kari@example.com' && /tofaktorinnlogging er nullstilt/.test(m.subject)));
  assert.ok(secret);

  // Ny Skytterlagadmin uten tofaktor stoppes til det er satt opp
  const kariUser = app.db.prepare('SELECT * FROM users WHERE id = ?').get(kariId);
  await A.get('/styret');
  await A.post(`/styret/brukere/${kariId}`, { name: kariUser.name, email: kariUser.email, role: 'admin', active: '1', member_id: kariUser.member_id });
  assert.ok(app.sent.some((m) => m.to === 'kari@example.com' && /tilgangsnivået ditt er endret/.test(m.subject) && /Skytterlagadmin/.test(m.text)));
  const kAdmin = await loginAs('kari@example.com');
  assert.equal((await kAdmin.get('/')).location, '/profil/tofaktor');
  assert.equal((await kAdmin.get('/dokumenter')).location, '/profil/tofaktor');
  await kAdmin.get('/profil/tofaktor');
  assert.equal((await kAdmin.post('/admin/innstillinger', { club: 'Hacket' })).status, 403);
  await A.get('/styret');
  await A.post(`/styret/brukere/${kariId}`, { name: kariUser.name, email: kariUser.email, role: 'styre', active: '1', member_id: kariUser.member_id });
  // Også som tillitsvalgt må Kari sette opp tofaktor på nytt
  assert.equal((await kAdmin.get('/')).location, '/profil/tofaktor');
  secrets.set('kari@example.com', (await enableTwoFactor(kAdmin)).secret);
  assert.equal((await kAdmin.get('/')).status, 200);
});

test('sikkerhet: e-postvarsler, utlogging ved inaktivitet og HSTS', async () => {
  // Innlogging fra ny enhet gir e-post – samme enhet gir ikke ny e-post
  app.sent.length = 0;
  const kari = await loginAs('kari@example.com');
  assert.ok(app.sent.some((m) => m.to === 'kari@example.com' && /ny enhet/.test(m.subject)), JSON.stringify(app.sent.map((m) => m.subject)));
  app.sent.length = 0;
  await kari.post('/logg-ut', {});
  await kari.get('/logg-inn');
  await kari.post('/logg-inn', { email: 'kari@example.com', password: 'passord-som-er-langt' });
  await secondFactor(kari, 'kari@example.com');
  assert.equal(app.sent.filter((m) => /ny enhet/.test(m.subject)).length, 0);
  assert.match((await kari.get('/profil')).text, /Enheter du har logget inn fra/);

  // Passordbytte: e-post, og andre økter logges ut
  const other = await loginAs('kari@example.com');
  await kari.get('/profil');
  await kari.post('/profil/passord', { current: 'passord-som-er-langt', password: 'nytt-langt-passord', password2: 'nytt-langt-passord' });
  assert.ok(app.sent.some((m) => m.to === 'kari@example.com' && /passordet ditt er endret/.test(m.subject)));
  assert.equal((await other.get('/')).location, '/logg-inn');
  assert.equal((await kari.get('/')).status, 200);
  await kari.get('/profil');
  await kari.post('/profil/passord', { current: 'nytt-langt-passord', password: 'passord-som-er-langt', password2: 'passord-som-er-langt' });

  // Automatisk utlogging etter 8 timer uten aktivitet
  const sid = decodeURIComponent(kari.jar.get('styreapp.sid')).slice(2).split('.')[0];
  const row = app.platform.db.prepare('SELECT data FROM sessions WHERE sid = ?').get(sid);
  const data = JSON.parse(row.data);
  data.lastActivity = Date.now() - 9 * 3600 * 1000;
  app.platform.db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(data), sid);
  const timedOut = await kari.get('/dokumenter');
  assert.equal(timedOut.location, '/logg-inn');
  assert.match((await kari.get('/logg-inn')).text, /logget ut etter 8 timer uten aktivitet/);

  // HSTS bare over HTTPS (bak proxy som setter X-Forwarded-Proto)
  const https = await fetch(`${app.base}/logg-inn`, { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(https.headers.get('strict-transport-security'), 'max-age=31536000');
  const http = await fetch(`${app.base}/logg-inn`);
  assert.equal(http.headers.get('strict-transport-security'), null);
});

test('arbeidslogg: ferdige oppgaver føres inn, arbeid skrives inn direkte, fordelt på kategorier', async () => {
  const db = app.db;
  const cats = db.prepare('SELECT * FROM work_log_categories ORDER BY sort').all();
  assert.deepEqual(cats.map((c) => c.name), ['Medlemmer', 'Økonomi og regnskap', 'Søknader og tilskudd', 'Våpen, bane og anlegg',
    'Offentlige registre og rapporter', 'Stevner og arrangement', 'Styrearbeid', 'Annet og diverse']);
  const bank = cats.find((c) => c.name === 'Styrearbeid');
  const regnskap = cats.find((c) => c.name === 'Økonomi og regnskap');
  const kari = await loginAs('kari@example.com');
  const kariUser = db.prepare('SELECT * FROM users WHERE email = ?').get('kari@example.com');

  // Oppgave med kategori settes til ferdig → logglinje med oppgavenummer, dato, hvem og innhold
  await kari.get('/oppgaver');
  await kari.post('/oppgaver', { title: 'Bytte disponent på driftskontoen', description: 'Ny kasserer inn, gammel ut.', assignee_id: kariUser.id, category_id: bank.id });
  const task = db.prepare("SELECT * FROM tasks WHERE title = 'Bytte disponent på driftskontoen'").get();
  const done = await kari.submit(`/oppgaver/${task.id}/status`, { status: 'ferdig' });
  assert.match(done.text, new RegExp(`Oppgave #${task.id} er ført i arbeidsloggen`));
  const entry = db.prepare('SELECT * FROM work_log WHERE task_id = ?').get(task.id);
  assert.equal(entry.source, 'oppgave');
  assert.equal(entry.category_id, bank.id);
  assert.equal(entry.performed_name, kariUser.name);
  assert.equal(entry.done_date, new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }));
  assert.match(entry.content, /Ny kasserer inn/);
  // Samme oppgave gir ikke to linjer, og åpnes den igjen, fjernes den urørte linjen
  await kari.post(`/oppgaver/${task.id}/status`, { status: 'pagar' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_log WHERE task_id = ?').get(task.id).n, 0);
  await kari.post(`/oppgaver/${task.id}/status`, { status: 'ferdig' });
  await kari.post(`/oppgaver/${task.id}/status`, { status: 'ferdig' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_log WHERE task_id = ?').get(task.id).n, 1);
  // Oppgavelisten viser nummer og lenke til loggen
  const list = await kari.get('/oppgaver?ferdige=1');
  assert.match(list.text, new RegExp(`#${task.id}`));
  assert.match(list.text, new RegExp(`/arbeidslogg\\?oppgave=${task.id}`));

  // Arbeid skrives inn direkte, også med annen person og koblet til oppgaven
  await kari.get('/arbeidslogg');
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' });
  const r = await kari.submit('/arbeidslogg', { done_date: today, category_id: regnskap.id, performed_by: '', performed_other: 'Regnskapsfører AS',
    content: 'Bokført bilag 41–58 for oktober og avstemt driftskontoen.', reference: 'Bilag 41–58', task_id: task.id });
  assert.match(r.text, /Ført i arbeidsloggen som #\d+/);
  const manual = db.prepare("SELECT * FROM work_log WHERE source = 'manuell' AND reference = 'Bilag 41–58'").get();
  assert.equal(manual.performed_name, 'Regnskapsfører AS');
  assert.equal(manual.task_id, task.id);
  // Krav: innhold, kategori, ikke fremtidig dato
  const before = db.prepare('SELECT COUNT(*) AS n FROM work_log').get().n;
  assert.match((await kari.submit('/arbeidslogg', { done_date: today, category_id: regnskap.id, performed_by: kariUser.id, content: '' })).text, /Skriv hva som ble gjort/);
  assert.match((await kari.submit('/arbeidslogg', { done_date: '2999-01-01', category_id: regnskap.id, performed_by: kariUser.id, content: 'x' })).text, /frem i tid/);
  assert.match((await kari.submit('/arbeidslogg', { done_date: today, category_id: '', performed_by: kariUser.id, content: 'x' })).text, /Velg en kategori/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_log').get().n, before);

  // Filtrering på kategori, oppgave og søk
  const byCat = await kari.get(`/arbeidslogg?kategori=${bank.id}`);
  assert.match(byCat.text, /Bytte disponent/);
  assert.doesNotMatch(byCat.text, /Bokført bilag 41/);
  const byTask = await kari.get(`/arbeidslogg?oppgave=${task.id}`);
  assert.match(byTask.text, /Bytte disponent/);
  assert.match(byTask.text, /Bokført bilag 41/);
  assert.match((await kari.get(`/arbeidslogg?sok=${encodeURIComponent('#' + manual.id)}`)).text, new RegExp(`logg-${manual.id}`));

  // Endring spores: merket som endret, og det gamle innholdet står i aktivitetsloggen
  await kari.post(`/arbeidslogg/${manual.id}`, { done_date: today, category_id: regnskap.id, performed_other: 'Regnskapsfører AS', content: 'Bokført bilag 41–60.', reference: 'Bilag 41–60', task_id: task.id });
  const edited = db.prepare('SELECT * FROM work_log WHERE id = ?').get(manual.id);
  assert.equal(edited.content, 'Bokført bilag 41–60.');
  assert.equal(edited.updated_by, kariUser.id);
  assert.match(db.prepare("SELECT details FROM activity_log WHERE action = 'arbeidslogg-endret' ORDER BY id DESC").get().details, /bilag 41–58/);
  // Endret automatisk linje beholdes når oppgaven åpnes igjen
  const auto = db.prepare("SELECT id FROM work_log WHERE task_id = ? AND source = 'oppgave'").get(task.id);
  await kari.post(`/arbeidslogg/${auto.id}`,
    { done_date: today, category_id: bank.id, performed_by: kariUser.id, content: 'Byttet disponent. Banken bekreftet 2. desember.' });
  assert.ok(db.prepare('SELECT updated_at FROM work_log WHERE id = ?').get(auto.id).updated_at, 'automatisk linje ble ikke endret');
  const reopened = await kari.submit(`/oppgaver/${task.id}/status`, { status: 'apen' });
  assert.match(reopened.text, /er beholdt fordi den er endret/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_log WHERE task_id = ? AND source = 'oppgave'").get(task.id).n, 1);

  // CSV for Excel
  const csvRes = await kari.get(`/arbeidslogg/eksport.csv?oppgave=${task.id}`);
  assert.match(csvRes.headers.get('content-type'), /text\/csv/);
  assert.match(csvRes.text, /Nr\.;Dato;Kategori;Innhold/);
  assert.match(csvRes.text, /Regnskapsfører AS/);

  // Revisor leser og eksporterer, men kan ikke føre inn; bare Skytterlagadmin sletter og styrer kategorier
  db.prepare("UPDATE users SET role = 'les' WHERE email = 'siri@example.com'").run();
  const siri = await loginAs('siri@example.com');
  const sv = await siri.get('/arbeidslogg?ar=alle');
  assert.equal(sv.status, 200);
  assert.match(sv.text, /Bokført bilag 41–60/);
  assert.doesNotMatch(sv.text, /method="post" action="\/arbeidslogg/);
  assert.equal((await siri.post('/arbeidslogg', { done_date: today, category_id: regnskap.id, performed_by: '', performed_other: 'x', content: 'x' })).status, 403);
  assert.equal((await kari.post(`/arbeidslogg/${manual.id}/slett`, {})).status, 403);
  assert.equal((await kari.post('/arbeidslogg/kategorier', { name: 'Dugnad' })).status, 403);
  await A.get('/arbeidslogg');
  await A.post('/arbeidslogg/kategorier', { name: 'Dugnad', description: 'Dugnader på banen' });
  assert.ok(db.prepare("SELECT 1 FROM work_log_categories WHERE name = 'Dugnad'").get());
  await A.post(`/arbeidslogg/${manual.id}/slett`, {});
  assert.equal(db.prepare('SELECT 1 FROM work_log WHERE id = ?').get(manual.id), undefined);
  assert.match(db.prepare("SELECT details FROM activity_log WHERE action = 'arbeidslogg-slettet'").get().details, new RegExp(`#${manual.id}`));
});

test('påminnelser: vises på forsiden, sjekkes av styret og velges inn eller bort av Skytterlagadmin', async () => {
  const db = app.db;
  const rows = db.prepare('SELECT * FROM reminders ORDER BY sort').all();
  assert.deepEqual(rows.map((r) => r.text), ['Er Tripletex ajour? Inngående fakturaer? Bokføring gjort av regnskapsfører?',
    'Har alle medlemmer tilgang til lagets Spond?', 'Er MittDFS oppdatert? Nye medlemssøknader?',
    'Er e-post- og SMS-grupper oppdatert med nye medlemmer?']);
  assert.deepEqual(rows.map((r) => r.responsible), ['kasserer', 'kommunikasjonsansvarlig,ungdomsleder', 'styreleder,nestleder', 'sekretar,styreleder,nestleder']);
  const spond = rows[1];
  const kari = await loginAs('kari@example.com');
  const home = await kari.get('/');
  assert.match(home.text, /Påminnelser/);
  assert.match(home.text, /lagets Spond/);
  assert.match(home.text, /Ikke sjekket ennå/);
  assert.match(home.text, /Ansvarlig: Kasserer/);
  assert.match(home.text, /Ansvarlig: Kommunikasjonsansvarlig \/ Ungdomsleder/);
  assert.doesNotMatch(home.text, /Velg påminnelser/);

  // «Sjekket» lagrer dato og navn og føres i arbeidsloggen under Medlemmer
  const r = await kari.submit(`/paminnelser/${spond.id}/sjekket`, { note: 'To nye inviterte.' });
  assert.match(r.text, /er markert som sjekket og ført i arbeidsloggen/);
  const checked = db.prepare('SELECT * FROM reminders WHERE id = ?').get(spond.id);
  assert.ok(checked.last_checked_at);
  assert.equal(checked.last_checked_by, db.prepare('SELECT id FROM users WHERE email = ?').get('kari@example.com').id);
  const log = db.prepare("SELECT w.*, c.name AS cat FROM work_log w JOIN work_log_categories c ON c.id = w.category_id WHERE w.content LIKE 'Påminnelse sjekket: Har alle%'").get();
  assert.equal(log.cat, 'Medlemmer');
  assert.match(log.content, /To nye inviterte/);
  assert.match((await kari.get('/')).text, /Sist sjekket/);

  // Bare Skytterlagadmin velger påminnelser; Revisor ser dem ikke og kan ikke sjekke
  assert.equal((await kari.post(`/paminnelser/${spond.id}`, { text: 'x', active: '0' })).status, 403);
  assert.equal((await kari.post('/paminnelser', { text: 'x' })).status, 403);
  db.prepare("UPDATE users SET role = 'les' WHERE email = 'siri@example.com'").run();
  const siri = await loginAs('siri@example.com');
  assert.doesNotMatch((await siri.get('/')).text, /lagets Spond/);
  assert.equal((await siri.post(`/paminnelser/${spond.id}/sjekket`, {})).status, 403);

  const adm = await A.get('/admin');
  assert.match(adm.text, /Påminnelser på forsiden/);
  await A.post(`/paminnelser/${spond.id}`, { text: spond.text, details: spond.details, sort: spond.sort, category_id: spond.category_id, active: '0' });
  assert.doesNotMatch((await kari.get('/')).text, /lagets Spond/);
  assert.equal((await kari.post(`/paminnelser/${spond.id}/sjekket`, {})).status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_log WHERE content LIKE 'Påminnelse sjekket: Har alle%'").get().n, 1);
  await A.post(`/paminnelser/${spond.id}`, { text: spond.text, details: spond.details, sort: spond.sort, category_id: spond.category_id, active: '1' });
  assert.match((await kari.get('/')).text, /lagets Spond/);
  await A.post('/paminnelser', { text: 'Er nøkkellisten oppdatert?', responsible: ['baneansvarlig', 'ukjent'] });
  assert.match((await kari.get('/')).text, /nøkkellisten/);
  assert.equal(db.prepare("SELECT responsible FROM reminders WHERE text = 'Er nøkkellisten oppdatert?'").get().responsible, 'baneansvarlig');
  // Den som har vervet, ser «Ditt ansvar» med navnet sitt
  const kariMember = db.prepare("SELECT member_id FROM users WHERE email = 'kari@example.com'").get().member_id;
  if (kariMember) {
    db.prepare("INSERT OR IGNORE INTO member_roles (member_id, role) VALUES (?, 'baneansvarlig')").run(kariMember);
    const mine = (await kari.get('/')).text;
    assert.match(mine, /Ditt ansvar/);
    assert.match(mine, /Ansvarlig: Baneansvarlig \(/);
    db.prepare("DELETE FROM member_roles WHERE member_id = ? AND role = 'baneansvarlig'").run(kariMember);
  }
  const key = db.prepare("SELECT id FROM reminders WHERE text = 'Er nøkkellisten oppdatert?'").get();
  await A.post(`/paminnelser/${key.id}/slett`, {});
  assert.equal(db.prepare('SELECT 1 FROM reminders WHERE id = ?').get(key.id), undefined);

  // Regnskapsprogrammet velges under Organisasjonen, og navnet i påminnelsen følger med
  assert.match((await A.get('/admin')).text, /samarbeider i dag med Tripletex/);
  await A.post('/admin/innstillinger', { accounting_system: 'fiken' });
  assert.match(db.prepare('SELECT text FROM reminders ORDER BY sort LIMIT 1').get().text, /^Er Fiken ajour\?/);
  await A.post('/admin/innstillinger', { accounting_system: 'annet', accounting_other: '' });
  assert.match(db.prepare('SELECT text FROM reminders ORDER BY sort LIMIT 1').get().text, /^Er regnskapet ajour\?/);
  await A.post('/admin/innstillinger', { accounting_system: 'tripletex' });
  assert.match(db.prepare('SELECT details FROM reminders ORDER BY sort LIMIT 1').get().details, /i Tripletex/);
});

test('årshjul: ringer per verv og styret, hjul med 12 måneder, påminnelse 3 uker og 1 uke før frist', async () => {
  const db = app.db;
  const annual = require('../src/annual');
  const ring = (title) => db.prepare('SELECT ring FROM annual_items WHERE title = ?').get(title).ring;
  assert.equal(ring('Momskompensasjon'), 'kasserer');
  assert.equal(ring('Valgkomiteen: oppstart'), 'valgkomite');
  assert.equal(ring('Forberede årsmøtet'), 'styreleder');
  assert.equal(ring('Årsavslutning'), 'styret');

  const page = await A.get('/arshjul');
  assert.equal(page.status, 200);
  assert.match(page.text, /<svg class="wheel"/);
  assert.equal((page.text.match(/class="wml/g) || []).length, 12);
  assert.match(page.text, /Styret og styremøter/);
  assert.match(page.text, /<li><span class="sw r\d"><\/span>Kasserer<\/li>/);

  // En aktivitet i ringen til et verv som en bruker har
  const holder = db.prepare(`SELECT r.role, u.id, u.email, u.name FROM users u JOIN member_roles r ON r.member_id = u.member_id
                             WHERE u.active = 1 AND r.role != 'styreleder' ORDER BY u.id LIMIT 1`).get();
  assert.ok(holder, 'testdata mangler en bruker med verv');
  await A.post('/arshjul', { month: 3, day: 15, title: 'Testfrist for hjulet', description: 'Sjekk at påminnelsen går.', ring: holder.role });
  const item = db.prepare("SELECT * FROM annual_items WHERE title = 'Testfrist for hjulet'").get();
  assert.equal(item.ring, holder.role);
  const mine = () => app.sent.filter((m) => /Testfrist for hjulet/.test(m.subject));
  const run = (now) => annual.runReminders({ db, mailer: { async send(m) { app.sent.push(m); } }, baseUrl: 'https://styre.example', now });

  await run('2027-02-21'); // 22 dager før: for tidlig
  assert.equal(mine().length, 0);
  await run('2027-02-22'); // 3 uker før
  assert.equal(mine().length, 1);
  assert.deepEqual(mine()[0].to, [holder.email]);
  assert.match(mine()[0].text, /frist om 21 dager \(15\.03\.2027\)/);
  assert.match(mine()[0].text, /https:\/\/styre\.example\/arshjul#m3/);
  await run('2027-02-22');
  await run('2027-03-03');
  assert.equal(mine().length, 1, 'samme påminnelse sendes ikke to ganger');
  await run('2027-03-08'); // 1 uke før
  assert.equal(mine().length, 2);
  assert.match(mine()[1].text, /frist om 7 dager/);
  await run('2027-03-14');
  assert.equal(mine().length, 2);

  // Påminnelse også når oppgaven er startet, helt til den er ferdig – til den oppgaven er tildelt
  await A.post('/arshjul/generer', { year: 2028 });
  const task = db.prepare('SELECT * FROM tasks WHERE annual_item_id = ? AND year = 2028').get(item.id);
  assert.equal(task.assignee_id, holder.id, 'oppgaven tildeles den som har vervet');
  db.prepare("UPDATE tasks SET status = 'pagar' WHERE id = ?").run(task.id);
  await run('2028-02-23');
  assert.equal(mine().length, 3);
  assert.deepEqual(mine()[2].to, [holder.email]);
  assert.match(mine()[2].text, /Status: Pågår/);
  db.prepare("UPDATE tasks SET assignee_id = 1 WHERE id = ?").run(task.id);
  await run('2028-03-08');
  assert.equal(mine().length, 4);
  assert.deepEqual(mine()[3].to, ['ada@example.com']);
  assert.match(mine()[3].text, /oppgaver#oppgave-\d+/);
  db.prepare("UPDATE tasks SET status = 'ferdig' WHERE id = ?").run(task.id);
  await run('2028-03-14');
  assert.equal(mine().length, 4, 'ingen påminnelse når oppgaven er ferdig');
  assert.equal(annual.upcoming(db, { now: '2028-03-10' }).filter((u) => u.item.id === item.id).length, 0);

  // Hjulet viser ferdige oppgaver med hake og fristen på forsiden mens den ikke er startet
  assert.match((await A.get('/arshjul?ar=2028')).text, /✓ Testfrist for hjulet/);
  db.prepare('DELETE FROM annual_items WHERE id = ?').run(item.id);
});

test('migrering: eksisterende database får nivået Valgkomité uten å miste brukere', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { openDb } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-mig-'));
  const file = path.join(dir, 'gammel.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE members (id INTEGER PRIMARY KEY, first_name TEXT);
            CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT,
              role TEXT NOT NULL DEFAULT 'styre' CHECK (role IN ('admin','styre','les')), phone TEXT,
              member_id INTEGER REFERENCES members(id) ON DELETE SET NULL, last_seen INTEGER, active INTEGER NOT NULL DEFAULT 1,
              invite_token TEXT, invite_expires TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
            INSERT INTO users (name, email, role) VALUES ('Gammel Admin', 'gammel@example.com', 'admin');`);
  old.close();
  const db = openDb(file);
  assert.equal(db.prepare('SELECT role FROM users WHERE email = ?').get('gammel@example.com').role, 'admin');
  db.prepare("INSERT INTO users (name, email, role) VALUES ('Valg', 'valg@example.com', 'valg')").run();
  assert.throws(() => db.prepare("INSERT INTO users (name, email, role) VALUES ('X', 'x@example.com', 'tull')").run());
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hjelpefunksjoner: Google Kalender-lenke, ICS og RTF', () => {
  const url = new URL(googleCalendarUrl({ title: 'Styremøte', startsAt: '2026-12-03T18:00', location: 'Klubbhuset', guests: ['a@x.no', 'b@x.no'] }));
  assert.equal(url.searchParams.get('dates'), '20261203T180000/20261203T200000');
  assert.equal(url.searchParams.get('add'), 'a@x.no,b@x.no');
  const ics = meetingIcs({ uid: 'x', title: 'Møte; test', startsAt: '2026-12-03T23:30', attendees: [] });
  assert.match(ics, /DTEND;TZID=Europe\/Oslo:20261204T013000/);
  assert.match(ics, /SUMMARY:Møte\\; test/);
  assert.match(toRtf([{ p: 'Ærlig {test}' }]), /\\u198\?rlig \\\{test\\\}/);
});

test('flere organisasjoner: plattformadmin oppretter lag, felles konto velger organisasjon, og data holdes adskilt', async () => {
  // Ada er plattformadministrator (første administrator ved oppsett) og har tofaktor
  const plat = await A.get('/plattform');
  assert.equal(plat.status, 200);
  assert.match(plat.text, /Østre Bærum Skytterlag/);
  const created = await A.post('/plattform/organisasjoner', { name: 'Testforeningen', org_type: 'forening', admin_name: 'Ola Leder', admin_email: 'ola@example.com' });
  assert.equal(created.status, 302);
  const org2 = app.platform.orgs().find((o) => o.name === 'Testforeningen');
  assert.ok(org2);
  assert.equal(org2.org_type, 'forening');
  assert.ok(app.sent.some((m) => m.to === 'ola@example.com' && /Testforeningen er opprettet/.test(m.subject)));

  // Ola velger passord via invitasjonen og havner rett i sin organisasjon (ikke spurt om Skytter-ID)
  const tok = inviteToken('ola@example.com');
  const ola = new Client(app.base);
  const form = await ola.get(`/invitasjon/${tok}`);
  assert.doesNotMatch(form.text, /Skytter-ID/);
  await ola.post(`/invitasjon/${tok}`, { password: 'passord-som-er-langt', password2: 'passord-som-er-langt' });
  assert.match((await ola.get('/profil/tofaktor')).text, /Testforeningen/);
  // Administrator må ha tofaktor før noe annet
  assert.equal((await ola.get('/plattform')).location, '/profil/tofaktor');
  await enableTwoFactor(ola);

  // Ola ser ikke Østre Bærums dokumenter, møter eller medlemmer
  const odb2 = app.platform.orgDb(org2.id);
  assert.equal(odb2.prepare('SELECT COUNT(*) AS n FROM members').get().n, 0);
  assert.notEqual(app.platform.uploadDir(org2.id), app.platform.uploadDir(1));
  assert.equal((await ola.get('/plattform')).status, 403);

  // Ada legges til i Testforeningen med eksisterende konto, og må velge organisasjon ved neste innlogging
  app.platform.addMember(org2.id, { name: 'Ada Admin', email: 'ada@example.com', role: 'les' });
  const adaId = app.platform.accountByEmail('ada@example.com').id;
  assert.equal(app.platform.accountOrgs(adaId).length, 2);
  const c = new Client(app.base);
  await c.get('/logg-inn');
  await c.post('/logg-inn', { email: 'ada@example.com', password: 'hemmelig-passord' });
  // Tidligere tester har brukt opp kodene i tidsvinduet; nullstill sist brukte steg
  app.platform.db.prepare('UPDATE accounts SET totp_last_step = NULL WHERE id = ?').run(adaId);
  await c.get('/logg-inn/kode');
  const two = await c.post('/logg-inn/kode', { code: totp.generate(adaSecret) });
  // Standardvalget er organisasjonen Ada sist var inne i; hun kan bytte selv
  assert.equal(two.location, '/');
  assert.match((await c.get('/')).text, /Østre Bærum Skytterlag/);
  const pick = await c.get('/organisasjon');
  assert.match(pick.text, /Testforeningen/);
  assert.match(pick.text, /Østre Bærum Skytterlag/);
  await c.post(`/organisasjon/${org2.id}`, {});
  const home = await c.get('/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Testforeningen/);
  // Ada er bare lesebruker i Testforeningen og kan ikke administrere den
  assert.equal((await c.get('/admin')).status, 403);
  // Kan ikke bytte til en organisasjon hen ikke er medlem i
  await c.post('/organisasjon/9999', {});
  assert.match((await c.get('/')).text, /Testforeningen/);

  // Ola (admin i Testforeningen) kan ikke endre e-posten til Ada, som også er i et annet styre
  await ola.get('/styret');
  const r = await ola.post(`/styret/brukere/${adaId}`, { name: 'Hacket', email: 'hacker@example.com', role: 'les', active: '1' });
  assert.ok(r.status >= 300);
  assert.equal(app.platform.account(adaId).email, 'ada@example.com');

  // Avsluttet organisasjon: ingen kommer inn lenger
  await A.post(`/plattform/organisasjoner/${org2.id}`, { name: 'Testforeningen', org_type: 'forening', status: 'avsluttet' });
  const after = await ola.get('/');
  assert.equal(after.status, 302);
  // Navnet på laget følger med til plattformen når administrator endrer det
  const name = app.platform.org(1).name;
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Østre Bærum Skytterlag' });
  assert.equal(app.platform.org(1).name, name);
});

test('migrering: eldre installasjon med ett lag blir organisasjon nr. 1, og passord flyttes til plattformen', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openDb } = require('../src/db');
  const { openPlatform } = require('../src/platform');
  const auth = require('../src/auth');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-legacy-'));
  const old = openDb(path.join(dir, 'styreapp.db'));
  old.prepare("INSERT INTO settings (key, value) VALUES ('club_name', 'Gamle Skytterlag')").run();
  old.prepare("INSERT INTO users (name, email, role, password_hash) VALUES ('Leder', 'leder@example.com', 'admin', ?)").run(auth.hashPassword('gammelt-passord'));
  old.prepare("INSERT INTO users (name, email, role, password_hash) VALUES ('Kasserer', 'kasse@example.com', 'styre', ?)").run(auth.hashPassword('annet-passord'));
  old.prepare("INSERT INTO sessions (sid, data, expires) VALUES ('s1', ?, ?)").run(JSON.stringify({ userId: 1 }), Date.now() + 3600000);
  old.close();

  const masterKey = require('node:crypto').randomBytes(32);
  const p = openPlatform(dir, { masterKey });
  const org = p.org(1);
  assert.equal(org.name, 'Gamle Skytterlag');
  assert.equal(org.dir, '.');
  const leder = p.accountByEmail('leder@example.com');
  assert.equal(leder.id, 1);
  assert.equal(leder.platform_admin, 1);
  assert.ok(auth.verifyPassword('gammelt-passord', leder.password_hash));
  assert.equal(p.accountByEmail('kasse@example.com').platform_admin, 0);
  assert.deepEqual(p.accountOrgs(2).map((o) => o.id), [1]);
  // Hemmelighetene ligger ikke lenger i lagets database, og innloggede forblir innlogget i laget
  assert.equal(p.orgDb(1).prepare('SELECT COUNT(*) AS n FROM users WHERE password_hash IS NOT NULL').get().n, 0);
  assert.equal(JSON.parse(p.db.prepare("SELECT data FROM sessions WHERE sid = 's1'").get().data).orgId, 1);
  p.close();
  // Å åpne på nytt endrer ingenting
  const again = openPlatform(dir, { masterKey });
  assert.equal(again.orgs().length, 1);
  assert.ok(auth.verifyPassword('gammelt-passord', again.account(1).password_hash));
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
