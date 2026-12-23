'use strict';
/**
 * Sikkerhetskopi: en zip-fil med et konsistent øyeblikksbilde av databasen og (valgfritt) alle vedlegg.
 *
 *   styreapp.db      – databasen (innloggingsøkter er fjernet)
 *   uploads/…        – alle opplastede filer (dokumenter, logo, Skytterboka-PDF …)
 *   LESMEG.txt       – hva kopien inneholder og hvordan den legges tilbake
 *
 * Zip-filen skrives fil for fil rett til nettleseren, så store vedlegg ikke må holdes i minnet samtidig.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');

const deflateRaw = promisify(zlib.deflateRaw);
const MAX_ZIP_BYTES = 0xffffffff - 64 * 1024 * 1024; // vanlig zip (uten zip64) tåler opptil 4 GB

/** Lager et konsistent øyeblikksbilde av databasen i en midlertidig fil. Returnerer stien. */
function snapshotDatabase(db) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-backup-'));
  const file = path.join(dir, 'styreapp.db');
  db.prepare('VACUUM INTO ?').run(file);
  // Aktive innloggingsøkter skal ikke følge med i en kopi
  const copy = new DatabaseSync(file);
  try {
    copy.exec('DELETE FROM sessions; VACUUM;');
  } finally {
    copy.close();
  }
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Vedlegg i kopien. Med files (kryptert lager) dekrypteres de, slik at laget kan lese sin egen kopi uten nøkkel. */
function listUploads(files) {
  const uploadDir = files.dir;
  if (!fs.existsSync(uploadDir)) return [];
  return fs.readdirSync(uploadDir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => ({ name: `uploads/${e.name}`, path: path.join(uploadDir, e.name), read: () => files.readAsync(e.name), size: fs.statSync(path.join(uploadDir, e.name)).size }));
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** Skriver zip til en strøm. entries: [{ name, path } | { name, data: Buffer } | { name, read() }]. read() som gir null hoppes over. */
async function writeZip(out, entries, now = new Date()) {
  const { time, date } = dosDateTime(now);
  const central = [];
  let offset = 0;
  const write = (buf) => new Promise((resolve, reject) => {
    offset += buf.length;
    if (out.write(buf)) resolve();
    else { out.once('drain', resolve); out.once('error', reject); }
  });

  for (const entry of entries) {
    const raw = entry.data || (entry.read ? await entry.read() : await fs.promises.readFile(entry.path));
    if (!raw) continue; // f.eks. en PDF-kopi som ikke lot seg lage
    const crc = zlib.crc32(raw);
    const deflated = await deflateRaw(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const name = Buffer.from(entry.name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8-filnavn
    header.writeUInt16LE(useDeflate ? 8 : 0, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    central.push({ name, crc, method: useDeflate ? 8 : 0, csize: body.length, usize: raw.length, offset });
    await write(header);
    await write(name);
    await write(body);
  }

  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0x0800, 8);
    h.writeUInt16LE(c.method, 10);
    h.writeUInt16LE(time, 12);
    h.writeUInt16LE(date, 14);
    h.writeUInt32LE(c.crc, 16);
    h.writeUInt32LE(c.csize, 20);
    h.writeUInt32LE(c.usize, 24);
    h.writeUInt16LE(c.name.length, 28);
    // ekstra felt, kommentar, disk, interne/eksterne attributter = 0
    h.writeUInt32LE(c.offset, 42);
    await write(h);
    await write(c.name);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - cdStart, 12);
  end.writeUInt32LE(cdStart, 16);
  await write(end);
}

function readme({ clubName, version, withUploads, readable, readableOnly, when, counts }) {
  const lesbar = readable ? `
Lesbar kopi (mappen Lesbar)
  Kan åpnes uten appen:
  - Dokumenter/  alle dokumenter med riktige navn, ordnet i samme mapper som
                 i appen – åpnes i Word, Excel, PDF-leser osv.
  - *.csv        medlemmer, styret/utvalg, våpen, ammunisjon, utlån og
                 arbeidslogg – åpnes i Excel
  - *.md         møter, årsberetning, stillingsinstrukser, årshjul og oppgaver
  - *.pdf/*.docx møteprotokoller og innkallinger, årsberetninger og
                 stillingsinstrukser som PDF og Word, med lagets og
                 hovedorganisasjonens logo. Oppgaver, årshjul, arbeidslogg og
                 styret og utvalg, utlånserklæringer og elektronisk signerte
                 avsnitt (mappen Signerte dokumenter) som PDF. Opplastede Word-/Excel-filer får
                 også en PDF-kopi når serveren har LibreOffice.
  - Obsidian:    velg «Open folder as vault» og pek på mappen Lesbar.
                 Start med notatet «Start her».
  Den lesbare kopien er et arkiv. Den kan ikke legges tilbake i appen.
` : '';
  if (readableOnly) {
    return `Lesbar kopi av styreappen for ${clubName}
Laget: ${when}
Appversjon: ${version}

VIKTIG: Filen inneholder personopplysninger (medlemsregister med kontaktinformasjon)
og lagets dokumenter. Oppbevar den trygt, og slett den når den ikke trengs.
${lesbar}`;
  }
  return `Sikkerhetskopi av styreappen for ${clubName}
Laget: ${when}
Appversjon: ${version}
Innhold: database${withUploads ? ` og ${counts.uploads} vedlegg` : ' (uten vedlegg)'}${readable ? ', pluss lesbar kopi' : ''}
Medlemmer: ${counts.members} · Brukere: ${counts.users} · Dokumenter: ${counts.documents}

VIKTIG: Filen inneholder personopplysninger (medlemsregister med kontaktinformasjon),
dokumenter og krypterte passord. Oppbevar den trygt, og slett den når den ikke trengs.

Innhold
  styreapp.db   Databasen (SQLite). Innloggingsøkter er fjernet.
  uploads/      Alle opplastede filer. Filnavnene er tilfeldige; databasen
                kobler dem til dokumentene.

Slik legges kopien tilbake
  1. Stopp appen.
  2. Pakk ut zip-filen i datamappen (DATA_DIR, standard ./data), slik at
     styreapp.db og uploads/ erstatter de eksisterende (mappen Lesbar trengs ikke).
  3. Slett eventuelle filer styreapp.db-wal og styreapp.db-shm i samme mappe.
  4. Start appen. Alle må logge inn på nytt.
${lesbar}`;
}

/**
 * Sender sikkerhetskopien som nedlasting.
 * @returns {Promise<{ files: number, bytes: number }>}
 */
async function sendBackup(res, { db, files, clubName, version, withUploads, readable, readableOnly }) {
  const uploads = withUploads && !readableOnly ? listUploads(files) : [];
  const lesbar = readable || readableOnly ? readable() : null;
  const snap = snapshotDatabase(db);
  try {
    const dbSize = fs.statSync(snap.file).size;
    const total = (readableOnly ? 0 : dbSize) + uploads.reduce((s, u) => s + u.size, 0) + (lesbar ? lesbar.entries.reduce((s, e) => s + e.size, 0) : 0);
    if (total > MAX_ZIP_BYTES) {
      const err = new Error('Sikkerhetskopien blir større enn 4 GB. Last ned bare databasen, og ta kopi av vedleggene direkte fra serveren.');
      err.status = 413;
      if (lesbar) err.message = 'Sikkerhetskopien blir større enn 4 GB. Last ned uten lesbar kopi, eller bare databasen.';
      throw err;
    }
    const when = new Date();
    const count = (sql) => db.prepare(sql).get().n;
    const counts = {
      members: count('SELECT COUNT(*) AS n FROM members'),
      users: count('SELECT COUNT(*) AS n FROM users'),
      documents: count('SELECT COUNT(*) AS n FROM documents'),
      uploads: uploads.length,
    };
    const stamp = when.toISOString().slice(0, 10);
    const fileName = readableOnly ? `styreapp-lesbar-kopi-${stamp}.zip` : `styreapp-sikkerhetskopi-${stamp}${withUploads ? '' : '-database'}.zip`;
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    const entries = [
      { name: 'LESMEG.txt', data: Buffer.from(readme({ clubName, version, withUploads, readable: !!lesbar, readableOnly, when: when.toLocaleString('nb-NO', { timeZone: 'Europe/Oslo' }), counts }), 'utf8') },
      ...(readableOnly ? [] : [{ name: 'styreapp.db', path: snap.file }, ...uploads]),
      ...(lesbar ? lesbar.entries : []),
    ];
    await writeZip(res, entries, when);
    res.end();
    return { files: entries.length, bytes: total };
  } finally {
    snap.cleanup();
  }
}

module.exports = { sendBackup, writeZip, snapshotDatabase, listUploads };
