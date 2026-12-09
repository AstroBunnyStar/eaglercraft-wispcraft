/**
 * Guards the sign-in pre-flight shipped inside index.html:
 *   - the embedded ClientHello is a well-formed TLS record for the sign-in host;
 *   - a ServerHello record passes, even when a relay splits it across DATA packets;
 *   - a TLS alert, plain text or a handshake that is not a ServerHello fails;
 *   - a silent traffic test is retried once before a relay is called unusable.
 *
 * The page's inline relay module is cut out of index.html and loaded in a vm with a fake window
 * and WebSocket, so these tests drive the code the browser runs rather than a copy of it.
 * Run with: node --test
 */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { relaySource } from "../tools/relay-source.mjs";

const SOURCE = relaySource();
const HOST = "login.microsoftonline.com";

const CONTINUE = 3, DATA = 2;

/* ---------------------------------------------------------------- wire format ---- */

/** [type][streamID u32 LE][payload] - the layout both Wisp versions share. */
function packet(type, stream, payload) {
  const out = Buffer.alloc(5 + payload.length);
  out[0] = type;
  out.writeUInt32LE(stream, 1);
  payload.copy(out, 5);
  return out;
}

const toArrayBuffer = (buf) => {
  const out = new ArrayBuffer(buf.length);
  new Uint8Array(out).set(buf);
  return out;
};

/** A TLS 1.2 ServerHello record: the first thing Microsoft's endpoint returns. */
function serverHello() {
  const body = Buffer.alloc(38);
  body[0] = 3; body[1] = 3;                 // TLS 1.2
  body.fill(0x5a, 2, 34);                   // random
  body[34] = 0;                             // empty session id
  body.writeUInt16BE(0xc02f, 35);           // TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256
  body[37] = 0;                             // no compression
  const message = Buffer.concat([Buffer.from([2, 0, 0, body.length]), body]);
  const record = Buffer.alloc(5 + message.length);
  record[0] = 22; record[1] = 3; record[2] = 3;
  record.writeUInt16BE(message.length, 3);
  message.copy(record, 5);
  return record;
}

const tlsAlert = () => Buffer.from([21, 3, 3, 0, 2, 2, 40]);

/* ------------------------------------------------------------- fake relay ---- */

const HTTP_REPLY = packet(DATA, 1, Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));

/**
 * Replies with the stream-0 greeting, then answers the first CONNECT: on port 443 with the next
 * sign-in scenario (each attempt takes the next entry), on port 80 with a plain HTTP reply.
 */
let scenario = { signin: [], traffic: [true], mc: [] };
let signinAttempts = 0;
let trafficAttempts = 0;
let mcAttempts = 0;

/* Socket accounting for the concurrency tests. A probe opens one socket per stream, so a relay in
   flight costs two; counting live sockets measures how many relays the pool has open. The set is
   replaced rather than emptied, so a socket left over from an earlier test cannot decrement into
   the next test's count. */
let liveSockets = new Set();
let peakSockets = 0;
let openedSockets = 0;
let startedUrls = new Set();
/* Relays in this set greet the socket and then die without ever answering a probe, so a sweep that
   waits on them runs into its timeouts while a sweep that stops on an answer does not start them. */
let stallUrls = new Set();
/* Relays in this set open the socket and never answer at all - a filter that drops packets rather
   than refusing them, which is the case where every probe costs its full timeouts. */
let hangUrls = new Set();

