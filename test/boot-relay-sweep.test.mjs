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
 *   - a healthy relay is kept, and it is the only relay touched.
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

/* `allow(url)` decides what the network does with a relay: "signin" completes the handshake, "open"
   opens the socket and then answers the CONNECT with a CLOSE, "blocked" refuses the socket */
function harness(allow, opts = {}) {
  const sockets = [];
  const state = { switched: [], notes: [], panel: [] };
  const store = new Map(Object.entries(opts.storage || {}));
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
      }, 2);
    }
    close() { this.readyState = 3; }
  }
  let live = opts.live || LIST[0];
  const ctx = {
    Promise, String, Number, Object, Array, JSON, Error, Uint8Array, Date, atob, console,
    /* the deadlines and the backoff are compressed so the suite stays quick, and they stay in order:
       a 4 s probe answers at 60 ms (a timer can be late under load, so it stays well clear of the
       network's 2 ms), the 25 s sweep budget at 1.2 s, the 800 ms backoff at 1 ms */
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 20000 ? 1200 : ms >= 3000 ? 60 : 1),
    clearTimeout,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    window: {
      WebSocket: FakeWS,
      wispcraftNote: (m) => state.notes.push(m),
      __wispCompat: { notice: (m) => state.panel.push(String(m)) },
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
  vm.runInContext(`${pageCode}\nglobalThis.__networkCheck = networkCheck;`, ctx);
  return { check: () => ctx.__networkCheck(), sockets, state, live: () => live };
}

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

test("the stored relay list is the fallback when index.html cannot be fetched", () => {
  const listAt = html.indexOf("function relayList()");
  const body = listAt < 0 ? "" : html.slice(listAt, listAt + 900);
  assert.ok(listAt > 0, "the page has the list reader");
  assert.match(body, /localStorage\.wispcraft_relay_list/, "it falls back to the stored copy");
  assert.match(body, /if \(stored && stored\.length\) return stored;/, "and only when that copy has names");
});
