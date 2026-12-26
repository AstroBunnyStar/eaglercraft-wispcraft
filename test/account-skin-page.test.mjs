/**
 * Guards the merged account and skin page and the UI tidy-ups around it:
 *   - the Wispcraft Settings tab carries both columns: Wisp Server and Microsoft Accounts (sign-in
 *     flow markup untouched) on the left and the Skin column (upload, preview, Classic/Slim, Apply,
 *     Reset) on the right, with no link or frame to any separate skin page;
 *   - the About tab shows java:// and wss:// as inline code instead of input boxes, and the panel
 *     messages spell "occurred" the ordinary way;
 *   - the Skin column stacks to one column on phone widths;
 *   - the page exposes window.wispcraftSkin: write/apply puts a 64x64 (or completed legacy 64x32)
 *     skin into the client's own profile blob the same way the account-skin seed lays out, reads it
 *     back for the preview, and reset returns the profile to the default skin;
 *   - applying reloads once; a second apply in the same session saves without reloading;
 *   - the launcher shows no raw developer switch in its hint and can scroll on a short phone screen.
 *
 * The head script and the bundle are read at run time, so these tests track the real files.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { legacyPixels, completeLegacySkin, legacyArgb } from "../tools/make-legacy-fixtures.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLAY = path.join(ROOT, "play.html");
const INDEX = path.join(ROOT, "index.html");
const BUNDLE = path.join(ROOT, "wispcraft.js");
const ACCOUNT = "Lunamix_";
const BLOB_BYTES = 16573;
const SKIN_BYTES = 16384;

const js = fs.readFileSync(BUNDLE, "utf8");
const html = fs.readFileSync(PLAY, "utf8");
const launcher = fs.readFileSync(INDEX, "utf8");

let head = null;
function headScript() {
  if (head) return head;
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  head = blocks.find((body) => body.includes("wispcraft_accounts") && body.includes("wispcraft_skin_reloaded"));
  assert.ok(head, "play.html has the inline seeding script");
  return head;
}

class Storage {
  constructor(entries) { this.m = new Map(entries || []); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

function run(entries = []) {
  const localStorage = new Storage(entries);
  const sessionStorage = new Storage();
  const stats = { reloads: 0 };
  const loc = { protocol: "https:", pathname: "/play.html", search: "", reload() { stats.reloads++; } };
  const doc = {
    readyState: "complete",
    addEventListener() {},
    querySelector() { return null; },
    getElementById() { return null; },
    createElement() {
      return {
        getContext: () => ({
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }),
        }),
      };
    },
  };
  Object.defineProperty(doc, "cookie", { configurable: true, get() { return ""; }, set() {} });
  const context = {
    Storage,
    btoa,
    atob,
    localStorage,
    sessionStorage,
    window: { wispcraft: {} },
    document: doc,
    history: { replaceState() {} },
    location: loc,
    fetch: () => Promise.resolve({ ok: false, status: 0 }),
    createImageBitmap: () => Promise.resolve({ width: 64, height: 64 }),
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval() {},
  };
  vm.createContext(context);
  vm.runInContext(headScript(), context, { filename: "play.html head" });
  return {
    localStorage,
    sessionStorage,
    stats,
    win: context.window,
    skin: context.window.wispcraftSkin,
    blob: () => localStorage.getItem("_eaglercraftX.p"),
  };
}

const SIGNED_IN = [
  ["wispcraft_accounts", JSON.stringify([{ username: ACCOUNT, token: "a.b.c", ms: "" }])],
  ["wispcraft_last_used_account", ACCOUNT],
];

const patternSkin = () => {
  const px = new Uint8ClampedArray(64 * 64 * 4);
  for (let i = 0; i < px.length; i += 4) {
    const t = i / 4;
    px[i] = (t * 7) & 255;
    px[i + 1] = (t * 13) & 255;
    px[i + 2] = (t * 29) & 255;
    px[i + 3] = (t * 3) & 255;
  }
  return px;
};

const latin1 = (b64) => Buffer.from(b64, "base64").toString("latin1");
const i32 = (raw, at) => (raw.charCodeAt(at) << 24) | (raw.charCodeAt(at + 1) << 16) | (raw.charCodeAt(at + 2) << 8) | raw.charCodeAt(at + 3);

function skinOf(b64) {
  const raw = latin1(b64);
  const at = raw.indexOf("\u0007\u0000\u0004data");
  assert.ok(at > -1, "blob carries a skin data field");
  const len = i32(raw, at + 7);
  return { raw, len, bytes: Buffer.from(raw.substr(at + 11, len), "latin1") };
}

/* ------------------------------------------------------------ merged page markup ---- */

