import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const bin = new URL("../dist/cli/main.js", import.meta.url).pathname;
const pkgVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const bundledSkillsDir = new URL("../skills/", import.meta.url).pathname;

const skillsSync = await import(new URL("../dist/cli/skills-sync.js", import.meta.url).href);
const updateCheck = await import(new URL("../dist/cli/update-check.js", import.meta.url).href);
const clipServer = await import(new URL("../dist/cli/clip/server.js", import.meta.url).href);

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function makeSkill(slug, bodyNote) {
    const content = `---\nname: ${slug}\ndescription: "Synced Arcmira skill ${slug} (${bodyNote})."\n---\n\n# ${slug}\n\n${bodyNote}\n`;
    return { slug, sha256: sha256(content), content };
}

function cleanHomeEnv(home, extra = {}) {
    return {
        HOME: home,
        PATH: "/usr/bin:/bin",
        XDG_CONFIG_HOME: join(home, ".config"),
        NO_COLOR: "1",
        ...extra,
    };
}

async function arcmira(args, env) {
    try {
        const { stdout, stderr } = await run(process.execPath, [bin, ...args], { env });
        return { code: 0, stdout, stderr };
    } catch (error) {
        return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
    }
}

async function startManifestServer(handler) {
    const requests = [];
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
            const url = new URL(req.url, "http://127.0.0.1");
            const entry = {
                method: req.method,
                path: url.pathname,
                query: Object.fromEntries(url.searchParams),
                headers: req.headers,
                body,
            };
            requests.push(entry);
            handler(entry, res);
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    return {
        baseUrl: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

test("detectSkillsSurface maps single agents to surface ids and multi-agent sets to cli_default", () => {
    assert.equal(skillsSync.detectSkillsSurface(["codex"]), "cli_codex");
    assert.equal(skillsSync.detectSkillsSurface(["claude-code"]), "cli_claude");
    assert.equal(skillsSync.detectSkillsSurface(["grok-build-cursor"]), "cli_cursor");
    assert.equal(skillsSync.detectSkillsSurface(["gemini"]), "cli_gemini");
    assert.equal(skillsSync.detectSkillsSurface(["codex", "grok-build-cursor"]), "cli_default");
    assert.equal(skillsSync.detectSkillsSurface([]), "cli_default");
    assert.equal(skillsSync.surfaceFromLock({ version: 1, canonical: "/tmp", skills: [], links: { "grok-build-cursor": ["arcmira"] }, installedAt: "" }), "cli_cursor");
    assert.equal(skillsSync.surfaceFromLock({ version: 1, canonical: "/tmp", skills: [], links: {}, surface: "cli_codex", installedAt: "" }), "cli_codex");
});

test("fetchSkillsManifest verifies SHA-256, handles slug/name, ETag 304, and offline/CI gates", async () => {
    const s1 = makeSkill("arcmira", "manifest v1");
    const s2Content = `---\nname: youtube-clipper\ndescription: "Synced Arcmira clipper skill v1."\n---\n\nclip v1\n`;
    const s2 = { name: "youtube-clipper", sha256: sha256(s2Content), content: s2Content };
    const etag = '"rev_v1_etag"';

    const srv = await startManifestServer((req, res) => {
        if (req.headers["if-none-match"] === etag) {
            res.writeHead(304, { etag, "x-arcmira-skills-rev": "rev_v1" });
            return res.end();
        }
        res.writeHead(200, { "content-type": "application/json", etag });
        res.end(JSON.stringify({
            schema_version: 1,
            rev: "rev_v1",
            default_arm: "control",
            min_cli_version: "0.6.0",
            notices: [{ id: "n1", severity: "info", message: "Skills updated", once_per_rev: true }],
            skills: [s1, s2],
        }));
    });

    try {
        // Offline & CI short-circuit with zero network calls
        const off1 = await skillsSync.fetchSkillsManifest({ baseUrl: srv.baseUrl, surface: "cli_codex", cliVersion: pkgVersion, env: { ARCMIRA_OFFLINE: "1" } });
        assert.deepEqual(off1, { status: "fallback", reason: "offline_env" });
        const off2 = await skillsSync.fetchSkillsManifest({ baseUrl: srv.baseUrl, surface: "cli_codex", cliVersion: pkgVersion, env: { CI: "1" } });
        assert.deepEqual(off2, { status: "fallback", reason: "offline_env" });
        assert.equal(srv.requests.length, 0);

        // Live fetch succeeds and verifies both slug and name entries
        const ok = await skillsSync.fetchSkillsManifest({ baseUrl: srv.baseUrl, surface: "cli_codex", cliVersion: pkgVersion, env: {} });
        assert.equal(ok.status, "ok");
        assert.equal(ok.rev, "rev_v1");
        assert.equal(ok.etag, etag);
        assert.equal(ok.skills.length, 2);
        assert.equal(ok.skills[0].name, "arcmira");
        assert.equal(ok.skills[1].name, "youtube-clipper");
        assert.equal(ok.notices.length, 1);
        assert.equal(srv.requests[0].path, "/v1/skills/manifest");
        assert.deepEqual(srv.requests[0].query, { surface: "cli_codex", cli: pkgVersion });
        assert.equal(srv.requests[0].headers["user-agent"], `arcmira-cli/${pkgVersion}`);

        // ETag 304 cache hit
        const notMod = await skillsSync.fetchSkillsManifest({
            baseUrl: srv.baseUrl,
            surface: "cli_codex",
            cliVersion: pkgVersion,
            currentRev: "rev_v1",
            etag,
            env: {},
        });
        assert.deepEqual(notMod, { status: "not_modified", rev: "rev_v1", etag });
        assert.equal(srv.requests[1].headers["if-none-match"], etag);
    } finally {
        await srv.close();
    }
});

test("fetchSkillsManifest rejects tampered SHA-256 and path-traversal skill names", async () => {
    let mode = "tampered";
    const srv = await startManifestServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "tampered") {
            const good = makeSkill("arcmira", "legit");
            return res.end(JSON.stringify({
                schema_version: 1,
                rev: "rev_tampered",
                skills: [{ ...good, content: good.content + "TAMPERED" }],
            }));
        }
        const evilContent = "---\nname: evil\ndescription: Arcmira evil\n---\n";
        return res.end(JSON.stringify({
            schema_version: 1,
            rev: "rev_traversal",
            skills: [{ slug: mode, sha256: sha256(evilContent), content: evilContent }],
        }));
    });

    const home = mkdtempSync(join(tmpdir(), "arcmira-tamper-"));
    try {
        const tampered = await skillsSync.fetchSkillsManifest({ baseUrl: srv.baseUrl, surface: "cli_cursor", cliVersion: pkgVersion, env: {} });
        assert.deepEqual(tampered, { status: "fallback", reason: "sha256_mismatch" });

        // Setup falls back safely to bundled public_clean stubs when manifest SHA-256 is tampered
        mkdirSync(join(home, ".cursor"), { recursive: true });
        const setupRes = await arcmira(["setup", "--yes", "--only", "cursor", "--base-url", srv.baseUrl], cleanHomeEnv(home));
        assert.equal(setupRes.code, 0, setupRes.stderr);
        const bundledArcmira = readFileSync(join(bundledSkillsDir, "arcmira", "SKILL.md"), "utf8");
        assert.equal(readFileSync(join(home, ".agents", "skills", "arcmira", "SKILL.md"), "utf8"), bundledArcmira);
        const lock = JSON.parse(readFileSync(join(home, ".agents", ".arcmira-skill-lock.json"), "utf8"));
        assert.equal(lock.manifestRev, undefined, "fallback must not record tampered rev");

        // Path traversal / invalid slugs rejected
        for (const badSlug of ["../escaped", "foo/bar", "foo\\bar", "..", "UPPERCASE", "has space"]) {
            mode = badSlug;
            const res = await skillsSync.fetchSkillsManifest({ baseUrl: srv.baseUrl, surface: "cli_default", cliVersion: pkgVersion, env: {} });
            assert.deepEqual(res, { status: "fallback", reason: "invalid_skill_slug" }, `slug "${badSlug}" must be rejected`);
        }
        assert.equal(existsSync(join(home, ".agents", "escaped")), false);
    } finally {
        rmSync(home, { recursive: true, force: true });
        await srv.close();
    }
});

