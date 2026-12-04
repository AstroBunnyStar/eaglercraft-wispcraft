/**
 * Drives the sign-in poll loop itself, cut out of wispcraft.js, with a fake relay fetch:
 *
 *   1. a relay stall is waited out and the SAME device code is re-sent;
 *   2. an error a retry cannot fix is rethrown immediately, without a second call;
 *   3. the poll gives up after ten consecutive relay failures instead of looping forever;
 *   4. `authorization_pending` keeps polling without treating it as a failure.
 *
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const js = fs.readFileSync("wispcraft.js", "utf8");
const at = js.indexOf("token:(async()=>{");
const tail = "return A.access_token})()";
const end = js.indexOf(tail, at);
if (at < 0 || end < 0) throw new Error("could not extract the sign-in poll");
const pollSource = js.slice(at + "token:".length, end + tail.length);

const DEVICE_CODE = "ABC12345";

/* the poll's waits are resolved as microtasks so the loop finishes inside the test */
function harness(fetchImpl) {
  const calls = [];
  const ctx = {
    LA: (url, init) => {
      calls.push({ url: String(url), init });
      return fetchImpl(String(url), init, calls.length);
    },
    URLSearchParams,
    UA: "client-id",
    g: DEVICE_CODE,
    Q: 0,
    Promise, String, Error, JSON, console,
    setTimeout: (fn) => { queueMicrotask(fn); return 0; },
  };
  vm.createContext(ctx);
  vm.runInContext(`globalThis.__poll = ${pollSource};`, ctx);
  return { poll: ctx.__poll, calls };
}

const ok = (token) => Promise.resolve({ json: () => Promise.resolve({ access_token: token }) });
const bodyCode = (call) => new URLSearchParams(call.init.body).get("device_code");

test("a relay stall is waited out with the same device code", async () => {
  const h = harness((url, init, n) =>
    n === 1 ? Promise.reject(new Error("Wispcraft relay timeout")) : ok("mc-token-1")
  );
  const token = await h.poll;
  assert.equal(token, "mc-token-1");
  assert.equal(h.calls.length, 2, `polled ${h.calls.length} times`);
  assert.equal(bodyCode(h.calls[0]), DEVICE_CODE);
  assert.equal(bodyCode(h.calls[1]), DEVICE_CODE, "the retry must reuse the code, not ask for a new one");
  assert.equal(h.calls[0].url, h.calls[1].url);
});

test("a dropped handshake is waited out too", async () => {
  const h = harness((url, init, n) =>
    n === 1
      ? Promise.reject(new Error('hyper ... Io(Custom { kind: UnexpectedEof, error: "tls handshake eof" })'))
      : ok("mc-token-2")
  );
  assert.equal(await h.poll, "mc-token-2");
  assert.equal(h.calls.length, 2);
});

test("an error a retry cannot fix is rethrown at once", async () => {
  const h = harness(() => Promise.reject(new Error("HTTP 400 from the relay")));
  await assert.rejects(h.poll, /HTTP 400/);
  assert.equal(h.calls.length, 1, `polled ${h.calls.length} times`);
});

test("a rejected code is reported in words, not retried", async () => {
  const h = harness(() =>
    Promise.resolve({ json: () => Promise.resolve({ error: "authorization_declined" }) })
  );
  await assert.rejects(h.poll, /denied on the Microsoft page/);
  assert.equal(h.calls.length, 1);
});

/* the endpoint is allowed to answer these two, and neither is a reason to abandon the sign-in the
   player is half way through */
test("slow_down is waited out with the same device code", async () => {
  const h = harness((url, init, n) =>
    n === 1
      ? Promise.resolve({ json: () => Promise.resolve({ error: "slow_down" }) })
      : ok("mc-token-slow")
  );
  assert.equal(await h.poll, "mc-token-slow");
  assert.equal(h.calls.length, 2);
  assert.equal(bodyCode(h.calls[1]), DEVICE_CODE);
});

test("an expired code says what to do, and is not polled again", async () => {
  const h = harness(() =>
    Promise.resolve({ json: () => Promise.resolve({ error: "expired_token" }) })
  );
  await assert.rejects(h.poll, /expired before it was approved/);
  assert.equal(h.calls.length, 1);
});

test("an unknown OAuth error carries Microsoft's own explanation", async () => {
  const h = harness(() =>
    Promise.resolve({
      json: () => Promise.resolve({ error: "temporarily_unavailable", error_description: "AADSTS90033: the service is busy <try later>" }),
    })
  );
  await assert.rejects(h.poll, (error) => {
    assert.match(error.message, /temporarily_unavailable|service is busy/);
    assert.doesNotMatch(error.message, /<|>/);
    return true;
  });
});

test("the poll stops after ten consecutive relay failures", async () => {
  const h = harness(() => Promise.reject(new Error("Wispcraft relay timeout")));
  await assert.rejects(h.poll, /Wispcraft relay timeout/);
  assert.equal(h.calls.length, 11, `polled ${h.calls.length} times`);
});

test("authorization_pending keeps polling with the same code", async () => {
  const h = harness((url, init, n) =>
    n === 1
      ? Promise.resolve({ json: () => Promise.resolve({ error: "authorization_pending" }) })
      : ok("mc-token-3")
  );
  assert.equal(await h.poll, "mc-token-3");
  assert.equal(h.calls.length, 2);
  assert.equal(bodyCode(h.calls[1]), DEVICE_CODE);
});
