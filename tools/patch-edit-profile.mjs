#!/usr/bin/env node
/**
 * Applies and checks the Edit Profile settings move inside the client's compiled wasm string pool
 * in play.html.
 *
 * The Wisp and skin settings now live in the Edit Profile panel (`wispcraft.js`, opened from the
 * title screen's Edit Profile icon by the page's `wispcraft-edit-profile` script). The separate
 * "Wisp Settings" entry inside the client is compiled Java code; it is shown only when the
 * `relay.wispcraftAvailable` JS interop answers true. That interop is one string in the wasm string
 * pool, so it is rewritten here to answer false and the entry disappears.
 *
 * The guidance strings that pointed at "Wisp Settings" now point at "Edit Profile". The pool keeps
 * its exact byte size: the edited strings are a little shorter, and the spare bytes are given back
 * as leading indentation of the internal Lua helper script (gl.program) in the same pool. Lua
 * ignores indentation, so the script behaves exactly the same. The wasm module keeps its length
 * and both data segments keep their offsets; the edited module is validated before it is written.
 *
 * Usage:
 *   node tools/patch-edit-profile.mjs            # patch ./play.html
 *   node tools/patch-edit-profile.mjs --check    # verify only, no writes
 *   node tools/patch-edit-profile.mjs --file path/to/play.html
 *
 * Exit codes: 0 patched already / patch applied, 1 --check found the patch missing,
 *             2 the page or wasm shape is not what this script expects.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const file = path.resolve(opt("--file", "play.html"));
const checkOnly = flag("--check");

/* the JS interop that decides whether the in-game Wisp Settings entry is shown */
const AVAILABLE_OLD = "{var w=globalThis.wispcraft;return !!w&&typeof w.showSettingsUI==='function';}";
const AVAILABLE_NEW = "{return false;}" + " ".repeat(AVAILABLE_OLD.length - "{return false;}".length);

/* guidance strings that named the removed entry */
const GUIDANCE = [
  ["Set a valid Wisp URL in Wisp Settings", "Set a valid Wisp URL in Edit Profile"],
  [
    "The Wispcraft endpoint is missing or invalid. Open Multiplayer > Wisp Settings, configure its Wisp URL, then reload the link.",
    "The Wispcraft endpoint is missing or invalid. Open Edit Profile, configure its Wisp URL, then reload the link.",
  ],
  [
    "This saved server uses WISP, but the Wispcraft Wisp Server endpoint is unavailable. Configure it in Wisp Settings, then reload the link.",
    "This saved server uses WISP, but the Wispcraft Wisp Server endpoint is unavailable. Configure it in Edit Profile, then reload the link.",
  ],
  [
    "Wispcraft account is not ready. Select or sign in to your account in Wisp Settings, then reconnect.",
    "Wispcraft account is not ready. Select or sign in to your account in Edit Profile, then reconnect.",
  ],
  [
    "Wispcraft returned an invalid Minecraft profile. Sign in again in Wisp Settings.",
    "Wispcraft returned an invalid Minecraft profile. Sign in again in Edit Profile.",
  ],
  [
    "This link requires an available Wispcraft Wisp Server endpoint. Open Multiplayer > Wisp Settings, configure the script endpoint, then reload the link.",
    "This link requires an available Wispcraft Wisp Server endpoint. Open Edit Profile, configure the script endpoint, then reload the link.",
  ],
];

const BALLAST_HEAD = "local gl = gl\nfunction gl.program(";
const BASE64_LINE = 262144;
/* quality 9 keeps the repack under a minute and still lands within a kilobyte of the old size;
   the client decodes the payload with the same brotli decoder either way */
