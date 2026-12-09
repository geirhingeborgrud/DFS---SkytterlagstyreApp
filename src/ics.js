'use strict';
/**
 * Leser iCalendar (.ics) fra en publisert kalender – Outlook («Publiser kalender» → ICS-lenke), Google, Apple m.fl.
 * Gjør gjentakende hendelser (RRULE) om til enkeltforekomster innenfor et tidsvindu.
 *
 * Tider: UTC-tider (…Z) gjøres om til norsk tid. Tider med TZID (f.eks. Outlooks «W. Europe Standard Time»)
 * og flytende tider brukes som de står (veggklokketid), som passer for kalendere i norsk tid.
 */
const { addDays } = require('./calendar');

const OSLO = new Intl.DateTimeFormat('nb-NO', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function unescapeText(s) {
  return String(s || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();
}

/** Linjer → [{ name, params, value }] (med utfolding av lange linjer). */
function lines(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter(Boolean).map((line) => {
    // Finn kolon som ikke er inne i et parameter i anførselstegn
    let inQ = false; let i = 0;
    for (; i < line.length; i++) { if (line[i] === '"') inQ = !inQ; else if (line[i] === ':' && !inQ) break; }
    const head = line.slice(0, i); const value = line.slice(i + 1);
    const [name, ...ps] = head.split(';');
    const params = {};
    for (const p of ps) { const k = p.indexOf('='); if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1).replace(/^"|"$/g, ''); }
    return { name: name.toUpperCase(), params, value };
  });
}

/** DTSTART/DTEND → { date: 'YYYY-MM-DD', time: 'HH:MM' | null } i norsk tid. */
function parseTime(prop) {
  if (!prop) return null;
  const v = prop.value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, h, mi, , z] = m;
  if (h === undefined || prop.params.VALUE === 'DATE') return { date: `${y}-${mo}-${d}`, time: null };
  if (z) {
    const p = Object.fromEntries(OSLO.formatToParts(new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi))).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  }
  return { date: `${y}-${mo}-${d}`, time: `${h}:${mi}` };
}

function parseDuration(s) {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/.exec(s || '');
  if (!m) return 0;
  return ((+m[1] || 0) * 7 * 1440) + ((+m[2] || 0) * 1440) + ((+m[3] || 0) * 60) + (+m[4] || 0);
}

const toMin = (t) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : 0);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const dow = (date) => (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // 0 = mandag
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

function addMonths(date, n) {
  const y = Number(date.slice(0, 4)); const m = Number(date.slice(5, 7)) - 1 + n;
  const ny = y + Math.floor(m / 12); const nm = ((m % 12) + 12) % 12;
  return `${ny}-${String(nm + 1).padStart(2, '0')}-01`;
}
const daysInMonth = (first) => new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 0)).getUTCDate();

/** Datoene i én måned som passer BYDAY (f.eks. 1MO, -1FR, TU) eller BYMONTHDAY. */
function monthDates(first, rule, startDate) {
  const n = daysInMonth(first);
  const all = Array.from({ length: n }, (_, i) => `${first.slice(0, 8)}${String(i + 1).padStart(2, '0')}`);
  if (rule.BYDAY) {
    const out = [];
    for (const spec of rule.BYDAY.split(',')) {
      const m = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(spec);
      if (!m) continue;
      const hits = all.filter((d) => dow(d) === DAYS.indexOf(m[2]));
      if (!m[1]) out.push(...hits);
      else { const k = Number(m[1]); const pick = k > 0 ? hits[k - 1] : hits[hits.length + k]; if (pick) out.push(pick); }
    }
    return out.sort();
  }
  const days = rule.BYMONTHDAY ? rule.BYMONTHDAY.split(',').map(Number) : [Number(startDate.slice(8, 10))];
  return days.map((d) => (d < 0 ? n + d + 1 : d)).filter((d) => d >= 1 && d <= n).map((d) => `${first.slice(0, 8)}${String(d).padStart(2, '0')}`).sort();
}

