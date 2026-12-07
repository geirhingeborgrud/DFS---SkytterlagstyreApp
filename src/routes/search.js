'use strict';
/**
 * Søk i inngåtte avtaler, styremøtesaker og vedtak, årsmøtesaker og vedtak, notater/e-post og meldinger.
 * Meldinger søkes bare i grupper brukeren er med i.
 * Alle ord må finnes (i vilkårlig rekkefølge), uten hensyn til store og små bokstaver (også æøå).
 */
const express = require('express');
const { requireLogin } = require('../auth');
const msg = require('../messages');

const router = express.Router();
router.use(requireLogin);

const SCOPES = {
  avtaler: 'Avtaler',
  styremoter: 'Styremøtesaker og vedtak',
  arsmoter: 'Årsmøtesaker og vedtak',
  epost: 'E-post og notater',
  meldinger: 'Meldinger',
};
const LIMIT = 50;

const lower = (s) => String(s || '').toLocaleLowerCase('nb');
const terms = (q) => lower(q).split(/\s+/).filter(Boolean).slice(0, 10);

/** Utdrag rundt første treff, med treffordene markert (escapes i visningen). */
function snippet(text, ts, width = 220) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const l = lower(t);
  let at = -1;
  for (const w of ts) { const i = l.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, at < 0 ? 0 : at - 60);
  let cut = t.slice(start, start + width);
  if (start > 0) cut = `…${cut}`;
  if (start + width < t.length) cut += '…';
  // Del opp i [tekst, treff, tekst, …]
  const parts = [];
  const lc = lower(cut);
  let i = 0;
  while (i < cut.length) {
    let best = null;
    for (const w of ts) { const k = lc.indexOf(w, i); if (k >= 0 && (!best || k < best.k || (k === best.k && w.length > best.w.length))) best = { k, w }; }
    if (!best) { parts.push({ text: cut.slice(i) }); break; }
    if (best.k > i) parts.push({ text: cut.slice(i, best.k) });
    parts.push({ text: cut.slice(best.k, best.k + best.w.length), hit: true });
    i = best.k + best.w.length;
  }
  return parts;
}

const matches = (fields, ts) => { const hay = lower(fields.filter(Boolean).join('\n')); return ts.every((w) => hay.includes(w)); };

function search(db, q, scopes, user = null) {
  const ts = terms(q);
  if (!ts.length) return {};
  const out = {};
  if (scopes.includes('avtaler')) {
    out.avtaler = db.prepare('SELECT * FROM agreements ORDER BY COALESCE(signed_date, start_date, created_at) DESC').all()
      .filter((a) => matches([a.title, a.counterparty, a.category, a.notice, a.value, a.description], ts))
      .slice(0, LIMIT).map((a) => ({
        href: `/avtaler/${a.id}`, title: a.title,
        meta: [a.counterparty, a.category, a.status === 'avsluttet' ? 'avsluttet' : null, a.signed_date ? `inngått ${a.signed_date}` : null].filter(Boolean).join(' · '),
        parts: snippet([a.description, a.notice].filter(Boolean).join(' – '), ts),
      }));
  }
  for (const [scope, type] of [['styremoter', 'styremote'], ['arsmoter', 'arsmote']]) {
    if (!scopes.includes(scope)) continue;
    out[scope] = db.prepare(`SELECT i.*, m.title AS meeting_title, m.starts_at, m.status AS meeting_status FROM meeting_items i JOIN meetings m ON m.id = i.meeting_id
                             WHERE m.type = ? ORDER BY m.starts_at DESC, i.sort, i.number`).all(type)
      .filter((i) => matches([i.title, i.description, i.decision, i.responsible], ts))
      .slice(0, LIMIT).map((i) => ({
        href: `${type === 'arsmote' ? '/arsmoter' : '/moter'}/${i.meeting_id}#sak-${i.id}`,
        title: `Sak ${i.number}/${String(i.year).slice(-2)}: ${i.title}`,
        meta: `${i.meeting_title} · ${i.starts_at.slice(0, 10)}`,
        decision: i.decision ? snippet(i.decision, ts, 300) : null,
        parts: matches([i.decision], ts) ? [] : snippet([i.description, i.title].filter(Boolean).join(' – '), ts),
      }));
  }
  if (scopes.includes('epost')) {
    out.epost = db.prepare('SELECT * FROM notes ORDER BY COALESCE(sent_at, created_at) DESC').all()
      .filter((n) => matches([n.title, n.body, n.from_addr, n.to_addr, n.file_name], ts))
      .slice(0, LIMIT).map((n) => ({
        href: `/notater/${n.id}`, title: n.title,
        meta: [n.kind === 'epost' ? 'E-post' : 'Notat', n.from_addr ? `fra ${n.from_addr}` : null, (n.sent_at || n.created_at).slice(0, 10)].filter(Boolean).join(' · '),
        parts: snippet(n.body, ts),
      }));
  }
  if (scopes.includes('meldinger') && user) out.meldinger = searchMessages(db, ts, user);
  return out;
}

