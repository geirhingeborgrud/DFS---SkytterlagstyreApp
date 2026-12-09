'use strict';
/**
 * Oversikt under Medlemmer: antall aktive medlemmer, hvem som har betalt kontingent
 * (i år, i fjor, ett av de to siste årene) og fordeling i skytterklassene.
 * Kontingentåret følger kalenderåret.
 */
const { today } = require('./helpers');

/** Skytterklassene i DFS i fast rekkefølge, med vanlige skrivemåter. */
const CLASSES = [
  ['R', 'Rekrutt', ['r', 'rekrutt']],
  ['ER', 'Eldre rekrutt', ['er', 'eldrerekrutt']],
  ['J', 'Junior', ['j', 'junior']],
  ['EJ', 'Eldre junior', ['ej', 'eldrejunior']],
  ['1', 'Klasse 1', ['1', 'klasse1', 'kl1']],
  ['2', 'Klasse 2', ['2', 'klasse2', 'kl2']],
  ['3', 'Klasse 3', ['3', 'klasse3', 'kl3']],
  ['4', 'Klasse 4', ['4', 'klasse4', 'kl4']],
  ['5', 'Klasse 5', ['5', 'klasse5', 'kl5']],
  ['V55', 'Veteran 55', ['v55', 'veteran', 'veteran55']],
  ['V65', 'Veteran 65', ['v65', 'eldreveteran', 'veteran65']],
  ['V73', 'Veteran 73', ['v73', 'seniorveteran', 'veteran73']],
];
/** Disipliner i DFS (stevnets hovedøvelse). */
const DISCIPLINES = {
  bane: 'Bane',
  felt: 'Felt',
  felthurtig: 'Felthurtigskyting',
  stang: 'Stang',
  skogslop: 'Skogsløp',
  innendors: 'Innendørs 15 m',
  annet: 'Annet',
};

/** Gjetter disiplin ut fra stevnets navn («Feltstevne», «Banestevne 200 m», «Skogsløp» …). */
function guessDiscipline(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return null;
  if (/felthurtig/.test(n)) return 'felthurtig';
  if (/skogsl[øo]p/.test(n)) return 'skogslop';
  if (/\bstang/.test(n)) return 'stang';
  if (/innend[øo]rs|miniatyr|15 ?m\b/.test(n)) return 'innendors';
  if (/felt/.test(n)) return 'felt';
  if (/bane|100 ?m\b|200 ?m\b/.test(n)) return 'bane';
  return null;
}

const norm = (s) => String(s || '').toLowerCase().replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a').replace(/[^a-z0-9]/g, '');

/** Klassen i fast form (f.eks. «Klasse 3» → «3», «Veteran» → «V55»), eller teksten slik den er. */
function normalizeClass(v) {
  const n = norm(v);
  if (!n) return null;
  const hit = CLASSES.find(([, , alts]) => alts.includes(n));
  return hit ? hit[0] : String(v).trim();
}

/** Året en importverdi gjelder: «2026», «12.03.2026», «2026-03-12», «Ja»/«x» (= i år). Ellers null. */
function paidYear(v, now = today(), yearCol = null) {
  const s = String(v || '').trim();
  if (!s) return null;
  // «Ja»/«Betalt» med egen årskolonne (kontingentliste): bruk året i den kolonnen
  if (yearCol && /^\d{4}$/.test(String(yearCol).trim()) && /^(ja|j|x|yes|betalt|true|1)$/i.test(s)) return Number(String(yearCol).trim());
  let m = /^(\d{4})$/.exec(s) || /^\d{4}-\d{2}-\d{2}/.exec(s) && [null, s.slice(0, 4)] || /^\d{1,2}\.\d{1,2}\.(\d{4})$/.exec(s);
  if (m) return Number(m[1]);
  if (/^(ja|j|x|yes|betalt|true|1)$/i.test(s)) return Number(now.slice(0, 4));
  return null;
}

function setPaid(db, memberId, year, paid, { date = today(), source = 'manuell' } = {}) {
  if (paid) {
    db.prepare(`INSERT INTO member_payments (member_id, year, paid_on, source) VALUES (?, ?, ?, ?)
                ON CONFLICT(member_id, year) DO NOTHING`).run(memberId, year, date, source);
  } else {
    db.prepare('DELETE FROM member_payments WHERE member_id = ? AND year = ?').run(memberId, year);
  }
}

