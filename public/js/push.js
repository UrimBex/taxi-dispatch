/* Browser side of driver job notifications (the server half is server/lib/push.js + server/routes/push.js).
   status() -> what to show the driver:
     'on'            alerts are set up on this device
     'off'           available, not turned on yet  (enable() — must be called from a tap: browsers require it)
     'blocked'       the driver denied notifications in the browser/phone settings
     'needs-install' iPhone/iPad: Safari only allows push for an app added to the Home Screen first
     'unsupported'   this browser can't do push at all
     'unconfigured'  the server has no VAPID keys (alerts switched off) */
(function (RO) {
  'use strict';
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let keyPromise = null;
  const publicKey = () => keyPromise || (keyPromise = fetch('/api/push/key', { credentials: 'same-origin' }).then(r => r.json()).then(j => j.publicKey || null).catch(() => null));
  const toBytes = b64 => { const raw = atob((b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
  const post = (url, body) => fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const changed = () => RO.bus.emit('push');

  async function status() {
    if (!supported()) return isIOS && !standalone() ? 'needs-install' : 'unsupported';
    if (!(await publicKey())) return 'unconfigured';
    if (Notification.permission === 'denied') return 'blocked';
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    return sub && Notification.permission === 'granted' ? 'on' : 'off';
  }

  // Makes sure this device has a push subscription made with the server's CURRENT key and tells the server that it
  // belongs to whoever is signed in now (a phone passed to another driver re-binds here).
  async function subscribe() {
    const key = await publicKey(), want = toBytes(key), reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub) { // made with an older key (the server's pair was regenerated)? start over
      const cur = sub.options && sub.options.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
      if (!cur || cur.length !== want.length || cur.some((v, i) => v !== want[i])) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    const r = await post('/api/push/subscribe', { subscription: sub.toJSON() });
    if (!r.ok) throw new Error('The server refused the notification subscription.');
  }

  /** Call from a tap. Asks for permission, then subscribes. Resolves to the new status. */
  async function enable() {
    const perm = await Notification.requestPermission(); // first thing, synchronously in the tap — Safari requires that
    if (perm === 'granted') { try { await subscribe(); } catch (e) { console.error('[push]', e); } }
    changed();
    return status();
  }

  /** At driver sign-in: if they already allowed notifications on this phone, (re)bind the subscription to this login. */
  async function autoResume() {
    try { if (supported() && Notification.permission === 'granted' && await publicKey()) await subscribe(); } catch (e) { console.error('[push]', e); }
    changed();
  }

  /** At sign-out: this phone stops alerting the driver who just left. localOnly = the session is already someone else's. */
  async function release(localOnly) {
    try {
      const reg = supported() && await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) { if (!localOnly) await post('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
    } catch (e) { /* best effort — a dead subscription is cleaned up server-side the next time a push to it fails */ }
    changed();
  }

  // The driver opening the app is looking at the live offer — old banners would only confuse.
  async function closeNotifications() {
    try { const reg = await navigator.serviceWorker.getRegistration(); (reg ? await reg.getNotifications() : []).forEach(n => n.close()); } catch (e) { }
  }

  RO.push = { status, enable, autoResume, release, closeNotifications };
})(window.RO);
