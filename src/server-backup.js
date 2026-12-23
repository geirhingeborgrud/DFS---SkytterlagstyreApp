'use strict';
/**
 * Sikkerhetskopi på serveren, gjenoppretting og sletting per organisasjon.
 *
 *  - Hver natt lages en kryptert kopi av hver aktiv organisasjon: BACKUP_DIR/<id>/<dato>.styrebackup
 *  - Oppbevaring: alle kopier de siste 30 dagene, og den første kopien i hver måned i 12 måneder
 *  - Kopien krypteres med en nøkkel avledet fra hovednøkkelen (AES-256-GCM). Vedleggene i kopien er i tillegg
 *    kryptert med organisasjonens datanøkkel, som følger med i kopien (pakket inn med hovednøkkelen)
 *  - Gjenoppretting gjelder én organisasjon og rører ikke de andre. Før gjenoppretting tas en ny kopi
 *  - Sletting når en organisasjon slutter: database, vedlegg, sikkerhetskopier, medlemskap og kontoer
 *    som ikke er med i andre organisasjoner
 *
 * Kopimappen bør speiles til en annen maskin eller lagringstjeneste i Norge (f.eks. med rsync eller rclone).
 * Filene er kryptert, så de kan lagres der uten at innholdet kan leses.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const vault = require('./vault');
const { writeZip, snapshotDatabase } = require('./backup');

const KEEP_DAYS = 30;
const KEEP_MONTHS = 12;
const EXT = '.styrebackup';

function backupKey(master) {
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), Buffer.from('styreapp-sikkerhetskopi-v1'), 32));
}

const osloDate = (d = new Date()) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }); // ÅÅÅÅ-MM-DD
const orgBackupDir = (backupDir, orgId) => path.join(backupDir, String(Number(orgId)));

/** Leser en zip (laget av writeZip) til et kart navn → innhold. */
function readZip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Ikke en gyldig zip-fil');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Skadet zip-fil');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(offset + 26);
    const lExtra = buf.readUInt16LE(offset + 28);
    const start = offset + 30 + lNameLen + lExtra;
    const body = buf.subarray(start, start + csize);
    out.set(name, method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body));
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