/** Saker i gruppene brukeren er med i (også arkiverte). Treff i tittel, meldinger og vedleggsnavn. */
function searchMessages(db, ts, user) {
  msg.ensureAutoGroups(db);
  const groups = db.prepare('SELECT * FROM msg_groups').all().filter((g) => msg.isMember(db, g, user.id));
  if (!groups.length) return [];
  const names = Object.fromEntries(groups.map((g) => [g.id, g.name]));
  const ph = groups.map(() => '?').join(',');
  const cases = db.prepare(`SELECT * FROM msg_cases WHERE group_id IN (${ph}) ORDER BY last_at DESC, id DESC`).all(...groups.map((g) => g.id));
  if (!cases.length) return [];
  const byCase = new Map(cases.map((c) => [c.id, []]));
  const cph = cases.map(() => '?').join(',');
  for (const m of db.prepare(`SELECT m.id, m.case_id, m.body, m.created_at, u.name AS author,
                                     (SELECT group_concat(f.original_name, ' ') FROM msg_files f WHERE f.message_id = m.id) AS files
                              FROM msg_messages m LEFT JOIN users u ON u.id = m.user_id
                              WHERE m.kind = 'melding' AND m.case_id IN (${cph}) ORDER BY m.id`).all(...cases.map((c) => c.id))) {
    byCase.get(m.case_id).push(m);
  }
  const out = [];
  for (const c of cases) {
    const ms = byCase.get(c.id);
    if (!matches([c.title, ...ms.map((m) => `${m.body}\n${m.files || ''}`)], ts)) continue;
    // Første melding med treff (eller første melding) gir utdraget og lenken
    const hit = ms.find((m) => ts.some((w) => lower(`${m.body} ${m.files || ''}`).includes(w))) || ms[0];
    out.push({
      href: `/meldinger/sak/${c.id}${hit ? `#melding-${hit.id}` : ''}`,
      title: c.title,
      meta: [names[c.group_id], msg.STATUS[c.status], `${ms.length} ${ms.length === 1 ? 'melding' : 'meldinger'}`, c.last_at.slice(0, 10)].join(' · '),
      parts: hit ? snippet(`${hit.author || 'Slettet bruker'}: ${hit.body}${hit.files ? ` (vedlegg: ${hit.files})` : ''}`, ts) : [],
    });
    if (out.length >= LIMIT) break;
  }
  return out;
}

router.get('/', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  let scopes = [].concat(req.query.i || []).filter((s) => SCOPES[s]);
  if (!scopes.length) scopes = Object.keys(SCOPES);
  const results = q ? search(req.ctx.db, q, scopes, req.user) : {};
  const total = Object.values(results).reduce((n, r) => n + r.length, 0);
  res.render('search', { title: q ? `Søk: ${q}` : 'Søk', q, scopes, SCOPES, results, total, LIMIT });
});

module.exports = router;
module.exports.search = search;
