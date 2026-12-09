/**
 * The compatibility gate: what the page decides about a browser before it compiles the client.
 *
 * The client is a Wasm-GC build. On a browser without Wasm GC or WebGL 2 it used to load 43 MB and
 * then show a raw CompileError, which reads as "the client is broken". These cases hold the two
 * promises the gate makes:
 *   - a browser that cannot compile is told which requirement is missing, and is not started;
 *   - a browser that can compile is never blocked, and the backups (in-memory storage, one thread
 *     when workers are refused, prefixed APIs) are installed whether or not it is.
 *
 * The block is cut out of play.html between its markers and run in a vm, the way the page runs it.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const page = fs.readFileSync("play.html", "utf8");
const open = page.indexOf("/* <wisp-compat> */");
const close = page.indexOf("/* </wisp-compat> */", open);
if (open < 0 || close < 0) throw new Error("the compatibility block is not in play.html");
const blockAt = page.lastIndexOf("<script>", open);
const script = page.slice(page.indexOf(">", blockAt) + 1, close);
if (script.includes("</scr" + "ipt")) throw new Error("the compatibility block would close its own script element");

function node(tag) {
  const n = {
    tagName: tag,
    id: "",
    className: "",
    type: "",
    href: "",
    textContent: "",
    value: "",
    style: { cssText: "" },
    childNodes: [],
    onclick: null,
    appendChild(child) {
      this.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      this.childNodes = this.childNodes.filter((c) => c !== child);
      return child;
    },
    addEventListener() {},
    setAttribute() {},
    select() {},
  };
  if (tag === "canvas") {
    n.contexts = [];
    n.getContext = (type) => {
      n.contexts.push(type);
      return type === "webgl2" && !n.noGL ? gl() : null;
    };
  }
  return n;
}

function gl(renderer = "ANGLE (NVIDIA)") {
  return {
    getExtension: (name) => (name === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: 1 } : name === "WEBGL_lose_context" ? { loseContext() {} } : null),
    getParameter: () => renderer,
  };
}

function realm(opts = {}) {
  const store = new Map();
  const throwingStore = {
    getItem: (k) => store.get(k) ?? null,
    setItem() { throw new Error("QuotaExceededError: storage is blocked"); },
    removeItem() { throw new Error("blocked"); },
    clear() {},
    key: () => null,
  };
  const goodStore = () => ({
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
    clear: () => store.clear(),
    key: (i) => [...store.keys()][i] ?? null,
  });

  const appended = [];
  const document = {
    body: null,
    documentElement: { appendChild: (n) => appended.push(n) },
    getElementById: (id) => appended.find((n) => n.id === id) || null,
    createElement: (tag) => {
      const made = node(tag);
      if (opts.noGL) made.noGL = true;
      return made;
    },
    addEventListener: () => {},
    execCommand: () => true,
  };
  if (!opts.headOnly) document.body = { appendChild: (n) => appended.push(n) };

  const consoleLines = [];
  const win = {
    console: {
      warn: (t) => consoleLines.push(String(t)),
      error: (t) => consoleLines.push(String(t)),
    },
    navigator: { userAgent: "test-agent", clipboard: null },
    location: { search: opts.search || "", href: "https://example.invalid/play.html", replace() {} },
    document,
    WebAssembly: opts.webassembly === undefined
      ? (opts.wasmStub ? opts.wasmStub.api : wasmStub(opts).api)
      : opts.webassembly,
    Worker: opts.worker === "none" ? undefined : function Worker(url) {
      if (opts.worker === "throws") throw new Error("Worker refused");
      this.terminate = () => {};
    },
    Blob: function Blob() {},
    URL: { createObjectURL: () => "blob:probe", revokeObjectURL() {} },
    Element: { prototype: {} },
    AudioContext: function AudioContext() {},
    indexedDB: opts.indexedDB === "blocked"
      ? { open() { throw new Error("SecurityError: storage is blocked"); } }
      : { open: () => ({ onerror: null, onsuccess: null, result: { close() {} } }) },
    Promise,
    Object,
    String,
    Array,
    JSON,
    Math,
  };
  win.window = win;
  const local = opts.storage === "throws" ? throwingStore : goodStore();
  const session = opts.storage === "throws" ? throwingStore : goodStore();
  Object.defineProperty(win, "localStorage", { configurable: true, writable: true, value: local });
  Object.defineProperty(win, "sessionStorage", { configurable: true, writable: true, value: session });

  const context = vm.createContext(win);
  vm.runInContext(script, context, { filename: "play.html#wisp-compat" });
  return { win, appended, consoleLines, document };
}

