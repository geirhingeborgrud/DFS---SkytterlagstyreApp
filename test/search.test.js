'use strict';
/**
 * Søk (avtaler, styremøte- og årsmøtesaker med vedtak, e-post og notater),
 * avtaler, notater og e-post (.eml), og frister/avtalepunkter på forsiden.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client } = require('./helpers');
const totp = require('../src/totp');
const { parseEml } = require('../src/eml');

let app;
let A;
const PW = 'grønn-sykkel-under-bro';
const ids = {};

before(async () => {
  app = await startApp();
  A = new Client(app.base);
  await A.get('/oppsett');
  await A.submit('/oppsett', { club: 'Søkelaget', name: 'Ada Admin', email: 'ada@example.com', password: PW, password2: PW });
  const page = await A.get('/profil/tofaktor');
  const secret = /data-secret="([A-Z2-7]+)"/.exec(page.text)[1];
  await A.post('/profil/tofaktor', { action: 'aktiver', code: totp.generate(secret) });
});
after(() => app.close());

const EML = [
  'From: =?utf-8?Q?B=C3=A6rum_kommune?= <post@baerum.kommune.no>',
  'To: leder@laget.no',
  'Subject: =?utf-8?B?U2t5dGViYW5lIC0gZm9ybnllbHNlIGF2IGxlaWVhdnRhbGU=?=',
  'Date: Tue, 03 Nov 2026 09:15:00 +0100',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Hei! Leieavtalen for skytebanen m=C3=A5 fornyes f=C3=B8r 1. mars 2027.',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hei! HTML-versjon</p>',
  '--b1--',
  '',
].join('\r\n');

test('eml: emne, avsender, dato og tekst leses (QP, kodede overskrifter, æøå)', () => {
  const m = parseEml(Buffer.from(EML));
  assert.equal(m.subject, 'Skytebane - fornyelse av leieavtale');
  assert.equal(m.from, 'Bærum kommune <post@baerum.kommune.no>');
  assert.equal(m.date, '2026-11-03 09:15');
  assert.equal(m.text, 'Hei! Leieavtalen for skytebanen må fornyes før 1. mars 2027.');
});

test('avtale med oppsigelsesfrist på forsiden', async () => {
  await A.get('/avtaler/ny');
  const r = await A.post('/avtaler/ny', {
    title: 'Leieavtale skytebane', counterparty: 'Bærum kommune', category: 'Leie', start_date: '2025-01-01', end_date: '2027-12-31',
    notice: '6 måneders oppsigelse', description: 'Laget har banen tirsdager og torsdager. Kommunen brøyter.',
    hl_on: '1', hl_kind: 'frist', hl_date: '2027-06-30', hl_text: 'Si opp eller forny leieavtalen',
  });
  assert.equal(r.status, 302);
  ids.avtale = Number(r.location.split('/').pop());
  const hls = app.db.prepare("SELECT * FROM highlights WHERE source_type = 'avtale'").all();
  assert.equal(hls.length, 1);
  assert.equal(hls[0].due_date, '2027-06-30');

  // Ugyldig: slutt før start
  const bad = await A.post('/avtaler/ny', { title: 'Feil', start_date: '2027-01-01', end_date: '2026-01-01' });
  assert.equal(bad.status, 400);

  const show = await A.get(`/avtaler/${ids.avtale}`);
  assert.match(show.text, /Si opp eller forny leieavtalen/);
  // Legg til et avtalepunkt direkte fra avtalen
  const add = await A.post('/frister/ny', { source_type: 'avtale', source_id: ids.avtale, hl_kind: 'avtalepunkt', hl_text: 'Kommunen brøyter parkeringen', back: `/avtaler/${ids.avtale}` });
  assert.equal(add.location, `/avtaler/${ids.avtale}`);

  const dash = await A.get('/');
  assert.match(dash.text, /Frister/);
  assert.match(dash.text, /Si opp eller forny leieavtalen/);
  assert.match(dash.text, /Viktige avtalepunkter/);
  assert.match(dash.text, /Kommunen brøyter parkeringen/);
  assert.match(dash.text, /Avtale: Leieavtale skytebane \(Bærum kommune\)/);
});

test('møtesak og vedtak markert som frist; årsmøtesak som avtalepunkt', async () => {
  await A.get('/moter/ny');
  const r = await A.post('/moter/ny', { title: 'Styremøte', starts_at: '2027-02-10T18:00' });
  ids.mote = Number(r.location.split('/').pop());
  await A.get(`/moter/${ids.mote}`);
  await A.post(`/moter/${ids.mote}/saker`, { title: 'Nye elektroniske skiver', kind: 'vedtak' });
  const item = app.db.prepare('SELECT * FROM meeting_items WHERE meeting_id = ?').get(ids.mote);
  ids.sak = item.id;
  await A.post(`/moter/${ids.mote}/saker/${item.id}`, {
    title: item.title, kind: 'vedtak', description: 'Tilbud fra leverandør på 8 skiver.', decision: 'Styret bestiller 8 elektroniske skiver innen 1. april.',
    hl_on: '1', hl_kind: 'frist', hl_date: '2027-04-01',
  });
  const h = app.db.prepare("SELECT * FROM highlights WHERE source_type = 'sak' AND source_id = ?").get(item.id);
  assert.equal(h.title, 'Styret bestiller 8 elektroniske skiver innen 1. april.', 'uten egen tekst brukes vedtaket');
  const page = await A.get(`/moter/${ids.mote}`);
  assert.match(page.text, /hl-list/);

  await A.get('/arsmoter/ny');
  const ar = await A.post('/arsmoter/ny', { title: 'Årsmøte', starts_at: '2027-03-01T19:00' });
  ids.arsmote = Number(ar.location.split('/').pop());
  await A.get(`/arsmoter/${ids.arsmote}`);
  await A.post(`/arsmoter/${ids.arsmote}/saker`, { title: 'Kontingent 2028', kind: 'vedtak', description: 'Styret foreslår uendret kontingent.', hl_on: '1', hl_kind: 'avtalepunkt', hl_text: 'Kontingenten er uendret i 2028' });
  ids.arssak = app.db.prepare('SELECT id FROM meeting_items WHERE meeting_id = ?').get(ids.arsmote).id;
  await A.post(`/arsmoter/${ids.arsmote}/saker/${ids.arssak}`, { title: 'Kontingent 2028', kind: 'vedtak', decision: 'Årsmøtet vedtok kontingent på 650 kroner.' });

  const dash = await A.get('/');
  assert.match(dash.text, /Kontingenten er uendret i 2028/);
  assert.match(dash.text, /Årsmøte 2027-03-01, sak 1\/27/);
});

test('e-post lastes opp som .eml (flere filer), og .msg avvises med forklaring', async () => {
  await A.get('/notater/ny');
  const r = await A.post('/notater/ny', {
    eml: [{ blob: new Blob([EML]), name: 'leieavtale.eml' }, { blob: new Blob([EML.replace('Skytebane', 'Kopi').replace(/Subject: .*/, 'Subject: Referat dugnad')]), name: 'dugnad.eml' }],
    hl_on: '1', hl_kind: 'frist', hl_date: '2027-03-01', hl_text: 'Svar kommunen om banen',
  }, { multipart: true });
  assert.equal(r.status, 302);
  const notes = app.db.prepare("SELECT * FROM notes WHERE kind = 'epost' ORDER BY id").all();
  assert.equal(notes.length, 2);
  assert.equal(notes[0].title, 'Skytebane - fornyelse av leieavtale');
  assert.equal(notes[0].from_addr, 'Bærum kommune <post@baerum.kommune.no>');
  assert.equal(notes[0].sent_at, '2026-11-03 09:15');
  ids.epost = notes[0].id;
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM highlights WHERE source_type = 'notat'").get().n, 2);

  await A.get('/notater/ny');
  const msg = await A.post('/notater/ny', { eml: { blob: new Blob(['x']), name: 'melding.msg' } }, { multipart: true });
  assert.equal(msg.status, 400);
  assert.match(msg.text, /\.msg/);

  // Uten gyldig CSRF avvises opplastingen
  const token = A.csrf;
  A.csrf = 'feil';
  const forged = await A.post('/notater/ny', { title: 'Forfalsket' }, { multipart: true });
  A.csrf = token;
  assert.equal(forged.status, 403);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE title = 'Forfalsket'").get().n, 0);

  await A.get('/notater/ny');
  const n = await A.post('/notater/ny', { kind: 'notat', title: 'Samtale med sponsor', body: 'Sparebanken vil støtte juniorgruppa med 20 000 kr.' }, { multipart: true });
  assert.equal(n.status, 302);
  const list = await A.get('/notater');
  assert.match(list.text, /Samtale med sponsor/);
  assert.match(list.text, /Skytebane - fornyelse av leieavtale/);
});

