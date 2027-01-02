#!/usr/bin/env node
/**
 * Cross-platform verification suite for the C23 native arcmira CLI (`native-cli/`).
 *
 * Verifies:
 *   1. Provenance, SHA-256 digests, system libcurl dynamic linkage, and gzipped size budget
 *   2. Static audit (no hardcoded fixture strings, no custom TLS/shell/dlopen) + ASan/UBSan clean run
 *   3. Canary perturbation check on CLI and sidx oracles
 *   4. 68-case CLI differential parity against Node dist/cli/main.js + sidx parity + 14 malformed sidx cases
 *      + HTTP transport hardening (256 KB body, chunked, CRLF header/key rejection, >32 MiB cap)
 *      + Ephemeral local EC P-256 HTTPS TLS verification (GET, POST body, 404 request_id, untrusted cert refusal)
 *      + 4 baseline-verified behavioral mutants killed (full mode)
 *
 * Usage:
 *   node native-cli/verify-native.mjs [--fast]
 */
import { buildSyntheticIso } from "../tests/fixtures/iso.mjs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { execFile, spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = resolve(new URL("..", import.meta.url).pathname);
const nativeDir = join(root, "native-cli");
const srcDir = join(nativeDir, "src");
const targetDir = join(nativeDir, "target");
const releaseBin = join(targetDir, "arcmira-native");
const asanBin = join(targetDir, "arcmira-native-asan");
const nodeCli = join(root, "dist", "cli", "main.js");
const sidxOracle = join(root, "blood-cli", "sidx-oracle.mjs");
const sidxFixture = join(root, "blood-cli", "fixtures", "sample-4096.sidx");

const fastMode = process.argv.includes("--fast");
const maxGz9Bytes = Number(process.env.NATIVE_MAX_GZ9_BYTES || "120000");

const isolatedEnv = {
  ...process.env,
  ARCMIRA_API_KEY: "test-key",
  HOME: "/tmp/arcmira-native-verify-nohome",
  XDG_CONFIG_HOME: "/tmp/arcmira-native-verify-noxdg",
  ASAN_OPTIONS: "detect_leaks=0:halt_on_error=1",
  UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
};
const noKeyEnv = { ...isolatedEnv, ARCMIRA_API_KEY: "" };

