#!/usr/bin/env node
/**
 * Applies and checks the editor credit inside the client's compiled wasm string pool in play.html.
 *
 * The client is a TeaVM WebAssembly build whose Java string constants live in one length-prefixed
 * pool at the start of the wasm data section, followed by raw data (version JSON, en_US language
 * JSON) that the compiled code addresses by absolute memory offset. A plain string edit would move
 * those addresses and corrupt the JSON at boot, so the patch keeps the pool and the wasm byte size
 * exactly the same:
 *
 *   - the Credits screen line "Made by ArchMC" gets a second line, "Edited by Lunamix_";
 *   - the title screen line "Rewritten by %s" becomes "Rewritten by %s | Edited by Lunamix_";
 *   - the difference in length is taken from, or given back to, the leading indentation spaces of
 *     an internal Lua helper script (gl.program) that also lives in the pool. Lua ignores
 *     indentation, so the script behaves exactly the same.
 *
 * An earlier revision of this patch put a bracketed alias after the editor name in the Credits
 * line. That alias is removed now: a page carrying the earlier string is migrated in place (the
 * old string is recognised by its shape, never by the alias text), the shorter Credits line gives
 * its spare bytes back to the Lua helper's indentation and the pool keeps its exact size.
 *
 * The pool stays the same byte length, both data segments keep their offsets and sizes, and the
 * wasm module keeps its length. The edited wasm is brotli-compressed again and put back into the
 * `eag-inline-wasm-br` payload of play.html, with `data-size` updated and the same base64 wrapping.
 *
 * Usage:
 *   node tools/patch-credit.mjs            # patch ./play.html
 *   node tools/patch-credit.mjs --check    # verify only, no writes
 *   node tools/patch-credit.mjs --file path/to/play.html
 *
 * Exit codes: 0 patched already / patch applied, 1 --check found the credit missing or stale,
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

const MADE_BY_OLD = "\nMade by ArchMC";
const MADE_BY_NEW = "\nMade by ArchMC\nEdited by Lunamix_";
const REWRITTEN_OLD = "Rewritten by %s";
const REWRITTEN_NEW = "Rewritten by %s | Edited by Lunamix_";
/* an earlier revision of this patch put a bracketed alias after the editor name; that alias is
   removed now and the old string is recognised by this shape only */
const CREDIT_WITH_ALIAS = /^\nMade by ArchMC\nEdited by Lunamix_ \([^)]*\)$/;
const BALLAST_HEAD = "local gl = gl\nfunction gl.program(";
const BASE64_LINE = 262144;
/* brotli settings for the edited payload: quality 11, 4 MiB window, text mode (the fastest of the
   quality-11 settings measured on the 111 MB module: 253 s, and slightly smaller than generic) */
const BROTLI_PARAMS = {
  [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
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

/* ---------------------------------------------------------------- wasm data section */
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

/* parse the TeaVM string pool: LEB char count + UTF-8 bytes (a 4-byte char is 2 UTF-16 units) */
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

const legacyCredit = matches((t) => CREDIT_WITH_ALIAS.test(t));
const madeByDone = matches((t) => t === MADE_BY_NEW).length === 1;
const rewrittenDone = matches((t) => t === REWRITTEN_NEW).length === 1;
if (madeByDone && rewrittenDone && legacyCredit.length === 0) {
  lines.push("[ok]   the title screen and the Credits screen carry the Lunamix_ credit");
  for (const line of lines) console.log(line);
  if (checkOnly) console.log(`\n[check] ${path.basename(file)} carries the editor credit.`);
  else console.log(`\n[done] ${path.basename(file)} already up to date, nothing written.`);
  process.exit(0);
}
if (checkOnly) {
  console.log(
    legacyCredit.length
      ? "[missing] the Credits line still carries the removed alias; run tools/patch-credit.mjs"
      : "[missing] the Lunamix_ credit is not in this wasm string pool; run tools/patch-credit.mjs",
  );
  process.exit(1);
}

/* one entry per credit string, whichever revision it is in now */
const madeBy = entries.filter((e) => {
  const t = textOf(e);
  return t === MADE_BY_OLD || t === MADE_BY_NEW || CREDIT_WITH_ALIAS.test(t);
});
const rewritten = entries.filter((e) => {
  const t = textOf(e);
  return t === REWRITTEN_OLD || t === REWRITTEN_NEW;
});
const ballast = matches((t) => t.startsWith(BALLAST_HEAD));
if (madeBy.length !== 1) fail(`expected one Credits screen credit string, found ${madeBy.length}`);
if (rewritten.length !== 1) fail(`expected one "Rewritten by %s" string, found ${rewritten.length}`);
if (ballast.length !== 1) fail(`expected one Lua gl.program helper string, found ${ballast.length}`);

const edits = new Map();
let delta = 0;
if (textOf(madeBy[0]) !== MADE_BY_NEW) {
  edits.set(madeBy[0].i, MADE_BY_NEW);
  delta += Buffer.byteLength(MADE_BY_NEW, "utf8") - madeBy[0].byteLen;
}
if (textOf(rewritten[0]) !== REWRITTEN_NEW) {
  edits.set(rewritten[0].i, REWRITTEN_NEW);
  delta += Buffer.byteLength(REWRITTEN_NEW, "utf8") - rewritten[0].byteLen;
}
if (!edits.size && legacyCredit.length) {
  /* the legacy string was counted as madeBy above, so this cannot happen unless the pool holds
     more than one copy; stop rather than write a half-patched pool */
  fail("the Credits credit is in an unexpected state");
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
  /* shorter credit lines: give the spare bytes back to the Lua helper as leading indentation */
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

const newBr = zlib.brotliCompressSync(newWasm, { params: BROTLI_PARAMS });
const b64 = newBr.toString("base64");
const wrapped = [];
for (let i = 0; i < b64.length; i += BASE64_LINE) wrapped.push(b64.slice(i, i + BASE64_LINE));
const newBlock = `${block[1]}${newBr.length}${block[3]}${wrapped.join("\n")}${block[5]}`;
const newHtml = html.slice(0, block.index) + newBlock + html.slice(block.index + block[0].length);
if (!blockRe.test(newHtml)) fail("rebuilt page does not match the payload shape");

fs.writeFileSync(file, newHtml);
lines.push(`[fix]  title line: ${JSON.stringify(REWRITTEN_NEW)}`);
lines.push(`[fix]  Credits line: ${JSON.stringify(MADE_BY_NEW)}`);
lines.push(`[fix]  adjusted the internal Lua helper indentation by ${-delta} spaces (the pool size is unchanged)`);
lines.push(`[fix]  wasm payload ${oldSize} -> ${newBr.length} brotli bytes`);
for (const line of lines) console.log(line);
console.log(`\n[done] wrote ${file} (${newHtml.length} chars)`);
