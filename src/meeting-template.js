'use strict';
/**
 * Dynamisk mal for styremøter: saksliste → protokoll.
 *
 *  - Malen er en liste med faste saker som legges inn når et møte opprettes. Laget kan endre malen.
 *  - Noen saker fylles ut automatisk når de vises (feltet «auto»):
 *      forrige-protokoll  forrige gjennomførte styremøte, med lenke til protokollen
 *      oppfolging         åpne oppgaver og vedtak med ansvarlig som ikke er fulgt opp
 *      regnskap           perioderegnskap (kommer med regnskapsimporten)
 *  - Nye saker legges alltid foran «Eventuelt», og Eventuelt beholder siste saksnummer.
 *  - Deltakere hentes fra styret og utvalgene. I tillegg kan andre legges til fritt (gjester).
 */
const { getSetting, setSetting, tx } = require('./db');
const { BOARD_ROLES, BOARD_CORE, fullName } = require('./helpers');

const ITEM_KINDS = {
  fast: 'Fast sak',
  orientering: 'Orienteringssak',
  diskusjon: 'Diskusjonssak',
  vedtak: 'Vedtakssak',
  eventuelt: 'Eventuelt',
};

const AUTO = {
  'forrige-protokoll': 'Forrige protokoll',
  oppfolging: 'Oppfølging av vedtak og oppgaver',
  regnskap: 'Perioderegnskap',
};

const ATTENDANCE = { innkalt: 'Innkalt', til_stede: 'Til stede', forfall: 'Forfall' };

const DEFAULT_TEMPLATE = [
  { title: 'Godkjenning av innkalling og saksliste', kind: 'fast', auto: null, description: 'Forslag til vedtak: Innkalling og saksliste godkjennes.' },
  { title: 'Godkjenning av protokoll fra forrige styremøte', kind: 'fast', auto: 'forrige-protokoll', description: 'Forslag til vedtak: Protokollen godkjennes.' },
  { title: 'Oppfølging av vedtak og oppgaver', kind: 'fast', auto: 'oppfolging', description: '' },
  { title: 'Økonomi – perioderegnskap', kind: 'orientering', auto: 'regnskap', description: 'Kasserer orienterer om regnskapet hittil i år.' },
  { title: 'Orienteringer fra leder, verv og utvalg', kind: 'orientering', auto: null, description: '' },
  { title: 'Eventuelt', kind: 'eventuelt', auto: null, description: '' },
];

const settingKey = (type) => `meeting_template_${type}`;

function getTemplate(db, type = 'styremote') {
  try {
    const t = JSON.parse(getSetting(db, settingKey(type), 'null'));
    if (Array.isArray(t)) return t;
  } catch { /* ugyldig – bruk standard */ }
  return DEFAULT_TEMPLATE.map((x) => ({ ...x }));
}

function cleanTemplate(rows) {
  return rows
    .map((r) => ({
      title: String(r.title || '').trim().slice(0, 200),
      kind: ITEM_KINDS[r.kind] ? r.kind : 'vedtak',
      auto: AUTO[r.auto] ? r.auto : null,
      description: String(r.description || '').trim().slice(0, 4000),
    }))
    .filter((r) => r.title);
}

function saveTemplate(db, type, rows) {
  setSetting(db, settingKey(type), JSON.stringify(cleanTemplate(rows)));
}

function resetTemplate(db, type) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(settingKey(type));
}

/** Neste ledige saksnummer for året (styresaker og årsmøtesaker nummereres hver for seg). */
function nextNumber(db, type, year) {
  return db.prepare(`SELECT COALESCE(MAX(i.number), 0) + 1 AS n FROM meeting_items i JOIN meetings mm ON mm.id = i.meeting_id
                     WHERE i.year = ? AND mm.type = ?`).get(year, type).n;
}

/**
 * Legger til en sak. Står det en «Eventuelt»-sak i møtet, havner den nye saken foran,
 * og de to bytter saksnummer slik at nummerrekkefølgen følger sakslisten.
 */