const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 180000, maxBuffer: 64 << 20, ...opts });
const resOf = (p) => ({ rc: p.status ?? 1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" });
const same = (a, b) => a.rc === b.rc && a.stdout === b.stdout && a.stderr === b.stderr;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sanitizePath = (s) =>
  String(s)
    .replaceAll(root, "<repo>")
    .replaceAll(homedir(), "~");

function artifactInfo(path) {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  const gz = gzipSync(buf, { level: 9 });
  return {
    path: sanitizePath(path),
    sha256: sha256(buf),
    raw_bytes: buf.length,
    gz9_bytes: gz.length,
  };
}

function makeCliSpecs(url) {
  const redact = (s) => s.replaceAll(url, "<fake-v1>");
  const raw = [
    { args: ["--version"] },
    { args: ["-v"] },
    { args: ["--help"] },
    { args: [] },
    { args: ["search", "payments", "--base-url", url, "--json"] },
    { args: ["search", "payments", "--base-url", url] },
    { args: ["search", "different", "phrase", "--base-url", url] },
    { args: ["search", "different phrase", "--base-url", url, "--json"] },
    { args: ["search", "sponsored_chunk", "--base-url", url] },
    { args: ["search", "corporate cards", "--about", "ent_14", "--by", "ent_91", "--kind", "organic", "--kind", "mention", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg", "--base-url", url, "--json"] },
    { args: ["search", "--by", "ent_91", "--limit", "5", "--base-url", url, "--json"] },
    { args: ["search", "payments", "--after", "2026-09-01", "--before", "2026-10-01", "--base-url", url, "--json"] },
    { args: ["resolve", "Ramp", "--base-url", url, "--json"] },
    { args: ["resolve", "Ramp", "--base-url", url] },
    { args: ["resolve", "Sam", "--base-url", url] },
    { args: ["resolve", "Jordan", "--base-url", url] },
    { args: ["transcript", "dQw4w9WgXcQ", "--base-url", url, "--json"] },
    { args: ["transcript", "dQw4w9WgXcQ", "--base-url", url] },
    { args: ["transcripts", "get", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "--base-url", url, "--json"] },
    { args: ["transcripts", "get", "-9LFj6YOK2U", "--start", "10", "--end", "20", "--base-url", url, "--json"] },
    { args: ["transcripts", "get", "indexedVid1", "--base-url", url] },
    { args: ["transcripts", "get", "pendingVid1", "--quality", "arcmira", "--base-url", url] },
    { args: ["transcripts", "get", "pendingVid1", "--quality", "arcmira", "--base-url", url, "--json"] },
    { args: ["transcripts", "get", "failedVid01", "--quality", "arcmira", "--base-url", url] },
    { args: ["transcripts", "get", "brokeVid001", "--quality", "arcmira", "--base-url", url] },
    { args: ["transcripts", "get", "brokeVid001", "--quality", "arcmira", "--base-url", url, "--json"] },
    { args: ["transcripts", "get", "freeVid0001", "--quality", "arcmira", "--base-url", url] },
    { args: ["transcripts", "get", "freeVid0001", "--quality", "arcmira", "--base-url", url, "--json"] },
    { args: ["transcripts", "get", "missingvid0", "--base-url", url] },
    { args: ["transcripts", "get", "missingvid0", "--base-url", url, "--json"] },
    { args: ["transcripts", "quote", "dQw4w9WgXcQ", "--base-url", url, "--json"] },
    { args: ["mentions", "--entity", "ent_14", "--after", "2026-09-01", "--before", "2026-10-01", "--base-url", url, "--json"] },
    { args: ["mentions", "ent_14", "--details", "full", "--base-url", url] },
    { args: ["momentum", "ent_14", "--base-url", url, "--json"] },
    { args: ["momentum", "ent_14", "--days", "90", "--base-url", url] },
    { args: ["momentum", "ent_402", "--base-url", url] },
    { args: ["recommendations", "ent_14", "--kind", "sponsored", "--base-url", url, "--json"] },
    { args: ["recommendations", "ent_14", "--base-url", url] },
    { args: ["sponsors", "UC-DRzaGnL_vtBUpCFH5M0tg", "--base-url", url] },
    { args: ["episodes", "UC-DRzaGnL_vtBUpCFH5M0tg", "--base-url", url] },
    { args: ["occurrences", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg", "--type", "topic", "--base-url", url] },
    { args: ["status", "--base-url", url] },
    { args: ["status", "UC-DRzaGnL_vtBUpCFH5M0tg", "--base-url", url] },
    { args: ["whoami", "--base-url", url] },
    { args: ["monitors", "list", "--base-url", url] },
    { args: ["monitors", "list", "--base-url", url, "--json"] },
    { args: ["monitors", "trackers", "mon_1", "--base-url", url] },
    { args: ["monitors", "create", "Launches", "--frequency", "realtime", "--webhook-url", "https://example.com/hook", "--base-url", url] },
    { args: ["monitors", "update", "mon_1", "--pause", "--base-url", url] },
    { args: ["monitors", "add", "mon_1", "ent_14", "--base-url", url] },
    { args: ["monitors", "attach", "mon_1", "trk_1", "--base-url", url] },
    { args: ["trackers", "list", "--base-url", url] },
    { args: ["trackers", "list", "--base-url", url, "--json"] },
    { args: ["follow", "Ramp", "--type", "org", "-m", "mon_1", "--base-url", url] },
    { args: ["follow", "brex", "--type", "org", "-m", "mon_1", "--base-url", url] },
    { args: ["integrations", "slack", "--base-url", url] },
    { args: ["feedback", "Great CLI", "--category", "missing", "--base-url", url] },
    { args: ["api", "GET", "/v1/health", "--base-url", url, "--json"] },
    { args: ["api", "GET", "/v1/alerts", "--base-url", url, "--json"] },
    { args: ["api", "GET", "/v1/mentions", "-F", "entity_id=ent_14", "--paginate", "--base-url", url, "--json"] },
    { args: ["api", "GET", "/v1/does-not-exist", "--base-url", url, "--json"] },
    { args: ["api", "GET", "/v1/does-not-exist", "--base-url", url] },
    { args: ["examples"] },
    { args: ["examples", "--json"] },
    { args: ["docs"] },
    { args: ["docs", "--json"] },
    { args: ["keys"] },
    { args: ["keys", "--json"] },
    { args: ["help"] },
    { args: ["help", "monitors"] },
    { args: ["auth", "status", "--base-url", url] },
    { args: ["auth", "token"] },
    { args: ["auth", "token", "--reveal"] },
    { args: ["auth", "token", "--json"] },
    { args: ["auth", "token", "--key", "arc_live_1234567890abcd"] },
    { args: ["auth", "token"], env: noKeyEnv, label: "auth token (no key)" },
    { args: ["search", "payments", "--dry-run"] },
    { args: ["transcript", "bad", "--base-url", url] },
    { args: ["transcript", "bad", "--base-url", url, "--json"] },
    { args: ["transcripts", "request", "dQw4w9WgXcQ"] },
    { args: ["mentions", "--entity", "Ramp"] },
    { args: ["mentions", "--entity", "Ramp", "--json"] },
    { args: ["search", "payments", "--base-url", url], env: noKeyEnv, label: "search payments --base-url <fake-v1> (no key)" },
    { args: ["search", "payments", "--base-url", url, "--json"], env: noKeyEnv, label: "search payments --base-url <fake-v1> --json (no key)" },
  ];
  return raw.map((s) => ({
    ...s,
    env: s.env ?? isolatedEnv,
    label: s.label ?? redact(s.args.join(" ")),
  }));
}

async function withFakeServer(fn) {
  const child = spawn(process.execPath, ["tests/fake-v1.mjs"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let data = "";
  const url = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error("fake server timeout")), 10000);
    child.stdout.on("data", (chunk) => {
      data += chunk;
      const line = data.split("\n")[0].trim();
      if (line) {
        clearTimeout(timer);
        resolveUrl(line);
      }
    });
    child.on("error", reject);
  });
  try {
    return await fn(url);
  } finally {
    child.kill("SIGTERM");
  }
}

async function withLocalHttpsFakeServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arcmira-native-tls-"));
  const keyPath = join(dir, "key.pem");
  const crtPath = join(dir, "crt.pem");
  const gen = run("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", keyPath, "-out", crtPath, "-days", "1", "-nodes",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ]);
  if (gen.status !== 0) throw new Error(`openssl cert gen failed: ${gen.stderr}`);

  const srvScript = join(dir, "https_fake_srv.mjs");
  writeFileSync(
    srvScript,
    `
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
const fixtures = JSON.parse(readFileSync(${JSON.stringify(join(root, "tests/fixtures/v1.json"))}, "utf8"));
const bodyOf = (id) => JSON.parse(JSON.stringify(fixtures[id].body));
const srv = createServer(
  { key: readFileSync(${JSON.stringify(keyPath)}), cert: readFileSync(${JSON.stringify(crtPath)}) },
  (req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const u = new URL(req.url, "https://127.0.0.1");
      let status = 200;
      let payload;
      if (req.method === "GET" && u.pathname === "/v1/search") {
        payload = bodyOf("search");
        payload.query = u.searchParams.get("q");
        payload.chunks[0].text = payload.query + " on air";
        payload.chunks[0].watch_url = "https://arcmira.com/watch?v=dQw4w9WgXcQ&t=1";
        payload.window = { after: u.searchParams.get("after"), before: u.searchParams.get("before") };
      } else if (req.method === "GET" && u.pathname.startsWith("/v1/transcripts/")) {
        const vid = u.pathname.split("/").pop();
        if (vid === "missingvid0") {
          status = 404;
          payload = JSON.parse(JSON.stringify(fixtures.error));
          Object.assign(payload.error, {
            type: "not_found",
            code: "transcript_unavailable",
            message: "No transcript for this video.",
            request_id: "",
          });
        } else {
          payload = bodyOf("get_transcript");
          payload.lines = [
            { start: 0, end: 4, text: "Welcome back to the show." },
            { start: 4, end: 9, text: "Today we talk about agent payments." },
          ];
        }
      } else if (req.method === "POST" && u.pathname === "/v1/feedback") {
        const reqJson = raw ? JSON.parse(raw) : {};
        payload = {
          ...bodyOf("submit_feedback"),
          feedback_id: "fbk_tls",
          type: reqJson.type ?? "experience",
          query: { category: reqJson.category ?? "other" },
          echoed_notes: reqJson.notes ?? "",
        };
      } else if (req.method === "GET" && u.pathname === "/v1/health") {
        payload = bodyOf("get_health");
      } else {
        status = 404;
        payload = { error: { type: "not_found", code: "route_not_found", message: "no route " + u.pathname } };
      }
      res.writeHead(status, { "content-type": "application/json", "x-request-id": "req_tls_hdr" });
      res.end(JSON.stringify(payload));
    });
  }
);
srv.listen(0, "127.0.0.1", () => {
  console.log("https://127.0.0.1:" + srv.address().port);
});
`
  );

  const child = spawn(process.execPath, [srvScript], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let data = "";
  const url = await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error("https fake server timeout")), 10000);
    child.stdout.on("data", (chunk) => {
      data += chunk;
      const line = data.split("\n")[0].trim();
      if (line) {
        clearTimeout(timer);
        resolveUrl(line);
      }
    });
    child.on("error", reject);
  });
  try {
    return await fn({ url, crtPath });
  } finally {
    child.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
}