function resetSockets() {
  liveSockets = new Set();
  peakSockets = 0;
  openedSockets = 0;
  startedUrls = new Set();
  stallUrls = new Set();
  hangUrls = new Set();
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.stream = null;
    this.replies = [];
    FakeSocket.last = this;
    openedSockets++;
    startedUrls.add(url);
    liveSockets.add(this);
    peakSockets = Math.max(peakSockets, liveSockets.size);
    if (stallUrls.has(url)) {
      this.stalled = true;
      setTimeout(() => { if (this.onclose) this.onclose(); }, 60);
    }
    queueMicrotask(() => {
      if (this.readyState === 3) return;
      this.readyState = 1;
      if (this.onopen) this.onopen();
      this.deliver([packet(CONTINUE, 0, Buffer.alloc(0))]);
    });
  }
  send(bytes) {
    this.sent.push(Buffer.from(bytes));
    if (!this.stream) {
      const port = this.sent[0].readUInt16LE(6);
      this.stream = port === 443 ? "signin" : port === 25565 || port === 25566 ? "mc" : "traffic";
      this.replies = this.stream === "signin"
        ? scenario.signin[signinAttempts++] || []
        : this.stream === "mc"
          ? scenario.mc[mcAttempts++] || []
          : (scenario.traffic[trafficAttempts++] ? [HTTP_REPLY] : []);
    }
    if (this.sent.length === 2 && !this.stalled && !hangUrls.has(this.url)) this.deliver(this.replies);
  }
  close() { liveSockets.delete(this); this.readyState = 3; }
  deliver(chunks) {
    for (const chunk of chunks) {
      queueMicrotask(() => { if (this.onmessage) this.onmessage({ data: toArrayBuffer(chunk) }); });
    }
  }
}

function load(options = {}) {
  const sandbox = { window: {}, URL, atob, WebSocket: FakeSocket, setTimeout, clearTimeout };
  /* the launcher reads the browser's own link estimate; a sandbox without it is the Firefox/Safari
     case, where every budget stays exactly as measured on a fast link */
  if (options.connection) sandbox.navigator = { connection: options.connection };
  /* the launcher's device profile cuts the sweep on a phone or a 4 GB machine; a sandbox without one
     is the desktop case */
  if (options.device) sandbox.window.WispDevice = options.device;
  /* a compressed clock for the one case that must run the whole list: every deadline keeps its
     order against the others because they all share the divisor */
  if (options.scale) sandbox.setTimeout = (fn, ms) => setTimeout(fn, Math.max(1, Math.round(ms / options.scale)));
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: "index.html" });
  const relays = sandbox.window.WispRelays;
  assert.ok(relays && relays.probeSignIn && relays.signinHello, "the page exposes the probe");
  return relays;
}

async function probe(replies, timeout = 500) {
  scenario = { signin: [replies], traffic: true };
  signinAttempts = 0;
  const relays = load();
  const result = await relays.probeSignIn("wss://relay.example/wisp/", timeout);
  return { result, socket: FakeSocket.last, relays };
}

/**
 * Runs the full probe (traffic + sign-in). `traffic` is one boolean per traffic attempt (true = the
 * relay answers with HTTP), so a test can make the first attempt silent and the retry answer.
 */
async function fullRelay(signinTries, { traffic = true, mc = [], timeout = 500 } = {}) {
  const tries = typeof traffic === "boolean" ? [traffic, traffic, traffic] : traffic;
  scenario = { signin: signinTries, traffic: tries, mc };
  signinAttempts = 0;
  trafficAttempts = 0;
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probe("wss://relay.example/wisp/", timeout);
  return { result, attempts: signinAttempts, trafficAttempts, mcAttempts, relays };
}

/* --------------------------------------------------------- ClientHello parsing ---- */

/** Returns the SNI host name from a ClientHello record, or null when it carries none. */
function serverName(bytes) {
  let at = 9;                                          // skip record header + handshake header
  at += 2 + 32;                                        // client_version, random
  at += 1 + bytes[at];                                 // session id
  at += 2 + bytes.readUInt16BE(at);                    // cipher suites
  at += 1 + bytes[at];                                 // compression methods
  const extensions = bytes.readUInt16BE(at);
  at += 2;
  assert.equal(at + extensions, bytes.length, "extension block ends exactly at the record end");
  const end = at + extensions;
  while (at < end) {
    const type = bytes.readUInt16BE(at);
    const length = bytes.readUInt16BE(at + 2);
    at += 4;
    if (type === 0) {
      assert.equal(bytes.readUInt16BE(at) + 2, length, "server_name list fills the extension");
      assert.equal(bytes[at + 2], 0, "name type is host_name");
      const name = bytes.readUInt16BE(at + 3);
      assert.equal(5 + name, length, "the list holds exactly one name");
      return bytes.subarray(at + 5, at + 5 + name).toString("latin1");
    }
    at += length;
  }
  return null;
}

