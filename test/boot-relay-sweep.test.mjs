/**
 * The strict-network cases, run against the page's own boot check, cut out of play.html and driven in a
 * vm with a scripted network. A blocked relay fails the socket the way a filtered DNS or a refused
 * WebSocket upgrade does; an allowed relay answers the wisp CONNECT and the TLS hello with a real
 * ServerHello from login.microsoftonline.com.
 *
 * The cases:
 *   - a network that allows exactly one relay out of the launcher's whole list still signs in, wherever
 *     that relay sits (the first sweep stopped after four candidates and missed it);
 *   - a relay whose socket opens but whose handshake fails is not accepted;
 *   - a network that blocks every relay switches to nothing and says what that means;
 *   - a healthy relay is kept, and it is the only relay touched;
 *   - a signed-in player keeps the relay in use without a handshake, because a join needs traffic;
 *   - a miss the launcher just recorded is trusted, and one older than two minutes is swept again;
 *   - a relay that passed here before is reached in the first wave, not the ninth;
 *   - an offline device asks nothing and asks again when the link comes back;
 *   - a search says what it is doing, and takes the line down when it ends;
 *   - a slow link gives each relay longer, and the sweep budget grows with that timeout, so the tail
 *     of the list is still asked.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync("play.html", "utf8");
const from = html.indexOf('  var SIGNIN_READY = "wispcraft_signin_relay"');
const to = html.indexOf("  /* the panel is opened only after", from);
if (from < 0 || to < 0) throw new Error("could not extract the boot relay check");
const pageCode = html.slice(from, to);

const launcher = fs.readFileSync("index.html", "utf8");
const LIST = [...launcher.matchAll(/"(wss:\/\/[^"]+)"/g)]
  .map((m) => m[1])
  .filter((u, i, all) => all.indexOf(u) === i);

/* a minimal record header that tlsVerdict reads as a ServerHello */
const SERVER_HELLO = [22, 3, 3, 0, 0x30, 2, 0, 0, 0x2a, 3, 3, ...new Array(37).fill(7)];

const STATUS_ID = "wisp_relay_status";
const NO_RELAY = "wispcraft_no_relay";

/* `allow(url)` decides what the network does with a relay: "signin" completes the handshake, "open"
   opens the socket and then answers the CONNECT with a CLOSE, "blocked" refuses the socket */