function inspectLinkage(binPath) {
  if (process.platform === "darwin") {
    const otool = run("otool", ["-L", binPath]);
    const libs = (otool.stdout || "")
      .trim()
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(/\s+/)[0])
      .filter(Boolean);
    const hasCurl = libs.some((l) => /libcurl/.test(l));
    const systemOnly = libs.every((l) => l.startsWith("/usr/lib/"));
    return { ok: otool.status === 0 && hasCurl && systemOnly, libs };
  }
  if (process.platform === "linux") {
    const ldd = run("ldd", [binPath]);
    const libs = (ldd.stdout || "")
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const hasCurl = libs.some((l) => /libcurl\.so/.test(l));
    const missing = libs.some((l) => /not found/i.test(l));
    return { ok: ldd.status === 0 && hasCurl && !missing, libs };
  }
  return { ok: true, libs: [] };
}

// Build release + ASan/UBSan binaries unless SKIP_BUILD=1
if (process.env.SKIP_BUILD !== "1" || !existsSync(releaseBin) || !existsSync(asanBin)) {
  const build = run("bash", [join(nativeDir, "build.sh"), "--with-sanitizers"]);
  if (build.status !== 0) {
    console.error("native-cli/build.sh failed:\n" + build.stdout + "\n" + build.stderr);
    process.exit(2);
  }
  process.stderr.write(build.stdout);
}

