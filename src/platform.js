'use strict';
/**
 * Plattformen: mange organisasjoner i én installasjon.
 *
 *  data/platform.db               – felles: organisasjoner, kontoer (innlogging), medlemskap, økter, enheter, innloggingslogg
 *  data/orgs/<id>/styreapp.db     – én database per organisasjon (alt laget eier: medlemmer, møter, dokumenter …)
 *  data/orgs/<id>/uploads/        – organisasjonens opplastede filer
 *
 * En konto (e-post + passord + tofaktor) er felles. Hvilken rolle personen har, står i organisasjonens egen
 * users-tabell, med samme id som kontoen. Er personen med i flere styrer, velger hen organisasjon etter innlogging.
 *
 * Eldre installasjoner (data/styreapp.db + data/uploads) blir organisasjon nr. 1 uten at filene flyttes.
 */
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { openDb, tx } = require('./db');
const vault = require('./vault');

const ORG_TYPES = {
  skytterlag: 'Skytterlag',
  volleyballklubb: 'Volleyballklubb',
  speidergruppe: 'Speidergruppe',
  nrof: 'NROF-avdeling',
  idrettslag: 'Idrettslag',
  forening: 'Forening',
  borettslag: 'Borettslag',
  as: 'Aksjeselskap (AS)',
};

/** Hovedorganisasjonen en organisasjonstype normalt hører til. Kan endres per organisasjon under Administrasjon. */
const PARENT_ORGS = {
  skytterlag: 'Det frivillige Skyttervesen (DFS)',
  volleyballklubb: 'Norges Volleyballforbund (NVBF)',
  speidergruppe: 'Norges speiderforbund',
  nrof: 'Norges Reservistforbund (NROF)',
};

/**
 * Tilvalg: funksjoner en organisasjon velger selv.
 * Godkjenning av plattformadministrator er satt på pause: tilvalget tas i bruk med en gang det velges.
 * Godkjenningen slås på med ADDON_APPROVAL=on (eller openPlatform(…, { addonApproval: true })).
 *
 *   skytterlag  DFS Skytter-ID på medlemmer og brukere
 */
