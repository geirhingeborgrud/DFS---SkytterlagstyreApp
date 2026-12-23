'use strict';
const express = require('express');
const { requireLogin } = require('../auth');
const { int } = require('../helpers');
const n = require('../notifications');

const router = express.Router();
router.use(requireLogin);

router.get('/', (req, res) => {
  const items = n.list(req.ctx.db, req.user.id, { limit: 200 });
  res.render('notifications', { title: 'Varslinger', items });
});

/**
 * Brukes av iOS-appen for å få en nøkkel til appmerket (antall uleste).
 * Krever egen header, så andre nettsteder ikke kan be om en nøkkel på dine vegne.
 */
router.get('/app-nokkel', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.get('x-styreappen') !== 'ios') return res.status(400).json({ error: 'Mangler header.' });
  const token = n.issueBadgeToken(req.ctx.db, req.user.id);
  const base = (req.ctx.baseUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.json({ url: `${base}/app/uleste/${req.ctx.org.id}/${token}`, unread: n.unreadCount(req.ctx.db, req.user.id) });
});

/** Åpner varselet: merker det som lest og går til kommentaren. */
router.get('/:id', (req, res) => {
  const { db } = req.ctx;
  if (!/^\d+$/.test(req.params.id)) return res.redirect('/varsler');
  const item = n.get(db, req.user.id, int(req.params.id));
  if (!item) return res.redirect('/varsler');
  n.markRead(db, req.user.id, item.id);
  if (item.case_id) return res.redirect(`/meldinger/sak/${item.case_id}`);
  if (!item.task_id) return res.redirect('/varsler');
  res.redirect(`/oppgaver/${item.task_id}${item.comment_id ? '#kommentar-' + item.comment_id : ''}`);
});

router.post('/les-alle', (req, res) => {
  n.markAllRead(req.ctx.db, req.user.id);
  req.flash('ok', 'Alle varsler er merket som lest.');
  res.redirect('/varsler');
});

module.exports = router;