/* ---------------------------------------------------------------------- tests ---- */

test("the embedded ClientHello is a valid TLS record for the sign-in host", () => {
  const relays = load();
  const bytes = Buffer.from(relays.signinHello());

  assert.equal(bytes[0], 22, "content type is handshake");
  assert.equal(bytes[1], 3, "record version major is 3");
  assert.ok(bytes[2] >= 1 && bytes[2] <= 3, `record version minor is plausible (${bytes[2]})`);
  assert.equal(bytes.readUInt16BE(3), bytes.length - 5, "record length covers the handshake message");
  assert.equal(bytes[5], 1, "handshake type is ClientHello");
  assert.equal(
    (bytes[6] << 16) | (bytes[7] << 8) | bytes[8],
    bytes.length - 9,
    "handshake length covers the body",
  );
  assert.deepEqual([...bytes.subarray(9, 11)], [3, 3], "client version is TLS 1.2");
  assert.equal(serverName(bytes), relays.signinHost, "SNI matches the host the probe CONNECTs to");
  assert.equal(relays.signinHost, HOST, "the probe targets the Microsoft sign-in host");
});

test("a ServerHello record passes and the probe sends the captured hello", async () => {
  const { result, socket, relays } = await probe([packet(DATA, 1, serverHello())]);

  assert.equal(result.ok, true, "ServerHello is a completed handshake");

  const connect = socket.sent[0];
  assert.equal(connect[0], 0x01, "first packet is CONNECT");
  assert.equal(connect.readUInt32LE(1), 1, "stream 1");
  assert.equal(connect[5], 0x01, "stream type TCP");
  assert.equal(connect.readUInt16LE(6), 443, "port 443");
  assert.equal(connect.subarray(8).toString("latin1"), HOST, "connected to the sign-in host");

  const hello = socket.sent[1];
  assert.equal(hello[0], DATA, "second packet is DATA");
  assert.equal(hello.readUInt32LE(1), 1, "on the same stream");
  assert.deepEqual([...hello.subarray(5)], [...relays.signinHello()], "the captured hello is sent verbatim");
});

test("a ServerHello split across DATA packets still passes", async () => {
  const hello = serverHello();
  const { result } = await probe([
    packet(DATA, 1, hello.subarray(0, 4)),
    packet(DATA, 1, hello.subarray(4, 10)),
    packet(DATA, 1, hello.subarray(10)),
  ]);

  assert.equal(result.ok, true, "the record is accumulated, not judged by its first packet");
});

test("a TLS alert is a refusal, not a completed handshake", async () => {
  const { result } = await probe([packet(DATA, 1, tlsAlert())]);

  assert.equal(result.ok, false, "an alert means Microsoft refused the connection");
});

test("a failed sign-in handshake is retried once and the retry decides", async () => {
  const { result, attempts } = await fullRelay([[packet(DATA, 1, tlsAlert())], [packet(DATA, 1, serverHello())]]);

  assert.equal(attempts, 2, "the alert was retried, not believed");
  assert.equal(result.ok, true, "traffic still passes");
  assert.equal(result.signin, true, "the second handshake succeeded");
});

test("a relay is labelled sign-in fails only after both attempts fail", async () => {
  const { result, attempts } = await fullRelay([[packet(DATA, 1, tlsAlert())], [packet(DATA, 1, tlsAlert())]]);

  assert.equal(attempts, 2, "exactly one retry, no loop");
  assert.equal(result.signin, false, "two failures are evidence");
});

test("a relay that signs in first time is not retried", async () => {
  const { result, attempts } = await fullRelay([[packet(DATA, 1, serverHello())], [packet(DATA, 1, tlsAlert())]]);

  assert.equal(attempts, 1, "no second handshake");
  assert.equal(result.signin, true);
});