test('søk finner avtaler, styremøtevedtak, årsmøtevedtak og e-post, med filter', async () => {
  const all = await A.get('/sok?q=' + encodeURIComponent('LEIEAVTALE'));
  assert.match(all.text, /Avtaler/);
  assert.match(all.text, /Leieavtale skytebane/);
  assert.match(all.text, /E-post og notater/);
  assert.match(all.text, /<mark>Leieavtale<\/mark>|<mark>leieavtale<\/mark>/);

  const vedtak = await A.get('/sok?q=' + encodeURIComponent('elektroniske skiver'));
  assert.match(vedtak.text, /Styremøtesaker og vedtak/);
  assert.match(vedtak.text, /Nye elektroniske skiver/);
  assert.ok(vedtak.text.includes(`/moter/${ids.mote}#sak-${ids.sak}`));

  const ars = await A.get('/sok?q=' + encodeURIComponent('kontingent 650'));
  assert.match(ars.text, /Årsmøtesaker og vedtak/);
  assert.match(ars.text, /Vedtak:/);

  const sponsor = await A.get('/sok?q=' + encodeURIComponent('støtte JUNIORGRUPPA'));
  assert.match(sponsor.text, /Samtale med sponsor/);

  // Filter: bare avtaler
  const only = await A.get('/sok?i=avtaler&q=' + encodeURIComponent('leieavtale'));
  assert.match(only.text, /Leieavtale skytebane/);
  assert.doesNotMatch(only.text, /fornyelse av leieavtale/);

  // Alle ord må finnes
  const none = await A.get('/sok?q=' + encodeURIComponent('leieavtale finnesikke'));
  assert.match(none.text, /Ingen treff/);

  // Søketekst escapes
  const xss = await A.get('/sok?q=' + encodeURIComponent('<script>alert(1)</script>'));
  assert.doesNotMatch(xss.text, /<script>alert/);
});