function addItem(db, meeting, { title, description = null, kind = 'vedtak', auto = null }) {
  const year = Number(meeting.starts_at.slice(0, 4));
  return tx(db, () => {
    let number = nextNumber(db, meeting.type, year);
    let sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS n FROM meeting_items WHERE meeting_id = ?').get(meeting.id).n;
    if (kind !== 'eventuelt') {
      const ev = db.prepare("SELECT * FROM meeting_items WHERE meeting_id = ? AND kind = 'eventuelt' ORDER BY sort DESC LIMIT 1").get(meeting.id);
      if (ev) {
        db.prepare('UPDATE meeting_items SET number = ?, sort = ? WHERE id = ?').run(number, sort, ev.id);
        ({ number, sort } = ev);
      }
    }
    const r = db.prepare('INSERT INTO meeting_items (meeting_id, number, year, title, description, kind, auto, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(meeting.id, number, year, title, description || null, ITEM_KINDS[kind] ? kind : 'vedtak', auto, sort);
    return Number(r.lastInsertRowid);
  });
}

/** Legger malens saker inn i et nytt møte. */
function applyTemplate(db, meeting) {
  for (const t of getTemplate(db, meeting.type)) addItem(db, meeting, t);
}

// ---- Deltakere --------------------------------------------------------------

/** Vervene til et medlem som tekst, f.eks. «Styreleder, Våpenansvarlig». */
function boardRoleLabel(db, memberId) {
  return db.prepare('SELECT role FROM member_roles WHERE member_id = ?').all(memberId)
    .map((r) => BOARD_ROLES[r.role]).filter(Boolean).join(', ') || null;
}

function addAttendee(db, meetingId, memberId, role) {
  db.prepare('INSERT OR IGNORE INTO meeting_attendees (meeting_id, member_id, role) VALUES (?, ?, ?)').run(meetingId, memberId, role || null);
}

/** Alle aktive med styreverv. Returnerer antall lagt til. */
function addBoard(db, meetingId) {
  const board = db.prepare(`SELECT DISTINCT m.id FROM members m JOIN member_roles r ON r.member_id = m.id
                            WHERE m.active = 1 AND r.role IN (${BOARD_CORE.map(() => '?').join(',')})`).all(...BOARD_CORE);
  let n = 0;
  for (const b of board) {
    const before = db.prepare('SELECT 1 FROM meeting_attendees WHERE meeting_id = ? AND member_id = ?').get(meetingId, b.id);
    if (!before) { addAttendee(db, meetingId, b.id, boardRoleLabel(db, b.id)); n++; }
  }
  return n;
}

/** Alle medlemmer i et utvalg, med utvalgsnavn og rolle. Returnerer antall lagt til. */
function addCommittee(db, meetingId, committeeId) {
  const c = db.prepare('SELECT * FROM committees WHERE id = ?').get(committeeId);
  if (!c) return 0;
  const rows = db.prepare(`SELECT cm.member_id, cm.role FROM committee_members cm JOIN members m ON m.id = cm.member_id
                           WHERE cm.committee_id = ? AND m.active = 1`).all(c.id);
  let n = 0;
  for (const r of rows) {
    const before = db.prepare('SELECT 1 FROM meeting_attendees WHERE meeting_id = ? AND member_id = ?').get(meetingId, r.member_id);
    if (!before) { addAttendee(db, meetingId, r.member_id, `${c.name} (${String(r.role || 'medlem').toLowerCase()})`); n++; }
  }
  return n;
}

/** Deltakere (medlemmer) og gjester, med oppmøte. */
function participants(db, meetingId) {
  const members = db.prepare(`SELECT m.*, a.status AS attendance, a.role AS meeting_role FROM members m JOIN meeting_attendees a ON a.member_id = m.id
                              WHERE a.meeting_id = ? ORDER BY m.last_name, m.first_name`).all(meetingId)
    .map((m) => ({ ...m, name: fullName(m), role: m.meeting_role || boardRoleLabel(db, m.id) }));
  const guests = db.prepare('SELECT * FROM meeting_guests WHERE meeting_id = ? ORDER BY id').all(meetingId);
  const all = [...members.map((m) => ({ ...m, guest: false })), ...guests.map((g) => ({ ...g, attendance: g.status, guest: true }))];
  return {
    members,
    guests,
    present: all.filter((p) => p.attendance === 'til_stede'),
    absent: all.filter((p) => p.attendance === 'forfall'),
    invited: all.filter((p) => p.attendance === 'innkalt'),
  };
}

// ---- Automatisk innhold ------------------------------------------------------

/** Innhold som hentes når saken vises: forrige protokoll og åpne oppfølgingspunkter. */
function autoContent(db, meeting) {
  const prev = db.prepare(`SELECT * FROM meetings WHERE type = ? AND id != ? AND starts_at < ? AND status = 'gjennomfort'
                           ORDER BY starts_at DESC LIMIT 1`).get(meeting.type, meeting.id, meeting.starts_at);
  const openTasks = db.prepare(`SELECT t.*, u.name AS assignee_name, mm.starts_at AS meeting_date FROM tasks t
                                LEFT JOIN users u ON u.id = t.assignee_id LEFT JOIN meetings mm ON mm.id = t.meeting_id
                                WHERE t.status != 'ferdig' AND (t.meeting_id IS NULL OR t.meeting_id != ?)
                                ORDER BY t.due_date IS NULL, t.due_date LIMIT 50`).all(meeting.id);
  const openDecisions = db.prepare(`SELECT i.*, mm.starts_at AS meeting_date FROM meeting_items i JOIN meetings mm ON mm.id = i.meeting_id
                                    WHERE mm.type = ? AND mm.id != ? AND mm.starts_at < ? AND i.decision IS NOT NULL
                                      AND i.responsible IS NOT NULL AND i.followed_up_at IS NULL
                                    ORDER BY i.year, i.number`).all(meeting.type, meeting.id, meeting.starts_at);
  return { prev, openTasks, openDecisions };
}

module.exports = {
  ITEM_KINDS, AUTO, ATTENDANCE, DEFAULT_TEMPLATE,
  getTemplate, saveTemplate, resetTemplate, cleanTemplate, addItem, applyTemplate, nextNumber,
  boardRoleLabel, addAttendee, addBoard, addCommittee, participants, autoContent,
};
