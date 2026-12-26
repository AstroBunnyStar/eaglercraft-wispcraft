# Local patches to the vendored Wispcraft bundle

`wispcraft.js` is a **third-party minified bundle**, not our code. Everything we changed inside
it is recorded here and re-applied by `tools/patch-wispcraft.mjs`, because a bundle update
replaces the whole file and would silently drop these fixes.

Bundle identity: Wispcraft `1.0.0`, `COMMITHASH 404f79c`, injected into `play.html` from the
`DhyeyBG/wispcraft-injector` community fork.

## Apply / verify

```bash
# after dropping in a new wispcraft.js
node tools/patch-wispcraft.mjs --check     # 1 = patch missing, 0 = good, 2 = bundle shape changed
node tools/patch-wispcraft.mjs             # applies whatever is missing (idempotent)
node tools/patch-wispcraft.mjs --file path/to/other-copy.js
node tools/patch-wispcraft.mjs --default-relay wss://relay.example/

# after rebuilding play.html (the page-level SRV hook is a local edit, not part of the payload)
node tools/patch-play-srv-hook.mjs --check    # 1 = hook missing or stale, 0 = good, 2 = anchor gone
node tools/patch-play-srv-hook.mjs            # inserts it, or replaces an older copy (idempotent)
node tools/patch-play-srv-hook.mjs --file path/to/other-play.html
```

Then re-check the client still boots (launcher → Play, sign-in code appears). The script refuses
to write a file that fails `node --check`, and it exits `2` with the missing anchor named if a
future minifier reshapes the function.

## Patch 1 — `getProfile()` error diagnostics

Upstream turns every failure of `https://api.minecraftservices.com/minecraft/profile` into one
opaque message, so a 404 (account has no Java Edition profile) looks identical to a 403 (relay or
token rejected):

```js
// before
throw new Error("mc did not return a profile")
```

After the patch, the function throws

```js
throw new Error(await __wispProfileError(<response>))
```

with a helper injected into the bundle scope that produces, for example:

```
Minecraft profile fetch failed (HTTP 404). This Microsoft account has no Minecraft: Java Edition
profile. Sign in with the account that owns Java Edition (and has launched it once). [NOT_FOUND]
```

- 404 → no Java profile on that Microsoft account.
- 401/403 → token rejected, or the relay's egress is blocked; re-add the account or switch relays.
- The trailing `[CODE]` comes from the response body when it is still readable (the helper
  `clone()`s before reading, and gives up quietly if the body was already consumed).

The bundle currently shipped in this folder carries an equivalent *inline* version of this fix rather
than the helper (grep `Minecraft profile fetch failed (HTTP ` in `wispcraft.js`). The script treats
either form as applied and emits the helper form when patching a fresh bundle, so the two never
fight each other.

Anchors the script relies on: the string `https://api.minecraftservices.com/minecraft/profile`,
the original throw text `mc did not return a profile`, and the binding pattern
`<name> = await LA("…/minecraft/profile"`. If a rebuild changes the throw text, update
`ORIGINAL_THROW` at the top of the script.

## Patch 2 — pinned relay default

The bundle reads `localStorage.wispcraft_wispurl || <CONST>`. The patch pins `<CONST>` to the
value `index.html` ships as `DEFAULT`, which the tool now reads out of that page — so a replaced
bundle cannot quietly fall back to a different relay than the launcher shows, and `--check` works
without passing the value again. `--default-relay` still overrides it when patching a copy that
belongs to some other launcher. The constant's identifier is discovered from the expression, because
minifiers rename it between builds.

## Relay default

`index.html` ships a fixed `DEFAULT` (`wss://7x0pkhvh21mi0001.nightwisp.me.cdn.cloudflare.net/wisp/`) instead of probing on
every launch, because the probe is the wrong tool for choosing the first relay:

- a fixed default starts the game immediately on a first visit, with no whole-list sweep first;
- the page already tests the saved relay with a real proxied request and, only when that fails,
  asks the list for a relay that carries traffic — so a bad default costs one failed test, not a
  stuck page;
- a sweep measures one round-trip to a fixed host, not throughput or stability for the server the
  player will actually join, so "always take the fastest" would still re-rank on noise and throw
  away a relay the player chose on purpose.

### The curated list: 23 → 53 relays (2026-12-03)

`LIST` grew from 23 entries to 53. The candidates came from the public WispScope compatibility
sweep (`wispscope/wisp-relays/eagler-compat.json`, relays that answer an Eaglercraft launcher Origin
and get a Minecraft status back through the same stream), but nothing was added on the strength of
that file. Each new entry was checked here:

- **`node tools/probe-relay.mjs --all`** — the launcher's own test, a real HTTP request through the
  relay. 48 of the 53 entries carried traffic and **all 30 new ones did**. The five failures were
  relays that were already in the list (`us-east.wisp.q13x.com`, `vibeos.sh`,
  `wisp.anjomous.workers.dev`, `speedster.heavengtwashere.workers.dev`, `zodiac.icu`), the same
  flaky set the sweeps above describe — not new dead weight.
- **A TLS WebSocket handshake carrying `Origin: https://astrobunnystar.github.io`** — 30/30 answered
  `HTTP 101 Switching Protocols`. This check is not redundant: `probe-relay.mjs` opens its socket
  from Node with no Origin header, so on its own it cannot tell a relay that accepts the page from
  one that answers **403** to it (`aetheris.win` is exactly that case).

Rejected from the same batch: `gointospace.app` (resolves to the same address as the
`api.hfhj.links.gointospace.app` entry), `arsenic.smartfoloo.space` (same server as
`chat.smartfoloo.space`), `wisp.freewisp.org` (closes a Minecraft stream — it would carry the probe
and then fail a join), `aetheris.win` (403 with a browser Origin), `achromaon.top` and
`mex-ubg-wisp.onrender.com` (dead that day), `15.204.116.230.sslip.io` (address alias, timed out).
Regional nodes of relays already listed are kept as separate entries (`se-asia.wisp.q13x.com`,
`mci`/`fra`/`sin`/`nrt-wisp-node.sparkpowered.org`): they are different servers, not aliases.

What it costs: the probes are not opened all at once. The list is drained through a pool of
`PROBE_LIMIT` (8) relays, each with its traffic and sign-in stream, so 16 sockets rather than the
~106 a 53-way burst took ("The probe runs 8 relays at a time" below). `probeBest()` still resolves on
the first relay that answers plus the 500 ms grace and stops the pool there, so the wait before the
game did not grow. The order in `LIST` is the rotation's fallback order, not a ranking - though with
a pool the head of the list is what the first wave tests, so the relays that measured fastest stay
near the top.

### A relay that will not serve port 80 is still a relay (2026-12-06)

`probeTraffic` asks for `example.com:80`, which is not what the client uses a relay for. Measured
2026-12-06, three entries in `LIST` greet the socket and then CLOSE that stream - `us-east.wisp.q13x.com`,
`speedster.heavengtwashere.workers.dev` and `wisp.anjomous.workers.dev` - so the launcher labelled
them "cannot proxy" and never chose them, while the public WispScope sweep has all three answering a
Minecraft status on 25565.

`probe()` now starts a second traffic test when the HTTP one is refused, and only then - a relay that
answers costs nothing extra. `probeMinecraft` opens a stream to `mc.hypixel.net:25565`, sends the 1.8
handshake and the status request byte by byte (the page has no buffer helpers), and passes only when
the status JSON comes back. Such a relay is reported with `via: "minecraft"`, keeps the same
sign-in preference, and is used like any other. The fallback starts with the traffic retry rather
than after it, so a launch still opens at most 16 sockets and a failing relay at most one more.

What was measured: it does **not** currently revive those three. A browser run of
`WispRelays.probe()` - a WebSocket with an Origin, unlike `tools/probe-relay.mjs` - still gets an
immediate CLOSE from all three, and so does a raw `mc.hypixel.net:25565` stream: they refuse this
network's egress on every port, not port 80 specifically. The fallback is kept because the class it
covers is real (a relay that proxies 25565 only is useless to a browser and perfect for this
client), and `test/relays-signin.test.mjs` drives it: refused HTTP plus a status reply is usable,
neither is not, a reply that is not JSON is not, and the handshake names the host and port 25565.

### The probe runs 8 relays at a time (2026-12-04)

A 53-entry list turned the pre-flight into a burst: one probe per relay, each opening a traffic and a
sign-in stream, so ~106 sockets at once. That figure came from Node on the player's machine, and a
phone or a metered link pays it before the game has downloaded anything. `LIST` is now drained
through a pool of `PROBE_LIMIT = 8` relays: as each probe settles the next entry starts, so a full
sweep still tests every relay and `probeAll()` still reports all 53.

The launch path did not change shape. `probeBest()` still resolves on the first relay that can carry
the session plus the 500 ms grace for a faster neighbour, then calls the pool's `stop()`, so the rest
of `LIST` is never opened. The hidden half of the cost went down with it: sockets that used to be
left in flight while the game loaded are no longer opened at all.

Measured here in Node on 2026-12-04 with the page's own module, over the live network, counting a
socket from its construction until the page closes it:

| run | peak relays probed at once | peak sockets | result |
| --- | --- | --- | --- |
| `probeBest(3000, 500, false)` | 8 | 16 | `wss://myproxy-zeta.vercel.app/wisp/` in 863 ms (211 ms answer + grace) |
| `probeAll(4000)` | 10 | 18 | 53 of 53 reported in 7.5 s, 48 carried traffic |

The two extra sockets in the sweep are relays whose socket was still connecting when their probe gave
up: closing a connecting socket logs a browser warning, so the probe lets it open and close itself.
They belong to the relay being probed, not to a ninth relay being started.

**The same thing in a browser.** The Node figures are one machine and one WebSocket implementation,
so the pool was also measured in Chromium against copies of the page's own scripts, with a counter
wrapped around `window.WebSocket` (a socket counts from its construction until the page closes it)
and its record beaconed when the tab leaves for the game. `HEAD` (the pool) and `12d17ee` (the code
before it, all 53 probes at once) were served from `127.0.0.1:8792` and seeded through a saved relay
that cannot resolve (`wss://no-such-relay.invalid/wisp/`), so the launch falls through to the sweep;
handoff is from the counter's script start to the tab leaving for `play.html`.

| build | sweep peak | handoff, three cold launches | sockets still open at handoff |
| --- | --- | --- | --- |
| `HEAD`, pool of 8 | 8 relays, 16 sockets | 1581, 1739, 1954 ms (median 1739) | 9-10 |
| `12d17ee`, all at once | 53 relays, 106 sockets | 1575, 1706, 1761 ms (median 1706) | 90-92 |

The browser agrees with Node on the size of the burst: 8 relays and 16 sockets either way. The wait
before the game is unchanged within noise - the medians differ by 33 ms (2%) and the ranges overlap -
while the sockets left in the air behind the tab drop from ~90 to ~10. A healthy launch (no saved
relay, the default probed) is one relay and 2 sockets on both builds, 745 and 762 ms against 771 ms,
which is the path most visitors take.

`probeAll()`'s deadline is now per wave (`11 s x ceil(53 / 8)`) instead of per list, because one
wave's budget would cut the tail off a sweep and report fewer relays than the list holds; it is
cleared when the sweep finishes, so a probe run exits as soon as the last relay answers.
`test/relays-signin.test.mjs` pins both halves: `probeBest()` opens at most `2 x PROBE_LIMIT` sockets
and starts no further relay after it answers, and `probeAll()` still returns one verdict per relay.

**Moved to `7x0pkhvh21mi0001.nightwisp.me.cdn.cloudflare.net` on 2026-11-29.** Measured from the
player's machine: `tools/probe-relay.mjs` carried a stream in **955 ms** (exit 0), a captured
ClientHello replayed through it got a **ServerHello** from `sessionserver.mojang.com`,
`login.microsoftonline.com` and `user.auth.xboxlive.com`, and the launcher's own reach test answered
`example.com:80` in **533 ms**. The previous default (`truffled.lol`) still worked but failed the
Xbox Live hop with `tls handshake eof`, which is what kept the sign-in from completing.

### Why the sign-in stops at the Xbox Live hop (2026-11-29)

The chain's first hop, a POST to `user.auth.xboxlive.com/user/authenticate`, fails inside the
client with `tls handshake eof` — the same wrapper for every relay — while the same relay carries
the request from Node. Measured on the player's machine:

- `tools/probe-relay.mjs`, and a full `tls.connect` plus `GET` through the relay, reach
  `user.auth.xboxlive.com`, `xsts.auth.xboxlive.com` and `api.minecraftservices.com` (TLS 1.3,
  HTTP 400 / 204 as expected). The relay and its egress are fine.
- A raw `WebSocket` in the page, carrying the bytes the client sends, is answered too, so the
  browser's side of the transport is fine.
- Replaying the client's own ClientHello (269 bytes, one x25519 key share, TLS 1.3 offered) into
  that host returns a 99-byte ServerHello whose random is `cf21ad74…8339c`: a HelloRetryRequest.
  The edge wants a group other than the one offered.
- `xsts.auth.xboxlive.com` sends the same retry request and the client completes it (400 or 200 in
  about 100 ms), so the retry path itself works; this one edge does not survive it.
  `sessionserver.mojang.com` fails the same way, which is what will reject a join even once an
  account exists.

Nothing in the launcher or in the relay list can change this: it is the wasm TLS client and one
edge, not the relay. Fixing it needs a newer client bundle, not another relay. The account store is
untouched by the investigation, and a token obtained through the device-code flow is kept in
`wispcraft_resume_ms` so a fixed client can finish the chain without a second approval.

**Moved off `us-east.wisp.q13x.com` on 2026-11-18.** That relay stopped carrying traffic for
everyone at once, not just for one network: the scheduled `relay.yml` run failed with
`DOWN 922 ms  wss://us-east.wisp.q13x.com/` on GitHub's westus2 runner while 18 of the 22 relays
the list held then passed, and the same run had passed nine hours earlier. It is also the only relay seen to refuse a
TLS stream to `login.microsoftonline.com` outright: the client's sign-in through it dies with
`hyper ... tls handshake eof` and never issues a device code, while the same client, freshly loaded
with the account store emptied, shows a code within 12-18 s through `linuxontab-net`, `truffled.lol`
and `anura.pro`. `linuxontab-net.fly.dev` was the fastest survivor of that sweep (336 ms proxied on
the runner) and completes the Microsoft handshake, so it is the new default.

An earlier version of the TLS probe described below claimed that *only* `linuxontab-net` could
handshake, which was wrong. It built the ClientHello by hand and waited for a CONTINUE on the new
stream: Microsoft rejects the hand-built hello (the direct control died with `ECONNRESET`), and
several relays never send that CONTINUE, so healthy relays looked dead and the one that sends it did
not. The probe now replays a ClientHello captured from a real TLS stack and queues it immediately
after CONNECT. That reproduces the client exactly: ServerHello through every relay that can sign in,
`closed` through `us-east`.

The table below is the original 2026-11-17 measurement that made `us-east` the default in the first
place; five handshake probes each, then a real HTTP request through `@mercuryworkshop/wisp-js`, then
a Minecraft status ping to Hypixel over the same stream.

| relay | handshake | proxied HTTP | Hypixel ping |
| --- | --- | --- | --- |
| us-east.wisp.q13x.com | 5/5, 91-475 ms | 218 ms | 172 ms |
| bare-server.fly.dev | 3/5, 1398-2657 ms | 220 ms | 200 ms |
| truffled.lol | 5/5, 149-906 ms | 309 ms | — |
| fern.best | 2/5, 1295-1745 ms | 312 ms | — |
| anura.pro | 5/5, 323-1878 ms | 564 ms | 704 ms |
| wisp.mercurywork.shop | 3/5, 1689-2655 ms | 858 ms | — |

The upstream default was `anura.pro`, a shared general-purpose proxy: it answered the handshake every
time but was 3-4× slower end to end, with handshakes swinging from 0.3 s to 1.9 s. That is the
"sometimes does not work" report. The pre-flight used to stop at the WebSocket handshake, so it passed
on exactly that relay; it now requires a reply from a proxied stream, which is the difference between
"accepts connections" and "carries traffic".

### How the pre-flight works

`WispRelays.probe()` opens the relay with no subprotocol and waits for the greeting — a CONTINUE
for stream 0, which the spec requires before the client may send anything. Both protocol versions use
the same `[type][streamID u32 LE][payload]` layout (little-endian) and differ only in the INFO
handshake, so there is no version branch: a missing greeting is a failure, not something to guess
around. The probe then CONNECTs stream 1 to `example.com:80`, sends
`GET / HTTP/1.1 … Connection: close`, and reports success only when the first DATA packet starts with
`HTTP/`. A relay that accepts the socket and then stalls fails within the probe timeout instead of
after launch.

**The page** tests the saved relay once, then hands the tab to `play.html`; only when that test
fails does it ask the list for one relay that can carry the session and save it. There is no launcher
screen and no relay list in front of the game: `index.html` is one self-contained file (relay module
inlined between the `<relay-probe>` markers) that shows a black boot screen while it probes and then
`location.replace()`s into the game, so the pre-flight costs a few hundred milliseconds on a healthy
relay. Choosing a different relay by hand is **Wisp Settings → Wisp Server** in game, and the list
below is the fallback when the saved one stops working.

That fallback does not wait for the whole list. `probeBest()` returns as soon as a relay that can
carry the session has answered and a 500 ms grace for a faster neighbour has passed, so a dead saved
relay costs ~1.4 s measured instead of the ~6.7 s the full sweep took. It also probes no more than
eight relays at once ("The probe runs 8 relays at a time" below). A pass is remembered for 10
minutes (`localStorage.wispcraft_relay_check`, keyed to the relay in use), so a relaunch goes
straight through; a fresh browser, a relay the player just changed, or a verdict older than 10
minutes gets the full test, and a failed test clears the verdict instead of leaving a stale pass
behind. `test/launch.test.mjs` runs the page's controller in a vm and pins that down, and
`test/relays-signin.test.mjs` covers `probeBest()` itself.

**The game page is not fetched while the relay is tested.** That was tried and measured, and it
cannot work on this host: Chrome does not keep a 43.5 MB document - two `fetch()`es of `play.html`
both crossed the wire in full, and a `<link rel=prefetch>` was not adopted by the following
navigation - while `sounds.epk` (25.9 MB) and `wispcraft.js` came from the disk cache on their
second request. A parallel fetch of `play.html` is therefore discarded when the tab navigates, which
doubles the first load (86.99 MB instead of 43.49 MB) and does not move the moment the game starts
downloading. Cutting the wait itself is what works: the early-resolving search above.
The traffic target is deliberately a plain HTTP host: Wisp is protocol-agnostic, so a reply proves the
whole path (socket → stream → relay egress → data back) without TLS or a Minecraft handshake.