function harness(allow, opts = {}) {
  const sockets = [];
  const state = { switched: [], notes: [], panel: [], status: [] };
  const listeners = { online: [] };
  const store = new Map(Object.entries(opts.storage || {}));
  const navigator = { onLine: opts.online !== false };
  /* the browser's link estimate: the launcher scales its probe budgets by it, and the page now does too */
  if (opts.rtt) navigator.connection = { rtt: opts.rtt, effectiveType: "3g" };
  /* the status line is one div the page adds and removes; the stub keeps it findable by id so a test
     can say both that it was drawn and that it was taken down */
  const boxes = new Map();
  const doc = {
    body: {
      appendChild(el) { el.parentNode = doc.body; boxes.set(el.id, el); },
      removeChild(el) { boxes.delete(el.id); el.parentNode = null; },
    },
    documentElement: { appendChild(el) { el.parentNode = doc.body; boxes.set(el.id, el); } },
    getElementById: (id) => boxes.get(id) || null,
    createElement: (tag) => {
      let text = "";
      const el = { tagName: String(tag).toUpperCase(), id: "", style: { cssText: "" }, parentNode: null };
      Object.defineProperty(el, "textContent", {
        get: () => text,
        set: (v) => { text = String(v); state.status.push(text); },
      });
      return el;
    },
  };
  class FakeWS {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      sockets.push(this.url);
      setTimeout(() => {
        if (allow(this.url) === "blocked") {
          if (this.onerror) this.onerror({});
          return;
        }
        this.readyState = 1;
        if (this.onopen) this.onopen();
      }, 2);
    }
    send(bytes) {
      if ([...bytes][0] !== 0x02) return;                  /* only the TLS hello is answered */
      setTimeout(() => {
        if (!this.onmessage) return;
        if (allow(this.url) === "signin") {
          const frame = [0x02, 1, 0, 0, 0, ...SERVER_HELLO];
          this.onmessage({ data: Uint8Array.from(frame).buffer });
        } else {
          this.onmessage({ data: Uint8Array.from([0x04, 1, 0, 0, 0]).buffer });
        }
      }, opts.answerAt || 2);
    }
    close() { this.readyState = 3; }
  }
  let live = opts.live || LIST[0];
  const ctx = {
    Promise, String, Number, Object, Array, JSON, Error, Uint8Array, Date, atob, console,
    /* the deadlines and the backoff are compressed so the suite stays quick, and they stay in order:
       a 4 s probe answers at 60 ms (a timer can be late under load, so it stays well clear of the
       network's 2 ms), the 25 s sweep budget at 1.2 s, the 800 ms backoff at 1 ms. `scale` divides
       every deadline by the same number instead, so a race between one timeout and one answer keeps
       its shape. */
    setTimeout: opts.scale
      ? (fn, ms) => setTimeout(fn, Math.max(1, Math.round(ms / opts.scale)))
      : (fn, ms) => setTimeout(fn, ms >= 20000 ? 1200 : ms >= 3000 ? 60 : 1),
    clearTimeout,
    document: doc,
    navigator,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    window: {
      WebSocket: FakeWS,
      wispcraftNote: (m) => state.notes.push(m),
      __wispCompat: { notice: (m) => state.panel.push(String(m)) },
      addEventListener: (name, fn) => {
        (listeners[name] || (listeners[name] = [])).push(fn);
      },
    },
    REACH_TTL: 10 * 60 * 1000,
    REACH_TRIES: 4,
    rawSocketCtor: () => FakeWS,
    relayInUse: () => live,
    relayHost: (u) => { try { return new URL(u).host; } catch (e) { return String(u); } },
    relayList: () => Promise.resolve(LIST),
    goodRelays: () => ({}),
    useRelay: (url) => {
      state.switched.push(url);
      live = url;
      return Promise.resolve({ ok: true, relay: url });
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${pageCode}\nglobalThis.__networkCheck = networkCheck; globalThis.__sweepTimeout = sweepTimeout;`, ctx);
  return {
    check: () => ctx.__networkCheck(),
    sockets,
    state,
    store,
    navigator,
    doc,
    live: () => live,
    /* the probe timeout the page chose for this link, in milliseconds */
    timeout: () => ctx.__sweepTimeout(),
    /* the browser's `online` event: the device is back on a network, and the page hears it */
    online: () => {
      navigator.onLine = true;
      for (const fn of listeners.online || []) fn();
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("a network that allows one relay out of the whole list still finds it", async () => {
  /* the strict case: everything filtered except one entry - here a relay far down the launcher's list */
  const allowed = LIST[37];
  const h = harness((url) => (url === allowed ? "signin" : "blocked"));
  const ok = await h.check();
  assert.equal(ok, true, "the client can sign in on this network");
  assert.deepEqual(h.state.switched, [allowed], "and it moved to the one relay the network allows");
  assert.equal(h.live(), allowed);
  assert.ok(h.sockets.length >= 38, `tried ${h.sockets.length} relays before giving up on the rest`);
  assert.match(h.state.notes[0], /cannot carry the sign-in from this network/);
  assert.match(h.state.notes[1], /so the client now uses /);
});

test("a relay that opens its socket but cannot complete the handshake is refused", async () => {
  /* this is the failure the player meets as "Add an account" with no device code: the socket opens, so
     a socket test would pass it, and no ServerHello ever comes back */
  const h = harness((url) => (url === LIST[0] ? "open" : "blocked"));
  const ok = await h.check();
  assert.equal(ok, false);
  assert.deepEqual(h.state.switched, []);
  assert.match(h.state.notes[0], /cannot carry the sign-in from this network/,
    `the relay in use is named: ${JSON.stringify(h.state.notes)}`);
  assert.match(h.state.notes[h.state.notes.length - 1], /no relay could carry the sign-in/);
});

test("a network that blocks every relay switches to nothing and says what that means", async () => {
  const h = harness(() => "blocked");
  const ok = await h.check();
  assert.equal(ok, false);
  assert.deepEqual(h.state.switched, [], "the stored relay is not replaced by a broken one");
  const last = h.state.notes[h.state.notes.length - 1];
  assert.match(last, /no relay could carry the sign-in/);
  assert.match(last, /hotspot/, "the player is told the one way round it");
  assert.equal(h.state.panel.length, 1, "and the same advice is put on the panel, not only in the log");
  assert.match(h.state.panel[0], /phone hotspot/, `panel: ${JSON.stringify(h.state.panel)}`);
  /* the relay in use is asked twice (the retry), then every other relay once */
  assert.equal(h.sockets.length, LIST.length + 1, `tried the whole list (${h.sockets.length} sockets for ${LIST.length} relays)`);
  assert.equal(h.store.get(NO_RELAY) !== undefined, true, "the miss is recorded for the page that comes next");
});

test("the whole list is swept, not the first 25 seconds of it", () => {
  /* nine waves of six at four seconds is 36 s: a flat 25 s budget ended the search in the tail */
  assert.match(pageCode,
    /Math\.max\(SWEEP_FLOOR, Math\.ceil\(total \/ SWEEP_WAVE\) \* \(timeout \+ 600\)\)/,
    "the budget covers one timeout per wave, so the last relay is asked");
  assert.match(pageCode, /var SWEEP_WAVE = 6, SWEEP_TIMEOUT = 4000, SWEEP_FLOOR = 25000, SWEEP_CAP = 15000;/);
  assert.match(pageCode, /var timeout = sweepTimeout\(\);\n    var deadline = Date\.now\(\) \+ Math\.max\(/,
    "and that timeout is this link's, so a longer probe keeps the same number of waves");
});

test("a slow link gets a longer probe timeout, and the sweep budget grows with it", async () => {
  /* At 400 ms the launcher gives a relay 12 s, not 4 s: the CONNECT and the TLS hello both wait on
     the link. The page kept a fixed 4 s whatever the link, so a good relay that needed six seconds was
     called dead. Here the clock is divided by 200 and the relay answers at 30 ms, which is after the
     old 20 ms timeout and before the link-aware 60 ms one. */
  const allowed = LIST[45];
  const h = harness((url) => (url === allowed ? "signin" : "blocked"), {
    rtt: 400, scale: 200, answerAt: 30,
  });
  assert.equal(await h.check(), true, "a relay that needs six seconds on a 400 ms link is not called dead");
  assert.deepEqual(h.state.switched, [allowed]);

  assert.equal(h.timeout(), 12000, "400 ms round trips get three times the 4 s, as in the launcher");
  assert.equal(harness(() => "blocked", { rtt: 50 }).timeout(), 4000, "a 50 ms link keeps the measured 4 s");
  assert.equal(harness(() => "blocked", { rtt: 2000 }).timeout(), 12000, "the scale stops at three");
  assert.equal(harness(() => "blocked", { rtt: 0 }).timeout(), 4000, "a zero estimate means unknown");
});

test("a healthy relay is kept, and it is the only relay touched", async () => {
  const h = harness((url) => (url === LIST[0] ? "signin" : "blocked"));
  const ok = await h.check();
  assert.equal(ok, true);
  assert.deepEqual(h.state.switched, [], "nothing is switched");
  assert.deepEqual(h.sockets, [LIST[0]], "no other relay is asked");
  assert.ok(h.state.notes.length === 0, `unexpected notes: ${JSON.stringify(h.state.notes)}`);
  assert.deepEqual(h.state.panel, [], "a network that works puts nothing on the panel");
});

test("a signed-in player keeps the relay without a handshake", async () => {
  /* the classroom case: the sign-in server is filtered, the relay is not, and the player already has an
     account - a join needs traffic, not a device code, so sweeping would cost fifty sockets for nothing */
  const h = harness(() => "open", {
    storage: { wispcraft_accounts: JSON.stringify([{ username: "someone", token: "t" }]) },
  });
  assert.equal(await h.check(), true, "the relay is left alone");
  assert.deepEqual(h.sockets, [], "not one socket is opened");
  assert.deepEqual(h.state.panel, [], "and nothing is said about a network that works");
});

test("a pass for this relay is trusted for three minutes, not ten", async () => {
  /* the same page opened at home and then at school: a long pass would be trusted on the new network */
  const fresh = harness((url) => (url === LIST[0] ? "signin" : "blocked"), {
    storage: { wispcraft_signin_relay: JSON.stringify({ [LIST[0]]: Date.now() - 60 * 1000 }) },
  });
  assert.equal(await fresh.check(), true);
  assert.deepEqual(fresh.sockets, [], "a minute-old pass is trusted, so nothing is asked");

  const stale = harness((url) => (url === LIST[0] ? "signin" : "blocked"), {
    storage: { wispcraft_signin_relay: JSON.stringify({ [LIST[0]]: Date.now() - 5 * 60 * 1000 }) },
  });
  assert.equal(await stale.check(), true);
  assert.deepEqual(stale.sockets, [LIST[0]], "a five-minute-old pass is tested again");
});

test("a miss the launcher just recorded is trusted, so the same list is not swept twice", async () => {
  const h = harness(() => "blocked", {
    storage: { [NO_RELAY]: JSON.stringify({ at: Date.now() - 30 * 1000 }) },
  });
  assert.equal(await h.check(), false);
  assert.deepEqual(h.sockets, [], "not one socket is opened on the answer the launcher already had");
  assert.equal(h.state.panel.length, 1, "the player still sees what it means");
  assert.match(h.state.panel[0], /phone hotspot/);
});

test("a miss older than two minutes is swept again", async () => {
  /* a network is not a permanent property of the machine: a phone hotspot, a bus, a new day */
  const allowed = LIST[5];
  const h = harness((url) => (url === allowed ? "signin" : "blocked"), {
    storage: { [NO_RELAY]: JSON.stringify({ at: Date.now() - 3 * 60 * 1000 }) },
  });
  assert.equal(await h.check(), true, "the old verdict does not hold the page back");
  assert.deepEqual(h.state.switched, [allowed]);
  assert.equal(h.store.has(NO_RELAY), false, "and the stale miss is cleared");
});

test("a relay that passed here before is reached in the first wave, not the ninth", async () => {
  /* the second day at school: yesterday's winner is remembered for a month, so its name goes first */
  const winner = LIST[45];
  const h = harness((url) => (url === winner ? "signin" : "blocked"), {
    storage: { wispcraft_signin_relay: JSON.stringify({ [winner]: Date.now() - 60 * 60 * 1000 }) },
  });
  assert.equal(await h.check(), true);
  assert.deepEqual(h.state.switched, [winner]);
  assert.ok(h.sockets.length <= 9,
    `the winner cost a retry and one wave: ${h.sockets.length} sockets for ${LIST.length} relays`);
});

test("an offline device asks nothing and asks again when the link comes back", async () => {
  const allowed = LIST[2];
  const h = harness((url) => (url === allowed ? "signin" : "blocked"), { online: false });
  assert.equal(await h.check(), false, "there is nothing to test without a link");
  assert.deepEqual(h.sockets, [], "no relay is blamed for a cable");
  assert.match(h.state.notes[0], /offline/, `note: ${JSON.stringify(h.state.notes)}`);

  h.online();
  await wait(700);
  assert.deepEqual(h.state.switched, [allowed], "the question is asked again, once, without a reload");
  assert.equal(h.live(), allowed);
});

test("a search says what it is doing and takes the line down when it ends", async () => {
  const h = harness(() => "blocked");
  const ok = await h.check();
  assert.equal(ok, false);
  assert.ok(h.state.status.some((s) => /Checking your relay/.test(s)),
    `the wait is explained from the start: ${JSON.stringify(h.state.status.slice(0, 3))}`);
  assert.ok(h.state.status.some((s) => /Looking for one that can: 0 of \d+/.test(s)),
    `the search counts its way through the list: ${JSON.stringify(h.state.status.slice(0, 6))}`);
  assert.equal(h.doc.getElementById(STATUS_ID), null, "and the line is gone when the answer is in");

  const done = harness((url) => (url === LIST[0] ? "signin" : "blocked"));
  assert.equal(await done.check(), true);
  assert.equal(done.doc.getElementById(STATUS_ID), null, "a healthy relay leaves no line behind either");
});

test("the stored relay list is the fallback when index.html cannot be fetched", () => {
  const listAt = html.indexOf("function relayList()");
  const body = listAt < 0 ? "" : html.slice(listAt, listAt + 900);
  assert.ok(listAt > 0, "the page has the list reader");
  assert.match(body, /localStorage\.wispcraft_relay_list/, "it falls back to the stored copy");
  assert.match(body, /if \(stored && stored\.length\) return stored;/, "and only when that copy has names");
});
