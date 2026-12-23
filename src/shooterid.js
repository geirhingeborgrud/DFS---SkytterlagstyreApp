'use strict';
/**
 * DFS Skytter-ID for innloggede brukere. Skytter-ID lagres på medlemmet brukeren er koblet til.
 *
 * Av sikkerhetshensyn kobles en bruker bare automatisk til et eksisterende medlem når e-postadressen
 * stemmer. Ellers kunne man ta over et annet medlems verv (og dermed rettigheter) ved å oppgi deres ID.
 */

function cleanShooterId(v) {
  return String(v == null ? '' : v).replace(/[\s.-]/g, '');
}

function validShooterId(id) {
  return /^\d{3,10}$/.test(id);
}

function sameEmail(a, b) {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Har brukeren Skytter-ID registrert? */
function userShooterId(db, user) {
  if (!user || !user.member_id) return null;
  const m = db.prepare('SELECT shooter_id FROM members WHERE id = ?').get(user.member_id);
  return m && m.shooter_id ? m.shooter_id : null;
}

/**
 * Lagrer Skytter-ID for brukeren. Returnerer { ok: true } eller { error }.
 */
function saveShooterId(db, user, raw) {
  const id = cleanShooterId(raw);
  if (!validShooterId(id)) return { error: 'Skytter-ID består av 3–10 siffer. Du finner den på mittdfs.no under «Min profil».' };
  const owner = db.prepare('SELECT * FROM members WHERE shooter_id = ?').get(id);

  if (user.member_id) {
    const me = db.prepare('SELECT * FROM members WHERE id = ?').get(user.member_id);
    if (me && me.shooter_id === id) return { ok: true };
    if (me && me.shooter_id) return { error: `Du er allerede registrert med Skytter-ID ${me.shooter_id}. Kontakt administrator for å endre den.` };
    if (owner) return { error: 'Denne Skytter-ID-en er registrert på et annet medlem. Kontakt administrator.' };
    if (me) {
      db.prepare('UPDATE members SET shooter_id = ? WHERE id = ?').run(id, me.id);
      return { ok: true };
    }
  }

  // Brukeren er ikke koblet til et medlem
  if (owner) {
    const taken = db.prepare('SELECT 1 FROM users WHERE member_id = ? AND id != ?').get(owner.id, user.id);
    if (taken || !sameEmail(owner.email, user.email)) {
      return { error: 'Denne Skytter-ID-en er registrert på et medlem med en annen e-postadresse. Kontakt administrator, så kobler de deg til riktig medlem.' };
    }
    db.prepare('UPDATE users SET member_id = ? WHERE id = ?').run(owner.id, user.id);
    return { ok: true, linked: true };
  }
  // Medlem med samme e-post uten Skytter-ID → bruk det
  const byEmail = db.prepare('SELECT * FROM members WHERE lower(email) = lower(?) AND shooter_id IS NULL').all(user.email)
    .filter((m) => !db.prepare('SELECT 1 FROM users WHERE member_id = ?').get(m.id));
  if (byEmail.length === 1) {
    db.prepare('UPDATE members SET shooter_id = ? WHERE id = ?').run(id, byEmail[0].id);
    db.prepare('UPDATE users SET member_id = ? WHERE id = ?').run(byEmail[0].id, user.id);
    return { ok: true, linked: true };
  }
  // Opprett nytt medlem
  const parts = user.name.trim().split(/\s+/);
  const last = parts.length > 1 ? parts.pop() : '';
  const r = db.prepare('INSERT INTO members (shooter_id, first_name, last_name, email, phone) VALUES (?, ?, ?, ?, ?)')
    .run(id, parts.join(' '), last, user.email, user.phone || null);
  db.prepare('UPDATE users SET member_id = ? WHERE id = ?').run(r.lastInsertRowid, user.id);
  return { ok: true, created: true };
}

module.exports = { cleanShooterId, validShooterId, userShooterId, saveShooterId };
