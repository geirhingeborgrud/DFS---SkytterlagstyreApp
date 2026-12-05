'use strict';
/**
 * Nødløsning: nullstiller tofaktorinnlogging for en konto direkte i plattformdatabasen.
 * Brukes når den eneste administratoren har mistet både mobilen og reservekodene.
 * Krever tilgang til serveren (der appen kjører):
 *
 *   npm run reset-2fa -- epost@eksempel.no
 *
 * Brukeren må sette opp tofaktor på nytt ved neste innlogging.
 */
const path = require('node:path');
const { openPlatform } = require('../src/platform');
const { logActivity } = require('../src/db');

const email = process.argv[2];
if (!email) {
  console.error('Bruk: npm run reset-2fa -- epost@eksempel.no');
  process.exit(1);
}
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const platform = openPlatform(dataDir);
const acc = platform.accountByEmail(email);
if (!acc) {
  console.error(`Fant ingen konto med e-post ${email}.`);
  process.exit(1);
}
const db = platform.db;
db.prepare('UPDATE accounts SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, totp_recovery = NULL WHERE id = ?').run(acc.id);
for (const s of db.prepare('SELECT sid, data FROM sessions').all()) {
  try { if (JSON.parse(s.data).userId === acc.id) db.prepare('DELETE FROM sessions WHERE sid = ?').run(s.sid); } catch { /* ignorer */ }
}
for (const o of platform.accountOrgs(acc.id)) logActivity(platform.orgDb(o.id), null, 'tofaktor-nullstilt', `${acc.name} (fra serveren)`);
console.log(`Tofaktor er nullstilt for ${acc.name} (${email}). Brukeren setter det opp på nytt ved neste innlogging.`);
platform.close();