test("one Settings tab carries the account controls and the Skin column side by side", () => {
  const settingsAt = js.indexOf('<div class="content shown" id="settings">');
  const aboutAt = js.indexOf('<div class="content hidden" id="about">');
  assert.ok(settingsAt > -1 && aboutAt > settingsAt, "Settings and About tabs found");
  const page = js.slice(settingsAt, aboutAt);

  for (const id of ["wisp_url", "save_status", "account_select", "account_health", "account_status", "addbutton", "renewbutton", "removebutton"]) {
    assert.ok(page.includes(`id="${id}"`), `account control kept on the left: ${id}`);
  }
  for (const id of ["skin_panel", "skin_file", "skin_preview", "skin_model", "skin_apply", "skin_reset", "skin_status"]) {
    assert.ok(page.includes(`id="${id}"`), `skin control on the same page: ${id}`);
  }
  assert.ok(page.indexOf('id="removebutton"') < page.indexOf('id="skin_panel"'), "account side comes before the skin side");
  assert.ok(page.includes('class="cols"'), "two-column wrapper");
  assert.ok(page.includes('class="col"'));
  assert.ok(page.includes('type="file" accept="image/png"'));
  assert.ok(page.includes('<option value="0">Classic</option>') && page.includes('<option value="1">Slim</option>'));
  assert.ok(/for="skin_file"/.test(page) && /for="skin_model"/.test(page), "labels are tied to their controls");
  assert.ok(!/href="[^"]*skin/i.test(page), "no link points at a separate skin page");
  assert.ok(!/<iframe/i.test(js), "no frame embeds a separate skin page");
});

test("the sign-in flow stays as it was and the About credit names only Lunamix_", () => {
  assert.ok(js.includes("Scan QR Code or click"), "device-code sentence kept");
  assert.ok(js.includes('<input id="auth_code" class="input inline-code" type="text" readonly value="${A.code}" />'));
  assert.ok(js.includes('id="mslink"'), "Microsoft sign-in link kept");
  assert.ok(js.includes("https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode"), "device-code endpoint kept");
  assert.ok(js.includes("wispcraft_accounts"), "account store kept");
  assert.ok(js.includes("<p><strong>Edited by Lunamix_</strong></p>"), "About credit names only Lunamix_");
});

test("every credit line names Lunamix_ without a bracketed alias", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  for (const [name, text] of [["README.md", readme], ["index.html", launcher], ["wispcraft.js", js]]) {
    assert.ok(!/Lunamix_\s*\(/.test(text), `${name}: no bracketed alias after Lunamix_`);
  }
  assert.ok(launcher.includes('<div class="credit">Edited by Lunamix_</div>'), "launcher credit line");
  assert.ok(js.includes("<p><strong>Edited by Lunamix_</strong></p>"), "About tab credit line");
  assert.ok(readme.includes("Edited by **Lunamix_**."), "README title credit line");
  assert.ok(readme.includes("**Editor and owner of this client and repository: Lunamix_.**"), "README editor line");
});

test("About tab reads as text and the panel spells occurred", () => {
  assert.ok(js.includes('class="value">java://</code>'), "java:// is inline code");
  assert.ok(js.includes('class="value">wss://</code>'), "wss:// is inline code");
  assert.ok(!js.includes('class="input value"'), "no input boxes in the About sentence");
  assert.ok(!js.includes("To connect to Java Minecraft server begin"), "missing word fixed");
  assert.ok(!js.includes("etc.."), "double period fixed");
  assert.ok(!js.includes("occured"), "no misspelt occurred");
  assert.ok(js.includes("An error occurred: "), "panel messages use occurred");
  assert.ok(js.includes("code.value {"), "inline code chip style");
});

