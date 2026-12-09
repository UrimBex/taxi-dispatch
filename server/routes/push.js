// Web Push registration for drivers (see server/lib/push.js). The browser asks /key for the server's public VAPID
// key, subscribes with it, and posts the resulting subscription here; sign-out removes it again so a phone that is
// handed to another driver never keeps alerting the previous one.
'use strict';
const express = require('express');
const { prisma } = require('../lib/db');
const push = require('../lib/push');

const router = require('../lib/asyncRoutes').wrapRouter(express.Router()); // errors from async handlers reach the error middleware instead of crashing the server
const MAX_DEVICES_PER_USER = 5;

const needDriver = (req, res, next) => (req.user && req.user.role === 'DRIVER' ? next() : res.status(401).json({ error: 'Not signed in.' }));

router.get('/key', (req, res) => res.json({ publicKey: push.publicKey() }));

router.post('/subscribe', needDriver, async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!push.publicKey()) return res.status(503).json({ error: 'Notifications are not enabled on this server.' });
  if (!push.validSubscription(sub)) return res.status(400).json({ error: 'Invalid subscription.' });
  // endpoint is unique per device: if another driver used this phone before, the row simply moves to this login.
  await prisma.pushSubscription.upsert({
    where: { endpoint: sub.endpoint },
    update: { userId: req.user.id, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    create: { userId: req.user.id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth }
  });
  const mine = await prisma.pushSubscription.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' } });
  if (mine.length > MAX_DEVICES_PER_USER) await prisma.pushSubscription.deleteMany({ where: { id: { in: mine.slice(MAX_DEVICES_PER_USER).map(s => s.id) } } });
  res.json({ ok: true });
});

router.post('/unsubscribe', needDriver, async (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint === 'string') await prisma.pushSubscription.deleteMany({ where: { endpoint, userId: req.user.id } });
  res.json({ ok: true });
});

module.exports = router;
