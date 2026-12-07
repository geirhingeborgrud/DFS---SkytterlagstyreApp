'use strict';
/**
 * Frister og viktige avtalepunkter på forsiden.
 *
 * Markeres når man lagrer en møtesak (styremøte eller årsmøte), en avtale eller et notat/en e-post:
 * «Vis på forsiden som frist / viktig avtalepunkt», med valgfri dato og kort tekst.
 * Punktet lenker tilbake til kilden, og kan krysses av som ferdig eller fjernes.
 */
const { str } = require('./helpers');

const KINDS = { frist: 'Frist', avtalepunkt: 'Viktig avtalepunkt' };
const SOURCES = { sak: 'Møtesak', avtale: 'Avtale', notat: 'Notat/e-post' };

const validDate = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : null);

/**
 * Lager et punkt fra skjemafeltene hl_on, hl_kind, hl_date og hl_text (se partials/highlight-fields).
 * Returnerer punktet, eller null hvis ingenting er markert.
 */
function fromForm(db, body, { sourceType, sourceId, defaultTitle, userId }) {
  if (body.hl_on !== '1' || !KINDS[body.hl_kind] || !SOURCES[sourceType]) return null;
  const title = (str(body.hl_text) || defaultTitle || '').slice(0, 300);
  if (!title) return null;
  const due = validDate(body.hl_date);
  const same = db.prepare('SELECT id FROM highlights WHERE source_type = ? AND source_id = ? AND kind = ? AND title = ? AND done_at IS NULL')
    .get(sourceType, sourceId, body.hl_kind, title);
  if (same) {
    db.prepare('UPDATE highlights SET due_date = ? WHERE id = ?').run(due, same.id);
    return { id: same.id, kind: body.hl_kind, title, due_date: due };
  }
  const r = db.prepare('INSERT INTO highlights (kind, title, due_date, source_type, source_id, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(body.hl_kind, title, due, sourceType, sourceId, userId || null);
  return { id: Number(r.lastInsertRowid), kind: body.hl_kind, title, due_date: due };
}

const forSource = (db, sourceType, sourceId) => db.prepare(`SELECT * FROM highlights WHERE source_type = ? AND source_id = ?
  ORDER BY done_at IS NOT NULL, due_date IS NULL, due_date, id`).all(sourceType, sourceId);

const removeForSource = (db, sourceType, sourceId) => db.prepare('DELETE FROM highlights WHERE source_type = ? AND source_id = ?').run(sourceType, sourceId);

/** Hvor punktet kommer fra, med lenke. */
function source(db, h) {
  if (h.source_type === 'sak') {
    const it = db.prepare(`SELECT i.id, i.number, i.year, i.title, m.id AS meeting_id, m.type, m.title AS meeting_title, m.starts_at
                           FROM meeting_items i JOIN meetings m ON m.id = i.meeting_id WHERE i.id = ?`).get(h.source_id);
    if (!it) return { label: 'Slettet sak', href: null };
    const base = it.type === 'arsmote' ? '/arsmoter' : '/moter';
    return { label: `${it.type === 'arsmote' ? 'Årsmøte' : 'Styremøte'} ${it.starts_at.slice(0, 10)}, sak ${it.number}/${String(it.year).slice(-2)}`, href: `${base}/${it.meeting_id}#sak-${it.id}` };
  }
  if (h.source_type === 'avtale') {
    const a = db.prepare('SELECT id, title, counterparty FROM agreements WHERE id = ?').get(h.source_id);
    return a ? { label: `Avtale: ${a.title}${a.counterparty ? ` (${a.counterparty})` : ''}`, href: `/avtaler/${a.id}` } : { label: 'Slettet avtale', href: null };
  }
  const n = db.prepare('SELECT id, kind, title FROM notes WHERE id = ?').get(h.source_id);
  return n ? { label: `${n.kind === 'epost' ? 'E-post' : 'Notat'}: ${n.title}`, href: `/notater/${n.id}` } : { label: 'Slettet notat', href: null };
}

/** Åpne punkter til forsiden: frister (etter dato) og viktige avtalepunkter. */
function openItems(db, { limit = 12 } = {}) {
  const withSource = (rows) => rows.map((h) => ({ ...h, source: source(db, h) }));
  return {
    deadlines: withSource(db.prepare(`SELECT * FROM highlights WHERE kind = 'frist' AND done_at IS NULL
                                      ORDER BY due_date IS NULL, due_date, id LIMIT ?`).all(limit)),
    points: withSource(db.prepare(`SELECT * FROM highlights WHERE kind = 'avtalepunkt' AND done_at IS NULL
                                   ORDER BY due_date IS NULL, due_date, id DESC LIMIT ?`).all(limit)),
  };
}

module.exports = { KINDS, SOURCES, fromForm, forSource, removeForSource, source, openItems, validDate };
