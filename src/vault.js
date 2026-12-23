'use strict';
/**
 * Kryptering av organisasjonenes filer (AES-256-GCM).
 *
 *  - Hver organisasjon har sin egen datanøkkel (32 tilfeldige byte).
 *  - Datanøkkelen lagres kryptert («pakket inn») med hovednøkkelen i plattformdatabasen.
 *  - Hovednøkkelen ligger utenfor datadisken: miljøvariabelen MASTER_KEY eller filen MASTER_KEY_FILE.
 *    Uten hovednøkkel kan verken filene eller sikkerhetskopiene leses, selv om noen får tak i datadisken.
 *
 * Filformat: «SAENC1» (6 byte) + IV (12 byte) + kryptert innhold + autentiseringstagg (16 byte).
 * Filer uten dette hodet er ukrypterte (fra før kryptering kom) og leses som de er,
 * og krypteres ved oppstart (encryptExisting).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MAGIC = Buffer.from('SAENC1');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN;

/** Leser hovednøkkelen. Lager en ny nøkkelfil hvis ingen er satt (med advarsel). */
function loadMasterKey({ env = process.env, dataDir, log = console } = {}) {
  const parse = (text, from) => {
    const key = Buffer.from(String(text).trim(), 'base64');
    if (key.length !== 32) throw new Error(`Hovednøkkelen i ${from} må være 32 byte, base64-kodet (lag en med: openssl rand -base64 32)`);
    return key;
  };
  if (env.MASTER_KEY) return { key: parse(env.MASTER_KEY, 'MASTER_KEY'), source: 'MASTER_KEY' };
  const file = env.MASTER_KEY_FILE || (dataDir && path.join(path.dirname(path.resolve(dataDir)), 'styreapp-master.key'));
  if (!file) throw new Error('Hovednøkkel mangler');
  if (fs.existsSync(file)) return { key: parse(fs.readFileSync(file, 'utf8'), file), source: file };
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600 });
  log.warn(`Ny hovednøkkel for kryptering er laget i ${file}. Ta vare på den utenfor serveren: uten den kan verken filer eller sikkerhetskopier leses. Sett helst MASTER_KEY eller MASTER_KEY_FILE til et sted utenfor datadisken.`);
  return { key, source: file, created: true };
}

function encrypt(key, plain) {
  const iv = crypto.randomBytes(IV_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([MAGIC, iv, c.update(plain), c.final(), c.getAuthTag()]);
}

function isEncrypted(buf) {
  return buf.length >= HEADER_LEN + TAG_LEN && buf.subarray(0, MAGIC.length).equals(MAGIC);
}

function decrypt(key, data) {
  if (!isEncrypted(data)) return data; // ukryptert fil fra før kryptering
  const iv = data.subarray(MAGIC.length, HEADER_LEN);
  const tag = data.subarray(data.length - TAG_LEN);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data.subarray(HEADER_LEN, data.length - TAG_LEN)), d.final()]);
}

/** Pakker inn / ut en datanøkkel med hovednøkkelen (lagres som base64). */
const wrapKey = (master, dataKey) => encrypt(master, dataKey).toString('base64');
const unwrapKey = (master, wrapped) => decrypt(master, Buffer.from(wrapped, 'base64'));

/** Krypterende strøm: skriver hode + IV først og taggen til slutt. */
function encryptStream(key) {
  const iv = crypto.randomBytes(IV_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  let started = false;
  return new Transform({
    transform(chunk, enc, cb) {
      if (!started) { this.push(Buffer.concat([MAGIC, iv])); started = true; }
      cb(null, c.update(chunk));
    },
    flush(cb) {
      if (!started) this.push(Buffer.concat([MAGIC, iv]));
      this.push(c.final());
      this.push(c.getAuthTag());
      cb();
    },
  });
}

/** Filer for én organisasjon. */
function orgFiles(dir, key) {
  const full = (name) => {
    const p = path.join(dir, path.basename(name));
    if (path.dirname(p) !== path.resolve(dir)) throw new Error('Ugyldig filnavn');
    return p;
  };
  return {
    dir,
    path: full,
    exists: (name) => fs.existsSync(full(name)),
    write(name, data) { fs.writeFileSync(full(name), encrypt(key, Buffer.isBuffer(data) ? data : Buffer.from(data))); },
    read(name) { return decrypt(key, fs.readFileSync(full(name))); },
    async readAsync(name) { return decrypt(key, await fs.promises.readFile(full(name))); },
    remove(name, cb = () => {}) { fs.rm(full(name), { force: true }, cb); },
    /**
     * Lagring for multer: filen krypteres mens den lastes opp, og havner aldri ukryptert på disken.
     * filename(req, file) → lagret navn.
     */
    multerStorage(filename) {
      return {
        _handleFile(req, file, cb) {
          const name = filename(req, file);
          const target = full(name);
          let size = 0;
          const counter = new Transform({ transform(chunk, enc, done) { size += chunk.length; done(null, chunk); } });
          pipeline(file.stream, counter, encryptStream(key), fs.createWriteStream(target))
            .then(() => cb(null, { destination: dir, filename: name, path: target, size }))
            .catch((e) => { fs.rm(target, { force: true }, () => cb(e)); });
        },
        _removeFile(req, file, cb) { fs.rm(file.path, { force: true }, cb); },
      };
    },
    /** Krypterer filer som ligger ukryptert (fra før kryptering kom). Returnerer antall. */
    encryptExisting() {
      if (!fs.existsSync(dir)) return 0;
      let n = 0;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile()) continue;
        const p = path.join(dir, e.name);
        const fd = fs.openSync(p, 'r');
        const head = Buffer.alloc(MAGIC.length);
        fs.readSync(fd, head, 0, MAGIC.length, 0);
        fs.closeSync(fd);
        if (head.equals(MAGIC)) continue;
        const tmp = `${p}.krypterer`;
        fs.writeFileSync(tmp, encrypt(key, fs.readFileSync(p)));
        fs.renameSync(tmp, p);
        n++;
      }
      return n;
    },
  };
}

module.exports = { loadMasterKey, encrypt, decrypt, isEncrypted, wrapKey, unwrapKey, orgFiles, MAGIC };
