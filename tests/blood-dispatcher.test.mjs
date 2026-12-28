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
const c23Bin = join(root, "native-cli", "target", "arcmira-native");
const bloodBin = join(root, "blood-cli", "target", "arcmira-blood");
const nativeBin = existsSync(c23Bin) ? c23Bin : bloodBin;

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

test("bin/arcmira respects ARCMIRA_USE_NODE=1 and ARCMIRA_NATIVE=0 kill-switches", async () => {
  const fake = await startFake();
  try {
    // Explicit kill-switch ARCMIRA_USE_NODE=1 always forces Node
    const killed = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE: "1",
      ARCMIRA_USE_NODE: "1",
      ARCMIRA_NATIVE_BIN: nativeBin,
    });
    assert.equal(killed.status, 0, killed.stderr);
    assert.doesNotMatch(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)/);

    // ARCMIRA_NATIVE=0 opts out of native default
    const optedOut = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE: "0",
      ARCMIRA_NATIVE_BIN: nativeBin,
    });
    assert.equal(optedOut.status, 0, optedOut.stderr);
    assert.doesNotMatch(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)/);

    // When no native binary is present, default invocation transparently falls back to Node
    const fallback = await run(shim, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE_BIN: "/nonexistent/arcmira-native",
    });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.doesNotMatch(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)/);
  } finally {
    await fake.close();
  }
});

