#!/usr/bin/env node
/**
 * Re-applies the local modifications to the vendored Wispcraft bundle (wispcraft.js).
 *
 * Patches (see PATCHES.md for the measured behaviour behind each one):
 *   1. getProfile() diagnostics - the upstream bundle throws a bare
 *      `throw new Error("mc did not return a profile")`, which hides whether the
 *      account has no Java profile (404) or the token/relay was rejected (401/403).
 *      This injects a helper that reports the HTTP status plus a cause hint.
 *   2. Built-in relay default - pins the bundle's fallback relay to the same value
 *      the launcher page ships as DEFAULT, which is read out of index.html so a replaced bundle
 *      cannot drift from the launcher (and --check needs no extra flag).
 *   3. Relay fetch export - publishes the epoxy client on the launcher namespace so a page can reach
 *      an endpoint that sends no CORS headers (the session join).
 *   7. Relay repair - rebuilds the multiplexor once when it has ended, then retries the request.
 *   4. SRV resolution - asks the launcher's cached resolver before the relay dials a Java host.
 *   5. Quick play transport - a matching wss:// address is routed into the Wisp stream.
 *   6. Server entry - appends the launcher's java:// entry to the list the client builds at boot.
 *   8. Runtime relay switch - rebuilds the client on a new relay, gated on connects that are still opening.
 *   9. Join-only reach check - asks the launcher whether the relay can reach this server, and only for a join.
 *  10. Post-connect failure - a stream that errors or ends after connect_tcp ends the socket with
 *      error then close, instead of an unhandled rejection on a socket that stays open.
 *  22. Relay-fault ladder - classify a hyper/TLS/handshake failure in one place, repair through a
 *      helper `LA`'s own parameter cannot shadow, and let the second repair finish on another relay.
 *      The panels describe such a failure instead of pasting hyper's error at the player.
 *  23. Rotation on the game page - the published `play.html` is a separate file with no copy of the
 *      launcher's relay list, so rotation could not move there and the panel claimed a retry on
 *      another relay that never happened. Rotation now reads the list the launcher stores, and tries
 *      three candidates instead of one.
 *  24. The failing host in the panel - a relay fault now carries the URL it was dialing, so the
 *      sentence names the host instead of leaving the report to guess which step died.
 *  25. Account renewal - the sign-in asked for `offline_access` and threw the refresh token away, so
 *      an account died within a day; the record keeps it now, `__renewAccount` trades it for a whole
 *      new session, the account handler renews instead of deleting, and the poll waits out
 *      `slow_down` instead of ending a half-finished sign-in.
 *  26. The account line in Wisp Settings - one line under the picker says whether the saved account
 *      can still join and when its token runs out, and Renew trades the stored token for a session
 *      instead of asking for a new code.
 *  27. Storage fallback - the launcher's shim is copied to the top of the bundle, so a browser that
 *      refuses localStorage does not take the game page down with it.
 *  28. Account restore hook - the boot sign-in is published as `__restoreAccount`, so the storage
 *      shim can apply the account list once its IndexedDB copy has been read back.
 *  29. Editor credit - the About tab names Lunamix_ as the editor of this client, on top of the
 *      existing Wispcraft credits.
 *  30. About tab text - java:// and wss:// are inline code chips again instead of input boxes in the
 *      middle of the sentence, and the two sentences read normally.
 *  31. Sign-in line - the device code is a compact inline field and the account status wraps instead
 *      of overflowing its column; "occurred" is spelt right in the panel messages.
 *  32. Account and skin on one page - the Settings tab is two columns (Wisp Server and Microsoft
 *      Accounts on the left, Skin on the right: upload, preview, Classic/Slim, Apply, Reset), one
 *      column on narrow screens; it calls `window.__wispcraftSkinUI` from the page to wire it up.
 * 7 before 4/5/6 because it rewrites the line patch 3 leaves behind; the numbers otherwise follow
 * the order they were added to the launcher, not the order they run.
 *
 * Usage:
 *   node tools/patch-wispcraft.mjs                 # patch ./wispcraft.js
 *   node tools/patch-wispcraft.mjs --check         # verify only, no writes
 *   node tools/patch-wispcraft.mjs --file path.js  # patch another copy
 *   node tools/patch-wispcraft.mjs --default-relay wss://relay.example/
 *
 * Exit codes: 0 patched/already-patched, 1 --check found a missing patch, 2 anchors unusable.
 *
 * The script is idempotent and never guesses: if a future bundle minifies the
 * profile function differently, it stops with exit 2 and says which anchor vanished.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const HELPER = "__wispProfileError";
const PROFILE_URL = '"https://api.minecraftservices.com/minecraft/profile"';
const ORIGINAL_THROW = 'throw new Error("mc did not return a profile")';
const APPLIED_MARKERS = ['Minecraft profile fetch failed (HTTP ', HELPER + "("];

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};

const file = path.resolve(opt("--file", "wispcraft.js"));
/* index.html is the single source of truth for the default relay; the bundle's pinned fallback
   follows it unless a caller is patching a copy against some other launcher. */
function launcherRelayDefault() {
  const candidates = [path.join(path.dirname(file), "index.html"), path.resolve("index.html")];
  for (const candidate of candidates) {
    try {
      const found = fs.readFileSync(candidate, "utf8").match(/\bvar\s+DEFAULT\s*=\s*"([^"]+)"/);
      if (found) return found[1];
    } catch (err) { /* try the next location */ }
  }
  return null;
}
const relayDefault = opt("--default-relay", launcherRelayDefault() || "wss://anura.pro/");
const checkOnly = flag("--check");

let js;
try {
  js = fs.readFileSync(file, "utf8");
} catch (err) {
  console.error(`[fail] cannot read ${file}: ${err.message}`);
  process.exit(2);
}

const lines = [];
let changed = 0;
let fatal = null;

// ---------------------------------------------------------------- patch 1: relay default
// The bundle resolves its default with `localStorage.wispcraft_wispurl || OI`, so the
// identifier is discovered rather than hard-coded (minifiers rename it between builds).
let defaultId = null;
const refMatch = js.match(/localStorage\.wispcraft_wispurl\s*\|\|\s*([A-Za-z_$][\w$]*)/);
if (!refMatch) {
  lines.push("[skip] relay default: no `localStorage.wispcraft_wispurl||<CONST>` reference found");
} else {
  defaultId = refMatch[1];
  const assign = js.match(new RegExp(`(\\b${defaultId}\\s*=\\s*")(wss?:\\/\\/[^"]*)(")`));
  if (!assign) {
    lines.push(`[skip] relay default: constant ${defaultId} exists but its literal was not found`);
  } else if (assign[2] === relayDefault) {
    lines.push(`[ok]   relay default already ${relayDefault} (${defaultId})`);
  } else {
    js = js.replace(assign[0], `${assign[1]}${relayDefault}${assign[3]}`);
    changed++;
    lines.push(`[fix]  relay default ${assign[2]} -> ${relayDefault} (${defaultId})`);
  }
}

// ---------------------------------------------------------------- patch 2: profile diagnostics
const alreadyApplied = APPLIED_MARKERS.some((m) => js.includes(m));

