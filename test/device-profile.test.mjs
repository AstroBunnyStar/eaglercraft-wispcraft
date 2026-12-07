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

function memoryStorage() {
  const map = new Map();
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

test("the bundle carries the exact same block, at the top", () => {
  assert.ok(bundle.startsWith("/* <storage-fallback> */"),
    "wispcraft.js must carry the shim before the bundle reads wispcraft_wispurl");
  assert.equal(bundle.slice(0, STORAGE.length), STORAGE,
    "the copy in the bundle is the launcher's block, verbatim (tools/patch-wispcraft.mjs copies it)");
  assert.equal(bundle.split("/* <storage-fallback> */").length, 2, "exactly one copy");
});