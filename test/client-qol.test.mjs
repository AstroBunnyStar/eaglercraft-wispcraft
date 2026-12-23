/**
 * Guards the client-side shortcuts embedded in play.html after the project's own settings panel was
 * removed:
 *   - only zoom (hold C, 4x), full bright (G, default on at 100%) and toggle sprint (R) remain, and
 *     the three keys are fixed;
 *   - the defaults and the settings store wispcraft_qol (clamped, rounded, old full bright flag),
 *     while old key-binding, keystroke and settings-key values are ignored;
 *   - there is no panel, button, hotkey, keystrokes overlay or render-distance control any more:
 *     the script creates no element at all, Right Shift does nothing and nothing opens;
 *   - zoom needs pointer lock, grows the canvas scale, scales the mouse delta by 1/scale and
 *     releases on pointer-lock loss;
 *   - full bright toggle writes both stores and drives the page's fullBright state;
 *   - toggle sprint only dispatches the game's own Left Ctrl key while forward is held;
 *   - the layer opens no socket and sends no request of its own.
 *
 * The script is extracted from play.html at run time, so this test tracks the real page.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLAY = path.join(ROOT, "play.html");
const html = fs.readFileSync(PLAY, "utf8");

function qolScript() {
  const open = html.indexOf('<script id="wispcraft-qol">');
  assert.ok(open > -1, "play.html carries the wispcraft-qol script");
  const start = html.indexOf(">", open) + 1;
  const end = html.indexOf("</script>", start);
  const body = html.slice(start, end);
  assert.ok(body.length > 10000, "script looks complete");
  return body;
}

class Storage {
  constructor(entries) { this.m = new Map(entries || []); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

function makeStyle() {
  const props = {};
  return {
    props,
    setProperty(k, v) { props[k] = String(v); },
    removeProperty(k) { delete props[k]; },
    getPropertyValue(k) { return props[k] || ""; },
  };
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.className = "";
    this.textContent = "";
    this.id = "";
    this.style = makeStyle();
    this._listeners = {};
    this._attrs = {};
  }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  setAttribute(k, v) { this._attrs[k] = String(v); if (k === "id") this.id = String(v); }
  getAttribute(k) { return this._attrs[k]; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) if (c.findAll) c.findAll(pred, out);
    return out;
  }
}

class FakeKeyboardEvent {
  constructor(type, init) {
    this.type = type;
    this.bubbles = !!(init && init.bubbles);
    this.cancelable = !!(init && init.cancelable);
    this.key = init && init.key;
    this.code = init && init.code;
    this.keyCode = init && init.keyCode;
    this.which = init && init.which;
  }
}

function run(entries = [], { pointerLocked = false, fullBright = null, search = "" } = {}) {
  const localStorage = new Storage(entries);
  const body = new El("body");
  const head = new El("head");
  const root = new El("html");
  const created = [];
  const canvas = {
    tagName: "CANVAS",
    style: makeStyle(),
    events: [],
    getContext() { return null; },
    dispatchEvent(ev) { this.events.push(ev); return true; },
  };
  let locked = pointerLocked ? canvas : null;
  let now = 0;
  const rafQueue = [];
  let rafId = 0;
  const docListeners = {};
  const document = {
    readyState: "complete",
    body,
    head,
    documentElement: root,
    createElement(tag) {
      created.push(String(tag).toLowerCase());
      return new El(tag);
    },
    getElementById(id) {
      const hit = body.findAll((e) => e.id === id)[0] || head.findAll((e) => e.id === id)[0];
      return hit || null;
    },
    querySelector(sel) { return /canvas/i.test(sel) ? canvas : null; },
    querySelectorAll() { return []; },
    contains() { return true; },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    get pointerLockElement() { return locked; },
    set pointerLockElement(v) { locked = v; },
    exitPointerLock() { locked = null; },
  };
  const winListeners = {};
  const win = {
    document,
    location: { search, reload() {} },
    localStorage,
    performance: { now: () => now },
    requestAnimationFrame(fn) { rafQueue.push({ id: ++rafId, fn }); return rafId; },
    cancelAnimationFrame() {},
    KeyboardEvent: FakeKeyboardEvent,
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    wispcraftNote: function () {},
    __wispcraftFullBright: fullBright,
  };
  win.window = win;
  const context = {
    window: win,
    document,
    localStorage,
    location: win.location,
    performance: win.performance,
    KeyboardEvent: FakeKeyboardEvent,
    console,
    atob: (s) => Buffer.from(String(s), "base64").toString("latin1"),
    btoa: (s) => Buffer.from(String(s), "latin1").toString("base64"),
    Uint8Array,
    ArrayBuffer,
    setTimeout() { return 0; },
    clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(qolScript(), context, { filename: "play.html wispcraft-qol" });

  function flushRaf(steps = 40) {
    for (let i = 0; i < steps; i++) {
      now += 16;
      const batch = rafQueue.splice(0, rafQueue.length);
      if (!batch.length) break;
      for (const item of batch) item.fn(now);
    }
  }
  function key(type, code, extra = {}) {
    const ev = {
      type,
      code,
      key: extra.key || (code.startsWith("Key") ? code.slice(3).toLowerCase() : code),
      repeat: !!extra.repeat,
      ctrlKey: !!extra.ctrlKey,
      altKey: !!extra.altKey,
      metaKey: !!extra.metaKey,
      target: extra.target || body,
      prevented: 0,
      stopped: 0,
      preventDefault() { this.prevented++; },
      stopImmediatePropagation() { this.stopped++; },
    };
    for (const fn of winListeners[type] || []) fn(ev);
    return ev;
  }
  function lock(on) {
    locked = on ? canvas : null;
    for (const fn of docListeners.pointerlockchange || []) fn({});
  }
  function moveMouse(ev) {
    for (const fn of winListeners.mousemove || []) fn(ev);
    return ev;
  }
  return { win, document, localStorage, canvas, body, created, qol: win.__wispcraftQol, key, flushRaf, lock, moveMouse };
}

const fullBrightState = () => ({ installed: false, disabled: false, brightness: 100 });

test("only C zoom 4x, G full bright 100% and R toggle sprint remain, with fixed keys", () => {
  const c = run();
  const s = c.qol.state();
  assert.deepEqual(Object.keys(s).sort(), ["brightness", "fullBright", "sprintLock", "zoomAmount"]);
  assert.equal(s.zoomAmount, 4);
  assert.equal(s.fullBright, true);
  assert.equal(s.brightness, 100);
  assert.equal(s.sprintLock, false);
  assert.deepEqual({ ...c.qol.keys }, { zoom: "KeyC", fullBright: "KeyG", sprint: "KeyR" });
  assert.equal(c.qol.open, undefined, "no open() for a removed panel");
  assert.equal(c.qol.close, undefined);
  assert.equal(c.qol.isOpen, undefined);
  assert.equal(c.qol.keyLabel, undefined, "no key rebinding");
  assert.equal(c.qol.readClientSettings, undefined, "no render distance control");
  assert.equal(c.qol.writeRenderDistance, undefined);
  assert.equal(c.qol.lastJoin, undefined, "no join watcher");
});

test("stored settings are clamped and rounded, and old key bindings are ignored", () => {
  const c = run([["wispcraft_qol", JSON.stringify({
    zoomAmount: 99, brightness: 43, fullBright: false, sprintLock: true,
    keystrokes: true, zoomKey: "KeyZ", fullBrightKey: "KeyB", sprintKey: "KeyV", settingsKey: "KeyX",
  })]]);
  const s = c.qol.state();
  assert.equal(s.zoomAmount, 8, "zoom amount clamps to 8");
  assert.equal(s.brightness, 45, "brightness snaps to 5");
  assert.equal(s.fullBright, false);
  assert.equal(s.sprintLock, true);
  assert.equal(s.keystrokes, undefined, "the keystrokes overlay is gone");
  assert.equal(s.settingsKey, undefined, "the panel hotkey is gone");
  assert.equal(s.zoomKey, undefined, "key bindings are not stored any more");
  assert.equal(c.qol.normalize({ zoomAmount: 0.2, brightness: -5 }).zoomAmount, 1.5);
  assert.equal(c.qol.normalize({ brightness: 400 }).brightness, 100);
  assert.equal(c.qol.normalize({ brightness: "x" }).brightness, 100);
  assert.equal(c.qol.normalize({ zoomKey: "KeyZ", settingsKey: "KeyX" }).zoomKey, undefined);
});

test("the old full bright flag still turns full bright off when no new setting exists", () => {
  const off = run([["wispcraft_fullbright", "0"]]);
  assert.equal(off.qol.state().fullBright, false);
  const saved = run([["wispcraft_fullbright", "0"], ["wispcraft_qol", JSON.stringify({ fullBright: true })]]);
  assert.equal(saved.qol.state().fullBright, true, "the new setting wins once it is saved");
  const query = run([], { search: "?fullbright=0" });
  assert.equal(query.qol.state().fullBright, false, "?fullbright=0 still works");
});

test("the script builds no panel, button, keystrokes overlay or style element at boot", () => {
  const c = run();
  assert.deepEqual(c.created, [], "nothing is created in the page");
  assert.equal(c.body.children.length, 0);
  assert.equal(c.document.getElementById("wispcraft_qol_open"), null);
  assert.equal(c.document.getElementById("wispcraft_qol_panel"), null);
  const src = qolScript();
  for (const gone of [
    "wispcraft_qol_open", "wispcraft_qol_panel", "wispcraft_qol_keys", "Client settings", "settingsKey",
    "Right Shift", "keystrokes", "render distance", "readClientSettings", "writeRenderDistance",
    "wispcraftLastJoin", "requestAnimationFrame(tick)", "pingTarget",
  ]) {
    assert.ok(!src.includes(gone), `the removed settings screen left no trace: ${gone}`);
  }
  assert.ok(!/createElement\s*\(/.test(src), "the layer creates no DOM element");
  assert.ok(!/appendChild\s*\(/.test(src), "the layer adds nothing to the page");
  assert.ok(!/insertAdjacentHTML|innerHTML\s*=/.test(src), "the layer injects no markup");
});

test("Right Shift does nothing: no panel opens and the key is left to the game", () => {
  const c = run();
  c.lock(true);
  const down = c.key("keydown", "ShiftRight");
  const up = c.key("keyup", "ShiftRight");
  assert.equal(down.stopped, 0, "Right Shift is not consumed");
  assert.equal(down.prevented, 0);
  assert.equal(up.stopped, 0);
  assert.deepEqual(c.created, [], "no panel was built");
  assert.equal(c.body.children.length, 0, "nothing was added to the page");
  assert.equal(c.qol.state().fullBright, true, "settings untouched");
  assert.equal(c.qol.zoomHeld(), false);
});

test("zoom needs pointer lock, scales the canvas, scales the mouse delta and releases on unlock", () => {
  const c = run();
  const unlocked = c.key("keydown", "KeyC");
  assert.equal(c.qol.zoomHeld(), false, "no zoom without pointer lock");
  assert.equal(unlocked.stopped, 0, "the key is left for the game");
  c.key("keyup", "KeyC");

  c.lock(true);
  const down = c.key("keydown", "KeyC");
  assert.equal(c.qol.zoomHeld(), true);
  assert.equal(down.stopped, 1, "the zoom key is consumed");
  c.flushRaf(80);
  const scale = c.qol.currentZoomScale();
  assert.ok(scale > 3.9 && scale <= 4.001, `scale should reach 4, got ${scale}`);
  assert.match(c.canvas.style.props.transform || "", /^scale\(3\.9|^scale\(4\.0/, "canvas gets a CSS transform");

  const move = c.moveMouse({ movementX: 40, movementY: 20 });
  assert.ok(Math.abs(move.movementX - 40 / scale) < 1e-6, "movementX is divided by the zoom scale");
  assert.ok(Math.abs(move.movementY - 20 / scale) < 1e-6, "movementY is divided by the zoom scale");
  assert.ok(move.movementX < 11, "a 4x zoom cuts the mouse delta to about a quarter");
  assert.ok(Math.abs(c.qol.mouseScale() - 1 / scale) < 1e-9, "reported mouse scale is 1/scale");

  const release = c.key("keyup", "KeyC");
  assert.equal(c.qol.zoomHeld(), false, "releasing the key ends the zoom");
  assert.equal(release.stopped, 1, "the zoom key's keyup is consumed too");
  c.flushRaf(80);
  assert.ok(c.qol.currentZoomScale() <= 1.0001, "scale returns to 1");
  assert.equal(c.canvas.style.props.transform, undefined, "transform is removed at rest");

  /* zoom once more and lose pointer lock: the zoom must drop by itself */
  c.key("keydown", "KeyC");
  c.flushRaf(80);
  assert.ok(c.qol.zoomHeld(), "zoomed again");
  c.lock(false);
  assert.equal(c.qol.zoomHeld(), false, "pointer lock loss releases the zoom");
  c.flushRaf(80);
  assert.ok(c.qol.currentZoomScale() <= 1.0001, "scale returns to 1");
  assert.equal(c.canvas.style.props.transform, undefined, "transform is removed at rest");
});

