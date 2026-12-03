'use strict';
/**
 * Årshjulet: faste aktiviteter fordelt på ringer (styret og verv) og 12 måneder.
 *
 *  - wheelSvg:      tegner hjulet som SVG (måneder i sektorer, én ring per rolle, ytterst styret og styremøtene)
 *  - upcoming:      faste oppgaver med frist de neste ukene som ikke er startet
 *  - runReminders:  e-post 3 uker og 1 uke før frist, så lenge oppgaven ikke er startet eller ferdig
 */
const { getSetting, logActivity } = require('./db');
const { BOARD_ROLES, MONTHS, today, fmtDate } = require('./helpers');
const { fiscalPeriod } = require('./fiscal');

const RING_LABELS = { styret: 'Styret og styremøter', ...BOARD_ROLES };
const RING_KEYS = ['styret', ...Object.keys(BOARD_ROLES)];
const REMIND_DAYS = { '3u': 21, '1u': 7 };

const pad = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const DAY_MS = 86400000;
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const daysBetween = (from, to) => Math.round((toDate(to) - toDate(from)) / DAY_MS);

function ringLabel(key) { return RING_LABELS[key] || RING_LABELS.styret; }

/** Frist for en aktivitet et gitt kalenderår (siste dag i måneden når dag ikke er satt). */
function dueDate(item, year) {
  const last = new Date(Date.UTC(year, item.month, 0)).getUTCDate();
  return `${year}-${pad(item.month)}-${pad(Math.min(item.day || last, last))}`;
}

/** Oppgaven som er laget fra aktiviteten for et kalenderår, om den finnes. */
function taskFor(db, itemId, year) {
  return db.prepare('SELECT * FROM tasks WHERE annual_item_id = ? AND year = ? ORDER BY id LIMIT 1').get(itemId, year);
}

/** Ringer som vises: styret alltid, deretter vervene som har aktiviteter (i fast rekkefølge). */
function ringsInUse(items) {
  const used = new Set(items.map((i) => i.ring || 'styret'));
  return RING_KEYS.filter((k) => k === 'styret' || used.has(k));
}

/** Faste oppgaver med frist innen `days` dager som ikke er startet (eller ferdige). */
function upcoming(db, { now = today(), days = 21 } = {}) {
  const y = Number(now.slice(0, 4));
  const out = [];
  for (const it of db.prepare('SELECT * FROM annual_items').all()) {
    for (const year of [y, y + 1]) {
      const due = dueDate(it, year);
      const left = daysBetween(now, due);
      if (left < 0 || left > days) continue;
      const task = taskFor(db, it.id, year);
      if (task && task.status !== 'apen') continue;
      out.push({ item: it, due, left, task, ring: it.ring || 'styret' });
    }
  }
  return out.sort((a, b) => a.due.localeCompare(b.due));
}

/** Hvem som får påminnelsen: den oppgaven er tildelt, ellers de som har vervet (styret → styreleder), ellers Skytterlagadmin. */
function recipients(db, ring, task) {
  if (task && task.assignee_id) {
    const u = db.prepare('SELECT id, name, email FROM users WHERE id = ? AND active = 1').get(task.assignee_id);
    if (u) return [u];
  }
  const role = ring === 'styret' ? 'styreleder' : ring;
  const byRole = db.prepare(`SELECT DISTINCT u.id, u.name, u.email FROM users u JOIN member_roles r ON r.member_id = u.member_id
                             WHERE r.role = ? AND u.active = 1`).all(role);
  if (byRole.length) return byRole;
  return db.prepare("SELECT id, name, email FROM users WHERE role = 'admin' AND active = 1").all();
}

/**
 * Sender påminnelser for faste oppgaver: 3 uker før og 1 uke før fristen, bare hvis oppgaven ikke er startet.
 * Hver påminnelse sendes én gang (lagres i annual_reminders_sent). Kjøres hver time av serveren.
 * @returns {Promise<number>} antall påminnelser som er sendt
 */