That test alone cannot see the failure that hurts most, because it says nothing about whether the
relay can reach Microsoft. Every probe therefore also opens a second stream, `probeSignIn()`: CONNECT
to `login.microsoftonline.com:443`, queue a fixed 269-byte TLS 1.2 ClientHello straight away, and pass
only when the reply starts with a **ServerHello** record (content type 22, handshake type 2). Any
bytes are not enough: a TLS alert also proves a record crossed in both directions, but it means
Microsoft refused the connection, so counting it would paint a relay green that cannot sign anyone
in. An alert, plain text or a malformed record header fails the test as soon as it arrives, and a
record split across DATA packets is accumulated until it can be classified. The hello is a captured
constant, not something built in JS (a hand-built one is rejected), and it carries the SNI, so the
same bytes work through every relay; `test/relays-signin.test.mjs` parses it and asserts the record
lengths and the `login.microsoftonline.com` server name, so the constant cannot rot unnoticed.

A failed handshake is retried once (with a shorter 3 s budget) before the relay is labelled
*sign-in fails*: a single reset mid-handshake is not evidence that the relay cannot sign anyone in,
and a wrong demotion hides a working relay from every signed-out player. The retry only runs when
the relay carried the traffic test, so a relay that cannot proxy at all is still tested once, and
`probeAll()`'s fallback deadline is long enough to wait for it instead of dropping the relay. `probe()` reports `ok`
(carried the test request) and `signin` (completed the sign-in handshake) separately: a relay that
fails `signin` can still play, but it strands anyone who is not signed in yet. The page therefore
prefers `signin` relays while the browser has no saved account, and the sweep labels them; the relay
picked is what the game boots with. `us-east.wisp.q13x.com` is the case this exists for: its sign-in
stream closed while its plain-HTTP test still answered on some sweeps.

That handshake retry has not been observed rescuing anything yet, and the sweeps say why: across
three consecutive relay sweeps and 88 direct probes, every relay that carried traffic also
completed the sign-in handshake on its first attempt, so the second handshake never ran at all. A
*sign-in fails* label is therefore rare in practice; when it appeared earlier it came from a moment
when the relay was failing everything, not from a repeatable handshake failure.

A failed traffic test is retried once too (3 s), for the same reason in the other direction. Those
three sweeps returned 15, 13 and 16 of the 22 relays the list held then carrying traffic, and the failing set changed every
time: `zodiac.icu`, `api.hfhj.links.gointospace.app`, `orbitweb.org`, `motor-cycle-part.org`,
`dkwmkvruzebnqlmvwzhy.supabase.co`, `civil.quartinal.me`, `studyworkandmore.uk`,
`xh4r26…ddnsfree.com` and `invisiproxy.com` each failed one sweep and passed another. Repeating the
probe four times per relay in one process showed the difference between noise and death: only
`us-east.wisp.q13x.com`, `speedster.heavengtwashere.workers.dev` and `wisp.anjomous.workers.dev`
opened two traffic CONNECTs every time and still failed, while every other relay answered on the
first. One timeout is therefore noise, and `probeAll()`'s fallback deadline (11 s per wave of
`PROBE_LIMIT` relays) clears both retries. `test/relays-signin.test.mjs` covers the retry: a silent first attempt that answers on the
retry carries traffic, two silent attempts still grow the label *cannot proxy*, and a first-attempt
success is never retried.

To refresh: probe from a browser (the page runs both tests on every launch), update `DEFAULT` in
`index.html`, then run `node tools/patch-wispcraft.mjs` so the bundle follows.

Note this is only the last-resort fallback: in normal use the page's pre-flight writes the chosen
relay into `localStorage`, and the in-game override is **Wisp Settings → Wisp Server**.
The launcher default and the bundle fallback both come from `DEFAULT` in `index.html`, which is the one
place to change. `play.html` holds one copy of its own: the last-resort relay in `relayInUse()`, used only
when nothing is stored and the bundle has not published its URL. It is kept equal to that `DEFAULT` by
hand, because the page cannot read `index.html` at run time.

## Server directory (`index.html`, `?servers=1`)

The one thing the HBW / Lunamix launcher (`skiingbeast2025/lunamix-eaglercraft`) had that this page
did not is a list of servers in front of the game: theirs shows cards with the address on screen and
a **Copy IP** button, and launches a client from them. `index.html?servers=1` is the same idea for
our launcher, aimed at Java servers and the relay:

- a picker with a custom address field, five known Java networks, **Copy IP** per entry and a
  **Play without a server** escape hatch;
- picking one resolves the SRV record over DNS-over-HTTPS and writes the row into the client's own
  `servers.dat`, then hands the tab to a plain `play.html`. The row names the host the relay can
  actually dial (`blocksmc.com` → `ccc.blocksmc.com`): a bare SRV-only domain otherwise times out at
  the relay with code 1006;
- the pick is remembered in `localStorage.wispcraft_pinned_java`, so later launches write the same
  row without asking again.

A pick now lands in Multiplayer **and joins from there**. The client's own `servers.dat` still wins
over anything the page passes in `eaglercraftXOpts.servers`, so `index.html` writes the row into
that file before handing the tab over — as the **Wisp** entry the client's own Add Server dialog writes, which
is the only row shape that reaches a Java server (see *The picked server as a row* below). Verified
end to end: `index.html?servers=1` → **Play** on BlocksMC → `[wispcraft] blocksmc.com added to your
server list as a Wisp entry for ccc.blocksmc.com:25565` → Multiplayer lists `blocksmc.com` with a
live BlocksMC status (236/10000 and its MOTD) → **Join Server** → in world.

The launcher hand-off stays instant when there is nothing to report: only `?servers=1` holds the
tab, and a launch with a row to add holds it for about a second and a half so the note can be read.
That is why the picker is a URL and not the default screen — the page has no game to show while a
player picks.

### Two more servers, measured through a relay (2026-12-06)

The directory grew from five networks to seven. Both new entries were checked the way the
heading above describes - a 1.8 status handshake sent through a wisp relay (`anura.pro`), the SRV
record resolved first, the JSON parsed - not taken from a list:

| host | SRV | answer through the relay |
| --- | --- | --- |
| `originrealms.com` | `play.originrealms.com:25565` | protocol 47, ~145 players |
| `manacube.com` | `donutshield` host, 25565 (`play.manacube.com` also answers directly) | protocol 47, ~1085 players |

`pika-network.net` was tried and refused: the relay closes the stream after the CONNECT, on the SRV
target as well as the bare domain, so it is not in the list. The notes say nothing about accounts
because a status reply does not; a server that turns out to need a signed-in Microsoft account is
the same case as Hypixel and CubeCraft, which carry that note already.

`tools/walk-picker.mjs --check` still holds the contract these rows live in (the first row is
BlocksMC, every row carries a name, host and note), and nothing in the picker changed.

### Each row says whether it answers (2026-12-06)

A note is written once and cannot tell a server that moved from one that is down today, or a relay
that is refusing it this afternoon from one that is not. Every row in `?servers=1` now carries a
state of its own, measured when the picker opens: a 1.8 status handshake sent to that row through
the relay this launch will use, one handshake per row, in order.

- **One request per row, sequential.** A handshake is two small frames, but seven sockets at once
  would cost the relay more than the answers are worth, so the rows are asked one after another with
  a 120 ms gap. Each row's socket is opened once and closed on the answer; there is no retry, because
  the row reports what happened, it does not judge the relay.
- **The row's own address.** The SRV record is resolved first (the same cached DoH lookup the launch
  uses), so `originrealms.com` is asked as `play.originrealms.com:25565` - the address a player would
  reach - rather than as the bare apex the relay cannot dial.
- **What the chip says.** `answers · 1,223 online · 377 ms` for a reply with protocol 47;
  `answered, not 1.8` in amber, not the green a working row gets, when the relay carried a status but
  the server named another protocol (the
  number and version name are in the tooltip), and `no answer` for a closed stream or a timeout. A
  reply that will not parse is still an answer and shows its latency, because the relay did carry it;
  before that, a reply carrying raw control characters - which are illegal inside a JSON string, and
  one server puts them in its MOTD - is re-parsed with them replaced, and that is what lets
  CubeCraft's own status name its protocol at all.

The code is the same handshake the relay fallback already sends, generalised: `statusRequestFor(host,
port)` and `probeServer(url, host, port, timeout)` in the relay module, with `readStatus()` matching
braces outside strings so a reply split across DATA frames is waited out instead of misread.
`probeMinecraft()` is now a two-line wrapper over `probeServer`.

One run of the shipped page (`?servers=1`, Chrome, through the stored relay
`wss://7x0pkhvh21mi0001.nightwisp.me.cdn.cloudflare.net/wisp/`):

| row | chip |
| --- | --- |
| BlocksMC | answers · 410 online · 1155 ms |
| Minemen Club | answers · 4,178 online · 566 ms |
| Hypixel | answers · 30,400 online · 596 ms |
| CubeCraft | answered, not 1.8 (protocol 340) |
| 2b2t | answers · 1,223 online · 813 ms |
| Origin Realms | answers · 151 online · 433 ms |
| ManaCube | answers · 1,216 online · 900 ms |

Nine sockets were opened for that page load: two are the launcher's own pre-flight (traffic and
sign-in on one relay), seven are one per row. CubeCraft is the one row that answers without speaking
1.8 - its status names protocol 340, so the chip says so instead of claiming the row works.

`test/relays-signin.test.mjs` holds the probe to its shape: the CONNECT carries the row's own host
and port, the handshake is packet id 0 / protocol 47 with that address, one CONNECT and one
handshake are sent (no second request), a reply split over two DATA frames is read once it is whole,
an unparseable reply still counts as an answer, and a relay that closes the stream reports none.

### CubeCraft is listed, and cannot be joined (2026-12-06)

Its chip read `answered, not 1.8` while its note said only that it needs a signed-in Microsoft
account, which read as joinable. It is not joinable, for any account: this client speaks 1.8.8
(protocol 47) and CubeCraft's own status advertises `We support: 1.20-1.21` with protocol 340, while
its support pages (updated 2026-08-17) require Java 1.21.8 and above.

A login handshake was sent through two relays to measure it directly: CubeCraft closed the stream
without a packet for protocol 47, 763 and 767 alike, while the same 1.8 login to Hypixel came back
with an encryption request. The close is CubeCraft's own gate on this path - it says nothing about
versions - so the version verdict here is the operator's advertised one, not a login test.

The row now uses the address the operator documents, `play.cubecraft.net` (it answers directly, with
no SRV record), and its note says `Java 1.21.8+ only - this client cannot join`. The chip still
measures the row live; it is how the mismatch was noticed.

Its **Play** button is disabled and reads *Cannot join*: the row keeps its place, because the note is
the useful part - what the network is, and what it needs - but a button that writes a row this client
cannot join is worse than no button, and the click is guarded as well as the button. **Copy IP** stays
enabled: the address is the right one for a Java client. The row is marked in the directory itself
(`joinable: false`), so the picker does not keep a second list of which rows work.

### Different connections get different budgets (2026-12-07)

Everything above was measured on a fast home link, and assumed it. Three parts of the launch were
tuned for a ~30 ms round trip, and on a link that is not that, they failed in ways the player cannot
see: a healthy relay read as dead, an SRV-only server written as an address nothing answers, a wave
of sockets on a link that pays for them.

- **Budgets scale with the link.** A probe is not one round trip - socket handshake, wisp greeting,
  CONNECT, upstream connect, request - so a 300-600 ms link (satellite, congested mobile, hotel
  Wi-Fi) spends longer than the fixed 3.5 s budget on a chain a 30 ms link finishes in about 300 ms,
  and the relay was reported dead on every launch: the one outcome a slow link cannot afford, since
  the sweep that follows is slower still. Every probe timeout now goes through `timeBudget()`: below
  100 ms nothing changes, above it the budget scales with `navigator.connection.rtt` up to three
  times, capped at 15 s. Chromium and Android report that estimate; Firefox and Safari report
  nothing, so there the budgets stay exactly as measured. `probeAll()` and `probeBest()` scale their
  own deadlines with it, so a longer probe is still cleared by the backstop instead of being cut off.
- **Metered links open fewer sockets.** `saveData`, `slow-2g` and `2g` drop the probe wave from
  `PROBE_LIMIT` (8 relays, two sockets each) to 3 - six sockets rather than sixteen before the game
  has downloaded a byte. 3G, 4G and Wi-Fi keep the measured eight. `probeLimit` still reports the
  fast link's number, so the socket ceilings in the tests are unchanged.
- **SRV survives a blocked resolver.** `_minecraft._tcp` was asked of Cloudflare and Google only, so
  a network that blocks either - schools, carriers, and some countries block a DoH endpoint by name -
  cost the record, and an SRV-only server (`minemen.club`, `originrealms.com`) was then written as the
  bare apex the relay cannot dial. Both copies of the lookup (`index.html` for the launch and the row
  picker, `play.html`'s shell for a join at game time) now ask Cloudflare, Google, AdGuard and
  NextDNS in turn - all four answer the same JSON shape, checked 2026-12-07 and kept in step because
  both copies live in this tree - and each answer is bounded: 600 ms at most for one provider, 2 s
  for the whole lookup, and each provider takes an equal share of what is left (500 ms when all four
  hang, more when an earlier one fails at once). Those numbers are set by the callers, not by the
  network. The launcher hands the tab over 3 s after a pick (`installRow`'s race) and the page's join
  hook releases its CONNECT after 2.5 s, so a lookup that outlived either cap could never help: with
  the first cut (2.5 s per provider, 4 s in total) the third and fourth providers were unreachable
  by construction and only the first two could ever answer. All four now fit inside the smaller cap,
  against 0.10-0.24 s measured per provider on 2026-12-07. A resolver that accepts the request and
  then never replies is the old worst case, because `fetch` has no timeout of its own.

`test/play-srv-hook.test.mjs` pins this: it reads both copies of the lookup, requires the same pair
in each, finds the hand-over and the hook's release in the code, and fails if the total stops fitting
inside either - or if a provider's slice drops below a usable 250 ms.
`
## The picked server as a row (`index.html`, `servers.dat`)

Three ways to hand the client a Java server were measured on a local build, and only the third joins:

- `connectionMode: eaglerx` with `ip: wss://<host>` **shows** in Multiplayer, but the client dials it
  as a direct EaglerX WebSocket (*Could not connect to direct EaglerX WebSocket*) and the page's
  socket proxy never sees the dial, so no `wss://` row can be routed through the relay;
- `ip: java://<host>:<port>` is dialled as `ws://java//<host>:<port>` by the same connector, again
  without the proxy (`net::ERR_NAME_NOT_RESOLVED` for host `java`) — a java address in this file
  does not mean what it means in `eaglercraftXOpts.servers`;
- `connectionMode: wisp` with `ip: eagler-wisp:<percent-encoded wisp relay>?target=<host>:<port>` is
  what the client's own **Add Server → Wisp** writes. The client dials the relay itself, the relay
  opens the Java connection, and that row pings and joins with nothing from the page at all.

The row is written in that third shape. The target is the host the SRV record points at: with the
typed `blocksmc.com` the relay answers *Wisp destination host could not be reached (code 1006)*,
which is the same failure the launcher's pre-boot SRV lookup exists to avoid. The relay comes from
`WispRelays.current()`, so a player who switched relays keeps their row on the relay they chose.

Writing the file is guarded rather than trusted. `servers.dat` is parsed into NBT tags and
serialized again, and the result must equal the file byte for byte before anything is appended: a
file this reader does not reproduce exactly (a future format, a damaged file, a different storage
shape) is left untouched, and the note says the row was not added and gives the `host:port` to paste
into **Direct Connection → Wisp**. The reader carries only the four tags such a list is made of -
compound, list, string and byte - so a file holding anything else takes the same *not added* path
instead of being rewritten by a reader that has not proved it understands it. A server the list already has is never duplicated: an entry that
names it in an older mode (`wss://`, `java://`, or the typed name before the SRV target was known) is
switched to the Wisp shape, keeping the player's name, hidden flag and icon; an entry that is
already that Wisp row just reports itself.

The writer lives in `index.html`, between the `<server-list>` markers, and runs before
`location.replace("play.html")`. That is the whole point of the move: this branch ships `play.html`
as the *output* of a build, so a writer edited into it is dropped by the next rebuild — it used to be
six anchored patches in `tools/build-single-file.mjs`, and both are gone, so the generated page needs
no patch at all. The launcher reuses the client page's SRV cache (`wispcraft_srv_cache`, same shape
and six-hour TTL) and the same database guards, so the answer and the file it writes are the ones the
client is about to read. `test/servers-dat.test.mjs` cuts the block out of the launcher and drives it
against files shaped like the client's own: exact round trip, one row added with the client's rows
byte-identical beside it, an older row switched instead of duplicated, and a file that does not round
trip left alone. `tools/walk-picker.mjs` is the browser half of that proof: on a fresh profile it
boots the client until its filesystem exists, clicks **Play** on BlocksMC, checks the note and the row
it finds by reading `servers.dat` back out of the client's database, then drives Multiplayer -> row ->
Join and saves a frame for each step (the canvas menus cannot be asserted, so those frames are for
eyes). Its `--check` mode is what CI runs: the picker's elements, the four notes, the Wisp row shape
and the one database both pages use, so a launcher edit that would strand the walk fails a push
instead of being noticed months later.

## The launcher inside `play.html` (`?servers=1`)

`play.html` is the whole client: the built bundle, both payloads, and the launcher above. Opened
with no query it boots straight into the game; `play.html?servers=1` shows the same picker as
`index.html`, writes the picked row, and then starts the client **in that document** instead of
loading a second page.

The launcher is still authored in `index.html` - between the `<picker>`, `<picker-style>`, `<relay-probe>`
and `<server-list>` markers - and `tools/build-single-file.mjs` lifts it into the page, so there is
one copy of the picker, its styles and the writer, and a launcher fix needs no second edit. The build
also holds the client's shell module as text (`<script type="text/plain" id="eagler-single-file-start">`)
and inserts it only when the launcher hands over, which `handoff()` does through
`window.__eaglerSingleFileHandoff` when that exists. The order matters twice over: the row has to be
in `servers.dat` before the client reads that list, and the client's own splash and Wispcraft panels
already sit at `z-index` 2147483646/7, so a picker pinned under them would be unclickable. Holding
the start settles both, and costs what the two-page build already pays by loading `play.html` after
the write.

The picker is a `<dialog>` opened with `showModal()` - and closed when the launcher clears its `on`
class, or on hand-off - because the top layer is the only place above those client panels. Its last
note is copied onto the splash, since the panel is gone by then. Verified in Chrome from a fresh
profile: `play.html?servers=1` -> picker over the splash -> **Play** on BlocksMC -> note -> client
boots -> Multiplayer lists `ccc.blocksmc.com` (475/10000, live BlocksMC MOTD) -> **Join Server** ->
in world; a plain `play.html` still boots directly.

### The splash cannot hang on the worker images

The shell compiles three wasm images: the client (`classes.wasm`) and the two worker images
(`mesh-worker.wasm`, `server-worker.wasm`). Only the first is needed to reach the title screen, but
the shell used to `await Promise.all([...])` on the worker pair before calling `main([])` - so a
worker compile that never settled left the page on `#loading_screen` for ever: no canvas, no worker,
no error, and nothing on screen naming the step. It no longer waits for them at all: the client
starts, and the images are published to `window.__eaglerMeshWasmModule` /
`window.__eaglerServerWasmModule` when they land (the client reads those globals when it spawns a
worker, long after the title screen), so the start depends on neither a timer nor that compile. The
splash names the stage now (`Compiling the client…`, `Starting the client…`), and an image that
never arrives is logged as `W:[shell] worker Wasm unavailable (...)`.

Reproduced and re-checked in Chrome by making `fetch` never settle for those two names: before the
change the log stopped at `L:[shell] wasm compileStreaming path OK` with no canvas; after it, the
client reaches its title screen with the same two fetches still hanging.

The same pane showed the other half of the stall: a hidden or occluded tab clamps `setTimeout` to
roughly a minute. Measured there, `setTimeout(250)` had still not fired after ten seconds - and the
boot path was made of those ticks: one base64 line per payload chunk, a paint before Java starts,
then a poll for the first frame. So even a healthy client could sit on the splash for minutes with
no canvas and no worker. Payload chunks and the start of Java now yield through a message task
(`window.__eaglerSoon`, a `MessageChannel`), which is not a timer and is not clamped, and the splash
is revealed by watching `window.__eaglerGameReady` - an accessor, so Java's own assignment hits it -
instead of polling for it.

## What is *not* in the bundle

These survive a `wispcraft.js` swap and need no re-patching:

- relay list, probing and pre-flight (`index.html`, one self-contained file — the module sits
  between the `<relay-probe>` markers so `tools/relay-source.mjs` can hand it to the tests);
- auto sign-in overlay: raises the Wispcraft panel above the loader, opens Settings, clicks
  *Add an account*, and reloads once when an account appears (`play.html`, head script);
- signed-in identity pinning (`play.html`, head script) - see below;
- EPK extraction, the disabled inline-asset path and the removed sounds payload (`play.html`).

A swapped bundle still has to be wired the same way in `play.html`: `./wispcraft.js` as a head
script **before** the inline payload scripts, with the auto sign-in script after it.

## Expired tokens (`play.html` head script)

The Minecraft access token this bundle obtains lives **24 hours**, and the bundle stores no refresh
token and never renews one. Nothing in the client notices, so a browser stays "signed in" for days
while every online-mode server rejects it - Hypixel answers *"you need a Microsoft authenticated
account"*, which reads like the Microsoft account is missing even though the name and skin are the
player's own.

`tokenFresh()` decodes the stored token's `exp` and the head script treats an expired one (or one
expiring within a minute) as **not signed in**: `signedIn()` now requires a usable token, so the boot
branch falls through to the sign-in panel, which opens itself and requests a device code exactly as
it does for a browser with no account. A token without an `exp` claim is trusted. `lastAccount()`
also prefers a valid entry for the same username, because signing in again adds a second entry for
the name and the expired one can still be last-used.

