'use strict';
/**
 * Arbeidslogg: sporbar oversikt over arbeid som er utført i laget.
 *
 *  - Ferdige oppgaver føres inn automatisk (med oppgavenummer, dato, hvem og innhold).
 *  - Annet arbeid (regnskapsføring, endringer på konto o.l.) skrives inn direkte.
 *  - Alt fordeles på kategorier som Skytterlagadmin kan endre.
 */
const { logActivity } = require('./db');
const { today } = require('./helpers');

function categories(db, { all = false } = {}) {
  return db.prepare(`SELECT * FROM work_log_categories ${all ? '' : 'WHERE active = 1'} ORDER BY sort, name`).all();
}

/** Standardkategori for oppgaver uten kategori. */
function defaultTaskCategory(db) {
  const row = db.prepare("SELECT id FROM work_log_categories WHERE name = 'Styrearbeid' AND active = 1").get()
    || db.prepare("SELECT id FROM work_log_categories WHERE name = 'Annet og diverse' AND active = 1").get();
  return row ? row.id : null;
}

/** Innhold i logglinjen for en ferdig oppgave. */
function taskContent(task) {
  return task.description ? `${task.title}\n${task.description}` : task.title;
}

/**
 * Kalles når en oppgave endrer status.
 * Ferdig → logglinje opprettes (én per oppgave). Åpnet igjen → den automatiske linjen fjernes hvis den ikke er endret.
 * Returnerer en kort melding til brukeren, eller null.
 */
function onTaskStatus(db, task, newStatus, user) {
  const existing = db.prepare("SELECT * FROM work_log WHERE task_id = ? AND source = 'oppgave'").get(task.id);
  if (newStatus === 'ferdig' && task.status !== 'ferdig' && !existing) {
    const performer = task.assignee_id
      ? db.prepare('SELECT id, name FROM users WHERE id = ?').get(task.assignee_id)
      : user;
    const r = db.prepare(`INSERT INTO work_log (done_date, category_id, performed_by, performed_name, content, task_id, task_title, source, created_by)
                          VALUES (?, ?, ?, ?, ?, ?, ?, 'oppgave', ?)`)
      .run(today(), task.category_id || defaultTaskCategory(db), performer ? performer.id : null, performer ? performer.name : null,
        taskContent(task), task.id, task.title, user ? user.id : null);
    return `Oppgave #${task.id} er ført i arbeidsloggen som #${r.lastInsertRowid}.`;
  }
  if (newStatus !== 'ferdig' && task.status === 'ferdig' && existing) {
    if (existing.updated_at) return `Logglinje #${existing.id} er beholdt fordi den er endret. Slett den i arbeidsloggen hvis den ikke stemmer.`;
    db.prepare('DELETE FROM work_log WHERE id = ?').run(existing.id);
    logActivity(db, user ? user.id : null, 'arbeidslogg-fjernet', `#${existing.id} (oppgave #${task.id} åpnet igjen)`);
    return `Oppgave #${task.id} er åpnet igjen, og logglinje #${existing.id} er fjernet.`;
  }
  return null;
}

/** Hvem kan endre en logglinje: Skytterlagadmin, den som skrev den, eller den som utførte arbeidet. */
function canEditEntry(user, entry) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'styre') return false;
  return entry.created_by === user.id || entry.performed_by === user.id;
}

module.exports = { categories, defaultTaskCategory, onTaskStatus, canEditEntry };
