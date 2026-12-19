/**
 * Guards the identity and skin seeding the head script in play.html performs:
 *   - a fresh profile gets the account's skin seeded, exactly once;
 *   - a profile that already carries a skin is never rewritten;
 *   - with no cached profile there is nothing to seed;
 *   - a legacy 64x32 skin is completed with the client's own 13 region copies;
 *   - the checked-in legacy fixtures still match tools/make-legacy-fixtures.mjs;
 *   - a guest name the engine writes during boot cannot replace the account's;
 *   - a texture that cannot be fetched leaves the profile alone;
 *   - a skin that is not 64 wide is ignored;
 *   - the seeded reload happens at most once per session;
 *   - seeding never rewrites or drops the stored accounts.
 *
 * The head script is extracted from play.html at run time, so this test tracks the real
 * client rather than a copy of it. Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";

import { expectedJson, legacyPixels } from "../tools/make-legacy-fixtures.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLAY = path.join(ROOT, "play.html");
const FIXTURES = path.join(ROOT, "test", "fixtures");

const ACCOUNT = "Lunamix_";
const GUEST = "Guest_71c8cc41";
const TEXTURE = "http://textures.minecraft.net/texture/aa7e06956482c2e36150d947acd643a3933d5a95e738acd8f61e952ad470e14f";
const BLOB_BYTES = 16573;
const SKIN_BYTES = 16384;

/* ---------------------------------------------------------------- fixtures ---- */

/** Minimal reader for the fixture's 8-bit RGBA PNG (all five filter types). */
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  let off = 8, width = 0, height = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("latin1");
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.deepEqual([data[8], data[9]], [8, 6], "fixture is 8-bit RGBA");
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else assert.equal(filter, 0, `unknown PNG filter ${filter}`);
      cur[x] = v & 255;
    }
  }
  return { width, height, data: out };
}

/* ------------------------------------------------------------ client harness ---- */

let head = null;
function headScript() {
  if (head) return head;
  const html = fs.readFileSync(PLAY, "utf8");
  /* More than one inline script can sit in the page (the single-file build inlines the wispcraft
     bundle ahead of this one), so pick the block that owns the seeding by what it does. */
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  head = blocks.find((body) => body.includes("wispcraft_accounts") && body.includes("wispcraft_skin_reloaded"));
  assert.ok(head, "play.html has the inline seeding script");
  assert.ok(head.length > 5000, "head script looks complete");
  return head;
}

