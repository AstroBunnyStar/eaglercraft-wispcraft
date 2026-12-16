/**
 * Drives the SRV hook that `play.html` installs on WebSocket.prototype.send.
 *
 * The client's wisp socket is created with its own reference to the native WebSocket, so a page-level
 * window.WebSocket proxy never sees it (measured: no construction at all during a join) while every
 * instance shares the prototype. The hook therefore sits on the prototype, recognises the wisp CONNECT
 * a join opens with, and sends it to the `_minecraft._tcp` target instead of the name the player typed.
 *
 * These checks run the hook from the shipped page in a vm against crafted frames: the CONNECT must be
 * held for the answer, rewritten, and sent before anything the client queued behind it, while a
 * frame that is not a CONNECT is never touched and a lookup that never answers still releases the
 * frame unchanged.
 *
 * play.html is rebuilt from the payload, which drops local edits, so the last check also runs
 * `tools/patch-play-srv-hook.mjs --check`: a page rebuilt without the hook (or with an older one)
 * fails here instead of at a server join.
 *
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync("play.html", "utf8");
const check = (name, ok, detail) => assert.ok(ok, name + (detail ? ` [${detail}]` : ""));

const start = html.indexOf("(function () {\n    var proto = window.WebSocket && window.WebSocket.prototype;");
if (start < 0) throw new Error("the srv hook is missing from play.html");
const end = html.indexOf("  })();", start);
const hookSource = html.slice(start, end + "  })();".length);

function connectFrame(host, port = 25565) {
  const out = new Uint8Array(8 + host.length);
  out[0] = 1; /* CONNECT */
  out[4] = 1; /* stream id 1, little endian */
  out[5] = 1; /* TCP */
  out[6] = port & 0xff;
  out[7] = (port >> 8) & 0xff;
  for (let i = 0; i < host.length; i++) out[8 + i] = host.charCodeAt(i);
  return out;
}
function dataFrame(text) {
  const body = Uint8Array.from(text, (c) => c.charCodeAt(0));
  const out = new Uint8Array(5 + body.length);
  out[0] = 2; /* DATA */
  out[4] = 1; /* stream id 1 */
  out.set(body, 5);
  return out;
}
function hostOf(frame) {
  const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  let host = "";
  for (let i = 8; i < u8.length; i++) { if (!u8[i]) break; host += String.fromCharCode(u8[i]); }
  return { host, port: u8[6] | (u8[7] << 8), type: u8[0] };
}

