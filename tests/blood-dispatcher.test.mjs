import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFake } from "./fake-v1.mjs";

const execFileAsync = promisify(execFile);
const root = resolve(new URL("..", import.meta.url).pathname);
const shim = join(root, "bin", "arcmira");
const nodeEntry = join(root, "dist", "cli", "main.js");
const nativeBin = join(root, "blood-cli", "target", "arcmira-blood");

const baseEnv = {
  ...process.env,
  ARCMIRA_API_KEY: "test-key",
  HOME: "/tmp/arcmira-dispatch-test-nohome",
  XDG_CONFIG_HOME: "/tmp/arcmira-dispatch-test-noxdg",
};

async function run(cmd, args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: root,
      encoding: "utf8",
      env: { ...baseEnv, ...env },
      timeout: 30000,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("bin/arcmira defaults to Node unless ARCMIRA_NATIVE=1 or invoked as arcmira-native", async () => {
  const fake = await startFake();
  try {
    // Default invocation of bin/arcmira stays on Node (switch-ready default-off)
    const def = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"]);
    assert.equal(def.status, 0, def.stderr);
    const defUa = fake.requests.at(-1).headers["user-agent"] ?? "";
    assert.doesNotMatch(defUa, /\(native\)/);

    // Explicit kill-switch ARCMIRA_USE_NODE=1 overrides ARCMIRA_NATIVE=1
    const killed = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE: "1",
      ARCMIRA_USE_NODE: "1",
    });
    assert.equal(killed.status, 0, killed.stderr);
    assert.doesNotMatch(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)/);
  } finally {
    await fake.close();
  }
});

test("bin/arcmira native fast-path sends (native) User-Agent, matches Node byte-for-byte, and falls back gracefully", async (t) => {
  if (!existsSync(nativeBin)) {
    t.skip("blood-cli/target/arcmira-blood not built in this environment");
    return;
  }
  const fake = await startFake();
  const tmp = mkdtempSync(join(tmpdir(), "arcmira-native-link-"));
  try {
    // 1. Native fast-path via ARCMIRA_NATIVE=1 matches Node byte-for-byte + emits (native) UA for $0 server-side monitoring
    const fastCases = [
      ["--version"],
      ["--help"],
      ["search", "payments", "--base-url", fake.baseUrl, "--json"],
      ["transcript", "pendingVid1", "--quality", "arcmira", "--base-url", fake.baseUrl, "--json"],
      ["transcript", "brokeVid001", "--quality", "arcmira", "--base-url", fake.baseUrl],
    ];
    for (const args of fastCases) {
      const nod = await run(process.execPath, [nodeEntry, ...args]);
      const nat = await run(shim, args, { ARCMIRA_NATIVE: "1", ARCMIRA_NATIVE_BIN: nativeBin });
      assert.equal(nat.status, nod.status, `rc mismatch for ${args.join(" ")}`);
      assert.equal(nat.stdout, nod.stdout, `stdout mismatch for ${args.join(" ")}`);
      assert.equal(nat.stderr, nod.stderr, `stderr mismatch for ${args.join(" ")}`);
    }
    const lastUa = fake.requests.at(-1).headers["user-agent"] ?? "";
    assert.match(lastUa, /^arcmira-cli\/\d+\.\d+\.\d+ \(native\)$/);

    // 2. Symlink named `arcmira-native` enables native automatically without env flag
    const aliasPath = join(tmp, "arcmira-native");
    symlinkSync(shim, aliasPath);
    const viaAlias = await run(aliasPath, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE_BIN: nativeBin,
    });
    assert.equal(viaAlias.status, 0, viaAlias.stderr);
    assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);

    // 3. Node-only commands & subcommand --help cleanly delegate to Node even when ARCMIRA_NATIVE=1
    for (const args of [
      ["search", "--help"],
      ["examples"],
      ["schema", "webhooks", "--json"],
      ["clip", "open", "dQw4w9WgXcQ", "--start", "10", "--end", "20", "--no-open", "--json"],
    ]) {
      const nod = await run(process.execPath, [nodeEntry, ...args]);
      const hyb = await run(shim, args, { ARCMIRA_NATIVE: "1", ARCMIRA_NATIVE_BIN: nativeBin });
      assert.equal(hyb.status, nod.status, `fallback rc mismatch for ${args.join(" ")}`);
      assert.equal(hyb.stdout, nod.stdout, `fallback stdout mismatch for ${args.join(" ")}`);
    }

    // 4. Missing native binary falls back seamlessly to Node with zero error
    const missing = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE: "1",
      ARCMIRA_NATIVE_BIN: "/nonexistent/arcmira-blood",
    });
    assert.equal(missing.status, 0, missing.stderr);
    assert.doesNotMatch(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)/);

    // 5. Bundled single-package layout (bin/native/<platform>/arcmira-blood) auto-discovers without ARCMIRA_NATIVE_BIN
    const plat = `${process.platform}-${process.arch}`;
    if (["darwin-arm64", "linux-x64", "linux-arm64"].includes(plat)) {
      const stagedPkg = join(tmp, "pkg");
      mkdirSync(join(stagedPkg, "bin", "native", plat), { recursive: true });
      copyFileSync(shim, join(stagedPkg, "bin", "arcmira"));
      chmodSync(join(stagedPkg, "bin", "arcmira"), 0o755);
      copyFileSync(nativeBin, join(stagedPkg, "bin", "native", plat, "arcmira-blood"));
      chmodSync(join(stagedPkg, "bin", "native", plat, "arcmira-blood"), 0o755);
      symlinkSync(join(root, "dist"), join(stagedPkg, "dist"));
      const bundled = await run(
        join(stagedPkg, "bin", "arcmira"),
        ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"],
        { ARCMIRA_NATIVE: "1" },
      );
      assert.equal(bundled.status, 0, bundled.stderr);
      assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    await fake.close();
  }
});

test("sync-blood-version.mjs --check passes with zero drift", async () => {
  const res = await run(process.execPath, ["scripts/sync-blood-version.mjs", "--check"]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /matches package\.json/);
});
