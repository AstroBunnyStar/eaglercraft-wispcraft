/**
 * Guards the two things a locked-down device gets wrong, both taken from the HBWMC launcher.
 *
 * 1. Device profile. A phone, an iPad in desktop mode and a 4 GB machine each get a name
 *    (desktop / desktop-low / mobile / mobile-low) and the launcher spends less on the relay sweep
 *    because of it. iPadOS reports a Macintosh user agent, so the touch point count has to decide
 *    that case; `?device=` overrides all of it, and an unknown value changes nothing.
 *
 * 2. Storage fallback. A browser that refuses localStorage - a managed profile, Safari with every
 *    cookie blocked, a sandboxed iframe - used to throw the client out of its startup, because the
 *    bundle reads wispcraft_wispurl while it is still loading. The probe in index.html installs a
 *    memory Storage in that case, and the same block is copied to the top of wispcraft.js by
 *    tools/patch-wispcraft.mjs so the game page survives it too. A browser whose storage works must
 *    be left completely alone.
 *
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const launcher = fs.readFileSync("index.html", "utf8");
const bundle = fs.readFileSync("wispcraft.js", "utf8");

function block(source, begin, end) {
  const at = source.indexOf(begin);
  const stop = source.indexOf(end, at);
  if (at < 0 || stop < 0) throw new Error(`${begin} is missing from the file`);
  return source.slice(at, stop + end.length);
}

const DEVICE = block(launcher, "/* <device-profile> */", "/* </device-profile> */");
const STORAGE = block(launcher, "/* <storage-fallback> */", "/* </storage-fallback> */");

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
  /* what an iPad reports when it asks for the desktop site: no "iPad" anywhere in the user agent */
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
  chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

function device({ ua = "", touch = 0, memory = 0, search = "", coarse = false, fine = true, screen = { width: 1440, height: 900 } } = {}) {
  const window = {
    navigator: { userAgent: ua, maxTouchPoints: touch, deviceMemory: memory },
    matchMedia: (query) => ({
      matches: query === "(pointer: coarse)" ? coarse : query === "(any-pointer: fine)" ? fine : false,
    }),
    screen,
    location: { search },
  };
  vm.runInContext(DEVICE, vm.createContext({ window }), { filename: "index.html#device-profile" });
  return window.WispDevice;
}

/* a stand-in for the browser's own Storage: the block tells the two apart by the interface tag, so
   this one carries it, exactly as `Object.prototype.toString.call(localStorage)` does in Chrome */
function memoryStorage() {
  const map = new Map();
  const store = {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(store, Symbol.toStringTag, { value: "Storage" });
  return store;
}

/* what play.html's compatibility check installs: a plain object, [object Object], that answers writes
   and forgets them when the page reloads */
function pageMemoryStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
}

function store(window) {
  vm.runInContext(STORAGE, vm.createContext({ window, Promise, setTimeout, clearTimeout }), {
    filename: "index.html#storage-fallback",
  });
  return window;
}

/* ------------------------------------------------------------------ device profile ---- */

test("a phone is mobile, and a 4 GB phone is mobile-low", () => {
  const phone = device({ ua: UA.iphone, touch: 5, coarse: true });
  assert.equal(phone.id, "mobile", "an iPhone with no memory report is plain mobile");
  assert.equal(phone.mobile, true);
  assert.equal(phone.lowMemory, false);
  assert.equal(phone.webkit, true, "every iOS browser runs WebKit");
  assert.equal(phone.small, true, "a phone is one of the two small profiles");
  assert.match(phone.text, /phone or tablet/);

  assert.equal(device({ ua: UA.android, touch: 5, memory: 4, coarse: true }).id, "mobile-low",
    "4 GB is the low-memory line Chromium rounds to");
  assert.equal(device({ ua: UA.android, touch: 5, memory: 8, coarse: true }).id, "mobile",
    "8 GB is not low memory");
  assert.equal(device({ ua: UA.android, touch: 5, memory: 8, coarse: true }).lowMemory, false);
});

