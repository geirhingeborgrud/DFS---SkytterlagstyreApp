'use strict';
const path = require('node:path');
const fs = require('node:fs');

// Enkel .env-støtte uten ekstra avhengigheter
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const { openPlatform } = require('./platform');
const { createMailer } = require('./mailer');
const { createApp } = require('./app');
const appVersion = require('./version');

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const platform = openPlatform(dataDir);
const mailer = createMailer();

if (!process.env.SESSION_SECRET) {
  console.warn('ADVARSEL: SESSION_SECRET er ikke satt. Brukere logges ut ved omstart. Sett SESSION_SECRET i .env.');
}
if (!mailer.configured) {
  console.warn('Merk: SMTP er ikke konfigurert – e-post blir kun simulert og logget i appen.');
}

const app = createApp({
  platform,
  mailer,
  sessionSecret: process.env.SESSION_SECRET,
  baseUrl: process.env.BASE_URL,
  secureCookies: String(process.env.SECURE_COOKIES || '').toLowerCase() === 'true',
});

// Påminnelser for faste oppgaver i årshjulet (3 uker og 1 uke før frist): sjekkes hver time
const annual = require('./annual');
const events = require('./events');
const tripletex = require('./tripletex');
const remind = async () => {
  for (const o of platform.orgs()) {
    await annual.runReminders({ db: platform.orgDb(o.id), mailer, baseUrl: process.env.BASE_URL })
      .catch((e) => console.error(`Påminnelser for årshjulet feilet (${o.name}):`, e.message));
    // Kalender: hent abonnerte kalendere (Outlook/Google), og påminn ansvarlige for hendelser 3 uker og 1 uke før
    await events.syncAll(platform.orgDb(o.id)).catch((e) => console.error(`Henting av kalendere feilet (${o.name}):`, e.message));
    await tripletex.syncIfDue(platform.orgDb(o.id), platform.dataKey(o.id))
      .catch((e) => console.error(`Henting fra Tripletex feilet (${o.name}):`, e.message));
    await events.runReminders({ db: platform.orgDb(o.id), mailer, baseUrl: process.env.BASE_URL })
      .catch((e) => console.error(`Påminnelser for hendelser feilet (${o.name}):`, e.message));
  }
};
setTimeout(remind, 60 * 1000).unref();
setInterval(remind, 60 * 60 * 1000).unref();

// Kryptert sikkerhetskopi av hver organisasjon hver natt (etter kl. 02 norsk tid), 30 dager + 12 måneder
const serverBackup = require('./server-backup');
let lastNightly = null;
const nightly = async () => {
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Oslo', hour: '2-digit', hour12: false }));
  const today = serverBackup.osloDate();
  const fs = require('node:fs');
  const marker = path.join(platform.backupDir, 'siste-kjoring.txt');
  if (!lastNightly && fs.existsSync(marker)) lastNightly = serverBackup.osloDate(new Date(fs.readFileSync(marker, 'utf8').split('\n')[0]));
  if (hour < 2 || lastNightly === today) return;
  lastNightly = today;
  fs.mkdirSync(platform.backupDir, { recursive: true, mode: 0o700 });
  const done = await serverBackup.runNightly(platform, platform.backupDir);
  console.log(`Nattlig sikkerhetskopi: ${done.length} organisasjoner → ${platform.backupDir}`);
};
setTimeout(() => nightly().catch((e) => console.error('Nattlig sikkerhetskopi feilet:', e.message)), 2 * 60 * 1000).unref();
setInterval(() => nightly().catch((e) => console.error('Nattlig sikkerhetskopi feilet:', e.message)), 60 * 60 * 1000).unref();

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`Styreappen ${appVersion.label} kjører på http://localhost:${port}`);
});
