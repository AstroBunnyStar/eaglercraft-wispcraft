/**
 * Microsoft account connections have to keep working after the first day.
 *
 * The device-code sign-in asks Microsoft for `offline_access`, so the token response carries a
 * refresh token; the bundle used to keep only the access token, which expires, and the account
 * handler deleted an account when its profile refresh failed - so an account that had worked was
 * gone the next day, and a relay fault could remove it too.
 *
 * These cases hold the replacements:
 *   - the sign-in stores the refresh token, and the record carries it;
 *   - `__msRefresh` trades it for a new session, and says whether the refusal means "sign in again"
 *     or "try later";
 *   - a failing account refresh renews and keeps the account instead of deleting it;
 *   - the device-code poll waits out `slow_down` and explains an expired code.
 *
 * `__msRefresh` is cut out of the bundle between its markers and run in a vm with a scripted token
 * endpoint. Nothing here touches a real account, a token or the account store.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const js = fs.readFileSync("wispcraft.js", "utf8");
const page = fs.readFileSync("play.html", "utf8");

const at = js.indexOf("/* <ms-refresh> */");
const end = js.indexOf("/* </ms-refresh> */", at);
if (at < 0 || end < 0) throw new Error("the refresh helper is not in the bundle");
const refreshSource = js.slice(at + "/* <ms-refresh> */".length, end);

function refresh(response) {
  const calls = [];
  const A = {};
  const ctx = vm.createContext({
    A,
    UA: "the-client-id",
    Promise,
    String,
    Number,
    Object,
    JSON,
    Error,
    URLSearchParams,
    __authRetry: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({
        status: response.status,
        json: () => (response.json === undefined ? Promise.reject(new Error("not json")) : Promise.resolve(response.json)),
      });
    },
  });
  vm.runInContext(refreshSource, ctx, { filename: "wispcraft.js#ms-refresh" });
  return { A, calls };
}

test("a refresh token is traded for a session with the client's own scope", async () => {
  const { A, calls } = refresh({ status: 200, json: { access_token: "new-ms-token", refresh_token: "rotated" } });
  const grant = await A.__msRefresh("stored-refresh-token");
  assert.equal(grant.access_token, "new-ms-token");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "stored-refresh-token");
  assert.equal(body.get("client_id"), "the-client-id");
  assert.equal(body.get("scope"), "XboxLive.signin offline_access", "the scope the sign-in asked for");
});

test("a revoked or expired sign-in says the account has to be added again", async () => {
  const { A } = refresh({ status: 400, json: { error: "invalid_grant", error_description: "AADSTS70000: the refresh token has expired" } });
  await assert.rejects(A.__msRefresh("old"), (error) => {
    assert.equal(error.__msRefused, true, "the caller can tell a refusal from a fault");
    assert.match(error.message, /add the account again/i);
    assert.doesNotMatch(error.message, /<|>/);
    return true;
  });
});

test("an endpoint that cannot be reached is not reported as a refusal", async () => {
  const { A } = refresh({ status: 503, json: undefined });
  await assert.rejects(A.__msRefresh("still-good"), (error) => {
    assert.equal(error.__msRefused, false, "a transport fault must not sign the player out");
    assert.match(error.message, /503/);
    return true;
  });
});

test("an account without a refresh token says what to do instead of posting", async () => {
  const { A, calls } = refresh({ status: 200, json: {} });
  await assert.rejects(A.__msRefresh(""), /add it again/i);
  assert.equal(calls.length, 0);
});

test("the bundle keeps the refresh token and renews the account", () => {
  assert.match(js, /A\.__renewAccount=async function/, "the account can be renewed end to end");
  assert.match(js, /lastMsGrant=C/, "the token response is kept when the sign-in completes");
  assert.match(js, /refresh:\(window\.wispcraft\.lastMsGrant&&window\.wispcraft\.lastMsGrant\.refresh_token\)\|\|""/, "the record stores it");
  assert.match(js, /__renewAccount\(__acc\)/, "a failing account refresh renews");
  assert.doesNotMatch(js, /catch\(A\)\{console\.error\(A\),h\(\)\}/, "a failed refresh no longer deletes the account");
});

test("the device-code poll waits out slow_down and explains what it cannot wait for", () => {
  assert.match(js, /'slow_down'===__er/, "slow_down is waited out, not thrown");
  assert.match(js, /'expired_token'===__er/, "an expired code is named");
  assert.match(js, /'authorization_declined'===__er/, "a denial is named");
  assert.match(js, /Microsoft refused the sign-in: /, "everything else carries Microsoft's own reason");
});

test("the page renews a stale account before it asks for a new code", () => {
  assert.match(page, /function renewStale\(\)/, "the page has the renewal");
  assert.match(page, /var renewing = signedIn\(\) \? null : renewStale\(\);/, "it runs only when nothing is usable");
  assert.match(page, /renewing\.then\(function \(renewed\) \{ if \(!renewed\) start\(\); \}\)/, "a refusal falls through to the sign-in panel");
  assert.match(page, /wispcraft_renew_tried/, "one attempt per session, so a write that cannot land cannot loop");
});