`index.html`'s relay pre-flight uses the same rule: an expired token does not count as an account,
so a signed-out-but-stale browser is given a relay that can complete the Microsoft handshake.
Verified on a local build: expired token → panel opens with a code, fresh token → no panel, no
account → panel opens; the client still boots to its menu behind the panel in every case.

## Java servers without the `java://` prefix (`play.html` head script)

Direct Connection offers only `wss://` and `ws://`; `java://` hides behind its **Wisp** mode button.
A real Java server typed in the other modes is therefore dialled as `wss://minemen.club`, which no
Minecraft server answers - the socket drops, and the client reports it in the same words a stale
token produces, which is why it reads as an auth problem.

`javaAddress()` recognises a known Java host (`hypixel.net`, `minemen.club`, `cubecraft.net`,
`2b2t.org`, subdomains included) with no path and no query, and `play.html?server=minemen.club`
turns it into `java://minemen.club` and says so: the player is told that entering the host and
picking **Wisp** is what routes it through the wisp relay.

The entry itself cannot be created for them. The client keeps its server list in its own filesystem
database (not localStorage, and not in the IndexedDB stores this page can see), and once it starts
its networking runs in a blob worker - the initiator stack of a connection attempt is an inline
script plus wasm frames, and the page's WebSocket proxy never sees it, so neither the launcher nor
the bundled `wispcraft.js` can rewrite the address as it is dialled. What the launcher *can* do is
state the one step that works, and for a shared link to open on it.

Verified: `_minecraft._tcp.minemen.club` is `geo.minemen.club:25565`, and a Minecraft status ping
through `wss://truffled.lol/wisp/` answers as Minemen Club (1200+ players), so the relay path itself
is sound; in Wisp mode the client opens the relay socket and no `wss://minemen.club` attempt at all.

## Signed-in identity pinning (`play.html` head script)

The client keeps the launch identity in two places, and both have to agree before it boots or a
generated `Guest_xxxxxx` shows up on screen:

- `_eaglercraftX.username` - base64 display name;
- `_eaglercraftX.p` - the client's serialized profile blob. Its `username` field is the bytes
  `08 00 08 "username" <u16 length> <text>`; the profile editor renders that field, and if the
  blob is missing the client invents a guest profile **in memory** (nothing is stored, so a
  storage-level pin cannot intercept it).

`installPin()` wraps `Storage.prototype.setItem` so no write can store a `Guest_` name into
`_eaglercraftX.username`, and `fixProfileBlob()` rewrites the `username` field of every stored
profile blob with a corrected length prefix. `seedAuthstore()` also lays down a complete profile
with `buildProfile()` when none exists, using the same bytes the client writes itself, so the
first boot of a signed-in account goes straight to the real name. `buildProfile()` is verified
byte-for-byte against a blob produced by the client.

Do not hand-write extra fields into the blob: the client silently **replaces** a profile it cannot
parse with a fresh guest profile, which is exactly the state this pinning exists to prevent.

### A reload the page cannot remember must not happen (2026-12-02)

The head script reloads the tab for three reasons: to show a skin the client read before the texture
arrived, to replace a guest name the engine wrote at boot, and to start the client once an account
appears. Each was guarded by a `sessionStorage` key, and a store that answers reads and throws on
writes — Safari in private mode, or any page opened from a downloaded file — was handled differently
at each site. The skin seed kept the guard write and its `location.reload()` in one `try`, so a throw
aborted it in the `catch`; the name fix caught the throw, set `done`, and skipped the reload too. Only
`reloadOnce()` read its guard in a `try` that swallowed the throw and then called `location.reload()`
outside it, so that one did reload on such a device — once per page load, because a signed-in boot
installs no sign-in watcher and the next load never reaches it. None of the three could refresh a tab
without end.

All three now go through `safeReload(reason)`: it refuses while a device code is on screen, it writes
the guard and **returns without reloading if that write throws**, and it counts every reload in a
ten-minute window (`wispcraft_reload_log`, at most six) so even a recorded reason cannot add up to a
storm. The guard is written only once the budget has room, so an attempt the budget refuses does not
spend its reason's one recorded try. A refused reload says why on the console, and in the panel's
status line when that is empty. `test/seed-and-blob.test.mjs` runs the head script against a read-only
session store (no reload), a spent budget (no reload, and the guard is left unwritten) and a log
older than the window (one reload).

### The boot line that says whether the page reloaded itself (2026-12-02)

"It just keeps refreshing" cannot be settled from memory: this page reloads itself for three recorded
reasons, and a browser that discards and reopens a tab reloads it too. `play.html` keeps one record,
`wispcraft_boot_log` (`{n, at, why}`), and counts every boot; `safeReload()` writes its reason into
`why` before reloading, and the next boot consumes it. The record goes to `localStorage`, then
`sessionStorage`, then a cookie, then the URL hash (`#wispcraft_boot=…`) — a page opened from a
downloaded file is `file://`, where the first three are refused and a hash survives the reload. A
store counts only if it hands the same text back, so a blocked cookie reports `this browser keeps no
count` instead of counting to one forever. When it has something to say, the line is drawn at the
bottom left, with the same text on `window.__wispcraftBoot` (`window.__wispcraftBootShown` says
whether it was drawn) and one `console.info`:

```
wispcraft boot 7 · previous boot 2s ago · last self-reload: skin
```

`last self-reload` is `skin`, `name`, `sign-in` or `none`. A count that climbs with `none` behind it
is not this code reloading the page, and `this browser keeps no count` means no store held the tally.
The line stays off the screen unless it has something to say: a recorded self-reload, a store that
could not keep the count, or a previous boot under two minutes ago (a reload storm - a player who
comes back later loads the page once and sees nothing). `test/seed-and-blob.test.mjs` covers a first
boot (counted, not drawn), a recorded reason, a recent reboot, a returning player ten minutes later,
both store fallbacks, and the `file://` case where `history.replaceState` throws and only the
`location.hash` writer is left.

### Full bright that works on servers (`play.html` head script)

The client is a compiled WebAssembly payload, so nothing in the page can edit its renderer. What the
page does instead is wrap `HTMLCanvasElement.prototype.getContext`: a `webgl`/`webgl2` context comes
back with `bufferSubData` and `bufferData` intercepted.

This client (Eaglercraft 26.3, `zeus/master`) does not upload its lightmap as a 16x16 texture. Its
lightmap is drawn by a fragment shader that reads a 23-float std140 uniform block named
`LightmapInfo` (`SkyFactor`, `BlockFactor`, `NightVisionFactor`, `DarknessScale`,
`BossOverlayWorldDarkeningFactor`, `BrightnessFactor`, `BlockLightTint`, `SkyLightColor`,
`AmbientColor`, `NightVisionColor`), 92 bytes in all. The client uploads that block every frame with
`bufferSubData` on a uniform buffer at byte offset 0, handed over as an `Int8Array` view over its
heap; the terrain then samples the lightmap texture that shader pass draws. Live probing in a world
showed the old hook (16x16 RGBA texture uploads on the lightmap texture, grey ramp three times)
never matched: the 16x16 uploads in the menu are static texture assets, each to its own new texture
and never repeated, and in a world the light level comes from this uniform block instead. That is
why full bright did nothing.

The hook now rewrites only an upload that starts at byte 0 of a uniform buffer and carries exactly
this 92-byte block with finite floats in its named fields (the std140 padding words 6, 7, 11, 15 and
19 are left as the client sent them: it writes stray values such as the viewport size there). Every
other upload - textures, vertex data, other uniform blocks - is passed through untouched, and the
caller's array is always left unchanged (the rewrite is a fresh copy). Brightness runs from 0 (the
client's own block, untouched) to 100 (a constant white ambient with the sky, block light, darkness
and overlay terms cleared), so the lightmap shader writes white; values between blend the shader
colour linearly from the vanilla lightmap toward white (`ambient * (1 - k) + k`, sky/block tints and
the darkening terms at `1 - k`, the light factors and gamma term unchanged). It is drawing only:
nothing is sent to the server and nothing is written into the world.

`window.__wispcraftFullBright` counts `hits` and `missed`, names the block as `proven` `"lightmap"`,
and keeps up to eight uploads as `[SkyFactor, BlockFactor, BrightnessFactor, strength]`. Off with
localStorage `wispcraft_fullbright = "0"`, `play.html?fullbright=0`, or
`window.__wispcraftFullBright.off()` live; the context is then handed back untouched.

Live check (local static server on 127.0.0.1:8790, headless Chrome 159 with SwiftShader, the same
Chrome profile, a singleplayer world created in the page, `/time set midnight`): with full bright
off the night frame measured mean luminance 10.37 (central region, 90th percentile 14; terrain band
12.52 / 20); on at 0% 10.32 / 14; on at 50% 14.94 / 36 (terrain 25.17 / 50); on at 100% 17.59 / 48
(terrain 32.44 / 67). `__wispcraftFullBright` showed `proven: "lightmap"` and a growing `hits`
count. The screenshots are local test output (not committed): `.tmp/proof/fullbright-night-off.png`,
`fullbright-night-on-0.png`, `fullbright-night-on-50.png`, `fullbright-night-on-100.png`.

### The Player Skin picker (`play.html` head script)

The picker lists the client's local presets (Developer Steve, Mooshroom, Tennis Alex, ...) plus the
custom skins stored in the profile blob. It is never fed from the Mojang profile, so a signed-in
player used to open the editor on a stock preset even though the client draws their real skin in
the world.

`seedAccountSkin()` puts the account's own skin into that picker. The blob's `skins` field is a
standard NBT list of compounds:

```
skins     09 "skins" <elemType 0a> <int32 count> <compound>...
compound  08 "name"  <u16 len> <text>
          07 "data"  <int32 16384> <16384 bytes: A,R,G,B - alpha first>
          01 "model" <0 classic | 1 slim>
```

written in that field order (the order the client itself writes), with `presetSkin` = -1 and
`customSkin` = the index of the entry. The pixels come from `skins[0].url` in the profile API and
are decoded through a canvas; canvas hands back R,G,B,A, so the channels are reordered to the ARGB
the client expects (a straight copy renders a blue skin red). The texture keeps its own scheme when
the page is http (a local server) and is forced to https on the https site, because the API hands
out http texture URLs and those would be mixed content there. A legacy 64x32 skin is completed to
64x64 first, using the same region copies and mirrored limbs as the client's own
`SkinConverter.convert64x32to64x64`, so old skins are not left out. The texture is fetched once and written straight into the blob; nothing else is kept. The client
also keeps the list when it saves the profile itself: a save through its own editor round-trips the
skin (its `model` byte followed the editor's choice) and re-serialises to the same bytes, so seeding
finds a profile that already has a skin, writes nothing, fetches nothing and does not reload. If the
client ever dropped the list, every boot would fetch and reload again, which is why that round-trip
is part of what the seeding depends on. `profileHasSkin()` reads the skins list's element type
(`0` = empty); testing the following count byte instead is a trap, because its high byte is `0` for
any count below 256, which makes a skinned profile look empty.

Tradeoffs, in order of importance:

- the profile now holds a **snapshot** of the pixels, so a skin changed on Mojang's side appears on
  a later boot (once the profile cache refreshes), not immediately;
- the first boot for a new skin reloads once, because the client reads the profile before the
  texture download can finish; the client keeps the list when it saves, so it does not repeat;
- legacy 64x32 skins are converted rather than skipped: the missing second half is built from the
  same region copies the client performs, so those accounts get their skin and the same limbs the
  client would have drawn;
- if the texture cannot be fetched (offline, blocked) nothing is written and the editor opens on a
  preset, exactly as before;
- seeding only runs while the profile has no skin entries at all, so any skin the player picks in
  the editor stays picked;
- it also changes what servers receive: the player now wears the custom skin instead of a preset,
  which is the intent for an account that owns that skin.

### A request the relay did not serve is retried (2026-11-29)

The page's `window.fetch` shim handed a CORS-blocked URL to the relay exactly once. Every handshake
that failed — an edge closing the connection, a mux that died mid-request — became a failed join or a
failed sign-in, even though the next attempt usually works: measured on the player's machine, one
`POST /session/minecraft/join` returned 403 (served) while the next two eof'd in under 200 ms each,
and `GET hasJoined` alternated the same way. Patch 17 retries the faults that prove the request was
not served (`tls handshake eof`, `MuxTaskEnded`, `Wispcraft relay timeout`, `UnexpectedEof`), bounded
at six attempts with the same body, so one bad handshake no longer ends a join.

### The worker could not see the account (2026-11-30)

Every online-mode join was refused with "Wispcraft account is not ready" while the page held a valid
session: `wispcraft.authstore` carried `yggToken` and `user`, and reading either during a join produced
no hit at all, which placed the check in the client's wasm worker. The worker's code asks
`globalThis.wispcraft.authstore.yggToken` for the token, and inside the worker that global never
existed. The constructor is now wrapped (patch 18): the worker's own bootstrap is read
synchronously and started behind a preamble that defines `self.wispcraft` and keeps it fed from the
page, and the worker's fetch retries a relay fault the way the page's shim does. After it, the same
join went from the account refusal to a real login start at the server.

### The worker retries transport faults only (2026-11-30)

Patch 18 gave the worker's fetch a retry that covered every rejection, so a real answer - a 404
profile, an XSTS refusal, a server that hung up because it did not like the login - was asked for
seven times before the caller saw it. The page's shim already retried only the faults that prove the
request was never served; patch 19 gives the worker the same list (`Wispcraft relay timeout`,
`MuxTaskEnded`, `Multiplexor task ended`, `tls handshake eof`, `UnexpectedEof`). An answer is now
delivered the first time it arrives.

### Where an online-mode login dies (2026-11-30)

Hypixel is the first online-mode server this client has been pointed at, and it fails in a way no
other server does: the connection reaches the server, gets an Encryption Request, and then ends
without a Minecraft message. A raw 1.8 probe (`.tmp/mc-login-probe.mjs`) that speaks the login and
dumps every packet shows the server side is healthy:

- direct to `mc.hypixel.net:25565`: `ENCRYPTION_REQUEST serverId=… key=162B token=4B` at 0.31 s,
  then EOF at 5.32 s;
- through the relay: the same request at 1.01 s, then the stream closes at 6.00 s.

Both runs never answer the request: Hypixel drops an unanswered login after about five seconds. The
relay therefore carries the login, and the 1024-bit key is not a problem either (WebCrypto imports
it: 1024 bits, `AQAB`). The client answers the request only after it has recorded the session at
Mojang, so the join POST is the step that decides the login - and through the same relay:

- `window.wispcraft.fetchViaRelay("https://sessionserver.mojang.com/session/minecraft/join")`
  rejects after 178-211 ms with
  `Hyper client: hyper_util::client::legacy::Error(Connect, Io(Custom { kind: UnexpectedEof, error: "tls handshake eof" }))`;
- the same relay fetch to `https://api.minecraftservices.com/minecraft/profile` answers **401 in
  625 ms**;
- a plain TLS client through the same relay reaches the join endpoint (**403** for a dummy token, in
  989 ms).

So the relay's egress is fine, the account is fine, and the client's bundled TLS stack cannot
complete a handshake with this one host. Player-visible, that is *"Failed to log in: Could not reach
Minecraft session authentication. Check the Wisp endpoint and reconnect."* (raised by the wasm
client, not by the page), or *"Relay WebSocket disconnected: closed normally without a server reason
(code 1000)"* when Hypixel's five-second close arrives first. A joined attempt now runs about
2 m 15 s before the client gives up.

Patch 19 gives the worker the same narrow list, so a transient relay drop no longer ends a login. A
retry of the relayed join was tried and removed again (patch 20: four attempts, 300 ms apart): its
worst case - five attempts, each with the 20 s deadline behind it - does not fit Hypixel's five-second
window, and every attempt failed anyway, because what fails is the handshake, not a drop.

### The join leaves through the browser's TLS (2026-11-30)

Patch 21 takes the join out of the bundle's epoxy client and puts it on the page's own `fetch`, which
speaks over Chrome's TLS stack. Measured against a local echo server, a `no-cors` POST whose body is
bytes carries **no `Content-Type` header at all**, so the request is a CORS simple request: sent
directly, no preflight, no origin check to fail. That is the only shape Mojang's endpoint accepts:

| request to `session/minecraft/join` | answer |
| --- | --- |
| `Content-Type: application/json`, JSON body | **403** for a dummy token - parsed, then rejected |
| no `Content-Type`, same JSON body | **403** - parsed the same way |
| `Content-Type: text/plain` | **500** |
| `OPTIONS` preflight (what a JSON header would need) | **405**, no `Access-Control-Allow-*` headers |

