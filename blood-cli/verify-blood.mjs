#!/usr/bin/env node
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { spawn, spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const execFileAsync = promisify(execFile);
const root = resolve(new URL("..", import.meta.url).pathname);
const bloodDir = join(root, "blood-cli");
const binary = join(bloodDir, "target", "arcmira-blood");
const oracle = join(root, "dist", "cli", "main.js");
const sidxOracle = join(bloodDir, "sidx-oracle.mjs");
const sidxFixture = join(bloodDir, "fixtures", "sample-4096.sidx");

const fastMode = process.argv.includes("--fast");
const maxGz9Bytes = Number(process.env.BLOOD_MAX_GZ9_BYTES || "260000");
const buildFlags = (process.env.BLOOD_BUILD_FLAGS || "--release --opt=z --lto=full").split(/\s+/).filter(Boolean);
const isolatedEnv = {
  ...process.env,
  ARCMIRA_API_KEY: "test-key",
  HOME: "/tmp/arcmira-blood-verify-nohome",
  XDG_CONFIG_HOME: "/tmp/arcmira-blood-verify-noxdg",
};
const noKeyEnv = {
  ...isolatedEnv,
  ARCMIRA_API_KEY: "",
};

const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 180000, ...opts });
const result = (p) => ({ rc: p.status ?? 1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" });
const same = (a, b) => a.rc === b.rc && a.stdout === b.stdout && a.stderr === b.stderr;
const digest = (s) => createHash("sha256").update(s).digest("hex");
const fileDigest = (p) => digest(readFileSync(p));
const rel = (p) => p.replace(root, "<repo>");

function walkBloodFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "target" || entry === ".blood" || entry === "node_modules") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkBloodFiles(full));
    else if (entry.endsWith(".blood") && entry !== "package.blood") out.push(full);
  }
  return out.sort();
}