test("a relay that cannot proxy is not retried for sign-in", async () => {
  const { result, attempts } = await fullRelay([[packet(DATA, 1, tlsAlert())], [packet(DATA, 1, serverHello())]], { traffic: false });

  assert.equal(attempts, 1, "traffic already failed, so sign-in cannot count");
  assert.equal(result.ok, false);
  assert.equal(result.signin, false);
});

test("a silent traffic test is retried once and the retry decides", async () => {
  const { result, trafficAttempts } = await fullRelay([[packet(DATA, 1, serverHello())]], { traffic: [false, true] });

  assert.equal(trafficAttempts, 2, "the silent answer was retried");
  assert.equal(result.ok, true, "the second request carried traffic");
  assert.equal(result.signin, true);
});

test("a relay that fails traffic twice is labelled cannot proxy", async () => {
  const { result, trafficAttempts } = await fullRelay([[packet(DATA, 1, tlsAlert())]], { traffic: [false, false] });

  assert.equal(trafficAttempts, 2, "exactly one traffic retry, no loop");
  assert.equal(result.ok, false);
  assert.equal(result.signin, false);
});

test("a relay that carries traffic first time does not retry it", async () => {
  const { result, trafficAttempts } = await fullRelay([[packet(DATA, 1, serverHello())]], { traffic: [true] });

  assert.equal(trafficAttempts, 1, "no second request");
  assert.equal(result.ok, true);
  assert.equal(result.signin, true);
});

test("a handshake that failed while traffic was down is retried once traffic passes", async () => {
  const { result, attempts, trafficAttempts } = await fullRelay(
    [[packet(DATA, 1, tlsAlert())], [packet(DATA, 1, serverHello())]],
    { traffic: [false, true] },
  );

  assert.equal(trafficAttempts, 2, "traffic was retried");
  assert.equal(attempts, 2, "the stale handshake failure was not believed");
  assert.equal(result.signin, true);
});

/* ------------------------------------------------------- Minecraft-only relays ---- */

/* A server's status reply, as the relay would carry it: packet framing, packet id 0, then the JSON. */
function statusReply(json = '{"version":{"name":"1.8.9","protocol":47},"players":{"max":100,"online":3}}') {
  const text = Buffer.from(json);
  return packet(DATA, 1, Buffer.concat([Buffer.from([0x00, text.length]), text]));
}

/** Reads the handshake the probe sent, so a test can check the bytes the server would see. */
function statusHandshake(bytes) {
  let at = 0;
  const varint = () => {
    let value = 0, shift = 0, byte;
    do {
      byte = bytes[at++];
      value |= (byte & 0x7f) << shift;
      shift += 7;
    } while (byte & 0x80);
    return value >>> 0;
  };
  const length = varint();
  const end = at + length;
  const id = varint();
  const protocol = varint();
  const hostLength = varint();
  const host = bytes.subarray(at, at + hostLength).toString("latin1");
  at += hostLength;
  const port = bytes.readUInt16BE(at);
  at += 2;
  const nextState = varint();
  assert.equal(at, end, "the handshake frame ends where its length prefix says");
  return { id, protocol, host, port, nextState, tail: [...bytes.subarray(end)] };
}

test("a relay that refuses port 80 is still usable when it carries Minecraft", async () => {
  const { result, trafficAttempts, mcAttempts: mcTries } = await fullRelay(
    [[packet(DATA, 1, serverHello())]],
    { traffic: false, mc: [[statusReply()]] },
  );

  assert.equal(trafficAttempts, 2, "the HTTP test was retried as before");
  assert.equal(mcTries, 1, "then the same relay was asked for a status ping");
  assert.equal(result.ok, true, "a Minecraft answer is traffic this client can use");
  assert.equal(result.via, "minecraft", "and the verdict says which test passed");
  assert.equal(result.signin, true, "the sign-in preference still applies");
});

test("a relay that answers neither the HTTP test nor Minecraft is unusable", async () => {
  const { result, mcAttempts: mcTries } = await fullRelay(
    [[packet(DATA, 1, serverHello())]],
    { traffic: false, mc: [] },
  );

  assert.equal(mcTries, 1, "the fallback ran");
  assert.equal(result.ok, false, "two refusals are evidence");
  assert.equal(result.via, undefined, "no path was credited");
});

