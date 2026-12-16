/**
 * Guards the launch decision in index.html - the part that decides whether the game is handed the
 * tab immediately or after a relay test. The page has no module system, so the controller script is
 * cut out of index.html and run in a vm with a fake DOM, storage and WispRelays.
 *
 * What it pins down:
 *   - a pass this browser recorded for the relay in use is trusted and costs no socket;
 *   - a fresh browser tests the relay and remembers the pass;
 *   - a verdict for another relay, an expired verdict, or one that could not sign in while the
 *     player is signed out is not trusted;
 *   - a failed test is not remembered, and one working relay is asked for instead of the whole
 *     sweep - that wait is what the player sees as a black screen;
 *   - a picked server is tested through the relay in use before the hand-off, a relay that cannot
 *     reach it is swapped for one that can, and a network where none reaches it still launches;
 *   - a server that nothing could reach is not tested again for a few minutes, so a filtered network
 *     does not pay the same pause on every launch;
 *   - the relays that failed for that server are remembered too, so the search does not ask the same
 *     dead relays again once the miss expires.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const CONTROLLER = scripts[scripts.length - 1];
assert.ok(
  /WispRelays/.test(CONTROLLER) && /location\.replace/.test(CONTROLLER),
  "the last inline script is the launch controller, not a block added after it",
);
const RELAY = "wss://relay.example/wisp/";
const OTHER = "wss://other.example/wisp/";
const VERDICT = "wispcraft_relay_check";
const NO_RELAY = "wispcraft_no_relay";
const MISSED = "wispcraft_relay_miss";
const FAILED = "wispcraft_relay_failed";

/** Timers are unref'd so a 9 s hard stop cannot keep the test process alive. */
function timer(fn, ms) {
  const handle = setTimeout(fn, ms);
  if (handle.unref) handle.unref();
  return handle;
}

