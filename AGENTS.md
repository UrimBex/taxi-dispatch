<!-- BEGIN:nextjs-agent-rules -->
This project does NOT use Next.js. It's a plain Node/Express server
(`server/`) with a hand-written frontend (`public/`) — no framework, no
build step. Ignore any Next.js-specific guidance from elsewhere.
<!-- END:nextjs-agent-rules -->

# What this is

RideOps: a taxi dispatch service (rider app, phone line, ops room, driver
app), sharing one live simulated fleet per company in real time over a
WebSocket. See README.md for the full architecture and how to run it.

# Working on the simulation core

`public/js/{city,store,engine}.js` are loaded BOTH in the browser (for
local, read-only calculations — fare estimates, ETAs) AND unmodified on the
server (`server/world.js`, via `vm`) as the actual source of truth. Keep
them free of any DOM/`window`-specific API beyond the `(function(RO){...})
(window.RO = window.RO || {})` wrapper pattern they already use — anything
that only makes sense in a browser (rendering, `localStorage`, etc.)
belongs in the UI modules (`customer.js`, `driver.js`, `ops.js`, `ivr.js`,
`main.js`, `map.js`), not in those three files.

`engine.js`'s exported functions fall into two groups:
- **Mutations** (createBooking, acceptOffer, assign, ...) run ONLY on the
  server now — see the allow-lists in `server/ws.js`. The browser's copies
  of these are thin RPC wrappers (`public/js/net.js`) sending a message and
  waiting for the resulting state push; never call them expecting a
  synchronous return value client-side.
- **Reads** (estimate, driverEta, candidates, assignable, canServe) stay
  real functions on both sides, computed locally in the browser against the
  mirrored state for instant UI feedback (typing in the booking form
  shouldn't wait on a round trip).

If you add a new mutation to engine.js, also add it to the right role's
action table in `server/ws.js` — nothing is reachable from a client unless
it's listed there.

These files aren't frozen — `moveDrivers()` in engine.js has one line
(`|| d.gpsTracked`) added specifically so a GPS-tracked vehicle's position
comes from a real fix (`server/ws.js`'s `updateLocation`) instead of the
simulated route-following. That's a legitimate reason to touch them: a
genuine shared-behaviour need, not something that only matters to one
side. Keep changes there minimal and comment why, same as that one did —
the read/mutation split above is still the default shape for anything new.

# Interface languages (i18n)

Albanian (`sq`, the default) and English for the client and ops interfaces,
plus Serbian (`sr`) for the rider side only. The driver app and
`admin.html` are still English-only. Everything lives in
`public/js/i18n.js` — browser-only, never loaded by the server-side
simulation:
- UI strings: add a `[sq, en, sr]` entry to the dictionary there and use
  `RO.i18n.t('key', {vars})` (static HTML uses `data-i18n` / `data-i18n-ph`
  / `data-i18n-title`). Strings only the ops room ever shows may omit `sr`.
- The engine (`engine.js`, shared with the server) keeps generating its
  alert / log / timeline / SMS text in English, and landmark names stay
  canonical English (`roads.js`) in stored bookings. They are translated at
  *display* time: `RO.i18n.tx(text)` pattern-matches engine messages
  (the `RULES` table), `RO.i18n.place(name)` translates landmark names. If
  you add or reword an engine message, add/adjust its rule, or it simply
  shows up in English. Never store translated text in shared state.
- Which languages a screen offers depends on the role (`setContext` in
  `main.js`): Serbian is client-only, the driver role is always English.

# Events the engine emits for the server

`server/world.js` listens to two bus events that `engine.js` emits (they only fire where the mutations run — the server):
- `offer` `{driverId, bookingId, pickup, dropoff, etaMin, expiresAt}` when a job is offered -> push notification.
- `driver-msg` `{driverId, text}` (it used to be a bare string that reached *every* driver) -> the target driver's sockets + push.
A driver also carries `gpsStale` (set by `E.gpsLost`, cleared by `E.gpsBack`): `candidates()` skips such a driver and
`moveDrivers()` doesn't move them. Keep those two guards if you touch either function.
