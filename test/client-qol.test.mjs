/**
 * Guards the client-side quality-of-life layer embedded in play.html:
 *   - the defaults and the settings store wispcraft_qol (clamped, rounded, old full bright flag);
 *   - key capture, conflict refusal and Escape cancel;
 *   - zoom needs pointer lock, grows the canvas scale, scales the mouse delta by 1/scale and
 *     releases on pointer-lock loss;
 *   - full bright toggle writes both stores and drives the page's fullBright state;
 *   - toggle sprint only dispatches the game's own Left Ctrl key while forward is held;
 *   - render distance edits only the renderDistance line of the client's saved gzip settings;
 *   - the join watcher only observes the Wisp CONNECT, and the layer opens no socket of its own.
 *
 * The script is extracted from play.html at run time, so this test tracks the real page.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";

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
    const self = this;
    this.classList = {
      _set() { return new Set(String(self.className).split(/\s+/).filter(Boolean)); },
      add(c) { const s = this._set(); s.add(c); self.className = [...s].join(" "); },
      remove(c) { const s = this._set(); s.delete(c); self.className = [...s].join(" "); },
      toggle(c, on) {
        const s = this._set();
        const want = on === undefined ? !s.has(c) : !!on;
        if (want) s.add(c); else s.delete(c);
        self.className = [...s].join(" ");
        return want;
      },
      contains(c) { return this._set().has(c); },
    };
  }
  appendChild(c) { if (c.parent) { const at = c.parent.children.indexOf(c); if (at > -1) c.parent.children.splice(at, 1); } c.parent = this; this.children.push(c); return c; }
  insertBefore(c, ref) { const at = this.children.indexOf(ref); if (c.parent) { const old = c.parent.children.indexOf(c); if (old > -1) c.parent.children.splice(old, 1); } c.parent = this; if (at < 0) this.children.push(c); else this.children.splice(at, 0, c); return c; }
  setAttribute(k, v) { this._attrs[k] = String(v); if (k === "id") this.id = String(v); }
  getAttribute(k) { return this._attrs[k]; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  click() { for (const fn of this._listeners.click || []) fn({ target: this, preventDefault() {}, stopPropagation() {} }); }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) if (c.findAll) c.findAll(pred, out);
    return out;
  }
  findByClass(cls) { return this.findAll((e) => String(e.className).split(/\s+/).includes(cls))[0] || null; }
  findByText(text) { return this.findAll((e) => e.textContent === text)[0] || null; }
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
      const el = new El(tag);
      if (el.tagName === "STYLE" || el.tagName === "DIV") {
        /* give nested trees typed input state where the panel expects it */
      }
      return el;
    },
    getElementById(id) {
      const hit = body.findAll((e) => e.id === id)[0] || head.findAll((e) => e.id === id)[0];
      return hit || null;
    },
    querySelector(sel) { return /canvas/i.test(sel) ? canvas : null; },
    querySelectorAll(sel) { return /button/i.test(sel) ? body.findAll((e) => e.tagName === "BUTTON") : []; },
    contains() { return true; },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    get pointerLockElement() { return locked; },
    set pointerLockElement(v) { locked = v; },
    exitPointerLock() { locked = null; },
  };
  const winListeners = {};
  const sentFrames = [];
  const win = {
    document,
    location: { search, reload() {} },
    localStorage,
    performance: { now: () => now },
    requestAnimationFrame(fn) { rafQueue.push({ id: ++rafId, fn }); return rafId; },
    cancelAnimationFrame() {},
    KeyboardEvent: FakeKeyboardEvent,
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    WebSocket: function WebSocket() {},
    wispcraftNote: function () {},
    __wispcraftFullBright: fullBright,
  };
  win.WebSocket.prototype.send = function (data) { sentFrames.push(data); };
  win.window = win;
  const timers = [];
  const context = {
    window: win,
    document,
    localStorage,
    location: win.location,
    performance: win.performance,
    KeyboardEvent: FakeKeyboardEvent,
    WebSocket: win.WebSocket,
    console,
    atob: (s) => Buffer.from(String(s), "base64").toString("latin1"),
    btoa: (s) => Buffer.from(String(s), "latin1").toString("base64"),
    Response,
    Blob,
    DecompressionStream,
    CompressionStream,
    Uint8Array,
    ArrayBuffer,
    setTimeout(fn, ms) { timers.push(fn); return timers.length; },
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
  return {
    win,
    document,
    localStorage,
    canvas,
    body,
    sentFrames,
    qol: win.__wispcraftQol,
    key,
    flushRaf,
    lock,
    moveMouse,
    setNow(v) { now = v; },
    get locked() { return locked; },
  };
}

