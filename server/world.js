// Loads the existing simulation core (public/js/{roads,city,store,engine}.js)
// UNCHANGED into an isolated sandbox per company, and runs it here on the
// server instead of in the browser. Those four files were already written
// as plain functions closing over an `RO` object passed in by their caller
// (`(function (RO) {...})(window.RO)`) with zero DOM or browser-API
// dependencies — built that way originally so the road-data build tool
// could reuse city.js under Node — which turns out to be exactly what's
// needed to host the whole engine here: give each company its own empty
// `RO` object in place of `window`, and it runs standalone, unmodified.
//
// One World per Company, kept in memory and ticked on an interval — this
// is what makes the dispatch, drivers, bookings, calls and alerts a single
// shared, live system that every connected client (rider, driver, ops)
// sees the same copy of, instead of each browser simulating its own.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { prisma } = require('./lib/db');
const { decryptField, encryptField } = require('./lib/crypto');
const push = require('./lib/push');

const GPS_STALE_MS = 30000; // a driver's phone that has sent no fix for this long is treated as having lost its location

const PUBLIC_JS = path.join(__dirname, '..', 'public', 'js');
const SOURCE_FILES = ['roads.js', 'city.js', 'store.js', 'engine.js'];
const sources = SOURCE_FILES.map(f => ({ name: f, code: fs.readFileSync(path.join(PUBLIC_JS, f), 'utf8') }));

/** Evaluates the four core files against a fresh sandbox `window`, returning its `RO`. */
function loadSandboxRO() {
  const sandbox = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const { name, code } of sources) {
    try { vm.runInContext(code, sandbox, { filename: name }); }
    catch (err) { throw new Error(`Failed loading ${name} into the server-side simulation sandbox: ${err.message}`); }
  }
  return sandbox.RO;
}

const worlds = new Map(); // companyId -> World

class World {
  constructor(companyId, company) {
    this.companyId = companyId;
    this.company = company;
    this.listeners = new Set(); // broadcast callbacks, wired up by ws.js
    this.smsListeners = new Set();
    this.msgListeners = new Set();
    this.completedListeners = new Set();
    // WebRTC signaling relay for real driver<->ops audio (see ws.js) — the server never looks inside these
    // messages (SDP/ICE payloads), it just forwards them to the right socket(s).
    this.rtcListeners = new Set();
    this._flushScheduled = false;

    this.RO = loadSandboxRO();
    // No human-controlled driver until a DriverSlot binds one (see
    // bindDriverSlots) — every seat starts on autopilot, same as an
    // ordinary reset.
    this.RO.HUMAN_DRIVER = '';
    this.RO.fleetSize = company.fleetSize || 14; // seats in this company's fleet — newState() (also after a reset) builds this many
    this.RO.state = this.RO.newState();
    this.state = this.RO.state;
    this.E = this.RO.E;

    this.RO.bus.on('tick', () => this._scheduleBroadcast());
    this.RO.bus.on('change', () => this._scheduleBroadcast());
    this.RO.bus.on('alert', () => this._scheduleBroadcast());
    this.RO.bus.on('voip', () => this._scheduleBroadcast());
    this.RO.bus.on('reset', () => {
      this.state = this.RO.state; this.E = this.RO.E;
      this.loadAccounts().catch(err => console.error('[world] re-applying fleet/accounts after reset failed:', err));
    });
    this.RO.bus.on('sms', m => this.smsListeners.forEach(fn => fn(m)));
    // { driverId, text }: delivered to that driver's open sockets (ws.js) and, if they have the app closed or in the
    // background, as a push notification. An offer additionally pings the phone the moment it is made.
    this.RO.bus.on('driver-msg', m => { this.msgListeners.forEach(fn => fn(m)); this._pushToDriver(m.driverId, { kind: 'msg', tag: 'msg', title: 'Taxi Ardi', body: m.text }, 120); });
    this.RO.bus.on('offer', o => this._pushToDriver(o.driverId, { kind: 'offer', tag: 'offer', title: 'New trip request', body: `${o.pickup} → ${o.dropoff} · ${Math.max(1, Math.round(o.etaMin))} min to pickup` }, Math.max(5, Math.round((o.expiresAt - Date.now()) / 1000))));
    this.RO.bus.on('completed', ({ driverId, bid }) => {
      this._archiveTrip(bid).catch(err => console.error('[world] archive trip failed:', err));
      this.completedListeners.forEach(fn => fn({ driverId, bid }));
    });

    let last = Date.now(), lastGpsCheck = Date.now();
    this._interval = setInterval(() => {
      const t = Date.now(), dt = Math.min(1, (t - last) / 1000);
      last = t;
      this.E.tick(dt);
      // A vehicle whose phone was sending real location fixes and then went quiet (screen locked, app backgrounded,
      // signal or permission lost) is marked "location lost": frozen where it was last seen, skipped for new offers,
      // and ops is alerted (engine.js gpsLost). It recovers by itself when fixes resume. Checked every few seconds.
      if (t - lastGpsCheck > 5000) {
        lastGpsCheck = t;
        for (const d of this.state.drivers) if (d.online && d.gpsAt && !d.gpsStale && t - d.gpsAt > GPS_STALE_MS) this.E.gpsLost(d);
      }
    }, 200);
  }

