'use strict';
/**
 * Vervhistorikk og statistikk over styremedlemmer: hvem som har hatt hvilke verv, i hvilke år,
 * hvor lenge, og hvem som har hatt hvert verv. Bygger på role_terms (se db.js).
 * Et år regnes med når personen hadde vervet en del av året.
 */
const { BOARD_ROLES, BOARD_CORE, today } = require('./helpers');

const yearOf = (d) => (d ? Number(String(d).slice(0, 4)) : null);

function terms(db) {
  // Ta vare på navnet, så historikken beholder det selv om medlemmet senere slettes
  db.prepare(`UPDATE role_terms SET name = (SELECT first_name || ' ' || last_name FROM members WHERE id = role_terms.member_id)
              WHERE member_id IS NOT NULL AND name IS NULL`).run();
  return db.prepare(`SELECT t.*, m.first_name, m.last_name, m.active AS member_active
                     FROM role_terms t LEFT JOIN members m ON m.id = t.member_id
                     ORDER BY COALESCE(t.from_date, '0000'), t.id`).all()
    .map((t) => ({
      ...t,
      person: t.member_id ? `${t.first_name} ${t.last_name}` : (t.name || 'Ukjent'),
      fromYear: yearOf(t.from_date),
      toYear: t.to_date ? yearOf(t.to_date) : null,
      current: !t.to_date,
      label: BOARD_ROLES[t.role] || t.role,
    }));
}

/** År en periode dekker (til og med i år for pågående). */
function yearsOf(t, now) {
  const a = t.fromYear || now; const b = t.toYear || now;
  const out = [];
  for (let y = a; y <= b; y++) out.push(y);
  return out;
}

function stats(db, now = today()) {
  const year = Number(now.slice(0, 4));
  const all = terms(db);
  const board = all.filter((t) => BOARD_CORE.includes(t.role));
  const key = (t) => (t.member_id ? `m${t.member_id}` : `n${(t.name || '').toLowerCase()}`);

  // Per person
  const people = new Map();
  for (const t of all) {
    const k = key(t);
    if (!people.has(k)) people.set(k, { key: k, member_id: t.member_id, name: t.person, terms: [], boardYears: new Set(), allYears: new Set(), current: [] });
    const p = people.get(k);
    p.terms.push(t);
    for (const y of yearsOf(t, year)) { p.allYears.add(y); if (BOARD_CORE.includes(t.role)) p.boardYears.add(y); }
    if (t.current) p.current.push(t.label);
  }
  const personList = [...people.values()].map((p) => {
    const ys = [...p.allYears].sort((a, b) => a - b);
    // Slå sammen perioder per verv til «Kasserer 2019–2022, 2024»
    const byRole = new Map();
    for (const t of p.terms) {
      if (!byRole.has(t.role)) byRole.set(t.role, { role: t.role, label: t.label, years: new Set() });
      for (const y of yearsOf(t, year)) byRole.get(t.role).years.add(y);
    }
    const roles = [...byRole.values()]
      .sort((a, b) => order(a.role) - order(b.role))
      .map((r) => ({ ...r, span: spans([...r.years]), n: r.years.size }));
    return { ...p, roles, boardYearCount: p.boardYears.size, yearCount: ys.length, first: ys[0], last: ys[ys.length - 1], isCurrent: p.current.length > 0 };
  }).sort((a, b) => b.boardYearCount - a.boardYearCount || b.yearCount - a.yearCount || a.name.localeCompare(b.name, 'nb'));

  // Per verv
  const roleList = Object.entries(BOARD_ROLES).map(([role, label]) => {
    const ts = all.filter((t) => t.role === role);
    const holders = new Map();
    for (const t of ts) {
      const k = key(t);
      if (!holders.has(k)) holders.set(k, { name: t.person, member_id: t.member_id, years: new Set(), current: false });
      const h = holders.get(k);
      for (const y of yearsOf(t, year)) h.years.add(y);
      if (t.current) h.current = true;
    }
    const hs = [...holders.values()].map((h) => ({ ...h, span: spans([...h.years]), n: h.years.size, first: Math.min(...h.years) }))
      .sort((a, b) => b.first - a.first);
    return { role, label, core: BOARD_CORE.includes(role), holders: hs, current: hs.filter((h) => h.current), count: hs.length,
      avg: hs.length ? hs.reduce((s, h) => s + h.n, 0) / hs.length : null };
  }).filter((r) => r.count > 0);

  // Tidslinje: år × verv i styret
  const yearsAll = [...new Set(board.flatMap((t) => yearsOf(t, year)))].sort((a, b) => b - a);
  const timeline = yearsAll.map((y) => ({
    year: y,
    cells: Object.fromEntries(BOARD_CORE.map((r) => [r, board.filter((t) => t.role === r && yearsOf(t, year).includes(y)).map((t) => t.person)])),
    size: new Set(board.filter((t) => yearsOf(t, year).includes(y)).map(key)).size,
  }));
  const timelineRoles = BOARD_CORE.filter((r) => board.some((t) => t.role === r));

  const boardPeople = personList.filter((p) => p.boardYearCount > 0);
  const currentBoard = boardPeople.filter((p) => p.terms.some((t) => t.current && BOARD_CORE.includes(t.role)));
  return {
    year, persons: personList, roles: roleList, timeline, timelineRoles,
    totals: {
      currentBoard: currentBoard.length,
      everBoard: boardPeople.length,
      avgYears: boardPeople.length ? boardPeople.reduce((s, p) => s + p.boardYearCount, 0) / boardPeople.length : null,
      avgCurrent: currentBoard.length ? currentBoard.reduce((s, p) => s + p.boardYearCount, 0) / currentBoard.length : null,
      longest: boardPeople[0] || null,
      firstYear: yearsAll.length ? yearsAll[yearsAll.length - 1] : null,
    },
    hasManual: all.some((t) => t.source === 'manuell'),
  };
}

function order(role) { const i = Object.keys(BOARD_ROLES).indexOf(role); return i < 0 ? 99 : i; }

/** [2019, 2020, 2021, 2024] → «2019–2021, 2024» */
function spans(years) {
  const ys = [...new Set(years)].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < ys.length; i++) {
    let j = i;
    while (j + 1 < ys.length && ys[j + 1] === ys[j] + 1) j++;
    out.push(i === j ? String(ys[i]) : `${ys[i]}–${ys[j]}`);
    i = j;
  }
  return out.join(', ');
}

module.exports = { terms, stats, spans, yearsOf };