test("full bright toggle updates settings, both stores and the page state", () => {
  const fb = fullBrightState();
  const c = run([], { fullBright: fb });
  assert.equal(fb.brightness, 100);
  assert.equal(fb.disabled, false);
  c.qol.toggleFullBright();
  assert.equal(c.qol.state().fullBright, false);
  assert.equal(fb.disabled, true, "the lightmap hook is told to stand down");
  assert.equal(c.localStorage.getItem("wispcraft_fullbright"), "0");
  const stored = JSON.parse(c.localStorage.getItem("wispcraft_qol"));
  assert.equal(stored.fullBright, false);
  assert.equal(stored.settingsKey, undefined, "nothing about the removed panel is stored");
  c.qol.toggleFullBright();
  assert.equal(fb.disabled, false);
  assert.equal(c.localStorage.getItem("wispcraft_fullbright"), "1");
});

test("full bright hotkey toggles only while pointer locked and does not leak to the game", () => {
  const fb = fullBrightState();
  const c = run([], { fullBright: fb });
  const notLocked = c.key("keydown", "KeyG");
  assert.equal(c.qol.state().fullBright, true, "G outside pointer lock does nothing");
  assert.equal(notLocked.stopped, 0);
  c.lock(true);
  const ev = c.key("keydown", "KeyG");
  assert.equal(c.qol.state().fullBright, false);
  assert.equal(ev.stopped, 1, "the client does not also see G");
  const again = c.key("keydown", "KeyG", { repeat: true });
  assert.equal(c.qol.state().fullBright, false, "a held G does not toggle twice");
  assert.equal(again.stopped, 1);
  c.key("keyup", "KeyG");
  c.key("keydown", "KeyG");
  assert.equal(c.qol.state().fullBright, true);
});

