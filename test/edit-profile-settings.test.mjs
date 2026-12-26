/**
 * Guards the move of the Wisp and skin settings into the Edit Profile panel:
 *   - the Wispcraft dialog header reads Edit Profile and still carries the Wisp Server field, the
 *     Microsoft account controls, the Skin column and the About credit;
 *   - the separate "Wispcraft Settings" server-list entry is gone from the bundle, and the
 *     compiled client's separate in-game "Wisp Settings" entry is hidden by the wasm string patch
 *     (`tools/patch-edit-profile.mjs --check` passes);
 *   - `play.html` carries the `wispcraft-edit-profile` script: a click on the title screen's Edit
 *     Profile icon opens the panel (Settings tab, raised above the game, skin tools refreshed) and
 *     is kept from the game; clicks outside the icon do nothing; a click on the canvas at the icon
 *     position when the panel is already open does nothing; touchstart opens it too; desktop gets
 *     no new elements and a click on the dialog itself is never swallowed.
 *
 * The script is extracted from play.html at run time, so this test tracks the real page.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLAY = path.join(ROOT, "play.html");
const BUNDLE = path.join(ROOT, "wispcraft.js");
const html = fs.readFileSync(PLAY, "utf8");
const js = fs.readFileSync(BUNDLE, "utf8");

function editProfileScript() {
  const open = html.indexOf('<script id="wispcraft-edit-profile">');
  assert.ok(open > -1, "play.html carries the wispcraft-edit-profile script");
  const start = html.indexOf(">", open) + 1;
  const end = html.indexOf("</script>", start);
  const body = html.slice(start, end);
  assert.ok(body.length > 1000, "script looks complete");
  return body;
}

function makeStyle() {
  return { props: {}, setProperty(k, v) { this.props[k] = String(v); }, removeProperty(k) { delete this.props[k]; } };
}

function run({ width = 1920, height = 1080, rectWidth = 1280, rectHeight = 720, touchPoints = 0 } = {}) {
  const listeners = {};
  const calls = { show: 0, tab: 0, skin: 0, blocked: 0, prevented: 0 };
  const classList = { hidden: true, contains(name) { return name === "hidden" ? this.hidden : false; }, add(n) { if (n === "hidden") this.hidden = true; }, remove(n) { if (n === "hidden") this.hidden = false; } };
  const backdrop = { style: makeStyle(), classList: { contains() { return true; } } };
  const ui = { style: makeStyle(), classList };
  const tab = { click() { calls.tab++; } };
  const canvas = {
    tagName: "CANVAS",
    width,
    height,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: rectWidth, height: rectHeight }),
  };
  const document = {
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML" },
    pointerLockElement: null,
    querySelector(sel) {
      if (sel === ".settings-ui") return ui;
      if (sel === ".backdrop-blur") return backdrop;
      if (/canvas/i.test(sel)) return canvas;
      return null;
    },
    getElementById(id) { return id === "settings_tab" ? tab : null; },
  };
  const window = {
    wispcraft: { showSettingsUI() { calls.show++; classList.hidden = false; } },
    __wispcraftSkinUI() { calls.skin++; },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === "object" ? !!opts.capture : !!opts;
      assert.ok(capture, "the Edit Profile listener runs in the capture phase");
      (listeners[type] ||= []).push(fn);
    },
  };
  const context = {
    window,
    document,
    Date: { now: () => Date.now() },
    localStorage: { getItem: () => null },
    console,
    Number,
    Math,
    String,
    Object,
    Uint8Array,
    Array,
    isFinite,
  };
  vm.createContext(context);
  vm.runInContext(editProfileScript(), context, { filename: "play.html#wispcraft-edit-profile" });

  function fire(type, ev) {
    let stopped = false;
    const full = {
      type,
      target: canvas,
      button: 0,
      clientX: 0,
      clientY: 0,
      changedTouches: undefined,
      preventDefault() { calls.prevented++; },
      stopImmediatePropagation() { stopped = true; calls.blocked++; },
      ...ev,
    };
    for (const fn of listeners[type] || []) fn(full);
    return { stopped };
  }
  return { calls, fire, classList, window, canvas };
}

const DESKTOP_ICON = { clientX: 578.7, clientY: 462.7 };

test("the Wispcraft dialog is the Edit Profile panel and still holds every control", () => {
  assert.ok(js.includes("<h1>Edit Profile</h1>"), "the dialog header reads Edit Profile");
  assert.ok(!js.includes("<h1>Wispcraft</h1>"), "the old header is gone");
  assert.ok(js.includes('<div class="content shown" id="settings">'), "Settings tab kept");
  assert.ok(js.includes('<div class="content hidden" id="about">'), "About tab kept");
  assert.ok(js.includes('<p id="wisp_url"') || js.includes('id="wisp_url"'), "Wisp Server field kept");
  assert.ok(js.includes('id="skin_panel"') && js.includes('id="skin_file"'), "Skin column kept");
  assert.ok(js.includes('id="addbutton"') && js.includes('id="account_select"'), "Microsoft account controls kept");
  assert.ok(js.includes("<p><strong>Edited by Lunamix_</strong></p>"), "About credit kept");
  assert.ok(js.includes("Scan QR Code or click"), "sign-in flow kept");
});

test("the separate Wispcraft Settings server entry is gone and the messages name Edit Profile", () => {
  assert.ok(!js.includes("$I.servers.unshift(Ag)") && !js.includes("$I.servers=[Ag]"),
    "Wispcraft Settings is no longer added to the server list");
  assert.ok(js.includes("$I?.servers||($I.servers=[])"), "the player's own server list is left valid");
  assert.ok(!js.includes("Open Wispcraft Settings and add the account again"), "messages point at Edit Profile");
  assert.ok(js.includes("Open Edit Profile and add the account again"));
  assert.ok(js.includes("Connect to Edit Profile to log in with Microsoft"));
});

test("the wasm hides the separate in-game Wisp Settings entry", () => {
  /* --check decompresses the wasm payload and verifies the interop and guidance strings; it exits
     0 only when the patch is in place */
  const out = execFileSync(process.execPath, ["tools/patch-edit-profile.mjs", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.match(out, /carries the Edit Profile settings move/);
});

