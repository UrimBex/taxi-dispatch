// Web Push to a driver's phone/browser — the "you have a trip request" alert that arrives even when the app is
// closed or the screen is locked. Standard Web Push (no app store, no Firebase account): the browser hands the app
// a subscription pointing at its own vendor's push service; we sign each message with our VAPID key pair and POST it
// there. Needs VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in .env (generate with `npm run push:keys`); without them this is
// switched off and everything else keeps working.
'use strict';
const webpush = require('web-push');
const { prisma } = require('./db');

let send = webpush.sendNotification;
let ready = false;

const configured = () => !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
const publicKey = () => (ready ? process.env.VAPID_PUBLIC_KEY : null);

// Contact URL/e-mail the push services may use to reach whoever runs this server about a misbehaving sender.
function subject() {
  if (process.env.VAPID_SUBJECT) return process.env.VAPID_SUBJECT;
  const url = process.env.APP_URL || '';
  return /^https:\/\/(?!localhost)/.test(url) ? url : 'mailto:admin@example.com';
}

function init() {
  if (!configured()) { console.log('[push] job-offer notifications are OFF — VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not set in .env (see the README).'); return false; }
  try { webpush.setVapidDetails(subject(), process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY); ready = true; }
  catch (err) { console.error('[push] job-offer notifications are OFF — the VAPID keys in .env are not valid:', err.message); }
  return ready;
}

// Only the real browser push services are ever contacted: the subscription address comes from the client, and
// this server POSTs to it, so an unrestricted address would let a signed-in driver aim the server at anything.
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 2000 || !sub.keys) return false;
  let u; try { u = new URL(sub.endpoint); } catch (e) { return false; }
  const b64 = v => typeof v === 'string' && v.length > 8 && v.length < 200 && /^[A-Za-z0-9_-]+={0,2}$/.test(v);
  return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname) && b64(sub.keys.p256dh) && b64(sub.keys.auth);
}

/** Notifies every device registered to `userId`. Never throws; a dead subscription (404/410) is removed. */
async function notifyUser(userId, payload, { ttl = 60, urgency = 'high' } = {}) {
  if (!ready || !userId) return;
  const subs = await prisma.pushSubscription.findMany({ where: { userId } }).catch(() => []);
  await Promise.all(subs.map(async s => {
    try {
      // TTL = how long the push service may hold it if the phone is unreachable: an expired job offer is worthless.
      await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: ttl, urgency, timeout: 8000 });
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) await prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => { });
      else console.error('[push] send failed:', err.statusCode || err.message);
    }
  }));
}

module.exports = { init, configured, publicKey, validSubscription, notifyUser, _useForTest: (fn) => { send = fn; ready = true; } };