/* one socket that records what actually went out, with the hook installed as the page installs it */
function makePage(answer, { hang = false } = {}) {
  const sent = [];
  const notes = [];
  const asked = [];
  class FakeSocket {
    send(frame) { sent.push(frame instanceof Uint8Array ? new Uint8Array(frame) : frame); }
  }
  const window = {
    WebSocket: FakeSocket,
    wispcraftNote: (m) => notes.push(String(m)),
  };
  const ctx = {
    window,
    Uint8Array, ArrayBuffer, Promise, String, RegExp, parseInt, setTimeout, clearTimeout, Math, Error,
    resolveSrv: (host) => {
      asked.push(host);
      return hang ? new Promise(() => {}) : Promise.resolve(answer(host));
    },
  };
  vm.createContext(ctx);
  vm.runInContext("var resolveSrv=this.resolveSrv;" + hookSource, ctx);
  return { socket: new FakeSocket(), sent, notes, asked, FakeSocket };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("the wisp CONNECT is sent to the srv target, ahead of what the client queued", async () => {
  const page = makePage(() => "geo.minemen.club");
  page.socket.send(connectFrame("minemen.club"));
  page.socket.send(dataFrame("handshake"));
  await sleep(20);

  check("the record is asked for the name the player typed", page.asked.join(",") === "minemen.club", page.asked.join(",") || "none");
  check("the join dials the record's target", page.sent.length === 2 && hostOf(page.sent[0]).host === "geo.minemen.club", JSON.stringify(page.sent.map(hostOf)));
  check("the target keeps the port", hostOf(page.sent[0]).port === 25565, String(hostOf(page.sent[0]).port));
  check("the rewritten frame is still a CONNECT for stream 1", hostOf(page.sent[0]).type === 1, String(hostOf(page.sent[0]).type));
  check("the queued DATA frame follows it unchanged",
    page.sent.length === 2 && Buffer.from(page.sent[1]).equals(Buffer.from(dataFrame("handshake"))),
    page.sent.length + " frames");
  check("the launcher log names the swap once", page.notes.join(" | ") === "srv minemen.club -> geo.minemen.club", page.notes.join(" | ") || "no notes");
});

test("a record with its own port replaces the port too", async () => {
  const page = makePage(() => "geo.example.net:25566");
  page.socket.send(connectFrame("example.net"));
  await sleep(20);
  check("the target host and port are both used",
    page.sent.length === 1 && hostOf(page.sent[0]).host === "geo.example.net" && hostOf(page.sent[0]).port === 25566,
    JSON.stringify(page.sent.map(hostOf)));
});

test("a host with no record keeps the address the player typed", async () => {
  const page = makePage(() => undefined);
  page.socket.send(connectFrame("plain.example.org"));
  await sleep(20);
  check("the frame goes out as written",
    page.sent.length === 1 && Buffer.from(page.sent[0]).equals(Buffer.from(connectFrame("plain.example.org"))),
    JSON.stringify(page.sent.map(hostOf)));
  check("nothing is claimed in the log", page.notes.length === 0, page.notes.join(" | "));
});

test("a lookup that never answers still releases the frame", async () => {
  const page = makePage(() => undefined, { hang: true });
  page.socket.send(connectFrame("slow.example.net"));
  page.socket.send(dataFrame("queued"));
  await sleep(50);
  check("nothing goes out while the record is pending", page.sent.length === 0, `${page.sent.length} frames`);
  await sleep(2600);
  check("the frame and its queue are released after the timeout",
    page.sent.length === 2 && hostOf(page.sent[0]).host === "slow.example.net", `${page.sent.length} frames`);
});

/* The lookup has two callers with a deadline of their own, and an answer that arrives after either
   is worth nothing: the launcher hands the tab over 3 s after a pick, and this hook releases the
   join's CONNECT after 2.5 s. All four providers therefore have to fit inside the smaller cap, and
   the two copies of the lookup (index.html for the launch, play.html's shell here) have to agree on
   the numbers - one of them drifting is the copy that misses. */
test("the lookup deadlines fit inside the hand-over and the hook's release", () => {
  const launcher = fs.readFileSync("index.html", "utf8");
  const pairs = [...`${launcher}\n${html}`.matchAll(/var SRV_ASK_MS = (\d+), SRV_TOTAL_MS = (\d+);/g)]
    .map((m) => ({ ask: Number(m[1]), total: Number(m[2]) }));
  check("both copies of the lookup carry the deadlines", pairs.length >= 2, `${pairs.length} copies`);
  check("every copy uses the same pair",
    pairs.length > 0 && pairs.every((p) => p.ask === pairs[0].ask && p.total === pairs[0].total),
    JSON.stringify(pairs));

  const handover = Number((/setTimeout\(function \(\) \{ done\(""\); \}, (\d+)\)/.exec(launcher) || [])[1]);
  const release = Number((/setTimeout\(function \(\) \{ go\(held\); \}, (\d+)\)/.exec(hookSource) || [])[1]);
  check("the launcher's hand-over deadline is found", handover > 0, String(handover));
  check("the hook's release deadline is found", release > 0, String(release));

  const { ask, total } = pairs[0] || {};
  check("the whole lookup fits inside the hand-over", total <= handover, `${total} vs ${handover} ms`);
  check("the whole lookup fits inside the hook's release", total <= release, `${total} vs ${release} ms`);
  check("all four providers fit in the total", total <= ask * 4, `${ask} ms x 4 vs ${total} ms`);
  check("each provider still gets a usable slice", total / 4 >= 250, `${total / 4} ms each`);
});

test("the tracked tool still finds the page's hook", () => {
  const run = spawnSync(process.execPath, ["tools/patch-play-srv-hook.mjs", "--check"], { encoding: "utf8" });
  check("the page carries the hook the tool applies", run.status === 0, `${run.stdout}${run.stderr}`);
});

test("only wisp CONNECT frames are looked at", async () => {
  const page = makePage(() => "geo.minemen.club");
  const data = dataFrame("accept: motd");
  page.socket.send(data);
  page.socket.send("a string frame");
  await sleep(20);
  check("an ordinary frame is passed straight through",
    page.sent.length === 2 && Buffer.from(page.sent[0]).equals(Buffer.from(data)) && page.sent[1] === "a string frame",
    `${page.sent.length} frames`);
  check("no lookup is made for it", page.asked.length === 0, page.asked.join(","));
});

/* The bundle's epoxy HTTPS client speaks through the same wisp socket and reuses its WebAssembly
   buffer the moment send() returns. Holding a port-443 CONNECT for a Minecraft SRV record sent a
   garbled frame, the relay closed the stream and the page showed "the relay kept failing this
   request (TLS handshake) for login.microsoftonline.com" at "Add an account" - measured on the
   published page, 2026-12-16, while the same ClientHello replayed byte for byte by hand returned a
   ServerHello in about 0.7 s. A port-443 CONNECT is therefore never held and never looked up. */
test("an HTTPS CONNECT on port 443 goes out at once, without a lookup", () => {
  const page = makePage(() => "geo.minemen.club");
  const connect = connectFrame("login.microsoftonline.com", 443);
  const hello = dataFrame("client hello");
  page.socket.send(connect);
  check("the CONNECT is sent synchronously", page.sent.length === 1 && hostOf(page.sent[0]).port === 443,
    `${page.sent.length} frames`);
  page.socket.send(hello);
  check("the TLS frame after it is not queued", page.sent.length === 2, `${page.sent.length} frames`);
  check("no SRV lookup is made for the sign-in host", page.asked.length === 0, page.asked.join(","));
});

test("a held frame the client overwrites after send still goes out intact", async () => {
  const page = makePage(() => "geo.minemen.club");
  const connect = connectFrame("minemen.club");
  const queued = dataFrame("handshake");
  page.socket.send(connect);
  page.socket.send(queued);
  connect.fill(0xee);
  queued.fill(0xee);
  await sleep(20);
  check("the CONNECT still names the record target", page.sent.length === 2 && hostOf(page.sent[0]).host === "geo.minemen.club",
    JSON.stringify(page.sent.map(hostOf)));
  check("the queued frame still carries its original bytes",
    page.sent.length === 2 && Buffer.from(page.sent[1]).equals(Buffer.from(dataFrame("handshake"))),
    page.sent.length + " frames");
});

test("a port-443 CONNECT while a join lookup is pending does not corrupt either", async () => {
  const page = makePage(() => undefined, { hang: true });
  const connect = connectFrame("slow.example.net");
  page.socket.send(connect);
  connect.fill(0xee);
  const https = connectFrame("login.microsoftonline.com", 443);
  page.socket.send(https);
  check("the HTTPS CONNECT is not queued behind the join", page.sent.length === 1 && hostOf(page.sent[0]).port === 443,
    `${page.sent.length} frames`);
  await sleep(20);
});
