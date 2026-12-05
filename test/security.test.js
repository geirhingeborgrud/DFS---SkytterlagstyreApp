'use strict';
/**
 * Innloggingstiltak i versjon 2.0:
 *  passordregler, tofaktor for alle med skrivetilgang, kontosperre, maks øktlengde,
 *  ny bekreftelse før følsomme handlinger, innloggingslogg og passkeys.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const { SoftAuthenticator } = require('./webauthn-fixture');
const { validatePassword } = require('../src/password-policy');
const totp = require('../src/totp');

let app;
let A; // administrator
let adminSecret;
const PW = 'blå-traktor-sover-høyt';

function sessionData(client) {
  const sid = decodeURIComponent(client.jar.get('styreapp.sid')).slice(2).split('.')[0];
  return {
    get: () => JSON.parse(app.platform.db.prepare('SELECT data FROM sessions WHERE sid = ?').get(sid).data),
    set: (d) => app.platform.db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(d), sid),
  };
}

async function code(client, secret, email) {
  app.platform.db.prepare('UPDATE accounts SET totp_last_step = NULL WHERE email = ?').run(email);
  await client.get('/logg-inn/kode');
  return client.post('/logg-inn/kode', { code: totp.generate(secret) });
}

async function inviteUser(name, email, role) {
  await A.get('/styret');
  const r = await A.post('/styret/brukere', { name, email, role });
  assert.equal(r.status, 302);
  const tok = app.platform.db.prepare('SELECT invite_token FROM accounts WHERE email = ?').get(email).invite_token;
  const c = new Client(app.base);
  await c.get(`/invitasjon/${tok}`);
  assert.equal((await c.post(`/invitasjon/${tok}`, { password: PW, password2: PW })).status, 302);
  return c;
}

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  // For svakt passord avvises allerede ved oppsett
  const weak = await A.post('/oppsett', { club: 'Testlaget', name: 'Ada Admin', email: 'ada@example.com', password: 'Passord2024!', password2: 'Passord2024!' });
  assert.equal(weak.status, 400);
  assert.match(weak.text, /for lett å gjette/);
  const r = await A.submit('/oppsett', { club: 'Testlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  assert.equal(r.location, '/profil/tofaktor');
  const page = await A.get('/profil/tofaktor');
  adminSecret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(adminSecret) });
  // Forening (ikke skytterlag): ingen spørsmål om DFS Skytter-ID
  app.platform.db.prepare("UPDATE orgs SET org_type = 'forening'").run();
});
after(() => app.close());

test('passordregler: minst 12 tegn, ikke vanlige passord, ikke basert på navn eller e-post', async () => {
  assert.match(validatePassword('kort-passord'.slice(0, 11)), /minst 12 tegn/);
  for (const pw of ['123456789012', 'sommer123456', 'Passord2024!', 'qwertyuiop12', 'passordpassord', 'aaaaaaaaaaaa']) {
    assert.ok(validatePassword(pw), `${pw} skulle vært avvist`);
  }
  assert.match(validatePassword('ola.nordmann1', { email: 'ola.nordmann@x.no' }), /ligner for mye/);
  assert.match(validatePassword('testlaget2026', { clubName: 'Testlaget' }), /ligner for mye/);
  assert.equal(validatePassword('blå-traktor-sover-høyt'), null);
  assert.equal(validatePassword('Hest Batteri Stift Korrekt'), null);
  // Også ved bytte av passord i profilen
  await A.get('/profil');
  await A.post('/profil/passord', { current: PW, password: 'sommer123456', password2: 'sommer123456' });
  assert.match((await A.get('/profil')).text, /for lett å gjette/);
});

test('tofaktor kreves for alle med skrivetilgang, men ikke for lesebrukere', async () => {
  const styre = await inviteUser('Sara Styre', 'sara@example.com', 'styre');
  assert.equal((await styre.get('/')).location, '/profil/tofaktor');
  assert.equal((await styre.post('/oppgaver', { title: 'x' })).status, 403);
  const les = await inviteUser('Lars Les', 'lars@example.com', 'les');
  assert.equal((await les.get('/')).status, 200);
  // Styret ser hvem som mangler tofaktor
  assert.match((await A.get('/styret')).text, /⚠ Tofaktor ikke satt opp/);
});

test('kontosperre: 10 feil på rad sperrer kontoen i en time, eieren får e-post, og administrator ser det', async () => {
  app.sent.length = 0;
  const c = new Client(app.base);
  await c.get('/logg-inn');
  // Forsøk fra mange ulike IP-adresser (den enkle IP-grensen stopper ikke et slikt angrep)
  for (let i = 0; i < 10; i++) {
    c.headers['x-forwarded-for'] = `203.0.113.${i + 1}`;
    assert.equal((await c.post('/logg-inn', { email: 'lars@example.com', password: `feil-passord-${i}` })).status, 401);
  }
  const acc = app.platform.accountByEmail('lars@example.com');
  assert.ok(acc.locked_until > Date.now());
  assert.ok(app.sent.some((m) => m.to === 'lars@example.com' && /midlertidig sperret/.test(m.subject) && /203\.0\.113\.10/.test(m.text)));
  // Riktig passord virker ikke mens kontoen er sperret, og meldingen avslører ingenting
  c.headers['x-forwarded-for'] = '198.51.100.1';
  const locked = await c.post('/logg-inn', { email: 'lars@example.com', password: PW });
  assert.equal(locked.status, 401);
  assert.match(locked.text, /Feil e-post eller passord/);
  // Administrator ser sperren og forsøkene, og kan låse opp
  const board = await A.get('/styret');
  assert.match(board.text, /Sperret etter feil forsøk/);
  const log = await A.get('/admin/innlogginger?vis=feil');
  assert.equal(log.status, 200);
  assert.match(log.text, /Lars Les/);
  assert.match(log.text, /Feil passord/);
  assert.match(log.text, /Sperret/);
  assert.match(log.text, /203\.0\.113\.5/);
  await A.post(`/styret/brukere/${acc.id}/las-opp`, {});
  const ok = await c.post('/logg-inn', { email: 'lars@example.com', password: PW });
  assert.equal(ok.status, 302);
  assert.equal(app.platform.account(acc.id).failed_logins, 0);
  // Lesebrukere ser ikke innloggingsloggen
  assert.equal((await c.get('/admin/innlogginger')).status, 403);
  // Egen historikk vises i profilen
  assert.match((await c.get('/profil')).text, /Siste innlogginger[\s\S]*Feil passord/);
});

test('økter: ny innlogging kreves senest etter 30 dager, selv ved aktivitet', async () => {
  const c = new Client(app.base);
  await c.get('/logg-inn');
  await c.post('/logg-inn', { email: 'lars@example.com', password: PW });
  assert.equal((await c.get('/')).status, 200);
  const s = sessionData(c);
  const d = s.get();
  assert.ok(d.loginAt);
  d.loginAt = Date.now() - 31 * 24 * 3600 * 1000;
  s.set(d);
  assert.equal((await c.get('/')).location, '/logg-inn');
  assert.match((await c.get('/logg-inn')).text, /innlogget i 30 dager/);
});

test('ny bekreftelse før følsomme handlinger: tilganger, sikkerhetskopi og eksport av medlemmer', async () => {
  const s = sessionData(A);
  const d = s.get();
  d.authAt = Date.now() - 20 * 60 * 1000;
  s.set(d);
  // Eksport av personopplysninger
  const exp = await A.get('/medlemmer/eksport.csv');
  assert.equal(exp.location, '/bekreft');
  // Ny bruker (skjema sendt fra /styret) → bekreft → tilbake til /styret
  await A.get('/styret');
  A.headers.referer = `${app.base}/styret`;
  const r = await A.post('/styret/brukere', { name: 'Uten Bekreftelse', email: 'ub@example.com', role: 'les' });
  delete A.headers.referer;
  assert.equal(r.location, '/bekreft');
  assert.equal(app.platform.accountByEmail('ub@example.com'), null);
  const page = await A.get('/bekreft');
  assert.match(page.text, /Bekreft at det er deg/);
  assert.match(page.text, /Kode fra mobilappen/);
  // Feil kode godtas ikke
  assert.equal((await A.post('/bekreft', { password: PW, code: '000000' })).status, 401);
  app.platform.db.prepare("UPDATE accounts SET totp_last_step = NULL WHERE email = 'ada@example.com'").run();
  const ok = await A.post('/bekreft', { password: PW, code: totp.generate(adminSecret) });
  assert.equal(ok.location, '/styret');
  assert.equal((await A.get('/medlemmer/eksport.csv')).status, 200);
  // Sikkerhetskopi krever også bekreftelse
  const d2 = s.get();
  d2.authAt = Date.now() - 20 * 60 * 1000;
  s.set(d2);
  await A.get('/admin');
  assert.equal((await A.post('/admin/sikkerhetskopi', {})).location, '/bekreft');
});

test('passkeys: legg til, logg inn uten passord, bekreft, og fjern', async () => {
  const origin = app.base;
  const rpId = new URL(app.base).hostname;
  // Lars (lesebruker) legger til passkey – krever nylig bekreftelse (han logget nettopp inn)
  const lars = new Client(app.base);
  await lars.get('/logg-inn');
  await lars.post('/logg-inn', { email: 'lars@example.com', password: PW });
  await lars.get('/profil');
  const device = new SoftAuthenticator({ origin, rpId });
  const opts = await lars.getJson('/profil/passkey/valg');
  assert.equal(opts.json.rp.id, rpId);
  assert.equal(opts.json.authenticatorSelection.userVerification, 'required');
  app.sent.length = 0;
  const reg = await lars.postJson('/profil/passkey', device.create(opts.json, { name: 'Mobilen min' }));
  assert.equal(reg.location, '/profil#passkeys');
  assert.match((await lars.get('/profil')).text, /Passkey «Mobilen min» er lagt til/);
  assert.ok(app.sent.some((m) => m.to === 'lars@example.com' && /ny passkey/.test(m.subject)));
  const accId = app.platform.accountByEmail('lars@example.com').id;
  assert.equal(app.platform.passkeyCount(accId), 1);
  // Samme utfordring kan ikke brukes to ganger
  assert.equal((await lars.postJson('/profil/passkey', device.create(opts.json))).location, '/profil#passkeys');
  assert.equal(app.platform.passkeyCount(accId), 1);

  // Innlogging med passkey, uten passord
  const fresh = new Client(app.base);
  await fresh.get('/logg-inn');
  const lo = await fresh.getJson('/logg-inn/passkey/valg');
  assert.equal(lo.json.userVerification, 'required');
  const done = await fresh.postJson('/logg-inn/passkey', device.get(lo.json));
  assert.equal(done.location, '/');
  assert.equal((await fresh.get('/')).status, 200);
  const ev = app.platform.db.prepare("SELECT * FROM login_events WHERE account_id = ? ORDER BY id DESC LIMIT 1").get(accId);
  assert.equal(ev.method, 'passkey');

  // Falsk nettside (annen adresse) avvises
  const phish = new Client(app.base);
  await phish.get('/logg-inn');
  const po = await phish.getJson('/logg-inn/passkey/valg');
  assert.equal((await phish.postJson('/logg-inn/passkey', device.get(po.json, { origin: 'https://styreapp-login.example' }))).location, '/logg-inn');
  assert.equal((await phish.get('/')).location, '/logg-inn');
  // Enhet uten brukerverifisering (bare «trykk») avvises
  const weak = new SoftAuthenticator({ origin, rpId, userVerified: false });
  weak.credentialId = device.credentialId;
  weak.privateKey = device.privateKey;
  weak.counter = device.counter;
  const wo = await phish.getJson('/logg-inn/passkey/valg');
  await phish.postJson('/logg-inn/passkey', weak.get(wo.json));
  assert.equal((await phish.get('/')).location, '/logg-inn');

  // Passkey teller som tofaktor: en styrebruker med bare passkey må bruke den etter passordet
  const sara = new Client(app.base);
  await sara.get('/logg-inn');
  await sara.post('/logg-inn', { email: 'sara@example.com', password: PW });
  const saraKey = new SoftAuthenticator({ origin, rpId });
  const setup = await sara.get('/profil/tofaktor');
  assert.match(setup.text, /Enklest: bruk passkey/);
  const so = await sara.getJson('/profil/passkey/valg');
  await sara.postJson('/profil/passkey', saraKey.create(so.json, { name: 'PC' }));
  assert.equal((await sara.get('/')).status, 200, 'passkey oppfyller kravet om tofaktor');
  const s2 = new Client(app.base);
  await s2.get('/logg-inn');
  const step1 = await s2.post('/logg-inn', { email: 'sara@example.com', password: PW });
  assert.equal(step1.location, '/logg-inn/kode');
  const codePage = await s2.get('/logg-inn/kode');
  assert.match(codePage.text, /Bruk passkey/);
  assert.doesNotMatch(codePage.text, /name="code"/);
  const o2 = await s2.getJson('/logg-inn/passkey/valg');
  assert.equal((await s2.postJson('/logg-inn/passkey', saraKey.get(o2.json))).location, '/');

  // Bekreft med passkey før følsom handling
  const s = sessionData(fresh);
  const d = s.get();
  d.authAt = Date.now() - 20 * 60 * 1000;
  s.set(d);
  await fresh.get('/profil');
  const need = await fresh.getJson('/profil/passkey/valg');
  assert.equal(need.status, 401);
  assert.equal(need.json.reauth, '/bekreft');
  await fresh.get('/bekreft');
  const bo = await fresh.getJson('/bekreft/passkey/valg');
  assert.equal(bo.json.allowCredentials.length, 1);
  assert.equal((await fresh.postJson('/bekreft/passkey', device.get(bo.json))).status, 302);
  // Sara kan ikke fjerne sin eneste passkey (rollen krever tofaktor), Lars kan
  const saraPk = app.platform.db.prepare('SELECT id FROM passkeys WHERE name = ?').get('PC');
  await s2.get('/profil');
  await s2.post(`/profil/passkey/${saraPk.id}/slett`, {});
  assert.equal(app.platform.passkeyCount(app.platform.accountByEmail('sara@example.com').id), 1);
  const larsPk = app.platform.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').get(accId);
  await fresh.get('/profil');
  await fresh.post(`/profil/passkey/${larsPk.id}/slett`, {});
  assert.equal(app.platform.passkeyCount(accId), 0);
  // Andre kan ikke slette andres passkeys
  await fresh.post(`/profil/passkey/${saraPk.id}/slett`, {});
  assert.equal(app.platform.passkeyCount(app.platform.accountByEmail('sara@example.com').id), 1);
  // Nullstilling av tofaktor (mistet mobil) fjerner også passkeys
  const saraId = app.platform.accountByEmail('sara@example.com').id;
  const as = sessionData(A);
  as.set({ ...as.get(), authAt: Date.now() }); // administrator har nettopp bekreftet
  await A.get('/styret');
  await A.post(`/styret/brukere/${saraId}/nullstill-tofaktor`, {});
  assert.equal(app.platform.passkeyCount(saraId), 0);
});