// Gate 1: Provenance, linkage, and size ratchet
const srcFiles = readdirSync(srcDir)
  .filter((f) => f.endsWith(".c") || f.endsWith(".h"))
  .sort()
  .map((f) => {
    const full = join(srcDir, f);
    const buf = readFileSync(full);
    return { path: sanitizePath(full), sha256: sha256(buf), bytes: buf.length };
  });

const releaseInfo = artifactInfo(releaseBin);
const asanInfo = artifactInfo(asanBin);
const nodeInfo = artifactInfo(nodeCli);
const linkage = inspectLinkage(releaseBin);
const sizeWithinBudget = releaseInfo !== null && releaseInfo.gz9_bytes <= maxGz9Bytes;
const gate1 =
  releaseInfo !== null &&
  asanInfo !== null &&
  nodeInfo !== null &&
  releaseInfo.sha256 !== nodeInfo.sha256 &&
  linkage.ok &&
  sizeWithinBudget;

// Gate 2: Static audit
const answerNeedles = [
  "Welcome back to the show.",
  "Today we talk about agent payments.",
  "John Coogan",
  "whsec_once",
  "req_fixture",
  "paid_plan_required",
  "I think Ramp does this brilliantly.",
  "4,401 appearances",
  "Michael Jordan",
];
const forbiddenCodeRe = /\b(SSL_CTX|mbedtls_|wolfSSL_|br_ssl_|dlopen\s*\(|system\s*\(|popen\s*\()/;
const staticViolations = [];
for (const sf of srcFiles) {
  const full = join(root, sf.path.replace("<repo>/", ""));
  const txt = readFileSync(full, "utf8");
  for (const needle of answerNeedles) {
    if (txt.includes(needle)) staticViolations.push({ file: sf.path, reason: `hardcoded fixture string: ${needle}` });
  }
  const m = forbiddenCodeRe.exec(txt);
  if (m) staticViolations.push({ file: sf.path, reason: `forbidden symbol: ${m[1]}` });
}

const malformedSidxHexes = [
  "",
  "00",
  "00000020",
  "zzzz",
  "0000000473696478",
  "00000001736964780000000000000008",
  "00000010736964780000000000000001",
  "00000020736964780200000000000001000003e8000000000000000000000000",
  "0000002073696478000000000000000100000000000000000000000000000000",
  "00000020736964780000000000000001000003e8000000000000000000000001",
  "00000020736964780100000000000001000003e80000000000000000",
  "0000002c736964780100000000000001000003e80000000000000000002000000000000000000001000000010000000100000000",
  "000000146674797069736f6d0000000069736f6d",
  "ffffffff736964780000000000000001000003e8",
];

const sidxEmptyHex = "00000020736964780000000000000001000003e8000000000000000000000000";
const sidxCases = [
  ...[0, 16].map(size => {
    const { buf } = buildSyntheticIso({ version: 1, refs: [{ size, duration: 1000 }] });
    if (size) buf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER - buf.length), buf.length - 24);
    const args = ["--hex", buf.toString("hex")];
    return { name: size ? "sidx-end-overflow" : "sidx-zero-size", oracleArgs: args, cliArgs: ["clip", "sidx", ...args] };
  }),
  (() => {
    const { buf } = buildSyntheticIso({ version: 1, refs: [{ size: 0, duration: 1000 }] });
    buf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 100n, buf.length - 24);
    const args = ["--hex", buf.toString("hex")];
    return { name: "sidx-zero-size-past-max", oracleArgs: args, cliArgs: ["clip", "sidx", ...args] };
  })(),
  (() => {
    const { buf } = buildSyntheticIso({ version: 0, timescale: 1000, refs: [{ size: 100, duration: 500, sap: true }, { size: 50, duration: 500, sap: false }] });
    buf.writeUInt32BE(0x80000000, buf.length - 24);
    const args = ["--hex", buf.toString("hex")];
    return { name: "sidx-subref-zero-then-media", oracleArgs: args, cliArgs: ["clip", "sidx", ...args] };
  })(),
  (() => {
    const { buf } = buildSyntheticIso({ version: 1, timescale: 1000, refs: [{ size: 16, duration: 1000, sap: true }] });
    buf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) - BigInt(buf.length) - 15n, buf.length - 24);
    const args = ["--hex", buf.toString("hex")];
    return { name: "sidx-exact-max-safe-end", oracleArgs: args, cliArgs: ["clip", "sidx", ...args] };
  })(),
  { name: "sidx-4096-full", oracleArgs: ["--file", sidxFixture], cliArgs: ["clip", "sidx", "--file", sidxFixture] },
  { name: "sidx-4096-bounds", oracleArgs: ["--file", sidxFixture, "--bounds"], cliArgs: ["clip", "sidx", "--file", sidxFixture, "--bounds"] },
  { name: "sidx-4096-window", oracleArgs: ["--file", sidxFixture, "--start", "100", "--end", "145"], cliArgs: ["clip", "sidx", "--file", sidxFixture, "--start", "100", "--end", "145"] },
  { name: "sidx-empty-v0", oracleArgs: ["--hex", sidxEmptyHex], cliArgs: ["clip", "sidx", "--hex", sidxEmptyHex] },
];