const BROTLI_PARAMS = {
  [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
  [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
  [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
};

const lines = [];
function fail(message) {
  console.error(`[fail] ${message}`);
  process.exit(2);
}

let html;
try {
  html = fs.readFileSync(file, "utf8");
} catch (err) {
  fail(`cannot read ${file}: ${err.message}`);
}
const blockRe = /(<script type="application\/octet-stream" id="eag-inline-wasm-br" data-size=")(\d+)(">\n)([^<]+)(\n<\/script>)/;
const block = html.match(blockRe);
if (!block) fail(`${path.basename(file)} has no eag-inline-wasm-br payload`);
const oldSize = Number(block[2]);
const oldBr = Buffer.from(block[4].replace(/\s+/g, ""), "base64");
if (oldBr.length !== oldSize) fail(`payload data-size ${oldSize} does not match ${oldBr.length} decoded bytes`);

let wasm;
try {
  wasm = zlib.brotliDecompressSync(oldBr);
} catch (err) {
  fail(`the wasm payload did not decompress: ${err.message}`);
}

function parseSections(b) {
  let p = 8;
  const secs = [];
  const leb = () => {
    let r = 0, s = 0, x;
    do { x = b[p++]; r |= (x & 127) << s; s += 7; } while (x & 128);
    return r >>> 0;
  };
  while (p < b.length) {
    const headerStart = p;
    const id = b[p++];
    const size = leb();
    const payloadStart = p;
    secs.push({ id, size, headerStart, payloadStart, end: payloadStart + size });
    p += size;
  }
  if (p !== b.length) fail("wasm sections do not end at the file end");
  return secs;
}
function parseData(b, sec) {
  let p = sec.payloadStart;
  const leb = () => {
    let r = 0, s = 0, x;
    do { x = b[p++]; r |= (x & 127) << s; s += 7; } while (x & 128);
    return r >>> 0;
  };
  const sleb = () => {
    let r = 0, s = 0, x;
    do { x = b[p++]; r |= (x & 127) << s; s += 7; } while (x & 128);
    if (s < 32 && (x & 64)) r |= -1 << s;
    return r;
  };
  const n = leb();
  const segs = [];
  for (let k = 0; k < n; k++) {
    const flags = leb();
    let memOff = null;
    if (flags === 0 || flags === 2) {
      const op = b[p++];
      if (op !== 0x41) fail(`unexpected data segment offset instruction 0x${op.toString(16)}`);
      memOff = sleb();
      if (b[p++] !== 0x0b) fail("data segment offset expression did not end");
    }
    const size = leb();
    const data = b.slice(p, p + size);
    p += size;
    segs.push({ flags, memOff, data });
  }
  if (p !== sec.end) fail("data section has trailing bytes");
  return segs;
}
function encLeb(n) {
  const a = [];
  do { let x = n & 127; n >>>= 7; if (n) x |= 128; a.push(x); } while (n);
  return Buffer.from(a);
}
function readLebAt(buf, pos) {
  let r = 0, s = 0, x;
  do { x = buf[pos++]; r |= (x & 127) << s; s += 7; } while (x & 128);
  return { v: r >>> 0, next: pos };
}

const secs = parseSections(wasm);
const dataSec = secs.find((s) => s.id === 11);
if (!dataSec) fail("wasm has no data section");
const segs = parseData(wasm, dataSec);
if (segs.length !== 2 || segs[0].flags !== 0 || segs[0].memOff !== 0 || segs[1].flags !== 0) {
  fail("wasm data section is not the two active segments this patch expects");
}
const pool = segs[0].data;

const entries = [];
{
  let q = 0, i = 0;
  while (q < pool.length) {
    const prefixAt = q;
    const { v: len, next } = readLebAt(pool, q);
    let e = next, u = 0;
    while (u < len && e < pool.length) {
      const c = pool[e];
      const l = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
      e += l;
      u += l === 4 ? 2 : 1;
    }
    if (u !== len || e > pool.length) fail("string pool entry length does not fit");
    entries.push({ i, prefixAt, dataAt: next, charLen: len, byteLen: e - next });
    q = e;
    i++;
  }
  if (q !== pool.length) fail("string pool did not end at the segment boundary");
}
const textOf = (e) => pool.subarray(e.dataAt, e.dataAt + e.byteLen).toString("utf8");
const matches = (pred) => entries.filter((e) => pred(textOf(e)));
const normalizeIndent = (text) => text.split("\n").map((line) => line.replace(/^ +/, "")).join("\n");

const available = matches((t) => t === AVAILABLE_OLD || t === AVAILABLE_NEW);
if (available.length !== 1) fail(`expected one wispcraftAvailable interop string, found ${available.length}`);
const changedGuidance = GUIDANCE.filter(([old]) => matches((t) => t === old).length === 1);
const doneGuidance = GUIDANCE.filter(([, next]) => matches((t) => t === next).length === 1);
const patched =
  textOf(available[0]) === AVAILABLE_NEW &&
  doneGuidance.length === GUIDANCE.length &&
  changedGuidance.length === 0;
if (patched) {
  lines.push("[ok]   the separate Wisp Settings entry is hidden and the guidance names Edit Profile");
  for (const line of lines) console.log(line);
  if (checkOnly) console.log(`\n[check] ${path.basename(file)} carries the Edit Profile settings move.`);
  else console.log(`\n[done] ${path.basename(file)} already up to date, nothing written.`);
  process.exit(0);
}
if (checkOnly) {
  console.log("[missing] the wasm still shows the separate Wisp Settings entry; run tools/patch-edit-profile.mjs");
  process.exit(1);
}
for (const [old, next] of GUIDANCE) {
  const found = matches((t) => t === old).length;
  if (found !== 1) {
    /* a string that is already the new text is fine; anything else means the bundle is different */
    if (matches((t) => t === next).length !== 1) {
      fail(`expected one ${JSON.stringify(old.slice(0, 48))} string, found ${found}`);
    }
  }
}

/* patch-credit may already have put leading indentation in front of the helper, so match inside */
const ballast = matches((t) => t.includes(BALLAST_HEAD));
if (ballast.length !== 1) fail(`expected one Lua gl.program helper string, found ${ballast.length}`);

const edits = new Map();
let delta = 0;
const setEdit = (entry, text) => {
  const was = textOf(entry);
  if (was === text) return;
  edits.set(entry.i, text);
  delta += Buffer.byteLength(text, "utf8") - entry.byteLen;
};
if (textOf(available[0]) !== AVAILABLE_NEW) {
  /* same length: no delta */
  edits.set(available[0].i, AVAILABLE_NEW);
}
for (const [old, next] of GUIDANCE) {
  const hit = matches((t) => t === old);
  if (hit.length === 1) setEdit(hit[0], next);
}

const ballastText = textOf(ballast[0]);
let adjustedBallast = ballastText;
if (delta > 0) {
  let removed = 0;
  adjustedBallast = ballastText
    .split("\n")
    .map((line) => {
      let k = 0;
      while (k < line.length && line[k] === " " && removed < delta) { k++; removed++; }
      return line.slice(k);
    })
    .join("\n");
  if (removed !== delta) fail(`the Lua helper cannot give back ${delta} indentation spaces (only ${removed})`);
} else if (delta < 0) {
  adjustedBallast = " ".repeat(-delta) + ballastText;
}
if (normalizeIndent(adjustedBallast) !== normalizeIndent(ballastText)) {
  fail("adjusting the Lua helper would change more than leading indentation");
}
if (adjustedBallast !== ballastText) edits.set(ballast[0].i, adjustedBallast);

const parts = [];
let last = 0;
for (const e of entries.filter((x) => edits.has(x.i))) {
  const text = edits.get(e.i);
  parts.push(pool.subarray(last, e.prefixAt), encLeb(text.length), Buffer.from(text, "utf8"));
  last = e.dataAt + e.byteLen;
}
parts.push(pool.subarray(last));
const newPool = Buffer.concat(parts);
if (newPool.length !== pool.length) fail(`the pool changed size by ${newPool.length - pool.length} bytes`);

const newDataPayload = Buffer.concat([
  encLeb(2),
  Buffer.from([0x00, 0x41]), encLeb(0), Buffer.from([0x0b]), encLeb(newPool.length), newPool,
  Buffer.from([0x00, 0x41]), encLeb(segs[1].memOff), Buffer.from([0x0b]), encLeb(segs[1].data.length), segs[1].data,
]);
const newWasm = Buffer.concat([
  wasm.subarray(0, dataSec.headerStart),
  Buffer.from([0x0b]), encLeb(newDataPayload.length), newDataPayload,
  wasm.subarray(dataSec.end),
]);
if (newWasm.length !== wasm.length) fail("the wasm module changed size");
try {
  if (typeof WebAssembly === "object" && typeof WebAssembly.validate === "function" && !WebAssembly.validate(newWasm)) {
    fail("the edited wasm module does not validate, nothing written");
  }
} catch (e) {}

const newBr = zlib.brotliCompressSync(newWasm, { params: BROTLI_PARAMS });
const b64 = newBr.toString("base64");
const wrapped = [];
for (let i = 0; i < b64.length; i += BASE64_LINE) wrapped.push(b64.slice(i, i + BASE64_LINE));
const newBlock = `${block[1]}${newBr.length}${block[3]}${wrapped.join("\n")}${block[5]}`;
const newHtml = html.slice(0, block.index) + newBlock + html.slice(block.index + block[0].length);
if (!blockRe.test(newHtml)) fail("rebuilt page does not match the payload shape");

fs.writeFileSync(file, newHtml);
lines.push(`[fix]  the separate Wisp Settings entry now answers false (hidden)`);
lines.push(`[fix]  guidance strings name Edit Profile (${GUIDANCE.length} strings)`);
lines.push(`[fix]  gave ${-delta} spare bytes back to the internal Lua helper indentation (the pool size is unchanged)`);
lines.push(`[fix]  wasm payload ${oldSize} -> ${newBr.length} brotli bytes`);
for (const line of lines) console.log(line);
console.log(`\n[done] wrote ${file} (${newHtml.length} chars)`);
