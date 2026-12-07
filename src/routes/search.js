'use strict';
/**
 * Søk i inngåtte avtaler, styremøtesaker og vedtak, årsmøtesaker og vedtak, og notater/e-post.
 * Alle ord må finnes (i vilkårlig rekkefølge), uten hensyn til store og små bokstaver (også æøå).
 */
const express = require('express');
const { requireLogin } = require('../auth');

const router = express.Router();
router.use(requireLogin);

const SCOPES = {
  avtaler: 'Avtaler',
  styremoter: 'Styremøtesaker og vedtak',
  arsmoter: 'Årsmøtesaker og vedtak',
  epost: 'E-post og notater',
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

function search(db, q, scopes) {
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
  return out;
}

router.get('/', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  let scopes = [].concat(req.query.i || []).filter((s) => SCOPES[s]);
  if (!scopes.length) scopes = Object.keys(SCOPES);
  const results = q ? search(req.ctx.db, q, scopes) : {};
  const total = Object.values(results).reduce((n, r) => n + r.length, 0);
  res.render('search', { title: q ? `Søk: ${q}` : 'Søk', q, scopes, SCOPES, results, total, LIMIT });
});

module.exports = router;
module.exports.search = search;