test("an iPad in desktop mode is a tablet, not a Mac", () => {
  /* Safari on iPadOS asks for the desktop site and reports a Macintosh user agent; the touch points
     are the only thing that tells the two apart */
  const ipad = device({ ua: UA.ipad, touch: 5, coarse: true, screen: { width: 1024, height: 1366 } });
  assert.equal(ipad.mobile, true, "more than one touch point on /Macintosh/ is an iPad");
  assert.equal(ipad.id, "mobile");

  const mac = device({ ua: UA.mac, touch: 0, fine: true });
  assert.equal(mac.mobile, false, "a real Mac keeps the desktop profile");
  assert.equal(mac.id, "desktop");
  assert.equal(mac.webkit, true, "Safari is still WebKit");
  assert.equal(mac.small, false, "and it is not a small device");
});

test("a 4 GB computer steps down without being called a phone", () => {
  const low = device({ ua: UA.windows, touch: 0, memory: 4 });
  assert.equal(low.id, "desktop-low");
  assert.equal(low.mobile, false);
  assert.equal(low.lowMemory, true);
  assert.equal(low.small, true, "the sweep is cut for it too");
  assert.match(low.text, /4 GB RAM/);

  const big = device({ ua: UA.chrome, touch: 0, memory: 16 });
  assert.equal(big.id, "desktop");
  assert.equal(big.small, false);
  assert.equal(big.webkit, false, "Chrome is not the WebKit-only case");
});

test("a touch screen without a mouse is a tablet, a touch laptop is not", () => {
  const tablet = device({ ua: UA.windows, touch: 5, coarse: true, fine: false, screen: { width: 800, height: 1280 } });
  assert.equal(tablet.mobile, true, "coarse pointer, no fine pointer, a small screen");

  const laptop = device({ ua: UA.windows, touch: 10, coarse: false, fine: true, screen: { width: 1920, height: 1080 } });
  assert.equal(laptop.mobile, false, "a touchscreen laptop still has a mouse");
});

test("?device= forces a profile, and an unknown value changes nothing", () => {
  const forced = device({ ua: UA.windows, touch: 0, memory: 16, search: "?servers=1&device=mobile-low" });
  assert.equal(forced.id, "mobile-low");
  assert.equal(forced.forced, true);
  /* the array comes from the page's own realm, so it is compared by its text, not by identity */
  assert.equal(forced.reasons.join(" | "), "forced by ?device=mobile-low");

  const unknown = device({ ua: UA.windows, touch: 0, memory: 16, search: "?device=toaster" });
  assert.equal(unknown.id, "desktop", "an unknown profile is not a profile");
  assert.equal(unknown.forced, false);
});

/* ------------------------------------------------------------------ storage fallback ---- */

test("a working browser keeps the real localStorage and opens no database", async () => {
  const real = memoryStorage();
  real.setItem("wispcraft_wispurl", "wss://relay.example/wisp/");
  const window = store({ localStorage: real });

  assert.equal(window.__wispStorage.blocked, false, "nothing is replaced");
  assert.equal(window.localStorage, real, "the browser's own object is still the one in use");
  assert.equal(window.localStorage.getItem("wispcraft_wispurl"), "wss://relay.example/wisp/");
  assert.equal(await window.__wispStorage.ready, false, "nothing had to be read back");
});