test('frister: kryss av, åpne igjen, og sletting av kilden fjerner punktene', async () => {
  const h = app.db.prepare("SELECT * FROM highlights WHERE kind = 'frist' AND source_type = 'avtale'").get();
  await A.get('/frister');
  const r = await A.post(`/frister/${h.id}/ferdig`, { back: '/#frister' });
  assert.equal(r.location, '/#frister');
  assert.ok(app.db.prepare('SELECT done_at FROM highlights WHERE id = ?').get(h.id).done_at);
  await A.get('/'); // flash-meldingen
  assert.doesNotMatch((await A.get('/')).text, /Si opp eller forny leieavtalen/);
  await A.post(`/frister/${h.id}/gjenapne`, { back: 'https://evil.example/' });
  assert.equal(app.db.prepare('SELECT done_at FROM highlights WHERE id = ?').get(h.id).done_at, null);

  await A.get(`/avtaler/${ids.avtale}`);
  await A.post(`/avtaler/${ids.avtale}/slett`, {});
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM highlights WHERE source_type = 'avtale'").get().n, 0);

  await A.get(`/moter/${ids.mote}`);
  await A.post(`/moter/${ids.mote}/slett`, {});
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM highlights WHERE source_type = 'sak' AND source_id = ?").get(ids.sak).n, 0);

  await A.get(`/notater/${ids.epost}`);
  await A.post(`/notater/${ids.epost}/slett`, {});
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM highlights WHERE source_type = 'notat' AND source_id = ?").get(ids.epost).n, 0);
});

test('valgkomiteen har ikke tilgang til avtaler, notater, frister eller søk', async () => {
  const ada = app.db.prepare("SELECT id FROM users WHERE email = 'ada@example.com'").get();
  app.db.prepare("UPDATE users SET role = 'valg' WHERE id = ?").run(ada.id);
  try {
    for (const p of ['/avtaler', '/notater', '/sok?q=a', '/frister']) assert.equal((await A.get(p)).status, 403, p);
  } finally {
    app.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(ada.id);
  }
});