if (alreadyApplied) {
  lines.push("[ok]   profile error patch already present");
} else {
  const urlAt = js.indexOf(PROFILE_URL);
  const throwAt = js.indexOf(ORIGINAL_THROW);

  if (urlAt < 0) {
    fatal = `profile patch: ${PROFILE_URL} is not in this file - is it the Wispcraft bundle?`;
  } else if (throwAt < 0 || throwAt - urlAt > 900) {
    fatal =
      `profile patch: the throw ${JSON.stringify(ORIGINAL_THROW)} is missing or too far from the profile fetch.\n` +
      "       The bundle was rebuilt with a different shape; open the function around\n" +
      `       ${PROFILE_URL}, check what it throws now, and update ORIGINAL_THROW in this script.`;
  } else {
    // Which variable holds the profile Response? Read it from the fetch binding.
    const window = js.slice(Math.max(0, urlAt - 200), urlAt + 200);
    const binding = window.match(
      /([A-Za-z_$][\w$]*)\s*=\s*await\s+LA\(\s*"https:\/\/api\.minecraftservices\.com\/minecraft\/profile"/
    );

    if (!binding) {
      fatal =
        "profile patch: could not tell which variable holds the profile Response\n" +
        '       (expected `<name> = await LA("https://api.minecraftservices.com/minecraft/profile" ...)`).';
    } else {
      const helperSrc =
        `async function ${HELPER}(r){` +
        'var s=r&&typeof r.status=="number"?r.status:0;' +
        'var h=s===404?"This Microsoft account has no Minecraft: Java Edition profile. Sign in with the account that owns Java Edition (and has launched it once).":' +
        's===401||s===403?"Microsoft/Mojang rejected the session token. Open Wispcraft Settings and add the account again.":' +
        '"The Minecraft profile endpoint returned an unexpected response.";' +
        'var d="";try{var c=r.clone();var x=await c.text();var j=JSON.parse(x);' +
        'd=String(j&&(j.errorMessage||j.error)||"").slice(0,120).replace(/[<>]/g,"")}catch(e){}' +
        'return "Minecraft profile fetch failed (HTTP "+s+"). "+h+(d?" ["+d+"]":"")}';

      // Inject the helper just before the statement that defines the relay default,
      // which sits inside the bundle's own scope; fall back to the file start.
      let injectAt = 0;
      if (defaultId) {
        const declAt = js.search(new RegExp(`(const|let|var)\\s+[^;]{0,120}\\b${defaultId}\\s*=`));
        if (declAt >= 0) injectAt = declAt;
      }
      js = js.slice(0, injectAt) + helperSrc + "\n" + js.slice(injectAt);

      const at = js.indexOf(ORIGINAL_THROW);
      js = js.slice(0, at) + `throw new Error(await ${HELPER}(${binding[1]}))` + js.slice(at + ORIGINAL_THROW.length);
      changed++;
      lines.push(`[fix]  profile error patch applied (response var \`${binding[1]}\`, helper ${HELPER})`);
    }
  }
}

// ---------------------------------------------------------------- patch 3: expose the relay fetch
// The bundle owns an epoxy client (a full HTTP client that speaks HTTPS through the wisp relay), so
// it can reach endpoints a page cannot - sessionserver.mojang.com sends no CORS headers, which is
// what kills an online-mode join. The client itself is module-scoped; this publishes it on the
// launcher namespace so the page's fetch shim can hand those requests to the relay instead of a
// third-party proxy. The identifier is discovered from the `return await <A>,await <B>.fetch(` shape.
const RELAY_MARKER = ".fetchViaRelay=";
const nsId = (js.match(/([A-Za-z_$][\w$]*)\.wispUrl\s*=/) || [])[1];
/* the relay fetch appears in three shapes: the original `return await <ready>,await <client>.fetch(`,
   this generator's first heal (`await <ready>;try{return await <client>.fetch(`) and the bounded one
   (`await <ready>;var __f=...`). The name is matched by its head, and the ready promise and client
   are read from the body, so a later patch can still recognise a bundle it already healed. */
const RELAY_HEAD =
  /async function ([A-Za-z_$][\w$]*)\(A,I\)\{(?:return await [A-Za-z_$][\w$]*,\s*await [A-Za-z_$][\w$]*\.fetch\(|await [A-Za-z_$][\w$]*;(?:var __f=|try\{return await))/;
const relayHead = js.match(RELAY_HEAD);
const fetchFn = relayHead
  ? relayHead[1]
  : (js.match(/function\s+([A-Za-z_$][\w$]*)\s*\([^)]{0,24}\)\s*\{\s*return await [A-Za-z_$][\w$]*,\s*await [A-Za-z_$][\w$]*\.fetch\(/) || [])[1];
const relayBodyAt = relayHead ? relayHead.index : -1;
const relayBody = relayBodyAt < 0 ? "" : js.slice(relayBodyAt, relayBodyAt + 480);
const relayReady = (relayBody.match(/\((?:A,I)\)\{(?:return await|await) ([A-Za-z_$][\w$]*)/) || [])[1];
const relayClient = (relayBody.match(/([A-Za-z_$][\w$]*)\.fetch\(A,I\)/) || [])[1];

const alreadyExported = nsId && new RegExp("\\n" + nsId.replace(/\$/g, "\\$") + "\\.fetchViaRelay=").test(js);
if (alreadyExported) {
  lines.push("[ok]   relay fetch export already present");
} else if (!nsId || !fetchFn) {
  lines.push("[skip] relay fetch export: could not find the namespace or the relay-fetch helper");
} else {
  /* the namespace object owns wispUrl, so this line is module scope: a function declared later is
     hoisted, and the closure only runs when a request is actually made */
  const anchor = new RegExp(`(${nsId.replace(/\$/g, "\\$")}\\.wispUrl\\s*=\\s*void 0;)`);
  if (!anchor.test(js)) {
    lines.push("[skip] relay fetch export: no `<ns>.wispUrl=void 0` anchor at module scope");
  } else {
    js = js.replace(anchor, `$1\n${nsId}.fetchViaRelay=function(u,i){return ${fetchFn}(u,i)};`);
    changed++;
    lines.push(`[fix]  relay fetch exported as ${nsId}.fetchViaRelay (helper ${fetchFn})`);
  }
}

// ---------------------------------------------------------------- patch 7: the relay fetch heals itself
// The epoxy client owns one wisp multiplexor, created once at boot. When the relay drops it (an idle
// page, or the game's own wisp join closing the socket) every later request fails in 1 ms with
// `Wisp(MuxTaskEnded)` - which is what turns a working session join into "Could not reach Minecraft
// session authentication". The settings UI already knows how to rebuild it (a fresh client plus
// replace_stream_provider), so the exported fetch retries through that once before giving up.
const RELAY_REPAIR = "repairRelay";
const repairMatch = fetchFn && relayReady && relayClient ? [relayBody, fetchFn, relayReady, relayClient] : null;
const readyMatch = js.match(/([A-Za-z_$][\w$]*)=new Promise\(A=>([A-Za-z_$][\w$]*)=A\)/);
/* the init function is the async function that constructs the client: `KA=new NA(A,I)` */
function findInitFn(clientVar) {
  const at = js.search(new RegExp("\\b" + clientVar.replace(/\$/g, "\\$") + "=new [A-Za-z_$][\\w$]*\\(A,I\\)"));
  if (at < 0) return null;
  const head = js.slice(Math.max(0, at - 500), at);
  const found = [...head.matchAll(/async function ([A-Za-z_$][\w$]*)\s*\(A\)\s*\{/g)];
  return found.length ? found[found.length - 1][1] : null;
}
const initFn = repairMatch ? findInitFn(repairMatch[3]) : null;
const exportMatch = js.match(/([A-Za-z_$][\w$]*)\.fetchViaRelay=function\(u,i\)\{return ([A-Za-z_$][\w$]*)\(u,i\)\};/);

if (js.includes('.' + RELAY_REPAIR + '=')) {
  lines.push("[ok]   relay repair patch already present");
} else if (!repairMatch || !readyMatch || !initFn || !exportMatch) {
  lines.push("[skip] relay repair: could not resolve the epoxy client, its ready promise or the init function");
} else {
  const [, fetchFn, readyPromise, client] = repairMatch;
  const [, promiseId, resolver] = readyMatch;
  const ns = exportMatch[1];
  /* single flight: the profile and session requests fail together, and rebuilding the client twice
     at once would swap the multiplexor out from under the first repair */
  const repair =
    `${ns}.${RELAY_REPAIR}=function(){if(!${ns}.__repairPending){` +
    `var p=${ns}.__repairPending=(async function(){try{${promiseId}=new Promise(function(r){${resolver}=r}),` +
    `${initFn}(${ns}.wispUrl),await ${promiseId},await ${client}.replace_stream_provider();return true}` +
    `catch(e){return String((e&&e.message)||e)}})();` +
    `p.then(function(){if(${ns}.__repairPending===p)${ns}.__repairPending=null})}` +
    `return ${ns}.__repairPending};\n` +
    `${ns}.fetchViaRelay=async function(u,i){try{return await ${fetchFn}(u,i)}catch(e){` +
    `var m=String((e&&e.message)||e);if(/MuxTaskEnded|Multiplexor task ended/.test(m)){` +
    `await ${ns}.${RELAY_REPAIR}();return await ${fetchFn}(u,i)}throw e}};`;
  js = js.replace(exportMatch[0], repair);
  changed++;
  lines.push(`[fix]  relay fetch retries through a rebuilt multiplexor (${client}, ${initFn}, ${promiseId})`);
}

// ---------------------------------------------------------------- patch 4: SRV for every Java connect
// The bundle resolves `_minecraft._tcp.<host>` with a fetch through its own epoxy client. That fetch
// only works while the wisp multiplexor is healthy: when it is not, the SRV lookup throws, the catch
// swallows it and the relay is asked for the bare host (minemen.club times out; geo.minemen.club is
// the real target). The launcher page owns a two-provider resolver with a 6 hour cache, so prefer it
// and keep the upstream lookup as the fallback.
// The answer shape matters: the launcher's resolver returns the record's target as a string
// (`"geo.minemen.club"`, or `"host:port"` for a non-default port), which is also what it has always
// returned. The first version of this patch only understood `{host, port}`, so it dropped the answer
// and the join still dialled minemen.club - the apex name, which no relay can reach. Both shapes are
// accepted now, and a bare host gets the default 25565 so the dial has a port to work with.
/* the `{host, port}` form is normalised to the string the launcher returns, and this exact line is
   also the marker for "the string form is understood" when --check inspects a bundle */
const SRV_SHAPE = 'if(__srv&&typeof __srv=="object")__srv=String(__srv.host||"")+(__srv.port?":"+__srv.port:"");';
const SRV_MARKER = '" -> "+__srv)';
const SRV_ANCHOR = "async forward(A){let I;try{";
/* the {host,port}-only form this patch shipped first: an upgraded bundle carries it in place, so it
   is replaced rather than left alone (and not mistaken for "already present") */
const SRV_OLD_SRC =
  'if(typeof window.wispcraftResolveSrv=="function"){try{var __srv=await window.wispcraftResolveSrv(this.url.hostname);' +
  'if(__srv&&__srv.host){I=new URL("java://"+__srv.host+":"+(__srv.port||25565)),' +
  'window.wispcraftNote&&window.wispcraftNote("srv "+this.url.hostname+" -> "+__srv.host+":"+(__srv.port||25565))}}catch(e){}}';
const srvSrc =
  "if(typeof window.wispcraftResolveSrv==\"function\"){try{var __srv=await window.wispcraftResolveSrv(this.url.hostname);" +
  SRV_SHAPE +
  "if(__srv){__srv.indexOf(\":\")<0&&(__srv+=\":25565\"),I=new URL(\"java://\"+__srv)," +
  "window.wispcraftNote&&window.wispcraftNote(\"srv \"+this.url.hostname+\" -> \"+__srv)}}catch(e){}}";

if (js.includes(SRV_MARKER) && js.includes(SRV_SHAPE)) {
  lines.push("[ok]   srv resolution patch already present");
} else if (js.includes(SRV_OLD_SRC)) {
  js = js.split(SRV_OLD_SRC).join(srvSrc);
  changed++;
  lines.push("[fix]  srv resolution accepts the resolver's string target (upgraded the {host,port}-only form)");
} else if (!js.includes(SRV_ANCHOR)) {
  lines.push("[skip] srv resolution: the java forward() anchor was not found");
} else {
  js = js.replace(SRV_ANCHOR, SRV_ANCHOR + srvSrc);
  changed++;
  lines.push("[fix]  srv resolution routed through window.wispcraftResolveSrv, string target accepted");
}

// ---------------------------------------------------------------- patch 5: quick play opens in Wisp mode
// Quick Play (?server=<host>) makes the client dial wss://<host>: an EaglerX socket, which no Java
// server answers ("connection dropped without a WebSocket close frame (code 1006)"). The bundle's
// window.WebSocket proxy is where the transport is chosen - java:// addresses become the Wisp stream
// (VI) - so when the launcher publishes window.wispcraftJavaQuickPlay, the same host arriving as
// wss:// is routed to the Wisp stream instead. The Wisp stream's own SRV step then applies the
// _minecraft._tcp record, so minemen.club reaches geo.minemen.club:25565. The java:// URL shape is
// the bundle's own double form: the proxy splits java://java://<host>:<port> into host "java" plus
// the real address, which is what the stream class parses.
const QP_MARKER = "window.wispcraftJavaQuickPlay";
const QP_ANCHOR = 'return Q&&"settings"==B.hostname?new mI:new xI(g,C)}});';

if (js.includes(QP_MARKER)) {
  lines.push("[ok]   quick play wisp patch already present");
} else if (!js.includes(QP_ANCHOR)) {
  lines.push("[skip] quick play wisp: the WebSocket proxy tail was not found");
} else {
  const qpSrc =
    'if(Q&&"settings"==B.hostname)return new mI;' +
    'if("wss:"==B.protocol||"ws:"==B.protocol){var __qp=window.wispcraftJavaQuickPlay;' +
    'if(__qp){var __h=String(B.hostname||"").toLowerCase(),__want=[__qp.request,__qp.host];' +
    'if(__want.indexOf(__h)>=0||__want.indexOf(__h.replace(/^www\\./,""))>=0){' +
    'var __s=new VI("java://java://"+__qp.host+":"+(__qp.port||25565));' +
    'window.wispcraftNote&&window.wispcraftNote("quick play "+__h+" -> wisp "+__qp.host+":"+(__qp.port||25565));' +
    'return __s.start(),__s}}}' +
    'return new xI(g,C)}});';
  js = js.replace(QP_ANCHOR, qpSrc);
  changed++;
  lines.push("[fix]  quick play routed into wisp mode for the launcher's java target");
}

// ---------------------------------------------------------------- patch 6: launcher-supplied server entry
// The launcher cannot write the client's server list (the client owns it), and the client's own
// networking runs in a wasm worker a page cannot patch, so Quick Play cannot be moved onto Wisp from
// the page. What the launcher can do is hand the client an entry: eaglercraftXOpts is read at
// startup, and this setter is where the list is built (it already injects the settings:// entry).
// Appending window.wispcraftJavaEntry here survives the client's own later assignment of the same
// property, which would otherwise replace the list and drop the entry.
const ENTRY_MARKER = 'window.wispcraftJavaEntry&&';
const ENTRY_ANCHOR = 'set(A){$I=A,$I?.servers?$I.servers.unshift(Ag):$I.servers=[Ag]}';

if (js.includes(ENTRY_MARKER)) {
  lines.push("[ok]   launcher server entry patch already present");
} else if (!js.includes(ENTRY_ANCHOR)) {
  lines.push("[skip] launcher server entry: the eaglercraftXOpts setter was not found");
} else {
  const entrySrc =
    'set(A){$I=A,$I?.servers?$I.servers.unshift(Ag):$I.servers=[Ag],' +
    'window.wispcraftJavaEntry&&($I.servers.push(window.wispcraftJavaEntry),' +
    'window.wispcraftNote&&window.wispcraftNote("server list: added "+window.wispcraftJavaEntry.addr))}';
  js = js.replace(ENTRY_ANCHOR, entrySrc);
  changed++;
  lines.push("[fix]  launcher-supplied server entry appended to eaglercraftXOpts.servers");
}

// ---------------------------------------------------------------- patch 8: the relay can be switched at run time
// The bundle resolves its relay once, at module init (`A.wispUrl = ... || localStorage[..] || OI`),
// and builds the epoxy client (and its wisp multiplexor) from that value. Writing the localStorage
// key afterwards therefore changes nothing the client dials - a page that "switches relay" that way
// only fools itself, and the join still fails with code 1006. The settings picker already knows the
// real sequence (rebuild the client, then replace the wasm side's stream provider); this publishes
// it as `window.wispcraft.switchRelay(url)` so the launcher can move a live join to a relay that can
// reach the server, and report the address the client now dials.
//
// A rebuild swaps the stream provider under every stream the client has open, so switchRelay also
// owns the gate the java stream uses around connect_tcp: it waits for the connections that are
// still opening (a Multiplayer ping sweep is a burst of them) and holds new ones back until the
// rebuild is done. If they do not finish in time it refuses the switch instead of pulling the
// provider out from under them.
const SWITCH_MARKER = ".switchRelay=";
const SWITCH_ANCHOR = "A.setWispUrl=TI,";
const GATE_MARKER = ".__enterConnect=";

if (js.includes(SWITCH_MARKER) && js.includes(GATE_MARKER)) {
  lines.push("[ok]   runtime relay switch already present");
} else if (!repairMatch || !readyMatch || !initFn || js.split(SWITCH_ANCHOR).length - 1 !== 1) {
  lines.push("[skip] runtime relay switch: could not resolve the client, its ready promise or the export tail");
} else {
  const client = repairMatch[3], readyPromise = repairMatch[2], resolver = readyMatch[2];
  const gateSrc =
    "A.__connects=0,A.__idleWaiters=[],A.__connectWaiters=[];" +
    "A.__enterConnect=function(){if(!A.__switching){A.__connects++;return Promise.resolve()}" +
    "return new Promise(function(r){A.__connectWaiters.push(function(){A.__connects++,r()})})};" +
    "A.__leaveConnect=function(){if(A.__connects>0)A.__connects--;" +
    "if(!A.__connects){var w=A.__idleWaiters;A.__idleWaiters=[];for(var i=0;i<w.length;i++)w[i]()}};" +
    /* resolves false when the connects that were running have not finished within ms */
    "A.__idle=function(ms){if(!A.__connects)return Promise.resolve(true);" +
    "return new Promise(function(res){var d=0,t=setTimeout(function(){if(!d){d=1,res(false)}},ms);" +
    "A.__idleWaiters.push(function(){if(!d){d=1,clearTimeout(t),res(true)}})})};" +
    "A.__releaseConnects=function(){var w=A.__connectWaiters;A.__connectWaiters=[];for(var i=0;i<w.length;i++)w[i]()};";
  const switchSrc =
    "A.switchRelay=function(url,sessionOnly){" +
    "var run=function(){var prev=A.wispUrl;return (async function(){" +
    /* the boot build may still be in flight; it resolves this promise and would otherwise do so
       again after the rebuild, leaving the two clients swapped */
    `await ${readyPromise};` +
    'var want;try{want=new URL(String(url));want.pathname.endsWith("/")||(want.pathname+="/"),want=want.href}' +
    'catch(e){return {ok:false,why:"invalid url"}}' +
    `if(want===A.wispUrl&&${client})return {ok:true,relay:want,unchanged:true};` +
    "A.__switching=!0;var idle=await A.__idle(6000);" +
    "if(!idle){A.__switching=!1,A.__releaseConnects();" +
    'return {ok:false,why:"other connections are still opening"}};' +
    "try{" +
    `A.wispUrl=want,${readyPromise}=new Promise(function(r){${resolver}=r}),${initFn}(want),` +
    `await ${readyPromise},await ${client}.replace_stream_provider();` +
    /* sessionOnly: move this tab, leave the player's saved relay alone */
    'if(!sessionOnly)try{localStorage.setItem("wispcraft_wispurl",want)}catch(e){}' +
    "return {ok:true,relay:want,previous:prev}}" +
    /* a rebuild that failed has already put `want` in `A.wispUrl`: go back to the relay this session
       came from and rebuild there, so a relay that cannot be built is a refusal, not a dead session */
    `catch(err){A.wispUrl=prev;try{${readyPromise}=new Promise(function(r){${resolver}=r}),${initFn}(prev),` +
    `await ${readyPromise},await ${client}.replace_stream_provider()}catch(_){}` +
    "return {ok:false,why:String((err&&err.message)||err),relay:prev,restored:!0}}" +
    "}finally{A.__switching=!1,A.__releaseConnects()}" +
    "})()};" +
    "var p=(A.__relaySwitch||Promise.resolve()).then(run);" +
    "A.__relaySwitch=p.then(function(r){return r},function(e){return {ok:false,why:String((e&&e.message)||e)}});" +
    "return A.__relaySwitch};";
  js = js.replace(SWITCH_ANCHOR, gateSrc + switchSrc + SWITCH_ANCHOR);
  changed++;
  lines.push(`[fix]  runtime relay switch with a connect gate (${client}, ${initFn}, ${readyPromise})`);
}

// ---------------------------------------------------------------- patch 9: a join checks its relay first, a ping does not
// The java stream is used for two very different things: the Multiplayer screen pings every entry to
// draw its MOTD, and the player joins one server. Both arrive as `java://` sockets, and they look
// identical until the client's first frame - a ping sends the string "accept: motd", a join sends its
// binary handshake. So the stream dispatches `open` before it dials, waits for that first frame, and
// only a join waits on the launcher's reach probe and possibly a relay switch. A status ping never
// touches the relay choice, which is what keeps a Multiplayer screen from probing for servers nobody
// is joining. The dial itself is deferred until then, so a switch still happens before the join's TCP
// is opened, and it is bracketed by the connect gate patch 8 publishes.
const DIAL_INTENT_MARKER = "__wispDialIntent";
/* forward() runs before the dial now, so a dial that throws has to be able to reach the socket */
const DIAL_FAIL_MARKER = "__onFail";
/* The join-only behaviour must stay on java sockets. forward() also carries every HTTPS request the
   epoxy client makes (Microsoft sign-in, the Mojang session join), and those streams must keep their
   original order: the wasm provider's connected callback fires AFTER connect_tcp, and there is no
   Minecraft frame to wait for and no java server to probe. Applying the java path to them made every
   API call probe the endpoint on port 25565 and answer the provider before the dial, which is the
   `tls handshake eof` / silent hang that broke sign-in and online-mode joins. */
const JAVA_DIAL_MARKER = "__wispDialJava";
const JAVA_STREAM_MARKER = "__javaSocket";
const FWD_OLD_3 =
  "async forward(A,__onFail,__onDone){var __open=A;queueMicrotask(function(){try{__open()}catch(e){__onFail&&__onFail(e)}});let I;try{";
const FWD_2 =
  "async forward(A,__onFail){var __java=this.__javaSocket===1,__open=A;" +
  "if(__java)queueMicrotask(function(){try{__open()}catch(e){__onFail&&__onFail(e)}});let I;try{";
const FWD_3 =
  "async forward(A,__onFail,__onDone){var __java=this.__javaSocket===1,__open=A;" +
  "if(__java)queueMicrotask(function(){try{__open()}catch(e){__onFail&&__onFail(e)}});let I;try{";
const START_OPEN = "this.inner.forward(()=>{this.readyState=WebSocket.OPEN";
const START_FLAG = "this.inner.__javaSocket=1,this.inner.forward(()=>{this.readyState=WebSocket.OPEN";
const OLD_DIAL_START = "/* __wispDialIntent: wait for the client's first frame before dialing */";
/* `const g=__g;` ends the old block and is also the point the original code called A() at */
const JAVA_DIAL =
  "/* __wispDialJava: the join-only reach check belongs to java sockets, not to HTTPS calls */" +
  "var __self=this,__h=I?I.hostname:this.url.hostname," +
  '__p=parseInt((I?I.port:this.url.port)||"25565",10)||25565,' +
  "__t=I?I.host:this.url.host,__fm=parseInt(window.wispcraftFrameTimeout,10)||4000;" +
  "if(__java&&void 0===__self.__frame){await new Promise(function(r){var d=0;" +
  '__self.__decide=function(v){if(d)return;d=1,r(v)};' +
  'setTimeout(function(){if(!d){d=1,r("data")}},__fm)})}' +
  'if(__java&&__self.__frame!=="motd"&&window.wispcraftEnsureRelayReaches&&__h){' +
  "try{await window.wispcraftEnsureRelayReaches(__h,__p)}catch(e){}}" +
  "var __ns=window.wispcraft,__g,__bad;" +
  "if(__ns&&__ns.__enterConnect)await __ns.__enterConnect();" +
  "var __ms=parseInt(window.wispcraftDialTimeout,10)||15000,__timer," +
  "__dial=(async function(x){return await SA,await KA.connect_tcp(x)})(__t);" +
  "__dial.catch(function(){});" +
  "try{__g=await Promise.race([__dial,new Promise(function(_,rej){__timer=setTimeout(function(){" +
  'rej(new Error("the relay did not connect within "+__ms+" ms"))},__ms)})])}catch(e){__bad=e}' +
  "finally{clearTimeout(__timer),__ns&&__ns.__leaveConnect&&__ns.__leaveConnect()}" +
  "if(!__g){" +
  'var __why=String((__bad&&(__bad.message||__bad))||"did not connect");' +
  "if(__java)window.wispcraftNote&&window.wispcraftNote(\"relay dial failed for \"+__t+\": \"+__why);" +
  "__onFail&&__onFail(__bad);return}" +
  /* an HTTPS stream gets the connected callback in the position the original code called it in */
  "const g=__g;if(!__java){try{__open()}catch(e){__onFail&&__onFail(e)}}";
const FWD_OPEN_ANCHOR = "async forward(A){let I;try{";
/* the trailing A() is the original "connected" callback: open is dispatched before the dial now, so
   it is consumed by the replacement instead of firing twice */
const DIAL_ANCHOR = "const g=await async function(A){return await SA,await KA.connect_tcp(A)}(I?I.host:this.url.host);A();";
const SEND_ANCHOR = 'send(A){let I;if("string"!=typeof A){';
const MOTD_ANCHOR = 'else"accept: motd"==A.toLowerCase()&&this.inner.ping()}';
const IMPL_ANCHOR = "this.impl=B}ping(){";
const START_ANCHOR = 'this.inner.forward(()=>{this.readyState=WebSocket.OPEN,this.dispatchEvent(new Event("open"))})';
const CLOSE_ANCHOR = "close(){if(this.readyState!=WebSocket.CLOSING&&this.readyState!=WebSocket.CLOSED){";

const dialAnchors = [FWD_OPEN_ANCHOR, DIAL_ANCHOR, SEND_ANCHOR, MOTD_ANCHOR, IMPL_ANCHOR, START_ANCHOR, CLOSE_ANCHOR];
const dialAnchorOk = dialAnchors.every((a) => js.split(a).length - 1 === 1);

if (js.includes(JAVA_DIAL_MARKER) && js.includes(JAVA_STREAM_MARKER)) {
  lines.push("[ok]   join-only reach check already present (java sockets only)");
} else if (js.includes(OLD_DIAL_START) && js.includes("async forward(A,__onFail,__onDone){")) {
  /* A bundle built before the java-only split already carries the old dial block. Rewrite it in
     place: the block is delimited by its marker and by `const g=__g;`, which is also the point the
     original code called the connected callback at. */
  const at = js.indexOf(OLD_DIAL_START);
  const endMark = "const g=__g;";
  const end = js.indexOf(endMark, at);
  if (at < 0 || end < 0 || !js.includes(START_OPEN)) {
    lines.push("[skip] join-only reach check: the earlier dial block could not be delimited");
  } else {
    js = js.slice(0, at) + JAVA_DIAL + js.slice(end + endMark.length);
    js = js.replace(FWD_OLD_3, FWD_3);
    js = js.replace(START_OPEN, START_FLAG);
    changed++;
    lines.push("[fix]  java stream: the join path is java-only again, and HTTPS streams keep their connect order");
  }
} else if (!dialAnchorOk) {
  lines.push("[skip] join-only reach check: the java stream anchors were not all found once");
} else {
  /* open first: the client identifies itself in its first frame, and a join buffers that handshake
     until the connection below is established. The second argument is the socket's failure callback,
     which the original code never passed because open could not fail before the dial.
     A() has to run *outside* the block below: that block declares `const A = await LA(...)`, so the
     parameter is in its temporal dead zone inside it and calling A() there throws into the SRV
     catch - the open event would never fire at all. */
  js = js.replace(
    FWD_OPEN_ANCHOR,
    /* a microtask, not a direct call: WI.start() runs inside the socket's constructor (the bundle's
       WebSocket proxy does this), so dispatching open there reaches nobody - a caller that does
       `s = new WebSocket(..); s.onopen = ..` attaches its handler after the constructor returns. A
       real socket delivers open asynchronously for the same reason. The frame wait below still
       keeps open ahead of the dial. Only a java socket gets this: an HTTPS stream's callback is the
       provider's connected resolver, and it has to run after the dial. */
    FWD_2
  );

  /* VI.__fail(): open already fired, so a dial that never connects has to end in the events a real
     socket would send - error, then close - or the join waits forever on an open, silent socket */
  js = js.replace(
    CLOSE_ANCHOR,
    "__fail(){if(this.readyState===WebSocket.CLOSED||this.readyState===WebSocket.CLOSING)return;" +
      "this.readyState=WebSocket.CLOSING;try{this.inner.eaglerIn.abort()}catch(e){}" +
      'try{this.dispatchEvent(new Event("error"))}catch(e){}' +
      'this.readyState=WebSocket.CLOSED;this.dispatchEvent(new Event("close"))}' +
      CLOSE_ANCHOR
  );
  js = js.replace(START_ANCHOR, "this.inner.__javaSocket=1," + START_ANCHOR.slice(0, -1) + ",()=>this.__fail())");

  js = js.replace(
    SEND_ANCHOR,
    "send(A){var __f=typeof A===\"string\"&&\"accept: motd\"===A.toLowerCase()?\"motd\":\"data\";" +
      "if(void 0===this.inner.__frame){this.inner.__frame=__f;var __d=this.inner.__decide;" +
      "__d&&(this.inner.__decide=null,__d(__f))}" +
      SEND_ANCHOR.slice("send(A){".length)
  );
  /* the anchor ends with the brace that closes send(), so the replacement has to keep it */
  js = js.replace(MOTD_ANCHOR, 'else if("accept: motd"==A.toLowerCase()){this.inner.impl?this.inner.ping():this.inner.__wantPing=1}}');
  js = js.replace(IMPL_ANCHOR, "this.impl=B,this.__wantPing&&(this.__wantPing=0,this.ping())}ping(){");

  js = js.replace(DIAL_ANCHOR, JAVA_DIAL);
  changed++;
  lines.push("[fix]  java stream asks for the reach check only for a join, and dials behind the connect gate");
}

// ---------------------------------------------------------------- patch 10: a failure after the dial still ends the socket
// connect_tcp is only the relay's answer. The target is dialled behind it, so a server that refuses
// or drops the stream fails *after* the socket has already dispatched open. The bundle wires the
// connected stream into two detached `for(;;)` loops and drops both promises on the floor, so that
// failure arrives as an unhandled rejection while the socket sits at open forever - measured live,
// a join through a relay that accepted the stream left Multiplayer waiting with no error and no
// close. This depends on patch 9: `__onFail` (the forward() failure callback) and `__fail()` (the
// error-then-close path on the socket) are what the loops report into.
const STREAM_MARKER = "java stream failed after connect";
const WIRE_ANCHOR = "const C=WA(g.write.getWriter(),A=>A.inner);this.rawEpoxy=C.getWriter();";
const READ_LOOP_END = "if(g||!C)return;await B.epoxyRead(C),A--}})()";
const SEND_LOOP_END = "if(g||!C)return;await B.eaglerRead(C),A--}})()";
const IMPL_TAIL_ANCHOR = ",this.impl=B,this.__wantPing&&(this.__wantPing=0,this.ping())}ping(){";
const OUT_LOOP_ANCHOR =
  'this.readyState=WebSocket.CLOSING,this.dispatchEvent(new Event("close")),this.readyState=WebSocket.CLOSED}' +
  'catch(A){console.error(A),this.dispatchEvent(new Event("error"))}})()}';

const streamAnchors = [WIRE_ANCHOR, READ_LOOP_END, SEND_LOOP_END, IMPL_TAIL_ANCHOR, OUT_LOOP_ANCHOR];
if (js.includes(STREAM_MARKER)) {
  lines.push("[ok]   post-connect failure patch already present");
} else if (!js.includes("__fail(){") || !streamAnchors.every((a) => js.split(a).length - 1 === 1)) {
  lines.push("[skip] post-connect failure: the socket or the stream wiring anchor was not found once");
} else {
  /* one reporter for everything that can go wrong after the dial: the note names the reason for the
     player, and the socket's own failure callback does the error then close */
  const failSrc =
    "var __sf=function(e){window.wispcraftNote&&window.wispcraftNote(\"java stream failed after connect: \"+" +
    "String((e&&(e.message||e))||\"stream error\"));__onFail&&__onFail(e)};try{";
  js = js.replace(WIRE_ANCHOR, failSrc + WIRE_ANCHOR);
  /* a stream that ends is as dead as one that throws: both would otherwise leave an open, silent
     socket behind, and the normal close path is already guarded by __fail()'s readyState check */
  js = js.replace(READ_LOOP_END, "if(g||!C)return void __sf();await B.epoxyRead(C),A--}})().catch(__sf)");
  js = js.replace(SEND_LOOP_END, "if(g||!C)return void __sf();await B.eaglerRead(C),A--}})().catch(__sf)");
  js = js.replace(
    IMPL_TAIL_ANCHOR,
    ",this.impl=B,this.__wantPing&&(this.__wantPing=0,this.ping())}catch(__e){__sf(__e)}}ping(){"
  );
  /* the socket's own outbound loop had the same hole: a read that threw dispatched error and left
     readyState at OPEN, and a second close after __fail() would fire twice */
  js = js.replace(
    OUT_LOOP_ANCHOR,
    'this.readyState!==WebSocket.CLOSED&&(this.readyState=WebSocket.CLOSING,' +
      'this.dispatchEvent(new Event("close")),this.readyState=WebSocket.CLOSED)}' +
      "catch(A){console.error(A),this.__fail()}})()}"
  );
  changed++;
  lines.push("[fix]  post-connect stream failures end the socket with error then close");
}

// ---------------------------------------------------------------- patch 11: an orderly close stays orderly
// Patch 10 made every stream failure an `error` then `close`, which is right for a failure and wrong
// for a close nobody is sorry about. Two cases are not failures, and both were noisy:
//   * `close()` - the game hanging up - only flipped readyState, so no `close` event was ever sent.
//     A real socket always sends one, and the client waits for it to leave the world/server.
//   * a stream that simply ENDS - the relay or the server closing its side, the ordinary end of a
//     session - went through patch 10's reporter, so a normal disconnect reached the game as an
//     `error` before the `close` (observed live as the failure note, "stream error", for a target the
//     relay could not reach at all).
// Both now take one quiet close: no `error`, one `close`. The quiet close stays out of the player's
// way, but a join that ends this way must still leave a trace: the launcher log gets one plain note
// naming the address that was dialled, so a session that dies with no relay error is not a blank
// line in the log. The loops that are still running are told to wind up silently (__wispQuiet), so a
// second ending cannot add a note or a second close, and a socket that was already closed is never
// closed again.
const QUIET_MARKER = "__quietClose()";
const QUIET_NOTE_MARKER = "java stream ended for ";
const FWD_SIG_ANCHOR = "async forward(A,__onFail){";
const FAIL_SRC_ANCHOR =
  'var __sf=function(e){window.wispcraftNote&&window.wispcraftNote("java stream failed after connect: "+' +
  'String((e&&(e.message||e))||"stream error"));__onFail&&__onFail(e)};try{';
const DONE_BRANCH = "if(g||!C)return void __sf();";
const START_CB_ANCHOR = ",()=>this.__fail())";
const OUT_CATCH_ANCHOR = "catch(A){console.error(A),this.__fail()}})()}";
const CLOSE_BODY_ANCHOR =
  "close(){if(this.readyState!=WebSocket.CLOSING&&this.readyState!=WebSocket.CLOSED){" +
  "this.readyState=WebSocket.CLOSING;try{this.inner.eaglerIn.abort()}catch(A){}this.readyState=WebSocket.CLOSED}}";

const quietAnchors = [FWD_SIG_ANCHOR, FAIL_SRC_ANCHOR, START_CB_ANCHOR, OUT_CATCH_ANCHOR, CLOSE_BODY_ANCHOR];
if (js.includes(QUIET_MARKER) && js.includes(QUIET_NOTE_MARKER)) {
  lines.push("[ok]   quiet close already present");
} else if (js.includes(QUIET_MARKER)) {
  lines.push("[skip] quiet close: this bundle has the earlier quiet close but no end-of-stream note; regenerate it from the base bundle");
} else if (
  !js.includes(STREAM_MARKER) ||
  js.split(DONE_BRANCH).length - 1 !== 2 ||
  !quietAnchors.every((a) => js.split(a).length - 1 === 1)
) {
  lines.push("[skip] quiet close: the failed-close text or one of its anchors was not found once");
} else {
  /* the clean end of a loop reports a done close, and the failure reporter goes quiet once the
     socket has been closed on purpose */
  js = js.replace(FWD_SIG_ANCHOR, "async forward(A,__onFail,__onDone){");
  js = js.replace(
    FAIL_SRC_ANCHOR,
    /* a clean end still says so in the log, once, naming what was dialled. `__self` here is the
       stream impl (`this` in forward()), not the socket, which is why the flags sit on the impl
       next to __wispQuiet - the same object close() marks. A stream that already failed, or a
       socket the game closed on purpose, says nothing: its own path already spoke. */
    "var __done=function(){if(!__self.__wispQuiet&&!__self.__wispFail&&window.wispcraftNote&&__t)" +
      'window.wispcraftNote("java stream ended for "+__t+" (closed with no relay error)");' +
      "__self.__wispQuiet=1,__onDone&&__onDone()}," +
      "__sf=function(e){if(__self.__wispQuiet)return;__self.__wispFail=1;" +
      'window.wispcraftNote&&window.wispcraftNote("java stream failed after connect: "+' +
      'String((e&&(e.message||e))||"stream error")),__onFail&&__onFail(e)};try{'
  );
  js = js.split(DONE_BRANCH).join("if(g||!C)return void __done();");
  js = js.replace(START_CB_ANCHOR, ",()=>this.__fail(),()=>this.__quietClose())");
  /* a close that has already happened is not re-reported on the console either */
  js = js.replace(
    OUT_CATCH_ANCHOR,
    "catch(A){this.readyState!==WebSocket.CLOSED&&console.error(A),this.__fail()}})()}"
  );
  js = js.replace(
    CLOSE_BODY_ANCHOR,
    "__quietClose(){if(this.readyState===WebSocket.CLOSED||this.readyState===WebSocket.CLOSING)return;" +
      "this.readyState=WebSocket.CLOSING;this.inner.__wispQuiet=1;" +
      "try{this.inner.eaglerIn.abort()}catch(e){}" +
      'this.readyState=WebSocket.CLOSED;try{this.dispatchEvent(new CloseEvent("close"))}catch(e){}}' +
      "close(){this.__quietClose()}"
  );
  changed++;
  lines.push("[fix]  a close the client asks for, and a clean end of stream, send one close and no error");
}

// ---------------------------------------------------------------- patch 12: the join notes stay on java streams
// Patches 9-11 name the address a player joined in the launcher log. An HTTPS API request that ends
// is not a java stream, so the same notes there are noise; they are gated on the flag patch 9 sets.
// The failure is still delivered to the socket's callback either way.
const DONE_JAVA = "var __done=function(){if(__java&&!__self.__wispQuiet&&!__self.__wispFail&&window.wispcraftNote&&__t)";
const DONE_PLAIN = "var __done=function(){if(!__self.__wispQuiet&&!__self.__wispFail&&window.wispcraftNote&&__t)";
const SF_JAVA =
  '__self.__wispFail=1;if(__java&&window.wispcraftNote)window.wispcraftNote("java stream failed after connect: "+' +
  'String((e&&(e.message||e))||"stream error"));__onFail&&__onFail(e)};try{';
const SF_PLAIN =
  '__self.__wispFail=1;window.wispcraftNote&&window.wispcraftNote("java stream failed after connect: "+' +
  'String((e&&(e.message||e))||"stream error")),__onFail&&__onFail(e)};try{';

if (js.includes(DONE_JAVA) && js.includes(SF_JAVA)) {
  lines.push("[ok]   join notes are java-only");
} else if (js.includes(DONE_PLAIN) && js.includes(SF_PLAIN)) {
  js = js.split(DONE_PLAIN).join(DONE_JAVA);
  js = js.split(SF_PLAIN).join(SF_JAVA);
  changed++;
  lines.push("[fix]  the java stream's end/failure notes no longer report HTTPS streams");
} else {
  lines.push("[skip] join notes: the quiet-close reporter was not in the expected shape");
}

// ---------------------------------------------------------------- patch 13: every relayed call heals the mux
// Patch 7 only healed `fetchViaRelay`, which is what the page's shim calls. The sign-in panel calls the
// bundle's own relay fetch directly: `HA()` asks for a device code and then polls the token endpoint
// with it, so when the relay drops the multiplexor the poll dies with `Wisp(MuxTaskEnded)` and the
// code a player approved is never exchanged. The join calls the same helper. Making the helper itself
// retry through a rebuilt multiplexor covers every caller.
const HEAL_HEAD = fetchFn && repairMatch ? `async function ${fetchFn}(A,I){await ${repairMatch[2]};var __f=async function(){` : null;
/* the relay reports a stream it dropped during the handshake as `tls handshake eof` (an
   `UnexpectedEof` inside hyper's Connect error), not as `MuxTaskEnded`: both mean the multiplexor is
   gone and the same request succeeds after a rebuild */
/* A request that hit the 20 s deadline may already have reached the server, so repeating it is only
   safe when a repeat cannot create anything: GET/HEAD, or the device-code *poll*, which re-sends the
   `device_code` Microsoft already handed out. The device-code request itself, the session join and a
   refresh-token grant are never repeated after a deadline - that is exactly how a join, or a second
   code, gets submitted twice. A dropped multiplexor or a failed TLS handshake means nothing was sent,
   so those keep retrying for every method. */
const RETRY_ANY = "/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof|Wispcraft relay timeout/";
const RETRY_SENT = "/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/";
const REPEAT_GUARD =
  'var __mm=String((I&&I.method)||"GET").toUpperCase(),' +
  '__safe="GET"===__mm||"HEAD"===__mm||' +
  '"POST"===__mm&&/oauth2\\/v2\\.0\\/token/.test(String(A))&&/grant_type=[^&]*device_code/.test(String((I&&I.body)||""));';
const DEADLINE_OLD = 't=setTimeout(function(){j(new Error("Wispcraft relay timeout"))},20000)';
const DEADLINE_NEW =
  't=setTimeout(function(){var e=new Error("Wispcraft relay timeout");e.__wispDeadline=1;j(e)},20000)';
const CATCH_OLD =
  `};try{return await __f()}catch(e){var m=String((e&&e.message)||e);if(!${RETRY_ANY}.test(m))throw e;`;
const CATCH_NEW =
  `};${REPEAT_GUARD}try{return await __f()}catch(e){var m=String((e&&e.message)||e);` +
  `if(e&&e.__wispDeadline&&!__safe)throw e;` +
  `if(!(e&&e.__wispDeadline)&&!${RETRY_SENT}.test(m))throw e;`;
const PLAIN_FETCH =
  fetchFn && repairMatch
    ? `async function ${fetchFn}(A,I){return await ${repairMatch[2]},await ${repairMatch[3]}.fetch(A,I)}`
    : null;
const HEALED_FETCH = PLAIN_FETCH
  ? `${HEAL_HEAD}var t,p=new Promise(function(_,j){${DEADLINE_NEW}});` +
    `try{return await Promise.race([(async function(){await ${repairMatch[2]};return await ${repairMatch[3]}.fetch(A,I)})(),p])}finally{clearTimeout(t)}};` +
    `${REPEAT_GUARD}try{return await __f()}catch(e){var m=String((e&&e.message)||e);` +
    `if(e&&e.__wispDeadline&&!__safe)throw e;` +
    `if(!(e&&e.__wispDeadline)&&!${RETRY_SENT}.test(m))throw e;` +
    `try{await ${nsId}.${RELAY_REPAIR}()}catch(_){}return await __f()}}`
  : null;

/* the first form of this patch healed on an error but had no deadline, so an upgrade replaces it */
const OLD_HEALED =
  PLAIN_FETCH && repairMatch
    ? `async function ${fetchFn}(A,I){await ${repairMatch[2]};try{return await ${repairMatch[3]}.fetch(A,I)}` +
      `catch(e){var m=String((e&&e.message)||e);if(!/MuxTaskEnded|Multiplexor task ended/.test(m))throw e;` +
      `try{await ${nsId}.${RELAY_REPAIR}()}catch(_){}return await ${repairMatch[3]}.fetch(A,I)}}`
    : null;

const hasRepeatGuard = js.includes("e.__wispDeadline=1") && js.includes('__safe="GET"===__mm');

if (HEALED_FETCH && hasRepeatGuard) {
  lines.push("[ok]   every relayed call heals the mux; a retry after the deadline cannot repeat a POST");
} else if (HEALED_FETCH && js.includes(CATCH_OLD) && js.includes(DEADLINE_OLD)) {
  js = js.split(CATCH_OLD).join(CATCH_NEW);
  js = js.split(DEADLINE_OLD).join(DEADLINE_NEW);
  changed++;
  lines.push("[fix]  a timed-out retry no longer resubmits the session join or a second device code");
} else if (HEALED_FETCH && OLD_HEALED && js.includes(OLD_HEALED)) {
  js = js.replace(OLD_HEALED, HEALED_FETCH);
  changed++;
  lines.push(`[fix]  ${fetchFn}'s retry now has a deadline, and the deadline cannot repeat a POST`);
} else if (PLAIN_FETCH && HEALED_FETCH && js.includes(PLAIN_FETCH)) {
  js = js.replace(PLAIN_FETCH, HEALED_FETCH);
  changed++;
  lines.push(`[fix]  ${fetchFn} heals the mux, with a deadline that cannot repeat a POST`);
} else {
  lines.push("[skip] relay heal: the relay-fetch helper was not in the expected shape");
}

// ---------------------------------------------------------------- patch 14: the poll survives a relay stall
// Patch 13 bounds every relayed call at 20 s, which is right for a request but wrong for the sign-in
// poll: the poll is a loop, and a relay that stalls while the code is being approved now ends it with
// `Wispcraft relay timeout` instead of asking again. A device code stays valid for its whole lifetime,
// so the poll can simply wait out the stall and re-ask with the same code - which is also why this is
// a retry of a poll and not a second device-code request.
const POLL_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const POLL_CALL_OLD =
  `const I=await LA("${POLL_URL}",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},` +
  `body:new URLSearchParams({client_id:UA,grant_type:"urn:ietf:params:oauth:grant-type:device_code",device_code:g}).toString()}),C=await I.json();`;
const POLL_CALL_NEW =
  `var __poll,__tries=0;for(;;){try{__poll=await LA("${POLL_URL}",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},` +
  `body:new URLSearchParams({client_id:UA,grant_type:"urn:ietf:params:oauth:grant-type:device_code",device_code:g}).toString()});break}` +
  `catch(__e){var __pm=String((__e&&__e.message)||__e);` +
  `if(!/Wispcraft relay timeout|MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__pm)||++__tries>10)throw __e;` +
  `await new Promise(function(__k){setTimeout(__k,3000)})}}const C=await __poll.json();`;

if (js.includes("__poll=") && js.includes("++__tries>10")) {
  lines.push("[ok]   the device-code poll waits out a relay stall instead of failing the sign-in");
} else if (js.includes(POLL_CALL_OLD)) {
  js = js.split(POLL_CALL_OLD).join(POLL_CALL_NEW);
  changed++;
  lines.push("[fix]  the device-code poll re-asks through a stall instead of ending the sign-in");
} else {
  lines.push("[skip] sign-in poll: the token request was not in the expected shape");
}

// ---------------------------------------------------------------- patch 15: the account chain retries relay faults
// The device-code poll survives a stall (patch 14), but the four calls that turn a Microsoft token into
// a Minecraft session - Xbox authenticate, XSTS, login_with_xbox, profile - still died on the first
// `tls handshake eof`, leaving the approved code unused and the player signing in again. Each of them
// now retries a relay fault through a rebuilt multiplexor, the same way the poll does, and still
// rethrows anything a retry cannot fix (an XSTS refusal, a 404 profile) at once.
const AUTH_HELPER =
  'async function __authRetry(__u,__i){for(var __n=0;;){try{return await LA(__u,__i)}catch(__e){' +
  'var __m=String((__e&&__e.message)||__e);' +
  'if(!/Wispcraft relay timeout|MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m)||++__n>5)throw __e;' +
  'try{await A.repairRelay()}catch(_){}await new Promise(function(__r){setTimeout(__r,1200)})}}}';
const AUTH_ANCHOR = 'const UA="c36a9fb6-4f2a-41ff-90bd-ae7cc92031eb";';
const AUTH_CALLS = [
  "https://user.auth.xboxlive.com/user/authenticate",
  "https://xsts.auth.xboxlive.com/xsts/authorize",
  "https://api.minecraftservices.com/authentication/login_with_xbox",
  "https://api.minecraftservices.com/minecraft/profile",
];

if (js.includes("__authRetry(")) {
  lines.push("[ok]   the account chain retries a relay fault, not just the poll");
} else if (js.includes(AUTH_ANCHOR)) {
  js = js.replace(AUTH_ANCHOR, AUTH_HELPER + AUTH_ANCHOR);
  let rewired = 0;
  for (const url of AUTH_CALLS) {
    const from = `await LA("${url}"`;
    const to = `await __authRetry("${url}"`;
    if (js.includes(from)) { js = js.split(from).join(to); rewired++; }
  }
  changed++;
  lines.push(`[fix]  ${rewired} account-chain calls retry a relay fault with a rebuilt multiplexor`);
} else {
  lines.push("[skip] account chain: the client id anchor was not found");
}

// ---------------------------------------------------------------- patch 16: a wedged relay fails, it does not hang
// `LA` awaited the mux-ready promise (`SA`) BEFORE the 20 s race, so when a relay never finished
// connecting - which is what repeated `switchRelay` calls left behind - every request waited on that
// promise forever: no deadline, no repair, no error, and the sign-in sat on "xbl:1" indefinitely.
// The readiness wait is now inside the race, so a relay that does not come up is a timeout like any
// other, and the existing retry rebuilds the multiplexor once before giving up.
const READY_WAIT_OLD = "async function ";
const READY_OUTER_OLD = "{await SA;var __f=async function(){";
const READY_OUTER_NEW = "{var __f=async function(){";
const READY_RACE_OLD = `try{return await Promise.race([${repairMatch ? repairMatch[3] : "KA"}.fetch(A,I),p])}`;
const READY_RACE_NEW =
  `try{return await Promise.race([(async function(){await SA;return await ${repairMatch ? repairMatch[3] : "KA"}.fetch(A,I)})(),p])}`;

if (js.includes("(async function(){await SA;return await") && !js.includes(";await SA;var __f=async function")) {
  lines.push("[ok]   a relay that never comes up times out instead of hanging the request");
} else if (js.includes(READY_OUTER_OLD) && js.includes(READY_RACE_OLD)) {
  js = js.split(READY_OUTER_OLD).join(READY_OUTER_NEW);
  js = js.split(READY_RACE_OLD).join(READY_RACE_NEW);
  changed++;
  lines.push("[fix]  the mux-ready wait is inside the request deadline, so a wedged relay fails");
} else {
  lines.push("[skip] mux-ready wait: the relay fetch was not in the expected shape");
}

// ---------------------------------------------------------------- patch 17: a join retries a relay fault
// The page's fetch shim handed a CORS-blocked URL to the relay exactly once, so a handshake that
// failed (an edge closing it, a mux that died mid-request) became a failed join or a failed sign-in
// even though the very next attempt usually works. Every request the shim makes now retries the
// faults that prove the request was not served, bounded, with the same body.
const SHIM_OLD = 'window.fetch=async function(A,I){try{return await vI(A,I)}catch(g){return await LA(""+A,I)}}';
const SHIM_NEW = 'window.fetch=async function(A,I){var __u=""+A,__n=0;try{return await vI(A,I)}catch(__e){}for(;;){try{return await LA(__u,I)}catch(__f){var __m=String(__f&&__f.message||__f);if(!/Wispcraft relay timeout|MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m)||++__n>6)throw __f;await new Promise(function(__r){setTimeout(__r,300)})}}}';

if (js.includes(SHIM_NEW)) {
  lines.push("[ok]   a request the relay did not serve is retried instead of failing the join");
} else if (js.includes(SHIM_OLD)) {
  js = js.split(SHIM_OLD).join(SHIM_NEW);
  changed++;
  lines.push("[fix]  the fetch shim retries a relay fault, so one bad handshake no longer fails a join");
} else {
  lines.push("[skip] fetch shim: not in the expected shape");
}

// ---------------------------------------------------------------- patch 18: the worker can see the account
// The join runs in the client's wasm worker, and that code asks `globalThis.wispcraft.authstore.yggToken`
// for the signed-in account. In the worker that global never existed, so every online-mode join was
// refused with "Wispcraft account is not ready" even though the page held a token (measured: the page's
// own authstore object was read zero times during a join). The worker's bootstrap is a blob of
// JavaScript the page can read synchronously, so the Worker constructor is wrapped to prepend a
// preamble that defines `self.wispcraft` and keeps it fed from the page, and to give the worker's own
// fetch the same bounded retry for a relay fault that the page's shim has.
/* Patch 19: this retry is for a request the relay never served, not for every rejection. Patch 18
   covered every rejection, so a real answer - a 404 profile, an XSTS refusal, a server that hung up
   because it did not like the login - was asked for seven times before the caller saw it. The list
   is the page shim's list (patch 17): the faults that prove nothing was sent. */
const WORKER_RETRY_NEW =
  "self.fetch=function(i,o){var n=0;var go=function(){return inner.call(self,i,o).catch(function(e){var m=String((e&&e.message)||e);" +
  "if(n++>6||!/Wispcraft relay timeout|MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(m))throw e;" +
  "return new Promise(function(r){setTimeout(r,300)}).then(go);});};return go();};";
const WORKER_RETRY_OLD =
  "self.fetch=function(i,o){var n=0;var go=function(){return inner.call(self,i,o).catch(function(e){if(n++>6)throw e;" +
  "return new Promise(function(r){setTimeout(r,300)}).then(go);});};return go();};";

const WORKER_PREAMBLE_V1 = `(function(){try{
var w=self.wispcraft=self.wispcraft||{};
w.__acct=null;w.__url="";
try{Object.defineProperty(w,"authstore",{configurable:true,get:function(){return w.__acct||undefined;}});}catch(e){w.authstore=null;}
try{Object.defineProperty(w,"wispUrl",{configurable:true,get:function(){return w.__url;}});}catch(e){}
self.addEventListener("message",function(e){var d=e.data;if(d&&d.__wispcraftAccount){w.__acct=d.__wispcraftAccount.authstore||null;w.__url=d.__wispcraftAccount.wispUrl||"";}});
setTimeout(function(){try{
var inner=self.fetch;if(typeof inner!=="function")return;
${WORKER_RETRY_NEW}
}catch(e){}},0);
}catch(e){}})();
`;

/* The join reports which transport it used, and it runs in this worker: `window.wispcraftNote` is the
   launcher log, so the worker's `wispcraft.note` posts the line to the page, which logs it. */
const WORKER_PREAMBLE_V2 = WORKER_PREAMBLE_V1.replace(
  'self.addEventListener("message"',
  'w.note=function(t){try{self.postMessage({__wispcraftNote:String(t)})}catch(e){}};\nself.addEventListener("message"'
);
/* The join can be probed without logging in: the page asks, and whichever copy of the bundle holds the
   helper answers. In the worker the answer travels back through the same channel as the note. */
const WORKER_PROBE_LISTENER =
  'self.addEventListener("message",function(e){var d=e.data;if(!d||!d.__wispcraftJoinProbe)return;' +
  'var __p=self.wispcraftJoinProbe;' +
  'if(typeof __p!=="function"){try{self.postMessage({__wispcraftJoinProbeDone:"the client has no join helper in this context"})}catch(x){}return}' +
  'Promise.resolve().then(function(){return __p()}).then(function(r){try{self.postMessage({__wispcraftJoinProbeDone:String(r)})}catch(x){}},' +
  'function(e){try{self.postMessage({__wispcraftJoinProbeDone:"failed: "+String((e&&e.message)||e)})}catch(x){}});});';
const WORKER_PREAMBLE = WORKER_PREAMBLE_V2.replace(
  'd.__wispcraftAccount.wispUrl||"";}});',
  'd.__wispcraftAccount.wispUrl||"";}});\n' + WORKER_PROBE_LISTENER
);

/* Defined at the top level of the wrapper, not inside a constructor: it must answer before the client
   has created its worker, and the page's own copy of the bundle answers it directly. */
const JOIN_CHECK_HOOK = `  /* window.wispcraftJoinCheck(which): run the join helper once with a throwaway body, so the transport
     line can be read without logging in. "page" asks this page's copy, "worker" asks the copy the
     client's wasm worker runs (the one that performs the login), "both" asks each, "auto" prefers the
     page. The answer always says which copy answered. */
  window.wispcraftJoinCheck = function (which) {
    var mode = which === "worker" || which === "page" || which === "both" ? which : "auto";
    var pageProbe = typeof window.wispcraftJoinProbe === "function" ? window.wispcraftJoinProbe : null;
    var w = window.wispcraftWorker;
    var askPage = function () {
      if (!pageProbe) return Promise.resolve("page: this copy has no join helper");
      return Promise.resolve()
        .then(function () { return pageProbe(); })
        .then(function (r) { return "page: " + r; },
          function (e) { return "page: failed: " + String((e && e.message) || e); });
    };
    var askWorker = function () {
      if (!w) return Promise.resolve("worker: no client worker yet - start the client first");
      return new Promise(function (resolve) {
        var settled = false;
        var on = function (e) {
          var d = e.data;
          if (settled || !d || typeof d.__wispcraftJoinProbeDone !== "string") return;
          settled = true;
          try { w.removeEventListener("message", on); } catch (_) {}
          resolve("worker: " + d.__wispcraftJoinProbeDone);
        };
        try { w.addEventListener("message", on); w.postMessage({ __wispcraftJoinProbe: 1 }); }
        catch (err) { resolve("worker: could not ask it: " + err); return; }
        setTimeout(function () {
          if (settled) return;
          settled = true;
          try { w.removeEventListener("message", on); } catch (_) {}
          resolve("worker: no answer from it");
        }, 8000);
      });
    };
    if (mode === "page") return askPage();
    if (mode === "worker") return askWorker();
    if (mode === "both") return Promise.all([askPage(), askWorker()]).then(function (r) { return r.join("\\n"); });
    return pageProbe ? askPage() : askWorker();
  };
`;

const WORKER_GUARD = `/* wispcraft patch 18: the wasm worker reads globalThis.wispcraft.authstore for the join. */
(function(){
  var RealWorker = window.Worker;
  if (!RealWorker) return;
  var PREAMBLE = ${JSON.stringify(WORKER_PREAMBLE)};
${JOIN_CHECK_HOOK}  function readBlob(u){ try { var x = new XMLHttpRequest(); x.open("GET", u, false); x.send(null); return x.responseText; } catch (e) { return null; } }
  function account(){
    var w = window.wispcraft, a = w && w.authstore;
    if (!w) return null;
    return {
      wispUrl: String(w.wispUrl || ""),
      authstore: a ? { yggToken: a.yggToken ? String(a.yggToken) : "", user: a.user ? { name: a.user.name, id: a.user.id } : null } : null
    };
  }
  var Wrapped = function (url, opts) {
    var worker = null;
    try {
      var text = (typeof url === "string" && url.slice(0, 5) === "blob:") ? readBlob(url) : null;
      if (text && text.length > 1024) {
        worker = new RealWorker(URL.createObjectURL(new Blob([PREAMBLE, text], { type: "text/javascript" })), opts);
      }
    } catch (e) { worker = null; }
    if (!worker) worker = new RealWorker(url, opts);
    try { worker.addEventListener("message", function (e) {
      var d = e.data;
      if (d && typeof d.__wispcraftNote === "string") { try { window.wispcraftNote && window.wispcraftNote(d.__wispcraftNote); } catch (_) {} }
    }); } catch (e) {}
    try { window.wispcraftWorker = worker; } catch (e) {}
    var send = function () { try { var a = account(); if (a) worker.postMessage({ __wispcraftAccount: a }); } catch (e) {} };
    send();
    var n = 0, t = setInterval(function () { send(); if (++n > 120) clearInterval(t); }, 1000);
    return worker;
  };
  Wrapped.prototype = RealWorker.prototype;
  window.Worker = Wrapped;
})();
`;

if (js.includes("w.__acct=d.__wispcraftAccount.authstore||null")) {
  lines.push("[ok]   the game's worker is handed the signed-in account");
} else if (js.startsWith("!function(A,I){")) {
  js = WORKER_GUARD + js;
  changed++;
  lines.push("[fix]  the wasm worker is given the signed-in account and a fetch that retries a relay fault");
} else {
  lines.push("[skip] worker account hand-off: the bundle does not start as expected");
}

/* patch 18 came first without the note channel: the worker's bootstrap is the old preamble, and the
   page has no listener for the lines it posts. Both are upgraded in place, so an already-patched
   bundle gains the join's transport line without being rebuilt from a stock one. */
for (const [i, oldPreamble] of [WORKER_PREAMBLE_V1, WORKER_PREAMBLE_V2].entries()) {
  const oldJson = JSON.stringify(oldPreamble);
  if (js.includes(oldJson)) {
    js = js.split(oldJson).join(JSON.stringify(WORKER_PREAMBLE));
    changed++;
    lines.push(`[fix]  the worker's note channel is upgraded (from v${i + 1})`);
  }
}
/* the wrapper itself is upgraded in place: an already-patched bundle gains window.wispcraftJoinCheck
   at the top level, where it exists before any worker is created */
const OLD_HOOK_HEAD = "    try { window.wispcraftWorker = worker; } catch (e) {}\n    /* window.wispcraftJoinCheck()";
if (js.includes(OLD_HOOK_HEAD)) {
  const a = js.indexOf(OLD_HOOK_HEAD);
  const b = js.indexOf("    var send = function () { try { var a = account();", a);
  if (b > a) {
    js = js.slice(0, a) + "    try { window.wispcraftWorker = worker; } catch (e) {}\n" + js.slice(b);
    changed++;
    lines.push("[fix]  the join probe hook leaves the worker constructor");
  }
}
const HOOK_START = "  /* window.wispcraftJoinCheck";
const bladeAt = js.indexOf("  function readBlob(u)");
const hookAt2 = js.indexOf(HOOK_START);
if (bladeAt > 0) {
  if (hookAt2 >= 0 && hookAt2 < bladeAt && !js.startsWith(JOIN_CHECK_HOOK, hookAt2)) {
    js = js.slice(0, hookAt2) + JOIN_CHECK_HOOK + js.slice(bladeAt);
    changed++;
    lines.push("[fix]  the join probe names its copy and can ask the worker");
  } else if (hookAt2 < 0) {
    js = js.slice(0, bladeAt) + JOIN_CHECK_HOOK + js.slice(bladeAt);
    changed++;
    lines.push("[fix]  the page can probe the join before any worker exists");
  }
}

if (!js.includes('typeof d.__wispcraftNote === "string"') && js.includes("    if (!worker) worker = new RealWorker(url, opts);")) {
  js = js.split("    if (!worker) worker = new RealWorker(url, opts);").join(
    "    if (!worker) worker = new RealWorker(url, opts);\n" +
      '    try { worker.addEventListener("message", function (e) {\n' +
      "      var d = e.data;\n" +
      '      if (d && typeof d.__wispcraftNote === "string") { try { window.wispcraftNote && window.wispcraftNote(d.__wispcraftNote); } catch (_) {} }\n' +
      "    }); } catch (e) {}"
  );
  changed++;
  lines.push("[fix]  a line the worker sends reaches the launcher log");
}

// ---------------------------------------------------------------- patch 19: the worker retries transport faults only
// Patch 18's worker fetch repeated every rejection. The page's shim already retries only the faults
// that prove the relay never served the request; the worker now matches it, so an answer - even a
// refusal - reaches the caller the first time.
if (js.includes(WORKER_RETRY_NEW)) {
  lines.push("[ok]   the worker's retry covers a relay fault, not every rejection");
} else if (js.includes(WORKER_RETRY_OLD)) {
  js = js.split(WORKER_RETRY_OLD).join(WORKER_RETRY_NEW);
  changed++;
  lines.push("[fix]  the worker's fetch retry no longer repeats a real answer");
} else {
  lines.push("[skip] worker retry: the patch-18 preamble was not in the expected shape");
}

// ---------------------------------------------------------------- patch 21: the join uses the browser's TLS
// Hypixel is online-mode: the client records the session at Mojang *before* it answers the Encryption
// Request, and Hypixel drops a login it has not heard from in about five seconds. Routed through the
// bundle's epoxy client, that POST dies in the TLS handshake with sessionserver.mojang.com every time
// (`tls handshake eof`, 178-211 ms) while the same relay carries the same request from Node (403 in
// 989 ms) - so the transport, not the relay, is what fails.
//
// The join now goes out of the page's own fetch, on Chrome's TLS stack, in `no-cors` mode. Measured
// against the local echo server, that request carries NO content-type header at all, so it is a CORS
// "simple request": no preflight, nothing to fail an origin check. Mojang accepts exactly that shape -
// a JSON body with no Content-Type answers 403 for a bad token (the request is parsed), while the
// `text/plain;charset=UTF-8` Chrome substitutes for an explicit JSON header answers 500, and the
// preflight a JSON header would need answers 405 with no CORS headers.
//
// Patch 20 retried the relayed POST instead. Its worst case does not fit the login window - five
// attempts, a 300 ms wait between them, and up to the 20 s deadline each - so it is removed rather
// than kept: the fallback below is a single relayed call, and `LA` already has its own bounded heal.
const joinFetchName = (js.match(/const ([A-Za-z_$][\w$]*)=fetch[;,]/) || [])[1];
const JOIN_SEND_CALL = 'await __joinSend("https://sessionserver.mojang.com/session/minecraft/join"';
const JOIN_SEND_CALLS_OLD = [
  'await LA("https://sessionserver.mojang.com/session/minecraft/join"',
  'await __joinRetry("https://sessionserver.mojang.com/session/minecraft/join"',
];
/* patch 20's helper, removed so the bundle does not keep a retry loop nothing calls */
const JOIN_RETRY_HELPER =
  'async function __joinRetry(__u,__i){for(var __n=0;;){try{return await LA(__u,__i)}catch(__e){' +
  'var __m=String((__e&&__e.message)||__e);' +
  'if(!/Wispcraft relay timeout|MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m)||++__n>4)throw __e;' +
  'try{await A.repairRelay()}catch(_){}await new Promise(function(__r){setTimeout(__r,300)})}}}';
/* The line the launcher log gets. `window.wispcraftNote` is the launcher's log; the worker has no
   window, so it goes through `self.wispcraft.note` (patch 18's preamble), which posts it to the page.
   The body's length is reported instead of its content: the body carries the access token. */
/* The bundle is evaluated twice - once by the page, once by the wasm worker - so a line that does not
   say which copy printed it cannot prove which copy joined. `document` exists only in the page. */
const JOIN_WHERE =
  'function __joinWhere(){try{return typeof document!=="undefined"?"the page copy":"the worker copy"}' +
  'catch(e){return "an unknown copy"}}';
const JOIN_NOTE =
  JOIN_WHERE +
  'function __joinNote(__t){try{' +
  'var __m=__t+" ("+__joinWhere()+")";' +
  'var __n=(typeof window!=="undefined"&&window.wispcraftNote)||' +
  '(typeof self!=="undefined"&&self.wispcraft&&typeof self.wispcraft.note==="function"&&self.wispcraft.note);' +
  'if(typeof __n==="function")__n(__m);' +
  'else if(typeof console!=="undefined")console.log("[wispcraft] "+__m)}catch(e){}}';
const JOIN_SEND = joinFetchName
  ? 'function __joinSend(__u,__i){' +
    'var __o={method:(__i&&__i.method)||"POST"},__b=__i&&__i.body;' +
    'if(__b!=null)__o.body=typeof __b==="string"?new TextEncoder().encode(__b):__b;' +
    '__o.mode="no-cors";' +
    `var __f=typeof ${joinFetchName}==="function"?${joinFetchName}:null;` +
    'if(!__f){__joinNote("session join via the relay: there is no browser fetch in this context");return LA(__u,__i)}' +
    'return __f(__u,__o).then(function(){' +
    '__joinNote("session join via the browser TLS: no-cors, no content-type, "+((__o.body&&__o.body.length)||0)+" byte body, reply opaque");' +
    'return {ok:true,status:0,type:"opaque"}},function(__e){' +
    '__joinNote("session join via the relay: the browser fetch failed ("+String((__e&&__e.message)||__e).slice(0,120)+")");' +
    'return LA(__u,__i)})}'
  : null;
/* __joinProbe(): the same helper, once, with a body Mojang can only refuse - a placeholder token, no
   server, nothing recorded - so the transport line can be read without completing a login. It is
   published on the global of whichever context runs this code, so `window.wispcraftJoinCheck()` can
   reach it from the page and the worker's preamble can answer for the worker. */
const JOIN_PROBE = joinFetchName
  ? 'function __joinProbe(){' +
    'var __b=JSON.stringify({selectedProfile:"00000000000000000000000000000000",serverId:"-1",accessToken:"probe"});' +
    'return __joinSend("https://sessionserver.mojang.com/session/minecraft/join",' +
    '{headers:{"Content-Type":"application/json"},method:"POST",body:__b})' +
    '.then(function(__r){return "ok, status "+(__r&&__r.status)},' +
    'function(__e){return "error: "+String((__e&&__e.message)||__e)})}' +
    'try{(typeof window!=="undefined"?window:typeof self!=="undefined"?self:globalThis).wispcraftJoinProbe=__joinProbe;}catch(e){}'
  : null;
const JOIN_BLOCK = JOIN_SEND && JOIN_PROBE ? JOIN_NOTE + JOIN_SEND + JOIN_PROBE : null;

if (js.includes(JOIN_RETRY_HELPER)) {
  js = js.split(JOIN_RETRY_HELPER).join("");
  changed++;
  lines.push("[fix]  the join retry that could outlast the login window is removed");
}
const authAt = js.indexOf(AUTH_ANCHOR);
const helperAt = (() => {
  for (const head of ["function __joinWhere(", "function __joinNote(", "function __joinSend("]) {
    const n = js.indexOf(head);
    if (n >= 0) return n;
  }
  return -1;
})();
if (JOIN_BLOCK && authAt > 0) {
  if (helperAt >= 0 && authAt > helperAt && !js.startsWith(JOIN_BLOCK, helperAt)) {
    /* an earlier shape of patch 21 sits before the client id: rebuild just that region */
    js = js.slice(0, helperAt) + JOIN_BLOCK + js.slice(authAt);
    changed++;
    lines.push("[fix]  the join helper, its transport line and the probe are the current shape");
  } else if (helperAt < 0 && JOIN_SEND_CALLS_OLD.some((c) => js.includes(c))) {
    js = js.replace(AUTH_ANCHOR, JOIN_BLOCK + AUTH_ANCHOR);
    for (const from of JOIN_SEND_CALLS_OLD) js = js.split(from).join(JOIN_SEND_CALL);
    changed++;
    lines.push("[fix]  the session join is sent over the browser's TLS instead of the bundle's epoxy client");
  }
}
if (JOIN_BLOCK && js.includes("function __joinProbe(") && js.includes(JOIN_SEND_CALL)) {
  lines.push("[ok]   the join leaves on the browser's TLS, says so, and can be probed");
} else if (JOIN_BLOCK) {
  lines.push("[skip] session join: the join call or the saved browser fetch was not in the expected shape");
}

// ---------------------------------------------------------------- patch 22: one ladder for relay faults
// The relay drops a TLS handshake at random - `tls handshake eof` inside a hyper Connect error - and
// every path met it on its own: `LA` rebuilt the multiplexor once, the account chain rebuilt the same
// relay six times, and both panels printed the Rust error at the player, ending with
// `An error occured: Error: Hyper client: hyper_util::client::legacy::Error(...)`. One classifier now
// says what a relay fault is; a rebuild that fails the same way escalates to another relay from the
// launcher's probed list; the relay fetch gets two repairs instead of one; and the panels say what
// happened instead of pasting the transport's own words.
/* `LA`'s first parameter is also called `A`, so inside it the namespace is shadowed: the old
   `await A.repairRelay()` there could only throw a TypeError, which the surrounding `catch(_){}`
   swallowed - the repair patch 7 added never ran for a relayed call. A module-scope helper resolves
   the namespace where it is not shadowed, so the heal the log has been claiming actually happens. */
const RELAY_REPAIR_FN = 'function __relayRepair(__rotate){return A.repairRelay(__rotate)}';
const RELAY_HELPERS =
  RELAY_REPAIR_FN +
  'A.__relayFault=function(e){var m=String((e&&(e.message||e.why))||e);' +
  'if(/HTTP \\d\\d\\d/.test(m))return false;' +
  'return /MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof|Hyper client|hyper_util|connection reset|ECONNRESET|WebSocket|network error|relay timeout/i.test(m)};' +
  'A.describeError=function(e){var m=String((e&&(e.message||e.why))||e);' +
  'if(!A.__relayFault(e))return m;' +
  'var why=/tls handshake eof|UnexpectedEof/i.test(m)?"TLS handshake":/timeout/i.test(m)?"timeout":"dropped stream";' +
  'return "the relay kept failing this request ("+why+") after retrying on another relay - please try again"};' +
  'A.__relayRotate=async function(){' +
  'var R=typeof window!=="undefined"&&window.WispRelays,cur=A.wispUrl,next=null;if(!R)return false;' +
  'try{if(typeof R.probeBest==="function"){var b=await Promise.race([R.probeBest(3000,300,false),new Promise(function(r){setTimeout(function(){r(null)},4000)})]);if(b&&b.url&&b.url!==cur)next=b.url}}catch(e){}' +
  'if(!next&&R.LIST){for(var i=0;i<R.LIST.length;i++){var u=R.LIST[i];if(u!==cur){next=u;break}}}' +
  'if(!next||next===cur)return false;' +
  'try{var res=await Promise.race([A.switchRelay(next),new Promise(function(r){setTimeout(function(){r({ok:false})},8000)})]);' +
  'if(res&&res.ok){try{typeof R.set==="function"&&R.set(next)}catch(e){}return true}}catch(e){}' +
  'return false};';
const REPAIR_OLD =
  "A.repairRelay=function(){if(!A.__repairPending){var p=A.__repairPending=(async function(){" +
  "try{SA=new Promise(function(r){yA=r}),JA(A.wispUrl),await SA,await KA.replace_stream_provider();" +
  "return true}catch(e){return String((e&&e.message)||e)}})();" +
  "p.then(function(){if(A.__repairPending===p)A.__repairPending=null})}return A.__repairPending};";
/* Rotation is the client's own business, not a choice the player made: it moves the live session and
   never writes the saved relay, and if the relay it moved to cannot carry the request either, the
   session goes back to the player's own relay so a failed sign-in does not leave them somewhere
   random. `home` is whatever the client was dialing when repair started. */
const REPAIR_NEW =
  "A.repairRelay=function(rotate){if(!A.__repairPending){var p=A.__repairPending=(async function(){" +
  "var home=A.wispUrl,moved=null,why=\"\";A.__relayRestore=null;" +
  "var one=async function(){SA=new Promise(function(r){yA=r}),JA(A.wispUrl),await SA,await KA.replace_stream_provider()};" +
  "for(var n=0;n<2;n++){try{await one();return true}catch(e){why=String((e&&e.message)||e);" +
  "if(!A.__relayFault(e))break;" +
  "if(rotate&&!moved&&n<1){try{var to=await A.__relayRotate();if(to){moved=to;continue}}catch(_){}}" +
  "if(n===1)break;await new Promise(function(r){setTimeout(r,200)})}}" +
  /* restoring is the last thing a failed repair does, so it must not become the thing that hangs the
     sign-in: the switch back is raced against a deadline, and a restore that fails is said out loud
     (`remembered on __relayRestore`), never swallowed */
  "if(home&&A.wispUrl!==home){var __ok=!1,__rw=\"\";" +
  "try{var __rr=await Promise.race([A.switchRelay(home,true),__relayDeadline(8000)]);" +
  "__ok=!!(__rr&&__rr.ok),__ok||(__rw=String((__rr&&__rr.why)||\"the switch did not finish\"))}catch(__re){__rw=String((__re&&__re.message)||__re)}" +
  "A.__relayRestore={ok:__ok,home:home,why:__rw};" +
  "if(!__ok){why=why+\" - the session could not be moved back to your relay (\"+__rw+\"); reload to go back to it\";" +
  "try{console.warn(\"[wispcraft] could not move the session back to \"+home+\": \"+__rw)}catch(_){}}}" +
  "return why})();" +
  "p.then(function(){if(A.__repairPending===p)A.__repairPending=null})}return A.__repairPending};";
/* the rotate helper returns the relay it moved to (or null) so repair knows there is something to
   restore; `switchRelay(next,true)` marks the move as session-only */
/* The list is only in the launcher page: `index.html` holds it, and the one-file build inlines that
   page, so `window.WispRelays` exists there. The published site's `play.html` is a separate file with
   no copy of the module, so the rotation patch 22 added returned null on every request and the panel
   said "after retrying on another relay" while it retried the same one. The launcher now stores the
   list (`wispcraft_relay_list`), the game page's own fetch of `index.html` also leaves it on
   `window.wispcraftRelayList`, and rotation takes either; it also tries up to three candidates, so a
   second dead relay does not end the search. */
const RELAY_ROTATE_FN =
  "A.__relayRotate=async function(){" +
  "var R=typeof window!==\"undefined\"&&window.WispRelays,cur=A.wispUrl,next=null,cands=[];" +
  "if(!R){try{var L=typeof window!==\"undefined\"&&window.wispcraftRelayList;" +
  "if((!L||!L.length)&&typeof localStorage!==\"undefined\")L=JSON.parse(localStorage.wispcraft_relay_list||\"[]\");" +
  "if(L&&L.length)R={LIST:L}}catch(e){}}" +
  "if(!R)return null;" +
  "try{if(typeof R.probeBest===\"function\"){var b=await Promise.race([R.probeBest(3000,300,false),new Promise(function(r){setTimeout(function(){r(null)},4000)})]);if(b&&b.url&&b.url!==cur)next=b.url}}catch(e){}" +
  "if(next)cands.push(next);" +
  "if(R.LIST)for(var i=0;i<R.LIST.length&&cands.length<3;i++){var u=R.LIST[i];if(u&&u!==cur&&cands.indexOf(u)<0)cands.push(u)}" +
  "for(var k=0;k<cands.length;k++){" +
  "try{var res=await Promise.race([A.switchRelay(cands[k],true),new Promise(function(r){setTimeout(function(){r({ok:false})},8000)})]);if(res&&res.ok)return cands[k]}catch(e){}" +
  "}return null};";
/* An occluded tab clamps timers and throttles chained ones to about once a minute, so a deadline that
   rides on one `setTimeout` can land far past its 8 s - the restore would then hang the very sign-in it
   is meant to unstick. The wait is therefore re-armed through a MessageChannel: each hop is a message
   task, which is not subject to the timer clamp and resets the throttle, and the clock is read on every
   hop so the deadline still lands near 8 s rather than wherever a clamped timer happened to wake. The
   short nap between hops only keeps the loop from spinning; where there is no MessageChannel the plain
   timer is the fallback. */
const RELAY_DEADLINE_FN =
  'function __relayDeadline(ms){var end=Date.now()+ms;' +
  'if(typeof MessageChannel!=="function")return new Promise(function(r){setTimeout(r,ms)});' +
  'return new Promise(function(res){var ch=new MessageChannel();' +
  'ch.port1.onmessage=function(){if(Date.now()>=end){try{ch.port1.close()}catch(_){}res();return}' +
  'setTimeout(function(){ch.port2.postMessage(0)},50)};' +
  'ch.port2.postMessage(0)})}';
/* The panels build their sentence from the error the request threw, not from anything repair returns,
   so a failed restore recorded only on `__relayRestore` was visible to the console and to a test but
   never to the player. `describeError` now adds it: the session is still somewhere else, and only a
   reload puts it back on the relay the player chose. */
const DESCRIBE_NEW =
  'A.describeError=function(e){var m=String((e&&(e.message||e.why))||e),out=m;' +
  'if(A.__relayFault(e)){var why=/tls handshake eof|UnexpectedEof/i.test(m)?"TLS handshake":/timeout/i.test(m)?"timeout":"dropped stream";' +
  'var tgt="";try{var __u=e&&e.__wispUrl;if(__u)tgt=" for "+new URL(String(__u)).host}catch(_){}' +
  'out="the relay kept failing this request ("+why+")"+tgt+" after retrying on another relay - please try again"}' +
  'if(A.__relayRestore&&!A.__relayRestore.ok)out=out+" - the session could not be moved back to your relay, so reload to go back to it";' +
  'return out};';

/* `LA` used to rebuild the multiplexor once and send again; a relay that drops every handshake needs
   a second repair, and the second one may finish on a different relay entirely. */
/* A failure the ladder cannot repair leaves the client's own transport stuck: `repairRelay` answers
   `true`, the next request still fails on every host, and only a reload brings it back (measured on
   the published page, 2026-12-08 - a switch to another relay failed too). The ladder now reports that
   last failure to the page, which alone knows whether a reload is safe at this moment; a request that
   did work earlier in the page is the proof that the network itself is not simply dead, so a page that
   never reached anything does not reload. */
const STUCK_HELPERS =
  "function __relayWorked(){try{A.__relayOk=1}catch(_){}}" +
  "function __relayStuck(__e){try{A.__relayStuck=(A.__relayStuck||0)+1;" +
  "if(A.__relayOk&&typeof window!==\"undefined\"&&typeof window.wispcraftTransportStuck===\"function\")window.wispcraftTransportStuck(__e)}catch(_){}}";
const LA_TAIL_OLD = "try{await A.repairRelay()}catch(_){}return await __f()}}";
const LA_TAIL_NEW =
  "for(var __n=0;__n<2;__n++){try{await __relayRepair(__n>0)}catch(_){}try{return await __f()}" +
  "catch(__e2){var __m2=String((__e2&&__e2.message)||__e2);" +
  "if(__e2&&__e2.__wispDeadline&&!__safe)throw __e2;" +
  "if(!(__e2&&__e2.__wispDeadline)&&!/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m2))throw __e2;" +
  "if(__n===1)throw __e2;await new Promise(function(r){setTimeout(r,250)})}}}}";
const LA_TAIL_V2 =
  "for(var __n=0;__n<2;__n++){try{await __relayRepair(__n>0)}catch(_){}try{var __r2=await __f();__relayWorked();return __r2}" +
  "catch(__e2){var __m2=String((__e2&&__e2.message)||__e2);" +
  "if(__e2&&__e2.__wispDeadline&&!__safe)throw __e2;" +
  "if(!(__e2&&__e2.__wispDeadline)&&!/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m2))throw __e2;" +
  "if(__n===1){__relayStuck(__e2);throw __e2}await new Promise(function(r){setTimeout(r,250)})}}}}";
const LA_TAIL_LIVE =
  "for(var __n=0;__n<2;__n++){try{await __relayRepair(__n>0)}catch(_){}try{return await __f()}" +
  "catch(__e2){try{__e2.__wispUrl=A}catch(_){}var __m2=String((__e2&&__e2.message)||__e2);" +
  "if(__e2&&__e2.__wispDeadline&&!__safe)throw __e2;" +
  "if(!(__e2&&__e2.__wispDeadline)&&!/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m2))throw __e2;" +
  "if(__n===1)throw __e2;await new Promise(function(r){setTimeout(r,250)})}}}}";
const LA_TAIL_LIVE_V2 =
  "for(var __n=0;__n<2;__n++){try{await __relayRepair(__n>0)}catch(_){}try{var __r2=await __f();__relayWorked();return __r2}" +
  "catch(__e2){try{__e2.__wispUrl=A}catch(_){}var __m2=String((__e2&&__e2.message)||__e2);" +
  "if(__e2&&__e2.__wispDeadline&&!__safe)throw __e2;" +
  "if(!(__e2&&__e2.__wispDeadline)&&!/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m2))throw __e2;" +
  "if(__n===1){__relayStuck(__e2);throw __e2}await new Promise(function(r){setTimeout(r,250)})}}}}";

if (js.includes("function __relayRepair(") && js.includes(REPAIR_NEW) && js.includes(LA_TAIL_LIVE_V2)) {
  lines.push("[ok]   a relay fault is one ladder: repair, rotate to another relay, retry");
} else if (js.includes("function __relayRepair(") && js.includes(REPAIR_NEW) && js.includes(LA_TAIL_LIVE)) {
  /* the shape this patch ships in the bundle the page loads: the failing request already carries its
     URL (patch 24), so the plain LA_TAIL_NEW text is not what is in the file any more */
  js = js.split(LA_TAIL_LIVE).join(LA_TAIL_LIVE_V2);
  changed++;
  lines.push("[fix]  a relay fault the ladder cannot repair reports the stuck transport to the page");
} else if (js.includes("function __relayRepair(") && js.includes(REPAIR_NEW) && js.includes(LA_TAIL_NEW)) {
  js = js.split(LA_TAIL_NEW).join(LA_TAIL_V2);
  changed++;
  lines.push("[fix]  a relay fault the ladder cannot repair reports the stuck transport to the page");
} else if (js.includes(REPAIR_OLD) && js.includes(LA_TAIL_OLD)) {
  js = js.replace(REPAIR_OLD, RELAY_HELPERS + REPAIR_NEW);
  js = js.split(LA_TAIL_OLD).join(LA_TAIL_V2);
  changed++;
  lines.push("[fix]  a relay fault now repairs twice and can finish on another relay");
} else if (js.includes("A.__relayFault=function(") && !js.includes("function __relayRepair(")) {
  /* an earlier shape of this patch called the shadowed `A.repairRelay` - give it the helper and
     point the ladder at it, so the second attempt is not sent over a multiplexor known to be dead */
  js = js.replace("A.__relayFault=function(", RELAY_REPAIR_FN + "A.__relayFault=function(");
  js = js.split("try{await A.repairRelay(__n>0)}").join("try{await __relayRepair(__n>0)}");
  js = js.split("!RETRY_SENT.test(__m2)").join("!/MuxTaskEnded|Multiplexor task ended|tls handshake eof|UnexpectedEof/.test(__m2)");
  changed++;
  lines.push("[fix]  the relay fetch repairs the multiplexor instead of calling the shadowed name");
} else {
  lines.push("[skip] relay ladder: the repair helper or the relay fetch was not in the expected shape");
}

/* the two helpers the ladder calls have to exist before it can run: without them a repaired request
   throws a ReferenceError instead of returning, which is the one way this patch could break a bundle */
if (!js.includes("function __relayStuck(")) {
  if (js.includes(RELAY_REPAIR_FN)) {
    js = js.replace(RELAY_REPAIR_FN, RELAY_REPAIR_FN + STUCK_HELPERS);
    changed++;
    lines.push("[fix]  the relay ladder reports a transport it could not repair");
  } else {
    lines.push("[skip] stuck transport report: the module-scope relay helper was not found");
  }
}

/* a request that works on its first attempt never reaches the ladder, so the page's "something did
   work here" proof has to be recorded on that path too - otherwise a transport that wedged after a
   healthy start would look exactly like a network that never answered, and the page would not reload */
const LA_SUCCESS_OLD = "try{return await __f()}catch(e){try{e.__wispUrl=A}catch(_){}";
const LA_SUCCESS_NEW = "try{var __r0=await __f();__relayWorked();return __r0}catch(e){try{e.__wispUrl=A}catch(_){}";
if (js.includes(LA_SUCCESS_NEW)) {
  lines.push("[ok]   a relayed request that works on its first attempt is remembered");
} else if (js.includes(LA_SUCCESS_OLD) && js.includes("function __relayStuck(")) {
  js = js.split(LA_SUCCESS_OLD).join(LA_SUCCESS_NEW);
  changed++;
  lines.push("[fix]  a relayed request that works on its first attempt is remembered");
} else {
  lines.push("[skip] first-attempt success: the relay fetch was not in the expected shape");
}

/* the rotation helper and the repair ladder in one place, whatever shape the bundle arrived in: an
   earlier rotate insisted on an exported `LIST` (so it never ran), called `R.set` (so it adopted the
   relay the player never chose), and left the session there when the rotated relay failed too */
const rotAt = js.indexOf("A.__relayRotate=async function(){");
const repAt = rotAt < 0 ? -1 : js.indexOf("A.repairRelay=function(", rotAt);
const repEndTag = "return A.__repairPending};";
const repEnd = repAt < 0 ? -1 : js.indexOf(repEndTag, repAt);
if (rotAt < 0 || repAt < 0 || repEnd < 0) {
  lines.push("[skip] rotation and repair: the relay helpers were not in the expected shape");
} else {
  const end = repEnd + repEndTag.length;
  if (js.slice(rotAt, repAt) === RELAY_ROTATE_FN && js.slice(repAt, end) === REPAIR_NEW) {
    lines.push("[ok]   a rotated relay carries this session only, and a failed move is undone");
  } else {
    js = js.slice(0, rotAt) + RELAY_ROTATE_FN + REPAIR_NEW + js.slice(end);
    changed++;
    lines.push("[fix]  a rotated relay carries this session only, and a failed move is undone");
  }
}

/* The sentence named the relay but not what the relay was asked for, so a report of it could not say
   whether the request that died was the device code, the Xbox hop, the profile or the join. The relay
   fetch now marks the error with the URL it was dialing, and the sentence names that host. */
const LA_URL_MARK = "__wispUrl=A";
if ((js.match(/__wispUrl=A/g) || []).length >= 2) {
  lines.push("[ok]   a relay fault carries the request it failed on, so the panel can name the host");
} else {
  const laAt = js.indexOf("async function LA(A,I){");
  const laEnd = js.indexOf("async function __authRetry(", laAt);
  const laCur = laAt < 0 || laEnd < 0 ? "" : js.slice(laAt, laEnd);
  const laNext = laCur
    .replace("try{return await __f()}catch(e){var m=", "try{return await __f()}catch(e){try{e.__wispUrl=A}catch(_){}var m=")
    .replace("catch(__e2){var __m2=", "catch(__e2){try{__e2.__wispUrl=A}catch(_){}var __m2=");
  if (!laCur || (laNext.match(/__wispUrl=A/g) || []).length < 2) {
    lines.push("[skip] the failing request: the relay fetch was not in the expected shape");
  } else {
    js = js.slice(0, laAt) + laNext + js.slice(laEnd);
    changed++;
    lines.push("[fix]  a relay fault carries the request it failed on, so the panel can name the host");
  }
}

/* ---- account renewal (patch 25) ----------------------------------------------------------------
   The sign-in asks Microsoft for `offline_access`, so the token response carries a refresh token -
   and the bundle threw it away. A Minecraft token lasts 24 hours, so an account that had worked
   stopped working the next day and the only way back was a new device code. Worse, when the
   profile refresh failed the account-select handler deleted the account outright, so a relay fault
   or an expired token quietly removed the player's account from the list.

   Three pieces now: the token response is kept (`lastMsGrant`), the account record stores
   `refresh`, and `__renewAccount` trades that refresh token for a new Microsoft token, a new Xbox
   token, a new Minecraft token and a fresh profile, writing the record back. A refusal is reported
   (`__msRefused`), so the caller can tell "sign in again" from "the relay was down". */
const RENEW_HELPERS =
  "/* <ms-refresh> */" +
  'A.__msRefresh=function(__rt){if(!__rt)return Promise.reject(new Error("this account has no refresh token stored - add it again to get one"));' +
  'return __authRetry("https://login.microsoftonline.com/consumers/oauth2/v2.0/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:UA,grant_type:"refresh_token",scope:"XboxLive.signin offline_access",refresh_token:__rt}).toString()}).then(function(res){' +
  'return res.json().then(null,function(){return null}).then(function(body){if(body&&body.access_token)return body;' +
  'var why=String((body&&(body.error_description||body.error))||("HTTP "+res.status)).replace(/[<>]/g,"").slice(0,180);' +
  /* the reason lives in `error` and the detail in `error_description`: both have to be read, or a
     token that was simply revoked reads like a relay fault and is retried instead of reported */
  'var __sig=String((body&&((body.error||"")+" "+(body.error_description||"")))||"");' +
  'var __refused=/invalid_grant|interaction_required|consent_required|invalid_client/i.test(__sig);' +
  'var err=new Error(__refused?"this sign-in can no longer be renewed ("+why+") - add the account again for a new code":"the token endpoint refused the renewal: "+why);' +
  'err.__msRefused=__refused;throw err})})};' +
  "/* </ms-refresh> */" +
  "A.__renewAccount=async function(__acc){" +
  'if(!__acc||!__acc.refresh)throw new Error("this account has no refresh token stored - add it again to get one");' +
  "var __g=await A.__msRefresh(__acc.refresh),__ms=__g.access_token,__ygg=await lA(__ms),__user=await ZA(__ygg);" +
  "try{A.lastMsGrant=__g}catch(e){}" +
  'try{var __list=JSON.parse(localStorage.getItem("wispcraft_accounts")||"[]")||[];' +
  "for(var __i=0;__i<__list.length;__i++)if(__list[__i]&&__list[__i].username===__acc.username){__list[__i].ms=__ms;__list[__i].token=__ygg;if(__g.refresh_token)__list[__i].refresh=__g.refresh_token}" +
  'localStorage.setItem("wispcraft_accounts",JSON.stringify(__list))}catch(e){}' +
  "try{var __a=A.authstore;if(__a){__a.user=__user;__a.yggToken=__ygg;__a.msToken=__ms}}catch(e){}" +
  "return{ms:__ms,token:__ygg,user:__user}};";

/* placed before the panel sentence, not among the join helpers: the test harnesses cut the join
   region out of the bundle and run it as script source, where an `A.__x=` there has no `A` */
const RENEW_ANCHOR = "A.describeError=function(";
if (js.includes("A.__renewAccount=async function") && js.includes("A.__msRefresh=function")) {
  lines.push("[ok]   an account can trade its refresh token for a working session");
} else if (!js.includes(RENEW_ANCHOR)) {
  lines.push("[skip] account renewal: the join helpers were not in the expected shape");
} else {
  js = js.replace(RENEW_ANCHOR, RENEW_HELPERS + RENEW_ANCHOR);
  changed++;
  lines.push("[fix]  an account can trade its refresh token for a working session");
}

/* the device-code poll must survive the answers the endpoint is allowed to give */
const POLL_OLD = 'if(C.access_token)A=C;else{if("authorization_pending"!==C.error)throw new Error(`Polling failed with error: ${C.error}`);await new Promise(A=>setTimeout(A,1e3*Q))}}return A.access_token';
const POLL_NEW = [
  "if(C.access_token){A=C;try{window.wispcraft.lastMsGrant=C}catch(__g){}}else{",
  "var __iv=Math.max(1000,1e3*(Number(Q)||5)),__er=String(C.error||'');",
  "if('authorization_pending'===__er){await new Promise(function(__r){setTimeout(__r,__iv)})}",
  "else if('slow_down'===__er){__iv=Math.min(30000,__iv+5000);await new Promise(function(__r){setTimeout(__r,__iv)})}",
  "else if('expired_token'===__er){throw new Error('that code expired before it was approved - press Add an account for a new one')}",
  "else if('authorization_declined'===__er||'access_denied'===__er){throw new Error('the sign-in was denied on the Microsoft page')}",
  "else{var __why=String(C.error_description||__er||'no reason given').replace(/[<>]/g,'').slice(0,160);throw new Error('Microsoft refused the sign-in: '+__why)}}",
  "}return A.access_token",
].join("");
if (js.includes(POLL_NEW)) {
  lines.push("[ok]   the device-code poll waits out slow_down and says why a code expired");
} else if (!js.includes(POLL_OLD)) {
  lines.push("[skip] the device-code poll: the loop was not in the expected shape");
} else {
  js = js.split(POLL_OLD).join(POLL_NEW);
  changed++;
  lines.push("[fix]  the device-code poll waits out slow_down and says why a code expired");
}

/* the account record has to carry the refresh token, or nothing can be renewed later */
const RECORD_OLD = "const C=localStorage.wispcraft_accounts,B={username:fI.user.name,token:fI.yggToken,ms:fI.msToken};";
const RECORD_NEW =
  'const C=localStorage.wispcraft_accounts,B={username:fI.user.name,token:fI.yggToken,ms:fI.msToken,refresh:(window.wispcraft.lastMsGrant&&window.wispcraft.lastMsGrant.refresh_token)||""};';
if (js.includes(RECORD_NEW)) {
  lines.push("[ok]   a signed-in account keeps the refresh token the sign-in paid for");
} else if (!js.includes(RECORD_OLD)) {
  lines.push("[skip] the account record: the sign-in handler was not in the expected shape");
} else {
  js = js.split(RECORD_OLD).join(RECORD_NEW);
  changed++;
  lines.push("[fix]  a signed-in account keeps the refresh token the sign-in paid for");
}

/* selecting an account renewed nothing and deleted it when the profile call failed */
const SELECT_OLD =
  'if(A)try{try{fI.msToken=A.ms,fI.yggToken=A.token,fI.user=await ZA(fI.yggToken)}catch(A){fI.yggToken=await lA(fI.msToken),fI.user=await ZA(fI.yggToken)}return localStorage.wispcraft_last_used_account=fI.user.name,void(o.disabled=!1)}catch(A){console.error(A),h()}';
const SELECT_NEW =
  'if(A){var __acc=A;try{try{fI.msToken=A.ms,fI.yggToken=A.token,fI.user=await ZA(fI.yggToken)}' +
  'catch(__e0){var __re=null;try{__re=await window.wispcraft.__renewAccount(__acc)}catch(__er){}' +
  'if(__re){fI.msToken=__re.ms,fI.yggToken=__re.token,fI.user=__re.user}else{fI.yggToken=await lA(fI.msToken),fI.user=await ZA(fI.yggToken)}}' +
  'return localStorage.wispcraft_last_used_account=fI.user.name,void(o.disabled=!1)}' +
  'catch(__e1){console.error(__e1);try{G.textContent=window.wispcraft.describeError(__e1)}catch(__x){}w.disabled=!1}}';
if (js.includes(SELECT_NEW)) {
  lines.push("[ok]   a failing account refresh renews it instead of deleting the account");
} else if (!js.includes(SELECT_OLD)) {
  lines.push("[skip] account select: the handler was not in the expected shape");
} else {
  js = js.split(SELECT_OLD).join(SELECT_NEW);
  changed++;
  lines.push("[fix]  a failing account refresh renews it instead of deleting the account");
}

/* ---- the account line in Wisp Settings (patch 26) ----------------------------------------------
   The picker said nothing about the account it had selected: whether it could still join an online
   server, and when its Minecraft token runs out. A line under it now answers both from the saved
   JWT's own `exp` (no network call), and a Renew button trades the stored refresh token for a new
   session instead of sending the player back through a device code. */
const HEALTH_HELPERS = [
  "/* <account-health> */",
  "function __healthTokenExp(__t){try{",
  "var __p=String(__t||'').split('.');if(__p.length<2||!__p[1])return 0;",
  "var __b=__p[1].replace(/-/g,'+').replace(/_/g,'/');while(__b.length%4)__b+='=';",
  "var __j=JSON.parse(atob(__b)),__e=Number(__j&&__j.exp)||0;return __e>0?__e*1e3:0}catch(__x){return 0}}",
  "function __healthSpan(__ms){",
  "var __m=Math.round(Math.abs(__ms)/6e4),__d=Math.floor(__m/1440),__h=Math.floor(__m%1440/60),__r=__m%60;",
  "var __t=__d?__d+' d'+(__h?' '+__h+' h':''):__h?__h+' h'+(__r?' '+__r+' min':''):__m+' min';",
  "return __ms<0?__t+' ago':'in '+__t}",
  "function __healthText(__acc){",
  "if(!__acc)return '';",
  "var __exp=__healthTokenExp(__acc.token),__now=Date.now();",
  "if(!__exp)return 'Cannot join online servers: this account has no saved Minecraft token - add it again.';",
  "var __clock=new Date(__exp).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),__rel=__healthSpan(__exp-__now);",
  "if(__exp<=__now)return 'Cannot join online servers: the token ran out '+__rel+' (at '+__clock+')'+(__acc.refresh?' - press Renew.':' - add the account again.');",
  "return 'Can join online servers: the token runs out '+__rel+' (at '+__clock+')'+(__acc.refresh?'.':' - no renewal is stored, so add the account again after that.');}",
  "function __healthFind(__name){return (jI()||[]).find(function(__a){return __a&&__a.username===__name})||null}",
  "function __healthUpdate(){",
  "var __sel=document.querySelector('#account_select'),__acc=__healthFind(__sel?__sel.value:''),__el=document.querySelector('#account_health');",
  "if(__el)__el.textContent=__healthText(__acc);",
  "var __btn=document.querySelector('#renewbutton');if(__btn)__btn.disabled=!(__acc&&__acc.refresh)}",
  "function __healthRenew(){",
  "var __sel=document.querySelector('#account_select'),__acc=__healthFind(__sel?__sel.value:'');",
  "var __btn=document.querySelector('#renewbutton'),__st=document.querySelector('#account_status');",
  "if(!__acc||!__acc.refresh)return __healthUpdate();",
  "if(__btn)__btn.disabled=!0;if(__st)__st.textContent='Renewing the saved sign-in...';",
  "return window.wispcraft.__renewAccount(__acc).then(function(__r){",
  "try{fI.msToken=__r.ms,fI.yggToken=__r.token,fI.user=__r.user,localStorage.wispcraft_last_used_account=__r.user.name}catch(__e){}",
  "if(__st)__st.textContent='';__healthUpdate()",
  "},function(__e){",
  "if(__st)__st.textContent='Could not renew: '+window.wispcraft.describeError(__e);__healthUpdate()})}",
  "/* </account-health> */",
].join("");
/* the block is compared whole, so a changed sentence or a helper left behind is rewritten instead of
   being reported as present because one of its names still appears in the bundle */
const HEALTH_CLOSE = "/* </account-health> */";
const healthAt = js.indexOf("/* <account-health> */");
const healthEnd = healthAt < 0 ? -1 : js.indexOf(HEALTH_CLOSE, healthAt);
if (healthAt >= 0 && healthEnd >= 0) {
  const end = healthEnd + HEALTH_CLOSE.length;
  if (js.slice(healthAt, end) === HEALTH_HELPERS) {
    lines.push("[ok]   the settings say whether the account can join, and Renew trades the stored token");
  } else {
    js = js.slice(0, healthAt) + HEALTH_HELPERS + js.slice(end);
    changed++;
    lines.push("[fix]  the account line is the one shape this patch writes");
  }
} else if (!js.includes(RENEW_ANCHOR)) {
  lines.push("[skip] the account line: the panel sentence was not in the expected shape");
} else {
  js = js.replace(RENEW_ANCHOR, HEALTH_HELPERS + RENEW_ANCHOR);
  changed++;
  lines.push("[fix]  the settings say whether the account can join, and Renew trades the stored token");
}

/* the markup: the line itself, and the button that renews instead of asking for a code */
const HEALTH_MARKUP = [
  [
    ".settings-ui #account_status {\\n                text-align: center;\\n            }",
    ".settings-ui #account_status {\\n                text-align: center;\\n            }\\n\\n" +
      "            .settings-ui #account_health {\\n                text-align: center;\\n                font-size: 13px;\\n                color: #cdd6f4;\\n                min-height: 1.2em;\\n            }",
  ],
  [
    '</select>\\n                    <p id="account_status"></p>',
    '</select>\\n                    <p id="account_health"></p>\\n                    <p id="account_status"></p>',
  ],
  [
    '<button class="button" id="removebutton" disabled>Remove account</button>',
    '<button class="button" id="renewbutton" disabled>Renew</button>\\n                        ' +
      '<button class="button" id="removebutton" disabled>Remove account</button>',
  ],
];
/* and the wiring: the line follows the picker, a new sign-in, a removal, a fall back to NONE, and
   every opening of the panel - `pI` builds the panel too, so the one-time build inside `nI` needs
   nothing of its own */
const HEALTH_WIRING = [
  [
    "o.onclick=h,w.onclick=async()=>{",
    'o.onclick=()=>{h(),__healthUpdate()},i.addEventListener("change",__healthUpdate),' +
      'document.querySelector("#renewbutton").onclick=__healthRenew,w.onclick=async()=>{',
  ],
  [
    'G.innerHTML="",i.value=fI.user.name,w.disabled=!1,localStorage.wispcraft_last_used_account=fI.user.name',
    'G.innerHTML="",i.value=fI.user.name,w.disabled=!1,localStorage.wispcraft_last_used_account=fI.user.name,__healthUpdate()',
  ],
  [
    "document.exitFullscreen().catch(()=>{})}",
    "document.exitFullscreen().catch(()=>{}),__healthUpdate()}",
  ],
  /* a picker that falls back to "no account" (NONE, or a selection that could not be renewed) has no
     account to describe: the early return and the failed selection both write the same statement, so
     one replacement covers both */
  [
    'localStorage.wispcraft_last_used_account="no-account"',
    'localStorage.wispcraft_last_used_account="no-account",__healthUpdate()',
  ],
];
for (const [label, pairs] of [
  ["the account line sits under the picker, with a Renew button beside Add and Remove", HEALTH_MARKUP],
  ["the account line follows the picker, the add, the remove and every open of the panel", HEALTH_WIRING],
]) {
  const done = pairs.every(([, next]) => js.includes(next));
  const usable = pairs.every(([old]) => js.includes(old));
  if (done) {
    lines.push("[ok]   " + label);
  } else if (!usable) {
    lines.push("[skip] the account line: the settings markup was not in the expected shape");
  } else {
    for (const [old, next] of pairs) if (!js.includes(next)) js = js.split(old).join(next);
    changed++;
    lines.push("[fix]  " + label);
  }
}

/* the restore deadline helper and the panel sentence that reports a restore which failed */
const descAt = js.indexOf("A.describeError=function(");
/* the function ends where it returns its sentence: an earlier shape stopped at a different tag, so a
   changed sentence could not be found and the panel kept the old one */
const descEndTag = "return out};";
const descEnd = descAt < 0 ? -1 : js.indexOf(descEndTag, descAt);
const descCanonical = descAt >= 0 && js.startsWith(DESCRIBE_NEW, descAt);
const hasDeadline = js.indexOf(RELAY_DEADLINE_FN) >= 0;
if (descAt < 0 || descEnd < 0) {
  lines.push("[skip] the panel sentence: describeError was not in the expected shape");
} else if (descCanonical && hasDeadline) {
  lines.push("[ok]   a failed restore is said in the panel, and its 8 s deadline is not a clamped timer");
} else {
  const end = descEnd + descEndTag.length;
  js = js.slice(0, descAt) + (hasDeadline ? "" : RELAY_DEADLINE_FN) + DESCRIBE_NEW + js.slice(end);
  changed++;
  lines.push("[fix]  a failed restore is said in the panel, and its 8 s deadline is not a clamped timer");
}

/* `switchRelay` persisted every relay it moved to, so any rotation became the player's saved relay.
   It now takes a second argument: session-only moves leave the stored choice untouched. */
const SWITCH_SIG_OLD = "A.switchRelay=function(url){";
const SWITCH_SIG_NEW = "A.switchRelay=function(url,sessionOnly){";
const SWITCH_WRITE_OLD = 'try{localStorage.setItem("wispcraft_wispurl",want)}catch(e){}';
const SWITCH_WRITE_NEW = 'if(!sessionOnly)try{localStorage.setItem("wispcraft_wispurl",want)}catch(e){}';
if (js.includes(SWITCH_SIG_NEW) && js.includes(SWITCH_WRITE_NEW)) {
  lines.push("[ok]   switching a relay can leave the player's saved choice alone");
} else if (js.includes(SWITCH_SIG_OLD) && js.includes(SWITCH_WRITE_OLD)) {
  js = js.split(SWITCH_SIG_OLD).join(SWITCH_SIG_NEW);
  js = js.split(SWITCH_WRITE_OLD).join(SWITCH_WRITE_NEW);
  changed++;
  lines.push("[fix]  switching a relay can leave the player's saved choice alone");
} else {
  lines.push("[skip] switchRelay: the runtime switch was not in the expected shape");
}

/* `switchRelay` put the new URL in `A.wispUrl` BEFORE it rebuilt the client, so a rebuild that threw -
   a relay that cannot be reached at all, or a wasm client whose provider closure was dropped - left the
   session dialling a relay it never built, with `wispUrl` lying about it. It now rebuilds on the relay
   it came from and reports the refusal. */
const SWITCH_RB_NEEDLE = "return {ok:true,relay:want,previous:prev}}finally{";
/* the rebuild statement is copied out of the bundle's own switch, with `want` swapped for `prev`, so
   the restore uses exactly the identifiers that build already uses */
function switchRestoreCatch(src) {
  const swAt = src.indexOf("A.switchRelay=function(");
  const swEnd = src.indexOf("var p=(A.__relaySwitch||Promise.resolve()).then(run)", swAt);
  if (swAt < 0 || swEnd < swAt) return null;
  const fn = src.slice(swAt, swEnd);
  const from = fn.indexOf("A.wispUrl=want,");
  const toMark = "replace_stream_provider();";
  const to = from < 0 ? -1 : fn.indexOf(toMark, from);
  if (from < 0 || to < 0) return null;
  const build = fn.slice(from, to + toMark.length).split("want").join("prev");
  return (
    "catch(err){A.wispUrl=prev;try{" + build + "}catch(_){}" +
    "return {ok:false,why:String((err&&err.message)||err),relay:prev,restored:!0}}"
  );
}
const switchCatch = switchRestoreCatch(js);
if (js.includes("restored:!0}}finally{")) {
  lines.push("[ok]   a relay that cannot be built leaves the session on the relay it came from");
} else if (js.includes(SWITCH_RB_NEEDLE) && switchCatch) {
  js = js.split(SWITCH_RB_NEEDLE).join("return {ok:true,relay:want,previous:prev}}" + switchCatch + "finally{");
  changed++;
  lines.push("[fix]  a relay that cannot be built leaves the session on the relay it came from");
} else {
  lines.push("[skip] switch rollback: the switch was not in the expected shape");
}

/* the account chain rebuilt the same relay on every attempt; after the second failure it rotates */
const AUTH_ROTATE_OLD = "try{await A.repairRelay()}catch(_){}await new Promise(function(__r){setTimeout(__r,1200)})";
const AUTH_ROTATE_NEW = "try{await A.repairRelay(__n>1)}catch(_){}await new Promise(function(__r){setTimeout(__r,1200)})";
if (js.includes(AUTH_ROTATE_NEW)) {
  lines.push("[ok]   a sign-in that keeps failing rotates the relay, not just the multiplexor");
} else if (js.includes(AUTH_ROTATE_OLD)) {
  js = js.split(AUTH_ROTATE_OLD).join(AUTH_ROTATE_NEW);
  changed++;
  lines.push("[fix]  the account chain rotates the relay after a second failed rebuild");
} else {
  lines.push("[skip] account rotation: the retry helper was not in the expected shape");
}

/* Both panels run in a function that shadows the bundle's name (`var A`), so they reach the helpers
   through the page's own namespace and never print the transport's error object. */
const UI_SETTINGS_OLD = "}catch(A){D.innerText=`An error occured: ${new String(A).toString()}`}";
const UI_SETTINGS_NEW =
  '}catch(__e){try{window.wispcraft.__relayFault(__e)?await window.wispcraft.repairRelay(true):0}catch(_){}' +
  'D.innerText="An error occurred: "+window.wispcraft.describeError(__e)}';
const UI_ACCOUNT_OLD = "catch(A){G.innerHTML=`An error occured: <code>${new String(A).toString()}</code>`,w.disabled=!1}";
const UI_ACCOUNT_NEW =
  'catch(__e){G.innerHTML="An error occurred: <code>"+window.wispcraft.describeError(__e)+"</code>",w.disabled=!1}';

if ((js.includes(UI_SETTINGS_NEW) || js.includes("E.value=window.wispcraft.wispUrl")) && js.includes(UI_ACCOUNT_NEW)) {
  lines.push("[ok]   a relay failure reaches the panels as a sentence, not as the Rust error");
} else if (js.includes(UI_SETTINGS_OLD) && js.includes(UI_ACCOUNT_OLD)) {
  js = js.split(UI_SETTINGS_OLD).join(UI_SETTINGS_NEW);
  js = js.split(UI_ACCOUNT_OLD).join(UI_ACCOUNT_NEW);
  changed++;
  lines.push("[fix]  the sign-in and relay panels describe a relay failure instead of pasting it");
} else {
  lines.push("[skip] panel errors: the error boxes were not in the expected shape");
}

/* The Wisp Server field saved the typed URL BEFORE it tried to use it, then rebuilt on it: a relay
   that cannot be built left the player on it and left it stored, so the next launch was broken too.
   The field now runs the same switch the client uses - which rebuilds, rolls back on failure and only
   persists on success - and on failure puts the working relay back in the box. */
const SAVE_HEAD = "E.onchange=async()=>{";
const SAVE_TAIL = 'N=setTimeout(()=>{D.innerHTML="<br />"},5e3)}';
const SAVE_BODY_NEW =
  "if(-1!=N){clearTimeout(N),N=-1}" +
  "try{var __u=E.value,__r=await window.wispcraft.switchRelay(__u);" +
  'if(!__r||!__r.ok)throw new Error((__r&&__r.why)||"the relay did not come up");' +
  'D.innerText="Wisp server set successfully!"}' +
  'catch(__e){E.value=window.wispcraft.wispUrl,D.innerText="An error occurred: "+window.wispcraft.describeError(__e)}' +
  SAVE_TAIL;
function rewriteSaveHandler(src) {
  const at = src.indexOf(SAVE_HEAD);
  const tail = at < 0 ? -1 : src.indexOf(SAVE_TAIL, at);
  if (at < 0 || tail < 0) return null;
  return src.slice(0, at) + SAVE_HEAD + SAVE_BODY_NEW + src.slice(tail + SAVE_TAIL.length);
}
if (js.includes("E.value=window.wispcraft.wispUrl")) {
  lines.push("[ok]   the server field only stores a relay it could actually switch to");
} else {
  const rewritten = rewriteSaveHandler(js);
  if (rewritten && (rewritten.match(/localStorage\.setItem\("wispcraft_wispurl"/g) || []).length === 1) {
    js = rewritten;
    changed++;
    lines.push("[fix]  the server field only stores a relay it could actually switch to");
  } else {
    lines.push("[skip] server field: the save handler was not in the expected shape");
  }
}

// ---------------------------------------------------------------- patch 27: storage fallback
/* A browser that refuses localStorage - a managed school or work profile, Safari with every cookie
   blocked, a sandboxed iframe - throws the bundle out of its own startup, because the first thing it
   reads is `localStorage.wispcraft_wispurl`. The launcher already carries the shim that turns that
   into a memory Storage (and an IndexedDB copy where one is reachable); the game page loads the
   bundle directly, so the block has to precede it there too. It is copied verbatim out of index.html
   rather than reimplemented, so there is one copy to edit and the two cannot drift. */
const STORE_BEGIN = "/* <storage-fallback> */";
const STORE_END = "/* </storage-fallback> */";
function launcherStorageBlock() {
  const candidates = [path.join(path.dirname(file), "index.html"), path.resolve("index.html")];
  for (const candidate of candidates) {
    try {
      const html = fs.readFileSync(candidate, "utf8");
      const at = html.indexOf(STORE_BEGIN);
      const end = html.indexOf(STORE_END, at);
      if (at >= 0 && end > at) return html.slice(at, end + STORE_END.length);
    } catch (err) { /* try the next location */ }
  }
  return null;
}
const storageBlock = launcherStorageBlock();
/* The block is replaced in place, not just appended when absent: editing the launcher's copy (a new
   line inside it) used to leave the old copy behind and prepend a second one, so the bundle ran the
   shim twice - and the second run sees the storage the first one installed, calls it healthy and
   overwrites __wispStorage with blocked:false, which is the IndexedDB wait the game page needs. */
function storageSpans(source) {
  const spans = [];
  let at = 0;
  for (;;) {
    const from = source.indexOf(STORE_BEGIN, at);
    if (from < 0) break;
    const to = source.indexOf(STORE_END, from);
    if (to < 0) break;
    spans.push([from, to + STORE_END.length]);
    at = to + STORE_END.length;
  }
  return spans;
}
const spans = storageSpans(js);
if (!storageBlock) {
  fatal = "storage patch: index.html carries no <storage-fallback> block to copy";
} else if (spans.length === 0) {
  js = storageBlock + "\n" + js;
  changed++;
  lines.push("[fix]  storage fallback prepended to the bundle (copied from index.html)");
} else {
  const current = js.slice(spans[0][0], spans[0][1]);
  if (current === storageBlock && spans.length === 1) {
    lines.push("[ok]   storage fallback is the launcher's current block, once");
  } else {
    /* the first copy keeps its place; any later copies are dropped */
    let next = js.slice(0, spans[0][0]) + storageBlock + js.slice(spans[0][1]);
    for (let i = spans.length - 1; i >= 1; i--) {
      const shift = storageBlock.length - (spans[0][1] - spans[0][0]);
      const from = spans[i][0] + shift;
      const to = spans[i][1] + shift;
      next = next.slice(0, from) + next.slice(to);
    }
    js = next;
    changed++;
    lines.push(
      `[fix]  storage fallback replaced with the launcher's current block` +
        (spans.length > 1 ? ` (${spans.length - 1} stale copy/copies dropped)` : ""),
    );
  }
}

// ---------------------------------------------------------------- patch 28: account restore hook
/* The bundle signs the last used account in while it is still parsing, from the account list it
   reads out of localStorage - inline, with no way in from outside. A browser that refuses storage
   reads that list only after the line has gone by (the shim's copy has to come out of IndexedDB), so
   the tab came up signed out with every account stored. This is the same work wrapped in a function
   and published as `__restoreAccount`, still called at boot; the shim calls it again once the copy is
   back. It answers at once when somebody is already signed in, so the second call cannot sign in
   twice, and an expired token takes the renewal path the bundle already took. The anchor is required:
   without it the shim's account restore would silently never run. */
const RESTORE_OLD =
  "if(localStorage.wispcraft_accounts){const A=zI();A&&(async()=>{try{fI.msToken=A.ms,fI.yggToken=A.token," +
  "fI.user=await ZA(fI.yggToken)}catch(A){fI.yggToken=await lA(fI.msToken),fI.user=await ZA(fI.yggToken)}})()}";
const RESTORE_NEW =
  "A.__restoreAccount=function(){if(fI.user)return Promise.resolve(!0);var __acc=zI();" +
  "if(!__acc)return Promise.resolve(!1);return(async()=>{try{fI.msToken=__acc.ms,fI.yggToken=__acc.token," +
  "fI.user=await ZA(fI.yggToken)}catch(A){fI.yggToken=await lA(fI.msToken),fI.user=await ZA(fI.yggToken)}" +
  "return!0})()};if(localStorage.wispcraft_accounts)A.__restoreAccount();";
if (js.includes(RESTORE_NEW)) {
  lines.push("[ok]   the boot account restore is published as __restoreAccount");
} else if (!js.includes(RESTORE_OLD)) {
  fatal = "account restore patch: the boot sign-in was not in the expected shape";
} else {
  js = js.split(RESTORE_OLD).join(RESTORE_NEW);
  changed++;
  lines.push("[fix]  the boot account restore is published as __restoreAccount");
}

// ---------------------------------------------------------------- patch 29: editor credit
/* The Wispcraft settings dialog has an About tab whose text lives in this bundle's HTML template.
   The credit is inserted as its own line above the existing Wispcraft paragraph, so the original
   credits stay intact. The anchor is required: without it the tab would silently lose the credit. */
const ABOUT_OLD =
  'id="about">\\n                <div class="setting">\\n                  <p>Wispcraft uses the ';
const ABOUT_CREDIT = '<p><strong>Edited by Lunamix_</strong></p>';
const ABOUT_CREDIT_LEGACY = /<p><strong>Edited by Lunamix_ \([^)]*\)<\/strong><\/p>/;
const ABOUT_NEW =
  'id="about">\\n                <div class="setting">\\n                  ' + ABOUT_CREDIT + '\\n                  <p>Wispcraft uses the ';
if (js.includes(ABOUT_NEW)) {
  lines.push("[ok]   the About tab credits the editor");
} else if (ABOUT_CREDIT_LEGACY.test(js)) {
  /* an earlier revision put a bracketed alias after the editor name; that alias is removed now,
     and the old line is recognised by its shape only, never by the alias text */
  js = js.replace(ABOUT_CREDIT_LEGACY, ABOUT_CREDIT);
  changed++;
  lines.push("[fix]  the About tab credit no longer carries the removed alias");
} else if (!js.includes(ABOUT_OLD)) {
  fatal = "editor credit patch: the About tab was not in the expected shape";
} else {
  js = js.split(ABOUT_OLD).join(ABOUT_NEW);
  changed++;
  lines.push("[fix]  the About tab credits the editor");
}

// ---------------------------------------------------------------- patch 30: About tab reads as text
/* The About tab put java:// and wss:// in readonly text inputs, which render as tall boxes inside the
   sentence, and the sentence was missing a word. They are inline code chips now and the sentences
   read normally; the Wispcraft paragraph and the editor credit above it stay as they are. */
const ABOUT_TIDY_PAIRS = [
  [
    'To connect to Java Minecraft server begin the server address with <input class="input value" type="text" readonly value="java://">  if you would like to connect to an Eaglercraft server continue starting the address with <input class="input value" type="text" readonly value="wss://">.</p>',
    'To connect to a Java Minecraft server, begin the server address with <code class="value">java://</code>. To connect to an Eaglercraft server, begin the address with <code class="value">wss://</code>.</p>',
  ],
  [
    '            .value {\\n              width: 3.5em;\\n              padding: 4px 2px;\\n              margin: -4px 0;\\n              text-align:center;\\n            }',
    '            code.value {\\n              font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\\n              font-size: 13px;\\n              color: #cdd6f4;\\n              background-color: #0b1426;\\n              border: 1px solid #1E293B;\\n              border-radius: 4px;\\n              padding: 1px 6px;\\n              white-space: nowrap;\\n            }',
  ],
  ['chat logs, map data, etc..</li>', 'chat logs, map data, etc.</li>'],
  ['taking action on your account.  </li>', 'taking action on your account.</li>'],
];
if (ABOUT_TIDY_PAIRS.every(([, next]) => js.includes(next))) {
  lines.push("[ok]   the About tab reads as text, with java:// and wss:// as inline code");
} else if (!ABOUT_TIDY_PAIRS.every(([old]) => js.includes(old))) {
  fatal = "About tab patch: the Wispcraft paragraph was not in the expected shape";
} else {
  for (const [old, next] of ABOUT_TIDY_PAIRS) js = js.split(old).join(next);
  changed++;
  lines.push("[fix]  the About tab reads as text, with java:// and wss:// as inline code");
}

// ---------------------------------------------------------------- patch 31: sign-in line and spelling
/* The device code sat in an inline text input with an inline width, which broke the sign-in sentence
   on phone widths; the account status now wraps and the code is a compact inline field. Panel
   messages spell "occurred" the ordinary way. */
const AUTH_PAIRS = [
  [
    '<input id="auth_code" class="input" style="width:8em;text-align:center;" type="text" readonly value="${A.code}" />',
    '<input id="auth_code" class="input inline-code" type="text" readonly value="${A.code}" />',
  ],
  [
    '            .settings-ui #save_status {',
    '            .settings-ui #account_status {\\n' +
      '                line-height: 1.6;\\n' +
      '                overflow-wrap: anywhere;\\n' +
      '            }\\n\\n' +
      '            .settings-ui #auth_code.inline-code {\\n' +
      '                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\\n' +
      '                width: 8em;\\n' +
      '                padding: 2px 6px;\\n' +
      '                vertical-align: middle;\\n' +
      '            }\\n\\n' +
      '            .settings-ui #save_status {',
  ],
];
if (AUTH_PAIRS.every(([, next]) => js.includes(next))) {
  lines.push("[ok]   the sign-in line wraps and its code is an inline field");
} else if (!AUTH_PAIRS.every(([old]) => js.includes(old))) {
  fatal = "sign-in line patch: the account status markup was not in the expected shape";
} else {
  for (const [old, next] of AUTH_PAIRS) js = js.split(old).join(next);
  changed++;
  lines.push("[fix]  the sign-in line wraps and its code is an inline field");
}
if (js.includes("An error occured:")) {
  js = js.split("An error occured:").join("An error occurred:");
  changed++;
  lines.push("[fix]  the panel messages say occurred");
} else {
  lines.push("[ok]   the panel messages say occurred");
}

// ---------------------------------------------------------------- patch 32: account and skin on one page
/* One page does the account and the skin work: the Settings tab becomes two columns, with Wisp Server
   and Microsoft Accounts unchanged on the left and a Skin column on the right (upload a 64x64 or
   legacy 64x32 PNG, front-view preview, Classic/Slim model, Apply skin, Reset to default). On narrow
   screens the columns stack and the action buttons take the column width. The wiring lives in the
   page (`window.__wispcraftSkinUI`): it writes the profile blob and reloads, the same blob the
   account-skin seed uses. The anchors are required: without them the merged page would be missing. */
const PAGE_SETTINGS_OLD =
  '<div class="content shown" id="settings">\\n                <div class="setting">\\n                    <p>Wisp Server</p>';
const PAGE_SETTINGS_NEW =
  '<div class="content shown" id="settings">\\n                <div class="cols">\\n                <div class="col">\\n                <div class="setting">\\n                    <p>Wisp Server</p>';
const PAGE_TAIL_OLD =
  '<button class="button" id="removebutton" disabled>Remove account</button>\\n                    </div>\\n                </div>\\n            </div>\\n\\n            <div class="content hidden" id="about">';
const SKIN_HTML_LINES = [
  '                    <p>Skin</p>',
  '                    <p class="skin-note">Upload a PNG skin (64&times;64, or a legacy 64&times;32 one), check the preview and apply it. The skin is stored in this browser and used by the game.</p>',
  '                    <div class="skin-row">',
  '                        <div class="skin-preview-wrap"><canvas id="skin_preview" width="160" height="260" aria-label="Skin preview"></canvas></div>',
  '                        <div class="skin-controls">',
  '                            <input class="skin-file" id="skin_file" type="file" accept="image/png" />',
  '                            <label class="skin-upload" for="skin_file">Upload skin (.png)</label>',
  '                            <label class="skin-label" for="skin_model">Model</label>',
  '                            <select class="select" id="skin_model"><option value="0">Classic</option><option value="1">Slim</option></select>',
  '                            <div class="action">',
  '                                <button class="button" id="skin_apply" type="button" disabled>Apply skin</button>',
  '                                <button class="button secondary" id="skin_reset" type="button" disabled>Reset to default</button>',
  '                            </div>',
  '                        </div>',
  '                    </div>',
  '                    <p id="skin_status" class="skin-status"></p>',
].join("\\n");
const PAGE_TAIL_NEW =
  '<button class="button" id="removebutton" disabled>Remove account</button>\\n' +
  '                    </div>\\n                </div>\\n                </div>\\n' +
  '                <div class="col">\\n                <div class="setting" id="skin_panel">\\n' +
  SKIN_HTML_LINES + '\\n' +
  '                </div>\\n                </div>\\n                </div>\\n' +
  '            </div>\\n\\n            <div class="content hidden" id="about">';
const PAGE_CSS_OLD =
  '            .settings-ui .setting {\\n                display: flex;\\n                flex-direction: column;\\n                gap: 0.5rem;\\n            }';
const PAGE_CSS_LINES = [
  '            .cols {',
  '                display: grid;',
  '                grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);',
  '                gap: 1.25rem;',
  '                align-items: start;',
  '            }',
  '            .col {',
  '                min-width: 0;',
  '                display: flex;',
  '                flex-direction: column;',
  '                gap: 0.5rem;',
  '            }',
  '            .settings-ui .skin-note {',
  '                font-size: 13px;',
  '                color: #cbd5e1;',
  '                line-height: 1.45;',
  '            }',
  '            .skin-row {',
  '                display: flex;',
  '                gap: 1rem;',
  '                align-items: flex-start;',
  '            }',
  '            .skin-preview-wrap {',
  '                flex: 0 0 auto;',
  '                background-color: #0b1426;',
  '                border: 1px solid #1E293B;',
  '                border-radius: 6px;',
  '                padding: 4px;',
  '                line-height: 0;',
  '            }',
  '            .skin-preview-wrap canvas {',
  '                display: block;',
  '                width: 108px;',
  '                height: 175px;',
  '                image-rendering: pixelated;',
  '            }',
  '            .skin-controls {',
  '                display: flex;',
  '                flex-direction: column;',
  '                gap: 0.5rem;',
  '                flex: 1 1 auto;',
  '                min-width: 0;',
  '            }',
  '            .skin-file {',
  '                position: absolute;',
  '                width: 1px;',
  '                height: 1px;',
  '                opacity: 0;',
  '                pointer-events: none;',
  '            }',
  '            .settings-ui .skin-upload {',
  '                display: block;',
  '                text-align: center;',
  '                background-color: #3C82F6;',
  '                color: #0F172A;',
  '                border: 1px solid #1E293B;',
  '                border-radius: 6px;',
  '                padding: 8px 12px;',
  '                font-size: 14px;',
  '                font-weight: 500;',
  '                cursor: pointer;',
  '            }',
  '            .settings-ui .skin-upload:hover {',
  '                opacity: 0.9;',
  '            }',
  '            .skin-file:focus-visible + .skin-upload {',
  '                outline: 2px solid #3C82F6;',
  '                outline-offset: 2px;',
  '            }',
  '            .settings-ui .skin-label {',
  '                font-size: 13px;',
  '                color: #cdd6f4;',
  '            }',
  '            .settings-ui #skin_panel .action {',
  '                flex-wrap: wrap;',
  '            }',
  '            .settings-ui .action .button.secondary {',
  '                background-color: transparent;',
  '                color: #cbd5e1;',
  '                border-color: #334155;',
  '            }',
  '            .settings-ui .action .button:disabled {',
  '                opacity: 0.5;',
  '                cursor: not-allowed;',
  '            }',
  '            .skin-status {',
  '                font-size: 13px;',
  '                color: #cdd6f4;',
  '                min-height: 1.2em;',
  '                overflow-wrap: anywhere;',
  '            }',
  '            .skin-status.warn {',
  '                color: #fca5a5;',
  '            }',
  '            @media (max-width: 700px) {',
  '                .settings-ui {',
  '                    width: calc(100vw - 16px);',
  '                    height: calc(100vh - 16px);',
  '                }',
  '                .cols {',
  '                    grid-template-columns: 1fr;',
  '                }',
  '                .settings-ui .action {',
  '                    flex-wrap: wrap;',
  '                }',
  '                .settings-ui .content .action .button {',
  '                    flex: 1 1 100%;',
  '                }',
  '            }',
];
const PAGE_CSS_NEW = PAGE_CSS_OLD + "\\n" + PAGE_CSS_LINES.join("\\n");
const SKIN_HOOK_OLD = 'localStorage.seen_about||(Q.click(),localStorage.seen_about=1)}';
const SKIN_HOOK_NEW =
  'localStorage.seen_about||(Q.click(),localStorage.seen_about=1),window.__wispcraftSkinUI&&window.__wispcraftSkinUI()}';
if (js.includes('id="skin_panel"') && js.includes(SKIN_HOOK_NEW)) {
  lines.push("[ok]   the Settings tab holds the account and the skin on one page");
} else if (
  js.includes(PAGE_SETTINGS_OLD) &&
  js.includes(PAGE_TAIL_OLD) &&
  js.includes(PAGE_CSS_OLD) &&
  js.includes(SKIN_HOOK_OLD)
) {
  js = js.split(PAGE_CSS_OLD).join(PAGE_CSS_NEW);
  js = js.split(PAGE_SETTINGS_OLD).join(PAGE_SETTINGS_NEW);
  js = js.split(PAGE_TAIL_OLD).join(PAGE_TAIL_NEW);
  js = js.split(SKIN_HOOK_OLD).join(SKIN_HOOK_NEW);
  changed++;
  lines.push("[fix]  the Settings tab holds the account and the skin on one page");
} else {
  fatal = "account and skin page patch: the Settings tab markup was not in the expected shape";
}

// ---------------------------------------------------------------- patch 33: Edit Profile panel
/* The Wisp and skin settings are the Edit Profile panel now: the title screen's Edit Profile icon
   opens this dialog (play.html's wispcraft-edit-profile script calls showSettingsUI), the separate
   "Wispcraft Settings" server-list entry is gone, and the header reads Edit Profile. The in-game
   Wisp Settings entry is hidden in the wasm string pool by tools/patch-edit-profile.mjs. */
const PANEL_PAIRS = [
  ['<h1>Wispcraft</h1>', '<h1>Edit Profile</h1>'],
  [
    'set(A){$I=A,$I?.servers?$I.servers.unshift(Ag):$I.servers=[Ag],',
    'set(A){$I=A,$I?.servers||($I.servers=[]),',
  ],
  [
    'Microsoft/Mojang rejected the session token. Open Wispcraft Settings and add the account again.',
    'Microsoft/Mojang rejected the session token. Open Edit Profile and add the account again.',
  ],
  [
    'Connect to Wispcraft Settings to log in with Microsoft',
    'Connect to Edit Profile to log in with Microsoft',
  ],
];
if (PANEL_PAIRS.every(([, next]) => js.includes(next))) {
  lines.push("[ok]   the panel is the Edit Profile panel and has no separate server entry");
} else if (PANEL_PAIRS.every(([old, next]) => js.includes(old) || js.includes(next))) {
  for (const [old, next] of PANEL_PAIRS) if (js.includes(old)) js = js.split(old).join(next);
  changed++;
  lines.push("[fix]  the panel is the Edit Profile panel and has no separate server entry");
} else {
  fatal = "Edit Profile panel patch: the dialog header, server-list entry or message was not in the expected shape";
}

// ---------------------------------------------------------------- validate before writing
if (!fatal && changed) {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wispcraft-patch-")), "check.js");
  fs.writeFileSync(tmp, js);
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
    lines.push("[ok]   patched bundle parses (node --check)");
  } catch (err) {
    fatal = `patched bundle failed to parse, nothing written:\n${err.stderr ? err.stderr.toString() : err.message}`;
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

for (const line of lines) console.log(line);

if (fatal) {
  console.error(`\n[fail] ${fatal}`);
  process.exit(2);
}

if (checkOnly) {
  const missing = !alreadyApplied && changed === 0;
  if (changed > 0) {
    console.log("\n[check] patches are missing; run without --check to apply them.");
    process.exit(1);
  }
  if (missing) process.exit(1);
  console.log(`\n[check] ${path.basename(file)} carries every patch.`);
  process.exit(0);
}

if (changed === 0) {
  console.log(`\n[done] ${path.basename(file)} already up to date, nothing written.`);
} else {
  fs.writeFileSync(file, js);
  console.log(`\n[done] wrote ${file} (${js.length} bytes)`);
}