test("a browser that throws on access gets a working memory storage", async () => {
  const window = {};
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() { const err = new Error("the operation is insecure"); err.name = "SecurityError"; throw err; },
  });
  store(window);

  assert.equal(window.__wispStorage.blocked, true, "the shim is in place");
  assert.equal(window.__wispStorage.why, "SecurityError", "and it says why");

  window.localStorage.setItem("wispcraft_wispurl", "wss://relay.example/wisp/");
  window.localStorage.setItem("wispcraft_pinned_java", "minemen.club");
  assert.equal(window.localStorage.getItem("wispcraft_wispurl"), "wss://relay.example/wisp/", "a value round trips");
  assert.equal(window.localStorage.length, 2, "both keys are counted");
  assert.equal(window.localStorage.key(1), "wispcraft_pinned_java", "and are addressable by index");

  window.localStorage.removeItem("wispcraft_wispurl");
  assert.equal(window.localStorage.getItem("wispcraft_wispurl"), null, "remove works");
  assert.equal(window.localStorage.length, 1);

  window.localStorage.setItem("a", 1);
  assert.equal(window.localStorage.getItem("a"), "1", "values are stored as strings, as Storage does");

  window.localStorage.clear();
  assert.equal(window.localStorage.length, 0, "clear empties it");
  assert.equal(await window.__wispStorage.ready, true, "with no IndexedDB the wait ends at once");
});

test("a browser that only refuses writes gets the shim too", async () => {
  /* Safari's private mode answers reads and throws on setItem; the probe writes on purpose so this
     case cannot pass for a working one */
  const window = {
    localStorage: {
      getItem: () => null,
      setItem() { const err = new Error("quota"); err.name = "QuotaExceededError"; throw err; },
      removeItem() {},
      clear() {},
      key: () => null,
      length: 0,
    },
  };
  store(window);

  assert.equal(window.__wispStorage.blocked, true);
  window.localStorage.setItem("k", "v");
  assert.equal(window.localStorage.getItem("k"), "v");
  assert.equal(await window.__wispStorage.ready, true);
});

/* A tiny IndexedDB stand-in: one store, one cursor, rows read back in insertion order. Enough for
   the hydration path, which only opens the database and walks a cursor. */
function fakeIndexedDB(rows) {
  const entries = Object.entries(rows);
  function storeApi() {
    return {
      put() {}, delete() {},
      openCursor() {
        const cursor = { result: null, onsuccess: null, onerror: null };
        let at = 0;
        const step = () => {
          if (at >= entries.length) { cursor.result = null; cursor.onsuccess && cursor.onsuccess(); return; }
          const [key, value] = entries[at++];
          cursor.result = { key, value, continue: step };
          cursor.onsuccess && cursor.onsuccess();
        };
        setTimeout(step, 0);
        return cursor;
      },
    };
  }
  return {
    open() {
      const request = { result: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      setTimeout(() => {
        request.result = { transaction: () => ({ objectStore: storeApi }) };
        request.onsuccess && request.onsuccess();
      }, 0);
      return request;
    },
  };
}

function blockedWindow(rows, extra = {}) {
  const window = { indexedDB: fakeIndexedDB(rows), ...extra };
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() { const err = new Error("the operation is insecure"); err.name = "SecurityError"; throw err; },
  });
  return window;
}

const SAVED = "wss://saved.example/wisp/";
const DEFAULT_RELAY = "wss://default.example/wisp/";

function fakeClient(calls, result = { ok: true }) {
  return {
    wispUrl: DEFAULT_RELAY,
    switchRelay(url, sessionOnly) {
      calls.push({ to: "switchRelay", url, sessionOnly });
      if (result && result.ok) this.wispUrl = url;
      return Promise.resolve(result);
    },
    setWispUrl(url) { calls.push({ to: "setWispUrl", url }); this.wispUrl = url; },
    /* patch 28: the bundle's own boot sign-in, callable after the storage copy arrives */
    __restoreAccount() { calls.push({ to: "__restoreAccount" }); return Promise.resolve(true); },
  };
}

test("a stored relay is applied once IndexedDB has been read back", async () => {
  const calls = [];
  const window = blockedWindow({ wispcraft_wispurl: SAVED }, { wispcraft: fakeClient(calls) });
  store(window);

  assert.equal(await window.__wispStorage.ready, true, "the copy was read back");
  assert.equal(calls.length, 1, "the stored relay is applied once, not on every tick");
  assert.equal(calls[0].to, "switchRelay", "the client is rebuilt on it, not just pointed at it");
  assert.equal(calls[0].url, SAVED, "and the relay is the stored one");
  assert.equal(calls[0].sessionOnly, true, "the switch does not rewrite storage it came from");
  assert.equal(window.wispcraft.wispUrl, SAVED, "the client now reports the stored relay");
});

