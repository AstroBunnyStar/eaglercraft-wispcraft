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

test("an unexplained failure is not retried", async () => {
  const h = harness(() => Promise.reject(new Error("HTTP 500 from the relay")));
  await assert.rejects(h.la(JOIN, { method: "POST", body: "{}" }), /HTTP 500/);
  assert.equal(h.calls.length, 1, `sent ${h.calls.length} times`);
});