test("the settings dialog fits phone widths: skin column stacks and buttons take the width", () => {
  assert.ok(js.includes("grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)"), "two columns on desktop");
  const mediaAt = js.indexOf("@media (max-width: 700px) {");
  assert.ok(mediaAt > -1, "phone media query for the panel");
  const media = js.slice(mediaAt, mediaAt + 900);
  assert.ok(media.includes("grid-template-columns: 1fr"), "columns stack on a phone");
  assert.ok(media.includes("width: calc(100vw - 16px)"), "the dialog uses the phone width");
  assert.ok(media.includes("flex: 1 1 100%"), "action buttons take the column width on a phone");
  assert.ok(js.includes("window.__wispcraftSkinUI&&window.__wispcraftSkinUI()"), "the bundle wires the skin column through the page");
});

test("the page exposes the skin tools and no dead UI names remain", () => {
  assert.ok(html.includes("window.wispcraftSkin = {"), "skin tools exposed");
  assert.ok(html.includes("window.__wispcraftSkinUI = skinUI;"), "skin column wiring exposed");
  for (const file of [html, launcher]) {
    assert.ok(!file.includes("wispcraft_qol_open"), "no removed settings button");
    assert.ok(!file.includes("wispcraft_qol_panel"), "no removed settings panel");
    assert.ok(!file.includes("Client settings"), "no Client settings label");
  }
  assert.ok(!js.includes("wispcraft_qol_open") && !js.includes("wispcraft_qol_panel"), "the bundle has no entry for the removed panel");
  assert.ok(!html.includes('href="skin"') && !html.includes("skin.html"), "no link to an old skin page");
});

/* ------------------------------------------------------------ skin tools ---- */

test("writing a 64x64 skin stores the same profile blob layout as the account seed", () => {
  const c = run(SIGNED_IN);
  const px = patternSkin();
  assert.equal(c.skin.playerName(), ACCOUNT);
  assert.equal(c.skin.write(px, 1), true);

  const blob = c.blob();
  assert.ok(blob, "profile blob written");
  const { raw, len, bytes } = skinOf(blob);
  assert.equal(raw.length, BLOB_BYTES, "blob layout unchanged");
  assert.equal(len, SKIN_BYTES, "skin payload is 16,384 bytes");
  for (let i = 0, j = 0; i < px.length; i += 4, j += 4) {
    if (bytes[j] !== px[i + 3] || bytes[j + 1] !== px[i] || bytes[j + 2] !== px[i + 1] || bytes[j + 3] !== px[i + 2]) {
      assert.fail(`pixel ${i / 4} stored as A,R,G,B, mismatch at byte ${j}`);
    }
  }
  assert.equal(raw.charCodeAt(raw.indexOf("\u0001\u0000\u0005model") + 8), 1, "slim model stored");
  assert.equal(i32(raw, raw.indexOf("presetSkin") + 10), -1, "presetSkin disabled");
  assert.equal(i32(raw, raw.indexOf("customSkin") + 10), 0, "customSkin flagged");
  assert.equal(raw.substr(raw.indexOf("username") + 10, ACCOUNT.length), ACCOUNT, "username preserved");
  assert.ok(raw.indexOf("\u0007\u0000\u0003" + "name") > -1 || raw.indexOf("Skin") > -1, "skin entry carries a name");
});

test("the saved skin reads back for the preview and survives a fresh boot untouched", () => {
  const first = run(SIGNED_IN);
  const px = patternSkin();
  first.skin.write(px, 0);
  const blob = first.blob();

  const later = run(SIGNED_IN.concat([["_eaglercraftX.p", blob]]));
  const cur = later.skin.current();
  assert.ok(cur, "a stored skin is readable");
  assert.equal(cur.model, 0, "classic model read back");
  assert.deepEqual([...cur.rgba], [...px], "pixels read back as RGBA");
  assert.equal(later.blob(), blob, "boot leaves a profile that carries a skin alone");
  assert.equal(later.stats.reloads, 0, "no reload loop");
});

test("a legacy 64x32 skin is completed the same way as the client's converter", () => {
  const c = run(SIGNED_IN);
  const legacy = new Uint8ClampedArray(legacyPixels());
  assert.equal(legacy.length, 64 * 32 * 4);
  assert.deepEqual([...c.skin.normalize(legacy)], [...completeLegacySkin()], "normalize completes the texture");
  assert.equal(c.skin.write(legacy, 0), true);
  const { len, bytes } = skinOf(c.blob());
  assert.equal(len, SKIN_BYTES);
  assert.equal(Buffer.compare(bytes, Buffer.from(legacyArgb())), 0, "the stored bytes match the fixture's completed skin");
});