function commandParity(spec) {
  const args = Array.isArray(spec) ? spec : spec.args;
  const env = Array.isArray(spec) ? isolatedEnv : (spec.env ?? isolatedEnv);
  const label = Array.isArray(spec) ? args.join(" ") : (spec.label ?? args.join(" "));
  const a = result(run(process.execPath, ["dist/cli/main.js", ...args], { env }));
  const b = result(run(binary, args, { env }));
  return {
    command: label,
    parity: same(a, b),
    oracle: { rc: a.rc, stdout_sha256: digest(a.stdout), stderr_sha256: digest(a.stderr) },
    blood: { rc: b.rc, stdout_sha256: digest(b.stdout), stderr_sha256: digest(b.stderr) },
  };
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

// Always rebuild unless SKIP_BUILD=1 is explicitly passed
if (process.env.SKIP_BUILD !== "1" || !existsSync(binary)) {
  const build = run("blood", ["build", "arcmira.main", ...buildFlags, "-o", "target/arcmira-blood"], { cwd: bloodDir });
  if (build.status !== 0) {
    console.error(build.stderr || build.stdout);
    process.exit(2);
  }
}

// Blood check, zero-finding lint, default tests, and 32-seed Tape property tests
const checkProc = run("blood", ["check"], { cwd: bloodDir });
const lintProc = run("blood", ["--json", "lint"], { cwd: bloodDir });
let lintJson = { count: -1, warnings: -1, advice: -1 };
try {
  lintJson = JSON.parse(lintProc.stdout);
} catch {}
const testProc = run("blood", ["test"], { cwd: bloodDir });
const tapeProc = run("blood", ["test", "--seeds", "32"], { cwd: bloodDir });
const verificationCommands = [
  { verb: "check", ok: checkProc.status === 0, exit_code: checkProc.status ?? 1, detail: (checkProc.stdout || checkProc.stderr).trim().slice(0, 200) },
  { verb: "lint", ok: lintProc.status === 0 && lintJson.count === 0, exit_code: lintProc.status ?? 1, findings: lintJson.count, warnings: lintJson.warnings, advice: lintJson.advice },
  { verb: "test", ok: testProc.status === 0, exit_code: testProc.status ?? 1, detail: (testProc.stdout || "").trim().split("\n").at(-1) ?? "" },
  { verb: "test --seeds 32", ok: tapeProc.status === 0, exit_code: tapeProc.status ?? 1, detail: (tapeProc.stdout || "").trim().split("\n").at(-1) ?? "" },
];
const bloodChecksPass = verificationCommands.every((x) => x.ok);

// Gate 1: Provenance, fixture SHA-256 locks, and audited system libcurl linkage proof
const fixturePaths = [
  "tests/fake-v1.mjs",
  "tests/fixtures/v1.json",
  "tests/fixtures/transcription-responses.json",
  "blood-cli/fixtures/sample-4096.sidx",
];
const fixtures = fixturePaths.map((p) => {
  const buf = readFileSync(join(root, p));
  return { path: p, sha256: digest(buf), bytes: buf.length };
});
const isDarwin = process.platform === "darwin";
const linkProbe = isDarwin ? run("otool", ["-L", binary]) : run("ldd", [binary]);
const tlsProof = linkProbe.stdout ?? "";
const linkedLibs = isDarwin
  ? tlsProof.trim().split("\n").slice(1).map((l) => l.trim().split(/\s+/)[0])
  : tlsProof.trim().split("\n").map((l) => l.trim()).filter(Boolean);
const hasSystemLibcurl = isDarwin
  ? /\/usr\/lib\/libcurl/i.test(tlsProof)
  : /libcurl\.so/i.test(tlsProof);
const onlyAllowedLibs = isDarwin
  ? linkedLibs.length > 0 && linkedLibs.every((lib) => lib.startsWith("/usr/lib/"))
  : linkedLibs.length > 0 && !/libblood_tls|pkg\/tls/i.test(tlsProof);
const binaryRawBytes = statSync(binary).size;
const binaryGz9Bytes = gzipSync(readFileSync(binary), { level: 9 }).length;
const sizeRatchetOk = binaryGz9Bytes <= maxGz9Bytes;
const gate1 =
  existsSync(binary) &&
  existsSync(oracle) &&
  existsSync(sidxFixture) &&
  fileDigest(binary) !== fileDigest(oracle) &&
  hasSystemLibcurl &&
  onlyAllowedLibs &&
  sizeRatchetOk;

// Gate 2: Recursive scan of ALL *.blood files for unsafe/TLS/crypto quarantine & zero fixture answer tables
const allBloodFiles = walkBloodFiles(bloodDir);
const forbiddenImportsRe = /pkg\/tls|pkg\/http\/tls|pkg\/jwt|pkg\/secp256k1|pkg\/bsqlite|std\.crypto|std\.Unsafe|\bunsafe\b/i;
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
const gate2Violations = [];
for (const f of allBloodFiles) {
  const txt = readFileSync(f, "utf8");
  if (forbiddenImportsRe.test(txt)) {
    gate2Violations.push({ file: rel(f), reason: "forbidden unsafe/TLS/crypto reference" });
  }
  if (!f.endsWith("_tests.blood")) {
    for (const needle of answerNeedles) {
      if (txt.includes(needle)) {
        gate2Violations.push({ file: rel(f), reason: `hardcoded fixture answer: ${needle}` });
      }
    }
  }
}
const gate2 = allBloodFiles.length >= 4 && gate2Violations.length === 0 && lintJson.count === 0;

// Gate 3: Canary perturbation check on BOTH CLI oracle and sidx oracle
const realOracle = result(run(process.execPath, ["dist/cli/main.js", "--version"], { env: isolatedEnv }));
const stdoutMutation = { ...realOracle, stdout: realOracle.stdout.slice(0, -1) + "X\n" };
const exitMutation = { ...realOracle, rc: realOracle.rc + 1 };
const realSidxOracle = result(run(process.execPath, [sidxOracle, "--file", sidxFixture]));
const sidxMutation = { ...realSidxOracle, stdout: realSidxOracle.stdout.replace("true", "false") };
const gate3 = !same(realOracle, stdoutMutation) && !same(realOracle, exitMutation) && !same(realSidxOracle, sidxMutation);

// Gate 4a: Comprehensive differential matrix (>= 35 cases covering success, human, JSON, filters, 402/403/404/202, failed, no-key, usage errors)
const matrix = await withFakeServer(async (url) => {
  const redact = (s) => s.replaceAll(url, "<fake-v1>");
  const specs = [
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
    { args: ["api", "GET", "/v1/does-not-exist", "--base-url", url, "--json"] },
    { args: ["api", "GET", "/v1/does-not-exist", "--base-url", url] },
    { args: ["transcript", "bad", "--base-url", url] },
    { args: ["transcript", "bad", "--base-url", url, "--json"] },
    { args: ["transcripts", "request", "dQw4w9WgXcQ"] },
    { args: ["mentions", "--entity", "Ramp"] },
    { args: ["mentions", "--entity", "Ramp", "--json"] },
    { args: ["search", "payments", "--base-url", url], env: noKeyEnv, label: "search payments --base-url <fake-v1> (no key)" },
    { args: ["search", "payments", "--base-url", url, "--json"], env: noKeyEnv, label: "search payments --base-url <fake-v1> --json (no key)" },
  ];
  return specs.map((s) => commandParity({ ...s, label: s.label ?? redact(s.args.join(" ")) }));
});
const gate4Matrix = matrix.length >= 25 && matrix.every((r) => r.parity);

// Gate 4b: Large 256 KB response body (zero 64 KB silent truncation) + CRLF header injection guard
const transportHardening = await (async () => {
  const bigBody = JSON.stringify({ status: "ok", payload: "A".repeat(262144) });
  let sawInjected = false;
  const srv = createServer((req, res) => {
    if (req.headers["x-injected"]) sawInjected = true;
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "req_large" });
    res.end(bigBody);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const bigUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const [a, b] = await Promise.all([
      execFileAsync(process.execPath, ["dist/cli/main.js", "api", "GET", "/v1/big", "--base-url", bigUrl, "--json"], { cwd: root, env: isolatedEnv, maxBuffer: 10 << 20 }),
      execFileAsync(binary, ["api", "GET", "/v1/big", "--base-url", bigUrl, "--json"], { cwd: root, env: isolatedEnv, maxBuffer: 10 << 20 }),
    ]);
    const largeOk = a.stdout === b.stdout && b.stdout.length > 262144;
    let crlfRejected = false;
    try {
      await execFileAsync(binary, ["api", "GET", "/v1/big", "--base-url", bigUrl, "--key", "good\r\nX-Injected: evil", "--json"], { cwd: root, env: isolatedEnv });
    } catch (e) {
      crlfRejected = e.code === 1 && !sawInjected;
    }
    return { large_256kb_parity: largeOk, large_bytes: b.stdout.length, crlf_injection_rejected: crlfRejected, saw_injected_header: sawInjected };
  } finally {
    srv.close();
  }
})();