const ADDONS = {
  skytterlag: {
    name: 'Skytterlag (DFS)',
    description: 'DFS Skytter-ID på medlemmer og brukere. Brukerne kobles til riktig medlem med Skytter-ID, og medlemslister og verv fra MittDFS kjennes igjen på Skytter-ID.',
    // Hva som blir utilgjengelig når tilvalget slås av (vises i advarselen)
    loses: [
      'Navnet skytterlag og nivået Skytterlagadmin. Dere heter forening, klubb eller lag igjen, slik dere har valgt.',
      'DFS Skytter-ID i medlemsregisteret, på medlemssidene og i medlemseksporten.',
      'Skytter-ID i profilen og i invitasjonen til nye brukere. Brukerne blir ikke lenger bedt om å registrere den.',
      'Gjenkjenning på Skytter-ID ved import av medlemmer og verv fra MittDFS.',
    ],
  },
};
const ADDON_STATUS = { sokt: 'Søkt – venter på godkjenning', godkjent: 'Godkjent', avslatt: 'Ikke godkjent' };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orgs (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  org_type   TEXT NOT NULL DEFAULT 'skytterlag',
  dir        TEXT NOT NULL,                       -- mappe relativt til datamappen ('.' = eldre installasjon)
  status     TEXT NOT NULL DEFAULT 'aktiv' CHECK (status IN ('aktiv','avsluttet')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS accounts (
  id             INTEGER PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name           TEXT NOT NULL,
  password_hash  TEXT,
  invite_token   TEXT,
  invite_expires TEXT,
  invite_org_id  INTEGER,
  totp_secret    TEXT,
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER,
  totp_recovery  TEXT,
  platform_admin INTEGER NOT NULL DEFAULT 0,
  last_org_id    INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memberships (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_id     INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, org_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  sid     TEXT PRIMARY KEY,
  data    TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_devices (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL,
  user_agent  TEXT,
  ip          TEXT,
  first_seen  TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (account_id, device_hash)
);

-- Innloggingslogg: alle forsøk, vellykkede og mislykkede (vises for administrator i organisasjonen)
CREATE TABLE IF NOT EXISTS login_events (
  id         INTEGER PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  org_id     INTEGER,
  result     TEXT NOT NULL,                       -- ok, feil-passord, feil-kode, sperret, passkey, reservekode
  method     TEXT,                                -- passord, passord+kode, passkey, invitasjon
  ip         TEXT,
  user_agent TEXT,
  at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS login_events_account ON login_events (account_id, at);

-- Plattformlogg: oppretting, avslutning, gjenoppretting, eksport og sletting av organisasjoner
CREATE TABLE IF NOT EXISTS platform_log (
  id         INTEGER PRIMARY KEY,
  account_id INTEGER,
  action     TEXT NOT NULL,
  detail     TEXT,
  at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Tilvalg per organisasjon: søkt av organisasjonens administrator, godkjent eller avslått av plattformadministrator
CREATE TABLE IF NOT EXISTS org_addons (
  org_id       INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  addon        TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('sokt','godkjent','avslatt')),
  requested_by INTEGER,
  requested_at TEXT,
  decided_by   INTEGER,
  decided_at   TEXT,
  PRIMARY KEY (org_id, addon)
);

-- Passkeys (WebAuthn): innlogging med fingeravtrykk, ansikt eller PIN på enheten
CREATE TABLE IF NOT EXISTS passkeys (
  id            INTEGER PRIMARY KEY,
  account_id    INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,             -- base64url
  public_key    TEXT NOT NULL,                    -- SPKI DER, base64
  alg           INTEGER NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0,
  name          TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used     TEXT
);
`;

/** Kolonner lagt til etter første versjon av plattformdatabasen. */
const ORG_COLUMNS = {
  data_key: 'TEXT', // organisasjonens datanøkkel, pakket inn med hovednøkkelen
  closed_at: 'TEXT',
};

const ACCOUNT_COLUMNS = {
  failed_logins: 'INTEGER NOT NULL DEFAULT 0',
  locked_until: 'INTEGER',
};

/**
 * @param {string} dataDir
 * @param {{ masterKey?: Buffer, log?: Console }} [opts]  masterKey: 32 byte. Utelatt: MASTER_KEY / MASTER_KEY_FILE / ny nøkkelfil.
 */
function openPlatform(dataDir, { masterKey, backupDir, log = console, addonApproval = process.env.ADDON_APPROVAL === 'on' } = {}) {
  dataDir = path.resolve(dataDir);
  backupDir = path.resolve(backupDir || process.env.BACKUP_DIR || path.join(dataDir, 'backups'));
  const master = masterKey || vault.loadMasterKey({ dataDir, log }).key;
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'platform.db'));
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  const hadAddons = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'org_addons'").get();
  db.exec(SCHEMA);
  // Skytterlag som fantes før tilvalgene kom, beholder Skytter-ID (tilvalget regnes som godkjent)
  if (!hadAddons) {
    db.exec(`INSERT OR IGNORE INTO org_addons (org_id, addon, status, decided_at)
             SELECT id, 'skytterlag', 'godkjent', datetime('now') FROM orgs WHERE org_type = 'skytterlag'`);
  }
  const have = new Set(db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name));
  for (const [col, def] of Object.entries(ACCOUNT_COLUMNS)) if (!have.has(col)) db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${def}`);
  const haveOrg = new Set(db.prepare('PRAGMA table_info(orgs)').all().map((c) => c.name));
  for (const [col, def] of Object.entries(ORG_COLUMNS)) if (!haveOrg.has(col)) db.exec(`ALTER TABLE orgs ADD COLUMN ${col} ${def}`);
  // Innloggingsloggen holdes i 12 måneder
  db.exec("DELETE FROM login_events WHERE at < datetime('now', '-12 months')");
  const orgDbs = new Map();

  const org = (id) => db.prepare('SELECT * FROM orgs WHERE id = ?').get(id) || null;
  const orgPath = (o, ...rest) => path.join(dataDir, o.dir, ...rest);

  const p = {
    db,
    dataDir,
    ORG_TYPES,
    PARENT_ORGS,
    ADDONS,
    ADDON_STATUS,
    /** Må plattformadministrator godkjenne tilvalg? (på pause: false) */
    addonApproval: !!addonApproval,
    /** Tilvalgene til en organisasjon: { skytterlag: { status, … } } */
    addons(orgId) {
      const out = {};
      for (const r of db.prepare('SELECT * FROM org_addons WHERE org_id = ?').all(orgId)) out[r.addon] = r;
      return out;
    },
    /** Er tilvalget godkjent for organisasjonen? */
    hasAddon: (orgId, addon) => !!(orgId && db.prepare("SELECT 1 FROM org_addons WHERE org_id = ? AND addon = ? AND status = 'godkjent'").get(orgId, addon)),
    /** Organisasjonens administrator velger et tilvalg. Uten godkjenning tas det i bruk med en gang. Returnerer ny status. */
    requestAddon(orgId, addon, accountId) {
      if (!ADDONS[addon]) throw new Error(`Ukjent tilvalg: ${addon}`);
      const cur = db.prepare('SELECT status FROM org_addons WHERE org_id = ? AND addon = ?').get(orgId, addon);
      if (cur && cur.status === 'godkjent') return cur.status;
      if (!p.addonApproval) {
        p.decideAddon(orgId, addon, true, accountId);
        db.prepare('UPDATE org_addons SET requested_by = ?, requested_at = datetime(\'now\') WHERE org_id = ? AND addon = ?').run(accountId, orgId, addon);
        return 'godkjent';
      }
      if (cur && cur.status !== 'avslatt') return cur.status;
      db.prepare(`INSERT INTO org_addons (org_id, addon, status, requested_by, requested_at) VALUES (?, ?, 'sokt', ?, datetime('now'))
                  ON CONFLICT(org_id, addon) DO UPDATE SET status = 'sokt', requested_by = excluded.requested_by, requested_at = excluded.requested_at,
                  decided_by = NULL, decided_at = NULL`).run(orgId, addon, accountId);
      return 'sokt';
    },
    /**
     * Plattformadministrator godkjenner (true) eller avslår/slår av (false) et tilvalg.
     * Tilvalget «Skytterlag» bestemmer også typen: skytterlag med tilvalget, forening uten.
     */
    decideAddon(orgId, addon, approve, accountId) {
      if (!ADDONS[addon]) throw new Error(`Ukjent tilvalg: ${addon}`);
      if (addon === 'skytterlag') {
        if (approve) db.prepare("UPDATE orgs SET org_type = 'skytterlag' WHERE id = ?").run(orgId);
        else db.prepare("UPDATE orgs SET org_type = 'forening' WHERE id = ? AND org_type = 'skytterlag'").run(orgId);
      }
      db.prepare(`INSERT INTO org_addons (org_id, addon, status, decided_by, decided_at) VALUES (?, ?, ?, ?, datetime('now'))
                  ON CONFLICT(org_id, addon) DO UPDATE SET status = excluded.status, decided_by = excluded.decided_by, decided_at = excluded.decided_at`)
        .run(orgId, addon, approve ? 'godkjent' : 'avslatt', accountId);
    },
    org,
    orgs: ({ all = false } = {}) => db.prepare(`SELECT * FROM orgs ${all ? '' : "WHERE status = 'aktiv'"} ORDER BY name`).all(),
    /** Databasen til en organisasjon (åpnes én gang og holdes åpen). */
    orgDb(id) {
      if (!orgDbs.has(id)) {
        const o = org(id);
        if (!o) throw new Error(`Organisasjon ${id} finnes ikke`);
        orgDbs.set(id, openDb(orgPath(o, 'styreapp.db')));
      }
      return orgDbs.get(id);
    },
    uploadDir(id) {
      const dir = orgPath(org(id), 'uploads');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    /** Mappen med organisasjonens database og vedlegg. */
    orgDir: (id) => orgPath(org(id)),
    /** Organisasjonens datanøkkel (lages første gang). */
    dataKey(id) {
      const o = org(id);
      if (!o) throw new Error(`Organisasjon ${id} finnes ikke`);
      if (o.data_key) return vault.unwrapKey(master, o.data_key);
      const key = crypto.randomBytes(32);
      db.prepare('UPDATE orgs SET data_key = ? WHERE id = ?').run(vault.wrapKey(master, key), id);
      return key;
    },
    /** Krypterte filer for en organisasjon: write/read/multerStorage … */
    files(id) {
      return vault.orgFiles(p.uploadDir(id), p.dataKey(id));
    },
    masterKey: master,
    backupDir,
    audit(accountId, action, detail = null) {
      db.prepare('INSERT INTO platform_log (account_id, action, detail) VALUES (?, ?, ?)').run(accountId, action, detail);
    },
    /** Lukker databasen til en organisasjon (før gjenoppretting eller sletting). */
    closeOrgDb(id) {
      const d = orgDbs.get(id);
      if (d) { d.close(); orgDbs.delete(id); }
    },
    /** Oppretter en ny organisasjon med egen database og mappe. Returnerer id. */
    createOrg({ name, orgType = 'forening' }) {
      const id = Number(db.prepare("INSERT INTO orgs (name, org_type, dir) VALUES (?, ?, '')").run(name, orgType).lastInsertRowid);
      db.prepare('UPDATE orgs SET dir = ? WHERE id = ?').run(path.join('orgs', String(id)), id);
      const odb = p.orgDb(id);
      odb.prepare("INSERT INTO settings (key, value) VALUES ('club_name', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(name);
      return id;
    },
    renameOrg(id, name) {
      db.prepare('UPDATE orgs SET name = ? WHERE id = ?').run(name, id);
    },
    account: (id) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || null,
    accountByEmail: (email) => (email ? db.prepare('SELECT * FROM accounts WHERE email = ?').get(String(email).trim()) || null : null),
    /** Organisasjoner kontoen har aktiv tilgang til (aktiv bruker i organisasjonens egen database). */
    accountOrgs(accountId) {
      return db.prepare(`SELECT o.* FROM memberships m JOIN orgs o ON o.id = m.org_id
                         WHERE m.account_id = ? AND o.status = 'aktiv' ORDER BY o.name`).all(accountId)
        .filter((o) => {
          const u = p.orgDb(o.id).prepare('SELECT active FROM users WHERE id = ?').get(accountId);
          return u && u.active;
        });
    },
    isMember: (accountId, orgId) => !!db.prepare('SELECT 1 FROM memberships WHERE account_id = ? AND org_id = ?').get(accountId, orgId),
    membershipCount: (accountId) => db.prepare('SELECT COUNT(*) AS n FROM memberships WHERE account_id = ?').get(accountId).n,
    /**
     * Gir en person tilgang til en organisasjon. Finnes kontoen (samme e-post), brukes den.
     * Returnerer { accountId, created } – created = ny konto (må få invitasjon for å velge passord).
     */
    addMember(orgId, { name, email, role = 'styre', phone = null, memberId = null }) {
      const odb = p.orgDb(orgId);
      return tx(db, () => {
        let acc = p.accountByEmail(email);
        const created = !acc;
        if (!acc) {
          const id = Number(db.prepare('INSERT INTO accounts (email, name) VALUES (?, ?)').run(email, name).lastInsertRowid);
          acc = p.account(id);
        }
        db.prepare('INSERT OR IGNORE INTO memberships (account_id, org_id) VALUES (?, ?)').run(acc.id, orgId);
        const existing = odb.prepare('SELECT id FROM users WHERE id = ?').get(acc.id);
        if (existing) {
          odb.prepare('UPDATE users SET name = ?, email = ?, role = ?, phone = COALESCE(?, phone), member_id = COALESCE(?, member_id), active = 1 WHERE id = ?')
            .run(acc.name, acc.email, role, phone, memberId, acc.id);
        } else {
          odb.prepare('INSERT INTO users (id, name, email, role, phone, member_id) VALUES (?, ?, ?, ?, ?, ?)')
            .run(acc.id, acc.name, acc.email, role, phone, memberId);
        }
        return { accountId: acc.id, created };
      });
    },
    passkeyCount: (accountId) => db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE account_id = ?').get(accountId).n,
    /** Har kontoen en ekstra faktor (kode fra app eller passkey)? */
    hasSecondFactor: (acc) => !!acc && (!!acc.totp_enabled || p.passkeyCount(acc.id) > 0),
    logLogin({ accountId = null, orgId = null, result, method = null, ip = null, userAgent = null }) {
      db.prepare('INSERT INTO login_events (account_id, org_id, result, method, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)')
        .run(accountId, orgId, result, method, ip, userAgent ? String(userAgent).slice(0, 300) : null);
    },
    /** Kopierer navn og e-post fra kontoen til brukeren i en organisasjon. */
    syncUser(orgId, accountId) {
      const acc = p.account(accountId);
      if (acc) p.orgDb(orgId).prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(acc.name, acc.email, accountId);
    },
    close() {
      for (const d of orgDbs.values()) d.close();
      orgDbs.clear();
      db.close();
    },
  };

  migrateLegacy(p);
  // Vedlegg som ligger ukryptert (fra før kryptering kom) krypteres nå
  for (const o of p.orgs({ all: true })) {
    try {
      const n = p.files(o.id).encryptExisting();
      if (n) log.log(`Krypterte ${n} eldre vedlegg for ${o.name}.`);
    } catch (e) {
      log.error(`Kunne ikke kryptere vedleggene for ${o.name}: ${e.message}`);
      throw e;
    }
  }
  return p;
}

/**
 * Eldre installasjon (én database for ett lag): registreres som organisasjon nr. 1.
 * Innlogging (passord, tofaktor, invitasjoner), enheter og økter flyttes til plattformdatabasen.
 */
function migrateLegacy(p) {
  const { db, dataDir } = p;
  if (db.prepare('SELECT 1 FROM orgs LIMIT 1').get()) return;
  const legacy = path.join(dataDir, 'styreapp.db');
  if (!fs.existsSync(legacy)) return;
  const odb = openDb(legacy);
  const users = odb.prepare('SELECT * FROM users ORDER BY id').all();
  const name = (odb.prepare("SELECT value FROM settings WHERE key = 'club_name'").get() || {}).value || 'Skytterlaget';
  odb.close();
  tx(db, () => {
    db.prepare("INSERT INTO orgs (id, name, org_type, dir) VALUES (1, ?, 'skytterlag', '.')").run(name);
    db.prepare("INSERT OR IGNORE INTO org_addons (org_id, addon, status, decided_at) VALUES (1, 'skytterlag', 'godkjent', datetime('now'))").run();
    const firstAdmin = users.find((u) => u.role === 'admin' && u.active);
    for (const u of users) {
      db.prepare(`INSERT INTO accounts (id, email, name, password_hash, invite_token, invite_expires, invite_org_id,
                                        totp_secret, totp_enabled, totp_last_step, totp_recovery, platform_admin, last_org_id, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 1, ?)`)
        .run(u.id, u.email, u.name, u.password_hash, u.invite_token, u.invite_expires,
          u.totp_secret, u.totp_enabled || 0, u.totp_last_step, u.totp_recovery,
          firstAdmin && firstAdmin.id === u.id ? 1 : 0, u.created_at);
      db.prepare('INSERT INTO memberships (account_id, org_id) VALUES (?, 1)').run(u.id);
    }
  });
  const o = p.orgDb(1);
  tx(db, () => {
    for (const d of o.prepare('SELECT * FROM user_devices').all()) {
      db.prepare('INSERT OR IGNORE INTO account_devices (account_id, device_hash, user_agent, ip, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)')
        .run(d.user_id, d.device_hash, d.user_agent, d.ip, d.first_seen, d.last_seen);
    }
    // Innloggede brukere forblir innlogget i laget sitt
    for (const s of o.prepare('SELECT * FROM sessions').all()) {
      let data;
      try { data = JSON.parse(s.data); } catch { continue; }
      if (data.userId) data.orgId = 1;
      db.prepare('INSERT OR IGNORE INTO sessions (sid, data, expires) VALUES (?, ?, ?)').run(s.sid, JSON.stringify(data), s.expires);
    }
  });
  // Hemmeligheter ligger nå bare i plattformdatabasen
  o.exec(`UPDATE users SET password_hash = NULL, invite_token = NULL, invite_expires = NULL,
          totp_secret = NULL, totp_last_step = NULL, totp_recovery = NULL;
          DELETE FROM user_devices; DELETE FROM sessions;`);
}

module.exports = { openPlatform, ORG_TYPES, ADDONS };