const sidxOracleOutputs = Object.fromEntries(
  sidxCases.map((c) => [c.name, resOf(run(process.execPath, [sidxOracle, ...c.oracleArgs]))])
);

// Gate 3: Canary perturbation
const canaryCli = resOf(run(process.execPath, [nodeCli, "--version"], { env: isolatedEnv }));
const canarySidx = sidxOracleOutputs["sidx-4096-full"];
const gate3Detail = {
  cli_stdout_flip_caught: !same(canaryCli, { ...canaryCli, stdout: canaryCli.stdout.slice(0, -1) + "X\n" }),
  cli_stderr_flip_caught: !same(canaryCli, { ...canaryCli, stderr: canaryCli.stderr + "X" }),
  cli_exit_flip_caught: !same(canaryCli, { ...canaryCli, rc: canaryCli.rc + 1 }),
  sidx_stdout_flip_caught: !same(canarySidx, { ...canarySidx, stdout: canarySidx.stdout.replace("true", "false") }),
  sidx_exit_flip_caught: !same(canarySidx, { ...canarySidx, rc: canarySidx.rc + 1 }),
};
const gate3 = Object.values(gate3Detail).every(Boolean);

// Gate 2 + 4: Differential CLI + sidx + malformed matrix across release & ASan/UBSan
const targets = { release: releaseBin, asan: asanBin };
const matrixResults = await withFakeServer(async (url) => {
  const specs = makeCliSpecs(url);
  const oracleMap = specs.map((s) => resOf(run(process.execPath, [nodeCli, ...s.args], { env: s.env })));

  const perBinary = {};
  for (const [name, binPath] of Object.entries(targets)) {
    let passed = 0;
    let sanitizerErrors = 0;
    const failures = [];
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const o = oracleMap[i];
      const b = resOf(run(binPath, s.args, { env: s.env }));
      const hasSanErr = /AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:|SUMMARY: .*Sanitizer/i.test(b.stderr);
      if (hasSanErr) sanitizerErrors++;
      if (same(o, b) && !hasSanErr) {
        passed++;
      } else {
        failures.push({
          command: s.label,
          oracle_rc: o.rc,
          bin_rc: b.rc,
          stdout_match: o.stdout === b.stdout,
          stderr_match: o.stderr === b.stderr,
          sanitizer_err: hasSanErr,
          stderr_head: sanitizePath(b.stderr.slice(0, 240)),
        });
      }
    }
    let sidxPassed = 0;
    for (const sc of sidxCases) {
      const o = sidxOracleOutputs[sc.name];
      const b = resOf(run(binPath, sc.cliArgs, { env: isolatedEnv }));
      const hasSanErr = /AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:|SUMMARY: .*Sanitizer/i.test(b.stderr);
      if (hasSanErr) sanitizerErrors++;
      if (same(o, b) && !hasSanErr) sidxPassed++;
      else failures.push({ command: sc.name, oracle_rc: o.rc, bin_rc: b.rc, stdout_match: o.stdout === b.stdout });
    }
    let malformedPassed = 0;
    for (const hex of malformedSidxHexes) {
      const b = resOf(run(binPath, ["clip", "sidx", "--hex", hex], { env: isolatedEnv }));
      const hasSanErr = /AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:|SUMMARY: .*Sanitizer/i.test(b.stderr);
      if (hasSanErr) sanitizerErrors++;
      if (b.rc === 1 && !hasSanErr) malformedPassed++;
      else failures.push({ command: `malformed-sidx-${hex.slice(0, 12)}`, expected_rc: 1, bin_rc: b.rc });
    }
    perBinary[name] = {
      cli_total: specs.length,
      cli_passed: passed,
      sidx_total: sidxCases.length,
      sidx_passed: sidxPassed,
      malformed_sidx_total: malformedSidxHexes.length,
      malformed_sidx_passed: malformedPassed,
      sanitizer_errors: sanitizerErrors,
      failures,
    };
  }
  return perBinary;
});