test("bin/arcmira defaults to native fast-path, matches Node byte-for-byte, and falls back gracefully", async (t) => {
  if (!existsSync(nativeBin)) {
    t.skip("no native binary built in this environment");
    return;
  }
  const fake = await startFake();
  const tmp = mkdtempSync(join(tmpdir(), "arcmira-native-link-"));
  try {
    // 1. Default invocation (no env flag) uses native fast-path, matches Node byte-for-byte, and emits (native) UA
    const fastCases = [
      ["--version"],
      ["--help"],
      ["help"],
      ["help", "monitors"],
      ["examples"],
      ["examples", "--json"],
      ["docs"],
      ["docs", "--json"],
      ["keys"],
      ["keys", "--json"],
      ["auth"],
      ["auth", "token"],
      ["auth", "token", "--reveal"],
      ["auth", "token", "--json"],
      ["auth", "status", "--base-url", fake.baseUrl],
      ["search", "payments", "--dry-run"],
      ["search", "payments", "--base-url", fake.baseUrl, "--json"],
      ["api", "GET", "/v1/mentions", "-F", "entity_id=ent_14", "--paginate", "--base-url", fake.baseUrl, "--json"],
      ["transcript", "pendingVid1", "--quality", "arcmira", "--base-url", fake.baseUrl, "--json"],
      ["transcript", "brokeVid001", "--quality", "arcmira", "--base-url", fake.baseUrl],
    ];
    for (const args of fastCases) {
      const nod = await run(process.execPath, [nodeEntry, ...args]);
      const nat = await run(shim, args, { ARCMIRA_NATIVE_BIN: nativeBin });
      assert.equal(nat.status, nod.status, `rc mismatch for ${args.join(" ")}`);
      assert.equal(nat.stdout, nod.stdout, `stdout mismatch for ${args.join(" ")}`);
      assert.equal(nat.stderr, nod.stderr, `stderr mismatch for ${args.join(" ")}`);
    }
    const lastUa = fake.requests.at(-1).headers["user-agent"] ?? "";
    assert.match(lastUa, /^arcmira-cli\/\d+\.\d+\.\d+ \(native\)$/);

    // Verify fast-pathed api --paginate and auth status actually hit the native binary (not Node)
    for (const args of [
      ["auth", "status", "--base-url", fake.baseUrl, "--json"],
      ["api", "GET", "/v1/mentions", "-F", "entity_id=ent_14", "--paginate", "--base-url", fake.baseUrl, "--json"],
    ]) {
      const nat = await run(shim, args, { ARCMIRA_NATIVE_BIN: nativeBin });
      assert.equal(nat.status, 0, nat.stderr);
      assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);
    }

    // 2. Symlink named `arcmira-native` continues to work cleanly
    const aliasPath = join(tmp, "arcmira-native");
    symlinkSync(shim, aliasPath);
    const viaAlias = await run(aliasPath, ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"], {
      ARCMIRA_NATIVE_BIN: nativeBin,
    });
    assert.equal(viaAlias.status, 0, viaAlias.stderr);
    assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);

    // 3. Node-only commands & subcommand --help cleanly delegate to Node by default
    for (const args of [
      ["search", "--help"],
      ["help", "search"],
      ["help", "monitors", "create"],
      ["setup", "--dry-run", "--offline", "--json"],
      ["schema", "webhooks", "--json"],
      ["clip", "open", "dQw4w9WgXcQ", "--start", "10", "--end", "20", "--no-open", "--json"],
    ]) {
      const nod = await run(process.execPath, [nodeEntry, ...args]);
      const hyb = await run(shim, args, { ARCMIRA_NATIVE_BIN: nativeBin });
      assert.equal(hyb.status, nod.status, `fallback rc mismatch for ${args.join(" ")}`);
      assert.equal(hyb.stdout, nod.stdout, `fallback stdout mismatch for ${args.join(" ")}`);
    }

    // 4. Bundled single-package layout (bin/native/<platform>/arcmira-native) auto-discovers by default
    const plat = `${process.platform}-${process.arch}`;
    if (["darwin-arm64", "linux-x64", "linux-arm64"].includes(plat)) {
      const stagedPkg = join(tmp, "pkg-native");
      mkdirSync(join(stagedPkg, "bin", "native", plat), { recursive: true });
      copyFileSync(shim, join(stagedPkg, "bin", "arcmira"));
      chmodSync(join(stagedPkg, "bin", "arcmira"), 0o755);
      copyFileSync(nativeBin, join(stagedPkg, "bin", "native", plat, "arcmira-native"));
      chmodSync(join(stagedPkg, "bin", "native", plat, "arcmira-native"), 0o755);
      symlinkSync(join(root, "dist"), join(stagedPkg, "dist"));
      const bundled = await run(
        join(stagedPkg, "bin", "arcmira"),
        ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"],
      );
      assert.equal(bundled.status, 0, bundled.stderr);
      assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);

      // 5. Compatibility fallback: legacy bin/native/<platform>/arcmira-blood still auto-discovers if present
      const legacyPkg = join(tmp, "pkg-legacy");
      mkdirSync(join(legacyPkg, "bin", "native", plat), { recursive: true });
      copyFileSync(shim, join(legacyPkg, "bin", "arcmira"));
      chmodSync(join(legacyPkg, "bin", "arcmira"), 0o755);
      copyFileSync(nativeBin, join(legacyPkg, "bin", "native", plat, "arcmira-blood"));
      chmodSync(join(legacyPkg, "bin", "native", plat, "arcmira-blood"), 0o755);
      symlinkSync(join(root, "dist"), join(legacyPkg, "dist"));
      const legacy = await run(
        join(legacyPkg, "bin", "arcmira"),
        ["api", "GET", "/v1/health", "--base-url", fake.baseUrl, "--json"],
      );
      assert.equal(legacy.status, 0, legacy.stderr);
      assert.match(fake.requests.at(-1).headers["user-agent"] ?? "", /\(native\)$/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    await fake.close();
  }
});

test("native-cli and blood-cli version sync checks pass with zero drift", async () => {
  const natRes = await run(process.execPath, ["scripts/sync-native-version.mjs", "--check"]);
  assert.equal(natRes.status, 0, natRes.stderr);
  assert.match(natRes.stdout, /matches package\.json/);

  const bloodRes = await run(process.execPath, ["scripts/sync-blood-version.mjs", "--check"]);
  assert.equal(bloodRes.status, 0, bloodRes.stderr);
  assert.match(bloodRes.stdout, /matches package\.json/);
});
