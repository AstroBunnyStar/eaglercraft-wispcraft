#!/usr/bin/env node
/**
 * diagnose.html has to work as one file on a school computer: no site next to it, no second copy of
 * the relay module to fetch. So it carries index.html's module inline, between the same
 * `<relay-probe>` markers. An inline copy drifts silently after a relay change, and then the check
 * page tests relays the launcher no longer uses, which reads as a network fault.
 *
 *   node tools/sync-diagnose.mjs            # replace the copy with index.html's module
 *   node tools/sync-diagnose.mjs --check    # 1 = the copy is not index.html's module
 *
 * Exit codes: 0 in step, 1 out of step (--check only), 2 the page lost its markers.
 */
import fs from "node:fs";

import { START, END, relaySource } from "./relay-source.mjs";

const page = "diagnose.html";
const html = fs.readFileSync(page, "utf8");
const from = html.indexOf(START);
const to = html.indexOf(END);
if (from < 0 || to < from) {
  console.error(`[fail] ${page}: the relay probe markers are missing (expected ${START} ... ${END})`);
  process.exit(2);
}

const module = relaySource("index.html");
const carried = html.slice(from + START.length, to);

if (process.argv.includes("--check")) {
  if (carried === module) {
    console.log(`[ok]   ${page}: relay probe is index.html's module (${module.length} B)`);
    process.exit(0);
  }
  console.error(`[fail] ${page}: relay probe differs from index.html; run node tools/sync-diagnose.mjs`);
  process.exit(1);
}

if (carried === module) {
  console.log(`[ok]   ${page}: already carries index.html's module`);
  process.exit(0);
}

fs.writeFileSync(page, html.slice(0, from + START.length) + module + html.slice(to));
console.log(`[ok]   ${page}: relay probe replaced with index.html's module (${module.length} B)`);
