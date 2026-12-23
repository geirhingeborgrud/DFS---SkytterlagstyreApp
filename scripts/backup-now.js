'use strict';
/**
 * Tar kryptert sikkerhetskopi av alle aktive organisasjoner nå (samme som den nattlige kjøringen):
 *
 *   npm run backup
 */
const path = require('node:path');
const { openPlatform } = require('../src/platform');
const serverBackup = require('../src/server-backup');

(async () => {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const platform = openPlatform(dataDir);
  const done = await serverBackup.runNightly(platform, platform.backupDir);
  for (const d of done) console.log(`${platform.org(d.id).name}: ${d.file}`);
  platform.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