/* The host's own WebAssembly is not the browser being simulated: Node 20 answers `false` for the GC
   probe and Node 26 answers `true`, so a test that leaned on the runtime would pass or fail by the
   engine it runs on. The stub records the bytes the gate probes with, which is the part worth
   asserting, and answers the way a current browser does. */
function wasmStub(opts = {}) {
  const seen = [];
  return {
    seen,
    api: {
      validate(bytes) {
        seen.push(Array.from(bytes));
        return opts.gc !== false;
      },
      compile: () => Promise.resolve({}),
      compileStreaming: () => Promise.resolve({}),
    },
  };
}

const NO_WASM = { validate: () => false, compile: () => Promise.reject(new Error("no")), compileStreaming: () => Promise.reject(new Error("no")) };
const GC_MODULE = "0,97,115,109,1,0,0,0,1,6,2,96,0,0,95,0";

test("a browser with everything gets no blockers and is not held back", () => {
  const stub = wasmStub();
  const { win, appended } = realm({ wasmStub: stub });
  const compat = win.__wispCompat;
  assert.equal(compat.blocked, false, JSON.stringify(compat.blockers));
  assert.equal(compat.blockers.length, 0, "no blockers");
  assert.equal(compat.warnings.length, 0, "no warnings");
  assert.equal(stub.seen.map((bytes) => bytes.join(",")).join(" | "), GC_MODULE, "the gate probes with the GC module");
  assert.equal(compat.caps.wasm, true);
  assert.equal(compat.caps.webgl2, true);
  assert.equal(compat.caps.workers, true);
  assert.equal(compat.caps.localStorage, true);
  assert.equal(appended.length, 0, "no panel when nothing is wrong");
});

test("a browser without Wasm GC is told so, and is not started", () => {
  const { win, appended } = realm({ webassembly: NO_WASM });
  assert.equal(win.__wispCompat.blocked, true);
  assert.match(win.__wispCompat.blockers.join(" "), /Wasm GC|garbage-collected/);
  assert.equal(appended.length, 1, "the panel is drawn");
  const shown = JSON.stringify(appended[0], (k, v) => (k === "onclick" ? undefined : v));
  assert.match(shown, /cannot run the client/i);
  assert.match(shown, /Try anyway/);
});

test("no WebGL 2 is a blocker and names hardware acceleration", () => {
  const { win, appended } = realm({ noGL: true });
  assert.equal(win.__wispCompat.caps.webgl2, false);
  assert.equal(win.__wispCompat.blocked, true);
  assert.match(win.__wispCompat.blockers.join(" "), /WebGL 2/);
  assert.match(win.__wispCompat.blockers.join(" "), /acceleration/);
  assert.equal(appended.length, 1);
});

test("a panel is drawn after DOMContentLoaded when the body does not exist yet", () => {
  const { win, appended } = realm({ webassembly: NO_WASM, headOnly: true });
  assert.equal(appended.length, 0, "nothing appended to a body that is not there");
  assert.equal(win.__wispCompat.blocked, true, "still held back");
});

test("storage that throws on write becomes in-memory storage, and says so", () => {
  const { win } = realm({ storage: "throws" });
  assert.equal(win.__wispCompat.caps.localStorage, false);
  assert.match(win.__wispCompat.warnings.join(" "), /private browsing|will not let the page save/i);
  win.localStorage.setItem("k", "v");
  assert.equal(win.localStorage.getItem("k"), "v", "the shim round-trips");
  assert.equal(win.localStorage.length, 1);
  win.localStorage.removeItem("k");
  assert.equal(win.localStorage.getItem("k"), null);
});

test("a browser that blocks its own database says worlds will not survive, and still runs", () => {
  const { win, appended } = realm({ indexedDB: "blocked" });
  assert.equal(win.__wispCompat.caps.indexedDB, false);
  assert.match(win.__wispCompat.warnings.join(" "), /IndexedDB/);
  assert.match(win.__wispCompat.warnings.join(" "), /gone when the page is reloaded/);
  assert.equal(win.__wispCompat.blocked, false, "losing worlds is a warning, not a lock-out");
  assert.equal(appended.length, 0, "no panel for a browser that can still play");
  assert.match(win.__wispCompat.details(), /IndexedDB: no/);
});

test("a browser with a database reports it", () => {
  const { win } = realm();
  assert.equal(win.__wispCompat.caps.indexedDB, true);
  assert.match(win.__wispCompat.details(), /IndexedDB: yes/);
});