// Gate 4c: Full ISO-BMFF sidx parity against dist/cli/clip/sidx.js (4096 refs, bounds, window, empty, malformed)
const sidxEmptyHex = "00000020736964780000000000000001000003e8000000000000000000000000";
const sidxCases = [
  { name: "sidx-4096-full", oracleArgs: ["--file", sidxFixture], bloodArgs: ["clip", "sidx", "--file", sidxFixture] },
  { name: "sidx-4096-bounds", oracleArgs: ["--file", sidxFixture, "--bounds"], bloodArgs: ["clip", "sidx", "--file", sidxFixture, "--bounds"] },
  { name: "sidx-4096-window", oracleArgs: ["--file", sidxFixture, "--start", "100", "--end", "145"], bloodArgs: ["clip", "sidx", "--file", sidxFixture, "--start", "100", "--end", "145"] },
  { name: "sidx-empty-v0", oracleArgs: ["--hex", sidxEmptyHex], bloodArgs: ["clip", "sidx", "--hex", sidxEmptyHex] },
];
const sidxResults = sidxCases.map((c) => {
  const a = result(run(process.execPath, [sidxOracle, ...c.oracleArgs]));
  const b = result(run(binary, c.bloodArgs));
  return { name: c.name, parity: same(a, b), bytes: a.stdout.length, oracle_rc: a.rc, blood_rc: b.rc };
});
const malformedSidx = result(run(binary, ["clip", "sidx", "--hex", "00000020"]));
const sidxParity = sidxResults.every((x) => x.parity) && malformedSidx.rc === 1;