const qolButtons = (client) => client.body.findAll((e) => e.tagName === "BUTTON" && e._attrs["data-action"]);
const keyButton = (client, action) => client.body.findAll((e) => e.tagName === "BUTTON" && e._attrs["data-action"] === action)[0];

const fullBrightState = () => ({ installed: false, disabled: false, brightness: 100 });

test("defaults are C zoom 4x, G full bright 100%, R toggle sprint, Right Shift settings", () => {
  const c = run();
  const s = c.qol.state();
  assert.equal(s.zoomKey, "KeyC");
  assert.equal(s.zoomAmount, 4);
  assert.equal(s.fullBrightKey, "KeyG");
  assert.equal(s.fullBright, true);
  assert.equal(s.brightness, 100);
  assert.equal(s.sprintKey, "KeyR");
  assert.equal(s.sprintLock, false);
  assert.equal(s.keystrokes, false);
  assert.equal(s.settingsKey, "ShiftRight");
});

test("stored settings are clamped and rounded", () => {
  const c = run([["wispcraft_qol", JSON.stringify({
    zoomAmount: 99, brightness: 43, fullBright: false, sprintLock: true, keystrokes: true, zoomKey: "KeyZ",
  })]]);
  const s = c.qol.state();
  assert.equal(s.zoomAmount, 8, "zoom amount clamps to 8");
  assert.equal(s.brightness, 45, "brightness snaps to 5");
  assert.equal(s.fullBright, false);
  assert.equal(s.sprintLock, true);
  assert.equal(s.keystrokes, true);
  assert.equal(s.zoomKey, "KeyZ");
  assert.equal(c.qol.normalize({ zoomAmount: 0.2, brightness: -5 }).zoomAmount, 1.5);
  assert.equal(c.qol.normalize({ brightness: 400 }).brightness, 100);
  assert.equal(c.qol.normalize({ brightness: "x" }).brightness, 100);
});

test("the old full bright flag still turns full bright off when no new setting exists", () => {
  const off = run([["wispcraft_fullbright", "0"]]);
  assert.equal(off.qol.state().fullBright, false);
  const saved = run([["wispcraft_fullbright", "0"], ["wispcraft_qol", JSON.stringify({ fullBright: true })]]);
  assert.equal(saved.qol.state().fullBright, true, "the new setting wins once it is saved");
  const query = run([], { search: "?fullbright=0" });
  assert.equal(query.qol.state().fullBright, false, "?fullbright=0 still works");
});

test("key labels are readable and key capture saves or refuses a conflict", () => {
  const c = run();
  assert.equal(c.qol.keyLabel("KeyC"), "C");
  assert.equal(c.qol.keyLabel("ShiftRight"), "Right Shift");
  assert.equal(c.qol.keyLabel("Digit7"), "7");
  assert.equal(c.qol.keyLabel("F5"), "F5");
  c.qol.open();
  keyButton(c, "zoom").click();
  assert.equal(keyButton(c, "zoom").textContent, "Press a key...");
  c.key("keydown", "KeyR");
  assert.equal(c.qol.state().zoomKey, "KeyC", "a key used by another action is refused");
  assert.match(c.document.getElementById("wispcraft_qol_note").textContent, /already used for toggle sprint/);

  keyButton(c, "zoom").click();
  c.key("keydown", "Escape");
  assert.equal(c.qol.state().zoomKey, "KeyC", "Esc cancels capture");
  assert.equal(keyButton(c, "zoom").textContent, "C");

  keyButton(c, "zoom").click();
  c.key("keydown", "KeyZ");
  assert.equal(c.qol.state().zoomKey, "KeyZ");
  assert.equal(keyButton(c, "zoom").textContent, "Z");
  const stored = JSON.parse(c.localStorage.getItem("wispcraft_qol"));
  assert.equal(stored.zoomKey, "KeyZ", "the new binding is stored");
  assert.ok(qolButtons(c).length >= 4);
});

