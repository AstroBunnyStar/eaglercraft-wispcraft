/* The published site's play.html is a separate file and has no copy of index.html's relay module, so
   `window.WispRelays` is undefined there and rotation used to return without trying anything - the
   panel then said "after retrying on another relay" about a retry of the same relay. Rotation now
   takes the list the launcher stores, and tries more than one candidate. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const js = fs.readFileSync(new URL("../wispcraft.js", import.meta.url), "utf8");

function loadRotate({ win = {}, store = {}, switchOk = () => true } = {}) {
  const from = js.indexOf("A.__relayRotate=async function(){");
  const to = js.indexOf("A.repairRelay=function(", from);
  assert.ok(from > 0 && to > from, "the rotation helper is in the bundle");
  const source = js.slice(from, to);
  const moves = [];
  const A = {
    wispUrl: "wss://home.example/wisp/",
    moves,
    switchRelay: async (url) => { moves.push(url); return { ok: switchOk(url) }; },
  };
  new Function("A", "window", "localStorage", source)(A, win, store);
  return { A, moves };
}

test("the list the launcher stores moves the session off a relay that has no copy of the module", async () => {
  const store = {
    wispcraft_relay_list: JSON.stringify([
      "wss://home.example/wisp/",
      "wss://dead.example/wisp/",
      "wss://good.example/wisp/",
    ]),
  };
  const { A, moves } = loadRotate({ store });
  const moved = await A.__relayRotate();
  assert.equal(moved, "wss://dead.example/wisp/", "the first entry that is not the current relay");
  assert.deepEqual(moves, ["wss://dead.example/wisp/"], "the session is moved, not saved");
});

test("a candidate that will not come up does not end the search", async () => {
  const store = {
    wispcraft_relay_list: JSON.stringify([
      "wss://home.example/wisp/",
      "wss://dead.example/wisp/",
      "wss://good.example/wisp/",
    ]),
  };
  const { A, moves } = loadRotate({ store, switchOk: (url) => url !== "wss://dead.example/wisp/" });
  const moved = await A.__relayRotate();
  assert.equal(moved, "wss://good.example/wisp/", "the next entry is tried after the dead one");
  assert.deepEqual(moves, ["wss://dead.example/wisp/", "wss://good.example/wisp/"]);
});

test("the list the game page fetched itself is used when there is no stored one", async () => {
  const win = { wispcraftRelayList: ["wss://home.example/wisp/", "wss://fetched.example/wisp/"] };
  const { A } = loadRotate({ win, store: {} });
  assert.equal(await A.__relayRotate(), "wss://fetched.example/wisp/");
});

test("with no list anywhere the session is left alone", async () => {
  const { A, moves } = loadRotate({ store: {} });
  assert.equal(await A.__relayRotate(), null);
  assert.deepEqual(moves, [], "nothing is dialed without a list");
});
