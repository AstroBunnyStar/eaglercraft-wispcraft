/**
 * diagnose.html is the page a player runs on the school computer: one file, no site next to it, and
 * a report they can copy back. Three promises hold it together:
 *   - the relay module it carries is index.html's, byte for byte, so it tests the relays the client
 *     actually uses (an inline copy is exactly what drifts after a relay change);
 *   - the file has no other file to lean on, so it still works from a USB stick;
 *   - the reading it gives is the one its facts earn: a blocked WebSocket says "blocked", and a
 *     relay that carries traffic is never called dead.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { execFileSync } from "node:child_process";

import { START, END, relaySource } from "../tools/relay-source.mjs";

const page = fs.readFileSync("diagnose.html", "utf8");
const open = page.indexOf(START);
const close = page.indexOf(END);
if (open < 0 || close < 0) throw new Error("diagnose.html lost its relay-probe markers");

const verdictBlock = (() => {
  const from = page.indexOf("/* <diagnose-verdicts> */");
  const to = page.indexOf("/* </diagnose-verdicts> */");
  if (from < 0 || to < 0) throw new Error("diagnose.html lost its verdict block");
  return page.slice(from, to);
})();

/** the page's verdict function, run the way the page runs it */
function reading(over = {}) {
  const context = {};
  vm.createContext(context);
  vm.runInContext(verdictBlock, context, { filename: "diagnose.html" });
  const base = {
    page: { protocol: "https:", secure: true, framed: false, offline: false, url: "https://example.invalid/diagnose.html" },
    needs: { wasm: true, gc: true, webgl2: true, storage: true, indexedDB: true, crypto: true, worker: true, audio: true },
    link: { rtt: 30, metered: false, saveData: false },
    relay: { total: 53, greeted: 53, carried: 53, signinOk: 53, checked: 53, partial: false },
  };
  const facts = {
    page: { ...base.page, ...(over.page || {}) },
    needs: { ...base.needs, ...(over.needs || {}) },
    link: { ...base.link, ...(over.link || {}) },
    relay: { ...base.relay, ...(over.relay || {}) },
  };
  return context.verdicts(facts);
}

const lines = (over) => reading(over).map((v) => `${v.level} ${v.text}`).join("\n");

test("diagnose.html carries index.html's relay module, without a second copy to drift", () => {
  assert.equal(page.slice(open + START.length, close), relaySource("index.html"));
});

test("the sync tool agrees, so --check is the way to fix a relay change", () => {
  const out = execFileSync(process.execPath, ["tools/sync-diagnose.mjs", "--check"], { encoding: "utf8" });
  assert.match(out, /\[ok\]\s+diagnose\.html/);
});

test("the page needs no other file, so it runs from a USB stick", () => {
  assert.doesNotMatch(page, /<script[^>]*\bsrc=/i);
  const refs = [...page.matchAll(/\b(?:src|href)="([^"]*)"/gi)]
    .map((m) => m[1])
    .filter((ref) => ref && !ref.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(ref));
  assert.deepEqual(refs, []);
});

test("the report can be copied, and copied by hand when the clipboard is refused", () => {
  assert.match(page, /id="copy"/);
  assert.match(page, /navigator\.clipboard/);
  assert.match(page, /writeText\(/);
  assert.match(page, /execCommand\("copy"\)/);
  assert.match(page, /id="report"/);
});

test("a working network is reported as a way through, not a fault", () => {
  const said = lines();
  assert.match(said, /^GOOD/m);
  assert.doesNotMatch(said, /BLOCKER/);
  assert.match(said, /press Play/);
});

test("every relay failing before it greets is named as WebSocket blocking", () => {
  const said = lines({ relay: { greeted: 0, carried: 0, signinOk: 0, checked: 0 } });
  assert.match(said, /BLOCKER.*No relay answered/);
  assert.match(said, /WebSocket/);
  assert.match(said, /hotspot/);
});

test("relays that answer but carry no stream are not called a blocked socket", () => {
  const said = lines({ relay: { greeted: 20, carried: 0, signinOk: 0, checked: 12 } });
  assert.match(said, /BLOCKER.*Relays answered/);
  assert.match(said, /12/);
  assert.doesNotMatch(said, /No relay answered/);
});

test("traffic without a sign-in handshake is a warning, because offline play still works", () => {
  const said = lines({ relay: { greeted: 9, carried: 5, signinOk: 0, checked: 9 } });
  assert.match(said, /WARNING.*5 of 53 relays carried a game stream/);
  assert.doesNotMatch(said, /BLOCKER/);
});

test("a browser without Wasm GC or WebGL 2 is told what is missing", () => {
  const gc = lines({ needs: { wasm: false, gc: false } });
  assert.match(gc, /BLOCKER.*WebAssembly/);
  const gl = lines({ needs: { webgl2: false } });
  assert.match(gl, /BLOCKER.*WebGL 2/);
});

test("blocked storage and workers are warnings, because the client has fallbacks", () => {
  const said = lines({ needs: { storage: false, indexedDB: false, worker: false } });
  assert.match(said, /WARNING.*localStorage/);
  assert.match(said, /WARNING.*IndexedDB/);
  assert.match(said, /WARNING.*Web Worker/);
  assert.doesNotMatch(said, /BLOCKER/);
});

test("a page opened from a local file says so without calling it a fault", () => {
  const said = lines({ page: { protocol: "file:" } });
  assert.match(said, /NOTE.*local file/);
  assert.doesNotMatch(said, /BLOCKER/);
});