test("a click on the title screen Edit Profile icon opens the panel and is kept from the game", () => {
  const r = run();
  const down = r.fire("mousedown", DESKTOP_ICON);
  assert.equal(r.calls.show, 1, "showSettingsUI called once");
  assert.equal(r.calls.tab, 1, "the Settings tab is the one shown");
  assert.equal(r.calls.skin, 1, "the skin column is refreshed");
  assert.equal(down.stopped, true, "the game does not also open its own screen");
  assert.ok(r.calls.prevented > 0, "the press is cancelled");
  const up = r.fire("mouseup", DESKTOP_ICON);
  assert.equal(up.stopped, true, "the release is swallowed too");
  /* a click on a dialog element right after is not swallowed */
  const dialogClick = r.fire("click", { target: { tagName: "BUTTON" } });
  assert.equal(dialogClick.stopped, false, "clicks inside the panel still work");
});

test("clicks away from the icon and presses while the panel is open do nothing", () => {
  const r = run();
  const away = r.fire("mousedown", { x: 320, y: 600, clientX: 320, clientY: 600 });
  assert.equal(away.stopped, false);
  assert.equal(r.calls.show, 0, "a click elsewhere never opens the panel");

  const open = run();
  open.fire("mousedown", DESKTOP_ICON);
  assert.equal(open.calls.show, 1);
  const again = open.fire("mousedown", DESKTOP_ICON);
  assert.equal(again.stopped, true, "a press right after opening is still kept from the game");
  assert.equal(open.calls.show, 1, "the panel is not re-opened");
  const dialogPress = open.fire("mousedown", { target: { tagName: "BUTTON" }, clientX: 578.7, clientY: 462.7 });
  assert.equal(dialogPress.stopped, false, "a press on the open panel is never swallowed");
});

test("a touch on the icon opens the panel on touch devices", () => {
  const r = run({ width: 1170, height: 2532, rectWidth: 390, rectHeight: 844 });
  const info = r.window.__wispcraftEditProfile.info();
  assert.equal(info.scale, 3, "phone GUI scale from the canvas backing size");
  /* icon centre in CSS pixels for a 390x844 phone canvas */
  const cssX = info.cx * 390 / (1170 / 3);
  const cssY = info.cy * 844 / (2532 / 3);
  const tap = r.fire("touchstart", {
    target: undefined,
    changedTouches: [{ clientX: cssX, clientY: cssY }],
  });
  assert.equal(tap.stopped, true, "the tap is kept from the game");
  assert.equal(r.calls.show, 1, "touchstart opens the panel");
  const end = r.fire("touchend", { changedTouches: [{ clientX: cssX, clientY: cssY }] });
  assert.equal(end.stopped, true, "the release is swallowed");
});

test("the script creates no element and leaves desktop and touch input alone outside the icon", () => {
  const r = run();
  const far = r.fire("mousedown", { clientX: 100, clientY: 100 });
  assert.equal(far.stopped, false);
  assert.equal(r.calls.show, 0);
  const farTouch = r.fire("touchstart", { changedTouches: [{ clientX: 40, clientY: 600 }] });
  assert.equal(farTouch.stopped, false, "a touch on the game area passes through on desktop-sized emulation too");
  assert.equal(r.calls.show, 0);
  const touchDevice = run({ width: 1170, height: 2532, rectWidth: 390, rectHeight: 844 });
  const farPhoneTouch = touchDevice.fire("touchstart", { changedTouches: [{ clientX: 40, clientY: 700 }] });
  assert.equal(farPhoneTouch.stopped, false, "a touch away from the icon is not swallowed on a phone");
  assert.equal(touchDevice.calls.show, 0);
  assert.ok(!editProfileScript().includes("createElement"), "nothing is added to the DOM");
});
