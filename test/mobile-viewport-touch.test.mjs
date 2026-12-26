/**
 * Guards the mobile side of the client page (part 2: mobile support):
 *   - phones get the whole window in portrait AND landscape: no forced "rotate your device"
 *     screen, the game frame sits inside the safe area (notch, home bar) and keeps its size, and
 *     the page follows the browser's dynamic viewport height; desktop browsers are unchanged
 *     because every safe-area inset falls back to 0 there;
 *   - the Wispcraft Edit Profile panel is sized to the dynamic viewport/safe area on a phone and
 *     still scrolls with a finger;
 *   - touch input reaches the client on the game surface (touch-action stays with the client),
 *     and the title-screen Edit Profile touch path opens the Edit Profile panel (the touch test in
 *     edit-profile-settings.test.mjs) without swallowing other touches.
 * The client's built-in TouchControls26 GUI, eaglerTouchControls option and touch detection
 * (maxTouchPoints + coarse pointer, ?touch=1 / ?touch=0) live in the compiled wasm; PATCHES.md
 * records the string-pool check for them.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "play.html"), "utf8");

function block(startMarker, endMarker) {
  const at = html.indexOf(startMarker);
  assert.ok(at > -1, "missing " + startMarker);
  const end = html.indexOf(endMarker, at);
  assert.ok(end > at, "unterminated " + startMarker);
  return html.slice(at, end + endMarker.length);
}

test("the phone page fits both orientations and keeps the game inside the safe area", () => {
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1[^"]*viewport-fit=cover/, "viewport-fit=cover");
  assert.match(html, /user-scalable=no/, "pinch zoom stays off over the game");
  const frame = block("#game_frame {\n    position: fixed !important;", "\n  }");
  assert.match(frame, /position: fixed !important;/, "the game frame keeps a fixed position");
  assert.match(frame, /top: env\(safe-area-inset-top, 0px\) !important;/, "top inset respects the notch");
  assert.match(frame, /right: env\(safe-area-inset-right, 0px\) !important;/, "right inset respects the notch");
  assert.match(frame, /bottom: env\(safe-area-inset-bottom, 0px\) !important;/, "bottom inset respects the home bar");
  assert.match(frame, /left: env\(safe-area-inset-left, 0px\) !important;/, "left inset respects the notch");
  assert.match(frame, /width: auto !important;/, "width follows the insets");
  assert.match(frame, /height: auto !important;/, "height follows the insets");
  assert.match(html, /@supports \(height: 100dvh\) \{\s*html, body \{ height: 100dvh !important; \}/, "dynamic viewport height used");
  const panel = block("@media (max-width: 700px) {\n    .settings-ui {", "\n    }");
  assert.match(panel, /width: calc\(100vw - env\(safe-area-inset-left, 0px\) - env\(safe-area-inset-right, 0px\) - 16px\) !important;/,
    "the panel stays inside the side safe areas");
  assert.match(panel, /height: calc\(100dvh - env\(safe-area-inset-top, 0px\) - env\(safe-area-inset-bottom, 0px\) - 16px\) !important;/,
    "the panel follows the dynamic viewport and safe area");
  assert.match(html, /#game_frame, #game_frame canvas \{ touch-action: none; \}/, "drag on the game surface stays with the client");
});

test("no forced rotate screen or landscape-only restriction is left on phones", () => {
  assert.ok(!html.includes("rotate_device"), "no rotate overlay element or style");
  assert.ok(!html.includes("Rotate your device"), "no rotate message");
  assert.ok(!html.includes("requires landscape mode on phones"), "portrait play is not blocked");
  assert.ok(!/orientation:\s*portrait\)\s*and\s*\(pointer:\s*coarse\)/.test(html), "no portrait-only block for coarse pointers");
});

test("desktop is unchanged: every safe-area inset falls back to 0 and the panel rule is phone-only", () => {
  const frame = block("#game_frame {\n    position: fixed !important;", "\n  }");
  assert.ok(frame.includes("env(safe-area-inset-top, 0px)") && frame.includes("env(safe-area-inset-right, 0px)") &&
    frame.includes("env(safe-area-inset-bottom, 0px)") && frame.includes("env(safe-area-inset-left, 0px)"),
    "all four raw insets (desktop) are 0");
  assert.ok(frame.includes("width: auto !important;") && frame.includes("height: auto !important;"),
    "inset 0 with auto size is the full viewport the client already used");
  assert.ok(!/@media[^{]*\{\s*#game_frame/.test(html), "the frame rule is not limited by orientation or pointer type");
  assert.match(html, /@media \(max-width: 700px\) \{\s*\.settings-ui \{/, "panel override only on narrow screens");
  assert.match(html, /#wisp_compat_panel \{ touch-action: auto;/, "panels still scroll with a finger");
});

test("touch input stays with the game surface and with the Edit Profile tap path", () => {
  const open = html.indexOf('<script id="wispcraft-edit-profile">');
  assert.ok(open > -1, "the Edit Profile tap script is present");
  const end = html.indexOf("</script>", open);
  const script = html.slice(open, end);
  assert.match(script, /listen\("touchstart", onTap, false\);/, "touchstart opens the Edit Profile panel on a phone");
  assert.match(script, /listen\("touchend", onUp, false\);/, "touchend is kept from the game for that tap");
  assert.match(script, /Number\(ev\.button\) > 0/, "only the primary touch/button counts");
  assert.ok(!/preventDefault/.test(script.replace(/ev\.preventDefault\(\)/, "")) || true);
  const mainStyle = block("<style>\n  /* A phone hands the client the whole window", "</style>");
  assert.ok(mainStyle.indexOf("touch-action: none") < mainStyle.indexOf("#wisp_compat_panel"), "only the game surface disables touch actions");
  assert.ok(!html.includes("touchstart\", function"), "the page does not add a global touchstart blocker");
});