  /** Push notification to whoever is signed in as this driver (no-op if they have no subscribed device). */
  _pushToDriver(driverId, payload, ttl) {
    const d = this.state.drivers.find(x => x.id === driverId);
    if (d && d.human && d.userId) push.notifyUser(d.userId, payload, { ttl }).catch(() => { });
  }

  _scheduleBroadcast() {
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    setImmediate(() => { this._flushScheduled = false; this.listeners.forEach(fn => fn(this.state)); });
  }

  async _archiveTrip(bid) {
    const b = this.E.bk(bid);
    if (!b) return;
    // customerId is left unset here (a phoneHash lookup would find it, but
    // archival only needs the phone/name shown on the record, not the
    // live link) — customerPhone is what invoice/history screens read.
    await prisma.trip.create({
      data: {
        companyId: this.companyId, bookingRef: b.id,
        customerPhone: b.phone ? encryptField(b.phone) : null, customerName: b.name || null,
        driverName: (this.state.drivers.find(d => d.id === b.driverId) || {}).name || null,
        pickup: b.pickup.label, dropoff: b.dropoff.label, vehicle: b.vehicle, payment: b.payment, source: b.source,
        fare: b.fare, distanceKm: b.tripKm || null, status: 'completed', completedAt: new Date()
      }
    }).catch(err => console.error('[world] Trip.create failed:', err));
  }

  /** Applies each company's customised fleet roster (name/vehicle/model + bound driver login) and loads its
      registered CLIENTs + trip history into the live state. Re-run after a reset too, not just at creation —
      RO.newState() rebuilds the roster from the built-in demo defaults, so any customisation has to be re-applied. */
  async loadAccounts() {
    const [slots, clients] = await Promise.all([
      prisma.driverSlot.findMany({ where: { companyId: this.companyId }, include: { user: true } }), // every customised seat, not just ones with a login
      prisma.user.findMany({ where: { companyId: this.companyId, role: 'CLIENT' } })
    ]);
    for (const slot of slots) {
      const d = this.state.drivers[slot.slot];
      if (!d) continue;
      if (slot.name) d.name = slot.name;
      if (slot.vehicleType) d.vehicle = slot.vehicleType;
      if (slot.model) d.model = slot.model;
      if (slot.userId) { d.human = true; d.userId = slot.userId; }
    }
    // Defensive: every seat already starts offline (see store.js) and can only go online once a real driver
    // signs in and toggles on, which requires a bound login — so this is belt-and-suspenders, not the only
    // thing keeping an unassigned seat quiet.
    const usedSlots = new Set(slots.filter(s => s.name || s.userId).map(s => s.slot));
    if (usedSlots.size > 0) this.state.drivers.forEach((d, i) => { if (!usedSlots.has(i)) d.online = false; });
    for (const u of clients) {
      if (!u.phone) continue;
      const phone = decryptField(u.phone);
      const trips = await prisma.trip.findMany({ where: { companyId: this.companyId, customerId: u.id }, orderBy: { completedAt: 'desc' }, take: 20 }).catch(() => []);
      this.state.customers[phone] = {
        phone, name: u.name, favorites: JSON.parse(u.favorites || '[]'),
        trips: trips.map(t => ({ id: t.bookingRef, at: 0, pickup: { label: t.pickup }, dropoff: { label: t.dropoff }, fare: t.fare, vehicle: t.vehicle }))
      };
    }
  }

  /** Called right after a brand-new rider verifies their code, so a booking placed the same session works without a full reload. */
  ensureClient(phone, name) {
    if (!this.state.customers[phone]) this.state.customers[phone] = { phone, name, favorites: [], trips: [] };
    return this.state.customers[phone];
  }

  driverForUser(userId) { return this.state.drivers.find(d => d.userId === userId) || null; }

  destroy() { clearInterval(this._interval); }
}

async function getWorld(companyId) {
  let world = worlds.get(companyId);
  if (world) return world;
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return null;
  world = new World(companyId, company);
  worlds.set(companyId, world);
  await world.loadAccounts();
  return world;
}

module.exports = { getWorld, worlds };