class Storage {
  constructor(entries) { this.m = new Map(entries || []); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

/* A store that answers a read and throws on the write: Safari in private mode and a page opened
   from a downloaded file behave this way, and a guard that cannot be recorded cannot bound a
   reload - so the page must not reload at all. */
class ReadOnly extends Storage {
  setItem() { throw new Error('SecurityError: "sessionStorage" is not writable'); }
}

const solidSkin = () => new Uint8ClampedArray(64 * 64 * 4).fill(0x7f);

/**
 * Runs the client's head script against a fake browser. The stub bitmap mirrors the pixel
 * buffer, so a 64x32 buffer exercises the legacy conversion. Timers stay inert: the test
 * measures the first boot, not the sign-in watcher.
 */
function run(entries, {
  pixels = solidSkin(),
  bitmap,
  session = [],
  sessionBroken = false,
  localBroken = false,
  cookies = "blocked",
  cookie,
  hash = "",
  file = false,
  response = { ok: true, status: 200, blob: () => null },
} = {}) {
  const stats = { fetches: 0, reloads: 0, replaceState: 0, replaceStateThrew: 0 };
  const localStorage = localBroken ? new ReadOnly(entries) : new Storage(entries);
  const sessionStorage = sessionBroken ? new ReadOnly(session) : new Storage(session);
  const jar = Object.assign({}, cookie || {});
  const loc = {
    protocol: "https:",
    pathname: "/play.html",
    search: "",
    reload() { stats.reloads++; },
  };
  let addrHash = hash;
  /* a browser normalises what is put in location.hash to "#..."; the page's last-resort writer
     sets it bare, exactly as it does on a downloaded file:// page */
  Object.defineProperty(loc, "hash", {
    enumerable: true,
    get() { return addrHash; },
    set(v) { addrHash = String(v || "") === "" ? "" : "#" + String(v).replace(/^#/, ""); },
  });
  const doc = {
    readyState: "complete",
    addEventListener() {},
    querySelector() { return null; },
    getElementById() { return null; },
    createElement() {
      return {
        getContext: () => ({
          drawImage() {},
          getImageData: () => ({ data: pixels }),
        }),
      };
    },
  };
  /* a browser that refuses cookies answers every write with nothing - the probe in the page has to
     notice that, so the setter keeps nothing unless this run asked for a working jar */
  Object.defineProperty(doc, "cookie", {
    configurable: true,
    get() {
      return cookies === true ? Object.keys(jar).map((k) => k + "=" + jar[k]).join("; ") : "";
    },
    set(v) {
      if (cookies !== true) return;
      const first = String(v).split(";")[0], eq = first.indexOf("=");
      if (eq < 0) return;
      const k = first.slice(0, eq), val = first.slice(eq + 1);
      const age = /max-age=(\d+)/.exec(String(v));
      if (!val || (age && age[1] === "0")) delete jar[k];
      else jar[k] = val;
    },
  });
  const context = {
    Storage,
    btoa,
    atob,
    localStorage,
    sessionStorage,
    window: { wispcraft: { authstore: { user: { name: ACCOUNT, skins: [{ state: "ACTIVE", url: TEXTURE, variant: "SLIM" }] } } } },
    document: doc,
    history: {
      replaceState(_state, _title, url) {
        stats.replaceState++;
        if (file) {
          /* a file:// document has an opaque origin and may not replace its URL - only the hash writer
             in the page is left, and that is what the hash fallback has to be tested through */
          stats.replaceStateThrew++;
          throw new Error("SecurityError: a file:// document may not replace its URL");
        }
        const at = String(url).indexOf("#");
        loc.hash = at < 0 ? "" : String(url).slice(at);
      },
    },
    location: loc,
    fetch: () => { stats.fetches++; return Promise.resolve(response); },
    createImageBitmap: () => Promise.resolve(bitmap || { width: 64, height: pixels.length / (64 * 4) }),
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval() {},
  };
  vm.createContext(context);
  vm.runInContext(headScript(), context, { filename: "play.html head" });
  return {
    stats,
    localStorage,
    sessionStorage,
    blob: () => localStorage.getItem("_eaglercraftX.p"),
    line: () => context.window.__wispcraftBoot,
    shown: () => context.window.__wispcraftBootShown,
    hash: () => loc.hash,
    win: () => context.window,
    fullBright: () => context.window.__wispcraftFullBright,
  };
}

const accountEntries = () => [
  ["wispcraft_accounts", JSON.stringify([{ username: ACCOUNT, token: "a.b.c", ms: "" }])],
  ["wispcraft_last_used_account", ACCOUNT],
  ["wispcraft_profile_cache", JSON.stringify({ name: ACCOUNT, skins: [{ state: "ACTIVE", url: TEXTURE, variant: "SLIM" }], capes: [] })],
];

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const latin1 = (b64) => Buffer.from(b64, "base64").toString("latin1");
const i32 = (raw, at) => (raw.charCodeAt(at) << 24) | (raw.charCodeAt(at + 1) << 16) | (raw.charCodeAt(at + 2) << 8) | raw.charCodeAt(at + 3);

/** Pulls the NBT skin payload out of the blob the way the client lays it out. */
function skinOf(b64) {
  const raw = latin1(b64);
  const at = raw.indexOf("\u0007\u0000\u0004data");
  assert.ok(at > -1, "blob carries a data field");
  const len = i32(raw, at + 7);
  return { raw, len, bytes: Buffer.from(raw.substr(at + 11, len), "latin1") };
}

/** Rewrites the blob's username field the way a stale guest profile would carry it. */
function renameInBlob(b64, name) {
  const raw = latin1(b64);
  const sig = "\u0008\u0000\u0008username";
  const at = raw.indexOf(sig);
  assert.ok(at > -1, "blob carries a username field");
  const lenAt = at + sig.length;
  return btoa(
    raw.slice(0, lenAt) +
    String.fromCharCode((name.length >> 8) & 255, name.length & 255) + name +
    raw.slice(lenAt + 2 + ((raw.charCodeAt(lenAt) << 8) | raw.charCodeAt(lenAt + 1)))
  );
}

/* ---------------------------------------------------------------------- tests ---- */

test("fresh profile gets the account skin seeded once", async () => {
  const client = run(accountEntries());
  await settle();

  const blob = client.blob();
  assert.ok(blob, "a profile blob was written");
  const { raw, len, bytes } = skinOf(blob);
  assert.equal(raw.length, BLOB_BYTES, "blob layout is unchanged");

  const skinsAt = raw.indexOf("\u0009\u0000\u0005skins");
  assert.ok(skinsAt > -1, "skins list present");
  assert.equal(raw.charCodeAt(skinsAt + 8), 10, "skins list holds one compound entry");

  assert.equal(len, SKIN_BYTES, "skin payload is 16,384 bytes");
  assert.deepEqual([...bytes.subarray(0, 4)], [0x7f, 0x7f, 0x7f, 0x7f], "pixels stored as A,R,G,B");

  assert.equal(raw.charCodeAt(raw.indexOf("\u0001\u0000\u0005model") + 8), 1, "slim model preserved");
  assert.equal(i32(raw, raw.indexOf("presetSkin") + 10), -1, "presetSkin disabled");
  assert.equal(i32(raw, raw.indexOf("customSkin") + 10), 0, "customSkin flagged");
  assert.equal(raw.substr(raw.indexOf("username") + 10, ACCOUNT.length), ACCOUNT, "username preserved");

  assert.equal(client.stats.fetches, 1, "one fetch");
  assert.equal(client.stats.reloads, 1, "one reload");
});

test("a profile that already carries a skin is left untouched", async () => {
  const first = run(accountEntries());
  await settle();
  const blob = first.blob();

  const later = run(accountEntries().concat([["_eaglercraftX.p", blob]]));
  await settle();

  assert.equal(later.stats.fetches, 0, "no network");
  assert.equal(later.stats.reloads, 0, "no reload loop");
  assert.equal(later.blob(), blob, "blob untouched");
});

test("no cached profile means nothing to seed", async () => {
  const client = run(accountEntries().filter(([k]) => k !== "wispcraft_profile_cache"));
  await settle();

  assert.equal(client.stats.fetches, 0, "does not fetch without a profile");
  assert.ok(!client.blob() || latin1(client.blob()).length < 400, "only a name-only blob, no skin invented");
});

test("legacy 64x32 skin is completed exactly as the client's converter does", async () => {
  const png = decodePng(fs.readFileSync(path.join(FIXTURES, "legacy64x32.png")));
  assert.deepEqual([png.width, png.height], [64, 32], "fixture is a legacy skin");

  const expected = Buffer.from(JSON.parse(fs.readFileSync(path.join(FIXTURES, "legacy-expected.json"), "utf8")).argb, "base64");
  assert.equal(expected.length, SKIN_BYTES, "reference skin is 16,384 bytes");

  const client = run(accountEntries(), { pixels: new Uint8ClampedArray(png.data) });
  await settle();

  const { len, bytes } = skinOf(client.blob());
  assert.equal(len, SKIN_BYTES, "legacy skin expanded to 64x64");
  const mismatched = expected.findIndex((byte, i) => bytes[i] !== byte);
  assert.equal(mismatched, -1, `first mismatching byte at offset ${mismatched}`);
});

test("checked-in legacy fixtures match the tracked generator", () => {
  const png = decodePng(fs.readFileSync(path.join(FIXTURES, "legacy64x32.png")));
  assert.deepEqual([png.width, png.height], [64, 32], "fixture is a legacy skin");

  const pixels = legacyPixels();
  const drift = pixels.findIndex((byte, i) => png.data[i] !== byte);
  assert.equal(drift, -1, `legacy64x32.png differs from the generator at byte ${drift}`);

  const onDisk = fs.readFileSync(path.join(FIXTURES, "legacy-expected.json"), "utf8");
  assert.ok(
    onDisk === expectedJson(),
    "legacy-expected.json is stale; run node tools/make-legacy-fixtures.mjs",
  );
});

test("a guest name written during boot cannot replace the account's", async () => {
  const client = run(accountEntries());
  await settle();
  const seeded = client.blob();
  const store = client.localStorage;

  store.setItem("_eaglercraftX.username", btoa(GUEST));
  assert.equal(latin1(store.getItem("_eaglercraftX.username")), ACCOUNT, "guest write is pinned");

  store.setItem("_eaglercraftX.username", "");
  assert.equal(latin1(store.getItem("_eaglercraftX.username")), ACCOUNT, "blank write is pinned too");

  store.setItem("_eaglercraftX.p", renameInBlob(seeded, GUEST));
  assert.equal(store.getItem("_eaglercraftX.p"), seeded, "guest name in the blob is rewritten back");
});

test("a texture that cannot be fetched leaves the profile alone", async () => {
  const client = run(accountEntries(), { response: { ok: false, status: 500, blob: () => null } });
  await settle();

  assert.equal(client.stats.fetches, 1, "one attempt, no retry loop");
  assert.equal(client.stats.reloads, 0, "nothing to reload for");
  assert.ok(!latin1(client.blob()).includes("\u0007\u0000\u0004data"), "no skin is invented");
});

test("a skin of the wrong size is ignored", async () => {
  const client = run(accountEntries(), { bitmap: { width: 32, height: 32 } });
  await settle();

  assert.equal(client.stats.reloads, 0, "nothing to reload for");
  assert.ok(!latin1(client.blob()).includes("\u0007\u0000\u0004data"), "the resized texture is not stored");
});

test("the seeded reload happens at most once per session", async () => {
  const client = run(accountEntries(), { session: [["wispcraft_skin_reloaded", "1"]] });
  await settle();

  assert.equal(skinOf(client.blob()).len, SKIN_BYTES, "the skin is still written");
  assert.equal(client.stats.reloads, 0, "no second reload in the same session");
});

test("a browser that will not remember a reload is not reloaded", async () => {
  /* the guard read answers but the guard write throws, which is how a private window and a page
     opened from disk behave: a reload that cannot be recorded cannot be bounded, so none happens */
  const client = run(accountEntries(), { sessionBroken: true });
  await settle();

  assert.equal(client.stats.reloads, 0, "no reload that could not be remembered");
  assert.equal(skinOf(client.blob()).len, SKIN_BYTES, "the skin is still seeded");
});

test("the page stops reloading itself once the burst budget is spent", async () => {
  const now = Date.now();
  const recent = JSON.stringify([0, 1, 2, 3, 4, 5].map((i) => now - 1000 - i * 100));
  const client = run(accountEntries().concat([["wispcraft_reload_log", recent]]));
  await settle();

  assert.equal(client.stats.reloads, 0, "six reloads inside ten minutes use the budget up");
  assert.equal(skinOf(client.blob()).len, SKIN_BYTES, "the work before the reload still happens");
  assert.equal(client.sessionStorage.getItem("wispcraft_skin_reloaded"), null,
    "a refused attempt does not spend the guard for the session");
});

test("a reload log older than the window does not count", async () => {
  const old = JSON.stringify([Date.now() - 11 * 60 * 1000, Date.now() - 30 * 60 * 1000]);
  const client = run(accountEntries().concat([["wispcraft_reload_log", old]]));
  await settle();

  assert.equal(client.stats.reloads, 1, "a new session may still reload once");
});

test("the first boot is counted but not drawn over the game", async () => {
  const client = run(accountEntries());
  await settle();

  assert.match(client.line(), /^wispcraft boot 1 /, "the first boot counts itself");
  assert.match(client.line(), /last self-reload: none/, "nothing has recorded a reload yet");
  assert.equal(client.shown(), false, "an ordinary first visit shows no line");
  assert.equal(JSON.parse(client.localStorage.getItem("wispcraft_boot_log")).n, 1,
    "the count is written where the next boot reads it");
});

test("a boot after the page's own reload names the reason and counts the boot", async () => {
  /* what a tab reloaded by this code leaves behind: a count and the reason it wrote before going */
  const client = run(accountEntries().concat([
    ["wispcraft_boot_log", JSON.stringify({ n: 6, at: Date.now() - 3000, why: "wispcraft_namefixed" })],
  ]));
  await settle();

  assert.match(client.line(), /^wispcraft boot 7 /, "the boot counter carries over");
  assert.match(client.line(), /previous boot \d+s ago/, "the gap since the last boot is shown");
  assert.match(client.line(), /last self-reload: name/, "the recorded reason is named");
  assert.equal(client.shown(), true, "a recorded reload is worth drawing");
  assert.equal(JSON.parse(client.localStorage.getItem("wispcraft_boot_log")).n, 7,
    "seven boots recorded");
});

test("a boot the browser reloaded carries a count and no reason", async () => {
  /* no reason key: this is what a tab the browser threw away and reopened looks like */
  const client = run(accountEntries().concat([
    ["wispcraft_boot_log", JSON.stringify({ n: 12, at: Date.now() - 4000 })],
  ]));
  await settle();

  assert.match(client.line(), /^wispcraft boot 13 /, "the count still climbs");
  assert.match(client.line(), /last self-reload: none/, "and nothing claims this code did it");
  assert.equal(client.shown(), true, "a reboot seconds ago is worth drawing");
});

test("a player who comes back later is not shown anything", async () => {
  /* ten minutes on is a returning player loading the page once, not the page reloading itself */
  const later = run(accountEntries().concat([
    ["wispcraft_boot_log", JSON.stringify({ n: 40, at: Date.now() - 600000 })],
  ]));
  await settle();

  assert.match(later.line(), /^wispcraft boot 41 /, "the count is still kept for a report");
  assert.equal(later.shown(), false, "nothing is drawn over the game");
});

function fakeGl() {
  const gl = {
    UNIFORM_BUFFER: 35345,
    ARRAY_BUFFER: 34962,
    STATIC_DRAW: 35044,
    calls: [],
    bufferData(target, data, usage) { this.calls.push(["bufferData", target, data, usage]); },
    bufferSubData(target, offset, data, srcOffset, length) { this.calls.push(["bufferSubData", target, offset, data, srcOffset, length]); },
  };
  return gl;
}

const lastSub = (gl) => gl.calls.filter((c) => c[0] === "bufferSubData").pop();
const lastData = (gl) => gl.calls.filter((c) => c[0] === "bufferData").pop();

/* Minecraft's lightmap settings: the 23-float std140 block "LightmapInfo" the lightmap shader reads */
function lightmapBlock() {
  const a = new Float32Array(23);
  a[0] = 0.24; a[1] = 1.4; a[2] = 0; a[3] = 0; a[4] = 0; a[5] = 0.5;
  a[8] = 0.85; a[9] = 0.55; a[10] = 1;
  a[12] = 0.48; a[13] = 0.48; a[14] = 1;
  a[16] = 0.04; a[17] = 0.04; a[18] = 0.04;
  a[20] = 0.6; a[21] = 0.6; a[22] = 0.6;
  return a;
}

test("the lightmap uniform block is rewritten to full light", async () => {
  const client = run(accountEntries());
  await settle();
  const gl = fakeGl();
  const hooked = client.win().__wispcraftFullBrightHook(gl);
  assert.equal(hooked, gl, "the same context comes back");
  assert.equal(client.fullBright().installed, true, "the uniform upload methods were intercepted");

  const block = lightmapBlock();
  /* the client leaves stray values in the std140 padding words (it never writes them) */
  block[6] = 1258; block[7] = 702; block[19] = 702;
  const before = Array.from(block);
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, block);
  const out = lastSub(gl)[3];
  assert.notEqual(out, block, "a new array is uploaded, the caller's block is not changed");
  assert.deepEqual(Array.from(block), before, "the client's own block is left alone");
  assert.equal(out.length, 23, "still the 23-float LightmapInfo block");
  assert.equal(out[0], block[0], "SkyFactor keeps its shape");
  assert.equal(out[1], block[1], "BlockFactor keeps its shape");
  assert.equal(out[2], block[2], "NightVisionFactor is untouched");
  assert.equal(out[3], 0, "DarknessScale is cleared");
  assert.equal(out[4], 0, "BossOverlayWorldDarkeningFactor is cleared");
  assert.equal(out[5], block[5], "BrightnessFactor keeps the client's gamma value");
  for (const i of [8, 9, 10, 12, 13, 14]) assert.equal(out[i], 0, "sky/block light tint " + i + " is cleared");
  for (const i of [16, 17, 18]) assert.equal(out[i], 1, "ambient " + i + " is white");
  for (const i of [20, 21, 22]) assert.equal(out[i], block[i], "NightVisionColor " + i + " is untouched");
  assert.equal(out[6], 1258, "padding word 6 is copied through");
  assert.equal(out[7], 702, "padding word 7 is copied through");
  assert.equal(out[19], 702, "padding word 19 is copied through");
  assert.equal(client.fullBright().hits, 1, "and counted");
  assert.equal(client.fullBright().proven, "lightmap", "the block that matched is remembered");

  /* every other uniform upload is passed through untouched */
  const projection = new Float32Array(16).fill(2);
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, projection);
  assert.equal(lastSub(gl)[3], projection, "a 16-float projection block is not the lightmap");
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 64, block);
  assert.equal(lastSub(gl)[3], block, "an upload that does not start at byte 0 is not the lightmap");
  hooked.bufferSubData(hooked.ARRAY_BUFFER, 0, block);
  assert.equal(lastSub(gl)[3], block, "a vertex buffer upload is not the lightmap");
  const wide = new Float32Array(24);
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, wide);
  assert.equal(lastSub(gl)[3], wide, "a block of another size is left alone");
  const other = new Uint8Array(92);
  hooked.bufferSubData(hooked.ARRAY_BUFFER, 0, other);
  assert.equal(lastSub(gl)[3], other, "a byte buffer on another target is left alone");

  client.fullBright().off();
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, block);
  assert.equal(lastSub(gl)[3], block, "switched off, the block is untouched");
});

