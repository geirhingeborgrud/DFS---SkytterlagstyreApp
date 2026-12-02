'use strict';
/**
 * Avsnitt i årsberetningen som skrives av andre enn styret:
 *
 *   valgkomite – Valgkomiteens innstilling   (nivå Valgkomité eller vervet Valgkomité)
 *   ungdom     – Ungdomsleders beretning     (vervet Ungdomsleder)
 *   revisjon   – Revisjonsberetning          (nivå Revisor eller vervet Revisor)
 *
 * Teksten har et utkast (draft_text) og en godkjent versjon (approved_text). Bare den godkjente
 * versjonen publiseres i årsberetningen. Endres en godkjent tekst, blir endringen et nytt utkast,
 * og årsberetningen viser fortsatt forrige godkjente tekst til den er godkjent på nytt.
 *
 * Styret og Skytterlagadmin kan ikke skrive eller godkjenne disse avsnittene (uavhengighet),
 * med mindre de selv har vervet. De ser bare den godkjente teksten.
 */
const { fullName, BOARD_ROLES, fmtDate } = require('./helpers');

const SECTIONS = {
  valgkomite: {
    title: 'Valgkomiteens innstilling',
    author: 'Valgkomiteen',
    approveLabel: 'Godkjenn innstillingen',
    signLabel: 'Valgkomiteen',
  },
  ungdom: {
    title: 'Ungdomsleders beretning',
    author: 'Ungdomsleder',
    approveLabel: 'Godkjenn beretningen',
    signLabel: 'Ungdomsleder',
  },
  revisjon: {
    title: 'Revisjonsberetning',
    author: 'Revisor',
    approveLabel: 'Signer og godkjenn',
    signLabel: 'Revisor',
  },
};
const SECTION_KEYS = Object.keys(SECTIONS);

function canEditSection(user, key) {
  if (!user || !SECTIONS[key]) return false;
  const verv = user.boardRoles || [];
  if (key === 'valgkomite') return user.role === 'valg' || verv.includes('valgkomite');
  if (key === 'ungdom') return verv.includes('ungdomsleder');
  if (key === 'revisjon') return user.role === 'les' || verv.includes('revisor');
  return false;
}

/** Avsnitt brukeren kan skrive i (brukes i menyen). */
function editableSections(user) {
  return SECTION_KEYS.filter((k) => canEditSection(user, k));
}

function getSection(db, year, key) {
  const row = db.prepare('SELECT * FROM report_sections WHERE year = ? AND section = ?').get(year, key);
  if (!row) return null;
  return { ...row, signatures: JSON.parse(row.signatures || '[]') };
}

/** Status: ikke påbegynt, utkast, godkjent, eller godkjent med nye endringer som ikke er godkjent. */
function sectionStatus(s) {
  if (!s) return { key: 'tom', label: 'Ikke påbegynt' };
  if (s.approved_text == null) return { key: 'utkast', label: 'Utkast – ikke godkjent' };
  if (s.draft_text != null && s.draft_text !== s.approved_text) return { key: 'endret', label: 'Godkjent – nye endringer venter på godkjenning' };
  return { key: 'godkjent', label: 'Godkjent' };
}

function ammoStockAt(db, date) {
  return db.prepare(`SELECT a.name, a.unit,
      COALESCE(SUM(CASE t.kind WHEN 'kjop' THEN t.quantity WHEN 'salg' THEN -t.quantity ELSE t.quantity END), 0) AS stock
      FROM ammo_types a LEFT JOIN ammo_transactions t ON t.ammo_type_id = a.id AND t.date <= ?
      WHERE a.active = 1 GROUP BY a.id ORDER BY a.name`).all(date);
}

function holders(db, role) {
  return db.prepare(`SELECT m.* FROM members m JOIN member_roles r ON r.member_id = m.id
                     WHERE r.role = ? AND m.active = 1 ORDER BY m.last_name, m.first_name`).all(role);
}

/** Skytteråret i DFS går fra 1. oktober til 30. september. Årsberetningen for år X dekker 01.10.(X-1)–30.09.X. */
function dfsYear(year) {
  return { from: `${year - 1}-10-01`, to: `${year}-09-30`, label: `01.10.${year - 1}–30.09.${year}` };
}

/** Ungdomsklasser i DFS: nybegynner ung, rekrutt, eldre rekrutt, junior. */
const YOUTH_CLASSES = { NU: 'Nybegynner ung (NU)', R: 'Rekrutt (R)', ER: 'Eldre rekrutt (ER)', J: 'Junior (J)' };