const gate4 = gate4Matrix && sidxParity && transportHardening.large_256kb_parity && transportHardening.crlf_injection_rejected;

// Gate 4d: Strict Baseline-Verified Mutation Testing (4 behavioral mutants)
// EVERY mutant proves: (1) unmutated baseline PASSES exact oracle, (2) mutated build compiles, (3) mutant FAILS exact oracle.
const mutationSpecs = [
  {
    name: "query-encoding-space",
    file: "http.blood",
    needle: 'out.push_str("%20")',
    replacement: 'out.push_str("%2B")',
    kind: "cli",
    args: ["search", "different phrase", "--base-url", "__MUTATION_URL__", "--json"],
  },
  {
    name: "http-error-boundary",
    file: "main.blood",
    needle: "if resp.status >= 400 { return format_http_error(resp, json_mode) }",
    replacement: "if resp.status > 404 { return format_http_error(resp, json_mode) }",
    replaceAll: true,
    kind: "cli",
    args: ["transcripts", "get", "missingvid0", "--base-url", "__MUTATION_URL__", "--json"],
  },
  {
    name: "http-202-pending-exit-code",
    file: "format.blood",
    needle: 'return CliResult { code: 4, stdout: "", stderr: note_msg }',
    replacement: 'return CliResult { code: 0, stdout: "", stderr: note_msg }',
    kind: "cli",
    args: ["transcripts", "get", "pendingVid1", "--quality", "arcmira", "--base-url", "__MUTATION_URL__", "--json"],
  },
  {
    name: "sidx-timescale-offset",
    file: "clip/sidx.blood",
    needle: "let timescale = read_u32_be(bytes, body_start + 8);",
    replacement: "let timescale = read_u32_be(bytes, body_start + 9);",
    kind: "sidx",
    oracleArgs: ["--file", sidxFixture],
    bloodArgs: ["clip", "sidx", "--file", sidxFixture],
  },
];

