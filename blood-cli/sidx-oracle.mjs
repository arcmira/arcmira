#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseSidx, findInitAndSidxBounds, selectSidxWindow } from "../dist/cli/clip/sidx.js";

const args = process.argv.slice(2);
let buf;
let bounds = false;
let startStr;
let endStr;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--file" && i + 1 < args.length) {
    buf = readFileSync(args[++i]);
  } else if (args[i] === "--hex" && i + 1 < args.length) {
    buf = Buffer.from(args[++i], "hex");
  } else if (args[i] === "--bounds") {
    bounds = true;
  } else if (args[i] === "--start" && i + 1 < args.length) {
    startStr = args[++i];
  } else if (args[i] === "--end" && i + 1 < args.length) {
    endStr = args[++i];
  }
}
if (!buf) {
  console.error("usage: sidx-oracle.mjs (--file PATH | --hex HEX) [--bounds | --start S --end E]");
  process.exit(2);
}
try {
  if (bounds) {
    process.stdout.write(JSON.stringify(findInitAndSidxBounds(buf)) + "\n");
  } else {
    const refs = parseSidx(buf);
    if (startStr !== undefined && endStr !== undefined) {
      process.stdout.write(JSON.stringify(selectSidxWindow(refs, Number(startStr), Number(endStr))) + "\n");
    } else {
      process.stdout.write(JSON.stringify(refs) + "\n");
    }
  }
} catch (err) {
  console.error(err?.message ?? String(err));
  process.exit(1);
}