test("toggle sprint holds the client's own Left Ctrl only with forward held and locked", () => {
  const c = run();
  c.lock(true);
  const r = c.key("keydown", "KeyR");
  assert.equal(r.stopped, 1, "R is consumed while locked");
  assert.equal(c.qol.state().sprintLock, true);
  assert.equal(c.canvas.events.length, 0, "nothing is sent before moving forward");
  c.key("keydown", "KeyW");
  assert.equal(c.canvas.events.length, 1);
  assert.equal(c.canvas.events[0].type, "keydown");
  assert.equal(c.canvas.events[0].code, "ControlLeft", "the game sees its normal Sprint key");
  assert.equal(c.canvas.events[0].__wispcraftQol, true, "marked so the layer ignores its own key");
  c.key("keydown", "ShiftLeft");
  assert.equal(c.canvas.events.length, 2);
  assert.equal(c.canvas.events[1].type, "keyup", "sneaking releases the sprint key");
  c.key("keyup", "ShiftLeft");
  assert.equal(c.canvas.events.length, 3);
  c.lock(false);
  assert.equal(c.canvas.events.length, 4);
  assert.equal(c.canvas.events[3].type, "keyup", "losing pointer lock releases sprint");
});

test("the layer opens no socket or request, and the script still sits before the payload", () => {
  assert.ok(!/new WebSocket\s*\(/.test(qolScript()), "the layer opens no socket of its own");
  assert.ok(!/\bfetch\s*\(/.test(qolScript()), "the layer sends no request of its own");
  const qolAt = html.indexOf('<script id="wispcraft-qol">');
  const payloadAt = html.indexOf('id="eag-inline-decoder"');
  assert.ok(qolAt > -1 && payloadAt > -1);
  assert.ok(qolAt < payloadAt, "the shortcuts script is placed before the game payload");
  assert.match(html, /var fullBrightState = \{[^}]*brightness: 100/);
  assert.ok(!/eval\s*\(|new Function\s*\(/.test(qolScript()), "the layer uses no dynamic code");
});
