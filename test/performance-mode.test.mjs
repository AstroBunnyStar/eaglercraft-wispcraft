// Part 3 (lag fixes): the page-side performance mode and the slow crash-journal beat.
// These are static checks of play.html plus the docs; the runtime behaviour was seen in a
// headless Chrome run (settings seeded, restore on Full/Reset, panel opens).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../play.html", import.meta.url), "utf8");
const script = (html.match(/<script id="wispcraft-perf">([\s\S]*?)<\/script>/) || [])[1] || "";

test("play.html carries the performance script, styles and UI", () => {
  assert.ok(script.length > 4000, "wispcraft-perf script is present");
  assert.match(script, /wispcraft_perf_mode/);
  assert.match(script, /wispcraft_perf_backup/);
  assert.match(script, /wispcraft_perf_stats/);
  assert.match(script, /_eaglercraftX\.g/);
  assert.match(html, /#wispcraft_perf_btn \{ position: fixed/);
  assert.match(html, /#wispcraft_perf_panel \{ position: fixed/);
  // the panel offers a clear choice and a way back
  assert.match(script, /\[\"auto\", \"Auto\"/);
  assert.match(script, /\[\"low\", \"Low\"/);
  assert.match(script, /\[\"full\", \"Full\"/);
  assert.match(script, /Reset to defaults/);
  assert.match(script, /Reload now/);
  // the button gets out of the way while the game holds the mouse
  assert.match(script, /pointerlockchange/);
});

test("low path lowers render distance, FPS cap, textures and effects", () => {
  assert.match(script, /lowerNumber\(lines, "renderDistance", 2, changes\)/);
  assert.match(script, /lowerNumber\(lines, "maxFps", mobile \? 30 : 60, changes\)/);
  assert.match(script, /lowerNumber\(lines, "mipmapLevels", 0, changes\)/);
  assert.match(script, /lowerNumber\(lines, "cloudRange", 16, changes\)/);
  assert.match(script, /lowerNumber\(lines, "weatherRadius", 3, changes\)/);
  assert.match(script, /lowerNumber\(lines, "glDebugVerbosity", 0, changes\)/);
  assert.match(script, /lowerNumber\(lines, "entityDistanceScaling", 0\.5, changes\)/);
  assert.match(script, /forceValue\(lines, "graphicsPreset", '"custom"', changes\)/);
  assert.match(script, /forceValue\(lines, "ao", "false", changes\)/);
  assert.match(script, /forceValue\(lines, "enableVsync", "true", changes\)/);
  assert.match(script, /applyDisplayCap\(lines, changes, refresh\)/);
});

test("weak devices are detected and the FPS cap matches the display", () => {
  assert.match(script, /var weak = mobile \|\| lowMemory \|\| software \|\| \(last > 0 && last < 24\)/);
  assert.match(script, /SwiftShader\|llvmpipe\|Software\|softpipe/);
  assert.match(script, /function measureRefresh\(\)/);
  assert.match(script, /if \(state\.mode === "auto"\) applyDisplayCap\(lines, changes, refresh\)/);
  // restore only puts back keys the page itself lowered, so later user choices stay
  assert.match(script, /function restoreFromChanges\(lines, changes\)/);
  assert.match(script, /String\(cur\) === String\(changes\[key\]\.to\)/);
});

test("the client boot waits for the performance seed, with a fallback", () => {
  assert.match(html, /perf\.ready\.then\(go, go\)/);
  assert.match(html, /setTimeout\(go, 2000\)/);
  assert.match(html, /var startMain = function \(\) \{/);
});

test("crash journal no longer copies telemetry and writes localStorage every 2 s", () => {
  assert.match(html, /lastJournalSave >= 15000/);
  assert.match(html, /lastJournalSave = now;\s*\n\s*save\(\);/);
  // the 2 s beat still checks for a recovered visible stall and saves when it finds one
  assert.match(html, /journal\.stallCount = \(journal\.stallCount \|\| 0\) \+ 1;/);
  assert.doesNotMatch(html, /\t\t\t\t\tsave\(\);\n\t\t\t\t\}, 2000\);/);
  // hiding the tab still saves
  assert.match(html, /document\.addEventListener\("visibilitychange", function \(\) \{\s*\n\s*lastMainPulse = performance\.now\(\);\s*\n\s*save\(\);/);
});