test("a skin that is not 64x64 or 64x32 is refused and the profile is left alone", () => {
  const c = run(SIGNED_IN.concat([["_eaglercraftX.p", "existing-blob"]]));
  assert.equal(c.skin.normalize(new Uint8ClampedArray(32 * 32 * 4)), null);
  assert.equal(c.skin.write(new Uint8ClampedArray(100 * 4), 0), false);
  assert.equal(c.skin.write(new Uint8ClampedArray(128 * 128 * 4), 0), false);
  assert.equal(c.skin.write(null, 0), false);
  assert.equal(c.blob(), "existing-blob", "nothing was written");
  assert.equal(c.skin.current(), null, "an unreadable blob has no preview");
  const res = c.skin.apply(new Uint8ClampedArray(10), 0);
  assert.deepEqual({ ...res }, { ok: false, reloading: false });
  assert.equal(c.stats.reloads, 0);
});

test("reset returns the profile to the default skin and clears the preview", () => {
  const c = run(SIGNED_IN);
  c.skin.write(patternSkin(), 1);
  assert.ok(c.skin.current(), "skin present before reset");
  assert.equal(c.skin.reset(), true);
  const raw = latin1(c.blob());
  assert.ok(raw.indexOf("\u0007\u0000\u0004data") < 0, "no skin entry after reset");
  assert.equal(i32(raw, raw.indexOf("\u0009\u0000\u0005skins") + 9), 0, "skins list is empty");
  assert.equal(i32(raw, raw.indexOf("presetSkin") + 10), 16, "default preset restored");
  assert.equal(i32(raw, raw.indexOf("customSkin") + 10), -1, "customSkin cleared");
  assert.equal(c.skin.current(), null, "no preview after reset");
});

test("apply writes the skin and reloads once; a second apply saves without another reload", () => {
  const c = run(SIGNED_IN);
  const px = patternSkin();
  const first = c.skin.apply(px, 1);
  assert.deepEqual({ ...first }, { ok: true, reloading: true });
  assert.equal(c.stats.reloads, 1, "one reload to show the skin");
  assert.ok(c.blob(), "skin stored before the reload");
  const rec = JSON.parse(c.localStorage.getItem("wispcraft_boot_log"));
  assert.equal(rec.why, "wispcraft_skin_applied", "the boot line can name the reload as a skin change");

  const second = c.skin.apply(px, 0);
  assert.deepEqual({ ...second }, { ok: true, reloading: false }, "the session guard stops a reload loop");
  assert.equal(c.stats.reloads, 1, "no second reload");
  assert.equal(c.skin.current().model, 0, "the new model was still saved");

  const reset = c.skin.resetAndReload();
  assert.deepEqual({ ...reset }, { ok: true, reloading: false }, "reset also saves without looping");
  assert.equal(c.stats.reloads, 1);
  assert.equal(c.skin.current(), null);
});

test("the player name falls back from a Guest name to the profile blob name", () => {
  const blob = run(SIGNED_IN);
  blob.skin.write(patternSkin(), 0);
  const c = run([
    ["_eaglercraftX.username", btoa("Guest_71c8cc41")],
    ["_eaglercraftX.p", blob.blob()],
  ]);
  assert.equal(c.skin.playerName(), ACCOUNT, "the skin's own username is used, not the guest name");
  const none = run([]);
  assert.equal(none.skin.playerName(), "Player", "a readable default when nothing is stored");
});

/* ------------------------------------------------------------ launcher tidy ---- */

test("the launcher hint shows no raw developer switch and the page can scroll on a phone", () => {
  assert.ok(!launcher.includes("device= to change"), "no ?device= developer text in the hint");
  assert.ok(!launcher.includes("index.html?servers=1 to change"), "no raw index.html?servers=1 hint");
  assert.match(launcher, /Choose a server - the relay is set in Edit Profile\./, "choose-a-server hint names Edit Profile");
  assert.ok(!/html,body\{[^}]*overflow:hidden/.test(launcher), "the launcher is not locked to one screen");
  assert.ok(!/html,body\{[^}]*height:100%/.test(launcher), "short screens can scroll");
  assert.ok(/body\{[^}]*min-height:100vh/.test(launcher), "the body fills the screen at least");
  assert.ok(/@media \(max-width:560px\)\{ \.foot\{flex-wrap:wrap/.test(launcher), "the footer hint gets its own line on a phone");
});
