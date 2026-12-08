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
 *   - the settings say whether the saved account can still join, and when its token runs out;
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

/* ---- the line under the Microsoft Accounts picker ---- */
const healthAt = js.indexOf("function __healthTokenExp");
const healthEnd = js.indexOf("function __healthFind");
if (healthAt < 0 || healthEnd < 0) throw new Error("the account line is not in the bundle");
const healthSource = js.slice(healthAt, healthEnd);

/* the line reads the clock, so the clock is fixed for the test */
function health(nowMs) {
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() {
      return nowMs;
    }
  }
  const ctx = vm.createContext({ Date: FixedDate, JSON, String, Number, Math, atob });
  vm.runInContext(healthSource, ctx, { filename: "wispcraft.js#account-health" });
  return ctx.__healthText;
}

const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
const epoch = (date) => Math.floor(date.getTime() / 1000);

/* the line answers the two questions the picker left open: can it still join, and until when */
test("an account with a live token says it can join, and when the token ends", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const text = health(now.getTime())({ token: jwt({ exp: epoch(now) + 6 * 3600 }), refresh: "r" });
  assert.match(text, /^Can join online servers: the token runs out in 6 h \(at /);
});

test("an account whose token ran out says so, and points at Renew when a renewal is stored", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const withRefresh = health(now.getTime())({ token: jwt({ exp: epoch(now) - 2 * 3600 }), refresh: "r" });
  assert.match(withRefresh, /^Cannot join online servers: the token ran out 2 h ago \(at /);
  assert.match(withRefresh, /press Renew/);
  const without = health(now.getTime())({ token: jwt({ exp: epoch(now) - 2 * 3600 }), refresh: "" });
  assert.match(without, /add the account again/);
  assert.doesNotMatch(without, /Renew/, "a Renew button that cannot work must not be promised");
});

test("a live token without a renewal warns that the account will have to be added again", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const text = health(now.getTime())({ token: jwt({ exp: epoch(now) + 3600 }), refresh: "" });
  assert.match(text, /^Can join online servers: the token runs out in 1 h \(at /);
  assert.match(text, /no renewal is stored/);
});

test("a record with no usable token, or no account, cannot claim to be able to join", () => {
  const text = health(Date.now());
  assert.match(text({ token: "not-a-jwt", refresh: "r" }), /no saved Minecraft token/);
  assert.equal(text(null), "");
  assert.equal(text(undefined), "");
});

test("the line sits under the picker, and Renew calls the renewal instead of asking for a code", () => {
  assert.match(js, /<\/select>\\n\s*<p id="account_health"><\/p>/, "the line is directly under the picker");
  assert.match(js, /id="renewbutton" disabled>Renew</, "the button exists");
  const renew = js.slice(js.indexOf("function __healthRenew"), js.indexOf("/* </account-health> */"));
  assert.match(renew, /window\.wispcraft\.__renewAccount\(__acc\)/, "Renew trades the stored refresh token");
  assert.doesNotMatch(renew, /HA\(|addbutton|devicecode/, "Renew never starts a device-code sign-in");
  assert.match(js, /i\.addEventListener\("change",__healthUpdate\)/, "picking an account updates the line");
  assert.match(js, /localStorage\.wispcraft_last_used_account=fI\.user\.name,__healthUpdate\(\)/, "adding an account updates it too");
  assert.match(js, /document\.exitFullscreen\(\)\.catch\(\(\)=>\{\}\),__healthUpdate\(\)/, "opening the panel re-reads the clock");
});

/* ---- Renew squeezes the stored token, and the line above it is the confirmation ---- */
const blockAt = js.indexOf("function __healthTokenExp");
const blockEnd = js.indexOf("/* </account-health> */");
if (blockAt < 0 || blockEnd < 0) throw new Error("the account block is not in the bundle");
const blockSource = js.slice(blockAt, blockEnd);

/* the whole block in a vm: a fake picker, a fake panel and a renewal that writes back the way
   `__renewAccount` does. Nothing here touches a real account, a token or the account store. */
function panel({ accounts, selected, grant, nowMs }) {
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() {
      return nowMs;
    }
  }
  const elements = {
    "#account_select": { value: selected },
    "#account_health": { textContent: "" },
    "#renewbutton": { disabled: false },
    "#account_status": { textContent: "" },
  };
  const store = { accounts, last: selected };
  const renewals = [];
  const ctx = vm.createContext({
    Date: FixedDate,
    JSON,
    String,
    Number,
    Math,
    atob,
    document: { querySelector: (selector) => elements[selector] || null },
    window: {
      wispcraft: {
        __renewAccount: (account) => {
          renewals.push(account);
          account.ms = grant.ms;
          account.token = grant.token;
          return Promise.resolve(grant);
        },
        describeError: (error) => String((error && error.message) || error),
      },
    },
    fI: {},
    localStorage: {
      get wispcraft_last_used_account() {
        return store.last;
      },
      set wispcraft_last_used_account(value) {
        store.last = value;
      },
    },
  });
  ctx.jI = () => store.accounts;
  vm.runInContext(blockSource, ctx, { filename: "wispcraft.js#account-health" });
  return { ctx, elements, store, renewals };
}

test("Renew trades the stored token, clears its working line and leaves the line saying it can join", async () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const record = { username: "Alpha", token: jwt({ exp: epoch(now) - 3600 }), refresh: "r", ms: "old-ms" };
  const fresh = jwt({ exp: epoch(now) + 6 * 3600 });
  const { ctx, elements, store, renewals } = panel({
    accounts: [record],
    selected: "Alpha",
    grant: { ms: "new-ms", token: fresh, user: { name: "Alpha" } },
    nowMs: now.getTime(),
  });
  const done = ctx.__healthRenew();
  assert.equal(elements["#renewbutton"].disabled, true, "the button is off while the renewal runs");
  assert.equal(elements["#account_status"].textContent, "Renewing the saved sign-in...", "the panel says it is working");
  await done;
  assert.equal(elements["#account_status"].textContent, "", "the working line is cleared, not replaced by a status");
  assert.match(
    elements["#account_health"].textContent,
    /^Can join online servers: the token runs out in 6 h \(at /,
    "the line above is the confirmation that the renewed token works"
  );
  assert.equal(elements["#renewbutton"].disabled, false, "a renewal is still stored, so Renew stays usable");
  assert.equal(renewals.length, 1, "one renewal, not a device-code sign-in");
  assert.equal(renewals[0], record, "Renew uses the record the picker shows");
  assert.equal(ctx.fI.msToken, "new-ms", "the live session takes the renewed Microsoft token");
  assert.equal(ctx.fI.yggToken, fresh, "and the renewed Minecraft token");
  assert.equal(ctx.fI.user.name, "Alpha");
  assert.equal(store.last, "Alpha", "the renewed account stays the picker's choice for the next boot");
});

test("the page renews a stale account before it asks for a new code", () => {
  assert.match(page, /function renewStale\(\)/, "the page has the renewal");
  assert.match(page, /var renewing = signedIn\(\) \? null : renewStale\(\);/, "it runs only when nothing is usable");
  assert.match(page, /renewing\.then\(function \(renewed\) \{ if \(!renewed\) begin\(\); \}\)/, "a refusal falls through to the network check, then the sign-in panel");
  assert.match(page, /wispcraft_renew_tried/, "one attempt per session, so a write that cannot land cannot loop");
});