test("bufferData and the sub-range form rewrite the same lightmap block", async () => {
  const client = run(accountEntries());
  await settle();
  const gl = fakeGl();
  const hooked = client.win().__wispcraftFullBrightHook(gl);
  const block = lightmapBlock();

  hooked.bufferData(hooked.UNIFORM_BUFFER, block, hooked.STATIC_DRAW);
  const first = lastData(gl);
  assert.equal(first[1], hooked.UNIFORM_BUFFER, "still a uniform buffer upload");
  assert.equal(first[3], hooked.STATIC_DRAW, "the usage hint is kept");
  assert.equal(first[2].length, 23, "the rewritten block");
  assert.equal(first[2][16], 1, "white ambient");
  assert.equal(first[2][0], block[0], "SkyFactor keeps its shape");

  /* a bigger buffer with the block as a sub-range (srcOffset/length in floats) */
  const holder = new Float32Array(40);
  holder.set(block, 5);
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, holder, 5, 23);
  const sub = lastSub(gl);
  assert.equal(sub[3].length, 23, "only the 23-float range is uploaded");
  assert.equal(sub[3][16], 1, "white ambient");

  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, holder, 5, 10);
  const part = lastSub(gl);
  assert.equal(part[3], holder, "a 10-float range is left alone");
  assert.equal(part[4], 5, "and passed through with its own arguments");

  /* the client really sends the block as raw bytes over its heap (an Int8Array view) */
  const heap = new ArrayBuffer(256);
  const raw = new Int8Array(heap, 32, 92);
  raw.set(new Int8Array(block.buffer, block.byteOffset, 92));
  hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, raw);
  const bytes = lastSub(gl);
  assert.equal(bytes[3].byteLength, 92, "still a 92-byte block");
  assert.equal(bytes[3][16], 1, "white ambient from the byte view");
});

