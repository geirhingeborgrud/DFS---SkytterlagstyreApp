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
const { fullName, BOARD_ROLES, BOARD_CORE, fmtDate } = require('./helpers');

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

/** Mal for et avsnitt, fylt med det appen vet om laget. */
function template(db, key, year, clubName, stats) {
  const next = year + 1;
  if (key === 'valgkomite') {
    const lines = [
      `Valgkomiteens innstilling til årsmøtet ${next}`,
      '',
      `Valgkomiteen har bestått av: [navn]`,
      '',
      `Valgkomiteen har hatt [antall] møter og vært i kontakt med [beskriv]. Komiteen legger fram følgende innstilling:`,
      '',
    ];
    for (const role of [...BOARD_CORE, 'revisor', 'valgkomite']) {
      const now = holders(db, role);
      const label = BOARD_ROLES[role];
      if (!now.length) { lines.push(`${label}: [kandidat] – valgt for [1/2] år`); continue; }
      for (const m of now) lines.push(`${label}: ${fullName(m)} – [gjenvalg / ikke på valg / ny: kandidat] – [1/2] år`);
    }
    lines.push('', '[Eventuelle kommentarer til innstillingen]');
    return lines.join('\n');
  }
  if (key === 'ungdom') {
    const young = stats ? stats.ages.under17 + stats.ages['17-20'] : '[antall]';
    return [
      `Ungdomsleders beretning for ${year}`,
      '',
      'Ungdomsgruppen',
      `Laget hadde ${young} medlemmer under 21 år ved utgangen av ${year}. [Kommenter rekruttering og frafall]`,
      '',
      'Treninger og aktiviteter',
      '[Treningstider, antall treninger, instruktører/hjelpere og spesielle aktiviteter]',
      '',
      'Stevner og resultater',
      '[Stevner ungdommene har deltatt på, gode resultater, ferdighetsmerker og premier]',
      '',
      'Kurs',
      '[Rekruttkurs, våpenkurs og andre kurs]',
      '',
      `Planer for ${next}`,
      '[Mål og planer for neste sesong]',
    ].join('\n');
  }
  if (key === 'revisjon') {
    const stock = ammoStockAt(db, `${year}-12-31`);
    const lines = [
      `Revisjonsberetning for ${clubName} – regnskapsåret ${year}`,
      '',
      `Til årsmøtet i ${clubName}`,
      '',
      `Jeg/vi har revidert regnskapet for ${clubName} for regnskapsåret ${year}. Regnskapet består av resultatregnskap og balanse per 31.12.${year} og viser et [overskudd/underskudd] på kr [beløp].`,
      '',
      'Styrets ansvar',
      'Styret er ansvarlig for å føre regnskapet og for at det gir et riktig bilde av lagets økonomi.',
      '',
      'Utført revisjon',
      'Revisjonen er utført ved gjennomgang av bilag, kontoutskrifter og avstemminger, og ved kontroll av at inntekter og utgifter er i samsvar med vedtak i styret og årsmøtet. [Beskriv stikkprøver og andre kontrollhandlinger]',
      '',
      'Kontrollerte poster',
      `- Bankinnskudd per 31.12.${year} er avstemt mot kontoutskrift: kr [beløp]`,
      '- Kontantbeholdning: kr [beløp]',
    ];
    if (stock.length) {
      lines.push(`- Ammunisjonsbeholdning per 31.12.${year} ifølge lagets register (kontrollert mot telling: [stemmer / avvik]):`);
      for (const a of stock) lines.push(`    ${a.name}: ${a.stock} ${a.unit}`);
    }
    lines.push(
      '- [Andre poster]',
      '',
      'Konklusjon',
      `Etter min/vår mening er regnskapet ført på en ordentlig måte og gir et riktig uttrykk for lagets økonomiske stilling per 31.12.${year} og resultatet for regnskapsåret. [Eventuelle merknader]`,
      '',
      `Jeg/vi anbefaler at årsmøtet godkjenner regnskapet for ${year}.`,
    );
    return lines.join('\n');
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
  template, sectionBlocks, signatureText, ammoStockAt,
};