test("zoom needs pointer lock, scales the canvas, scales the mouse delta and releases on unlock", () => {
  const c = run();
  c.qol.open();
  c.qol.close();

  const unlocked = c.key("keydown", "KeyC");
  assert.equal(c.qol.zoomHeld(), false, "no zoom without pointer lock");
  assert.equal(unlocked.stopped, 0, "the key is left for the game");
  c.key("keyup", "KeyC");

  c.lock(true);
  const down = c.key("keydown", "KeyC");
  assert.equal(c.qol.zoomHeld(), true);
  assert.equal(down.stopped, 1, "the bound key is consumed");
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
  const idle = c.moveMouse({ movementX: 40, movementY: 0 });
  assert.ok(idle.movementX < 11, "scaled again while held");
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
  assert.equal(JSON.parse(c.localStorage.getItem("wispcraft_qol")).fullBright, false);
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
});

test("toggle sprint holds the client's own Left Ctrl only with forward held and locked", () => {
  const c = run();
  c.lock(true);
  c.qol.toggleSprint();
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

test("render distance rewrites only the renderDistance line of the client's saved settings", async () => {
  const text = "version:1\nrenderDistance:4\nsimulationDistance:4\ngamma:0.5\n";
  const b64 = zlib.gzipSync(Buffer.from(text, "utf8")).toString("base64");
  const c = run([["_eaglercraftX.g", b64]]);
  const before = await c.qol.readClientSettings();
  assert.match(before, /^renderDistance:4$/m);
  const saved = await c.qol.writeRenderDistance(8);
  assert.equal(saved, 8);
  const after = await c.qol.readClientSettings();
  assert.match(after, /^renderDistance:8$/m);
  assert.match(after, /^simulationDistance:4$/m);
  assert.match(after, /^gamma:0\.5$/m);
  assert.equal(c.localStorage.getItem("_eaglercraftX.g"), c.localStorage.getItem("_eaglercraftX.g").replace(/\s/g, ""), "stored as base64 without whitespace");
});

test("the join watcher reads the Wisp CONNECT target without changing the socket", () => {
  const c = run();
  const host = "play.example.org";
  const frame = new Uint8Array(8 + host.length + 1);
  frame[0] = 1;           /* wisp CONNECT */
  frame[5] = 1;           /* tcp */
  frame[6] = 0xff; frame[7] = 0xfe; /* port 65279 = 0xfeff */
  for (let i = 0; i < host.length; i++) frame[8 + i] = host.charCodeAt(i);
  c.win.WebSocket.prototype.send(frame);
  const join = c.qol.lastJoin();
  assert.ok(join, "the join target is recorded");
  assert.equal(join.host, host);
  assert.equal(join.port, 65279);
  assert.equal(c.sentFrames.length, 1, "the frame still goes to the socket unchanged");
  assert.equal(c.sentFrames[0], frame, "the exact frame is passed through");
  assert.ok(!/new WebSocket\s*\(/.test(qolScript()), "the layer opens no socket of its own");
  assert.ok(!/\bfetch\s*\(/.test(qolScript()), "the layer sends no request of its own");
});

test("the QoL script sits before the inline payload and the page exposes the ping helper", () => {
  const qolAt = html.indexOf('<script id="wispcraft-qol">');
  const payloadAt = html.indexOf('id="eag-inline-decoder"');
  assert.ok(qolAt > -1 && payloadAt > -1);
  assert.ok(qolAt < payloadAt, "the QoL script is placed before the game payload");
  assert.match(html, /window\.wispcraftPingTarget\s*=/);
  assert.match(html, /var fullBrightState = \{[^}]*brightness: 100/);
  assert.ok(!/eval\s*\(|new Function\s*\(/.test(qolScript()), "the layer uses no dynamic code");
});
