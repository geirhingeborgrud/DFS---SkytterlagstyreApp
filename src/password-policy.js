'use strict';
/**
 * Passordregler: minst 12 tegn, og ikke et vanlig passord eller en variant av det
 * (f.eks. «Passord2024!» eller «sommer123456»). Lange, unike passfraser er best.
 */
const MIN_LENGTH = 12;

// Vanlige passord og ord som ofte brukes som grunnlag (norske og internasjonale).
// Sjekkes mot passordet med små bokstaver, uten tall og tegn på slutten/starten.
const COMMON = new Set(`
passord password passw0rd qwerty qwertyuiop qwertyuiopå asdfgh asdfghjkl asdfghjklø zxcvbn zxcvbnm azerty
abc abcdef abcdefgh abcdefghijkl letmein welcome velkommen admin administrator root login logginn innlogging
hemmelig secret sommer vinter høst var vår sol solskinn norge norway oslo bergen trondheim stavanger bærum
skytter skyting skytterlag skytterlaget gevær rifle pistol blink styret styre styreapp styreappen
iloveyou jegelskerdeg elskerdeg kjæreste fotball football hockey ski skiing sjakk monkey dragon master
sunshine princess shadow superman batman starwars pokemon trustno test testing tester bruker user guest
changeme endremeg default standard summer winter spring autumn hello hallo heisann hei kake sjokolade
mamma pappa familie hjemme hytta katt hund kanin baby jesus kristus god freedom whatever nothing
`.split(/\s+/).filter(Boolean));

// Hele passord som er vanlige selv om de er lange nok
const COMMON_FULL = new Set([
  '123456789012', '1234567890123', '12345678901234', '123456123456', '111111111111', '000000000000',
  '123123123123', '1q2w3e4r5t6y', '1qaz2wsx3edc', 'qwertyuiop12', 'qwerty123456', 'password1234',
  'passord12345', 'passord123456', 'abcdefghijkl', 'aaaaaaaaaaaa', 'qazwsxedcrfv', 'zaq12wsxcde3',
]);

function isSequence(s) {
  if (s.length < 6) return false;
  const codes = [...s].map((c) => c.codePointAt(0));
  const d = codes[1] - codes[0];
  return Math.abs(d) <= 1 && codes.every((c, i) => i === 0 || c - codes[i - 1] === d);
}

/**
 * Returnerer feilmelding, eller null hvis passordet er godt nok.
 * ctx: { email, name, clubName } – passordet bør ikke bygge på disse.
 */
function validatePassword(pw, ctx = {}) {
  if (typeof pw !== 'string' || [...pw].length < MIN_LENGTH) return `Passordet må ha minst ${MIN_LENGTH} tegn. Tips: bruk tre–fire tilfeldige ord, f.eks. «blå-traktor-sover-høyt».`;
  if (pw.length > 200) return 'Passordet er for langt (maks 200 tegn).';
  const lower = pw.toLowerCase();
  if (COMMON_FULL.has(lower)) return 'Dette passordet er for vanlig. Velg et annet.';
  const core = lower.replace(/^[^a-zæøå]+|[^a-zæøå]+$/g, '');
  const letters = lower.replace(/[^a-zæøå]/g, '');
  if (!core || COMMON.has(core) || COMMON.has(letters) || isSequence(lower) || new Set(lower).size <= 3) {
    return 'Passordet er for lett å gjette (vanlig ord, tallrekke eller gjentakelser). Bruk gjerne tre–fire tilfeldige ord.';
  }
  // Gjentatte vanlige ord, f.eks. «passordpassord»
  for (const w of COMMON) if (w.length >= 4 && letters.length >= 4 && letters.split(w).join('') === '') return 'Passordet er for lett å gjette. Velg et annet.';
  const personal = [ctx.email && String(ctx.email).split('@')[0], ctx.name, ctx.clubName]
    .filter(Boolean).map((x) => String(x).toLowerCase().replace(/[^a-zæøå0-9]/g, '')).filter((x) => x.length >= 4);
  const compact = lower.replace(/[^a-zæøå0-9]/g, '');
  if (personal.some((p) => compact === p || (compact.includes(p) && compact.length - p.length < 6))) {
    return 'Passordet ligner for mye på navnet, e-posten eller organisasjonen din.';
  }
  return null;
}

module.exports = { validatePassword, MIN_LENGTH };
