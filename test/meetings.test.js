'use strict';
/**
 * Fase 1: dynamisk mal for styremøter (saksliste → protokoll), deltakere fra styret og utvalg,
 * gjester, oppmøte og møteledelse, oppfølging av vedtak. Og: DFS Skytter-ID bare for skytterlag.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');

let app;
let A;
const PW = 'blå-traktor-sover-høyt';
const ids = {};

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Testlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
  const db = app.db;
  const member = (first, last, email) => Number(db.prepare('INSERT INTO members (first_name, last_name, email) VALUES (?, ?, ?)').run(first, last, email).lastInsertRowid);
  ids.leder = member('Lise', 'Leder', 'lise@example.com');
  ids.kasserer = member('Kai', 'Kasserer', 'kai@example.com');
  ids.stevne = member('Stine', 'Stevne', 'stine@example.com');
  db.prepare("INSERT INTO member_roles (member_id, role) VALUES (?, 'styreleder'), (?, 'kasserer')").run(ids.leder, ids.kasserer);
  ids.utvalg = Number(db.prepare("INSERT INTO committees (name) VALUES ('Stevneutvalget')").run().lastInsertRowid);
  db.prepare("INSERT INTO committee_members (committee_id, member_id, role) VALUES (?, ?, 'Leder')").run(ids.utvalg, ids.stevne);
});
after(() => app.close());

test('nytt styremøte med mal: faste saker, styret invitert med verv, nye saker foran Eventuelt', async () => {
  await A.get('/moter/ny');
  const r = await A.post('/moter/ny', { title: 'Styremøte', starts_at: '2027-01-14T18:00', use_template: '1' });
  assert.equal(r.status, 302);
  const id = ids.m1 = Number(r.location.split('/').pop());
  const items = () => app.db.prepare('SELECT number, title, kind, auto FROM meeting_items WHERE meeting_id = ? ORDER BY sort').all(id);
  const first = items();
  assert.equal(first.length, 6);
  assert.equal(first[0].title, 'Godkjenning av innkalling og saksliste');
  assert.equal(first.at(-1).kind, 'eventuelt');
  assert.deepEqual(first.map((i) => i.number), [1, 2, 3, 4, 5, 6]);

  const att = app.db.prepare('SELECT member_id, role, status FROM meeting_attendees WHERE meeting_id = ? ORDER BY member_id').all(id);
  assert.deepEqual(att.map((a) => [a.member_id, a.role, a.status]), [[ids.leder, 'Styreleder', 'innkalt'], [ids.kasserer, 'Kasserer', 'innkalt']]);

  await A.get(`/moter/${id}`);
  await A.post(`/moter/${id}/saker`, { title: 'Innkjøp av skiver', kind: 'vedtak' });
  const after = items();
  assert.equal(after.at(-1).title, 'Eventuelt', 'Eventuelt skal fortsatt være sist');
  assert.equal(after.at(-2).title, 'Innkjøp av skiver');
  assert.deepEqual(after.map((i) => i.number), [1, 2, 3, 4, 5, 6, 7], 'saksnumrene følger rekkefølgen');

  const page = await A.get(`/moter/${id}`);
  assert.match(page.text, /Sak 6\/27 Innkjøp av skiver/);
  assert.match(page.text, /Sak 7\/27 Eventuelt/);
  assert.match(page.text, /Ingen tidligere gjennomførte styremøter er registrert/);
});

test('uten mal blir møtet tomt, og malen kan endres og settes tilbake', async () => {
  await A.get('/moter/ny');
  const r = await A.post('/moter/ny', { title: 'Ekstraordinært styremøte', starts_at: '2027-01-20T18:00' });
  const id = Number(r.location.split('/').pop());
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM meeting_items WHERE meeting_id = ?').get(id).n, 0);

  const page = await A.get('/moter/mal');
  assert.match(page.text, /Godkjenning av protokoll fra forrige styremøte/);
  await A.post('/moter/mal', {
    sort: ['2', '1', '3'], title: ['Saksliste', 'Åpning', ''], kind: ['fast', 'orientering', 'vedtak'],
    auto: ['', '', ''], description: ['', 'Leder ønsker velkommen.', ''],
  });
  const saved = JSON.parse(app.db.prepare("SELECT value FROM settings WHERE key = 'meeting_template_styremote'").get().value);
  assert.deepEqual(saved.map((s) => s.title), ['Åpning', 'Saksliste']);
  await A.post('/moter/mal/standard', {});
  assert.match((await A.get('/moter/mal')).text, /Oppfølging av vedtak og oppgaver/);
});

test('deltakere fra utvalg og gjester, oppmøte, møteledelse og protokoll', async () => {
  const id = ids.m1;
  await A.get(`/moter/${id}`);
  await A.post(`/moter/${id}/deltakere/utvalg`, { committee_id: ids.utvalg });
  const stine = app.db.prepare('SELECT role FROM meeting_attendees WHERE meeting_id = ? AND member_id = ?').get(id, ids.stevne);
  assert.equal(stine.role, 'Stevneutvalget (leder)');
  await A.post(`/moter/${id}/gjester`, { name: 'Rolf Revisor', role: 'Revisor', status: 'til_stede' });
  const guest = app.db.prepare('SELECT id FROM meeting_guests WHERE meeting_id = ?').get(id);
  await A.post(`/moter/${id}/oppmote`, {
    [`a${ids.leder}`]: 'til_stede', [`a${ids.kasserer}`]: 'forfall', [`a${ids.stevne}`]: 'til_stede', [`g${guest.id}`]: 'til_stede',
    chair: 'Lise Leder', secretary: 'Stine Stevne',
  });
  const item = app.db.prepare("SELECT id FROM meeting_items WHERE meeting_id = ? AND title = 'Innkjøp av skiver'").get(id);
  await A.post(`/moter/${id}/saker/${item.id}`, { title: 'Innkjøp av skiver', kind: 'vedtak', decision: 'Det kjøpes 500 skiver.', responsible: 'Kai Kasserer', due_date: '2027-02-01' });
  const p = await A.get(`/moter/${id}/protokoll`);
  assert.match(p.text, /<th>Til stede<\/th><td>Lise Leder \(Styreleder\), Stine Stevne \(Stevneutvalget \(leder\)\)<\/td>/);
  assert.match(p.text, /<th>Forfall<\/th><td>Kai Kasserer \(Kasserer\)<\/td>/);
  assert.match(p.text, /<th>Andre til stede<\/th><td>Rolf Revisor \(Revisor\)<\/td>/);
  assert.match(p.text, /<th>Møteleder<\/th><td>Lise Leder<\/td>/);
  assert.match(p.text, /Ansvarlig: Kai Kasserer · frist 01\.02\.2027/);
  await A.post(`/moter/${id}`.replace(/$/, '/rediger'), { title: 'Styremøte', starts_at: '2027-01-14T18:00', status: 'gjennomfort' });
});

test('neste møte henter forrige protokoll og vedtak som ikke er fulgt opp', async () => {
  await A.get('/moter/ny');
  const r = await A.post('/moter/ny', { title: 'Styremøte', starts_at: '2027-02-11T18:00', use_template: '1' });
  const id = Number(r.location.split('/').pop());
  let page = await A.get(`/moter/${id}`);
  assert.match(page.text, new RegExp(`href="/moter/${ids.m1}/protokoll">Styremøte 14\\.01\\.2027`));
  assert.match(page.text, /Sak 6\/27 Innkjøp av skiver – Kai Kasserer, frist 01\.02\.2027/);
  const old = app.db.prepare("SELECT id FROM meeting_items WHERE title = 'Innkjøp av skiver'").get();
  await A.post(`/moter/${id}/vedtak/${old.id}/fulgt-opp`, {});
  page = await A.get(`/moter/${id}`);
  assert.doesNotMatch(page.text, /Innkjøp av skiver – Kai Kasserer/);
  // Saksnumrene fortsetter gjennom året
  assert.match(page.text, /Sak 8\/27 Godkjenning av innkalling og saksliste/);
});

test('innlogging: bare e-post, ikke DFS Skytter-ID (heller ikke i skytterlag)', async () => {
  const anon = new Client(app.base);
  const login = await anon.get('/logg-inn');
  assert.match(login.text, /<label for="email">E-post<\/label>/);
  assert.doesNotMatch(login.text, /Skytter-ID/);
  assert.equal((await anon.post('/logg-inn', { email: '1234567', password: PW })).status, 401, 'Skytter-ID gir ikke innlogging');

  app.platform.db.prepare("UPDATE orgs SET org_type = 'forening'").run();
  const anon2 = new Client(app.base);
  const page = await anon2.get('/logg-inn');
  assert.match(page.text, /<label for="email">E-post<\/label>/);
  assert.equal((await anon2.post('/logg-inn', { email: '1234567', password: PW })).status, 401, 'Skytter-ID gir ikke innlogging i foreninger');
  assert.equal((await anon2.post('/logg-inn', { email: 'ada@example.com', password: PW })).location, '/logg-inn/kode');
  app.platform.db.prepare("UPDATE orgs SET org_type = 'forening'").run();
});

test('innkalling og protokoll har egen logo og hovedorganisasjonens logo', async () => {
  // Skytterlag: DFS er forhåndsvalgt som hovedorganisasjon
  app.platform.db.prepare("UPDATE orgs SET org_type = 'skytterlag'").run();
  let page = await A.get(`/moter/${ids.m1}/innkalling`);
  assert.match(page.text, /Tilsluttet Det frivillige Skyttervesen \(DFS\)/);
  assert.doesNotMatch(page.text, /logo\/hovedorganisasjon/);

  await A.get('/admin');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const r = await A.post('/admin/hovedorganisasjon', { parent_name: 'Det frivillige Skyttervesen (DFS)', logo: { blob: new Blob([png], { type: 'image/png' }), name: 'dfs.png' } }, { multipart: true });
  assert.equal(r.status, 302);
  const logo = await A.get('/logo/hovedorganisasjon');
  assert.equal(logo.status, 200);
  for (const url of [`/moter/${ids.m1}/innkalling`, `/moter/${ids.m1}/protokoll`]) {
    page = await A.get(url);
    assert.match(page.text, /class="doc-head-parent" src="\/logo\/hovedorganisasjon/);
  }
  assert.match(page.text, /Sak 6\/27 Innkjøp av skiver/);

  // Volleyballklubb: NVBF er standard når laget ikke har valgt selv
  app.db.prepare("DELETE FROM settings WHERE key = 'parent_org_name'").run();
  app.platform.db.prepare("UPDATE orgs SET org_type = 'volleyballklubb'").run();
  assert.match((await A.get(`/moter/${ids.m1}/protokoll`)).text, /Tilsluttet Norges Volleyballforbund \(NVBF\)/);
  app.platform.db.prepare("UPDATE orgs SET org_type = 'forening'").run();
});

test('tilvalg Skytterlag: Skytter-ID bare når tilvalget er valgt og godkjent', async () => {
  const noShooterId = async () => {
    assert.doesNotMatch((await A.get('/medlemmer/ny')).text, /Skytter-ID/);
    assert.doesNotMatch((await A.get('/medlemmer')).text, /Skytter-ID/);
    assert.doesNotMatch((await A.get('/profil')).text, /Skytter-ID/);
    assert.equal((await A.get('/skytter-id')).status, 404);
  };
  // Nytt lag: heter forening, og tilvalget er ikke slått på
  assert.equal(app.platform.hasAddon(1, 'skytterlag'), false);
  assert.equal(app.platform.org(1).org_type, 'forening');
  assert.match((await A.get('/styret')).text, /Foreningsadmin/);
  assert.doesNotMatch((await A.get('/styret')).text, /Skytterlagadmin/);
  await noShooterId();
  // Foreningen kan kalle seg klubb eller lag
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Testlaget', org_noun: 'klubb', fiscal_start: '1' });
  assert.match((await A.get('/styret')).text, /Klubbadmin/);
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Testlaget', org_noun: 'lag', fiscal_start: '1' });
  assert.match((await A.get('/styret')).text, /Lagadmin/);
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Testlaget', org_noun: 'tull', fiscal_start: '1' });
  assert.match((await A.get('/styret')).text, /Lagadmin/, 'ukjent valg ignoreres');
  // Skytter-ID i et skjema blir ikke lagret uten tilvalget
  await A.get(`/medlemmer/${ids.leder}`);
  await A.post(`/medlemmer/${ids.leder}`, { first_name: 'Lise', last_name: 'Leder', shooter_id: '777', active: '1' });
  assert.equal(app.db.prepare('SELECT shooter_id FROM members WHERE id = ?').get(ids.leder).shooter_id, null);

  // Godkjenning på pause: laget slår tilvalget på og av selv
  await A.get('/admin');
  await A.post('/admin/tilvalg/skytterlag', {});
  assert.equal(app.platform.hasAddon(1, 'skytterlag'), true);
  await A.get('/skytter-id');
  await A.post('/skytter-id', { later: '1' });
  assert.match((await A.get('/admin')).text, /Status:<\/strong> På/);
  // Med tilvalget heter foreningen skytterlag
  assert.equal(app.platform.org(1).org_type, 'skytterlag');
  assert.match((await A.get('/styret')).text, /Skytterlagadmin/);
  assert.match((await A.get('/admin')).text, /Skytterlag<\/strong> – følger av tilvalget/);
  assert.doesNotMatch((await A.get('/plattform')).text, /Tilvalg som venter/);
  // Å slå av krever bekreftelse etter en advarsel
  await A.get('/admin');
  const warn = await A.post('/admin/tilvalg/skytterlag', { action: 'av' });
  assert.equal(warn.status, 200);
  assert.match(warn.text, /Advarsel:[\s\S]*gjelder hele organisasjonen[\s\S]*utilgjengelige/);
  assert.match(warn.text, /name="bekreft" value="1"/);
  assert.equal(app.platform.hasAddon(1, 'skytterlag'), true, 'ikke slått av før bekreftelse');
  await A.post('/admin/tilvalg/skytterlag', { action: 'av', bekreft: '1' });
  assert.equal(app.platform.hasAddon(1, 'skytterlag'), false);
  await noShooterId();
  assert.equal(app.platform.org(1).org_type, 'forening');
  assert.match((await A.get('/styret')).text, /Lagadmin/, 'eget valg brukes igjen når tilvalget slås av');
  await A.get('/admin');
  await A.post('/admin/innstillinger', { club: 'Testlaget', org_noun: 'forening', fiscal_start: '1' });
  assert.match((await A.get('/styret')).text, /Foreningsadmin/);

  // Med godkjenning slått på: søk → avslå → søk på nytt → godkjenn
  app.platform.addonApproval = true;
  await A.get('/admin');
  await A.post('/admin/tilvalg/skytterlag', {});
  await A.get('/plattform');
  await A.post('/plattform/organisasjoner/1/tilvalg/skytterlag', { decision: 'avslå' });
  assert.match((await A.get('/admin')).text, /Ikke godkjent[\s\S]*Søk på nytt/);
  await noShooterId();
  await A.post('/admin/tilvalg/skytterlag', {});
  assert.equal(app.platform.addons(1).skytterlag.status, 'sokt');
  await A.get('/plattform');
  await A.post('/plattform/organisasjoner/1/tilvalg/skytterlag', { decision: 'godkjenn' });
  assert.equal(app.platform.hasAddon(1, 'skytterlag'), true);
  assert.equal((await A.get('/skytter-id')).status, 200);
  assert.match((await A.get('/medlemmer')).text, /<th>Skytter-ID<\/th>/);
  assert.equal((await A.get('/medlemmer/ny')).location, '/medlemmer', 'medlemmer hentes fra MittDFS');
  assert.match((await A.get('/plattform')).text, /Tilvalg: Skytterlag \(DFS\)/);

  // Plattformadministrator slår av tilvalget: Skytter-ID skjules igjen
  await A.post('/plattform/organisasjoner/1/tilvalg/skytterlag', { decision: 'slå av' });
  await noShooterId();
  const log = app.platform.db.prepare("SELECT action FROM platform_log WHERE action LIKE 'tilvalg%' ORDER BY id").all().map((r) => r.action);
  app.platform.addonApproval = false;
  assert.deepEqual(log, ['tilvalg-slått-på', 'tilvalg-slått-av', 'tilvalg-søkt', 'tilvalg-avslått', 'tilvalg-søkt', 'tilvalg-godkjent', 'tilvalg-avslått']);
});

test('eksisterende skytterlag beholder Skytter-ID når tilvalgene innføres', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const { openPlatform } = require('../src/platform');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-addon-'));
  // Plattformdatabase fra før tilvalgene: to organisasjoner
  const old = new DatabaseSync(path.join(dir, 'platform.db'));
  old.exec(`CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, org_type TEXT NOT NULL DEFAULT 'skytterlag', dir TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'aktiv', created_at TEXT NOT NULL DEFAULT (datetime('now')));
            INSERT INTO orgs (id, name, org_type, dir) VALUES (1, 'Gamle skytterlag', 'skytterlag', 'orgs/1'), (2, 'Volleyklubben', 'volleyballklubb', 'orgs/2');`);
  old.close();
  const p = openPlatform(dir, { masterKey: require('node:crypto').randomBytes(32), log: { info() {}, warn() {}, error() {}, log() {} } });
  try {
    assert.equal(p.hasAddon(1, 'skytterlag'), true);
    assert.equal(p.hasAddon(2, 'skytterlag'), false);
    // Nye organisasjoner får ikke tilvalget automatisk
    const id = p.createOrg({ name: 'Nytt skytterlag', orgType: 'skytterlag' });
    assert.equal(p.hasAddon(id, 'skytterlag'), false);
  } finally {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