test("a status reply that is not JSON does not make a relay usable", async () => {
  const { result } = await fullRelay(
    [[packet(DATA, 1, serverHello())]],
    { traffic: false, mc: [[packet(DATA, 1, Buffer.from("closed"))]] },
  );

  assert.equal(result.ok, false, "only the status object counts");
});

test("the Minecraft probe sends a status handshake for 25565", async () => {
  scenario = { signin: [], traffic: [true], mc: [[statusReply()]] };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeMinecraft("wss://relay.example/wisp/", 500);

  assert.equal(result.ok, true);
  const socket = FakeSocket.last;
  const connect = socket.sent[0];
  assert.equal(connect[0], 0x01, "first packet is CONNECT");
  assert.equal(connect.readUInt16LE(6), 25565, "the Minecraft port");
  assert.equal(connect.subarray(8).toString("latin1"), relays.mcHost, "the host the handshake names");

  const data = socket.sent[1];
  assert.equal(data[0], DATA, "second packet is DATA");
  const handshake = statusHandshake(data.subarray(5));
  assert.equal(handshake.id, 0, "packet id 0 is the handshake");
  assert.equal(handshake.protocol, 47, "1.8, the version this client speaks");
  assert.equal(handshake.host, relays.mcHost, "the address is in the handshake");
  assert.equal(handshake.port, 25565, "and in the handshake's port field");
  assert.equal(handshake.nextState, 1, "next state 1 is a status request");
  assert.deepEqual(handshake.tail, [0x01, 0x00], "followed by the one-byte status request");
  assert.equal(relays.mcHost, "mc.hypixel.net", "the always-on server the sweep also used");
});

test("probeBest hands back a relay that can carry the session", async () => {
  const hello = [packet(DATA, 1, serverHello())];
  scenario = { signin: Array.from({ length: 30 }, () => hello), traffic: Array(30).fill(true) };
  signinAttempts = 0;
  trafficAttempts = 0;
  const relays = load();
  const best = await relays.probeBest(500, 100, true);

  assert.ok(best && best.ok && best.signin, "the relay returned can proxy and sign in");
});

test("probeBest probes a bounded number of relays at once and stops on the answer", async () => {
  const hello = [packet(DATA, 1, serverHello())];
  resetSockets();
  scenario = { signin: Array.from({ length: 140 }, () => hello), traffic: Array(140).fill(true) };
  signinAttempts = 0;
  trafficAttempts = 0;
  const relays = load();
  const limit = relays.probeLimit;
  assert.ok(Number.isInteger(limit) && limit >= 1 && limit < relays.LIST.length,
    `the cap is a fraction of the list (${limit} of ${relays.LIST.length})`);
  /* everything past the first wave never answers, so a launch that waited for the list would sit on
     its timeouts instead of returning the relay it already has */
  stallUrls = new Set(relays.LIST.slice(limit));
  const startedAt = Date.now();
  let best, elapsed;
  try {
    best = await relays.probeBest(500, 50, true);
    elapsed = Date.now() - startedAt;
  } finally {
    stallUrls = new Set();
  }

  assert.ok(best && best.ok, "a relay that can carry the session is returned");
  assert.ok(elapsed < 400, `the launch answered in ${elapsed} ms, not after a sweep of timeouts`);
  assert.ok(peakSockets <= limit * 2, `${peakSockets} sockets open at once for a cap of ${limit} relays`);
  assert.ok(peakSockets >= 4, `probes still run in parallel (${peakSockets} sockets)`);

  const atAnswer = startedUrls.size;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(startedUrls.size, atAnswer, "the pool started no further relay after the answer");
  assert.ok(atAnswer < relays.LIST.length, `${atAnswer} of ${relays.LIST.length} relays were started`);
});

