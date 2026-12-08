/**
 * The relay drops TLS handshakes at random from the player's side: the same request succeeds on the
 * next attempt, or on another relay. Before patch 22 each path met that differently and the panels
 * pasted the transport's own words at the player -
 *   An error occured: Error: Hyper client: hyper_util::client::legacy::Error(Connect, Io(Custom {
 *   kind: UnexpectedEof, error: "tls handshake eof" })) (client error (IO: ...))
 * These cases put the whole ladder under load:
 *   - one classifier decides what a relay fault is, and a server answer is never one;
 *   - the relay fetch retries twice, and the second repair may rotate to another relay;
 *   - repair itself rotates only when asked, and only after its own rebuild fails the same way;
 *   - a storm of requests where the relay fails the first attempts of every request still resolves
 *     all of them, with a bounded number of attempts each;
 *   - a relay that never works fails the request instead of hanging, and the panels show a sentence.
 *
 * The bundle's own code is cut out of wispcraft.js and run in a vm with a scripted relay.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const js = fs.readFileSync("wispcraft.js", "utf8");

const TLS_EOF =
  'Hyper client: hyper_util::client::legacy::Error(Connect, Io(Custom { kind: UnexpectedEof, error: "tls handshake eof" })) (client error (IO: Custom { kind: UnexpectedEof, error: "tls handshake eof" } (tls handshake eof)))';

/* ---------------------------------------------------------------- the pieces under test */
const helpersAt = js.indexOf("A.__relayFault=function(");
const helpersEnd = js.indexOf("return A.__repairPending};", helpersAt);
if (helpersAt < 0 || helpersEnd < 0) throw new Error("patch 22 helpers are not in the bundle");
const helpers = js.slice(helpersAt, helpersEnd + "return A.__repairPending};".length);

const laAt = js.indexOf("async function LA(A,I){");
const laEnd = js.indexOf("async function __authRetry(", laAt);
if (laAt < 0 || laEnd < 0) throw new Error("could not extract the relay fetch");
const relayFetch = js.slice(laAt, laEnd);

/* the two helpers the ladder calls back out through: one records that a request did work in this
   page, the other tells the page that the transport is stuck - which only a reload cures */
const stuckAt = js.indexOf("function __relayWorked(){");
const stuckEnd = js.indexOf("A.__relayFault=function(", stuckAt);
if (stuckAt < 0 || stuckEnd < 0) throw new Error("the stuck-transport helpers are not in the bundle");
const stuckHelpers = js.slice(stuckAt, stuckEnd);

/* the deadline helper decides when a restore has taken too long: a fake clock and a fake channel let
   it do that inside a test instead of after eight real seconds */
const clock = { now: 0 };
class FakeDate extends Date {
  static now() {
    return clock.now;
  }
}
class FakeChannel {
  constructor() {
    this.port1 = { onmessage: null, close: () => {} };
    this.port2 = {
      postMessage: () => {
        clock.now += 500;
        queueMicrotask(() => this.port1.onmessage && this.port1.onmessage());
      },
    };
  }
}