function youthClassCounts(db) {
  const rows = db.prepare("SELECT UPPER(TRIM(class)) AS c, COUNT(*) AS n FROM members WHERE active = 1 AND class IS NOT NULL GROUP BY UPPER(TRIM(class))").all();
  return Object.entries(YOUTH_CLASSES).map(([k, label]) => ({ label, n: (rows.find((r) => r.c === k) || { n: 0 }).n }));
}

/** Mal for et avsnitt, fylt med det appen vet om laget. Malene bygger på lagets egne instrukser. */
function template(db, key, year, clubName, stats) {
  const period = dfsYear(year);
  if (key === 'valgkomite') {
    const lines = [
      `Valgkomiteens innstilling til årsmøtet i november ${year}`,
      '',
      `Valgkomiteen har bestått av: [leder], [medlem], [medlem]`,
      '',
      'Valgkomiteen er valgt av årsmøtet og har arbeidet uavhengig av det sittende styret, i tråd med Skytterboka kap. 1.600 § 6-12. Komiteen har hatt [antall] møter, vært i dialog med tillitsvalgte som står for tur til å fratre, og forespurt nye kandidater. Alle foreslåtte kandidater har takket ja til nominasjon.',
      '',
      '[Kort om vurderingene: kontinuitet og fornyelse, kompetanse og sammensetning]',
      '',
      'Innstilling (verv – kandidat – gjenvalg/ny – periode):',
    ];
    const roles = ['styreleder', 'nestleder', 'kasserer', 'sekretar', 'ungdomsleder', 'vapenansvarlig', 'ammunisjonsansvarlig', 'baneansvarlig', 'styremedlem', 'varamedlem'];
    for (const role of roles) {
      const now = holders(db, role);
      if (!now.length) { if (['baneansvarlig', 'ammunisjonsansvarlig'].includes(role)) continue; lines.push(`- ${BOARD_ROLES[role]}: [kandidat] – [ny/gjenvalg] – [1/2] år`); continue; }
      for (const m of now) lines.push(`- ${BOARD_ROLES[role]}: ${fullName(m)} – [gjenvalg / ikke på valg / ny: kandidat] – [1/2] år`);
    }
    const rev = holders(db, 'revisor');
    for (let i = 0; i < Math.max(2, rev.length); i++) lines.push(`- Revisor ${i + 1}: ${rev[i] ? `${fullName(rev[i])} – [gjenvalg / ny: kandidat]` : '[kandidat] – [ny/gjenvalg]'} – 1 år`);
    lines.push(
      '',
      'Valgkomité (forslag fra styret, velges av årsmøtet; 3 år med rotasjon):',
    );
    const vk = holders(db, 'valgkomite');
    for (let i = 0; i < Math.max(3, vk.length); i++) lines.push(`- Medlem ${i + 1}${i === 0 ? ' (leder)' : ''}: ${vk[i] ? fullName(vk[i]) : '[navn]'} – [på valg / ikke på valg]`);
    lines.push('', 'Medlemmer av valgkomiteen som selv er foreslått, eller er nær familie med en kandidat, har ikke deltatt i behandlingen av det aktuelle vervet.', '', '[Eventuelle kommentarer til innstillingen]');
    return lines.join('\n');
  }
  if (key === 'ungdom') {
    const classes = youthClassCounts(db);
    const courses = db.prepare('SELECT title, date FROM courses WHERE date BETWEEN ? AND ? ORDER BY date').all(period.from, period.to);
    const lines = [
      `Ungdomsutvalgets årsberetning for skytteråret ${period.label}`,
      '',
      'Ungdomsutvalgets sammensetning og møtevirksomhet',
      '- Ungdomsleder: ' + (holders(db, 'ungdomsleder').map(fullName).join(', ') || '[navn]'),
      '- Øvrige medlemmer og trenere: [navn]',
      '- Utvalget har hatt [antall] møter.',
      '- Politiattest er innhentet for alle trenere og instruktører med ansvar for mindreårige: [ja/nei]',
      '',
      'Kurs',
    ];
    if (courses.length) for (const c of courses) lines.push(`- ${c.title} (${fmtDate(c.date)})`);
    else lines.push('- Skyteskole 1: [tidspunkt, antall deltakere]', '- Skyteskole 2: [tidspunkt, antall deltakere]');
    lines.push('- Instruktørkurs (DFS ungdomslederkurs trinn 1/2): [navn]',
      '',
      'Treningsaktivitet, rekruttering og aktive ungdomsskyttere',
      '[Treningstider og antall treninger innendørs (15 m) og ute (100 m bane og felt)]',
      'Aktive ungdomsskyttere per klasse (fra medlemsregisteret):');
    for (const c of classes) lines.push(`- ${c.label}: ${c.n}`);
    if (stats) lines.push(`- Medlemmer under 21 år totalt: ${stats.ages.under17 + stats.ages['17-20']}`);
    lines.push('[Rekruttering og frafall]',
      '',
      'Stevner og resultater',
      '[Egne arrangementer, samlagsstevner, landsdelskretsstevner og Landsskytterstevnet (LS): deltakelse og resultater]',
      '',
      'Sosiale tiltak, utstyr og tilskudd',
      '[Sosiale tiltak, status for rekruttvåpen og utstyr, bruk av Frifond og kommunale tilskudd]',
      '',
      'Planer for kommende skytterår',
      '[Mål og planer]');
    return lines.join('\n');
  }
  if (key === 'revisjon') {
    return [
      `REVISJONSBERETNING FOR ${clubName.toUpperCase()}`,
      `ÅR: ${year}`,
      '',
      `Vi har som årsmøtevalgte revisorer gjennomgått årsregnskapet for ${clubName} for perioden ${period.label.replace('–', ' til ')}.`,
      '',
      'Revisjonen er utført i samsvar med Skytterbokas bestemmelser og DFS’ regnskaps- og revisjonsbestemmelser. Vi har kontrollert at regnskapet er ført i samsvar med god skikk, og at det er i overensstemmelse med skytterlagets bøker, bilag og bankoppstillinger. Vi har også påsett at beholdninger av kasse, bank, varelager, ladekomponenter, medaljer og ammunisjon er til stede og stemmer med opptellinger.',
      '',
      'Denne revisjonsberetningen følger Regnskaps- og revisjonsbetingelsene for Det frivillige Skyttervesen (1), og vi har ikke funnet forhold som gir grunnlag for merknader. Vi mener at det framlagte regnskapet gir et rettvisende bilde av skytterlagets økonomiske stilling og drift i perioden.',
      '',
      `Vi anbefaler at årsmøtet godkjenner årsregnskapet for ${clubName} (2).`,
      '',
      'Fotnoter:',
      '(1) Skytterboka kap. 1.600, § 6-12 (Revisorer): Årsmøtet velger to revisorer med ett års funksjonstid. Revisjonsberetning skal følge regnskapene og legges fram for årsmøtet.',
      '(2) Framlegging av reviderte regnskaper etter kapittel 1.600, § 6-6 bokstav b og Regnskaps- og revisjonsbetingelsene for Det frivillige Skyttervesen: Det ordinære årsmøtet skal behandle og godkjenne det reviderte regnskapet. Revisjonen skal sikre at midler forvaltes i tråd med skytterlagets formål og DFS’ regelverk.',
    ].join('\n');
  }
  return '';
}

/** RTF-/utskriftsblokker for et godkjent avsnitt. */
function sectionBlocks(s, key, number) {
  const def = SECTIONS[key];
  const b = [{ h2: `${number}. ${def.title}` }];
  if (!s || s.approved_text == null) {
    b.push({ p: `[${def.title} er ikke godkjent ennå]` });
    return b;
  }
  for (const para of s.approved_text.split(/\n{2,}/)) {
    const lines = para.split('\n');
    if (lines.every((l) => /^\s*[-•]\s+/.test(l))) lines.forEach((l) => b.push({ li: l.replace(/^\s*[-•]\s+/, '') }));
    else b.push({ p: para });
  }
  b.push({ note: signatureText(s) });
  return b;
}

function signatureText(s) {
  if (!s || !s.signatures.length) return '';
  return 'Godkjent elektronisk av ' + s.signatures
    .map((x) => `${x.name}${x.title ? ` (${x.title})` : ''}${x.place ? `, ${x.place}` : ''} ${fmtDate(x.at)}`)
    .join('; ');
}

module.exports = {
  SECTIONS, SECTION_KEYS, canEditSection, editableSections, getSection, sectionStatus,
  template, sectionBlocks, signatureText, ammoStockAt, dfsYear,
};