Chrome rewrites an explicit `application/json` header to `text/plain;charset=UTF-8` in `no-cors` mode,
which is the 500 row, so the patch sends the body as an encoded `Uint8Array` and sets no header. The
answer is opaque (`status 0`): the page cannot read Mojang's reply, and the client does not pretend
to - the join is confirmed by the server's own `hasJoined`, that is by the login completing, or it is
reported by the server as "Failed to verify username".

Run from a page in the client's browser, that call answers opaque in 65 ms while the same request in
`cors` mode fails at once (`Failed to fetch`), and the network log shows the POST reaching
`sessionserver.mojang.com` and being answered - `429` while these probes were hammering the endpoint,
which is the limit talking, not the handshake.

One fallback stays: if the browser refuses the request, the join goes through `LA` once, the same
relayed call as before. Nothing on the join path waits on a timer of its own, so the client answers
the Encryption Request as soon as the join is away instead of spending the server's login window.

Every join now says which transport carried it, in the launcher log:

```
[wispcraft] session join via the browser TLS: no-cors, no content-type, 148 byte body, reply opaque
[wispcraft] session join via the relay: the browser fetch failed (<reason>)
```

The second line is what a fallback looks like - it is never silent, and the reason is the browser's
own error. The login runs in the wasm worker, where `window.wispcraftNote` does not exist, so patch
18's preamble also gives the worker a `wispcraft.note` that posts the line to the page, and the
page's `Worker` wrapper writes what it posts into the launcher's log. The body is reported by size
only, never by content: it carries the access token.

### Checking the transport without logging in
The bundle is evaluated twice - once by the page, once by any worker the preamble is prepended to -
so every line ends with the copy that printed it: `(the page copy)` or `(the worker copy)`.

```js
await window.wispcraftJoinCheck()           // "page: ok, status 0" (the page's copy)
await window.wispcraftJoinCheck("worker")   // asks the copy the client's worker runs
await window.wispcraftJoinCheck("both")     // "page: ...\nworker: ..."
```

It works as soon as the page's script has run - no login, no boot, no server selected - because the
page's own copy of the bundle holds the helper. Measured on the built page: the page copy answers and
prints the line above; a worker spawned from the client's own worker bootstrap
(`window.__eaglerWasmServerWorkerBootstrapURL`, 9.48 MB, through the patched `Worker`) answers
`worker: the client has no join helper in this context`, and neither of the client's worker scripts
(that one, and the 19 KB TeaVM loader) contains `session/minecraft/join` at all. The join code lives
only in the page's copy, which is why the page's line is the one a real login prints.

The call runs `__joinProbe()` once: the real helper, the real endpoint, and a body Mojang can only refuse
(`accessToken:"probe"`, `serverId:"-1"`, an all-zero profile). Nothing is joined and no session is
recorded - the reply is a 403 (or a 429 if the endpoint is being hammered). The printed lines are the
one above plus whatever the answer was. The probe is published on the global of whichever context
holds the helper: the page's own copy answers `wispcraftJoinCheck` directly, and the worker's is
asked over `postMessage` (`__wispcraftJoinProbe` -> `__wispcraftJoinProbeDone`), so the check works
whichever side the login runs on - and which side answered is visible from whether the worker hop
was needed.

## Session join through the relay

`sessionserver.mojang.com/session/minecraft/join` sends no CORS headers, so a page cannot **read a
reply** from it, and every online-mode join died with *"Failed to log in: Could not reach Minecraft
session authentication."* Faking the 204 locally is not an option - the server calls `hasJoined` and
would answer "Failed to verify username" - so the request has to leave the page. (It can leave the
page without a readable reply: patch 21 sends it in `no-cors` mode over the browser's own TLS, which
is what the section above measures.)

The bundle already ships an epoxy client (`class NA`, wasm) that speaks HTTPS **through the wisp
relay**: `epoxyclient_fetch`, reached by every `LA(...)` call, which is how the Microsoft device-code
endpoint works from a page at all. `tools/patch-wispcraft.mjs` patch 3 publishes that client on the
launcher namespace:

```js
A.wispUrl = void 0;
A.fetchViaRelay = function (u, i) { return LA(u, i); };
```

and the head script's `window.fetch` shim hands `sessionserver.mojang.com/session/minecraft/*` to it.
The access token therefore travels browser -> wisp relay -> Mojang: no third-party proxy, no token in
a URL, nothing hosted for this.

