'use strict';
/**
 * PDF-kopi av opplastede Office-filer (Word, Excel, PowerPoint, OpenDocument, RTF) med LibreOffice,
 * når LibreOffice finnes på serveren. Finnes det ikke, hoppes PDF-kopien over – originalen følger uansett med.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const CONVERTIBLE = new Set(['.doc', '.docx', '.odt', '.rtf', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp']);
const TIMEOUT_MS = 60_000;

let cached;
/** Stien til LibreOffice (soffice), eller null. Kan overstyres med SOFFICE_PATH, og slås av med SOFFICE_PATH=off. */
function sofficePath() {
  if (cached !== undefined) return cached;
  const env = process.env.SOFFICE_PATH;
  if (env === 'off') return (cached = null);
  for (const candidate of [env, 'soffice', 'libreoffice'].filter(Boolean)) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 20_000 });
      return (cached = candidate);
    } catch { /* prøv neste */ }
  }
  return (cached = null);
}

const canConvert = (fileName) => CONVERTIBLE.has(path.extname(fileName || '').toLowerCase()) && !!sofficePath();

/** Gjør en Office-fil (Buffer) om til PDF. Returnerer Buffer, eller null hvis det ikke lykkes. */
async function officeToPdf(data, fileName) {
  const bin = sofficePath();
  if (!bin || !data) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styreapp-pdf-'));
  try {
    const ext = path.extname(fileName).toLowerCase();
    const input = path.join(dir, `dokument${ext}`);
    fs.writeFileSync(input, data);
    await new Promise((resolve) => {
      execFile(bin, ['--headless', '--norestore', `-env:UserInstallation=file://${dir}/profil`, '--convert-to', 'pdf', '--outdir', dir, input],
        { timeout: TIMEOUT_MS, stdio: 'ignore' }, () => resolve());
    });
    const out = path.join(dir, 'dokument.pdf');
    return fs.existsSync(out) ? fs.readFileSync(out) : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { canConvert, officeToPdf, sofficePath };
