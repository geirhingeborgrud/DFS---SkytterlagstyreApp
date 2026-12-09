'use strict';
/**
 * Regnskapsprogrammet organisasjonen bruker (Administrasjon → Organisasjonen).
 * Brukes i påminnelsen om regnskapet, og avgjør om økonomitallene kan hentes automatisk.
 * I dag samarbeider appen med Tripletex. Andre programmer kan velges, men tallene må da legges inn for hånd.
 */
const { getSetting, setSetting } = require('./db');

const SYSTEMS = {
  tripletex: { name: 'Tripletex', integrated: true },
  fiken: { name: 'Fiken' },
  visma: { name: 'Visma eAccounting' },
  poweroffice: { name: 'PowerOffice Go' },
  conta: { name: 'Conta' },
  '24so': { name: '24SevenOffice' },
  unimicro: { name: 'Uni Micro' },
  annet: { name: null }, // eget navn, eller «regnskapet» (f.eks. Excel)
};

function system(db) {
  const key = getSetting(db, 'accounting_system', 'tripletex');
  const s = SYSTEMS[key] || SYSTEMS.tripletex;
  const other = getSetting(db, 'accounting_other', '');
  return { key: SYSTEMS[key] ? key : 'tripletex', name: s.name || other || 'regnskapet', integrated: !!s.integrated };
}

/** Lagrer valget og bytter navnet i påminnelsene (f.eks. «Er Tripletex ajour?» → «Er Fiken ajour?»). */
function setSystem(db, key, other) {
  if (!SYSTEMS[key]) return false;
  const before = system(db).name;
  setSetting(db, 'accounting_system', key);
  setSetting(db, 'accounting_other', key === 'annet' ? String(other || '').trim().slice(0, 60) : '');
  const after = system(db).name;
  if (before !== after) {
    db.prepare('UPDATE reminders SET text = replace(text, ?, ?), details = replace(details, ?, ?)').run(before, after, before, after);
  }
  return true;
}

module.exports = { SYSTEMS, system, setSystem };