test("the brightness slider mixes the lightmap between the original and full white", async () => {
  const client = run(accountEntries());
  await settle();
  const gl = fakeGl();
  const hooked = client.win().__wispcraftFullBrightHook(gl);
  const block = lightmapBlock();
  const send = () => hooked.bufferSubData(hooked.UNIFORM_BUFFER, 0, block);
  send();
  assert.equal(client.fullBright().brightness, 100, "default brightness is full white");
  assert.equal(lastSub(gl)[3][16], 1, "white ambient at 100");
  assert.equal(lastSub(gl)[3][12], 0, "no sky tint left at 100");

  client.fullBright().brightness = 50;
  send();
  const half = lastSub(gl)[3];
  assert.notEqual(half, block, "half brightness changes the block");
  assert.ok(Math.abs(half[16] - (block[16] * 0.5 + 0.5)) < 1e-6, "ambient halfway to white");
  assert.ok(Math.abs(half[12] - block[12] * 0.5) < 1e-6, "sky colour kept at half strength");
  assert.ok(Math.abs(half[8] - block[8] * 0.5) < 1e-6, "block light kept at half strength");
  assert.ok(Math.abs(half[3] - block[3] * 0.5) < 1e-6, "darkness scale kept at half strength");
  assert.equal(half[0], block[0], "the light factors keep their shape");
  assert.equal(half[5], block[5], "the gamma term keeps its shape");
  assert.ok(half[16] > block[16] && half[16] < 1, "dark pixels are lifted but not flattened");

  client.fullBright().brightness = 0;
  send();
  assert.equal(lastSub(gl)[3], block, "zero brightness leaves the original block");

  client.fullBright().brightness = 100;
  send();
  assert.equal(lastSub(gl)[3][16], 1, "100 is full white again");
});