/** Betalte år per medlem: Map(member_id → Set(år)). */
function paidYears(db) {
  const map = new Map();
  for (const r of db.prepare('SELECT member_id, year FROM member_payments').all()) {
    if (!map.has(r.member_id)) map.set(r.member_id, new Set());
    map.get(r.member_id).add(r.year);
  }
  return map;
}

function stats(db, now = today()) {
  const year = Number(now.slice(0, 4));
  const members = db.prepare('SELECT id, class FROM members WHERE active = 1').all();
  const paid = paidYears(db);
  const has = (m, y) => paid.has(m.id) && paid.get(m.id).has(y);
  const thisYear = members.filter((m) => has(m, year)).length;
  const lastYear = members.filter((m) => has(m, year - 1)).length;
  const either = members.filter((m) => has(m, year) || has(m, year - 1)).length;

  const counts = new Map();
  for (const m of members) {
    const c = normalizeClass(m.class) || '';
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const classes = CLASSES.filter(([k]) => counts.has(k)).map(([k, label]) => ({ key: k, label, n: counts.get(k) }));
  const known = new Set(CLASSES.map(([k]) => k));
  const other = [...counts.keys()].filter((k) => k && !known.has(k)).sort((a, b) => a.localeCompare(b, 'nb'))
    .map((k) => ({ key: k, label: k, n: counts.get(k) }));
  const none = counts.get('') || 0;
  const list = [...classes, ...other, ...(none ? [{ key: '', label: 'Ikke registrert', n: none, none: true }] : [])];
  return {
    year, total: members.length, thisYear, lastYear, either, notPaid: members.length - either,
    anyPayments: paid.size > 0,
    classes: list, maxClass: Math.max(1, ...list.map((c) => c.n)),
  };
}

/**
 * Stevnedeltakelse per år og disiplin: antall starter (deltakelser) og antall ulike skyttere.
 * Stevner uten disiplin gjettes ut fra navnet, ellers «Ikke angitt».
 */
function competitionStats(db) {
  const rows = db.prepare(`SELECT c.id, c.name, c.date, c.discipline, p.member_id FROM competitions c
                           JOIN competition_participants p ON p.competition_id = c.id`).all();
  const keys = [...Object.keys(DISCIPLINES), ''];
  const years = new Map();
  const totals = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) {
    const y = Number(r.date.slice(0, 4));
    const d = DISCIPLINES[r.discipline] ? r.discipline : guessDiscipline(r.name) || '';
    if (!years.has(y)) years.set(y, { year: y, starts: Object.fromEntries(keys.map((k) => [k, 0])), shooters: new Set(), comps: new Set(), total: 0 });
    const Y = years.get(y);
    Y.starts[d]++; Y.total++; Y.shooters.add(r.member_id); Y.comps.add(r.id);
    totals[d]++;
  }
  const used = keys.filter((k) => totals[k] > 0);
  const list = [...years.values()].sort((a, b) => b.year - a.year)
    .map((Y) => ({ year: Y.year, starts: Y.starts, total: Y.total, shooters: Y.shooters.size, competitions: Y.comps.size }));
  // Mest aktive skyttere (antall starter) siste fem år
  const fromYear = (list[0] ? list[0].year : Number(today().slice(0, 4))) - 4;
  const top = db.prepare(`SELECT m.id, m.first_name, m.last_name, COUNT(*) AS n FROM competition_participants p
                          JOIN competitions c ON c.id = p.competition_id JOIN members m ON m.id = p.member_id
                          WHERE c.date >= ? GROUP BY m.id ORDER BY n DESC, m.last_name LIMIT 10`).all(`${fromYear}-01-01`);
  return {
    years: list,
    disciplines: used.map((k) => ({ key: k, label: k ? DISCIPLINES[k] : 'Ikke angitt', total: totals[k] })),
    max: Math.max(1, ...list.map((y) => y.total)),
    top, fromYear,
  };
}

module.exports = { DISCIPLINES, guessDiscipline, competitionStats, CLASSES, normalizeClass, paidYear, setPaid, paidYears, stats };