test("the launch backstop covers the whole list, so a hang is not read as \"nothing works\"", async () => {
  /* every relay accepts the socket and says nothing: this is the network where the flat 11 s
     backstop ended the launch after 16 of 53 relays. The page after the launcher now trusts a miss,
     so the launch may only call it a miss when the list was asked in full. */
  resetSockets();
  scenario = { signin: [], traffic: [], mc: [] };
  signinAttempts = 0;
  trafficAttempts = 0;
  mcAttempts = 0;
  const relays = load({ scale: 20 });
  hangUrls = new Set(relays.LIST);
  let best;
  try {
    best = await relays.probeBest(3000, 500, true);
  } finally {
    hangUrls = new Set();
  }

  assert.equal(best, null, "no relay answered");
  assert.equal(startedUrls.size, relays.LIST.length,
    `${startedUrls.size} of ${relays.LIST.length} relays were asked before the answer`);
});

test("probeAll's deadline is one relay chain per wave, so a slow link keeps the tail", async () => {
  /* A 400 ms link triples every budget, and every relay here hangs: the traffic test costs 12 s, its
     retry 3 s, then the handshake test 12 s and its retry 3 s - about 30 s for one relay. A deadline
     of one probe timeout per wave (12.5 s) answered with a quarter of the list, which is what
     tools/probe-relay.mjs reported as the network's verdict. */
  resetSockets();
  scenario = { signin: [], traffic: [], mc: [] };
  signinAttempts = 0;
  trafficAttempts = 0;
  mcAttempts = 0;
  const relays = load({ scale: 40, connection: { rtt: 400 } });
  hangUrls = new Set(relays.LIST);
  let all;
  try {
    all = await relays.probeAll(4000);
  } finally {
    hangUrls = new Set();
  }

  assert.equal(all.length, relays.LIST.length,
    `${all.length} of ${relays.LIST.length} relays came back before the sweep gave up`);
  assert.ok(all.every((r) => r && r.ok === false), "each one is a settled failure, not a missing entry");
});

test("probeAll still reports one verdict per relay, a wave at a time", async () => {
  const hello = [packet(DATA, 1, serverHello())];
  scenario = { signin: Array.from({ length: 140 }, () => hello), traffic: Array(140).fill(true) };
  signinAttempts = 0;
  trafficAttempts = 0;
  resetSockets();
  const relays = load();

  const all = await relays.probeAll(500);

  assert.equal(all.length, relays.LIST.length, "every relay in the list was probed");
  assert.ok(all.every((r) => r.ok), "every verdict settled");
  assert.ok(peakSockets <= relays.probeLimit * 2,
    `${peakSockets} sockets open at once for a cap of ${relays.probeLimit} relays`);
});