test("full bright off from storage hands the context back untouched", async () => {
  const client = run(accountEntries().concat([["wispcraft_fullbright", "0"]]));
  await settle();
  const gl = fakeGl();
  assert.equal(client.win().__wispcraftFullBrightHook(gl), gl, "the game's own context");
  assert.equal(client.fullBright().patched, 0, "nothing was intercepted");
  assert.equal(gl.bufferSubData.name, "bufferSubData", "the context keeps its own methods");
});

test("both stores refusing writes still counts boots, in a cookie", async () => {
  /* a private window or a locked-down profile: the two storage APIs throw on write, the jar works */
  const client = run(accountEntries(), {
    localBroken: true,
    sessionBroken: true,
    cookies: true,
    cookie: { wispcraft_boot_log: encodeURIComponent(JSON.stringify({ n: 3, at: Date.now() - 2000 })) },
  });
  await settle();

  assert.match(client.line(), /^wispcraft boot 4 /, "the cookie carries the count over");
  assert.match(client.line(), /previous boot \d+s ago/, "the gap comes with it");
  assert.doesNotMatch(client.line(), /keeps no count/, "the counter is really kept");
  assert.equal(client.shown(), true, "a boot after the first is shown");
});

test("a page that refuses cookies and both stores falls back to the URL hash", async () => {
  /* file:// is exactly this: no storage, no cookie, and history.replaceState throwing, so only the
     location.hash writer in the page can keep the count across the reload */
  const client = run(accountEntries(), {
    localBroken: true,
    sessionBroken: true,
    file: true,
    hash: "#wispcraft_boot=" + encodeURIComponent(JSON.stringify({ n: 8, at: Date.now() - 2000 })),
  });
  await settle();

  assert.match(client.line(), /^wispcraft boot 9 /, "the hash carries the count over");
  assert.equal(client.stats.replaceStateThrew, 1, "the URL was replaced the only way file:// allows");
  assert.match(client.hash(), /^#wispcraft_boot=/, "the new count is written back to the hash");
  assert.match(decodeURIComponent(client.hash()), /"n":9/, "and it is this boot");
  assert.doesNotMatch(client.line(), /keeps no count/, "the counter is really kept");
  assert.equal(client.shown(), true, "a boot after the first is shown");
});

test("seeding never rewrites or drops the stored accounts", async () => {
  const entries = accountEntries();
  const seeded = run(entries);
  await settle();
  assert.equal(seeded.localStorage.getItem("wispcraft_accounts"), entries[0][1], "account list untouched");

  const failing = run(entries, { response: { ok: false, status: 401, blob: () => null } });
  await settle();
  assert.equal(failing.localStorage.getItem("wispcraft_accounts"), entries[0][1], "a failed refresh keeps the account");
});