/* the helpers run against a page that has the launcher's relay list */
function helperHarness(plan, relays, opts = {}) {
  const state = { switches: [], sessionOnly: [], repairs: 0, url: "wss://relay-a/wisp/", stored: undefined };
  const ctx = {
    Promise, String, Error, Object, Array, JSON, console, URL,
    /* repair's backoff must not wait: run it on the microtask queue */
    setTimeout: (fn) => { queueMicrotask(fn); return 0; },
    clearTimeout: () => {},
    Date: FakeDate,
    MessageChannel: FakeChannel,
    window: {
      WispRelays: relays || {
        LIST: ["wss://relay-a/wisp/", "wss://relay-b/wisp/", "wss://relay-c/wisp/"],
        set: (u) => { state.stored = u; return u; },
        probeBest: () => Promise.reject(new Error("no probe in this test")),
      },
    },
    KA: {
      replace_stream_provider: () => plan.replace(state),
    },
    JA: () => { queueMicrotask(() => ctx.yA && ctx.yA()); },
  };
  ctx.A = {
    get wispUrl() { return state.url; },
    set wispUrl(v) { state.url = v; },
    /* second argument is the bundle's session-only flag: true means "do not adopt this" */
    switchRelay: (u, sessionOnly) => {
      state.switches.push(u);
      state.sessionOnly.push(!!sessionOnly);
      if (opts.hangRestore && u === "wss://relay-a/wisp/") return new Promise(() => {});
      if (opts.throwRestore && u === "wss://relay-a/wisp/") return Promise.reject(new Error("the old relay did not answer"));
      state.url = u;
      if (!sessionOnly) state.stored = u;
      return Promise.resolve({ ok: true, relay: u });
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${helpers}\nglobalThis.__A = A;`, ctx);
  /* repairRelay assigns the module's `SA`: keep it a real promise so `await SA` cannot hang */
  Object.defineProperty(ctx, "SA", { value: Promise.resolve(), writable: true, configurable: true });
  ctx.__state = state;
  return { A: ctx.__A, state };
}

const REPAIR_OK = () => Promise.resolve();

/* ---------------------------------------------------------------- the classifier */
test("the error the player reported is a relay fault", () => {
  const h = helperHarness({ replace: REPAIR_OK });
  assert.equal(h.A.__relayFault(new Error(TLS_EOF)), true);
  for (const message of [
    "MuxTaskEnded",
    "Wisp(Multiplexor task ended)",
    'hyper: Io(Custom { kind: UnexpectedEof })',
    "Wispcraft relay timeout",
    "WebSocket connection closed (1006)",
    "connection reset by peer",
  ]) {
    assert.equal(h.A.__relayFault(new Error(message)), true, message);
  }
});

test("a server answer is never retried as a relay fault", () => {
  const h = helperHarness({ replace: REPAIR_OK });
  for (const message of [
    "Minecraft profile fetch failed (HTTP 404)",
    "HTTP 403 from the relay",
    "xsts error: 2148916233",
    "mc did not return a profile",
  ]) {
    assert.equal(h.A.__relayFault(new Error(message)), false, message);
  }
});

test("the panels get a sentence, not the Rust error", () => {
  const h = helperHarness({ replace: REPAIR_OK });
  const said = h.A.describeError(new Error(TLS_EOF));
  assert.doesNotMatch(said, /hyper|UnexpectedEof|Io\(/i, said);
  assert.match(said, /relay/i);
  assert.match(said, /try again/i);
  assert.equal(h.A.describeError(new Error("HTTP 403 from the relay")), "HTTP 403 from the relay", "a real answer is passed through");
});

test("the panels no longer interpolate the transport's error object", () => {
  assert.doesNotMatch(js, /An error occured: \$\{new String\(A\)\.toString\(\)\}/, "the settings panel must not paste the error");
  assert.doesNotMatch(js, /An error occured: <code>\$\{new String\(A\)\.toString\(\)\}<\/code>/, "the sign-in panel must not paste the error");
  /* the settings panel, the sign-in panel, and the renewal line in the settings */
  assert.equal(
    (js.match(/window\.wispcraft\.describeError\(__e\)/g) || []).length,
    3,
    "both panels and the renewal line describe it instead"
  );
});

test("the server field adopts a relay only after the client could switch to it", () => {
  assert.equal(
    (js.match(/localStorage\.setItem\("wispcraft_wispurl"/g) || []).length,
    1,
    "only switchRelay writes the saved relay"
  );
  assert.match(js, /if\(!__r\|\|!__r\.ok\)throw new Error/, "the field checks the switch result before it says it worked");
  assert.match(js, /catch\(__e\)\{E\.value=window\.wispcraft\.wispUrl/, "and puts the working relay back in the box");
});

/* ---------------------------------------------------------------- repair, rotation */
test("repair rebuilds on the same relay twice, then reports the failure", async () => {
  const failures = [new Error(TLS_EOF), new Error(TLS_EOF)];
  const h = helperHarness({
    replace: () => (failures.length ? Promise.reject(failures.shift()) : Promise.resolve()),
  });
  const out = await h.A.repairRelay(false);
  assert.equal(typeof out, "string", `repair reported ${JSON.stringify(out)}`);
  assert.match(out, /tls handshake eof/);
  assert.equal(h.state.switches.length, 0, "without the rotate flag the relay is never switched");
  assert.equal(h.state.url, "wss://relay-a/wisp/");
});

test("a repair asked to rotate finishes on another relay", async () => {
  /* the first rebuild fails on the saved relay, rotation moves to relay-b, the next rebuild works */
  let calls = 0;
  const h = helperHarness({
    replace: () => (++calls === 1 ? Promise.reject(new Error(TLS_EOF)) : Promise.resolve()),
  });
  const out = await h.A.repairRelay(true);
  assert.equal(out, true, "repair succeeded on the relay it rotated to");
  assert.equal(h.state.switches.length, 1, `switched ${h.state.switches.length} times`);
  assert.equal(h.state.switches[0], "wss://relay-b/wisp/", "the next relay from the launcher's list");
  assert.equal(h.state.url, "wss://relay-b/wisp/");
  assert.deepEqual(h.state.sessionOnly, [true], "the move is for this session only");
  assert.equal(h.state.stored, undefined, "the player's saved relay was not adopted");
});

test("a rotated relay that cannot carry the request puts the session back", async () => {
  /* the saved relay drops the handshake, relay-b drops it too: the session must end where it started */
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) });
  const out = await h.A.repairRelay(true);
  assert.equal(typeof out, "string", "the caller learns it failed");
  assert.deepEqual(h.state.switches, ["wss://relay-b/wisp/", "wss://relay-a/wisp/"], "moved, then moved back");
  assert.deepEqual(h.state.sessionOnly, [true, true], "the move back is session-only too");
  assert.equal(h.state.url, "wss://relay-a/wisp/", "the session is on the player's relay again");
  assert.equal(h.state.stored, undefined, "and their saved choice was never touched");
});

test("a restore that never finishes cannot hang the repair", async () => {
  /* relay-a drops the request, the rotation moves to relay-b, relay-b drops it too, and the switch
     back to relay-a never settles: the repair must still resolve, and say so */
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) }, null, { hangRestore: true });
  const out = await h.A.repairRelay(true);
  assert.equal(typeof out, "string", "the caller is answered");
  assert.match(out, /could not be moved back to your relay/, out);
  assert.equal(h.A.__relayRestore.ok, false, "the failed restore is recorded");
  assert.equal(h.A.__relayRestore.home, "wss://relay-a/wisp/");
  assert.match(String(h.A.__relayRestore.why), /did not finish/, String(h.A.__relayRestore.why));
});

test("a restore that throws is reported, not swallowed", async () => {
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) }, null, { throwRestore: true });
  const out = await h.A.repairRelay(true);
  assert.match(out, /could not be moved back to your relay/, out);
  assert.equal(h.A.__relayRestore.ok, false);
  assert.match(String(h.A.__relayRestore.why), /did not answer/, String(h.A.__relayRestore.why));
});

test("a restore that works is recorded as such and adds no noise", async () => {
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) });
  const out = await h.A.repairRelay(true);
  assert.equal(h.A.__relayRestore.ok, true, JSON.stringify(h.A.__relayRestore));
  assert.doesNotMatch(out, /could not be moved back/, out);
});

test("a restore that failed reaches the panel, not just the console", async () => {
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) }, null, { hangRestore: true });
  assert.doesNotMatch(h.A.describeError(new Error(TLS_EOF)), /reload/i, "nothing to report until a restore has failed");
  await h.A.repairRelay(true);
  const said = h.A.describeError(new Error(TLS_EOF));
  assert.match(said, /session could not be moved back to your relay/i, said);
  assert.match(said, /reload to go back to it/i, said);
  assert.doesNotMatch(said, /hyper|UnexpectedEof|Io\(/i, said);
  assert.match(
    h.A.describeError(new Error("HTTP 403 from the relay")),
    /reload to go back to it/i,
    "a plain server error carries the note too, since the session is still elsewhere",
  );
  const ok = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) });
  await ok.A.repairRelay(true);
  assert.doesNotMatch(ok.A.describeError(new Error(TLS_EOF)), /reload/i, "a restore that worked adds nothing");
});

test("the sentence names the request the relay failed on", () => {
  const h = helperHarness({ replace: REPAIR_OK });
  const err = new Error(TLS_EOF);
  err.__wispUrl = "https://sessionserver.mojang.com/session/minecraft/join";
  const said = h.A.describeError(err);
  assert.match(said, /for sessionserver\.mojang\.com/, said);
  assert.doesNotMatch(said, /for undefined|for null/, said);
  assert.equal((js.match(/__wispUrl=A/g) || []).length >= 2, true, "both relay attempts mark the request");
  assert.doesNotMatch(h.A.describeError(new Error(TLS_EOF)), / for /, "an error without a URL adds nothing");
});

test("the restore deadline is re-armed through a MessageChannel, not one clamped timer", () => {
  assert.match(js, /function __relayDeadline\(ms\)\{var end=Date\.now\(\)\+ms/, "the deadline helper reads a clock");
  assert.match(js, /typeof MessageChannel!=="function"[^;]*setTimeout/, "with a timer fallback where there is none");
  assert.match(js, /__relayDeadline\(8000\)/, "the restore is raced against it");
  const at = js.indexOf("A.repairRelay=function(");
  const body = js.slice(at, js.indexOf("return A.__repairPending};", at));
  assert.doesNotMatch(body, /setTimeout\(function\(\)\{r\(null\)\},8000\)/, "the 8 s restore deadline no longer rides a timer");
});

test("the rotate helper neither adopts nor persists the relay it moves to", () => {
  const at = js.indexOf("A.__relayRotate=async function(){");
  const rotate = js.slice(at, js.indexOf("A.repairRelay=function(", at));
  assert.match(rotate, /A\.switchRelay\(cands\[k\],true\)/, "rotation asks for a session-only move");
  assert.match(rotate, /for\(var k=0;k<cands\.length;k\+\+\)/, "a candidate that will not come up does not end the search");
  assert.match(rotate, /localStorage\.wispcraft_relay_list/, "the list the launcher stores is read on the game page");
  assert.doesNotMatch(rotate, /R\.set\(/, "rotation must not save the relay it picked");
  const swAt = js.indexOf("A.switchRelay=function(");
  const sw = js.slice(swAt, js.indexOf("A.__relaySwitch", swAt));
  assert.match(sw, /if\(!sessionOnly\)try\{localStorage\.setItem/, "switchRelay writes only when asked to adopt");
});

test("rotation can name a relay from a probe when the list is not exported", async () => {
  let calls = 0;
  const h = helperHarness(
    { replace: () => (++calls === 1 ? Promise.reject(new Error(TLS_EOF)) : Promise.resolve()) },
    {
      set: (u) => u,
      probeBest: () => Promise.resolve({ url: "wss://relay-z/wisp/" }),
    }
  );
  assert.equal(await h.A.repairRelay(true), true);
  assert.deepEqual(h.state.switches, ["wss://relay-z/wisp/"], "the probed relay is the one switched to");
});

test("rotation says so when no relay can be named", async () => {
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) }, { set: (u) => u });
  const out = await h.A.repairRelay(true);
  assert.equal(typeof out, "string", "the caller still learns why");
  assert.equal(h.state.switches.length, 0, "nothing was switched to");
});

test("rotation gives up when no other relay answers, instead of looping", async () => {
  const h = helperHarness({ replace: () => Promise.reject(new Error(TLS_EOF)) });
  const out = await h.A.repairRelay(true);
  assert.equal(typeof out, "string", "the caller learns why");
  assert.ok(h.state.switches.length <= 2, `switched ${h.state.switches.length} times`);
});

/* ---------------------------------------------------------------- the relay fetch ladder */
function fetchHarness(plan) {
  const calls = [];
  const repairs = [];
  const stuck = [];
  const ctx = {
    Promise, String, Error, Object, Array, JSON, URLSearchParams, console,
    /* the 20 s deadline is captured, never fired - this suite is about transport faults, not stalls;
       the short backoff between repairs runs at once so the load test stays quick */
    setTimeout: (fn, ms) => { if (ms >= 20000) return 0; queueMicrotask(fn); return 0; },
    clearTimeout: () => {},
    SA: Promise.resolve(),
    KA: { fetch: (url, init) => { calls.push(String(url)); return plan(calls.length, String(url)); } },
    A: { repairRelay: (rotate) => { repairs.push(!!rotate); return Promise.resolve(true); } },
    /* the bundle's module-scope helper, which is what `LA` calls: inside `LA` the name `A` is the
       request's URL, so a direct `A.repairRelay` there could only throw */
    __relayRepair: (rotate) => { repairs.push(!!rotate); return Promise.resolve(true); },
    /* the page's own handler: what it does with the report is its business, that it is told is not */
    window: { wispcraftTransportStuck: (error) => stuck.push(error) },
  };
  vm.createContext(ctx);
  vm.runInContext(`${relayFetch}\n${stuckHelpers}\nglobalThis.__la = LA;`, ctx);
  return { la: ctx.__la, calls, repairs, stuck };
}

const JOIN = "https://sessionserver.mojang.com/session/minecraft/join";
const POST = () => ({ method: "POST", body: "{}" });

test("a handshake that dies three times is retried twice, then reported", async () => {
  const h = fetchHarness(() => Promise.reject(new Error(TLS_EOF)));
  await assert.rejects(h.la(JOIN, POST()), /tls handshake eof/);
  assert.equal(h.calls.length, 3, `sent ${h.calls.length} times`);
  assert.deepEqual(h.repairs, [false, true], "the second repair may rotate the relay");
});

test("the second attempt finishes the request when the relay recovers", async () => {
  const h = fetchHarness((n) => (n === 1 ? Promise.reject(new Error(TLS_EOF)) : Promise.resolve({ ok: true })));
  const res = await h.la(JOIN, POST());
  assert.equal(res.ok, true);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.repairs, [false], "one repair was enough");
});

test("the relay fetch repairs through a name its own parameter cannot shadow", () => {
  /* `async function LA(A,I)` names its first parameter `A`, the same as the bundle's namespace. The
     old `await A.repairRelay()` inside it threw a TypeError that `catch(_){}` swallowed, so the heal
     the log promised never ran. It now goes through a module-scope helper. */
  assert.match(js, /function __relayRepair\(__rotate\)\{return A\.repairRelay\(__rotate\)\}/, "the helper resolves the namespace where it is not shadowed");
  const la = js.slice(js.indexOf("async function LA(A,I){"), js.indexOf("async function __authRetry("));
  assert.match(la, /await __relayRepair\(__n>0\)/, "the ladder calls the helper");
  assert.doesNotMatch(la, /await A\.repairRelay\(/, "and never the shadowed name");
});

test("a transport the ladder cannot repair is reported to the page once", async () => {
  /* the page reloads itself on this report, so it is only for a transport that worked in this page and
     then stopped: the first request proves the network is not simply dead */
  const h = fetchHarness((n) => (n === 1 ? Promise.resolve({ ok: true }) : Promise.reject(new Error(TLS_EOF))));
  const first = await h.la(JOIN, { method: "GET" });
  assert.equal(first.ok, true);
  await assert.rejects(h.la(JOIN, POST()), /tls handshake eof/);
  assert.equal(h.stuck.length, 1, `reported ${h.stuck.length} times`);
  assert.equal(h.calls.length, 4, `sent ${h.calls.length} times`);
});

test("a page that never reached the relay is not reported, so it cannot reload in a loop", async () => {
  const h = fetchHarness(() => Promise.reject(new Error(TLS_EOF)));
  await assert.rejects(h.la(JOIN, POST()), /tls handshake eof/);
  assert.equal(h.stuck.length, 0, `reported ${h.stuck.length} times`);
});

test("a server answer in the middle of a storm is not retried", async () => {
  const h = fetchHarness(() => Promise.resolve({ ok: false, status: 404 }));
  const res = await h.la("https://api.minecraftservices.com/minecraft/profile", {});
  assert.equal(res.status, 404);
  assert.equal(h.calls.length, 1, `sent ${h.calls.length} times`);
  assert.equal(h.repairs.length, 0);
});

test("a storm of requests where every relay attempt can drop still completes all of them", async () => {
  /* a deterministic "bad edge": the first two attempts of every request fail in the handshake, so
     every request needs its own third attempt - counted per URL, because 120 of them run at once */
  const attempts = new Map();
  const h = fetchHarness((n, url) => {
    const seen = (attempts.get(url) || 0) + 1;
    attempts.set(url, seen);
    return seen <= 2 ? Promise.reject(new Error(TLS_EOF)) : Promise.resolve({ ok: true, n });
  });
  const results = await Promise.all(Array.from({ length: 120 }, (_, i) => h.la(`${JOIN}?i=${i}`, POST())));
  assert.equal(results.length, 120);
  assert.ok(results.every((r) => r && r.ok), "every request resolved with the relay's answer");
  assert.equal(h.calls.length, 360, `made ${h.calls.length} attempts for 120 requests`);
  assert.equal(h.repairs.length, 240, `repaired ${h.repairs.length} times`);
});

test("a relay that never works fails every request, bounded, and nothing hangs", async () => {
  const h = fetchHarness(() => Promise.reject(new Error(TLS_EOF)));
  const settled = await Promise.allSettled(Array.from({ length: 40 }, () => h.la(JOIN, POST())));
  assert.equal(settled.filter((s) => s.status === "rejected").length, 40, "all failed, none hung");
  assert.equal(h.calls.length, 120, `made ${h.calls.length} attempts for 40 requests (three each)`);
  for (const s of settled) assert.match(String(s.reason && s.reason.message), /tls handshake eof/);
});

test("a GET survives a storm too", async () => {
  const h = fetchHarness((n) => (n === 1 || n === 2 ? Promise.reject(new Error(TLS_EOF)) : Promise.resolve({ ok: true })));
  const res = await h.la("https://api.minecraftservices.com/minecraft/profile", {});
  assert.equal(res.ok, true, "the third attempt is the one that answers");
  assert.equal(h.calls.length, 3);
});