/** Startdatoene for en gjentakende hendelse innenfor [from, to]. */
function expand(startDate, rruleText, from, to, max = 1000) {
  const rule = Object.fromEntries(rruleText.split(';').map((p) => p.split('=')).map(([k, v]) => [k.toUpperCase(), v]));
  const interval = Math.max(1, Number(rule.INTERVAL) || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  let until = rule.UNTIL ? `${rule.UNTIL.slice(0, 4)}-${rule.UNTIL.slice(4, 6)}-${rule.UNTIL.slice(6, 8)}` : null;
  if (until && /T0{6}Z?$/.test(rule.UNTIL)) until = addDays(until, -1); // UNTIL ved midnatt tar ikke med den dagen
  const out = [];
  let n = 0;
  const take = (d) => {
    if (d < startDate) return true;
    if (until && d > until) return false;
    if (n >= count) return false;
    n++;
    if (d >= from && d <= to) out.push(d);
    return d <= to && out.length < max;
  };
  if (rule.FREQ === 'DAILY') {
    for (let d = startDate; take(d); d = addDays(d, interval));
  } else if (rule.FREQ === 'WEEKLY') {
    const byDays = (rule.BYDAY ? rule.BYDAY.split(',').map((s) => DAYS.indexOf(s.slice(-2))) : [dow(startDate)]).filter((x) => x >= 0).sort();
    let weekStart = addDays(startDate, -dow(startDate));
    for (let guard = 0; guard < 5000; guard++, weekStart = addDays(weekStart, 7 * interval)) {
      let go = true;
      for (const k of byDays) { if (!take(addDays(weekStart, k))) { go = false; break; } }
      if (!go) break;
    }
  } else if (rule.FREQ === 'MONTHLY' || rule.FREQ === 'YEARLY') {
    const step = rule.FREQ === 'MONTHLY' ? interval : 12 * interval;
    let first = `${startDate.slice(0, 8)}01`;
    if (rule.FREQ === 'YEARLY' && rule.BYMONTH) first = `${startDate.slice(0, 5)}${rule.BYMONTH.padStart(2, '0')}-01`;
    for (let guard = 0; guard < 2000; guard++, first = addMonths(first, step)) {
      let go = true;
      for (const d of monthDates(first, rule, startDate)) { if (!take(d)) { go = false; break; } }
      if (!go) break;
    }
  } else {
    take(startDate);
  }
  return out;
}

/**
 * Hendelser i kalenderen innenfor [from, to] (YYYY-MM-DD).
 * @returns {{uid, title, date, time, endDate, endTime, allDay, location, description}[]}
 */
function parseIcs(text, { from, to }) {
  const events = [];
  let cur = null;
  for (const l of lines(text)) {
    if (l.name === 'BEGIN' && l.value.toUpperCase() === 'VEVENT') { cur = { props: {}, exdates: [] }; continue; }
    if (!cur) continue;
    if (l.name === 'END' && l.value.toUpperCase() === 'VEVENT') { events.push(cur); cur = null; continue; }
    if (l.name === 'BEGIN') { cur.skip = (cur.skip || 0) + 1; continue; } // VALARM o.l.
    if (l.name === 'END') { cur.skip--; continue; }
    if (cur.skip) continue;
    if (l.name === 'EXDATE') { for (const v of l.value.split(',')) { const t = parseTime({ value: v, params: l.params }); if (t) cur.exdates.push(t.date); } continue; }
    cur.props[l.name] = l;
  }

  const overrides = new Map(); // uid|dato → hendelse som erstatter en forekomst
  const out = [];
  const push = (e, date, uid) => {
    const p = e.props;
    const start = parseTime(p.DTSTART);
    let end = parseTime(p.DTEND);
    const allDay = !start.time;
    let lenMin;
    if (end) lenMin = daysBetween(start.date, end.date) * 1440 + toMin(end.time) - toMin(start.time);
    else lenMin = p.DURATION ? parseDuration(p.DURATION.value) : (allDay ? 1440 : 0);
    const startMin = toMin(start.time) + lenMin;
    const endDate = addDays(date, Math.floor((allDay ? lenMin - 1 : startMin) / 1440));
    end = allDay ? { date: endDate < date ? date : endDate, time: null } : { date: endDate, time: `${String(Math.floor((startMin % 1440) / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}` };
    out.push({
      uid, title: unescapeText(p.SUMMARY && p.SUMMARY.value) || '(uten tittel)', date, time: start.time,
      endDate: end.date, endTime: end.time, allDay, location: unescapeText(p.LOCATION && p.LOCATION.value) || null,
      description: unescapeText(p.DESCRIPTION && p.DESCRIPTION.value).slice(0, 4000) || null,
    });
  };

  for (const e of events) {
    if (e.props['RECURRENCE-ID'] && e.props.UID) {
      const r = parseTime(e.props['RECURRENCE-ID']);
      if (r) overrides.set(`${e.props.UID.value}|${r.date}`, e);
    }
  }
  for (const e of events) {
    const p = e.props;
    if (!p.DTSTART || p['RECURRENCE-ID']) continue;
    if (p.STATUS && p.STATUS.value.toUpperCase() === 'CANCELLED') continue;
    const start = parseTime(p.DTSTART);
    if (!start) continue;
    const uid = p.UID ? p.UID.value : `${start.date}-${p.SUMMARY ? p.SUMMARY.value : ''}`;
    const dates = p.RRULE ? expand(start.date, p.RRULE.value, addDays(from, -7), to) : [start.date];
    for (const d of dates) {
      if (e.exdates.includes(d)) continue;
      const ov = overrides.get(`${uid}|${d}`);
      if (ov) {
        if (ov.props.STATUS && ov.props.STATUS.value.toUpperCase() === 'CANCELLED') continue;
        const os = parseTime(ov.props.DTSTART);
        if (os) push(ov, os.date, `${uid}|${d}`);
        continue;
      }
      push(e, d, p.RRULE ? `${uid}|${d}` : uid);
    }
  }
  return out.filter((e) => e.endDate >= from && e.date <= to).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
}

module.exports = { parseIcs, expand, parseTime };
