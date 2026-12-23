'use strict';
/**
 * Kalender: egne hendelser med ansvarlige (e-post ved ny/endret/avlyst og 3 uker/1 uke før),
 * hendelser fra Outlook/Google (ICS-abonnement), og kalenderen som abonnement ut (Google, Outlook, telefon).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const events = require('../src/events');
const { addDays } = require('../src/calendar');
const { today } = require('../src/helpers');
const { parseIcs } = require('../src/ics');

let app;
let A;
const PW = 'rød-ekorn-hopper-langt';
const ids = {};
const inDays = (n) => addDays(today(), n);

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Kalenderlaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
  ids.ada = app.db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get().id;
});
after(() => app.close());

test('ics: Outlook-tidssone, UTC, gjentakelse med unntak og flyttet forekomst, heldagshendelse', () => {
  const ics = ['BEGIN:VCALENDAR',
    'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Møte med kommunen\\, banen', 'DTSTART;TZID=W. Europe Standard Time:20270110T140000', 'DTEND;TZID=W. Europe Standard Time:20270110T153000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:r', 'SUMMARY:Trening', 'DTSTART:20270105T170000Z', 'DTEND:20270105T190000Z', 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4', 'EXDATE:20270112T170000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:r', 'RECURRENCE-ID:20270119T170000Z', 'SUMMARY:Trening flyttet', 'DTSTART:20270120T170000Z', 'DTEND:20270120T190000Z', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:d', 'SUMMARY:Stevne', 'DTSTART;VALUE=DATE:20270130', 'DTEND;VALUE=DATE:20270201', 'END:VEVENT',
    'END:VCALENDAR'].join('\r\n');
  const evs = parseIcs(ics, { from: '2027-01-01', to: '2027-02-28' });
  assert.deepEqual(evs.map((e) => [e.date, e.time, e.title]), [
    ['2027-01-05', '18:00', 'Trening'], ['2027-01-10', '14:00', 'Møte med kommunen, banen'],
    ['2027-01-20', '18:00', 'Trening flyttet'], ['2027-01-26', '18:00', 'Trening'], ['2027-01-30', null, 'Stevne']]);
  assert.equal(evs.at(-1).endDate, '2027-01-31');
});

test('ny hendelse med ansvarlig: e-post med kalenderfil, vises i kalenderen og på forsiden', async () => {
  await A.get('/kalender/ny');
  const before = app.sent.length;
  const r = await A.post('/kalender/ny', { title: 'Dugnad på banen', start_date: inDays(20), start_time: '10:00', end_date: inDays(20), end_time: '14:00',
    location: 'Banen', description: 'Ta med rive.', people: [ids.ada], notify: '1' });
  assert.equal(r.status, 302);
  ids.ev = Number(r.location.split('/').pop());
  const mail = app.sent.slice(before);
  assert.equal(mail.length, 1);
  assert.deepEqual(mail[0].to, ['ada@example.com']);
  assert.match(mail[0].subject, /Ny hendelse – Dugnad på banen/);
  assert.match(mail[0].text, /Du er satt som ansvarlig/);
  assert.match(mail[0].attachments[0].content, /SUMMARY:Dugnad på banen/);

  const cal = await A.get(`/kalender?ar=${inDays(20).slice(0, 4)}&mnd=${Number(inDays(20).slice(5, 7))}`);
  assert.match(cal.text, /Dugnad på banen/);
  assert.match(cal.text, /ev-hendelse/);
  const show = await A.get(`/kalender/hendelse/${ids.ev}`);
  assert.match(show.text, /Ansvarlige<\/th><td>Ada Admin/);
  assert.match((await A.get('/')).text, /Dugnad på banen/);

  // Ugyldig: slutt før start
  const bad = await A.post('/kalender/ny', { title: 'Feil', start_date: inDays(3), start_time: '18:00', end_date: inDays(2), end_time: '19:00' });
  assert.equal(bad.status, 400);
});

test('endret tid gir e-post om endring; påminnelse 3 uker og 1 uke før, én gang hver', async () => {
  await A.get(`/kalender/hendelse/${ids.ev}/rediger`);
  let n = app.sent.length;
  await A.post(`/kalender/hendelse/${ids.ev}/rediger`, { title: 'Dugnad på banen', start_date: inDays(19), start_time: '11:00', end_date: inDays(19), end_time: '14:00',
    location: 'Banen', people: [ids.ada], notify: '1' });
  assert.equal(app.sent.length, n + 1);
  assert.match(app.sent.at(-1).subject, /Endret – Dugnad på banen/);

  const mailer = { send: async (m) => app.sent.push(m) };
  n = app.sent.length;
  assert.equal(await events.runReminders({ db: app.db, mailer, baseUrl: 'https://app.example' }), 1);
  assert.match(app.sent.at(-1).subject, /Påminnelse – Dugnad på banen/);
  assert.match(app.sent.at(-1).text, /om 19 dager/);
  assert.equal(await events.runReminders({ db: app.db, mailer }), 0, 'sendes bare én gang');
  assert.equal(await events.runReminders({ db: app.db, mailer, now: inDays(14) }), 1, '1 uke før');
  assert.equal(await events.runReminders({ db: app.db, mailer, now: inDays(15) }), 0);
  assert.equal(app.sent.length, n + 2);
});

test('Outlook-kalender: abonnement hentes, vises i kalenderen, feil meldes, og bare https godtas', async () => {
  assert.equal(events.normalizeUrl('webcal://outlook.office365.com/owa/calendar/x/calendar.ics'), 'https://outlook.office365.com/owa/calendar/x/calendar.ics');
  assert.equal(events.normalizeUrl('http://example.com/a.ics'), null);
  assert.equal(events.normalizeUrl('file:///etc/passwd'), null);
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '::1', '::ffff:10.0.0.1']) assert.ok(events.privateAddress(ip), ip);
  assert.ok(!events.privateAddress('52.97.1.1'));

  const d = inDays(5).replace(/-/g, '');
  const original = events.hooks.fetchIcs;
  events.hooks.fetchIcs = async () => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:o1', 'SUMMARY:Møte med kommunen', `DTSTART;TZID=W. Europe Standard Time:${d}T140000`, `DTEND;TZID=W. Europe Standard Time:${d}T150000`, 'LOCATION:Rådhuset', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  try {
    await A.get('/kalender/outlook');
    const r = await A.submit('/kalender/outlook', { name: 'Lagets Outlook', url: 'https://outlook.office365.com/owa/calendar/abc/calendar.ics' });
    assert.match(r.text, /er lagt til med 1 hendelser/);
    const cal = await A.get(`/kalender?ar=${inDays(5).slice(0, 4)}&mnd=${Number(inDays(5).slice(5, 7))}`);
    assert.match(cal.text, /Møte med kommunen/);
    assert.match(cal.text, /ev-outlook/);
    const ext = app.db.prepare('SELECT id FROM calendar_feed_events').get();
    assert.match((await A.get(`/kalender/ekstern/${ext.id}`)).text, /Rådhuset/);

    events.hooks.fetchIcs = async () => '<html>ikke en kalender</html>';
    const f = app.db.prepare('SELECT id FROM calendar_feeds').get();
    const again = await A.submit(`/kalender/outlook/${f.id}/hent`, {});
    assert.match(again.text, /kunne ikke hentes: Lenken ga ikke en kalender/);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM calendar_feed_events').get().n, 1, 'hendelsene beholdes når hentingen feiler');
  } finally {
    events.hooks.fetchIcs = original;
  }
  const bad = await A.submit('/kalender/outlook', { name: 'x', url: 'http://intern/kal.ics' });
  assert.match(bad.text, /Lim inn ICS-lenken/);
});

test('abonnementslenke: hele kalenderen som ICS uten innlogging, ny lenke stenger den gamle', async () => {
  const page = await A.get('/kalender/abonner');
  assert.match(page.text, /Legg til i Google Kalender/);
  const url = /id="ics-url" type="text" readonly value="([^"]+)"/.exec(page.text)[1];
  const path = new URL(url).pathname;
  const anon = new Client(app.base);
  const ics = await anon.get(path);
  assert.equal(ics.status, 200);
  assert.match(ics.text, /BEGIN:VCALENDAR/);
  assert.match(ics.text, /SUMMARY:Hendelse: Dugnad på banen/);
  assert.doesNotMatch(ics.text, /Møte med kommunen/, 'hendelser fra Outlook tas ikke med');
  assert.equal((await anon.get(path.replace(/[^/]+\.ics$/, 'feil.ics'))).status, 404);

  await A.post('/kalender/abonner/ny-lenke', {});
  assert.equal((await anon.get(path)).status, 404);
});

test('slett hendelse varsler de ansvarlige om at den er avlyst', async () => {
  await A.get(`/kalender/hendelse/${ids.ev}`);
  const n = app.sent.length;
  await A.post(`/kalender/hendelse/${ids.ev}/slett`, { notify: '1' });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM calendar_events').get().n, 0);
  assert.equal(app.sent.length, n + 1);
  assert.match(app.sent.at(-1).subject, /Avlyst – Dugnad på banen/);
});