test("a switch that does not take still moves the relay the join will dial", async () => {
  const calls = [];
  const window = blockedWindow({ wispcraft_wispurl: SAVED }, { wispcraft: fakeClient(calls, { ok: false }) });
  store(window);
  await window.__wispStorage.ready;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls[0].to, "switchRelay");
  assert.equal(calls[1] && calls[1].to, "setWispUrl", "connect_tcp reads wispUrl, so it is set directly");
  assert.equal(calls[1].url, SAVED);
  assert.equal(window.wispcraft.wispUrl, SAVED);
});

test("nothing is applied when there is nothing stored, or the URL already wins", async () => {
  const empty = [];
  const none = blockedWindow({}, { wispcraft: fakeClient(empty) });
  store(none);
  await none.__wispStorage.ready;
  assert.equal(empty.length, 0, "no stored relay, no switch");

  const forced = [];
  const url = blockedWindow(
    { wispcraft_wispurl: SAVED },
    { wispcraft: fakeClient(forced), location: { search: "?wisp=wss://from-url.example/wisp/" } },
  );
  store(url);
  await url.__wispStorage.ready;
  assert.equal(forced.length, 0, "a ?wisp= in the page wins over storage, as it does in the bundle");
});

test("a normal browser never touches the relay", async () => {
  const calls = [];
  const real = memoryStorage();
  real.setItem("wispcraft_wispurl", SAVED);
  const window = store({ localStorage: real, wispcraft: fakeClient(calls) });
  await window.__wispStorage.ready;

  assert.equal(window.__wispStorage.blocked, false, "nothing was replaced");
  assert.equal(calls.length, 0, "the bundle read the relay itself; there is nothing to restore");
});

test("a page's own memory store is adopted, not mistaken for working storage", async () => {
  /* play.html installs one of these before the bundle loads, so the write probe passes on it; left
     alone, the relay the player chose is gone on the next load, which is the bug this closes */
  const page = pageMemoryStore({ wispcraft_pinned_java: "minemen.club" });
  const calls = [];
  const window = { localStorage: page, indexedDB: fakeIndexedDB({ wispcraft_wispurl: SAVED }), wispcraft: fakeClient(calls) };
  store(window);

  assert.equal(window.__wispStorage.blocked, true, "the page's store is replaced with a persistent one");
  assert.equal(window.__wispStorage.why, "the page replaced localStorage");
  assert.notEqual(window.localStorage, page, "the shim took its place");
  assert.equal(window.localStorage.getItem("wispcraft_pinned_java"), "minemen.club",
    "what the page already held is carried over");

  await window.__wispStorage.ready;
  assert.equal(calls.length, 1, "and the stored relay is applied once the copy is read back");
  assert.equal(calls[0].url, SAVED);
});

test("a stored account list is read by name and signed in once the copy arrives", async () => {
  /* the bundle reads the list, the last used name and the relay as properties of localStorage, the
     way a real Storage answers, and it signs the last used account in while it is still loading - so
     on a blocked browser both the read and the sign-in had already gone by empty */
  const calls = [];
  const ACCOUNT = { username: "someone", token: "a.b.c", ms: "ms-token" };
  const window = blockedWindow(
    { wispcraft_accounts: JSON.stringify([ACCOUNT]), wispcraft_last_used_account: "someone" },
    { wispcraft: fakeClient(calls) },
  );
  store(window);

  assert.equal(await window.__wispStorage.ready, true, "the copy was read back");
  assert.equal(window.localStorage.wispcraft_accounts, JSON.stringify([ACCOUNT]),
    "the account list answers to its name after the copy, as it does in a real Storage");
  assert.equal(window.localStorage.wispcraft_last_used_account, "someone", "and so does the last one");
  assert.equal(window.localStorage.getItem("wispcraft_accounts"), JSON.stringify([ACCOUNT]),
    "the two ways of reading agree");
  const restored = calls.filter((call) => call.to === "__restoreAccount");
  assert.equal(restored.length, 1, "the client signs the stored account in, once, after the copy");
});

