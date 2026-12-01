'use strict';
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * Appens versjon. Versjonsnummeret står i package.json og følger semantisk versjonering:
 *   MAJOR.MINOR.PATCH – f.eks. 1.2.3
 *   MAJOR: store endringer som krever tiltak ved oppgradering
 *   MINOR: nye funksjoner
 *   PATCH: feilrettinger
 * I tillegg vises kort commit-id, slik at man ser nøyaktig hvilken kode som kjører.
 */
const pkg = require(path.join(__dirname, '..', 'package.json'));

function gitCommit() {
  // Vertstjenester setter ofte commit-id som miljøvariabel
  const env = process.env.APP_COMMIT || process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RENDER_GIT_COMMIT
    || process.env.SOURCE_VERSION || process.env.GIT_COMMIT;
  if (env) return env.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).toString().trim() || null;
  } catch {
    return null;
  }
}

const version = pkg.version;
const commit = gitCommit();
const startedAt = new Date().toISOString();

module.exports = {
  version,
  commit,
  startedAt,
  label: commit ? `v${version} (${commit})` : `v${version}`,
};
