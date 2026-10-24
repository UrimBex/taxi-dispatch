/* Keeps the phone's screen on while a driver is online. A web page loses GPS the moment the screen locks, so for a
   driver with the phone on the dashboard, "screen stays on while the app is open" is what keeps their location live.
   The browser drops the lock whenever the page is hidden (switching apps, locking), so it's re-taken as soon as the
   page is visible again. Not supported everywhere (older iPhones) — RO.awake.supported tells the driver UI. */
(function (RO) {
  'use strict';
  const supported = 'wakeLock' in navigator;
  let sentinel = null, wanted = false;

  async function acquire() {
    if (!supported || !wanted || sentinel || document.visibilityState !== 'visible') return;
    try {
      const s = await navigator.wakeLock.request('screen');
      sentinel = s;
      s.addEventListener('release', () => { if (sentinel === s) sentinel = null; });
    } catch (e) { sentinel = null; } // refused (battery saver, not focused…) — tried again on the next visibility change
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') acquire(); });
  // Some browsers only grant the lock after a tap — e.g. when the app reopens already online, with no tap yet to ask on.
  document.addEventListener('pointerdown', () => { if (wanted && !sentinel) acquire(); }, { passive: true });

  RO.awake = {
    supported,
    hold() { wanted = true; return acquire(); },
    release() { wanted = false; const s = sentinel; sentinel = null; if (s) s.release().catch(() => { }); },
    active: () => !!sentinel
  };
})(window.RO = window.RO || {});
