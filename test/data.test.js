'use strict';
/**
 * Lagring i versjon 2.0: kryptering av vedlegg per organisasjon, nattlig kryptert sikkerhetskopi,
 * gjenoppretting per organisasjon, og eksport og sletting når en organisasjon slutter.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, Client } = require('./helpers');
const { openPlatform } = require('../src/platform');
const vault = require('../src/vault');
const serverBackup = require('../src/server-backup');
const totp = require('../src/totp');

let app;
let A;
let secret;
const PW = 'blå-traktor-sover-høyt';
const SECRET_TEXT = 'Hemmelig styrereferat: budsjett 2027 og nytt skytehus';

function freshAuth(client) {
  const sid = decodeURIComponent(client.jar.get('styreapp.sid')).slice(2).split('.')[0];
  const row = app.platform.db.prepare('SELECT data FROM sessions WHERE sid = ?').get(sid);
  const d = JSON.parse(row.data);
  d.authAt = Date.now();
  app.platform.db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(d), sid);
}

async function upload(title, text) {
  await A.get('/dokumenter/ny');
  const r = await A.post('/dokumenter/ny', { title, default_access: 'read', file: { blob: new Blob([text]), name: `${title}.txt` } }, { multipart: true });
  assert.equal(r.status, 302);
  return Number(r.location.split('/').pop());
}

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.post('/oppsett', { club: 'Datalaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
  app.platform.db.prepare("UPDATE orgs SET org_type = 'forening'").run();
});
after(() => app.close());

test('vedlegg krypteres på disken med organisasjonens nøkkel, men lastes ned og eksporteres lesbart', async () => {
  const id = await upload('Referat', SECRET_TEXT);
  const v = app.db.prepare('SELECT stored_name FROM document_versions WHERE document_id = ?').get(id);
  const onDisk = fs.readFileSync(path.join(app.platform.uploadDir(1), v.stored_name));
  assert.ok(onDisk.subarray(0, 6).equals(vault.MAGIC), 'filen skal være kryptert');
  assert.equal(onDisk.includes(Buffer.from('budsjett')), false, 'klartekst skal ikke finnes på disken');
  assert.equal((await A.get(`/dokumenter/${id}/last-ned`)).text, SECRET_TEXT);
  // Datanøkkelen ligger bare innpakket i plattformdatabasen
  const wrapped = app.platform.org(1).data_key;
  assert.ok(wrapped);
  assert.equal(Buffer.from(wrapped, 'base64').includes(app.platform.dataKey(1)), false);
  // Feil hovednøkkel gir ingen tilgang
  assert.throws(() => vault.unwrapKey(crypto.randomBytes(32), wrapped));
  // Sikkerhetskopien laget laster ned er lesbar uten nøkkel (den er lagets egen kopi)
  await A.get('/admin');
  const zip = await A.post('/admin/sikkerhetskopi', { vedlegg: '1' });
  assert.equal(zip.status, 200);
  const entries = serverBackup.readZip(zip.buf);
  assert.equal(entries.get(`uploads/${v.stored_name}`).toString('utf8'), SECRET_TEXT);
});

test('eldre ukrypterte vedlegg krypteres ved oppstart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-krypt-'));
  const masterKey = crypto.randomBytes(32);
  const p = openPlatform(dir, { masterKey, log: { log() {}, warn() {}, error() {} } });
  const id = p.createOrg({ name: 'Gammel', orgType: 'forening' });
  fs.writeFileSync(path.join(p.uploadDir(id), 'gammel-fil'), 'klartekst fra før');
  p.close();
  const again = openPlatform(dir, { masterKey, log: { log() {}, warn() {}, error() {} } });
  const raw = fs.readFileSync(path.join(again.uploadDir(id), 'gammel-fil'));
  assert.ok(vault.isEncrypted(raw));
  assert.equal(again.files(id).read('gammel-fil').toString(), 'klartekst fra før');
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hovednøkkel: lages utenfor datamappen hvis den mangler, og MASTER_KEY må være 32 byte', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-nokkel-'));
  const dataDir = path.join(root, 'data');
  const warnings = [];
  const k = vault.loadMasterKey({ env: {}, dataDir, log: { warn: (m) => warnings.push(m) } });
  assert.equal(k.key.length, 32);
  assert.equal(path.dirname(k.source), root, 'nøkkelfilen skal ikke ligge i datamappen');
  assert.ok(warnings.length);
  assert.ok(vault.loadMasterKey({ env: {}, dataDir }).key.equals(k.key), 'samme nøkkel neste gang');
  assert.throws(() => vault.loadMasterKey({ env: { MASTER_KEY: 'for-kort' } }), /32 byte/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('nattlig sikkerhetskopi: kryptert, 30 dager + første i hver måned i 12 måneder', async () => {
  const dir = app.platform.backupDir;
  // Kopier tatt hver dag i 400 dager
  const start = new Date('2025-11-01T03:00:00Z');
  for (let i = 0; i < 400; i += 1) {
    const now = new Date(start.getTime() + i * 86400000);
    const d = path.join(dir, '1');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${serverBackup.osloDate(now)}.styrebackup`), 'x');
  }
  const now = new Date(start.getTime() + 399 * 86400000);
  serverBackup.prune(dir, 1, now);
  const kept = serverBackup.listBackups(dir, 1).map((b) => b.date);
  const daily = kept.filter((d) => (Date.parse(`${serverBackup.osloDate(now)}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86400000 <= 30);
  assert.equal(daily.length, 31);
  const monthly = kept.filter((d) => !daily.includes(d));
  assert.ok(monthly.every((d) => d.endsWith('-01')), `bare første i måneden: ${monthly}`);
  assert.ok(monthly.length >= 10 && monthly.length <= 12, `${monthly.length} månedskopier`);
  fs.rmSync(path.join(dir, '1'), { recursive: true, force: true });

  // Ekte kjøring: filen er kryptert og kan leses tilbake med hovednøkkelen
  const done = await serverBackup.runNightly(app.platform, dir);
  assert.equal(done.length, 1);
  const raw = fs.readFileSync(done[0].file);
  assert.ok(vault.isEncrypted(raw));
  assert.equal(raw.includes(Buffer.from('Datalaget')), false);
  const { meta, zip } = serverBackup.readBackup(app.platform, done[0].file);
  assert.equal(meta.name, 'Datalaget');
  assert.ok(zip.has('styreapp.db'));
  assert.ok([...zip.keys()].some((k) => k.startsWith('uploads/')));
});

test('gjenoppretting av én organisasjon fra plattformen, med kopi av tilstanden før', async () => {
  const keep = await upload('Beholdes', 'versjon fra kopien');
  freshAuth(A);
  await A.get('/plattform');
  assert.equal((await A.post('/plattform/organisasjoner/1/kopi', {})).status, 302);
  const backups = serverBackup.listBackups(app.platform.backupDir, 1);
  // Endringer etter kopien
  app.db.prepare('DELETE FROM document_versions WHERE document_id = ?').run(keep);
  app.db.prepare('DELETE FROM documents WHERE id = ?').run(keep);
  await upload('Etter kopien', 'ny');
  const later = () => app.db.prepare("SELECT 1 FROM documents WHERE title = 'Etter kopien'").get();
  // Feil navn stopper gjenopprettingen
  await A.get('/plattform');
  await A.post('/plattform/organisasjoner/1/gjenopprett', { file: backups[0].file, confirm: 'Feil navn' });
  assert.ok(later());
  const r = await A.post('/plattform/organisasjoner/1/gjenopprett', { file: backups[0].file, confirm: 'datalaget' });
  assert.equal(r.status, 302);
  const page = await A.get('/plattform');
  assert.match(page.text, /er gjenopprettet/);
  assert.ok(app.db.prepare('SELECT 1 FROM documents WHERE id = ?').get(keep), 'dokumentet fra kopien er tilbake');
  assert.equal(later(), undefined, 'det som kom etter kopien, er borte');
  assert.equal((await A.get(`/dokumenter/${keep}/last-ned`)).text, 'versjon fra kopien');
  assert.ok(serverBackup.listBackups(app.platform.backupDir, 1).some((b) => b.file.includes('for-gjenoppretting')));
  assert.match(page.text, /gjenopprettet/);
  // Andre kan ikke gjenopprette fra filer utenfor organisasjonens mappe
  await A.post('/plattform/organisasjoner/1/gjenopprett', { file: '../../platform.db', confirm: 'Datalaget' });
  assert.match((await A.get('/plattform')).text, /mislyktes/);
});

test('når en organisasjon slutter: full eksport, deretter sletting av alt – de andre røres ikke', async () => {
  freshAuth(A);
  await A.get('/plattform');
  await A.post('/plattform/organisasjoner', { name: 'Sluttlaget', org_type: 'idrettslag', admin_name: 'Siv Slutt', admin_email: 'siv@example.com' });
  const org = app.platform.orgs().find((o) => o.name === 'Sluttlaget');
  // Ada er også med i Sluttlaget; kontoen hennes skal ikke slettes
  app.platform.addMember(org.id, { name: 'Ada Admin', email: 'ada@example.com', role: 'les' });
  app.platform.files(org.id).write('notat', 'innhold i sluttlaget');
  await serverBackup.backupOrg(app.platform, org.id, app.platform.backupDir);
  const orgDir = app.platform.orgDir(org.id);
  assert.ok(fs.existsSync(orgDir));

  // Kan ikke slettes mens den er aktiv
  await A.get('/plattform');
  await A.post(`/plattform/organisasjoner/${org.id}/slett`, { confirm: 'Sluttlaget' });
  assert.ok(app.platform.org(org.id));
  // Avslutt: ingen kommer inn lenger
  await A.post(`/plattform/organisasjoner/${org.id}`, { name: 'Sluttlaget', org_type: 'idrettslag', status: 'avsluttet' });
  assert.ok(app.platform.org(org.id).closed_at);
  // Full eksport (lesbar, ukryptert) til organisasjonen
  const exp = await A.post(`/plattform/organisasjoner/${org.id}/eksport`, {});
  assert.equal(exp.status, 200);
  const entries = serverBackup.readZip(exp.buf);
  assert.equal(entries.get('uploads/notat').toString(), 'innhold i sluttlaget');
  assert.ok([...entries.keys()].some((k) => k.startsWith('Lesbar/')));
  // Sletting krever navnet
  await A.get('/plattform');
  await A.post(`/plattform/organisasjoner/${org.id}/slett`, { confirm: 'feil' });
  assert.ok(app.platform.org(org.id));
  const del = await A.post(`/plattform/organisasjoner/${org.id}/slett`, { confirm: 'Sluttlaget' });
  assert.equal(del.status, 302);
  assert.equal(app.platform.org(org.id), null);
  assert.equal(fs.existsSync(orgDir), false, 'database og vedlegg er slettet');
  assert.equal(serverBackup.listBackups(app.platform.backupDir, org.id).length, 0, 'sikkerhetskopiene er slettet');
  assert.equal(app.platform.accountByEmail('siv@example.com'), null, 'konto uten andre organisasjoner er slettet');
  assert.ok(app.platform.accountByEmail('ada@example.com'), 'konto som er med i andre organisasjoner beholdes');
  assert.equal(app.platform.isMember(app.platform.accountByEmail('ada@example.com').id, org.id), false);
  // Den andre organisasjonen virker som før
  assert.equal((await A.get('/dokumenter')).status, 200);
  const log = await A.get('/plattform');
  assert.match(log.text, /organisasjon-slettet/);
  // Når alle organisasjoner er borte, åpnes ikke oppsettet for fremmede
  const stranger = new Client(app.base);
  assert.notEqual((await stranger.get('/')).location, '/oppsett');
});