test("the account restore waits for a client that is not there yet", async () => {
  /* the launcher parses this block before the bundle it loads, so on the first pass there may be no
     window.wispcraft at all - the same retry the relay restore uses */
  const calls = [];
  const window = blockedWindow({ wispcraft_accounts: JSON.stringify([{ username: "someone", token: "a.b.c" }]) });
  store(window);
  assert.equal(await window.__wispStorage.ready, true);
  assert.equal(window.localStorage.wispcraft_accounts.includes("someone"), true, "the list is readable");

  window.wispcraft = fakeClient(calls);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.filter((call) => call.to === "__restoreAccount").length, 1,
    "the retry signs in once the bundle exists");
});

test("nothing is signed in when no account is stored, or one was signed out on purpose", async () => {
  const empty = [];
  const none = blockedWindow({}, { wispcraft: fakeClient(empty) });
  store(none);
  await none.__wispStorage.ready;
  assert.equal(empty.filter((call) => call.to === "__restoreAccount").length, 0, "an empty store signs nobody in");

  const signedOut = [];
  const off = blockedWindow(
    { wispcraft_accounts: JSON.stringify([{ username: "someone", token: "a.b.c" }]), wispcraft_last_used_account: "no-account" },
    { wispcraft: { ...fakeClient(signedOut), __restoreAccount() { signedOut.push({ to: "__restoreAccount" }); return Promise.resolve(false); } } },
  );
  store(off);
  await off.__wispStorage.ready;
  assert.equal(signedOut.filter((call) => call.to === "__restoreAccount").length, 1,
    "the client is asked, and its own rule declines: none was chosen");
});

test("a write by name is stored and read like a setItem", async () => {
  const window = blockedWindow({}, { wispcraft: fakeClient([]) });
  store(window);
  await window.__wispStorage.ready;

  window.localStorage.wispcraft_pinned_java = "minemen.club";
  assert.equal(window.localStorage.getItem("wispcraft_pinned_java"), "minemen.club", "a property write is a setItem");
  assert.equal(window.localStorage.length, 1, "and it counts");
  assert.equal("wispcraft_pinned_java" in window.localStorage, true, "a name it holds is in the store");
  delete window.localStorage.wispcraft_pinned_java;
  assert.equal(window.localStorage.wispcraft_pinned_java, undefined, "delete removes the key");
  assert.equal(window.localStorage.length, 0);
  assert.equal(window.localStorage.getItem, window.localStorage.getItem, "the methods stay methods");
});

test("the bundle carries the exact same block, at the top", () => {
  assert.ok(bundle.startsWith("/* <storage-fallback> */"),
    "wispcraft.js must carry the shim before the bundle reads wispcraft_wispurl");
  assert.equal(bundle.slice(0, STORAGE.length), STORAGE,
    "the copy in the bundle is the launcher's block, verbatim (tools/patch-wispcraft.mjs copies it)");
  assert.equal(bundle.split("/* <storage-fallback> */").length, 2, "exactly one copy");
});

test("the bundle publishes the boot sign-in, and still performs it at boot", () => {
  assert.ok(bundle.includes("A.__restoreAccount=function(){"),
    "tools/patch-wispcraft.mjs (patch 28) publishes the boot sign-in for the storage block");
  assert.ok(bundle.includes("};if(localStorage.wispcraft_accounts)A.__restoreAccount();"),
    "a normal browser still signs the last used account in while the bundle loads");
});