async function runReminders({ db, mailer, baseUrl, now = today() }) {
  const club = getSetting(db, 'club_name', 'Skytterlaget');
  const base = (baseUrl || '').replace(/\/$/, '');
  let sent = 0;
  for (const u of upcoming(db, { now, days: REMIND_DAYS['3u'] })) {
    const kind = u.left > REMIND_DAYS['1u'] ? '3u' : '1u';
    if (db.prepare('SELECT 1 FROM annual_reminders_sent WHERE annual_item_id = ? AND due_date = ? AND kind = ?').get(u.item.id, u.due, kind)) continue;
    const to = recipients(db, u.ring, u.task);
    const emails = to.map((r) => r.email).filter(Boolean);
    const when = u.left === 0 ? 'i dag' : u.left === 1 ? 'i morgen' : `om ${u.left} dager`;
    const link = u.task ? `${base}/oppgaver#oppgave-${u.task.id}` : `${base}/arshjul#m${u.item.month}`;
    const text = [
      'Hei!',
      '',
      `Fast oppgave i årshjulet har frist ${when} (${fmtDate(u.due)}):`,
      '',
      `  ${u.item.title}`,
      u.item.description ? `  ${u.item.description}` : null,
      `  Ansvarlig: ${ringLabel(u.ring)}`,
      '',
      `Status: ${u.task ? 'Åpen (ikke startet)' : 'Ikke startet'}`,
      base ? `Åpne i styreappen: ${link}` : null,
      '',
      'Du får påminnelse 3 uker og 1 uke før fristen så lenge oppgaven ikke er startet.',
      'Sett oppgaven til «Pågår» eller «Ferdig» under Oppgaver, så stopper påminnelsene.',
      '',
      `Hilsen styreappen for ${club}`,
    ].filter((l) => l !== null).join('\n');
    if (emails.length && mailer) {
      try {
        await mailer.send({ to: emails, subject: `${club}: Påminnelse – ${u.item.title} (frist ${fmtDate(u.due)})`, text });
      } catch (e) {
        logActivity(db, null, 'arshjul-paminnelse-feilet', `${u.item.title}: ${e.message}`);
        continue; // prøves igjen ved neste kjøring
      }
    }
    db.prepare('INSERT OR IGNORE INTO annual_reminders_sent (annual_item_id, due_date, kind, recipients) VALUES (?, ?, ?, ?)')
      .run(u.item.id, u.due, kind, to.map((r) => r.name).join(', '));
    logActivity(db, null, 'arshjul-paminnelse', `${kind === '3u' ? '3 uker' : '1 uke'} før ${fmtDate(u.due)}: ${u.item.title} → ${to.map((r) => r.name).join(', ') || 'ingen mottaker'}`);
    sent++;
  }
  return sent;
}

// ---- Hjulet (SVG) -------------------------------------------------------------------

const CX = 460;
const CY = 460;
const R_OUT = 450; // ytterkant (månedsnavn)
const R_RINGS = 405; // ytterkant av ringene
const R_IN = 92; // hullet i midten

function polar(r, deg) {
  const a = (deg * Math.PI) / 180;
  return [CX + r * Math.cos(a), CY + r * Math.sin(a)];
}
const f = (n) => n.toFixed(1);

function sectorPath(r1, r2, a1, a2) {
  const [x1, y1] = polar(r2, a1);
  const [x2, y2] = polar(r2, a2);
  const [x3, y3] = polar(r1, a2);
  const [x4, y4] = polar(r1, a1);
  return `M${f(x1)} ${f(y1)}A${r2} ${r2} 0 0 1 ${f(x2)} ${f(y2)}L${f(x3)} ${f(y3)}A${r1} ${r1} 0 0 0 ${f(x4)} ${f(y4)}Z`;
}

/** Tekst som følger sirkelen (tangentielt), alltid med riktig side opp. */
function tangentText(r, deg, text, cls, dy = 0) {
  const [x, y] = polar(r, deg);
  const lower = deg > 0 && deg < 180; // nedre halvdel: snu teksten
  const rot = lower ? deg - 90 : deg + 90;
  return `<text x="${f(x)}" y="${f(y)}" transform="rotate(${f(rot)} ${f(x)} ${f(y)})" dy="${dy}" class="${cls}" text-anchor="middle" dominant-baseline="central">${esc(text)}</text>`;
}