// Transport hardening
const transportHardening = await (async () => {
  const bigBody = JSON.stringify({ status: "ok", payload: "A".repeat(262144) });
  const chunkedBody = JSON.stringify({ chunked: true, items: Array.from({ length: 100 }, (_, i) => `item_${i}`) });
  let sawInjected = false;

  const srv = createHttpServer((req, res) => {
    if (req.headers["x-injected"]) sawInjected = true;
    if (req.url === "/v1/big") {
      res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_large" });
      res.end(bigBody);
    } else if (req.url === "/v1/chunked") {
      res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
      res.write(chunkedBody.slice(0, 100));
      setTimeout(() => {
        res.write(chunkedBody.slice(100, 300));
        res.end(chunkedBody.slice(300));
      }, 2);
    } else if (req.url === "/v1/oversize") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(33 * 1024 * 1024) });
      res.end(Buffer.alloc(64 * 1024, 0x41));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const runAsync = async (cmd, args) => {
    try {
      const r = await execFileAsync(cmd, args, { cwd: root, env: isolatedEnv, maxBuffer: 10 << 20 });
      return { rc: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      return { rc: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };
  try {
    const nodeBig = (await runAsync(process.execPath, [nodeCli, "api", "GET", "/v1/big", "--base-url", url, "--json"])).stdout;
    const nodeChunked = (await runAsync(process.execPath, [nodeCli, "api", "GET", "/v1/chunked", "--base-url", url, "--json"])).stdout;

    const checks = {};
    for (const [name, bin] of Object.entries(targets)) {
      const bBig = (await runAsync(bin, ["api", "GET", "/v1/big", "--base-url", url, "--json"])).stdout;
      const bChunked = (await runAsync(bin, ["api", "GET", "/v1/chunked", "--base-url", url, "--json"])).stdout;
      const bCrlfKey = await runAsync(bin, ["api", "GET", "/v1/big", "--base-url", url, "--key", "good\r\nX-Injected: evil", "--json"]);
      const bCrlfHdr = await runAsync(bin, ["api", "GET", "/v1/big", "--base-url", url, "-H", "X-Ok: 1\r\nX-Injected: evil", "--json"]);
      const bOver = await runAsync(bin, ["api", "GET", "/v1/oversize", "--base-url", url, "--json"]);
      checks[name] = {
        large_256kb_parity: bBig === nodeBig && bBig.length > 262144,
        chunked_parity: bChunked === nodeChunked,
        crlf_key_rejected: bCrlfKey.rc === 1,
        crlf_header_rejected: bCrlfHdr.rc === 1,
        oversize_32mb_rejected: bOver.rc === 1,
      };
    }
    return { saw_injected_header: sawInjected, per_binary: checks };
  } finally {
    await new Promise((r) => srv.close(r));
  }
})();

// Local HTTPS TLS verification
const httpsVerification = await withLocalHttpsFakeServer(async ({ url, crtPath }) => {
  const tlsEnv = { ...isolatedEnv, CURL_CA_BUNDLE: crtPath, NODE_EXTRA_CA_CERTS: crtPath };
  const nGet = resOf(run(process.execPath, [nodeCli, "search", "payments", "--base-url", url, "--json"], { env: tlsEnv }));
  const nPost = resOf(run(process.execPath, [nodeCli, "feedback", "TLS works", "--category", "missing", "--base-url", url, "--json"], { env: tlsEnv }));
  const n404 = resOf(run(process.execPath, [nodeCli, "transcripts", "get", "missingvid0", "--base-url", url, "--json"], { env: tlsEnv }));

  const out = {};
  for (const [name, bin] of Object.entries(targets)) {
    const bGet = resOf(run(bin, ["search", "payments", "--base-url", url, "--json"], { env: tlsEnv }));
    const bPost = resOf(run(bin, ["feedback", "TLS works", "--category", "missing", "--base-url", url, "--json"], { env: tlsEnv }));
    const b404 = resOf(run(bin, ["transcripts", "get", "missingvid0", "--base-url", url, "--json"], { env: tlsEnv }));
    const bUntrusted = resOf(run(bin, ["search", "payments", "--base-url", url, "--json"], { env: isolatedEnv }));
    const sanClean = ![bGet, bPost, b404, bUntrusted].some((x) =>
      /AddressSanitizer|UndefinedBehaviorSanitizer|runtime error:|SUMMARY: .*Sanitizer/i.test(x.stderr)
    );
    out[name] = {
      get_parity: same(nGet, bGet),
      post_body_parity: same(nPost, bPost),
      err404_req_id_parity: same(n404, b404) && b404.stderr.includes("req_tls_hdr"),
      untrusted_cert_refused: bUntrusted.rc === 1,
      sanitizer_clean: sanClean,
    };
  }
  return out;
});

// Mutation testing (full mode)
const mutationSpecs = [
  {
    name: "query-encoding",
    file: "parse.c",
    needle: "void put_component(buf *b, sv s) {\n    for (size_t i = 0; i < s.n; i++) is_unreserved(s.p[i]) ? put_c(b, s.p[i]) : put_percent(b, s.p[i]);\n}",
    replacement: "void put_component(buf *b, sv s) {\n    for (size_t i = 0; i < s.n; i++) is_unreserved(s.p[i]) ? put_c(b, s.p[i]) : put_percent(b, s.p[i] == ' ' ? '+' : s.p[i]);\n}",
    kind: "cli",
    args: ["search", "different phrase", "--base-url", "__URL__", "--json"],
  },
  {
    name: "http-error-boundary",
    file: "request.c",
    needle: "return k->res.status >= 200 && k->res.status < 300 ? 0 : report_status(c, k);",
    replacement: "return k->res.status >= 200 && k->res.status <= 404 ? 0 : report_status(c, k);",
    kind: "cli",
    args: ["transcripts", "get", "missingvid0", "--base-url", "__URL__", "--json"],
  },
  {
    name: "sidx-timescale-offset",
    file: "sidx.c",
    needle: "w->timescale = be32(p + 8);",
    replacement: "w->timescale = be32(p + 9);",
    kind: "sidx",
    oracleArgs: ["--file", sidxFixture],
    cliArgs: ["clip", "sidx", "--file", sidxFixture],
  },
  {
    name: "http-202-pending-exit-code",
    file: "format.c",
    needle: "enum { EXIT_PENDING = 4, CREDITS_PER_ROW = 4 };",
    replacement: "enum { EXIT_PENDING = 0, CREDITS_PER_ROW = 4 };",
    kind: "cli",
    args: ["transcripts", "get", "pendingVid1", "--quality", "arcmira", "--base-url", "__URL__", "--json"],
  },
];

const cc = process.env.CC || "clang";
const ccCommonFlags = [
  "-std=c23",
  "-O3",
  "-DARCMIRA_USE_LIBCURL",
  "-D_DEFAULT_SOURCE",
  "-D_POSIX_C_SOURCE=200809L",
];
const mutationResults = fastMode
  ? []
  : await withFakeServer(async (mutUrl) => {
      const results = [];
      for (const spec of mutationSpecs) {
        const temp = mkdtempSync(join(tmpdir(), "arcmira-native-mut-"));
        try {
          cpSync(srcDir, join(temp, "src"), { recursive: true });
          const tempSources = readdirSync(join(temp, "src"))
            .filter((f) => f.endsWith(".c"))
            .sort()
            .map((f) => join(temp, "src", f));

          const baseBin = join(temp, "baseline");
          const baseBuild = run(cc, [...ccCommonFlags, ...tempSources, "-lcurl", "-lm", "-o", baseBin]);
          if (baseBuild.status !== 0) throw new Error(`baseline mutant build failed: ${baseBuild.stderr}`);

          const oracleRes =
            spec.kind === "sidx"
              ? resOf(run(process.execPath, [sidxOracle, ...spec.oracleArgs]))
              : resOf(
                  run(process.execPath, [nodeCli, ...spec.args.map((a) => (a === "__URL__" ? mutUrl : a))], {
                    env: isolatedEnv,
                  })
                );

          const runArgs =
            spec.kind === "sidx" ? spec.cliArgs : spec.args.map((a) => (a === "__URL__" ? mutUrl : a));

          const baseRes = resOf(run(baseBin, runArgs, { env: isolatedEnv }));
          const baselinePassed = same(oracleRes, baseRes);

          const filePath = join(temp, "src", spec.file);
          const original = readFileSync(filePath, "utf8");
          if (!original.includes(spec.needle)) {
            throw new Error(`mutation needle not found in ${spec.file} for ${spec.name}`);
          }
          writeFileSync(filePath, original.replace(spec.needle, spec.replacement));

          const mutBin = join(temp, "mutant");
          const mutBuild = run(cc, [...ccCommonFlags, ...tempSources, "-lcurl", "-lm", "-o", mutBin]);
          const mutRes =
            mutBuild.status === 0
              ? resOf(run(mutBin, runArgs, { env: isolatedEnv }))
              : { rc: mutBuild.status ?? 1, stdout: "", stderr: mutBuild.stderr ?? "" };

          results.push({
            name: spec.name,
            file: `native-cli/src/${spec.file}`,
            baseline_passed: baselinePassed,
            mutated_compiled: mutBuild.status === 0,
            killed: baselinePassed && mutBuild.status === 0 && !same(oracleRes, mutRes),
          });
        } finally {
          rmSync(temp, { recursive: true, force: true });
        }
      }
      return results;
    });

const binMatrixOk = (m) =>
  m.cli_passed === m.cli_total &&
  m.sidx_passed === m.sidx_total &&
  m.malformed_sidx_passed === m.malformed_sidx_total &&
  m.sanitizer_errors === 0;

const gate2 =
  staticViolations.length === 0 &&
  binMatrixOk(matrixResults.asan) &&
  Object.values(transportHardening.per_binary.asan).every(Boolean) &&
  Object.values(httpsVerification.asan).every(Boolean);

const gate4 =
  binMatrixOk(matrixResults.release) &&
  !transportHardening.saw_injected_header &&
  Object.values(transportHardening.per_binary.release).every(Boolean) &&
  Object.values(httpsVerification.release).every(Boolean) &&
  (fastMode || (mutationResults.length === 4 && mutationResults.every((m) => m.killed)));

const ok = gate1 && gate2 && gate3 && gate4;

const summary = {
  status: ok ? "PASS" : "FAIL",
  mode: fastMode ? "fast" : "full",
  platform: `${process.platform}-${process.arch}`,
  gates: {
    provenance_linkage_size: gate1,
    static_and_sanitizers: gate2,
    canary_perturbation: gate3,
    parity_hardening_tls_mutants: gate4,
  },
  release_binary: releaseInfo,
  size_budget_gz9_bytes: maxGz9Bytes,
  linkage,
  static_violations: staticViolations,
  matrix: matrixResults,
  transport_hardening: transportHardening,
  https_tls: httpsVerification,
  mutations: mutationResults,
};

writeFileSync(join(nativeDir, "native-verify-receipt.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary, null, 2));
if (!ok) process.exit(1);