**The join itself no longer takes this route** (patch 21, [above](#the-join-leaves-through-the-browsers-tls-2026-11-30)):
this client cannot complete a TLS handshake with `sessionserver.mojang.com` at all, so the join is
sent by the page's own fetch over Chrome's TLS. The relay path described here still carries the
sign-in chain and every other `fetchViaRelay` caller.

That export is **self-healing**: the epoxy client builds its wisp multiplexor once at boot, and when
the relay drops it every later request fails in about a millisecond with
`hyper_util::client::legacy::Error(Connect, Wisp(MuxTaskEnded))`. That is what turned a join which
had already reached Minemen's encryption request into "Could not reach Minecraft session
authentication". Patch 7 rebuilds the client exactly the way the settings UI does
(`<ready> = new Promise(...)`, `JA(wispUrl)`, `replace_stream_provider()`) and retries once:

```js
A.fetchViaRelay = async function (u, i) {
  try { return await LA(u, i) } catch (e) {
    var m = String((e && e.message) || e);
    if (/MuxTaskEnded|Multiplexor task ended/.test(m)) { await A.repairRelay(); return await LA(u, i) }
    throw e
  }
};
```

Two related facts recorded while chasing the same failure:

- `api.minecraftservices.com/minecraft/profile` is also CORS-blocked; the shim answers it from
  `wispcraft_profile_cache` (written during sign-in) instead of letting the client conclude the
  account is unusable ("Wispcraft account is not ready").
- Java hosts are SRV-only often enough that the bare domain is unusable: `_minecraft._tcp.minemen.club`
  -> `geo.minemen.club:25565`. `resolveSrv()` in the head script asks DNS-over-HTTPS (Cloudflare,
  falling back to Google), caches for six hours, and `addJavaServer`/`?server=` name the SRV target.

### Patch 9 must not touch HTTPS streams (2026-11-26)

Patch 9's join path - open the stream before dialling, wait for the first frame, probe the relay's
reach, gate the socket on the answer - was written for `java://` sockets but applied to **every**
wisp stream. HTTPS traffic (the epoxy client behind `LA`) was then opened before its CONNECT went out
and probed as if it were a game server on 25565, so the wasm's connected callback fired before
`connect_tcp`: the Microsoft device-code request, the Mojang session join and every other relayed
HTTPS call failed with `tls handshake eof` or hung. That is why a browser could appear signed in,
see a server's ping and MOTD (those go over the Java path, which patch 9 made work) and then never
reach the world - and why an expired token could not be replaced, since the sign-in request itself
died the same way.

`VI.start()` (the Java socket) now sets `__javaSocket = 1` on its stream and only that stream gets
the early open, the first-frame wait, the reach probe and the join notes; every other stream keeps
the original order, `__open()` after `__dial()`. The patch generator upgrades an already-patched
bundle in place (`__wispDialIntent` -> `__wispDialJava`), and patch 12 keeps the join notes on Java
streams only.

Measured on a local build through `wss://truffled.lol/wisp/` after the fix, from the bundle's own
client: `session/minecraft/hasJoined` -> **204 in 271 ms**, `api.minecraftservices.com/minecraft/profile`
-> **401 in 322 ms**, `session/minecraft/join` with a placeholder token -> **403 in 55 ms** (the
token is rejected, the request arrives), and the device-code endpoint -> **200 with a `user_code`**.
Before the fix the same calls ended in `tls handshake eof` or never answered.

A second failure sat behind that one: patch 7 healed only `fetchViaRelay`, the export the page's shim
calls. The sign-in panel calls the bundle's own relay fetch (`LA`) directly - once for the device code
and then in a loop for the token - so when the relay dropped the multiplexor the poll died with
`Wisp(MuxTaskEnded)` and the code a player had just approved was never exchanged. The panel showed
*An error occured: ... Multiplexor task ended* with the code still on screen. Worse, a request that
stalled while the game was still compiling never failed at all, so the poll waited on it forever.
`LA` now bounds every request at 20 s and retries once through a rebuilt multiplexor on a timeout,
`MuxTaskEnded`, or the `tls handshake eof` (hyper's `UnexpectedEof`) a dropped stream reports during
the handshake (patch 13), so the device-code call, the token poll, the join and every other relayed
call heal the same way the launcher's own fetch always did. Before that last pattern was included,
the retry never ran: the request died in about 40 ms with `tls handshake eof` while the very next
call through a rebuilt multiplexor succeeded.

### A deadline must not submit a join twice (2026-11-29)

The 20 s deadline above made that retry unconditional, and a timeout is not proof the request was
never delivered - it may have arrived with only the answer lost. Retrying every method could post
`session/minecraft/join` a second time, or ask Microsoft for a second device code while the first was
still on screen.

A retry now runs only when repeating the request cannot create anything:

- `GET`/`HEAD` after a deadline. The deadline error carries `__wispDeadline`, so it is told apart
  from a relay fault instead of being matched by message text;
- the device-code **poll** (`POST .../oauth2/v2.0/token` whose body carries
  `grant_type=...device_code`) - it re-sends the code Microsoft already issued, and it is the
  request that actually needs the retry, since a stall there used to kill the sign-in;
- any method when the failure came from a dropped multiplexor or a failed TLS handshake, because
  nothing was sent: `MuxTaskEnded`, `Multiplexor task ended`, `tls handshake eof`, `UnexpectedEof`.

Everything else - the device-code request itself, the join, a refresh-token grant - reports the
timeout to its caller and is never re-sent. `test/retry-safety.test.mjs` runs the bundle's own fetch
with a deadline it fires on demand, and pins the join, the code request, the poll, a GET and a
dropped handshake.

### One ladder for a relay that keeps dropping handshakes (2026-12-01)

The reported failure was the sign-in panel printing
`An error occured: Error: Hyper client: hyper_util::client::legacy::Error(Connect, Io(Custom { kind:
UnexpectedEof, error: "tls handshake eof" })) (client error (IO: ...))`. That is the relay dropping a
TLS stream during the handshake, which the same next attempt usually survives - the client just had
no path that survived it often enough, and it handed the transport's own words to the player.

Reading that path turned up a real defect. `async function LA(A,I)` names its first parameter `A`,
the same name as the bundle's export object, so the heal that patch 7 put inside it
(`await A.repairRelay()`) resolved to the *request URL*, threw a `TypeError` on `.repairRelay`, and
the surrounding `catch(_){}` swallowed it. **The relay fetch never rebuilt the multiplexor for any
caller**: the retry after a dropped handshake was re-sent over the same dead mux and died the same
way about 40 ms later, which is exactly the "happens too much" the player saw.

Patch 22:

- one classifier, `__relayFault`: hyper's Connect/`UnexpectedEof`/`tls handshake eof`,
  `MuxTaskEnded`, `Multiplexor task ended`, a relay timeout, a reset or closed socket. An `HTTP
  4xx/5xx` answer is never one, so a refusal is still reported at once;
- `LA` repairs through a module-scope `__relayRepair` - a name its own parameter cannot shadow -
  and tries twice with a 250 ms gap instead of once;
- the second repair may rotate: `repairRelay(true)` rebuilds, and when that rebuild fails the same
  way it asks `window.WispRelays.probeBest` for another relay (falling back to the next entry in the
  launcher's list, which `window.WispRelays` now exports as `LIST`), switches with `switchRelay`
  under an 8 s bound, and rebuilds on that one;
- **the rotation is for the session, not a choice the player made.** `switchRelay(url, sessionOnly)`
  no longer writes `wispcraft_wispurl` unless it is asked to, rotation passes `true`, and it dropped
  its own `WispRelays.set` call, so a moved session leaves the saved relay exactly as the player left
  it. If the rotated relay cannot carry the request either, repair switches the session back to the
  relay it started on (`home`) before it reports the failure, so the player is not parked on a   relay they never picked. That switch back is raced against an 8 s deadline, because a relay that
  never finishes must not turn a failed repair into a hung sign-in; when it does not complete, the
  repair says so in the panel ("the session could not be moved back to your relay"), logs one
  warning and records `__relayRestore = {ok:false, home, why}` instead of swallowing the failure in
  a `catch` that returns nothing. That sentence had to be built by `describeError` too, because the
  panels describe the error the request threw, not what repair returns — without it the failure was
  visible only in the console and on `__relayRestore`. And the 8 s wait is re-armed through a
  `MessageChannel` rather than one `setTimeout`: an occluded tab clamps timers and throttles chained
  ones to about once a minute, which would turn the deadline into a second hang, so each hop is a
  message task that resets the throttle while the clock is re-read, with the plain timer kept only as
  the fallback where no `MessageChannel` exists;
- `switchRelay` no longer strands the session on a relay it could not build: it used to put the new
  URL in `A.wispUrl` *before* the rebuild, so a relay that cannot be reached at all (or a wasm client
  whose provider closure was dropped) left the client dialling a relay it never built - and the next
  sign-in died with `websocket did not open`. It now rebuilds on the relay it came from and reports
  `{ok:false, restored:true}`;
- the Wisp Server field saved the typed URL *before* it tried to use it, so a relay that cannot be
  built left the player on it **and** left it stored - the next launch could not connect either. It
  now runs the same switch (rebuild, rollback, persist-on-success) and, when that fails, puts the
  working relay back in the box and says why;
- the account chain rotates the relay after its second failed rebuild;
- both panels call `describeError`: a sentence ("the relay kept failing this request (TLS handshake)
  after retrying on another relay - please try again") instead of the Rust error, and the Wisp
  Server field repairs once more before it reports anything.

`test/relay-stress.test.mjs` runs the bundle's own fetch under load: 120 concurrent requests whose
relay fails the first two attempts of every request all complete (360 attempts, 240 repairs); 40
requests against a relay that never works all reject after exactly three attempts each and none
hang; a 404 is sent once; a repair asked to rotate lands on the next relay in the list through a
session-only move, a repair without the flag never switches one, and a rotation that fails on the new
relay moves the session back to the player's relay without ever writing their saved choice.

## Joining a Java server without touching its entry

Three separate things had to line up, and each one was measured before it was believed:

1. **SRV before the relay dials** (patch 4). The bundle's `forward()` resolved `_minecraft._tcp.<host>`
   with a fetch through its own epoxy client, so a dead multiplexor silently downgraded the dial to
   the bare domain and the relay answered `Wisp destination connection timed out (code 1006)`. It now
   asks `window.wispcraftResolveSrv` first and keeps the upstream lookup as a fallback.
   That covers the sockets the bundle creates, but not the one a join actually uses. Measured in
   `play.html`, the client's wisp socket comes from its own reference to the native `WebSocket`:
   replacing `window.WebSocket` saw no socket at all during a join, while every frame still passes
   through `WebSocket.prototype.send`, and the bundle's `java://` stream class was never entered. So
   the page owns the same step for the real path - `send()` recognises the wisp CONNECT a join opens
   with (`01 [stream] [tcp] [port] "host"`), holds that one frame for the `_minecraft._tcp` answer,
   and puts the record's target on the wire before the frames queued behind it; a lookup that has not
   answered in 2.5 s releases the frame unchanged. Measured in the client: joining `minemen.club`
   logs `[wispcraft] srv minemen.club -> geo.minemen.club` and reaches Minemen's login stage, which
   then reports that the server requires a Microsoft-authenticated account. Two more servers confirm
   it is the record and not that one server: `blocksmc.com` -> `ccc.blocksmc.com` joins all the way
   into the world, and `pika-network.net` -> `pika-network_net.pika.host` reaches Pika's own login
   denial (its egress IP rule), both with the same one-line log note.

   Because the hook lives in the page - which is a rebuilt artifact - it is re-applied the same way
   the bundle patches are: `tools/patch-play-srv-hook.mjs` holds the hook text, inserts it after the
   `window.wispcraftNote` line, replaces an older copy, and `--check` fails if a rebuild dropped it
   or left a different version. `test/play-srv-hook.test.mjs` drives the shipped page's hook and also
   runs that `--check`, so a rebuild that loses the hook fails a test instead of a join.
2. **Transport** (patch 5, and the row below). Quick Play hands the host to the client as a plain
   address, and the client dials `wss://<host>` - an EaglerX socket no Java server answers
   ("connection dropped without a WebSocket close frame (code 1006)"). The game's networking runs in
   a wasm worker, so a page-level socket rewrite cannot move it: patch 5 still routes a matching
   `wss://` into the Wisp stream for anything that does go through the page proxy. What actually
   reaches a Java server is the client's own Wisp mode, so the launcher writes that row into
   `servers.dat` before it hands the tab over (see *The picked server as a row*) instead of supplying
   an entry through `eaglercraftXOpts`. Patch 6 is still in the bundle, but nothing publishes
   `window.wispcraftJavaEntry` any more, so it appends nothing and prints nothing - measured, a
   `java://` entry supplied that way was dialled as `ws://java//…` (native
   `ERR_NAME_NOT_RESOLVED`), so the only row it produced could not join.
3. **The parameter itself.** The launcher hands over a plain `play.html`, so a pick never travels in
   the URL and the client's EaglerX quick play is not armed alongside the Wisp row. `?server=<host>`
   still exists on the page (`play.html?server=minemen.club` resolves the record, publishes
   `java://<srv target>:<port>` and drops the query with `history.replaceState`), but nothing in the
   launcher produces one.

What this cannot do: the row has to be in place before the client boots, so a browser that has never
run the client has no filesystem to write into - that visit is told the address to paste into
**Direct Connection → Wisp**, and the pick is remembered so the next launch adds the row. An older
entry for the same server is *rewritten* by the same pass (bare domain, `wss://` or `java://` all
become the Wisp row), so no hand editing is needed.
## Relay failover: switching at run time, checking the join (patches 8 and 9, `play.html`)

`index.html` proves a relay can reach `example.com` and Microsoft, which says nothing about the game
server: a relay that passes its launch test can still answer `Wisp destination host could not be
reached (code 1006)` for the address being joined. The launcher therefore checks the target itself -
a real Wisp stream to the server address plus a status handshake, which every Java server answers.

### Rotation had no list on the game page (2026-12-04)

`window.WispRelays` is defined by `index.html`, and the one-file build inlines that page, so the
download could rotate. The published site could not: `play.html` is its own file and carries no copy
of the module, so `A.__relayRotate()` returned `null` on its first line, `repairRelay(true)` had
nowhere to move, and the second attempt went back to the relay that had just failed. The panel then
said *"the relay kept failing this request (TLS handshake) after retrying on another relay"* about a
retry that never left the relay - on every device, because it is the same page on all of them.

The fix is one stored key and one changed helper:

- `index.html` writes `localStorage.wispcraft_relay_list` (the same addresses, as JSON) as it loads,
  so the game page has the list without fetching the launcher or keeping a second copy of `LIST`;
- `A.__relayRotate()` takes `window.WispRelays` when it exists, otherwise that key, otherwise
  `window.wispcraftRelayList` (the list `play.html` already fetches from `index.html` for its reach
  checks), and tries up to three candidates instead of one before giving up.

The order in `LIST` is unchanged, and a move made here is still session-only: the player's saved
relay is not rewritten by a rotation.

The sentence now also names what the relay was asked for. The relay fetch marks the error with the
URL it was dialing, and `describeError` adds that host:
*"the relay kept failing this request (TLS handshake) for sessionserver.mojang.com after retrying on
another relay - please try again"*. Before this, every failing step - device code, Xbox hop,
profile, join - produced the same words, so a report could not say which one died. An error without
a URL still reads as it did, and a real server answer (`HTTP 403`) is still passed through verbatim.
`test/relay-stress.test.mjs` covers both.

`test/relay-rotate.test.mjs` pins the three sources and the multi-candidate search: with the stored
list it moves to the first relay that is not the current one, a candidate that will not come up is
followed by the next one, and with no list anywhere it moves nothing and dials nothing.

That check belongs to a **join**, not to a ping. The Multiplayer screen pings every entry in the list
to draw its MOTD, and a ping sweep must not probe relays or move the session: it would test servers
nobody is joining and could switch the relay under a list that is only being drawn. Patch 9 draws
that line (point 2 below), and patch 8 refuses a switch that would rebuild the client while other
connections are still opening (point 1).

Three things had to change for that check to be worth anything:

1. **A switch is not a storage write.** The bundle resolves its relay once
   (`A.wispUrl = ... || localStorage.wispcraft_wispurl || OI`) and builds the epoxy client - and the
   multiplexor the join dials through - from that value, so writing the key afterwards left the live
   client on the old relay. That is how a "switched" relay still failed with 1006. Patch 8 publishes
   the sequence the settings picker already uses (rebuild the client, then
   `replace_stream_provider()`) as `window.wispcraft.switchRelay(url)`. It is serialised, so two
   switches cannot swap clients under each other, and it returns the address the client now dials -
   or `ok:false` with a reason, which the page reports instead of assuming the switch took.
   It also owns a connect gate. A rebuild swaps the stream provider under every socket the client
   has open, and a Multiplayer ping sweep is a burst of them, so `switchRelay` first waits for the
   connections that are still opening and holds new ones back while it rebuilds. If they have not
   finished after 6 s it refuses with `ok:false, why:"other connections are still opening"`
   instead of pulling the provider out from under them; the page reports that and leaves the relay
   alone.
2. **Only the join is checked.** A ping and a join arrive as the same `java://` socket and are
   indistinguishable until the client's first frame: a status ping sends the string `accept: motd`,
   a join sends its binary handshake. Patch 9 therefore dispatches `open` first (in a microtask: the
   bundle's WebSocket proxy calls `start()` inside its constructor, so a synchronous dispatch would
   reach nobody and the client would never send a frame), defers `connect_tcp`
   until that first frame has arrived, and awaits `window.wispcraftEnsureRelayReaches(host, port)`
   only for a join - for the address actually being dialed, after SRV. A ping dials the relay as it
   always did, with no probe and no switch. The deferred dial is what keeps the order right: the
   reach check and any switch complete before the join's TCP stream is opened, and the dial itself is
   bracketed by the gate above, so a switch can neither rebuild mid-connect nor start while the
   join's own connection is being opened.
   Because `open` is dispatched before the dial, a dial that fails would otherwise leave the join
   waiting on a socket that looks connected and never answers. `forward()` now catches the failed
   `connect_tcp`, notes the address and the relay's reason, and calls back into the socket, which
   aborts its outbound stream and dispatches `error` then `close` - the same ending a real socket
   gives for a refused connection.
   Both waits are now bounded. The first-frame wait is 4 s (`window.wispcraftFrameTimeout`) and
   treats a socket that never sends as a join. The dial races a 15 s timer
   (`window.wispcraftDialTimeout`): a relay that accepts the stream and then never answers leaves
   `connect_tcp` pending forever - measured live, a stream to a closed loopback port was still at
   `open` after 25 s - so a timed-out dial takes the same `error` then `close` path. (For the same reason the open callback has to run *before* the
   `try` that resolves SRV: that block declares `const A = await LA(...)`, so calling `A()` inside it
   throws into the SRV catch and the event would never fire at all.)
   A dial that succeeds is still not a connection. `connect_tcp` only says the relay took the
   stream; the target is dialled behind it, so a server that refuses or drops that stream fails
   *after* `open` has been dispatched. The bundle wired the connected stream into two detached
   `for(;;)` loops and dropped both promises, so that failure arrived as an unhandled rejection
   while the socket stayed at `open` - the join waited forever with no error and no close. Patch 10
   routes the failure where the dial failure goes: a stream that rejects *or ends*, the
   connected-stream setup throwing, and the socket's own outbound read loop throwing all note the
   reason and end the socket with `error` then `close` (a close that has already happened is not
   repeated). Both view loops had to be covered, because the relay's side of the stream and the
   client's own side fail independently. `test/java-stream.test.mjs` drives all four paths on the
   shipped classes and also asserts that none of them leaves an unhandled rejection behind.
   Not every ending is a failure, and patch 11 draws that line. A stream that simply **ends** - the
   relay or the server closing its side, which is what the ordinary end of a session and a target the
   relay cannot reach both look like - is no longer reported as an error: it is one `close`, with no
   failure note, exactly as before patch 10 for a socket that had never opened. It still leaves one
   plain note in the launcher log, `java stream ended for <host:port> (closed with no relay error)`,
   so a join that dies this way names the address it was dialling instead of ending in silence; the
   note is skipped when the socket was already closed (the game hung up, or another path has already
   reported), so it is exactly one line for one unexpected end. And the game's own
   `close()` used to send no event at all (it only flipped `readyState`, so a client waiting for the
   close event never got one); it now sends that one `close` too. Both paths mark the socket quiet
   first, so the read loops that are still running wind up without a second event or a note, and a
   socket that is already closed is never closed again. Only a stream that *throws* keeps the
   `error` then `close` ending, which is what patch 10 exists for. Measured on the shipped bundle in
   Chromium through `wss://truffled.lol/wisp/` with `java://127.0.0.1:9` (a target the relay accepts
   the stream for and then cannot reach): `open@3 ms, close@171 ms`, no `error`, no note, readyState
   3 - previously `open, error@175, close@175` plus the failure note. A reachable target closed from
   the page (`java://geo.minemen.club:25565`, `close()` at 5 s) gives `open@3 ms, close@5008 ms`, also
   with no error and no note.
   The page does not probe at boot either: the earlier version probed the first repaired entry on
   every visit (its `pairs` reference was undefined, so it threw into the repair catch) and its
   fallback opened eight sockets at third-party relays in parallel.
3. **Sequential, bounded, ordered.** A failed relay costs one 2.5 s probe; then candidates are tried
   one at a time, at most four, stopping at the first that answers. Relays that answered before go
   first (`wispcraft_relay_good`). Verdicts are cached per target for 10 minutes and keyed to the
   relay, so a second join of the same server on the same relay costs no new socket, and two
   concurrent checks for the same target share one sweep.

Measured live (2026-11-22), with the earlier form of patch 9 that checked at every dial: with
`wispcraft_wispurl` pointed at `wss://us-east.wisp.q13x.com/` (a relay that no longer carries
traffic), the client's own `java://geo.minemen.club:25565` socket switched to
`wss://truffled.lol/wisp/` before connecting - the console printed
`relay us-east.wisp.q13x.com could not reach geo.minemen.club:25565, switched to truffled.lol - the
client dials truffled.lol`, `window.wispcraft.wispUrl` changed with it, and the relay socket opened on the
replacement. That run exercised the switch and the wiring, not the new split: patch 9 now asks for the
check only after a join's first frame, which `test/relay-failover.test.mjs` pins without a browser
(one probe at a time, early stop, the switch call, the refused-switch path, the cache, and the bundle
markers for the deferred dial, the join-only guard and the connect gate), and which
`test/java-stream.test.mjs` drives end to end on the patched classes (a ping is never probed, a join
is, and a failed dial ends in `error` then `close`).


One trap found on the way: the bundle replaces `window.WebSocket` with a proxy that hands a
non-current relay address to its EaglerX wrapper, which retries `wss` -> `ws` -> EaglerX and swallows
the first reply, so a probe built on `window.WebSocket` marks every candidate dead - `truffled.lol`
timed out at 4.3 s through the proxy and answered `geo.minemen.club:25565` in 154 ms through a
pristine constructor. `probeTarget()` therefore takes the constructor from a hidden same-origin
iframe, where the page has not replaced it.

While testing this, the boot-time repair turned out to crash a **fresh** profile: opening the client
database with `indexedDB.open(name)` and no version creates it empty, and the client then finds no
`filesystem` object store and dies at *Initializing game* with *One of the specified object stores
was not found*. `repairSavedServers()` now checks `indexedDB.databases()` before opening, and deletes
an empty shell it ever lands on, so a first visit boots.

## Browser compatibility, and what happens when a piece is missing (2026-12-04)

The client is a Wasm-GC build; its module also imports the `wasm:js-string` builtins. That puts a
hard floor under "every browser", and before this the page had no way to say so: on a browser below
the floor it loaded 43 MB, threw a `CompileError` from inside the shell, and showed

> Eaglercraft could not continue. CompileError: invalid builtin signature

which reads as "the client is broken". `play.html` now carries one block (`<wisp-compat>`, before
`wispcraft.js`) and `index.html` a smaller pre-flight (`<compat-preflight>`) that ask the same
questions once, before anything is compiled.

### The probes

| probe | how | outcome |
| --- | --- | --- |
| WebAssembly | `typeof WebAssembly` + `validate`/`compile` | **blocker** |
| Wasm GC | `WebAssembly.validate` of `00 61 73 6d 01 00 00 00 01 06 02 60 00 00 5f 00` - a type section holding `()->()` and one empty struct, which only validates where form `0x5f` exists | **blocker** |
| WebGL 2 | a throwaway canvas, `getContext("webgl2", {failIfMajorPerformanceCaveat:false})`, then `WEBGL_lose_context` so the probe does not hold a context | **blocker** |
| workers | a 17-byte blob worker, started and terminated | warning + one-thread fallback |
| storage | `setItem`/`getItem`/`removeItem` on `localStorage` - the write is the test, because private modes and blocked third-party storage hand back an object that reads and throws on write | warning + in-memory fallback |
| renderer | `WEBGL_debug_renderer_info` | warning when it says SwiftShader/llvmpipe |
| IndexedDB | `indexedDB.open("__wisp_probe", 1)` - opening is the test, because where the feature is off the call itself throws | warning that worlds will not survive a reload |

A blocker draws a panel that names the requirement and what fixes it, and the shell module returns
before compiling. A browser the check gets wrong is not stuck: **Try anyway** reloads with
`?compat=force`, and the launcher passes that flag on to `play.html`, so both halves of the tab make
the same decision.

### The backups

- **No workers** - `serverWorker` and `meshWorkers` are built from `window.__wispCompat.workers`, so
  the client runs on one thread instead of failing to start.
- **Storage that throws** - `localStorage`/`sessionStorage` are replaced by in-memory stand-ins that
  round-trip for the session, so the first settings read does not kill the boot. The panel and the
  console say worlds and accounts will not survive a reload.
- **Prefixed APIs** - `webkitRequestFullscreen`/`mozRequestFullScreen`/`msRequestFullscreen` and the
  matching exits, plus `webkitAudioContext`, are bridged to the standard names, so Safari and iOS
  reach the same calls the client makes.
- **A compile the gate did not predict** - `__eaglerShowShellCrash` asks `__wispCompat.explain(error)`
  first; a `builtin`/`invalid value type`/`CompileError` becomes "this browser's WebAssembly engine
  is too old" with the advice and a copyable report, and any other crash keeps the existing screen.
- **Every warning is copyable** - the panel's **Copy these details** writes the user agent, the
  probe results and both lists, which is what a report needs.

### Phones and tablets (2026-12-06)

`play.html` carried no viewport at all, so a phone laid the client out at a desktop width and the
page under the canvas could pan, bounce and zoom - a pull-to-refresh during a fight reloads the
world. The page now names `width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no,
viewport-fit=cover` (the notch does not sit over the game), turns `overscroll-behavior` off on
`html, body`, and takes `touch-action` off the game surface only: the compatibility panel and the
settings UI above it keep `touch-action: auto`, so they still scroll with a finger. The gate also
probes IndexedDB now, because that is where the client keeps worlds: a browser that blocks it can
still play, and is told the world will be gone on reload instead of finding out afterwards.
`test/compat.test.mjs` holds the viewport, the rules and the probe.

### What this cannot do

A browser without Wasm GC, or without WebGL 2, cannot run this client - no shim supplies either.
The panel is the honest answer there, and the offline copy is the same client. Verified in Chromium
2026-12-04: the launcher handed off to `play.html` with no panel, the client reached *Downloading
assets… 6.8 MB / 6.8 MB* with both worker options on, and `node --test test/compat.test.mjs` covers
the blocker, the force flag, the storage shim, the worker fallback and the compile explanation.

## Microsoft accounts keep working after the first day (2026-12-04)

The sign-in asks Microsoft for `scope: "XboxLive.signin offline_access"`, and the token response it
gets back therefore carries a **refresh token** beside the access token. The bundle kept only

```js
{ username, token /* Minecraft JWT, 24 h */, ms /* Microsoft access token, ~1 h */ }
```

so an account had one working day, and the page's own `tokenFresh()` - which judges the Minecraft
token - was right to call it unusable. Worse, the account-select handler deleted the account when
its profile refresh failed:

```js
catch (A) { console.error(A); h(); }   // h() removes the account from wispcraft_accounts
```

A relay fault, an expired token or a hiccup at `api.minecraftservices.com` all ended as "my account
disappeared". Four changes now:

1. **The refresh token is kept.** The poll stores its last token response on
   `window.wispcraft.lastMsGrant`, and the account record carries `refresh`.
2. **`__msRefresh(refresh)`** trades it at
   `login.microsoftonline.com/consumers/oauth2/v2.0/token` for a new Microsoft token, returning the
   whole grant (a new refresh token included, which is written back). A refusal is marked
   `__msRefused` and says *add the account again for a new code*; a transport failure is not marked,
   so a relay fault never signs a player out.
3. **`__renewAccount(account)`** runs the rest of the chain the sign-in runs - Xbox Live, XSTS,
   `login_with_xbox`, profile - and rewrites `{ ms, token, refresh }` in the store. The
   account-select handler uses it instead of deleting the account.
4. **The page renews at boot.** A stored account with a refresh token whose Minecraft token is stale
   is renewed once (`wispcraft_renew_tried` remembers the attempt for the session) and the page
   reloads to seed the fresh one. A refusal falls through to the same sign-in panel as before.

### The poll now expects the answers the endpoint is allowed to give

`slow_down` used to throw `Polling failed with error: slow_down` and kill a sign-in the player had
already half-finished. It is now waited out with the interval increased (5 s per step, capped at
30 s); `expired_token` says *that code expired before it was approved - press Add an account for a
new one*; `authorization_declined`/`access_denied` say the sign-in was denied on the Microsoft page;
anything else carries Microsoft's own `error_description`, with angle brackets stripped.

### What was checked, and what was not

Through the client's own relayed fetch on 2026-12-04, with the real client id and scope and no
credentials: `POST .../devicecode` answered **200** with a user code, `verification_uri` on
`www.microsoft.com` and `interval: 5`; polling that code answered **400 `authorization_pending`**,
which is exactly what the loop waits on. `test/account-renew.test.mjs` covers the grant, the refusal,
the transport failure and the missing token; `test/signin-poll.test.mjs` gained `slow_down`,
`expired_token` and an unknown OAuth error. A real sign-in and a real refresh need a Microsoft
account, so the human approval step and the renewal against a live account were **not** exercised
here - if a renewal is refused on a real account, `__msRefresh`'s message says which of the two it
was.

### The settings say what the saved account can still do (2026-12-04)

Under the Microsoft Accounts picker there is now one line, read from the saved JWT's own `exp` with
no network call, and a **Renew** button beside Add an account and Remove account:

```
Can join online servers: the token runs out in 6 h (at 19:42).
Cannot join online servers: the token ran out 2 h ago (at 08:12) - press Renew.
Can join online servers: the token runs out in 6 h (at 19:42) - no renewal is stored, so add the account again after that.
```

Renew calls `__renewAccount` on the account the picker shows - it never starts a device code, so a
player whose token lapsed does not have to retype a code on another device and sign in again. While
it works it says *Renewing the saved sign-in...* in the same status line the sign-in uses, and clears
that line when it is done - the account line above is the confirmation. A failure stays there as
*Could not renew: ...*, a refusal reading *this sign-in can no longer be renewed (...) - add the
account again for a new code*, and the account stays in the list. The line follows the picker, a new
sign-in, a removal, every opening of the panel, and a fall back to `NONE` (where it goes blank); the
button is disabled unless the selected record actually carries a refresh token.

Measured on 2026-12-04 in Chromium against the local page with two synthetic records (an expired
token with a renewal and a live token without one): the three texts above rendered as shown, Renew
was enabled only for the record with a renewal, the panel refreshed it on each open, and clicking
Renew sent the stored token to Microsoft, drew Microsoft's refusal in the status line and asked for
no code. Neither the record nor the token came from a real account.

## Small devices and browsers that refuse storage (2026-12-07)

Taken from the HBWMC client (`skiingbeast2025/lunamix-eaglercraft`, `downloads/hbwmc.html`,
84,570,934 bytes) after reading its launcher: it ships **device profiles** and a **storage fallback**,
and those two are the parts of it that this client did not have. What did *not* come across is in the
last section.

### A device profile, and the launcher's work it cuts (`index.html`)

`window.WispDevice` names the machine the way that launcher does - `desktop`, `desktop-low`,
`mobile`, `mobile-low` - from `userAgent`, `maxTouchPoints`, `deviceMemory` and the pointer media
queries. iPadOS is the case that needs care: Safari there asks for the desktop site and reports
`Macintosh`, so `/Macintosh/` **with more than one touch point** is an iPad, not a computer. A touch
laptop (coarse and fine pointers, a large screen) stays desktop. `?device=desktop-low` and the like
force a profile, and an unknown value changes nothing.

The client is one wasm build for everybody, so unlike HBWMC there is no lite client to serve. What a
phone or a ≤4 GB machine is spared is the launcher's own work: `probeCap()` already opened three
relay sockets instead of eight on a metered link, and it now does the same for `WispDevice.small`,
because the sockets cost a phone battery and main-thread time rather than data. The picker names the
profile it chose (`?servers=1`):

```
Choose a server - the relay is the one in Wisp Settings. (phone or tablet · 4 GB RAM, ?device= to change)
```

### Storage that a locked-down browser will not hand over (`index.html`, `wispcraft.js`)

A managed school or work profile, Safari with every cookie blocked, or any page that hosts the client
in a sandboxed iframe answers a `localStorage` access with a `SecurityError`. The bundle reads
`localStorage.wispcraft_wispurl` while it is still loading, so one throw used to be a blank page
instead of a game. The `<storage-fallback>` block in `index.html` probes storage once with a write; if
that fails it

- installs a memory `Storage` (`getItem`/`setItem`/`removeItem`/`clear`/`key`/`length`) as
  `window.localStorage`, so every reader in the launcher *and* the bundle keeps working;
- mirrors each write into IndexedDB (`wispcraft_storage`, store `kv`) where IndexedDB is reachable,
  and reads it back on the next load, so the relay, the account list and the server pick survive a
  reload even though the browser refuses storage;
- caps that read at 400 ms and lets the launch wait for it (250 ms cap) before it reads the relay or
  the account list - without that the launch would spend the player's relay choice and the sign-in
  pre-flight would think nobody is signed in.

A browser whose storage works is left completely alone: nothing is wrapped and no database is opened.
`tools/patch-wispcraft.mjs` (patch 27) copies this exact block to the top of `wispcraft.js`, because
the game page loads the bundle directly and the block has to run before it; `--check` fails if the
copy is missing, so a bundle update cannot quietly reintroduce the blank page. The patch replaces an
existing copy in place rather than only prepending when none is found: editing the launcher's block
used to leave the old copy behind and add a second one, and the second run then probes the shim the
first one installed, calls it healthy and overwrites `__wispStorage` with `blocked:false` - which is
the IndexedDB wait the game page needs.

#### The one exception: a store the page installed itself

`play.html`'s own compatibility check (`<wisp-compat>`, in the page's head) swaps `localStorage` for a
**memory** store when the browser refuses it, so the client boots instead of dying - and it runs
before `wispcraft.js`, so the block above probes *that* store, sees reads and writes answered, and
used to step aside. The result was the reported behaviour: the game page worked, and every setting,
the account list and the chosen relay were gone on the next load. A real `Storage` and a page-made
one are indistinguishable by behaviour, so the block tells them apart by the interface tag - a real
one is `[object Storage]`, `memoryStore()` is `[object Object]` - and **adopts** the page's store:
it copies the keys it already holds into its own, installs that in its place, and mirrors it into
IndexedDB like any other blocked-storage case.

#### The stored relay comes back after the copy is read

The bundle reads `localStorage.wispcraft_wispurl` once, while it is still parsing, and keeps the
result as its relay; a page whose copy of that value arrives later (it has to come out of IndexedDB)
was therefore stuck on the bundle's default relay even though the right one had just been read back.
When the read finishes, the block now applies it: `window.wispcraft.switchRelay(url, /* session only */
true)` rebuilds the client on the stored relay, and if that is unavailable or does not take, `setWispUrl`
still changes the relay the next connect dials. It applies it once, only when the stored relay differs
from the one in use, and only after the bundle exists (the block is parsed before it, so it retries
every 100 ms for 1.5 s at most). `?wisp=` in the URL and `window.anura.wsproxyURL` win over storage in
the bundle, and they win here too. A browser whose storage works never reaches this code at all.

#### The account list, read by name and signed in after the copy

The saved accounts turned out to have the relay's problem twice over.

- **Read by name.** The bundle does not only call `getItem`: it reads
  `localStorage.wispcraft_accounts` and `localStorage.wispcraft_last_used_account` as properties,
  writes them back the same way, and the account picker in Wisp Settings and the `accept: motd` reply
  (which carries the account count to the client) both go through that form. A real `Storage` answers
  a key as a property; the memory store was a plain object, so every one of those reads was
  `undefined` - the picker listed no accounts even once the copy had been read back, and the client
  was told there were none. The store is now a `Proxy` over the same methods: a name it holds reads
  as its value, a write by name goes through `setItem` and so reaches the IndexedDB copy, `in` and
  `delete` behave like the real thing, and `getItem`/`setItem`/`length` stay what they were.
- **Signed in before the copy.** The bundle signs the last used account in while it is still parsing
  (`if (localStorage.wispcraft_accounts)` at the top), and `play.html` seeds the same identity from
  the list before the client starts (`seedAuthstore`, which fills `wispcraft.authstore` and the
  `_eaglercraftX` name/blob). Both read before the copy is back, so a blocked browser started as a
  Guest with every account stored, then opened the sign-in panel. Patch 28 publishes that boot
  sign-in as `__restoreAccount` and still calls it at boot; the shim calls it again once the copy
  arrives (it answers at once when somebody is already signed in, so it cannot sign in twice), and
  `play.html` runs its seeding and its signed-in decision through `whenStored`, which waits for the
  same promise with a 600 ms cap instead of reading first.

Measured 2026-12-07 in headless Chrome, `play.html` served from a local http origin with the account
list, the last used name and a relay seeded first in `wispcraft_storage` (IndexedDB), read 2.5 s after
load:

| storage | `blocked` | `wispcraft_accounts` | `ms`/`ygg` | `authstore.user` | `getLoggedInAccounts()` | relay | exceptions |
| --- | --- | --- | --- | --- | --- | --- | --- |
| working (list also seeded in `localStorage`) | false | the stored list | `ms-token` / `a.b.c` | `{name:"someone"}` | 1 | `wss://anura.pro/` | none |
| every access throws `SecurityError` | true | the stored list | `ms-token` / `a.b.c` | `{name:"someone"}` | 1 | `wss://anura.pro/` | none |
| every access throws `SecurityError`, before this change | true | `undefined` | `""` / `""` | `null` | 0 | `wss://anura.pro/` (the relay fix was already in) | none |

A working browser and a blocked one end in the same state, field for field; before the change the
blocked page had the relay and nothing else - no list, no tokens, no name, and the client counted zero
accounts. The relay a blocked page uses is the shim's restored one - `play.html` does not restore
relays itself, so the two rows agree because both pages read the same stored value.

Measured 2026-12-07 in headless Chrome (`--headless=new`, local pages, CDP, no throttling flags
needed) - three documents:

| document | storage | result |
| --- | --- | --- |
| `index.html?servers=1` | working | `__wispStorage.blocked` false, profile `desktop · 16 GB RAM`, `probeCap()` 8, picker renders, no exceptions |
| `index.html?servers=1` | every access throws `SecurityError` | `blocked` true, `why` `SecurityError`, `setItem`/`getItem` round trip works, picker renders, hint and profile as above, no exceptions |
| a page loading `wispcraft.js` | every access throws `SecurityError` | the bundle initialises (`window.wispcraft` present) and picks the default relay; no exceptions |
| `play.html`, copy seeded in `wispcraft_storage` | working | `blocked` false, relay stays the bundle's default (nothing to restore, nothing touched), no exceptions |
| `play.html`, copy seeded in `wispcraft_storage` | every access throws `SecurityError` | before the fix: relay stayed `wss://7x0pkhvh21mi0001.../wisp/` (the default) with `__wispStorage` never set, because the page's own memory store answered the probe. After: the page's store is adopted, `blocked` is true, and `window.wispcraft.wispUrl` is `wss://anura.pro/` - the relay from IndexedDB; no exceptions |

`node --test` covers the profile matrix (iPhone, iPad in desktop mode, Mac Safari, Chrome desktop
with 4 GB and 16 GB, a touch laptop, `?device=` forced and unknown) and the storage cases in a vm -
working, access-throws, write-throws, a page's own memory store, the relay restore including a
`switchRelay` that reports `ok:false` and a `?wisp=` that must win, the account restore including a
list that answers by name, a client that is not there yet and a `no-account` sign-out, and a write by
name that must land in `getItem` - and asserts the bundle's copy of the block is byte-identical to the
launcher's and that the bundle publishes `__restoreAccount` and still calls it at boot. The phone and
iPad *hardware* was not exercised - the user agents and reports were synthetic; the small-device
sweep was checked through `probeCap()` in the same vm, not by loading the page on a phone.

### What did not come across

- **The lite wasm client.** HBWMC's biggest device win is a separate `classes-lite.wasm` (no shader
  packs, ~4 MB less Wasm, ~25 MB less on Safari) chosen per profile, plus mesh-worker counts and a
  pixel-ratio cap read by its own wasm build. None of that exists in the EaglercraftX build this
  repo ships, and it cannot be bolted on from the launcher.
- **The crash journal and the step-down.** Their launcher records the session in `localStorage`,
  notices when the OS ended a tab that was booting or playing, and drops the next launch one profile.
  This page hands the tab to `play.html` and never sees it again, so the observation has nowhere to
  live without a second writer in the 43 MB page; not done.
- **Per-connect relay fallback.** Their `connect_tcp` walks four relays when one fails. This client
  already rotates through the launcher's stored list (patch 23) and repairs the multiplexor (patch
  7), so nothing was taken from there.
- **Preload tuning for WebKit.** It skips `<link rel=preload>` for the wasm on iOS because WebKit
  fetches the file twice. This launcher preloads nothing, so there is nothing to skip.

## A relay this network cannot reach (2026-12-08)

A school wifi (or any filter) can block the relay's own host while the rest of the internet answers.
The client dials one relay and, because a blocked host never answers, the sign-in dies before a device
code appears - `An error occured: the relay kept failing this request (TLS handshake) for
login.microsoftonline.com after retrying on another relay`. The launcher (`index.html`) already probed
its saved relay and moved to one that answers; the published `play.html` did not, so the same network
left the game page on a dead relay.

`play.html` now asks the network one question before it opens the sign-in panel, and the question is
the launcher's own: a wisp CONNECT to `login.microsoftonline.com:443` plus a TLS ClientHello, which
passes only when the relay returns the start of a real ServerHello. A socket that opens is not the
test - a filtered network can pass the socket and still refuse the sign-in, and a relay can accept the
socket and fail every request through it, which is what the player meets as "Add an account" with no
code. The probe uses the pristine `WebSocket` constructor in a hidden frame, so it never touches the
client's own transport (a request that fails every way leaves that transport stuck until a reload -
see below), and the hello bytes are the same constant `index.html` sends (its SNI names the host);
`test/relay-failover.test.mjs` compares the two copies and fails if they drift apart.

A relay that passes is remembered for three minutes in `wispcraft_signin_relay` - short on purpose,
because the usual strict-network case is the same page opened at home and then at school, where a
ten-minute pass would be trusted and the sign-in would fail. A relay that does not pass is retried
once (the launcher retries a handshake for the same reason) and then the page walks the whole
launcher list in waves of six, preferring relays that answered before (`wispcraft_relay_good`) and
stopping at the first one that completes the handshake, under a budget of one timeout per wave so the
search reaches the last name (see below). The client is rebuilt on the winner through the same
`switchRelay` the join uses; when nothing passes, the log names the relay and says the network looks
like it blocks the rest, and the compatibility panel carries the same advice with a Close button,
because at school the console is closed - the panel is drawn even when the browser itself passes every
check, and `window.__wispCompat.warnings` is the live list, so the line is in "Copy these details" too.
The account panel still opens afterwards. Nothing runs when the account can still join -
that path already checks the relay per join. If `index.html` cannot be fetched for the list, the copy
the bundle stored (`wispcraft_relay_list`) is used instead, so a stalled fetch does not empty the
search.

The second half is the stuck transport. Measured on the published page in the user's own browser: after
several relayed requests every host failed in about 1 s with `tls handshake eof`;
`repairRelay()` answered `true` and the next request still failed, `repairRelay(true)` never settled, a
switch to another relay reported success and the request still failed, and only a reload brought the
transport back. The ladder now records that a request worked (`__relayWorked`) and, after both repairs
failed, reports the failure to the page (`__relayStuck` -> `window.wispcraftTransportStuck`). The page
reloads through `safeReload` - which refuses while a device code is on screen, once per session for this
reason, and when the budget or storage refuses - and only when a settings panel is on screen and a
relayed request did work earlier in this page, so a network that never answered cannot reload in a loop.

Measured 2026-12-08 in the Local browser (Chromium, the packaged one), server `127.0.0.1:8787` serving
this tree:

| saved relay at boot | result |
| --- | --- |
| the bundle's default | `wispcraft_signin_relay` records it (so a ServerHello came back through it); panel opens; `window.wispcraftTransportStuck` is a function |
| `wss://relay-blocked.invalid/wisp/` (NXDOMAIN, the stand-in for a filtered host) | log: `your relay (relay-blocked.invalid) cannot carry the sign-in from this network - looking for one that can`, then `relay relay-blocked.invalid could not carry the sign-in here, so the client now uses 7x0pkhvh21mi0001.nightwisp.me.cdn.cloudflare.net`; `wispcraft_wispurl` and `window.wispcraft.wispUrl` both hold the new relay, the client boots, panel opens |
| `ws://127.0.0.1:8788/` (a local server that accepts the socket, then answers the CONNECT with a wisp CLOSE - a relay that opens but cannot reach Microsoft) | the socket opens and the test still fails: the same "cannot carry the sign-in" line, the sweep moves to a real relay, and `wispcraft_signin_relay` never records the local one |

### The strictest network, simulated

`test/boot-relay-sweep.test.mjs` runs the page's own boot check, cut out of `play.html`, against a
scripted network: a blocked relay fails its socket the way a filtered DNS or a refused WebSocket
upgrade does, an allowed one answers the CONNECT and the TLS hello with a real ServerHello. Measured
before and after the change to the sweep (the first version stopped after four candidates):

| simulated network | before | after |
| --- | --- | --- |
| every relay blocked | false, 5 sockets, no note | false, the whole list, one note naming the relay and one saying a hotspot is the way round it, the same advice on the compatibility panel |
| only `wss://mages.io/wisp/` (39th in the list) allowed | false, 5 sockets, the one usable relay never reached | true, switched to it |
| only the default relay allowed | true, 1 socket | true, 1 socket |
| the relay opens but answers CLOSE (cannot reach Microsoft) | false, but via the socket test that this replaced | false, the relay is named as unable to carry the sign-in |
| the same page opened at home, then at school five minutes later | the ten-minute pass was trusted, so the dead relay was kept | the pass expired, the relay is tested and replaced |

The sweep asks a third party for up to 53 sockets when nothing works; each relay is a single TLS
ClientHello and the waves are six at a time. A real school network was still not available, so what
the filter does to the page itself (a blocked `github.io`, a captive portal) is not measured here.

### Six follow-ups, ranked (2026-12-09)

`test/boot-relay-sweep.test.mjs` (13 cases) and `test/launch.test.mjs` cover all six. Ranked by what
they save a player on a strict network:

1. **The search now covers the whole list.** The budget was a flat 25 s, and nine waves of six at 4 s
   is 36 s: the search ended at about the 37th of 53 relays, so the one relay a network allows in the
   tail was never asked. The budget is `Math.max(25000, ceil(total / 6) * 4600)` - 41 s for 53 relays -
   so the last name is asked, and a network that hangs on every socket still stops.
2. **A signed-in player needs traffic, not the handshake.** A classroom filter often blocks the
   sign-in server alone while the relay itself carries the game. The page now skips the handshake test
   when an account entry with a token exists - the token is never decoded - and leaves the relay in use.
   Measured in the harness: a relay that answers the CONNECT with a CLOSE is kept, 0 sockets opened.
3. **The launcher's "nothing works" verdict is read by the page.** `index.html` records
   `wispcraft_no_relay` when nothing can sign in and a signed-out player is launching; `play.html`
   reads it for two minutes and says what it means instead of sweeping the same 53 names again.
   Measured: a 30 s-old miss costs 0 sockets, a 3 min-old one is swept again.
4. **The wait is explained.** A line at the bottom left says `Checking your relay (host)...`, then
   `Looking for one that can: 12 of 53` as each wave goes out, and is removed when the answer is in,
   on the success path and the failure path alike. Half a minute of black screen reads as a broken page.
5. **The order favours what worked here before.** Relays that completed the handshake on this machine
   go first, newest first, for 30 days (`wispcraft_signin_relay`, which keeps the timestamps), then
   relays that answered (`wispcraft_relay_good`), then the launcher's order. `wispcraft_relay_good`
   now ages out after 7 days instead of living forever, so a dead relay cannot sit in front of every
   search. Measured: a relay remembered from an hour ago, 46th in the list, was reached in the first
   wave - 8 sockets instead of 47.
6. **Offline is said at once, and the question is asked again.** A device with no link gets one note
   (`this device is offline - the relay cannot be tested until the network is back`) and no sockets,
   instead of a sweep that blames 53 relays. The browser's `online` event clears the recorded miss and
   asks once more - no reload, and never in a loop. Measured: offline costs 0 sockets, and the `online`
   event then switched to the relay the network allows.

### The launcher's own backstop was 11 s, not a whole list (2026-12-09)

The page trusts the launcher's miss now, so the launcher may only call a miss when it asked the whole
list. It did not: `probeBest()`'s backstop was `Math.max(timeBudget(3000) + 500, 11000)` - a flat
11 s, whatever the list holds. A filter that drops the sockets instead of refusing them costs every
relay its timeouts, and the pool of eight then reaches about 16 names in 11 s.

Measured on a scripted network that accepts every socket and says nothing (a `.tmp` harness running
the page's own relay module out of `index.html`):

| | answer | relays asked |
| --- | --- | --- |
| flat 11 s backstop | `null` after 11,009 ms | 16 of 53 |
| one chain per wave, plus a moment | `null` after 56,122 ms | 53 of 53 |

The budget is now
`(timeBudget(t) + TRAFFIC_RETRY_MS + SIGNIN_RETRY_MS + 500) * ceil(53 / probeCap()) + 1000` - one
relay's whole chain, per wave of the pool. A launch that has its relay still resolves on the first
answer (500 ms grace), and the launcher's 9 s hand-off still ends the wait, so a network that hangs
gets no verdict at all and the page runs its own search instead of giving up on the launcher's word.
`test/relays-signin.test.mjs` runs the whole list on a compressed clock and fails if any relay is left
unasked.

`probeAll()` - the sweep `tools/probe-relay.mjs` prints - had the same weakness in a smaller form: its
budget was `Math.max(timeBudget(t) + 500, 11000)` per wave, which ignores the traffic retry and the
handshake retry. On a 400 ms link that is 12.5 s per wave against a chain of about 30 s.

Measured the same way, with the clock divided by 40 (every deadline shares the divisor, so the answer
keeps its shape):

| | answer | relays reported |
| --- | --- | --- |
| one probe timeout per wave | after 87.8 s | 24 of 53 |
| one whole chain per wave | after 193.7 s | 53 of 53 |

Both functions now take the budget from one helper, `probeChain(t)` - the traffic test at this link's
budget, its retry, the handshake test at the larger budget, its retry, and 500 ms of slack - times one
wave per `probeCap()` relays. A list where every relay hangs therefore costs the whole list's worth of
chains, about three minutes on a 400 ms link, and reports every relay instead of stopping in the tail.

Not measured: the reload after a stuck transport end to end - `node --test` covers the report (one
per stuck transport, none for a page that never reached anything) and the page's handler is only
asserted in the page text. The reload path itself (`safeReload`) is the one the account renewal and
the name fix already use.

### The page's own sweep kept a 4 s probe timeout on any link (2026-12-09)

`play.html`'s boot sweep asked every relay with `signinAnswers(url, SWEEP_TIMEOUT)` - a fixed 4 s -
while the launcher's probes scale with the link through `timeBudget()`. On a 400 ms link a relay needs
more than 4 s for the CONNECT and the TLS hello, so the page called working relays dead and told the
player that no relay could carry the sign-in.

The fixed 4 s was also the only reason the sweep's deadline covered the list: nine waves of six at
4.6 s each is 41.4 s, and the budget was 41.4 s. Raising the timeout alone would have ended the search
in the tail, so the two had to change together.

Measured in the boot harness with real timers, a 400 ms link and the launcher's 53 relays:

| case | probe timeout | answer | relays asked |
| --- | --- | --- | --- |
| old page, one relay answers at 6 s | 4 s | "no relay" after 4,975 ms | 53 of 53, the working one called dead |
| new page, same network | 12 s | that relay, after 6,950 ms | 50 of 53 |
| old budget, 12 s probe, every relay hangs | 12 s | after 56,871 ms | 24 of 53 |
| new budget, same network | 12 s | after 132,914 ms | 53 of 53 |

The page now has `sweepTimeout()`, which keeps the launcher's rule: below 100 ms nothing changes, the
budget scales with `navigator.connection.rtt` up to three times, and the result stops at 15 s. The
sweep budget is `max(SWEEP_FLOOR, ceil(total / SWEEP_WAVE) * (sweepTimeout() + 600))` - one link-aware
timeout per wave - so a slow link gives each relay longer and still asks the last one. A list where
every relay hangs now costs about two minutes on a 400 ms link instead of about one, and reports every
relay.

`test/boot-relay-sweep.test.mjs` gains `rtt`, `scale` and `answerAt` options. The new case divides the
clock by 200 and answers at 30 ms, which is after the old 20 ms timeout and before the new 60 ms one,
so it fails on the old page and passes on the new one. The structural test pins the budget to
`sweepTimeout()`.

## The check page a player runs on a school computer (`diagnose.html`, 2026-12-10)

A strict network fails in ways the game cannot describe: the page it hands the tab to shows "no relay"
whether the filter blocked every WebSocket, cut the stream after the socket opened, or refused the
Microsoft handshake. `diagnose.html` is one file a player can open from a USB stick, a download, or
`https://astrobunnystar.github.io/eaglercraft-wispcraft/diagnose.html`, and it reports what this
browser and this network allow, then copies that report as text.

It checks, in the order a launch meets them:

- **this browser**: the launcher's own compatibility gate (WebAssembly, Wasm GC - the same test module
  bytes - and a WebGL 2 context with its renderer), plus localStorage, IndexedDB, WebCrypto, a blob
  Web Worker and audio;
- **this link**: `navigator.connection` as the launcher reads it, the per-test budget `timeBudget()`
  gives at that link, and the socket-test budget the page picked;
- **every relay in `LIST`**: one socket each for the Wisp greeting, which separates "the network
  blocked this address" from "the relay answered and failed deeper in", and then the launcher's own
  `probe()` (traffic, its retry, the sign-in handshake, its retry) on the first 12 relays that greeted;
- **the reading**: a blocked socket, a stream that opens and carries nothing, traffic without a
  sign-in, and a browser that cannot compile are four different sentences, each with what to do next.

The relay module is `index.html`'s, inline between the same `/* <relay-probe> */` markers: the page has
no second file to fetch, and `tools/sync-diagnose.mjs --check` fails when a relay change leaves the copy
behind. `test/diagnose-page.test.mjs` holds the copy to `relaySource()`, holds the page to no local
reference at all, and drives `verdicts()` with made-up facts for each of the four readings.

Measured in the desktop browser on the author's own link (not a school network), 53 relays:
50 greeted a socket, 11 carried a game stream, 11 completed the sign-in handshake, 16 s in total.
Two faults in the first draft showed up in that run and are fixed: the page called IndexedDB blocked
after a 4 s deadline on a cold profile (a direct open then took 58 ms - it now gets 6 s and one retry),
and the report printed a 0 ms "game check" because `probeChain()` is not exported from the module.

Not measured: a real school network. Every reading above comes from a scripted or ordinary link; the
page exists so the next report comes from the blocked one.

## The picked server, tested before the hand-off (`index.html`, 2026-12-10)

The launch test asks `example.com:80` and Microsoft, so a relay could pass it and still fail the join
with `Wisp destination host could not be reached (code 1006)`: the join asks the player's own server,
through the relay, as a TCP stream, and the launch test never opened one.

When a server is picked (`?servers=1`) or pinned, `go()` now resolves its SRV record first, then asks
the relay in use both questions at once - `probe()` (traffic, and the sign-in handshake while signed
out) and `probeServer()` for that host and port. A relay that answers both keeps its place, and the
verdict is remembered for that server: `wispcraft_relay_check` gained a `server` field, so a pass
earned for one server is not trusted for another. A relay that fails is replaced by the first of the
next four `LIST` entries that answers both, inside an 8 s budget, and the hint says which relay moved
where. When none answers, the launch still hands over, says so, and the page's own join hook asks the
whole list again.

With no server picked nothing changed: `relayCheck()` keeps the old probe, the `probeBest()` search
and the `NO_RELAY` miss. `test/launch.test.mjs` covers the four new cases - the test itself, the
switch, the empty search, and a remembered pass for the same server costing no socket.

A miss is also remembered, for that server only: `wispcraft_relay_miss` holds `{server, at}` and the
next launch for the same server skips the test for 5 minutes, because a filtered network refuses one
address every time and the search would give the same answer for the same pause. The hint says so in
one line - "no relay test for <host> this time - it did not answer a minute ago" - and is held 1.2 s
so it can be read. Picking another server is tested as usual, and any relay that reaches the server
clears the miss.

The relays that failed are remembered too, in `wispcraft_relay_failed` (server -> relay url -> when,
5 minutes, 12 per server). Once the miss expires, a launch tests the server again but not against
those relays: the relay in use goes straight to the search if it already failed this server, and the
search steps over every relay it has seen fail for it. A relay that passes is removed from the map.

The map is one object with one key per server, so it is cut back as a whole each time it is read: an
entry older than 5 minutes goes, and a server left with no entry goes with it. Pruning only the
server being read would keep every other server's key for good, and each new server would add one.

Not measured: a school network. The timings come from the author's link.

## The join hook broke the Microsoft sign-in (2026-12-16)

On the published page a player who pressed "Add an account" got no code: the panel said
`An error occured: the relay kept failing this request (TLS handshake) for login.microsoftonline.com
after retrying on another relay - please try again` (and once `timeout`). Reloading a fresh incognito
tab and pressing the button again failed the same way.

What was measured, in the packaged Chromium (Local browser) on 2026-12-16:

| check | result |
| --- | --- |
| `play.html`'s own `SIGNIN_HELLO` sent through the default nightwisp relay from Node | ServerHello in 810 ms |
| the same hello through every launcher relay from Node | 44 of 53 completed the sign-in handshake |
| `window.wispcraft.fetchViaRelay("https://example.com/")` on the published `play.html` | `tls handshake eof` (after the 20 s deadline and one retry) |
| the same call on the same page after `WebSocket.prototype.send` was swapped for the pristine native send from a hidden iframe | HTTP 200 |
| the same call on a minimal page that loads only `wispcraft.js` (no `play.html`) | HTTP 200 in 563 ms; the device-code POST returned HTTP 200 with a `user_code` in 1004 ms |
| the same minimal page with `play.html`'s SRV send hook added | failed in 1.3 s with `tls handshake eof` |

The hook on `WebSocket.prototype.send` held every wisp CONNECT for the `_minecraft._tcp` lookup,
and that caught the bundle's epoxy HTTPS client too: the CONNECT and the TLS ClientHello that follows
it are port 443, and the client's WebAssembly buffers were overwritten by the time the lookup
resolved and the held frame went out. Tracing the frames passed to the real `send` in the minimal page
showed the CONNECT bytes already replaced (`[2,0,0,0,1,...]`, host text at the wrong offsets), so the
relay closed the stream. The ClientHello replayed from Node byte for byte returned a ServerHello in
about 0.6 s, which proved the network and the relay were fine.

The hook now passes every port-443 CONNECT straight to the native `send` at once, even while a join
lookup is pending, and never asks for its SRV record. Every frame the hook holds or queues is copied
in the `send` call that received it, and the rewritten CONNECT is built from that copy, so a client
that reuses its buffer after `send` returns cannot corrupt a held frame.

`test/play-srv-hook.test.mjs` gained three cases: a port-443 CONNECT and the frame after it go out
synchronously with no lookup, a held CONNECT and queued DATA are unchanged even when the caller
overwrites both buffers straight after `send`, and a port-443 CONNECT is sent while a join lookup is
pending. Measured after the fix on `play.html` served locally to the same browser: the sign-in panel
showed a device code (`3PSYW237`) and no error.

Not measured here: a completed Microsoft sign-in (it needs the player's account) and a live server
join after this fix.

Two smaller fixes from the same audit:

- With `?servers=1` the picker opened and then the launch controller immediately overwrote its
  "Choose a server - the relay is the one in Wisp Settings." footer with "Checking the Wisp
  relay…", although nothing is tested until a pick. The relay-wait line is now skipped while the
  picker holds the launch (`index.html`), with a check in `test/launch.test.mjs`.
- `tools/walk-picker.mjs` read the launcher footer in a fixed 1.2 s window, so when the relay and
  server probes took a little longer the server-list note was missed and the walk failed even
  though the pick, the `servers.dat` row and the hand-off were all correct. It now reads the footer
  until the note appears or the page hands over.

Re-run after both changes (local server serving this tree, fresh browser profile):
`node tools/walk-picker.mjs` exited 0 - the note read "blocksmc.com added to your server list as a
Wisp entry for ccc.blocksmc.com:25565", `servers.dat` held the matching
`eagler-wisp:wss://7x0pkhvh21mi0001.nightwisp.me.cdn.cloudflare.net/wisp/?target=ccc.blocksmc.com:25565`
row, and the join frames showed the BlocksMC world. On the published site after this fix, both the
fresh incognito tab (default nightwisp relay, then anura.pro after a relay switch) and the saved
profile (truffled.lol, expired `Lunamix_` token) showed a device code in the sign-in panel with no
error.

## Client-side quality-of-life controls (`play.html`, 2026-12-17)

A page-level `<script id="wispcraft-qol">` sits in `play.html` just before the `eag-inline-decoder`
payload, so the single-file build carries it from `main` with no second copy. It runs after the
head script and stays on the page: nothing here changes movement, reach, cooldowns or world data,
and it opens no socket and sends no request of its own.

| Feature | Default | How it behaves |
| --- | --- | --- |
| Hold-to-zoom | `C` held, 4x | Scales the game canvas with a CSS `transform` (eased by `requestAnimationFrame`). Needs pointer lock. While zoomed, mouse `movementX/Y` (and `webkitMovement*`) are divided by the zoom factor in window capture listeners, so the aim slows down with the view. Key, amount (1.5x-8x) and mouse scaling release on keyup, pointer-lock loss, blur or panel open. |
| Full bright | `G` toggles, on, 100% | Drives the lightmap hook (`window.__wispcraftFullBright`): `disabled` switches it, `brightness` slides the rewrite of the 92-byte `LightmapInfo` uniform block between the client's own block (0%) and a white ambient (100%). Only that uniform block upload is edited. If the page booted with full bright off, the QoL toggle re-hooks the live canvas once through `window.__wispcraftFullBrightHook`. Still compatible with `wispcraft_fullbright` and `?fullbright=0`. |
| Brightness / gamma | 100% | The same slider, 0-100 in 5% steps; intermediate values blend the lightmap colour linearly toward white (`ambient * (1 - k) + k`, sky/block tints and darkening terms at `1 - k`), so dark areas lift and keep some shading. |
| Toggle sprint | `R` toggles, off | When on and pointer-locked, holding forward (`W`/`ArrowUp`) dispatches the client's own default Sprint key (`ControlLeft`) on the canvas, and releases it on sneaking, keyup, pointer-lock loss or blur. The server sees a normal sprint, exactly as if the player held Ctrl. |
| Keystrokes | off | Read-only HUD at bottom left: W/A/S/D, Space, Shift, Ctrl, LMB, RMB. No coordinates: the page cannot read the player's position from the compiled WebAssembly payload without editing it. |
| Render distance | buttons 2/4/8/12/16 | Reads the client's own saved settings (`localStorage _eaglercraftX.g`, base64 gzip), replaces only the `renderDistance:N` line, recompresses and stores it. Applies on the next page reload (the panel notes this and offers a Reload page button). If the browser cannot decompress/compress here, the panel says so and points at the game's video settings. |
| FPS and ping | in the panel | FPS counts page animation frames while the panel is open. Ping is the status ping of the last server joined, via `window.wispcraftPingTarget(host, port)` (the existing relay probe), refreshed every 8 s while the panel is open. The join watcher wraps `WebSocket.prototype.send` only to read the Wisp CONNECT host/port and wraps `window.wispcraftNote` to follow an SRV rewrite; it never alters the frame. Without a join the panel says "not joined to a server". |
| Settings panel | bottom-right "Client settings" button, or Right Shift while pointer-locked | Escape or Done closes it. Settings live in `localStorage wispcraft_qol`. Key rebinding captures the next key; Escape cancels; a key already used by another QoL action is refused with a note. |

Default client bindings `C` (save toolbar), `G` (quick actions) and `O` (friends) are untouched by
the page; the QoL hotkeys are consumed at window capture (`preventDefault` +
`stopImmediatePropagation`) only while their condition holds (pointer lock for zoom, full bright,
sprint and settings), so the game does not receive the same press twice.

Verified (local static server on `127.0.0.1:8765`, packaged Chromium, fresh incognito tab):
the page booted and `window.__wispcraftQol` existed; the panel opened, showed the keys `C`, `G`,
`R`, `Right Shift`, `Now: 4` for render distance, and "not joined to a server" for ping; the
brightness slider at 50% set `__wispcraftFullBright.brightness` to 50 and the state to 50; the full
bright checkbox wrote `wispcraft_fullbright` `0`/`1` and set `disabled` true/false; the render
distance button `8` rewrote `_eaglercraftX.g` to `renderDistance:8` while keeping
`simulationDistance` and other lines; the keystrokes HUD showed after the panel closed. The FPS
field stayed `--` in that tab because the preview tab was hidden and `requestAnimationFrame` does
not fire in a hidden tab; the zoom/mouse-scaling/sprint/pointer-lock paths are covered in
`test/client-qol.test.mjs` with a fake DOM (needs pointer lock, scales the transform and the mouse
delta by 1/scale, releases on unlock, dispatches only `ControlLeft` for sprint).

Not measured in that 2026-12-17 run: a live in-game zoom with a real pointer lock, a live join with
a rendered world, and an actual FPS count in a visible tab. The brightness lightmap mix is tested in
`test/seed-and-blob.test.mjs`.

## Full bright fixed for the 26.3 renderer (`play.html`, 2026-12-18)

Root cause and the new hook are described under "Full bright that works on servers" above: this
client's lightmap is computed from a `LightmapInfo` uniform block, not from a 16x16 texture upload,
so the old hook never rewrote anything.

Verified in the same local singleplayer world and profile, at midnight, with the page served from
this tree: G toggled full bright off and on through the page's key handler (`disabled` true -> mean
luminance 10.35; `disabled` false at 100% -> 18.67, 90th percentile 53); the settings panel opened
on Right Shift and listed `Hold key C`, `Zoom amount 4x`, `Toggle key G`, `Brightness / gamma
100%`; its brightness slider at 50% set `__wispcraftFullBright.brightness` and the QoL state to 50;
Escape closed the panel; holding C put `transform: scale(3.4195)` on the game canvas and releasing
it eased back toward 1.

Not measured: a real browser pointer lock. Headless Chrome 159 refused `requestPointerLock` with
`WrongDocumentError: The root document of this element is not valid for pointer lock`, and a normal
window could not be kept in front on the user's desktop. The pointer-lock flag was therefore held
open for the live key checks above by defining `document.pointerLockElement` for the test and
sending `pointerlockchange`; the same code path is covered by `test/client-qol.test.mjs` with a
fake DOM. Also not measured: a live join on a server (singleplayer only).

The hook tests in `test/seed-and-blob.test.mjs` drive a fake WebGL context: a 92-byte block on a
uniform buffer (as `Float32Array`, a sub-range, `bufferData`, and the `Int8Array` heap view the client
sends) is rewritten; a projection-sized block, an offset upload, a non-uniform target and another
size are left alone; the padding words pass through; 50% gives the midpoint blend; 0% leaves the
block; 100% gives white ambient; and full bright off from storage hands the context back untouched.

## Editor credit for Lunamix_ (`play.html`, `wispcraft.js`, `index.html`, 2026-12-22)

Lunamix_ is credited as the editor and owner of this client on top of
the original Eaglercraft, EaglercraftX 1.8, 26.x rewrite and Wispcraft credits, which stay intact:

- `README.md` has a Credits section naming Lunamix_ first and the original authors below.
- `index.html` shows `Edited by Lunamix_` under the launcher title.
- `wispcraft.js` (Wispcraft settings, About tab) shows the same line above the existing Wispcraft
  paragraph. This is bundle patch 29 in `tools/patch-wispcraft.mjs`.
- The client title screen shows `Rewritten by ArchMC | Edited by Lunamix_` as its second line, and
  the in-game Credits screen lists `Edited by Lunamix_` under `Made by ArchMC`.

Those two in-game strings live in the compiled TeaVM wasm string pool, an inline
`eag-inline-wasm-br` payload in `play.html`. The raw data after the pool (version JSON and the
en_US language JSON) is addressed by absolute memory offset in the wasm code, so changing a
string's length alone corrupts it at boot (`Game version information is corrupt`).
`tools/patch-credit.mjs` keeps every byte size identical: it lengthens the two credit strings by 54
characters in total and removes 54 leading indentation spaces from an internal Lua helper script
(`gl.program`) that also lives in the pool; Lua ignores indentation, so the helper behaves the same.
The pool, both data segments and the wasm module keep their exact sizes and addresses; only the
brotli payload and its `data-size` are replaced (base64 wrapped at 262,144 characters per line as
before). `node tools/patch-credit.mjs --check` verifies the credit and runs in `verify.yml`.

The edited payload is 16,076,572 brotli bytes (was 15,065,690); `play.html` grows from 43,635,640 to
44,983,489 bytes. Recompressing takes about 4-6 minutes, so this patch is run by hand, not in CI.

Measured in a fresh Chrome window (1280x665, visible window, served from this tree): the launcher
shows `Edited by Lunamix_` under `EAGLERCRAFT 26.3`; the Wispcraft settings About tab
shows the same bold line above the unchanged Wispcraft paragraph; the title screen shows
`Eaglercraft 26.3 (zeus/master)` and `Rewritten by ArchMC | Edited by Lunamix_` in the bottom-left
corner, clear of the bottom-right copyright line and of the QoL button; a real click on the
`Credits` link opens the Credits screen, which lists `Made by ArchMC` and then
`Edited by Lunamix_` above the unchanged EaglercraftX 1.8 contributors, Mojang lines
and buttons. `Singleplayer`, `Multiplayer`, `Options...` and `Mods` each open their screen and
Escape returns to the title; Options -> `Credits & Attribution...` -> `Credits` also reaches the
Credits screen. The only console output at error level is the same set the published build logs
(wireframe pipeline unsupported by the device, its optional-shader warning, the empty menu music
event, and - after opening Singleplayer - the integrated-server worker's failed `assets.epk`
download); the published unpatched build logs the same lines in this browser, so they predate this
change. Not measured: a full singleplayer world load on the patched payload, and other languages.

## QoL settings screen removed, UI tidy, account and skin on one page (2026-12-23)

Removed (this supersedes the "Client-side quality-of-life controls" section where it differs):

- The page's own "Client settings" button (bottom-right on the title screen), its panel, the Right
  Shift hotkey, key rebinding/capture, the keystrokes HUD, render-distance buttons, FPS/ping lines
  and notes are gone from the `<script id="wispcraft-qol">` block in `play.html`.
- Keys that remain (fixed, only while the game holds pointer lock): hold `C` = 4x zoom, `G` =
  full bright on/off (default on, 100%), `R` = toggle sprint (off). Stored `wispcraft_qol` values
  for `zoomAmount`, `brightness`, `fullBright` and `sprintLock` are still read and clamped; old
  key-binding, keystrokes and settings-key values are ignored. Full bright still honours
  `wispcraft_fullbright` and `?fullbright=0`.
- `test/client-qol.test.mjs` now asserts the old panel/button/hotkey/keystrokes/render-distance
  code is gone (the script creates no DOM element at all; Right Shift does nothing) and that the
  three keys behave as before.

Tidy fixes (no redesign):

- Launcher (`index.html`): the hint no longer prints the developer text `?device= to change` or
  `index.html?servers=1 to change`; it shows `Choose a server - the relay is the one in Wisp
  Settings. (computer · 16 GB RAM)` and `Opening <host>…`. `html, body` no longer lock the page to
  one screen (`height:100%;overflow:hidden` removed; the body has `min-height:100vh`), and at
  560 px and below the footer hint gets its own line above the two buttons.
- Wispcraft panel (`wispcraft.js`, bundle patches 30-32 in `tools/patch-wispcraft.mjs`): the About
  tab shows `java://` and `wss://` as inline code chips instead of read-only input boxes inside the
  sentence, the two sentences read normally and `etc..` is `etc.`; the device code on the sign-in
  line is a compact inline field and `#account_status` wraps; "An error occured" is now "An error
  occurred"; at 700 px and below the dialog uses `calc(100vw - 16px)` x `calc(100vh - 16px)`, the
  action buttons take the column width and the two columns stack.
- `play.html` overlays: the diagnostic boot line moved from bottom-left (where it covered the
  title screen credits) to top-right on wide screens (free on the title and Edit Profile screens)
  and top-left on phones (clear of the panel's close button); it auto-hides after 20 s while
  `window.__wispcraftBoot` keeps the text. The Java-server note uses the same dark-green monospace
  palette as the relay status line.

Merged account + skin page: no separate skin page or account management page existed in this
repository (checked the working tree, all branches, the full git history and the live site:
`skin.html`, `skins.html`, `account.html`, `account-management.html` all 404; the only skin editor
was the client's compiled Edit Profile screen). The Wispcraft **Settings** tab is now one page with
two columns: Wisp Server and Microsoft Accounts on the left (sign-in flow unchanged: same
device-code sentence, `#auth_code`, `#mslink`, Add/Renew/Remove buttons and account store), and a
**Skin** column on the right with a PNG upload (64x64, or legacy 64x32 completed by the client's
own converter), a front-view preview, Classic/Slim model, Apply skin and Reset to default.
Applying writes the client's own profile blob (`_eaglercraftX.p`, the same layout as the
account-skin seed: one skins entry, 16,384 A,R,G,B bytes, model 0/1, presetSkin -1, customSkin 0)
and reloads once (the existing reload budget guards it; while a sign-in code is on screen the panel
saves the skin and asks for a page reload). Reset writes the default profile blob. The bundle calls
`window.__wispcraftSkinUI` from the page, and `window.wispcraftSkin` holds the read/write/reset
tools. No dead link to any old skin page exists (none did); the compiled in-game Edit Profile
screen stays as it was (it also edits the username).

Measured in a headful Chrome 159 window at 1280x860 (viewport 1266x723) and phone emulation
390x844 / 360x640, served from this tree:

- Launcher `index.html?servers=1`: hint text as above; at 360x640 the body is 774 px tall against
  a 640 px viewport with overflow visible (the page scrolls) and no horizontal overflow
  (scrollWidth 360); at 390 px the footer hint gets its own line above the buttons.
- `play.html`: no `#wispcraft_qol_open`, `#wispcraft_qol_panel` or "Client settings" anywhere;
  `window.__wispcraftQol.keys` = C/G/R and state `{zoomAmount:4, fullBright:true, brightness:100,
  sprintLock:false}`. Wispcraft panel desktop: two columns; phone 390x844: panel 375x829,
  single-column `.cols` 342 px, "Add an account" button 342 px wide (one line), Apply/Reset 209 px
  each, scrollWidth 390 (no horizontal overflow).
- Skin column: uploading a 64x64 PNG set status `skin64.png loaded. Press Apply skin to use it.`,
  enabled Apply and drew 354 distinct colours in the preview; Apply wrote `_eaglercraftX.p`
  (22,112 chars, with skin data); with the sign-in code out of the way the status went
  `Skin applied. Reloading the page…` and the page reloaded (boot line `wispcraft boot 6 ·
  previous boot 63s ago · last self-reload: skin`; the panel then read the skin back with status
  `Showing the skin saved in this browser.`). After the boot-line move, a reloaded page showed
  `wispcraft boot 10 · previous boot 10s ago · last self-reload: none` at left 801 / right 1258 in
  a 1266 px viewport, top 8 (8 px from the right edge), and the element was gone later once the
  main thread was idle; `window.__wispcraftBoot` kept the text. While a code was on screen the panel
  said `Skin applied. Reload the page to see it.` and kept the saved skin. Reset wrote the
  default 208-char blob (`Default skin saved. Reload the page to see it.`) and the skin was gone
  after the next load. A 40x40 PNG was refused (`That image is 40×40. A skin must be a 64×64 PNG
  (or a legacy 64×32 PNG).`) with Apply disabled; `legacy64x32.png` loaded with
  `(legacy 64×32 skin completed)`.
- In-game: title, Options, Mods, Credits (still shows `Edited by Lunamix_`) and the
  Multiplayer caution screen opened at desktop; no QoL button over the title credits. The
  Wispcraft About tab shows the inline `java://`/`wss://` chips and the editor credit. The console
  log for the session held only lines already seen from the client: wireframe pipeline/shader
  warnings, the `minecraft:music.menu` empty sound event, the local favicon 404, and two
  `Failed to save options.txt` warnings while a world start and a menu click overlapped.
- Tests: `node --test` 259 pass / 0 fail (was 247; `test/client-qol.test.mjs` rewritten, new
  `test/account-skin-page.test.mjs`), and all pre-push checks exit 0.

Not done: no live in-game zoom with a real pointer lock (unit tests cover it), no live join on a
server, no phone-width run of the compiled canvas menus (mouse/touch input sent to the 390x844
canvas did not register; those screens are untouched compiled client code; the title screen and
all HTML overlays were checked at phone width), and no live Mojang sign-in (the relay times out
for login.microsoftonline.com in this environment, as before).

## Editor credit without a bracketed alias (2026-12-23)

Lunamix asked that the old in-game name in brackets after `Lunamix_` is not shown anywhere. Every
credit line now reads `Edited by Lunamix_` or names `Lunamix_` as the editor, and the old name is
removed from the project files (it is called the removed alias below):

- `README.md`: the title line is `Edited by **Lunamix_**.` and the Credits line is
  `**Editor and owner of this client and repository: Lunamix_.**`.
- `index.html`: the launcher credit is `<div class="credit">Edited by Lunamix_</div>`.
- `wispcraft.js` (Wispcraft Settings, About tab): patch 29 in `tools/patch-wispcraft.mjs` writes
  `<p><strong>Edited by Lunamix_</strong></p>` above the unchanged Wispcraft paragraph. A bundle
  that still carries the older bracketed line is migrated by matching that line's shape, never by
  the removed alias text.
- In-game wasm strings (`tools/patch-credit.mjs`): the Credits screen line is now
  `\nMade by ArchMC\nEdited by Lunamix_`; the title line stays
  `Rewritten by %s | Edited by Lunamix_`. The Credits string is 14 bytes shorter, and the same 14
  bytes are given back as leading indentation spaces to the internal Lua helper (`gl.program`) in
  the same pool, so the string pool, both data segments and the wasm module keep their exact sizes.
  `node tools/patch-credit.mjs --check` fails while the Credits line carries the old bracketed
  shape or the credit is missing. A page already patched with the bracketed line is migrated in
  place by the same run.
- The old name is gone from `PATCHES.md`, `tools/patch-credit.mjs`, `tools/patch-wispcraft.mjs`,
  `test/account-skin-page.test.mjs` and the other credit checks. `test/account-skin-page.test.mjs`
  now checks that every credit line names only `Lunamix_` and that no bracketed alias follows it.
- The original credits (lax1dude, ayanami2000, cire3, ArchMC, Wispcraft, MercuryWorkshop, Mojang)
  and the other words of each credit line stay unchanged.

Measured on `main` (2026-12-23): `node tools/patch-credit.mjs` rewrote the payload from 16,076,572
to 16,076,165 brotli bytes and gave 14 indentation spaces back to the Lua helper; the decompressed
wasm is 110,968,969 bytes, validates as a WebAssembly module, and its string pool holds
`\nMade by ArchMC\nEdited by Lunamix_` and `Rewritten by %s | Edited by Lunamix_` with no trace of
the removed alias. `node tools/patch-wispcraft.mjs --check` and
`node tools/patch-credit.mjs --check` exit 0; `node --test` passes.

## Wisp and skin settings moved into the Edit Profile panel (2026-12-26)

The Wisp relay field, the Microsoft account controls and the Skin column already live on one
Wispcraft page; that page is now the client's Edit Profile screen, and the separate Wispcraft
Settings entry is gone. The keys (hold C zoom, G full bright, R sprint), the Microsoft sign-in
flow and every credit are unchanged.

- `wispcraft.js` (patch 33 in `tools/patch-wispcraft.mjs`): the dialog header is
  `<h1>Edit Profile</h1>` (was `<h1>Wispcraft</h1>`), the separate `settings://` "Wispcraft
  Settings" server entry is no longer unshifted into the server list (the player's own list stays
  valid: `$I?.servers||($I.servers=[])`), and the two messages that named "Wispcraft Settings" now
  say "Edit Profile". `node tools/patch-wispcraft.mjs --check` fails while any of these is old.
- In-game wasm strings (`tools/patch-edit-profile.mjs`, new): the string-pool helper that makes
  the client show its own "Wisp Settings" button now returns false, so the compiled client does
  not add a separate entry; the six guidance strings that pointed at "Wisp Settings" now name
  "Edit Profile". The pool size is unchanged: the lower brotli repack is padded back into the
  internal Lua `gl.program` helper indentation. The repack uses brotli quality 9 so the run takes
  under two minutes (payload 16,076,165 -> 18,626,510 brotli bytes, `play.html` 44,971,724 ->
  48,372,197 chars); decompression and the client are the same. `--check` decompresses and
  verifies in about a second and fails while the entry or any guidance string is old.
- `play.html` (new inline script `wispcraft-edit-profile` after `wispcraft-qol`): the compiled
  client draws an Edit Profile icon on the title screen (first of three small icon buttons). A
  click or tap on that icon now opens the Wispcraft panel — Settings tab, raised above the game,
  skin column refreshed — and that one press is kept from the game. The hit box is computed from
  the canvas backing size, the canvas rect and the GUI scale (`guiScale` from `_eaglercraftX.g`
  when set, otherwise the automatic scale). Clicks elsewhere, a second click while the panel is
  open and clicks on the dialog itself pass through unchanged; desktop gets no new element.
- Stale "Wisp Settings" wording in page messages, the launcher hint
  (`Choose a server - the relay is set in Edit Profile.`) and the README now name Edit Profile.
  The README also carries Lunamix_'s rewritten text from `single-file` with the settings section
  updated.
- `tools/patch-edit-profile.mjs` is added to the `verify.yml` checks and the `AGENTS.md`
  checklist; `test/edit-profile-settings.test.mjs` is new and covers the panel markup, the
  removed entry, the hidden wasm entry, the click/touch hit test and the pass-through rules.

Checked on `main` (2026-12-26): `node tools/patch-edit-profile.mjs --check`,
`node tools/patch-wispcraft.mjs --check`, `node tools/check-launcher.mjs play.html` and
`node --test` pass. In the browser the title-screen Edit Profile icon opens the Edit Profile
screen and the panel shows the Wisp Server field, the Microsoft accounts controls, the Skin
column and the About credit.

## Mobile browsers: phone fit and touch controls (`play.html`, 2026-12-26)

The client already compiles its own on-screen touch controls (the `TouchControls26` GUI, the
`eaglerTouchControls` option, `touchstart`/`touchmove`/`touchend` handlers). Two page-level things
still stopped a phone from using them, and both are fixed in `play.html`:

- **No forced rotate screen.** The page drew a full-screen "Rotate your device" overlay for a
  coarse pointer in portrait (`#rotate_device`, CSS and markup), which covered the whole client
  until the phone was turned sideways. The overlay and its rule are removed, so the client reaches
  the title screen and its menus in portrait as well as landscape.
- **Safe-area and dynamic-viewport fit.** `#game_frame` is now fixed with the four
  `env(safe-area-inset-*)` insets (top, right, bottom, left) and `width/height: auto`, so the
  client renders inside the usable screen instead of under the notch, rounded corners or home bar;
  the client resize code follows the frame size (canvas backing stays `rect * devicePixelRatio`).
  A `100dvh` rule follows the browser's dynamic viewport height, and for screens 700 px wide or
  less the Wispcraft Edit Profile panel is sized to the dynamic viewport inside the safe area and
  still scrolls. On desktop every safe-area inset is 0, so the frame is the same full window as
  before and nothing changes.
- Touch controls stay the client's own: it decides with `navigator.maxTouchPoints > 0` and
  `(pointer: coarse)`, with `?touch=1` / `?touch=0` overrides, so a desktop browser gets none. The
  existing `wispcraft-edit-profile` tap path (title screen Edit Profile icon) is unchanged.
- `test/mobile-viewport-touch.test.mjs` is new: it checks the fit rules, that the rotate overlay
  is gone, that desktop falls back to inset 0, that the wasm still carries the touch controls GUI,
  option and touch event handlers, and it runs the client's own touch-detection helper against
  desktop, phone and `?touch=1` / `?touch=0` inputs.

Checked on `main` (2026-12-26) in headless Chrome with mobile emulation (390x844, DPR 3, touch,
iPhone user agent, `?touch=1`): the page boots to the client at 1170x2532 backing for a 390x844
rect, there is no rotate overlay, the Edit Profile panel fits 376x830 with scrolling, and the
menu flow (Edit Profile, Default Username, title screen, Multiplayer warning) fits the phone in
portrait. Landscape 844x390 was checked too. Joining a world could not be checked in that
environment because the integrated server worker fails to download `assets.epk` (also on the
live site before this change); the in-game touch controls still need a real phone test.

## Lag fixes: performance mode and crash-journal beat (`play.html`, 2026-12-26)

The client is a compiled Wasm bundle, so the page cannot edit its tick loop, chunk rebuild queue or
texture uploads. What it can change are the saved client options and its own work behind the
canvas. Client-side only, nothing sent to any server.

- **Performance mode script (`<script id="wispcraft-perf">`).** Reads and rewrites the client's saved
  options (`_eaglercraftX.g`, gzip + base64 of `key:value` lines) before `main([])` starts, waiting at
  most 2 s. Weak device = phone/tablet, `deviceMemory <= 4`, 2 cores or less, a software WebGL
  renderer (SwiftShader/llvmpipe/Software), or a last measured session under 24 FPS (saved by a
  light rAF sampler). Auto also caps `maxFps` at the display rate measured by 8 rAF frames
  (roughly 60/120/144 Hz). The client's defaults were `graphicsPreset "fast"`, `renderDistance 4`,
  `maxFps 120`, `enableVsync true`. A named preset rewrites the video options it owns at load, so the
  low path also selects the `custom` preset or the lowered values would be reset. Low path: render
  distance 2, simulation distance 4, `maxFps` 30 (phone) or 60, mipmaps 0, cloud range 16, weather
  radius 3, entity distance 0.5, AO off, V-Sync on, particles minimal, GL debug verbosity 0.
  Every change is recorded in `wispcraft_perf_backup` with its old value. **Full** and **Reset to
  defaults** restore only keys that still hold the value the page set, so later choices in the
  client's Options menu stay. Values the client rejects (for example `entityDistanceScaling 0.35`)
  are reset by the client itself; the tested values above are accepted.
- **Clear setting.** A small `Performance` button at the top-left opens a panel with Auto / Low /
  Full, Reset to defaults, this device's profile, the changes applied at boot and a Reload now
  button. It hides while the Edit Profile panel is open or the game holds the mouse (pointer lock).
- **Crash journal beat.** The 2 s heartbeat used to copy the last 120 log lines and telemetry and
  write `eaglercraft26.crashJournal.v2` to localStorage every 2 s behind the canvas. It now checks
  for a stall every 2 s but writes only on a stall, on a 15 s beat, on stage changes and when the
  tab hides. Measured in 32 s at the title screen: 4 journal writes instead of about 16.
- **Singleplayer worker (left as is).** In the test browser the integrated server worker's XHR for
  `assets.epk` returns HTTP 200 with 7,094,869 bytes, yet the compiled worker still throws
  `Could not download EPK file`. Absolute `assetsURI` entries and an ArrayBuffer-to-Uint8Array
  response shim in the worker did not change it, so the cause is inside the compiled worker and not
  a cheap page fix.

Measurements (headless Chrome 159, SwiftShader software rendering, 1280x720, `?perfdebug`, title
screen, average over each ~40-frame report): before, frame avg/max 84.26/750.20 ms (about 12 FPS),
render 51.05 ms, present 31.89 ms, pre-frame loop 137.71/819.30 ms, client tick 0.43 ms, JS heap
345 MB. After (auto, low settings active, `maxFps` capped 120 -> 60): frame avg 22.9 to 89.6 ms
across reports (software renderer noise), tick 0.10 to 0.29 ms, JS heap 343 MB. The title screen is
drawn by the software rasterizer, so these frame numbers are not a GPU measurement; the real
in-world effect of render distance 2, no mipmaps, cloud range 16 and the FPS cap needs a machine
with a GPU, a real phone, and a working singleplayer or server join.
- `test/performance-mode.test.mjs` checks the script, UI labels, low path values, weak-device and
display-cap logic, boot wait and the 15 s journal beat.