test("plain text and a handshake that is not a ServerHello both fail", async () => {
  const http = await probe([packet(DATA, 1, Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"))]);
  assert.equal(http.result.ok, false, "a plain response is not TLS");

  const certificate = serverHello();
  certificate[5] = 11;                                  // handshake type: Certificate
  const wrong = await probe([packet(DATA, 1, certificate)]);
  assert.equal(wrong.result.ok, false, "only a ServerHello proves the handshake started");
});

/* ------------------------------------------------------- live directory rows ---- */

test("the directory probe asks one server for its status and reads the reply", async () => {
  scenario = { signin: [], traffic: [true], mc: [[statusReply()]] };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeServer("wss://relay.example/wisp/", "play.originrealms.com", 25566, 500);

  assert.equal(result.ok, true, "the row answered");
  assert.equal(result.status.version.protocol, 47, "the reply is parsed, not just seen");
  assert.equal(result.status.players.online, 3);

  const socket = FakeSocket.last;
  assert.equal(socket.sent.length, 2, "one CONNECT and one handshake - no second request");
  const connect = socket.sent[0];
  assert.equal(connect.readUInt16LE(6), 25566, "the row's own port");
  assert.equal(connect.subarray(8).toString("latin1"), "play.originrealms.com", "the row's own host");
  const handshake = statusHandshake(socket.sent[1].subarray(5));
  assert.equal(handshake.host, "play.originrealms.com", "the address the server sees is the row's");
  assert.equal(handshake.port, 25566, "and so is the port");
  assert.equal(handshake.protocol, 47);
  assert.equal(mcAttempts, 1, "one request for the row, no retry");
});

test("a status reply split across DATA packets is read once it is whole", async () => {
  const payload = statusReply().subarray(5);
  scenario = {
    signin: [],
    traffic: [true],
    mc: [[packet(DATA, 1, payload.subarray(0, 12)), packet(DATA, 1, payload.subarray(12))]],
  };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeServer("wss://relay.example/wisp/", "example.net", 25565, 500);

  assert.equal(result.ok, true, "the two halves are one reply");
  assert.equal(result.status.players.online, 3);
});

test("a raw control character in the MOTD costs the MOTD, not the answer", async () => {
  /* a real server puts one in its MOTD; control characters are illegal inside a JSON string, so the
     reply is re-parsed with them replaced - otherwise the row loses the protocol it reports */
  scenario = { signin: [], traffic: [true], mc: [[statusReply("{\"players\":{\"online\":7},\"description\":{\"text\":\"a\u000bb\"}}")]] };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeServer("wss://relay.example/wisp/", "example.net", 25565, 500);

  assert.equal(result.ok, true, "the relay carried the status object");
  assert.equal(result.status.players.online, 7, "the rest of the reply survives");
});

test("a balanced reply that is not JSON is still an answer, without details", async () => {
  scenario = { signin: [], traffic: [true], mc: [[statusReply("{\"players\":{\"online\":}}")]] };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeServer("wss://relay.example/wisp/", "example.net", 25565, 500);

  assert.equal(result.ok, true, "the relay carried a status object");
  assert.equal(Object.keys(result.status).length, 0, "only the details are lost");
});

/* -------------------------------------------------------------- link budgets ---- */

test("a high-latency link is given a longer budget, a fast one is not", () => {
  const fast = load({ connection: { rtt: 50, effectiveType: "4g" } });
  assert.equal(fast.timeBudget(4000), 4000, "a 50 ms link keeps the measured budget");

  const slow = load({ connection: { rtt: 400, effectiveType: "3g" } });
  assert.equal(slow.timeBudget(4000), 12000, "400 ms round trips get three times the budget");
  assert.equal(slow.timeBudget(12000), 15000, "and the cap still bounds one dead relay");
  assert.equal(slow.timeBudget(1000), 3000, "the scale itself stops at three");

  assert.equal(load().timeBudget(3500), 3500, "a browser with no estimate changes nothing");
  assert.equal(load({ connection: { rtt: 0 } }).timeBudget(3500), 3500, "a zero estimate means unknown");
});

test("a metered or 2G link opens fewer sockets at once", () => {
  const fast = load({ connection: { rtt: 50, effectiveType: "4g" } });
  assert.equal(fast.probeCap(), fast.probeLimit, "Wi-Fi and 4G keep the measured wave");
  assert.equal(load().probeCap(), fast.probeLimit, "a browser with no estimate keeps it too");
  assert.equal(load({ connection: { effectiveType: "3g" } }).probeCap(), fast.probeLimit, "3G keeps it");

  assert.equal(load({ connection: { saveData: true, effectiveType: "4g" } }).probeCap(), 3,
    "save-data asks for the smaller wave");
  assert.equal(load({ connection: { effectiveType: "2g" } }).probeCap(), 3, "2G gets the smaller wave");
  assert.equal(load({ connection: { effectiveType: "slow-2g" } }).probeCap(), 3, "and so does slow-2g");

  assert.equal(load({ device: { small: true }, connection: { rtt: 50, effectiveType: "4g" } }).probeCap(), 3,
    "a phone or a 4 GB machine gets the smaller wave even on Wi-Fi");
  assert.equal(load({ device: { small: false }, connection: { rtt: 50, effectiveType: "4g" } }).probeCap(),
    fast.probeLimit, "a desktop profile keeps the measured wave");
});

test("a relay that closes the row's stream reports no answer", async () => {
  scenario = { signin: [], traffic: [true], mc: [] };
  mcAttempts = 0;
  const relays = load();
  const result = await relays.probeServer("wss://relay.example/wisp/", "example.net", 25565, 300);

  assert.equal(result.ok, false, "a closed stream is not an answer");
  assert.equal(result.status, null, "and carries no reply");
});