/** Lager kryptert sikkerhetskopi av én organisasjon. Returnerer filstien. */
async function backupOrg(platform, orgId, backupDir, { label = null, now = new Date() } = {}) {
  const o = platform.org(orgId);
  if (!o) throw new Error(`Organisasjon ${orgId} finnes ikke`);
  platform.dataKey(orgId); // sørg for at nøkkelen finnes
  const meta = {
    format: 1,
    id: o.id,
    name: o.name,
    org_type: o.org_type,
    data_key: platform.org(orgId).data_key,
    created_at: now.toISOString(),
  };
  const uploadDir = platform.uploadDir(orgId);
  const uploads = fs.readdirSync(uploadDir, { withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => ({ name: `uploads/${e.name}`, path: path.join(uploadDir, e.name) })); // allerede kryptert
  const snap = snapshotDatabase(platform.orgDb(orgId));
  const dir = orgBackupDir(backupDir, orgId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${osloDate(now)}${label ? `-${label}` : ''}${EXT}`);
  const tmpZip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-nattkopi-')), 'kopi.zip');
  try {
    const zipOut = fs.createWriteStream(tmpZip);
    await writeZip(zipOut, [
      { name: 'organisasjon.json', data: Buffer.from(JSON.stringify(meta, null, 2)) },
      { name: 'styreapp.db', path: snap.file },
      ...uploads,
    ], now);
    await new Promise((resolve, reject) => zipOut.end((e) => (e ? reject(e) : resolve())));
    const enc = vault.encrypt(backupKey(platform.masterKey), fs.readFileSync(tmpZip));
    fs.writeFileSync(`${target}.tmp`, enc, { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  } finally {
    snap.cleanup();
    fs.rmSync(path.dirname(tmpZip), { recursive: true, force: true });
  }
  return target;
}

/** Sletter gamle kopier: beholder alle fra de siste 30 dagene og den første i hver måned i 12 måneder. */
function prune(backupDir, orgId, now = new Date()) {
  const dir = orgBackupDir(backupDir, orgId);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(EXT) && /^\d{4}-\d{2}-\d{2}/.test(f)).sort();
  const today = Date.parse(`${osloDate(now)}T00:00:00Z`);
  const firstOfMonth = new Map();
  for (const f of files) { const m = f.slice(0, 7); if (!firstOfMonth.has(m)) firstOfMonth.set(m, f); }
  const removed = [];
  for (const f of files) {
    const age = (today - Date.parse(`${f.slice(0, 10)}T00:00:00Z`)) / 86400000;
    const monthly = firstOfMonth.get(f.slice(0, 7)) === f && age <= KEEP_MONTHS * 31;
    if (age <= KEEP_DAYS || monthly) continue;
    fs.rmSync(path.join(dir, f), { force: true });
    removed.push(f);
  }
  return removed;
}

/** Kopier for én organisasjon, nyeste først. */
function listBackups(backupDir, orgId) {
  const dir = orgBackupDir(backupDir, orgId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(EXT)).sort().reverse()
    .map((f) => ({ file: f, size: fs.statSync(path.join(dir, f)).size, date: f.slice(0, 10) }));
}

/** Nattlig kjøring for alle aktive organisasjoner. */
async function runNightly(platform, backupDir, { now = new Date(), log = console } = {}) {
  const done = [];
  for (const o of platform.orgs()) {
    try {
      const file = await backupOrg(platform, o.id, backupDir, { now });
      prune(backupDir, o.id, now);
      done.push({ id: o.id, file });
    } catch (e) {
      log.error(`Sikkerhetskopi feilet for ${o.name}: ${e.message}`);
    }
  }
  fs.writeFileSync(path.join(backupDir, 'siste-kjoring.txt'), `${now.toISOString()}\n${done.length} organisasjoner\n`);
  return done;
}

/** Leser og dekrypterer en kopi. */
function readBackup(platform, file) {
  const zip = readZip(vault.decrypt(backupKey(platform.masterKey), fs.readFileSync(file)));
  const meta = JSON.parse(zip.get('organisasjon.json').toString('utf8'));
  return { meta, zip };
}

/**
 * Gjenoppretter én organisasjon fra en kopi. Tar ny kopi av nåværende tilstand først.
 * Returnerer { safety, uploads }.
 */
async function restoreOrg(platform, orgId, backupDir, fileName) {
  const file = path.join(orgBackupDir(backupDir, orgId), path.basename(fileName));
  if (!fs.existsSync(file)) throw new Error('Fant ikke kopien');
  const { meta, zip } = readBackup(platform, file);
  if (meta.id !== orgId) throw new Error('Kopien hører til en annen organisasjon');
  if (!zip.has('styreapp.db')) throw new Error('Kopien mangler database');
  const safety = await backupOrg(platform, orgId, backupDir, { label: 'for-gjenoppretting' });
  const orgDir = platform.orgDir(orgId);
  const uploadDir = platform.uploadDir(orgId);
  platform.closeOrgDb(orgId);
  for (const ext of ['', '-wal', '-shm']) fs.rmSync(path.join(orgDir, `styreapp.db${ext}`), { force: true });
  fs.writeFileSync(path.join(orgDir, 'styreapp.db'), zip.get('styreapp.db'));
  for (const f of fs.readdirSync(uploadDir)) fs.rmSync(path.join(uploadDir, f), { force: true, recursive: true });
  let uploads = 0;
  for (const [name, data] of zip) {
    if (!name.startsWith('uploads/')) continue;
    fs.writeFileSync(path.join(uploadDir, path.basename(name)), data);
    uploads++;
  }
  // Vedleggene i kopien er kryptert med nøkkelen som gjaldt da
  if (meta.data_key) platform.db.prepare('UPDATE orgs SET data_key = ? WHERE id = ?').run(meta.data_key, orgId);
  platform.orgDb(orgId);
  return { safety: path.basename(safety), uploads };
}

/**
 * Sletter en organisasjon for godt (når den har sluttet): database, vedlegg, sikkerhetskopier,
 * medlemskap, innloggingslogg og kontoer som ikke er med noe annet sted.
 */
function deleteOrg(platform, orgId, backupDir) {
  const o = platform.org(orgId);
  if (!o) throw new Error('Organisasjonen finnes ikke');
  if (o.status !== 'avsluttet') throw new Error('Organisasjonen må være avsluttet før den kan slettes');
  const pdb = platform.db;
  const members = pdb.prepare('SELECT account_id FROM memberships WHERE org_id = ?').all(orgId).map((r) => r.account_id);
  platform.closeOrgDb(orgId);
  const orgDir = platform.orgDir(orgId);
  if (o.dir === '.') {
    // Eldre installasjon: bare lagets egne filer i datamappen
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(path.join(orgDir, `styreapp.db${ext}`), { force: true });
    fs.rmSync(path.join(orgDir, 'uploads'), { recursive: true, force: true });
  } else {
    fs.rmSync(orgDir, { recursive: true, force: true });
  }
  if (backupDir) fs.rmSync(orgBackupDir(backupDir, orgId), { recursive: true, force: true });
  let accounts = 0;
  pdb.exec('BEGIN');
  try {
    pdb.prepare('DELETE FROM memberships WHERE org_id = ?').run(orgId);
    pdb.prepare('DELETE FROM login_events WHERE org_id = ?').run(orgId);
    for (const id of members) {
      const acc = platform.account(id);
      if (acc && !acc.platform_admin && platform.membershipCount(id) === 0) {
        pdb.prepare('DELETE FROM accounts WHERE id = ?').run(id); // enheter, passkeys og logg slettes med kontoen
        accounts++;
      }
    }
    for (const s of pdb.prepare('SELECT sid, data FROM sessions').all()) {
      try { if (JSON.parse(s.data).orgId === orgId) pdb.prepare('DELETE FROM sessions WHERE sid = ?').run(s.sid); } catch { /* ignorer */ }
    }
    pdb.prepare('DELETE FROM orgs WHERE id = ?').run(orgId);
    pdb.exec('COMMIT');
  } catch (e) {
    pdb.exec('ROLLBACK');
    throw e;
  }
  return { name: o.name, members: members.length, accounts };
}

module.exports = { backupOrg, prune, listBackups, runNightly, readBackup, restoreOrg, deleteOrg, readZip, osloDate, KEEP_DAYS, KEEP_MONTHS };