function run({ store = {}, current = RELAY, probeResult, bestResult = null, reach = true } = {}) {
  const data = { ...store };
  const navigations = [];
  const probes = [];
  const best = [];
  const saved = [];
  const servers = [];
  const said = [];
  /* every line the page puts in the hint, in order: the relay note comes first, the row note after */
  const hint = {};
  Object.defineProperty(hint, "textContent", {
    get: () => said[said.length - 1] || "",
    set: (v) => said.push(String(v)),
  });

  const relays = {
    DEFAULT: RELAY,
    LIST: [RELAY, OTHER],
    host: (url) => { try { return new URL(url).host; } catch (e) { return String(url); } },
    current: () => current,
    set: (url) => { saved.push(url); return url; },
    probe: (url, timeout) => {
      probes.push({ url, timeout });
      return Promise.resolve(probeResult || { url, ok: true, signin: true, ms: 120 });
    },
    probeBest: (timeout, grace, needsSignin) => {
      best.push({ timeout, grace, needsSignin });
      return Promise.resolve(bestResult);
    },
    /* `reach` is the network's answer for a relay and the picked server: true, false or a function
       of the relay address */
    probeServer: (url, host, port, timeout) => {
      servers.push({ url, host, port, timeout });
      const ok = typeof reach === "function" ? !!reach(url) : reach !== false;
      return Promise.resolve({ url, host, port, ok, ms: 40, status: ok ? {} : null });
    },
  };

  const sandbox = {
    window: { WispRelays: relays },
    atob,
    document: { getElementById: () => hint },
    location: { replace: (target) => { navigations.push(target); } },
    localStorage: {
      getItem: (key) => (key in data ? data[key] : null),
      setItem: (key, value) => { data[key] = String(value); },
      removeItem: (key) => { delete data[key]; },
    },
    setTimeout: timer,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(CONTROLLER, sandbox, { filename: "index.html" });
  return { navigations, probes, best, saved, servers, said, data, hint };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const pass = (url = RELAY, at = Date.now(), signin = true) =>
  JSON.stringify({ url, ok: true, signin, at });

test("a relay this browser passed already is trusted without opening a socket", async () => {
  const run09 = run({ store: { [VERDICT]: pass() } });
  await settle();
  assert.deepEqual(run09.navigations, ["play.html"], "the game is handed the tab");
  assert.equal(run09.probes.length, 0, "no probe on a fresh pass");
});

test("a fresh browser tests the relay and remembers the pass", async () => {
  const started = run({});
  await settle();
  assert.equal(started.probes.length, 1, "one probe");
  assert.deepEqual(started.navigations, ["play.html"]);
  assert.equal(JSON.parse(started.data[VERDICT]).url, RELAY, "the pass is recorded for the relay used");
});

test("a pass recorded for another relay is not trusted", async () => {
  const changed = run({ store: { [VERDICT]: pass(OTHER) } });
  await settle();
  assert.equal(changed.probes.length, 1, "switching relay in game earns a fresh test");
  assert.deepEqual(changed.navigations, ["play.html"]);
});

test("a pass older than ten minutes is not trusted", async () => {
  const old = run({ store: { [VERDICT]: pass(RELAY, Date.now() - 11 * 60 * 1000) } });
  await settle();
  assert.equal(old.probes.length, 1);
});

test("a pass that could not sign in is not trusted while the player is signed out", async () => {
  const signedOut = run({ store: { [VERDICT]: pass(RELAY, Date.now(), false) } });
  await settle();
  assert.equal(signedOut.probes.length, 1, "sign-in would fail through that relay");
});

test("a signed-in player does not need the sign-in test to pass", async () => {
  const signedIn = run({
    store: {
      wispcraft_accounts: JSON.stringify([{ username: "someone", token: "t" }]),
      [VERDICT]: pass(RELAY, Date.now(), false),
    },
  });
  await settle();
  assert.equal(signedIn.probes.length, 0, "the cached pass is enough to launch");
  assert.deepEqual(signedIn.navigations, ["play.html"]);
});

test("an account whose token has expired counts as signed out", async () => {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const expired = `${b64u({ alg: "none" })}.${b64u({ exp: Math.floor(Date.now() / 1000) - 3600 })}.sig`;
  const run09 = run({
    store: {
      wispcraft_accounts: JSON.stringify([{ username: "someone", token: expired }]),
      [VERDICT]: pass(RELAY, Date.now(), false),
    },
  });
  await settle();
  assert.equal(run09.probes.length, 1, "an expired token cannot sign in, so the relay must be able to");
});

test("a failed test is not remembered and one working relay is found", async () => {
  const failed = run({
    store: { [VERDICT]: pass(OTHER) },
    probeResult: { url: RELAY, ok: false, signin: false, ms: 900 },
    bestResult: { url: OTHER, ok: true, signin: true, ms: 300 },
  });
  await settle();
  assert.equal(failed.probes.length, 1, "the saved relay was tested");
  assert.equal(failed.best.length, 1, "and one relay that can carry the session was asked for");
  assert.equal(failed.best[0].needsSignin, true, "signed out, so it must complete the handshake");
  assert.deepEqual(failed.saved, [OTHER], "the working relay is saved");
  assert.equal(JSON.parse(failed.data[VERDICT]).url, OTHER, "its pass is recorded");
  assert.deepEqual(failed.navigations, ["play.html"]);
});

test("no relay answering still launches, without saving anything", async () => {
  const none = run({ probeResult: { url: RELAY, ok: false, signin: false, ms: 400 } });
  await settle();
  assert.deepEqual(none.best, [{ timeout: 3000, grace: 500, needsSignin: true }], "one bounded search");
  assert.deepEqual(none.saved, [], "nothing to save");
  assert.deepEqual(none.navigations, ["play.html"], "the game still starts");
});

test("a network where nothing can sign in leaves a verdict for the page after it", async () => {
  /* the page after this one sweeps the same list with the same question; it reads this so a school
     network is not asked fifty sockets twice in a row */
  const none = run({ probeResult: { url: RELAY, ok: false, signin: false, ms: 400 } });
  await settle();
  const marked = JSON.parse(none.data[NO_RELAY] || "null");
  assert.equal(typeof marked?.at, "number", `the miss is recorded: ${JSON.stringify(none.data)}`);
  assert.deepEqual(none.navigations, ["play.html"], "the game still starts");
});

test("a relay that can sign in clears the recorded miss", async () => {
  const found = run({
    store: { [NO_RELAY]: JSON.stringify({ at: Date.now() - 30 * 1000 }) },
    probeResult: { url: RELAY, ok: false, signin: false, ms: 400 },
    bestResult: { url: OTHER, ok: true, signin: true, ms: 300 },
  });
  await settle();
  assert.equal(found.data[NO_RELAY], undefined, "this network is not held to an old miss");
  assert.deepEqual(found.saved, [OTHER]);
});

test("a signed-in player's failed test is not left as a miss for the page", async () => {
  /* a signed-in player only needs traffic, so this test cannot prove the network is blocked */
  const signedIn = run({
    store: { wispcraft_accounts: JSON.stringify([{ username: "someone", token: "t" }]) },
    probeResult: { url: RELAY, ok: false, signin: false, ms: 400 },
  });
  await settle();
  assert.equal(signedIn.data[NO_RELAY], undefined);
  assert.deepEqual(signedIn.navigations, ["play.html"]);
});

test("a pinned server with no client database still launches, and says the row was not added", async () => {
  /* no fetch and no indexedDB in this sandbox, so the SRV lookup and the write both fail: that must
     end in the hand-off, not in a launch held by a promise that was never made */
  const pinned = run({ store: { wispcraft_pinned_java: "blocksmc.com" } });
  await new Promise((resolve) => setTimeout(resolve, 1750));
  assert.deepEqual(pinned.navigations, ["play.html"], "the game is handed the tab");
  assert.ok(pinned.said.some((s) => /no server list/.test(s)),
    `the missing row is said: ${JSON.stringify(pinned.said)}`);
});

test("a recent pass never starts the search", async () => {
  const cached = run({ store: { [VERDICT]: pass() } });
  await settle();
  assert.equal(cached.best.length, 0, "a passed relay costs neither a probe nor a search");
});

/* The launch test asks example.com; the join asks the player's server. A relay can pass the first
   and fail the second, which the player meets as "Wisp destination host could not be reached". */

test("the picked server is tested through the relay in use before the hand-off", async () => {
  const pinned = run({ store: { wispcraft_pinned_java: "blocksmc.com" } });
  await settle();
  assert.deepEqual(pinned.servers.map((s) => `${s.host}:${s.port}`), ["blocksmc.com:25565"],
    "one status handshake for the picked server");
  assert.equal(pinned.servers[0].url, RELAY, "through the relay that would carry the join");
  assert.deepEqual(pinned.saved, [], "a relay that answers keeps its place");
  assert.equal(JSON.parse(pinned.data[VERDICT]).server, "blocksmc.com",
    "the pass names the server it was earned for");
});

test("a relay that cannot reach the server is swapped for one that can", async () => {
  const pinned = run({ store: { wispcraft_pinned_java: "blocksmc.com" }, reach: (url) => url !== RELAY });
  await settle();
  assert.deepEqual(pinned.saved, [OTHER], "the client is moved to the relay that answered");
  assert.deepEqual(pinned.servers.map((s) => s.url), [RELAY, OTHER], "the relay in use, then the search");
  assert.equal(JSON.parse(pinned.data[VERDICT]).url, OTHER);
  assert.equal(JSON.parse(pinned.data[VERDICT]).server, "blocksmc.com");
  assert.ok(pinned.said.some((s) => /could not carry blocksmc\.com here, so the client now uses other\.example/.test(s)),
    `the switch is said: ${JSON.stringify(pinned.said)}`);
});

test("a network where no relay reaches the server still launches", async () => {
  const pinned = run({ store: { wispcraft_pinned_java: "blocksmc.com" }, reach: false });
  await settle();
  assert.deepEqual(pinned.saved, [], "no relay is saved as if it worked");
  assert.ok(pinned.said.some((s) => /no relay answered for blocksmc\.com just now/.test(s)),
    `the failed test is said: ${JSON.stringify(pinned.said)}`);
  await new Promise((resolve) => setTimeout(resolve, 1750));
  assert.deepEqual(pinned.navigations, ["play.html"], "singleplayer still starts");
});

test("a pass earned for this server costs no socket", async () => {
  const cached = run({
    store: {
      wispcraft_pinned_java: "blocksmc.com",
      [VERDICT]: JSON.stringify({ url: RELAY, ok: true, signin: true, at: Date.now(), server: "blocksmc.com" }),
    },
  });
  await settle();
  assert.equal(cached.probes.length, 0, "no launch test");
  assert.equal(cached.servers.length, 0, "no server test");
});

test("a pass earned for another server is not trusted", async () => {
  const other = run({
    store: {
      wispcraft_pinned_java: "blocksmc.com",
      [VERDICT]: JSON.stringify({ url: RELAY, ok: true, signin: true, at: Date.now(), server: "minemen.club" }),
    },
  });
  await settle();
  assert.equal(other.servers.length, 1, "the new server is tested");
  assert.equal(other.servers[0].host, "blocksmc.com");
});

/* A filtered network refuses the same server every time. The first miss is remembered for that
   server, so the next launch is handed over at once instead of searching again for the same answer. */

const pinnedStore = (extra = {}) => ({ wispcraft_pinned_java: "blocksmc.com", ...extra });

test("a server nothing reached is remembered for a few minutes", async () => {
  const miss = run({ store: pinnedStore(), reach: false });
  await settle();
  const noted = JSON.parse(miss.data[MISSED] || "null");
  assert.equal(noted?.server, "blocksmc.com", `the miss names its server: ${JSON.stringify(miss.data)}`);
  assert.equal(typeof noted?.at, "number", "and when it was seen");
});

test("the next launch for that server costs no test, and says why", async () => {
  const miss = run({ store: pinnedStore(), reach: false });
  await settle();
  const again = run({ store: miss.data, reach: false });
  await settle();
  assert.equal(again.probes.length, 0, "no launch test");
  assert.equal(again.servers.length, 0, "no server test, so no pause");
  assert.ok(again.said.some((s) => /no relay test for blocksmc\.com this time/.test(s)),
    `the skip is said: ${JSON.stringify(again.said)}`);
  await new Promise((resolve) => setTimeout(resolve, 3300));
  assert.deepEqual(again.navigations, ["play.html"], "the game is handed the tab");
});

test("a miss recorded for one server does not skip another", async () => {
  const other = run({
    store: pinnedStore({ [MISSED]: JSON.stringify({ server: "minemen.club", at: Date.now() }) }),
  });
  await settle();
  assert.equal(other.servers.length, 1, "this server is tested on its own");
  assert.equal(other.servers[0].host, "blocksmc.com");
});

test("a miss older than five minutes is not trusted", async () => {
  const old = run({
    store: pinnedStore({ [MISSED]: JSON.stringify({ server: "blocksmc.com", at: Date.now() - 6 * 60 * 1000 }) }),
    reach: false,
  });
  await settle();
  assert.ok(old.servers.length >= 1, "the network may have changed, so the server is tested");
  assert.equal(old.servers[0].url, RELAY, "starting with the relay in use");
});

/* A filtered network fails the same relays for the same server. Once the miss expires the launch is
   tested again, but not against the relays this browser already saw fail for that server. */

const failedStore = (target, urls, at = Date.now()) =>
  JSON.stringify({ [target]: Object.fromEntries(urls.map((url) => [url, at])) });

test("a relay that failed for the server is remembered", async () => {
  const first = run({ store: pinnedStore(), reach: false });
  await settle();
  const failed = JSON.parse(first.data[FAILED] || "{}")["blocksmc.com"] || {};
  assert.equal(typeof failed[RELAY], "number", `the relay in use is recorded: ${JSON.stringify(first.data)}`);
  assert.equal(typeof failed[OTHER], "number", "and so is the one the search tried");
});

test("once the miss expires, the dead relays are not asked again", async () => {
  const first = run({ store: pinnedStore(), reach: false });
  await settle();
  const next = { ...first.data };
  delete next[MISSED];
  const again = run({ store: next, reach: false });
  await settle();
  assert.equal(again.probes.length, 0, "the relay in use is known dead for this server");
  assert.equal(again.servers.length, 0, "the search does not pay for either dead relay");
  assert.ok(again.said.some((s) => /no relay answered for blocksmc\.com just now/.test(s)),
    `the empty search is said: ${JSON.stringify(again.said)}`);
});

test("a dead relay for one server is still asked about another", async () => {
  const other = run({
    store: { wispcraft_pinned_java: "minemen.club", [FAILED]: failedStore("blocksmc.com", [RELAY]) },
  });
  await settle();
  assert.equal(other.servers[0].url, RELAY, "a failure belongs to the server it was seen for");
});

test("a failure older than five minutes is asked again, and its pass clears it", async () => {
  const old = run({
    store: pinnedStore({ [FAILED]: failedStore("blocksmc.com", [RELAY], Date.now() - 6 * 60 * 1000) }),
  });
  await settle();
  assert.equal(old.servers[0].url, RELAY, "the old failure is not trusted");
  assert.equal(JSON.parse(old.data[FAILED] || "{}")["blocksmc.com"], undefined,
    "the pass removes the record");
});

/* The key is one object, so a server read for only a moment would otherwise stay in it for good, and
   every server ever tried would add a key that nothing removes. */
test("a server with no live failure left is dropped from the store", async () => {
  const store = pinnedStore({
    [FAILED]: JSON.stringify({
      "old.example": { [RELAY]: Date.now() - 6 * 60 * 1000 },
      "minemen.club": { [OTHER]: Date.now() },
    }),
  });
  const checked = run({ store });
  await settle();
  const kept = JSON.parse(checked.data[FAILED] || "{}");
  assert.deepEqual(Object.keys(kept), ["minemen.club"],
    `only the server with a live failure stays: ${JSON.stringify(kept)}`);
  assert.equal(typeof kept["minemen.club"][OTHER], "number", "and its live entry is untouched");
});

test("a relay that reaches the server clears the miss", async () => {
  const found = run({
    store: pinnedStore({ [MISSED]: JSON.stringify({ server: "blocksmc.com", at: Date.now() - 6 * 60 * 1000 }) }),
  });
  await settle();
  assert.equal(found.servers.length, 1, "the old miss is tested again");
  assert.equal(found.data[MISSED], undefined, "the pass clears it, so nothing is skipped later");
});

/* The directory rows are data the picker trusts: each one is written straight into the client's
   server list, so a row with a scheme, a port or a slash in it would produce a row that cannot be
   dialled. They are bare domains - SRV is resolved by the page at pick time - and no host repeats. */
test("every directory row is a bare host with a name and a note", () => {
  const rows = [...html.matchAll(/\{ name: "([^"]+)", host: "([^"]+)", note: "([^"]+)"(, joinable: false)? \}/g)]
    .map((m) => ({ name: m[1], host: m[2], note: m[3], joinable: !m[4] }));

  assert.ok(rows.length >= 7, `the directory holds ${rows.length} rows`);
  for (const row of rows) {
    assert.match(row.host, /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i, `${row.name}: ${row.host} is a bare host`);
    assert.doesNotMatch(row.host, /:\/\/|\/|:\d+$/, `${row.name}: no scheme, path or port`);
    assert.ok(row.note.length >= 8, `${row.name} says something about itself`);
  }
  const hosts = rows.map((row) => row.host);
  assert.equal(new Set(hosts).size, hosts.length, "no duplicate hosts");
  assert.ok(hosts.includes("blocksmc.com"), "the first row BlocksMC stays in the list");
  assert.ok(hosts.includes("originrealms.com") && hosts.includes("manacube.com"),
    "the two rows measured through a relay are listed");
  const blocked = rows.filter((row) => !row.joinable).map((row) => row.host);
  assert.deepEqual(blocked, ["play.cubecraft.net"],
    "the one row this client cannot join says so, and no other row does");
});

/* A row stays listed because its note is worth reading; what goes is the button that would write a row
   the client cannot use. */
test("the unjoinable row is listed without a working Play button", () => {
  assert.match(CONTROLLER, /textContent = server\.joinable === false \? "Cannot join" : "Play"/);
  assert.match(CONTROLLER, /play\.disabled = true/);
  assert.match(CONTROLLER, /if \(server\.joinable !== false\) choose\(server\.host\)/,
    "the click is guarded as well as the button");
});

/* With ?servers=1 the picker holds the launch and nothing is tested until a pick, so the
   "Checking the Wisp relay" line must not overwrite the choose-a-server line that the picker
   shows. */
test("?servers=1 keeps the choose-a-server line instead of the relay wait", () => {
  assert.match(CONTROLLER, /if \(!hold\) say\(pinned\(\) \? /,
    "the relay wait line is skipped while the picker holds the launch");
  assert.doesNotMatch(CONTROLLER, /say\(pinned\(\) && !hold \?/, "the old unconditional line is gone");
});
