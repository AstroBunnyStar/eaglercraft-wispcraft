/**
 * A relayed request that hits the 20 s deadline may already have been delivered, so repeating it is
 * only safe when a repeat cannot create anything: GET/HEAD, or the device-code poll, which re-sends
 * the same `device_code` Microsoft already handed out.
 *
 * These cases pin the boundary:
 *   - the session join (POST) is sent ONCE and the timeout is reported;
 *   - the device-code request (POST) is sent ONCE, so a second code is never requested;
 *   - the device-code poll (POST, same code) is retried, so a stall does not kill the sign-in;
 *   - a GET is retried;
 *   - a POST that died in the TLS handshake is retried for every method, because nothing was sent.
 *
 * The bundle's relay fetch is cut out of wispcraft.js and run in a vm with a fake client and a
 * deadline that fires on demand. Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const js = fs.readFileSync("wispcraft.js", "utf8");
const start = js.indexOf("async function LA(A,I){");
const end = js.indexOf("const UA=", start);
if (start < 0 || end < 0) throw new Error("could not extract the relay fetch");
const relayFetch = js.slice(start, end);

const DEVICECODE = "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";
const TOKEN = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const JOIN = "https://sessionserver.mojang.com/session/minecraft/join";
const POLL_BODY =
  "client_id=x&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=ABC";
const CODE_BODY = "client_id=x&scope=XboxLive.signin+offline_access";

/* the deadline's setTimeout is captured instead of waiting 20 s; nothing else in the fetch uses it */
function harness(fetchImpl) {
  const calls = [];
  const timers = [];
  const ctx = {
    SA: Promise.resolve(),
    KA: {
      fetch: (url, init) => {
        calls.push({ url: String(url), init });
        return fetchImpl(String(url), init, calls.length);
      },
    },
    Promise, String, Error, JSON, URLSearchParams, Object, Array, console,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    /* the ladder's two report helpers live at module scope in the bundle; what they report is covered
       in relay-stress.test.mjs, and this suite is about which request may be sent again */
    __relayWorked: () => {},
    __relayStuck: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${relayFetch}\nglobalThis.__la = LA;`, ctx);
  return {
    la: ctx.__la,
    calls,
    fireDeadline() { const fn = timers.pop(); if (!fn) throw new Error("no deadline was armed"); fn(); },
  };
}

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

test("a timed-out session join is sent once and reported", async () => {
  const h = harness(() => new Promise(() => {}));
  const p = h.la(JOIN, { method: "POST", body: "{}" });
  await flush();
  h.fireDeadline();
  await assert.rejects(p, /Wispcraft relay timeout/);
  assert.equal(h.calls.length, 1, `sent ${h.calls.length} times`);
});

test("a timed-out device-code request is sent once, so no second code exists", async () => {
  const h = harness(() => new Promise(() => {}));
  const p = h.la(DEVICECODE, { method: "POST", body: CODE_BODY });
  await flush();
  h.fireDeadline();
  await assert.rejects(p, /Wispcraft relay timeout/);
  assert.equal(h.calls.length, 1, `sent ${h.calls.length} times`);
});

test("the device-code poll repeats the same code instead of dying with the relay", async () => {
  const h = harness((url, init, n) => (n === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true, n })));
  const p = h.la(TOKEN, { method: "POST", body: POLL_BODY });
  await flush();
  h.fireDeadline();
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(h.calls.length, 2, `sent ${h.calls.length} times`);
  assert.equal(h.calls[0].init.body, h.calls[1].init.body, "the poll must repeat the same body");
});

test("a GET is retried after the deadline", async () => {
  const h = harness((url, init, n) => (n === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true, n })));
  const p = h.la("https://api.minecraftservices.com/minecraft/profile", {});
  await flush();
  h.fireDeadline();
  const res = await p;
  assert.equal(res.ok, true);
  assert.equal(h.calls.length, 2, `sent ${h.calls.length} times`);
});

test("a POST the relay dropped in the handshake is retried, because nothing was sent", async () => {
  const h = harness((url, init, n) => {
    if (n === 1) {
      return Promise.reject(new Error('Hyper client: hyper_util::client::legacy::Error(Connect, Io(Custom { kind: UnexpectedEof, error: "tls handshake eof" }))'));
    }
    return Promise.resolve({ ok: true, n });
  });
  const res = await h.la(JOIN, { method: "POST", body: "{}" });
  assert.equal(res.ok, true);
  assert.equal(h.calls.length, 2, `sent ${h.calls.length} times`);
});

test("the sign-in poll waits out a relay stall instead of ending the sign-in", () => {
  /* the poll is a loop: a stall is retried inside it with the SAME device code, which is why the
     guard above may repeat the poll while the device-code request itself is never repeated */
  assert.match(js, /__tries>10/, "the poll must bound its own retries");
  assert.match(js, /Wispcraft relay timeout\|MuxTaskEnded\|Multiplexor task ended\|tls handshake eof\|UnexpectedEof/, "only relay faults are waited out");
  const poll = js.slice(js.indexOf("__poll="), js.indexOf("__poll=") + 900);
  assert.match(poll, /device_code:g/, "the same device code is re-sent");
});

test("the mux-ready wait is inside the request deadline", () => {
  /* a relay that never finishes connecting used to leave `await SA` pending before the 20 s race, so a
     wedged mux produced no timeout, no repair and no error - the sign-in simply stopped */
  assert.match(js, /Promise\.race\(\[\(async function\(\)\{await SA;return await/, "readiness must be raced against the deadline");
  assert.doesNotMatch(js, /;await SA;var __f=async function/, "readiness must not be awaited before the race");
});

test("the account chain retries a relay fault through a rebuilt multiplexor", async () => {
  const at = js.indexOf("async function __authRetry(");
  const end = js.indexOf("const UA=", at);
  assert.ok(at > 0 && end > at, "__authRetry must be in the bundle");
  const helper = js.slice(at, end);

  const run = (fetchImpl) => {
    const calls = [];
    let repairs = 0;
    const ctx = {
      LA: (url, init) => { calls.push(String(url)); return fetchImpl(calls.length); },
      A: { repairRelay: () => { repairs++; return Promise.resolve(); } },
      Promise, String, Error, setTimeout: (fn) => { queueMicrotask(fn); return 0; },
    };
    vm.createContext(ctx);
    vm.runInContext(`${helper}\nglobalThis.__r = __authRetry;`, ctx);
    return { r: ctx.__r, calls, repairs: () => repairs };
  };

  {
    const h = run((n) => (n === 1 ? Promise.reject(new Error('... "tls handshake eof" ...')) : Promise.resolve({ ok: true })));
    assert.deepEqual(await h.r("https://user.auth.xboxlive.com/user/authenticate", { method: "POST" }), { ok: true });
    assert.equal(h.calls.length, 2);
    assert.equal(h.repairs(), 1, "the retry must rebuild the multiplexor first");
  }
  {
    const h = run(() => Promise.reject(new Error("xsts error: 2148916233")));
    await assert.rejects(h.r("https://xsts.auth.xboxlive.com/xsts/authorize", {}), /xsts error/);
    assert.equal(h.calls.length, 1, "an XSTS refusal is not a relay fault");
    assert.equal(h.repairs(), 0);
  }
  {
    const h = run(() => Promise.reject(new Error("Wispcraft relay timeout")));
    await assert.rejects(h.r("https://api.minecraftservices.com/minecraft/profile", {}), /relay timeout/);
    assert.equal(h.calls.length, 6, `tried ${h.calls.length} times (first call plus five retries)`);
  }
});

/* the join is the one relayed call that is not allowed to go through the bundle's epoxy client: that
   handshake with sessionserver.mojang.com dies every time (measured 178-211 ms, `tls handshake eof`)
   while the same relay carries the same request from Node. It leaves through the page's own fetch,
   which speaks on Chrome's TLS stack. */
function joinHelper() {
  /* the where/note helpers, the send helper and the probe are spliced in front of the join, so the
     whole region comes out of this slice */
  let at = js.indexOf("function __joinWhere(");
  if (at < 0) at = js.indexOf("function __joinNote(");
  assert.ok(at > 0, "the join helpers must be in the bundle");
  return js.slice(at, js.indexOf("const UA=", at));
}

const JOIN_BODY = JSON.stringify({ selectedProfile: "0123456789abcdef0123456789abcdef", serverId: "-1", accessToken: "t" });
const joinInit = () => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JOIN_BODY });

function joinHarness(fetchImpl) {
  const browser = [], relay = [], notes = [];
  const ctx = {
    TextEncoder, TextDecoder, Promise, String, Object, Uint8Array,
    /* a page: `document` is what tells the two copies of the bundle apart */
    document: {},
    window: { wispcraftNote: (m) => notes.push(String(m)) },
    vI: (url, init) => { browser.push({ url, init }); return fetchImpl(); },
    LA: (url, init) => { relay.push({ url, init }); return Promise.resolve({ ok: true, status: 204 }); },
  };
  vm.createContext(ctx);
  vm.runInContext(`${joinHelper()}\nglobalThis.__s = __joinSend;`, ctx);
  return { send: ctx.__s, probe: ctx.window.wispcraftJoinProbe, browser, relay, notes };
}

test("the session join leaves through the browser's TLS, not the bundle's client", async () => {
  const h = joinHarness(() => Promise.resolve({ type: "opaque", status: 0 }));
  const res = await h.send(JOIN, joinInit());
  assert.equal(h.browser.length, 1, "the browser fetch must carry the join");
  assert.equal(h.relay.length, 0, "the bundle's client must not be asked at all");
  assert.equal(h.browser[0].init.mode, "no-cors", "no-cors is what keeps it a simple request");
  assert.equal(h.browser[0].init.headers, undefined, "a JSON content type would force a preflight Mojang refuses");
  assert.ok(h.browser[0].init.body instanceof Uint8Array, "the body must go as bytes, or Chrome invents text/plain");
  assert.equal(new TextDecoder().decode(h.browser[0].init.body), JOIN_BODY, "the same JSON body is sent");
  assert.equal(res.status, 0, "an opaque answer carries no readable status");
  assert.equal(h.notes.length, 1, `logged ${h.notes.length} lines`);
  assert.match(h.notes[0], /session join via the browser TLS/, "the log must name the transport that ran");
  assert.match(h.notes[0], new RegExp(` ${JOIN_BODY.length} byte body`), "the body is reported by size, not content");
  assert.doesNotMatch(h.notes[0], /accessToken|"t"/, "the token must never reach the log");
});

test("the join still reaches the relay when the browser refuses it", async () => {
  const h = joinHarness(() => Promise.reject(new Error("blocked")));
  const res = await h.send(JOIN, joinInit());
  assert.equal(h.relay.length, 1, `fallback sent ${h.relay.length} times`);
  assert.equal(h.relay[0].init.body, JOIN_BODY, "the fallback keeps the JSON body");
  assert.equal(h.relay[0].init.headers["Content-Type"], "application/json");
  assert.equal(res.status, 204);
  assert.equal(h.notes.length, 1, `logged ${h.notes.length} lines`);
  assert.match(h.notes[0], /session join via the relay: the browser fetch failed \(blocked\)/, "a fallback is never silent");
});

test("the join can be probed once without a login", async () => {
  const h = joinHarness(() => Promise.resolve({ type: "opaque", status: 0 }));
  assert.equal(typeof h.probe, "function", "the helper must be published where the hook can find it");
  const out = await h.probe();
  assert.equal(out, "ok, status 0", "the probe reports what the join returned");
  assert.equal(h.browser.length, 1, "one probe, through the browser");
  assert.equal(h.relay.length, 0, "the probe must not fall back while the browser answers");
  const sent = JSON.parse(new TextDecoder().decode(h.browser[0].init.body));
  assert.equal(sent.accessToken, "probe", "the probe body must carry no real token");
  assert.equal(sent.serverId, "-1", "and no session worth joining");
  assert.match(h.notes[0], /session join via the browser TLS/, "the probe prints the transport line");
  assert.match(h.notes[0], /\(the page copy\)$/, "and says which copy of the bundle printed it");
});

test("a line printed by the worker's copy says so", async () => {
  const notes = [];
  const ctx = {
    TextEncoder, TextDecoder, Promise, String, Object, Uint8Array,
    /* a worker: no document, and no window for the note to reach */
    self: { wispcraft: { note: (m) => notes.push(String(m)) } },
    vI: () => Promise.resolve({ type: "opaque", status: 0 }),
    LA: () => Promise.resolve({ ok: true, status: 204 }),
  };
  vm.createContext(ctx);
  vm.runInContext(`${joinHelper()}\nglobalThis.__p = __joinProbe;`, ctx);
  assert.equal(typeof ctx.self.wispcraftJoinProbe, "function", "the worker's own global gets the probe");
  assert.equal(await ctx.__p(), "ok, status 0");
  assert.match(notes[0], /\(the worker copy\)$/, "a worker line is labelled as the worker's");
});

test("the page hook and the worker channel for the probe are in the bundle", () => {
  assert.match(js, /window\.wispcraftJoinCheck = function/, "window.wispcraftJoinCheck drives it");
  assert.match(js, /which === "worker"/, "it can be aimed at the worker's copy");
  assert.match(js, /"worker: " \+ d\.__wispcraftJoinProbeDone/, "and names the worker in its answer");
  assert.match(js, /typeof document!=="undefined"\?"the page copy":"the worker copy"/, "every line names its copy");
  assert.match(js, /__wispcraftJoinProbe: 1/, "the page asks the client");
  assert.match(js, /__wispcraftJoinProbeDone/, "the client answers");
  assert.match(js, /\).wispcraftJoinProbe=__joinProbe/, "the helper is published on its own global");
});

test("the worker can put a line in the launcher log", () => {
  /* the login runs in the wasm worker, where `window.wispcraftNote` does not exist: the preamble gives
     it `wispcraft.note`, and the page wrapper logs what the worker posts */
  assert.match(js, /w\.note=function\(t\)\{try\{self\.postMessage\(\{__wispcraftNote:/, "the worker needs a note channel");
  assert.match(js, /typeof d\.__wispcraftNote === "string"/, "the page must log the worker's line");
});

test("nothing on the join path waits in a loop that could outlast the login window", () => {
  /* patch 20 retried the relayed join: five attempts, 300 ms apart, up to a 20 s deadline each, against
     Hypixel's ~5 s login window. The join is now a single browser request with one relayed fallback. */
  assert.doesNotMatch(js, /__joinRetry/, "the bounded-by-nothing join retry must be gone");
  assert.doesNotMatch(joinHelper(), /setTimeout/, "the join path must not wait on a timer");
});

test("an unexplained failure is not retried", async () => {
  const h = harness(() => Promise.reject(new Error("HTTP 500 from the relay")));
  await assert.rejects(h.la(JOIN, { method: "POST", body: "{}" }), /HTTP 500/);
  assert.equal(h.calls.length, 1, `sent ${h.calls.length} times`);
});