const mutationResults = fastMode
  ? []
  : await withFakeServer(async (mutationUrl) => {
  const results = [];
  for (const spec of mutationSpecs) {
    const temp = mkdtempSync(join(tmpdir(), "arcmira-blood-mutant-"));
    try {
      cpSync(bloodDir, temp, {
        recursive: true,
        filter: (src) => !src.includes("/target") && !src.includes("/.blood"),
      });
      const sourcePath = join(temp, spec.file);
      const original = readFileSync(sourcePath, "utf8");
      if (!original.includes(spec.needle)) throw new Error(`mutation needle missing: ${spec.name}`);

      const baseBin = join(temp, "baseline");
      const baseBuild = run("blood", ["build", "arcmira.main", "--release", "--opt=3", "-o", baseBin], { cwd: temp });
      if (baseBuild.status !== 0) throw new Error(`baseline build failed for ${spec.name}: ${baseBuild.stderr}`);

      const oracleResult =
        spec.kind === "sidx"
          ? result(run(process.execPath, [sidxOracle, ...spec.oracleArgs]))
          : result(run(process.execPath, ["dist/cli/main.js", ...spec.args.map((a) => (a === "__MUTATION_URL__" ? mutationUrl : a))], { env: isolatedEnv }));

      const bloodRunArgs =
        spec.kind === "sidx"
          ? spec.bloodArgs
          : spec.args.map((a) => (a === "__MUTATION_URL__" ? mutationUrl : a));

      const baseResult = result(run(baseBin, bloodRunArgs, { env: isolatedEnv }));
      const baselinePassed = same(oracleResult, baseResult);

      const mutatedSrc = spec.replaceAll
        ? original.replaceAll(spec.needle, spec.replacement)
        : original.replace(spec.needle, spec.replacement);
      writeFileSync(sourcePath, mutatedSrc);

      const mutBin = join(temp, "mutant");
      const mutBuild = run("blood", ["build", "arcmira.main", "--release", "--opt=3", "-o", mutBin], { cwd: temp });
      const mutResult =
        mutBuild.status === 0
          ? result(run(mutBin, bloodRunArgs, { env: isolatedEnv }))
          : { rc: mutBuild.status ?? 1, stdout: "", stderr: mutBuild.stderr ?? "" };

      results.push({
        name: spec.name,
        baseline_passed: baselinePassed,
        built: mutBuild.status === 0,
        killed: baselinePassed && mutBuild.status === 0 && !same(oracleResult, mutResult),
        oracle: { rc: oracleResult.rc, stdout_sha256: digest(oracleResult.stdout), stderr_sha256: digest(oracleResult.stderr) },
        baseline: { rc: baseResult.rc, stdout_sha256: digest(baseResult.stdout), stderr_sha256: digest(baseResult.stderr) },
        mutant: { rc: mutResult.rc, stdout_sha256: digest(mutResult.stdout), stderr_sha256: digest(mutResult.stderr) },
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return results;
});
const gate4Mutations = fastMode
  ? true
  : mutationResults.length === mutationSpecs.length &&
    mutationResults.every((m) => m.baseline_passed && m.built && m.killed);

// Gate 5: Paired ABBA Benchmarks (>= 10 rounds, >= 3 warmup; skipped in --fast PR mode)
function runAbba(name, oracleCmd, bloodCmd, oracleArtifact = "dist/cli/main.js") {
  const bench = join(bloodDir, "abba_bench.py");
  const p = run(
    "python3",
    [
      bench,
      "--name", name,
      "--oracle-cmd", oracleCmd,
      "--blood-cmd", bloodCmd,
      "--oracle-artifact", oracleArtifact,
      "--blood-artifact", "blood-cli/target/arcmira-blood",
      "--rounds", "10",
      "--warmup", "3",
    ],
    { env: isolatedEnv }
  );
  if (p.status !== 0) throw new Error(`ABBA ${name} failed: ${p.stderr}`);
  const rec = JSON.parse(p.stdout);
  for (const key of ["oracle_artifact", "blood_artifact"]) {
    if (rec[key]?.path) rec[key].path = rel(rec[key].path);
  }
  return rec;
}

const abba = fastMode
  ? {}
  : await withFakeServer(async (url) => ({
  version: runAbba("arcmira-version", "node dist/cli/main.js --version", "blood-cli/target/arcmira-blood --version"),
  help: runAbba("arcmira-help", "node dist/cli/main.js --help", "blood-cli/target/arcmira-blood --help"),
  search: runAbba(
    "arcmira-search",
    `node dist/cli/main.js search payments --base-url ${url} --key test-key --json`,
    `blood-cli/target/arcmira-blood search payments --base-url ${url} --key test-key --json`
  ),
  transcript: runAbba(
    "arcmira-transcript",
    `node dist/cli/main.js transcript dQw4w9WgXcQ --base-url ${url} --key test-key --json`,
    `blood-cli/target/arcmira-blood transcript dQw4w9WgXcQ --base-url ${url} --key test-key --json`
  ),
  sidx_4096: runAbba(
    "arcmira-sidx-4096",
    `node blood-cli/sidx-oracle.mjs --file blood-cli/fixtures/sample-4096.sidx`,
    `blood-cli/target/arcmira-blood clip sidx --file blood-cli/fixtures/sample-4096.sidx`,
    "dist/cli/clip/sidx.js"
  ),
}));
const gate5 = fastMode ? true : Object.values(abba).every((x) => x.parity_ok && x.rounds_abba >= 10 && x.warmup_pairs >= 3);

const nodeBinBytes = statSync(process.execPath).size;
const bloodToolchain = run("blood", ["--version"]);
const receipt = {
  generated_at: new Date().toISOString(),
  mode: fastMode ? "fast" : "full",
  platform: `${process.platform}-${process.arch}`,
  build_flags: buildFlags.join(" "),
  size_ratchet_max_gz9_bytes: maxGz9Bytes,
  size_ratchet_ok: sizeRatchetOk,
  toolchain: {
    blood: (bloodToolchain.stdout || bloodToolchain.stderr || "unavailable").trim(),
    clang: process.env.BLOOD_CC ?? "unspecified",
    node: process.version,
  },
  fixtures,
  artifacts: {
    oracle_js_entry: { path: "dist/cli/main.js", sha256: fileDigest(oracle), raw_bytes: statSync(oracle).size },
    oracle_node_runtime_bytes: nodeBinBytes,
    blood_native_binary: {
      path: "blood-cli/target/arcmira-blood",
      sha256: fileDigest(binary),
      raw_bytes: binaryRawBytes,
      gz9_bytes: binaryGz9Bytes,
    },
  },
  otool_L: tlsProof.trim().split("\n").map(rel),
  gates: {
    gate1_provenance_and_libcurl: gate1,
    gate2_safe_blood_and_tls_quarantine: gate2,
    gate3_canary_perturbation: gate3,
    gate4_differential_parity: gate4,
    gate4_mutations_killed: gate4Mutations,
    gate5_abba_benchmark: gate5,
  },
  gate2_scanned_files: allBloodFiles.map(rel),
  gate2_violations: gate2Violations,
  differential_matrix_summary: {
    total: matrix.length,
    passed: matrix.filter((r) => r.parity).length,
    failed: matrix.filter((r) => !r.parity).length,
  },
  differential_matrix: matrix,
  transport_hardening: transportHardening,
  sidx_parity: { valid: sidxParity, cases: sidxResults, malformed_exit: malformedSidx.rc },
  mutations: mutationResults,
  blood_checks: verificationCommands,
  abba_benchmark: abba,
  status: gate1 && gate2 && gate3 && gate4 && gate4Mutations && gate5 && bloodChecksPass ? "PASS" : "REVIEW",
};
if (!fastMode) {
  writeFileSync(join(bloodDir, "blood-verify-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
}
console.log(
  JSON.stringify(
    {
      status: receipt.status,
      build_flags: receipt.build_flags,
      gates: receipt.gates,
      blood_checks: receipt.blood_checks,
      differential_matrix_summary: receipt.differential_matrix_summary,
      transport_hardening: receipt.transport_hardening,
      sidx_parity: receipt.sidx_parity,
      mutations: receipt.mutations.map((m) => ({ name: m.name, baseline_passed: m.baseline_passed, built: m.built, killed: m.killed })),
      binary: { raw_bytes: receipt.artifacts.blood_native_binary.raw_bytes, gz9_bytes: receipt.artifacts.blood_native_binary.gz9_bytes },
      abba_summary: Object.fromEntries(
        Object.entries(abba).map(([k, v]) => [
          k,
          {
            oracle_med_ms: v.oracle_latency.median_ms,
            blood_med_ms: v.blood_latency.median_ms,
            speedup_x: v.speedup_median_x,
            oracle_rss_mb: v.oracle_peak_rss_mb,
            blood_rss_mb: v.blood_peak_rss_mb,
          },
        ])
      ),
    },
    null,
    2
  )
);
if (receipt.status !== "PASS") process.exitCode = 1;