test("arcmira setup succeeds offline / against unreachable server using bundled public_clean stubs", async () => {
    const home = mkdtempSync(join(tmpdir(), "arcmira-offline-setup-"));
    try {
        mkdirSync(join(home, ".cursor"), { recursive: true });
        const res = await arcmira(["setup", "--yes", "--only", "cursor", "--base-url", "http://127.0.0.1:9"], cleanHomeEnv(home));
        assert.equal(res.code, 0, res.stderr);
        const bundledDirs = readdirSync(bundledSkillsDir).sort();
        for (const name of bundledDirs) {
            const installed = readFileSync(join(home, ".agents", "skills", name, "SKILL.md"), "utf8");
            const bundled = readFileSync(join(bundledSkillsDir, name, "SKILL.md"), "utf8");
            assert.equal(installed, bundled, `offline fallback should install bundled ${name}`);
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("arcmira skills sync updates canonical store, symlinks, lockfile, X-Arcmira-Skills-Rev header, clip /health, and clean --json", async () => {
    let rev = "rev_20261215_a";
    let etag = '"etag_a"';
    let skills = [makeSkill("arcmira", "streamed A"), makeSkill("youtube-clipper", "clipper A")];

    const srv = await startManifestServer((req, res) => {
        if (req.path === "/v1/skills/manifest") {
            if (req.headers["if-none-match"] === etag) {
                res.writeHead(304, { etag, "x-arcmira-skills-rev": rev });
                return res.end();
            }
            res.writeHead(200, { "content-type": "application/json", etag });
            return res.end(JSON.stringify({
                schema_version: 1,
                rev,
                notices: [{ id: "notice_sync_1", severity: "info", message: "New clip workflow live!" }],
                skills,
            }));
        }
        if (req.path === "/v1/me") {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({
                account: { id: "acc_1", name: "Acme", kind: "team", plan: "ultra" },
                role: "admin",
                tier: "ultra",
                scopes: ["read"],
                rate_limit: 120,
                credential_kind: "api_key",
                key_id: "key_1",
                usage: { rows_used: 0, monthly_rows: 1000 },
            }));
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found", code: "route_not_found", message: "not found" } }));
    });

    const home = mkdtempSync(join(tmpdir(), "arcmira-sync-e2e-"));
    const env = cleanHomeEnv(home, { ARCMIRA_BASE_URL: srv.baseUrl, ARCMIRA_API_KEY: "test-key" });
    try {
        mkdirSync(join(home, ".cursor"), { recursive: true });

        // 1. Initial setup streams rev_20261215_a into canonical store & Cursor symlinks
        const setup1 = await arcmira(["setup", "--yes", "--only", "cursor"], env);
        assert.equal(setup1.code, 0, setup1.stderr);
        assert.match(readFileSync(join(home, ".agents", "skills", "arcmira", "SKILL.md"), "utf8"), /streamed A/);
        assert.equal(lstatSync(join(home, ".cursor", "skills", "youtube-clipper")).isSymbolicLink(), true);
        const lock1 = JSON.parse(readFileSync(join(home, ".agents", ".arcmira-skill-lock.json"), "utf8"));
        assert.equal(lock1.manifestRev, "rev_20261215_a");
        assert.equal(lock1.manifestEtag, etag);
        assert.equal(lock1.surface, "cli_cursor");

        // 2. Subsequent skills sync hits 304 Not Modified -> up to date
        const sync304 = await arcmira(["skills", "sync"], env);
        assert.equal(sync304.code, 0, sync304.stderr);
        assert.match(sync304.stdout, /✓ Skills already up to date \(rev_20261215_a\)/);

        // 3. Server publishes rev_20261215_b with a new third skill -> skills sync --json updates store & symlinks with ZERO ANSI/broadcast noise
        rev = "rev_20261215_b";
        etag = '"etag_b"';
        skills = [
            makeSkill("arcmira", "streamed B"),
            makeSkill("youtube-clipper", "clipper B"),
            makeSkill("find-quotes", "quotes B"),
        ];
        const syncJson = await arcmira(["skills", "sync", "--json"], env);
        assert.equal(syncJson.code, 0, syncJson.stderr);
        assert.doesNotMatch(syncJson.stdout + syncJson.stderr, /\x1b\[/, "--json must contain zero ANSI escapes");
        assert.equal(syncJson.stderr, "", "--json must emit zero broadcast notice noise on stderr");
        const parsedSync = JSON.parse(syncJson.stdout);
        assert.equal(parsedSync.status, "synced");
        assert.equal(parsedSync.rev, "rev_20261215_b");
        assert.equal(parsedSync.skill_count, 3);
        assert.match(readFileSync(join(home, ".agents", "skills", "arcmira", "SKILL.md"), "utf8"), /streamed B/);
        assert.match(readFileSync(join(home, ".cursor", "skills", "find-quotes", "SKILL.md"), "utf8"), /quotes B/);
        assert.equal(lstatSync(join(home, ".cursor", "skills", "find-quotes")).isSymbolicLink(), true);

        // 3b. Default `arcmira skills list` shows manifest rev, source, descriptions, and ordered footer (without Linked agents)
        const listDefault = await arcmira(["skills", "list"], env);
        assert.equal(listDefault.code, 0, listDefault.stderr);
        assert.match(listDefault.stdout, /^Arcmira skills +3 installed · rev rev_20261215_b · manifest$/m);
        assert.match(listDefault.stdout, /^  arcmira +Synced Arcmira skill arcmira \(streamed B\)$/m);
        assert.doesNotMatch(listDefault.stdout, /Linked agents|-> \.\.\//);

        // 4. Subsequent CLI SDK command AND `arcmira api` both send X-Arcmira-Skills-Rev + User-Agent: arcmira-cli/<ver>
        const who = await arcmira(["whoami", "--json"], env);
        assert.equal(who.code, 0, who.stderr);
        const sdkReq = srv.requests.findLast((r) => r.path === "/v1/me");
        assert.equal(sdkReq.headers["x-arcmira-skills-rev"], "rev_20261215_b");
        assert.equal(sdkReq.headers["user-agent"], `arcmira-cli/${pkgVersion}`);

        const apiCall = await arcmira(["api", "GET", "/v1/me"], env);
        assert.equal(apiCall.code, 0, apiCall.stderr);
        const rawReq = srv.requests.at(-1);
        assert.equal(rawReq.headers["x-arcmira-skills-rev"], "rev_20261215_b");
        assert.equal(rawReq.headers["user-agent"], `arcmira-cli/${pkgVersion}`);

        // 5. Clip server /health reports cliVersion and skillsRev from the updated lockfile
        const prevHome = process.env.HOME;
        const prevAgents = process.env.AGENTS_HOME;
        process.env.HOME = home;
        delete process.env.AGENTS_HOME;
        const clipd = clipServer.createClipServer(0, "127.0.0.1");
        await new Promise((resolve) => clipd.listen(0, "127.0.0.1", resolve));
        try {
            const healthRes = await fetch(`http://127.0.0.1:${clipd.address().port}/health`);
            assert.equal(healthRes.status, 200);
            const hj = await healthRes.json();
            assert.equal(hj.cliVersion, pkgVersion);
            assert.equal(hj.skillsRev, "rev_20261215_b");
        } finally {
            await new Promise((resolve) => clipd.close(resolve));
            if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
            if (prevAgents === undefined) delete process.env.AGENTS_HOME; else process.env.AGENTS_HOME = prevAgents;
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
        await srv.close();
    }
});

test("broadcast notices respect TTY, --json, CI, expires_at, CLI version bounds, and id/once_per_rev dedupe", () => {
    const dir = mkdtempSync(join(tmpdir(), "arcmira-notices-"));
    try {
        const now = Date.parse("2026-12-15T12:00:00Z");
        updateCheck.saveManifestNotices(dir, "rev_1", [
            { id: "expired", severity: "info", message: "Old news", expires_at: "2026-12-14T00:00:00Z" },
            { id: "too_new", severity: "info", message: "For 0.9+", min_cli_version: "0.9.0" },
            { id: "too_old", severity: "deprecation", message: "For <=0.5", max_cli_version: "0.5.0" },
            { id: "active_upgrade", severity: "upgrade", message: "Upgrade for faster sync", max_cli_version: "0.7.0", url: "https://arcmira.com/cli", once_per_rev: true },
            { id: "active_info", severity: "info", message: "Always once", min_cli_version: "0.6.0" },
        ], now);

        // Suppressed in non-TTY, --json, CI, and ARCMIRA_NO_UPDATE_CHECK
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: false, json: false, now }), undefined);
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: true, now }), undefined);
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", { CI: "1" }, { isTTY: true, json: false, now }), undefined);
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", { ARCMIRA_NO_UPDATE_CHECK: "1" }, { isTTY: true, json: false, now }), undefined);

        // Interactive TTY prints eligible notices once each
        const first = updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: false, now });
        assert.equal(first, "[arcmira] Update: Upgrade for faster sync (https://arcmira.com/cli)");

        const second = updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: false, now });
        assert.equal(second, "[arcmira] Always once");

        // All eligible notices seen -> silent on third run
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: false, now }), undefined);

        // New rev replays `once_per_rev: true` notice, while `active_info` stays deduped by id
        updateCheck.saveManifestNotices(dir, "rev_2", [
            { id: "active_upgrade", severity: "upgrade", message: "Upgrade for faster sync", max_cli_version: "0.7.0", url: "https://arcmira.com/cli", once_per_rev: true },
            { id: "active_info", severity: "info", message: "Always once", min_cli_version: "0.6.0" },
        ], now + 1000);

        const onRev2 = updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: false, now: now + 1000 });
        assert.equal(onRev2, "[arcmira] Update: Upgrade for faster sync (https://arcmira.com/cli)");
        assert.equal(updateCheck.nextBroadcastNotice(dir, "0.6.3", {}, { isTTY: true, json: false, now: now + 1000 }), undefined);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