function truncate(s, n) { return s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1))}…`; }

/**
 * Tegner årshjulet for regnskapsåret `fiscalYear`. Første måned i regnskapsåret står øverst.
 * Returnerer { svg, rings, months } (rings brukes til forklaringen under hjulet).
 */
function wheelSvg(db, fiscalYear, { now = today() } = {}) {
  const period = fiscalPeriod(db, fiscalYear);
  const start = period.start;
  const items = db.prepare('SELECT * FROM annual_items ORDER BY month, day IS NULL, day, id').all();
  const rings = ringsInUse(items);
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = ((start - 1 + i) % 12) + 1;
    const year = start !== 1 && month >= start ? fiscalYear - 1 : fiscalYear;
    return { month, year, index: i };
  });
  const meetings = db.prepare("SELECT id, type, title, starts_at, status FROM meetings WHERE substr(starts_at, 1, 10) BETWEEN ? AND ? AND status != 'avlyst' ORDER BY starts_at")
    .all(period.from, period.to);
  const ringW = (R_RINGS - R_IN) / rings.length;
  const parts = [];

  // Ringer × måneder
  rings.forEach((ring, ri) => {
    const r2 = R_RINGS - ri * ringW;
    const r1 = r2 - ringW;
    const rm = (r1 + r2) / 2;
    months.forEach((m) => {
      const a1 = -90 + m.index * 30;
      const a2 = a1 + 30;
      const entries = items.filter((it) => (it.ring || 'styret') === ring && it.month === m.month).map((it) => {
        const t = taskFor(db, it.id, m.year);
        return { label: it.title, status: t ? t.status : null, due: dueDate(it, m.year) };
      });
      if (ring === 'styret') {
        for (const mt of meetings.filter((x) => Number(x.starts_at.slice(5, 7)) === m.month)) {
          entries.push({ label: `${mt.type === 'arsmote' ? 'Årsmøte' : 'Styremøte'} ${Number(mt.starts_at.slice(8, 10))}.${Number(mt.starts_at.slice(5, 7))}.`, meeting: true, status: mt.status === 'gjennomfort' ? 'ferdig' : null });
        }
      }
      const allDone = entries.length && entries.every((e) => e.status === 'ferdig');
      const tip = `${MONTHS[m.month - 1]} ${m.year} – ${ringLabel(ring)}${entries.length ? `\n${entries.map((e) => `${e.status === 'ferdig' ? '✓ ' : e.status === 'pagar' ? '◐ ' : '• '}${e.label}`).join('\n')}` : '\nIngen aktiviteter'}`;
      parts.push(`<a href="#m${m.month}" class="wcell"><title>${esc(tip)}</title><path d="${sectorPath(r1, r2, a1, a2)}" class="wc r${ri % 10}${entries.length ? ' has' : ''}${allDone ? ' done' : ''}"/>`);
      if (entries.length) {
        const arc = (2 * Math.PI * rm) / 12;
        const maxChars = Math.floor((arc * 0.9) / 6);
        const lines = Math.max(1, Math.min(3, Math.floor((ringW - 4) / 12)));
        const am = a1 + 15;
        if (maxChars < 5) {
          parts.push(tangentText(rm, am, String(entries.length), 'wt wcount'));
        } else {
          const shown = entries.length > lines ? entries.slice(0, lines - 1) : entries;
          const texts = shown.map((e) => `${e.status === 'ferdig' ? '✓ ' : ''}${truncate(e.label, maxChars - (e.status === 'ferdig' ? 2 : 0))}`);
          if (entries.length > lines) texts.push(`+${entries.length - shown.length} til`);
          const lower = am > 0 && am < 180;
          texts.forEach((t, li) => {
            const off = (li - (texts.length - 1) / 2) * 12 * (lower ? 1 : -1);
            parts.push(tangentText(rm + off, am, t, `wt${t.startsWith('✓') ? ' wdone' : ''}${t.startsWith('+') ? ' wmore' : ''}`));
          });
        }
      }
      parts.push('</a>');
    });
  });

  // Månedsnavn i ytterkant
  months.forEach((m) => {
    const a1 = -90 + m.index * 30;
    const current = m.year === Number(now.slice(0, 4)) && m.month === Number(now.slice(5, 7));
    parts.push(`<path d="${sectorPath(R_RINGS + 2, R_OUT, a1, a1 + 30)}" class="wm${current ? ' now' : ''}"/>`);
    parts.push(tangentText((R_RINGS + R_OUT) / 2 + 1, a1 + 15, `${MONTHS[m.month - 1]} ${m.year}`, `wml${current ? ' now' : ''}`));
  });
  // Skillelinjer mellom månedene
  months.forEach((m) => {
    const [x1, y1] = polar(R_IN, -90 + m.index * 30);
    const [x2, y2] = polar(R_OUT, -90 + m.index * 30);
    parts.push(`<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" class="wsep"/>`);
  });
  // Viser for dagens dato
  const nowIdx = months.findIndex((m) => m.year === Number(now.slice(0, 4)) && m.month === Number(now.slice(5, 7)));
  if (nowIdx >= 0) {
    const dim = new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)), 0)).getUTCDate();
    const deg = -90 + nowIdx * 30 + ((Number(now.slice(8, 10)) - 0.5) / dim) * 30;
    const [x1, y1] = polar(R_IN - 6, deg);
    const [x2, y2] = polar(R_OUT, deg);
    parts.push(`<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" class="wnow"><title>I dag ${esc(fmtDate(now))}</title></line>`);
  }
  // Midten
  parts.push(`<circle cx="${CX}" cy="${CY}" r="${R_IN - 2}" class="whole"/>`);
  parts.push(`<text x="${CX}" y="${CY - 10}" class="wtitle" text-anchor="middle">Årshjul</text>`);
  parts.push(`<text x="${CX}" y="${CY + 16}" class="wsub" text-anchor="middle">${esc(period.calendar ? String(fiscalYear) : period.name)}</text>`);

  const svg = `<svg class="wheel" viewBox="0 0 ${CX * 2} ${CY * 2}" role="img" aria-label="Årshjul ${esc(period.name)}: ${rings.length} ringer og 12 måneder">${parts.join('')}</svg>`;
  return { svg, rings: rings.map((k, i) => ({ key: k, label: ringLabel(k), cls: `r${i % 10}` })), period };
}

module.exports = { RING_LABELS, RING_KEYS, ringLabel, dueDate, upcoming, runReminders, recipients, wheelSvg, REMIND_DAYS };