test("phones get the client at their own width, and the page cannot pan under a drag", () => {
  assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1[^"]*viewport-fit=cover/,
    "the client page names a viewport at all");
  assert.match(page, /user-scalable=no/, "a pinch does not zoom the game out from under a finger");
  assert.match(page, /html, body \{ overscroll-behavior: none;/, "pull-to-refresh is off under the game");
  assert.match(page, /#game_frame, #game_frame canvas \{ touch-action: none; \}/,
    "a drag on the game surface is the client's, not the page's");
  assert.match(page, /#wisp_compat_panel \{ touch-action: auto;/, "the panel still scrolls with a finger");
});

test("a browser that refuses workers falls back to one thread instead of failing", () => {
  const { win } = realm({ worker: "throws" });
  assert.equal(win.__wispCompat.caps.workers, false);
  assert.equal(win.__wispCompat.workers, false);
  assert.match(win.__wispCompat.warnings.join(" "), /one thread/i);
  assert.equal(win.__wispCompat.blocked, false, "slow is not broken");
  /* the page reads that flag when it builds the client options */
  assert.match(page, /serverWorker: [^;]*__wispCompat\.workers !== false/);
  assert.match(page, /meshWorkers: [^;\n]*\n[^;]*__wispCompat\.workers !== false/);
});

test("?compat=force lets a held browser through", () => {
  const { win, appended } = realm({ webassembly: NO_WASM, search: "?compat=force" });
  assert.equal(win.__wispCompat.blocked, false);
  assert.equal(appended.length, 0);
  assert.equal(win.__wispCompat.blockers.length, 1, "the reason is still recorded");
});

test("the crash screen explains a compile the gate did not predict", () => {
  const { win, appended } = realm();
  assert.equal(win.__wispCompat.explain(new Error("Import builtin function has incorrect signature")), true);
  assert.equal(appended.length, 1);
  assert.match(JSON.stringify(appended[0], (k, v) => (k === "onclick" ? undefined : v)), /WebAssembly engine is too old/i);
  assert.equal(win.__wispCompat.explain(new Error("something else entirely")), false, "an ordinary crash keeps its own screen");
});

test("a problem found after boot is drawn on the panel, though the browser is fine", () => {
  /* the case this exists for: a school network that blocks every relay. The log line is useless there,
     because the player has no console open. */
  const { win, appended } = realm();
  assert.equal(win.__wispCompat.blocked, false);
  assert.equal(appended.length, 0, "nothing is drawn at boot");

  const advice = "No relay could carry the sign-in from this network. A phone hotspot is the way round it.";
  win.__wispCompat.notice(advice);

  assert.equal(appended.length, 1, "the panel is drawn for it");
  const shown = JSON.stringify(appended[0], (k, v) => (k === "onclick" ? undefined : v));
  assert.match(shown, /This network blocks the relay/);
  assert.match(shown, /phone hotspot/);
  assert.match(shown, /Close/, "a player can get back to the game");
  assert.equal(win.__wispCompat.blocked, false, "the browser is still allowed to start");
  assert.match(win.__wispCompat.warnings.join(" "), /phone hotspot/, "it joins the warnings");
  assert.match(win.__wispCompat.details(), /phone hotspot/, "and the copied details");
});

test("a notice goes under a panel that is already on screen, once", () => {
  const { win, appended } = realm({ webassembly: NO_WASM });
  assert.equal(appended.length, 1, "the gate drew the panel");
  const inner = appended[0].childNodes[0];
  const before = inner.childNodes.length;

  win.__wispCompat.notice("No relay could carry the sign-in from this network.");
  win.__wispCompat.notice("No relay could carry the sign-in from this network.");

  assert.equal(appended.length, 1, "no second panel");
  assert.equal(inner.childNodes.length, before + 1, "the line is added once, not twice");
  assert.equal(win.__wispCompat.warnings.filter((w) => /sign-in from this network/.test(w)).length, 1);
});

test("the boot check puts the hotspot advice on the panel, not only in the log", () => {
  assert.match(page, /window\.__wispCompat\.notice\(msg\)/, "the page reaches the panel");
  assert.match(page,
    /var NO_RELAY_SHOWN = "No relay could carry the sign-in from this network[^"]*phone hotspot is the way round it\."/,
    "the advice the panel gets is a constant, so it is written once");
  assert.match(page, /notice\(NO_RELAY_SHOWN\)/, "and that constant is what reaches the panel");
});

test("the shell does not start when the gate held the browser, and the launcher does not either", () => {
  assert.match(page, /\(async \(\) => \{\n\t*\/\* a browser that failed the compatibility gate[^]*?__wispCompat\.blocked\) return;/);
  const launcher = fs.readFileSync("index.html", "utf8");
  assert.match(launcher, /if \(window\.__wispCompatBlocked\) return;/, "the launcher's go() stays put");
  assert.match(launcher, /compat=force\b[^]*?GAME \+ "\?compat=force"/, "a forced launch stays forced on the game page");
  assert.match(launcher, /<compat-preflight>/, "the launcher has its own pre-flight");
});
