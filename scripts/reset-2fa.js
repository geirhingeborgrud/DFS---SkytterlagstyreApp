'use strict';
/**
 * Nødløsning: nullstiller tofaktorinnlogging for en bruker direkte i databasen.
 * Brukes når den eneste Skytterlagadmin har mistet både mobilen og reservekodene.
 * Krever tilgang til serveren (der appen kjører):
 *
 *   npm run reset-2fa -- epost@eksempel.no
 *
 * Brukeren må sette opp tofaktor på nytt ved neste innlogging.
 */
const path = require('node:path');
const { openDb, logActivity } = require('../src/db');

const email = process.argv[2];
if (!email) {
  console.error('Bruk: npm run reset-2fa -- epost@eksempel.no');
  process.exit(1);
}
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const db = openDb(path.join(dataDir, 'styreapp.db'));
const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
if (!user) {
  console.error(`Fant ingen bruker med e-post ${email}.`);
  process.exit(1);
}
db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL, totp_recovery = NULL WHERE id = ?').run(user.id);
for (const s of db.prepare('SELECT sid, data FROM sessions').all()) {
  try { if (JSON.parse(s.data).userId === user.id) db.prepare('DELETE FROM sessions WHERE sid = ?').run(s.sid); } catch { /* ignorer */ }
}
logActivity(db, null, 'tofaktor-nullstilt', `${user.name} (fra serveren)`);
console.log(`Tofaktor er nullstilt for ${user.name} (${email}). Brukeren setter det opp på nytt ved neste innlogging.`);
db.close();
