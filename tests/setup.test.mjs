import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const bin = new URL("../dist/cli/main.js", import.meta.url).pathname;
const skillsDir = new URL("../skills/", import.meta.url).pathname;
const skills = readdirSync(skillsDir).map((name) => ({ name, content: readFileSync(join(skillsDir, name, "SKILL.md"), "utf8") }));
const skill = skills.find((s) => s.name === "arcmira").content;
const MCP_URL = "https://mcp.arcmira.com/mcp";

/** A home with every agent present: fake claude and codex CLIs that remember `mcp add`, and the config dirs of the rest. */
function machine() {
    const home = mkdtempSync(join(tmpdir(), "arcmira-setup-"));
    const fakeBin = join(home, "bin");
    mkdirSync(fakeBin);
    const plugins = join(home, ".claude", "plugins");
    for (const name of ["claude", "codex"]) {
        const script = [
            "#!/bin/sh",
            `echo "$@" >> "${home}/${name}.log"`,
            `if [ "$1" = plugin ] && [ "$2" = marketplace ]; then mkdir -p "${plugins}"; echo '{"arcmira":{"source":{"source":"github","repo":"arcmira/mcp"}}}' > "${plugins}/known_marketplaces.json"; echo '{"extraKnownMarketplaces":{"arcmira":{"source":{"source":"github","repo":"arcmira/mcp"}}},"theme":"dark"}' > "${home}/.claude/settings.json"; exit 0; fi`,
            `if [ "$1" = plugin ] && [ "$2" = install ]; then mkdir -p "${plugins}"; echo '{"version":2,"plugins":{"arcmira@arcmira":[{"scope":"user"}]}}' > "${plugins}/installed_plugins.json"; exit 0; fi`,
            `if [ "$2" = get ]; then test -f "${home}/${name}.added"; exit $?; fi`,
            `if [ "$2" = add ]; then touch "${home}/${name}.added"; fi`,
            "",
        ].join("\n");
        writeFileSync(join(fakeBin, name), script);
        chmodSync(join(fakeBin, name), 0o755);
    }
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".cursor"));
    mkdirSync(join(home, ".gemini"));
    writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ theme: "Ayu", mcpServers: { other: { url: "https://example.com/mcp" } } }));
    const support = process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
    mkdirSync(join(support, "Code", "User"), { recursive: true });
    if (process.platform === "darwin") mkdirSync(join(support, "Claude"));
    const env = { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin`, XDG_CONFIG_HOME: join(home, ".config"), ARCMIRA_OFFLINE: "1" };
    return { home, env, vscode: join(support, "Code", "User", "mcp.json") };
}

async function arcmira(args, env) {
    try {
        const { stdout, stderr } = await run(process.execPath, [bin, ...args], { env: { TMPDIR: tmpdir(), ...env } });
        return { code: 0, stdout, stderr };
    } catch (error) {
        return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

test("setup --dry-run finds every agent and writes nothing", async () => {
    const m = machine();
    const r = await arcmira(["setup", "--dry-run"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^claude-code +plugin +would add +.*plugin marketplace add arcmira\/mcp/m);
    assert.match(r.stdout, /^claude-code +update +would set +auto-update on for marketplace arcmira/m);
    for (const agent of ["codex", "grok-build-cursor", "vscode", "gemini"]) assert.match(r.stdout, new RegExp(`^${agent} +mcp +would add`, "m"));
    assert.match(r.stdout, /^canonical +skill +would write +\d+ skills \(~\/\.agents\/skills\)/m);
    assert.match(r.stdout, /^grok-build-cursor +skill +would install +\d+ skills \(symlinks in ~\/\.cursor\/skills\)/m);
    assert.equal(existsSync(join(m.home, ".cursor", "mcp.json")), false);
    assert.equal(existsSync(join(m.home, ".agents", "skills")), false);
    assert.equal(existsSync(join(m.home, ".claude", "skills")), false);
    assert.equal(existsSync(join(m.home, "claude.log")), true, "dry run may ask claude mcp get");
    assert.doesNotMatch(readFileSync(join(m.home, "claude.log"), "utf8"), /add|install/);

    // --dry-run --copy previews copies cleanly without writing
    const dryCopy = await arcmira(["setup", "--dry-run", "--copy", "--only", "grok-build-cursor"], m.env);
    assert.equal(dryCopy.code, 0, dryCopy.stderr);
    assert.match(dryCopy.stdout, /copies in ~\/\.cursor\/skills/);
    assert.doesNotMatch(dryCopy.stdout, /copys/);
    assert.equal(existsSync(join(m.home, ".cursor", "skills")), false);

    // setup --help documents --dry-run and --copy explicitly
    const helpRes = await arcmira(["setup", "--help"], m.env);
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--dry-run/);
    assert.match(helpRes.stdout, /--copy/);
});

test("setup --yes connects every agent with updates on, installs every skill, and a second run changes nothing", async () => {
    const m = machine();
    const first = await arcmira(["setup", "--yes"], m.env);
    assert.equal(first.code, 0, first.stderr);
    const claudeLog = readFileSync(join(m.home, "claude.log"), "utf8");
    assert.match(claudeLog, /plugin marketplace add arcmira\/mcp/);
    assert.match(claudeLog, /plugin install arcmira@arcmira --scope user/);
    assert.doesNotMatch(claudeLog, /mcp add/, "the plugin carries the MCP server");
    const settings = readJson(join(m.home, ".claude", "settings.json"));
    assert.deepEqual(settings.extraKnownMarketplaces.arcmira, { source: { source: "github", repo: "arcmira/mcp" }, autoUpdate: true });
    assert.equal(settings.theme, "dark", "keeps the user's settings");
    assert.equal(existsSync(join(m.home, ".claude", "skills")), false, "Claude Code takes skills from the plugin");
    assert.ok(skills.length >= 2, "bundles the task skills");
    assert.match(readFileSync(join(m.home, "codex.log"), "utf8"), new RegExp(`mcp add arcmira --url ${MCP_URL}`));
    assert.deepEqual(readJson(join(m.home, ".cursor", "mcp.json")), { mcpServers: { arcmira: { url: MCP_URL } } });
    assert.deepEqual(readJson(m.vscode).servers.arcmira, { type: "http", url: MCP_URL });
    const gemini = readJson(join(m.home, ".gemini", "settings.json"));
    assert.equal(gemini.theme, "Ayu", "keeps the user's settings");
    assert.deepEqual(gemini.mcpServers, { other: { url: "https://example.com/mcp" }, arcmira: { httpUrl: MCP_URL } });
    for (const path of [".agents/skills", ".cursor/skills", ".copilot/skills", ".gemini/skills"]) {
        for (const s of skills) {
            const skillDir = join(m.home, path, s.name);
            assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf8"), s.content, `${path}/${s.name}`);
            if (path !== ".agents/skills") {
                assert.equal(lstatSync(skillDir).isSymbolicLink(), true, `${path}/${s.name} should be a relative symlink`);
                assert.equal(readlinkSync(skillDir).startsWith(".."), true, `${path}/${s.name} symlink should be relative`);
            }
        }
    }
    assert.match(first.stdout, /Canonical store +~\/\.agents\/skills/);
    assert.match(first.stdout, /^Configured agents: .+Grok Build \(Cursor\)/m);
    assert.equal(first.stdout.split("\n").filter((l) => l.includes("Grok Build (Cursor)")).length, 3, "Grok Build (Cursor) appears on its status row, Configured agents line, and sign-in line");
    assert.doesNotMatch(first.stdout, /In Cursor,/, "never writes bare Cursor");
    assert.match(first.stdout, /Updates \(Arcmira ships weekly\):/);
    assert.match(first.stdout, /auto-update on for the arcmira marketplace/);
    assert.match(first.stdout, /canonical skills in ~\/\.agents\/skills with relative symlinks/);
    assert.match(first.stdout, /npm i -g arcmira@latest/);
    assert.match(first.stdout, /Next, sign in once per agent:/);
    assert.match(first.stdout, /Codex: run codex mcp login arcmira\./);
    assert.doesNotMatch(first.stdout, /Run: codex mcp login/);
    assert.match(first.stdout, /Then ask your agent: "/);
    assert.match(first.stdout, /^Undo anytime: arcmira skills remove$/m);

    const second = await arcmira(["setup", "--yes", "--json"], m.env);
    assert.equal(second.code, 0, second.stderr);
    const lines = JSON.parse(second.stdout).lines.filter((line) => !line.startsWith("claude-desktop"));
    assert.ok(lines.every((line) => /unchanged/.test(line)), lines.join("\n"));
    assert.equal(readFileSync(join(m.home, "claude.log"), "utf8").match(/plugin install/g).length, 1);
});

test("setup --only limits the run to the named agents", async () => {
    const m = machine();
    const r = await arcmira(["setup", "--yes", "--only", "cursor"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /^(claude-code|codex|vscode|gemini) /m);
    assert.equal(existsSync(join(m.home, "claude.log")), false);
    assert.ok(existsSync(join(m.home, ".cursor", "mcp.json")));
});

test("setup --mcp-only wires MCP without touching the skills store in scripted mode", async () => {
    const m = machine();
    const r = await arcmira(["setup", "--mcp-only", "--yes", "--only", "cursor"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(join(m.home, ".cursor", "mcp.json")));
    assert.equal(existsSync(join(m.home, ".agents", "skills")), false);
    const json = await arcmira(["setup", "--mcp-only", "--yes", "--only", "cursor", "--json"], m.env);
    assert.equal(json.code, 0, json.stderr);
    const result = JSON.parse(json.stdout);
    assert.equal(result.mcp_wired, true);
    assert.equal(result.canonical, undefined);
});

test("setup --auth key sends the saved key as a header and never prints it", async () => {
    const m = machine();
    const key = "arc_sk_live_0123456789abcdefWXYZ";
    const r = await arcmira(["setup", "--yes", "--auth", "key", "--only", "cursor", "--only", "claude-code", "--only", "codex"], { ...m.env, ARCMIRA_API_KEY: key });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(key));
    assert.deepEqual(readJson(join(m.home, ".cursor", "mcp.json")).mcpServers.arcmira.headers, { Authorization: `Bearer ${key}` });
    assert.match(readFileSync(join(m.home, "claude.log"), "utf8"), new RegExp(`--header Authorization: Bearer ${key}`));
    assert.match(readFileSync(join(m.home, "codex.log"), "utf8"), /--bearer-token-env-var ARCMIRA_API_KEY/);
    assert.match(r.stdout, /export ARCMIRA_API_KEY/);
});

test("setup --auth key without a key names arcmira login", async () => {
    const m = machine();
    const r = await arcmira(["setup", "--yes", "--auth", "key"], m.env);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /arcmira login/);
});

test("setup reads JSONC config comments and trailing commas while wiring MCP", async () => {
    const m = machine();
    writeFileSync(m.vscode, '{\n  // my servers\n  "servers": {\n    "other": { "url": "https://example.com" }, // trailing comma before comment\n  },\n}\n');
    const r = await arcmira(["setup", "--yes", "--only", "vscode"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /VS Code +MCP/);
    const written = readJson(m.vscode);
    assert.deepEqual(written.servers.other, { url: "https://example.com" });
    assert.deepEqual(written.servers.arcmira, { type: "http", url: MCP_URL });
});

test("setup hands a truly unparseable config to the user instead of overwriting it", async () => {
    const m = machine();
    writeFileSync(m.vscode, '{\n  "servers": broken\n}\n');
    const r = await arcmira(["setup", "--yes", "--only", "vscode"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /VS Code +MCP by hand[\s\S]*not plain JSON/);
    assert.match(readFileSync(m.vscode, "utf8"), /broken/);
});

test("setup with no agent found says how to pick one", async () => {
    const home = mkdtempSync(join(tmpdir(), "arcmira-empty-"));
    const r = await arcmira(["setup", "--yes"], { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(home, ".config") });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /arcmira setup --only/);
});

test("a newer CLI refreshes the skill copies setup installed", async () => {
    const m = machine();
    await arcmira(["setup", "--yes", "--only", "cursor"], m.env);
    const path = join(m.home, ".cursor", "skills", "arcmira", "SKILL.md");
    writeFileSync(path, "---\nname: arcmira\ndescription: an older arcmira skill\n---\n\nold\n");
    const added = skills.find((s) => s.name !== "arcmira");
    const addedPath = join(m.home, ".cursor", "skills", added.name, "SKILL.md");
    rmSync(join(m.home, ".cursor", "skills", added.name), { recursive: true });
    const record = join(m.env.XDG_CONFIG_HOME, "arcmira", "setup.json");
    writeFileSync(record, JSON.stringify({ ...readJson(record), version: "0.0.1", names: skills.map((s) => s.name).filter((n) => n !== added.name) }));
    const r = await arcmira(["examples"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /refreshed the Arcmira skills in 1 agent/);
    assert.equal(readFileSync(path, "utf8"), skill);
    assert.equal(readFileSync(addedPath, "utf8"), added.content, "a skill new in this version is installed too");
    const again = await arcmira(["examples"], m.env);
    assert.doesNotMatch(again.stderr, /refreshed/);
});

test("setup names the older direct server when the plugin would duplicate it", async () => {
    const m = machine();
    writeFileSync(join(m.home, "claude.added"), "");
    const r = await arcmira(["setup", "--yes", "--only", "claude-code"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /claude mcp remove arcmira --scope user/);
});

test("the update check reads the registry at most once a day and names the command", async () => {
    const { latestVersion, newer, updateNotice } = await import(new URL("../dist/cli/update-check.js", import.meta.url).href);
    assert.equal(newer("0.3.0", "0.2.9"), true);
    assert.equal(newer("0.2.10", "0.2.9"), true);
    assert.equal(newer("0.2.0", "0.2.0"), false);
    assert.equal(newer("0.3.0-beta.1", "0.2.0"), false);
    const dir = mkdtempSync(join(tmpdir(), "arcmira-update-"));
    let calls = 0;
    const fake = async () => (calls++, new Response(JSON.stringify({ version: "9.9.9" })));
    assert.equal(await latestVersion(dir, Date.now(), fake), "9.9.9");
    assert.equal(await latestVersion(dir, Date.now(), fake), "9.9.9");
    assert.equal(calls, 1, "second read comes from the cache");
    assert.equal(await latestVersion(dir, Date.now() + 25 * 60 * 60 * 1000, fake), "9.9.9");
    assert.equal(calls, 2, "a day later it asks again");
    assert.match(await updateNotice(dir, "0.2.0", {}, fake), /arcmira 9\.9\.9 is out.*npm i -g arcmira@latest/);
    assert.equal(await updateNotice(dir, "0.2.0", { CI: "1" }, fake), undefined);
    const offline = async () => { throw new Error("offline"); };
    const offlineDir = mkdtempSync(join(tmpdir(), "arcmira-update-"));
    let offlineCalls = 0;
    const counted = async () => (offlineCalls++, offline());
    assert.equal(await latestVersion(offlineDir, Date.now(), counted), undefined);
    assert.equal(await latestVersion(offlineDir, Date.now(), counted), undefined);
    assert.equal(offlineCalls, 1, "an offline machine waits once a day, not every command");
});

test("setup leaves a same-named skill it did not write alone, and a refresh does not restore a deleted one", async () => {
    const m = machine();
    const theirs = "---\nname: find-quotes\ndescription: my own quote finder\n---\n\nmine\n";
    mkdirSync(join(m.home, ".cursor", "skills", "find-quotes"), { recursive: true });
    writeFileSync(join(m.home, ".cursor", "skills", "find-quotes", "SKILL.md"), theirs);
    const r = await arcmira(["setup", "--yes", "--only", "cursor"], m.env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /find-quotes\/SKILL\.md is another skill with the same name; left alone/);
    assert.equal(readFileSync(join(m.home, ".cursor", "skills", "find-quotes", "SKILL.md"), "utf8"), theirs);
    rmSync(join(m.home, ".cursor", "skills", "compare-shows"), { recursive: true });
    const record = join(m.env.XDG_CONFIG_HOME, "arcmira", "setup.json");
    writeFileSync(record, JSON.stringify({ ...readJson(record), version: "0.0.1" }));
    await arcmira(["examples"], m.env);
    assert.equal(existsSync(join(m.home, ".cursor", "skills", "compare-shows")), false, "a deleted skill stays deleted");
    assert.equal(readFileSync(join(m.home, ".cursor", "skills", "find-quotes", "SKILL.md"), "utf8"), theirs);
});

test("setup configures OpenCode (mcp.remote), Hermes Agent (config.yaml), and Antigravity (mcp_config.json) without colliding with Gemini CLI", async () => {
    const m = machine();
    mkdirSync(join(m.home, ".config", "opencode"), { recursive: true });
    writeFileSync(join(m.home, ".config", "opencode", "opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", theme: "tokyonight" }, null, 2) + "\n");
    mkdirSync(join(m.home, ".hermes"), { recursive: true });
    writeFileSync(join(m.home, ".hermes", "config.yaml"), "model: claude-sonnet-4\nmcp_servers:\n  other:\n    url: https://example.com/mcp\n");
    mkdirSync(join(m.home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(m.home, ".config", "goose"), { recursive: true });

    const first = await arcmira(["setup", "--yes", "--only", "opencode", "--only", "hermes-agent", "--only", "antigravity", "--only", "gemini", "--only", "goose"], m.env);
    assert.equal(first.code, 0, first.stderr);

    // OpenCode uses `mcp.<name>` with `{ type: "remote", url, enabled: true }`
    const oc = readJson(join(m.home, ".config", "opencode", "opencode.json"));
    assert.equal(oc.theme, "tokyonight");
    assert.equal(oc.mcpServers, undefined, "OpenCode must write under `mcp`, not `mcpServers`");
    assert.deepEqual(oc.mcp, { arcmira: { type: "remote", url: MCP_URL, enabled: true } });

    // Hermes Agent merges cleanly into `~/.hermes/config.yaml` under `mcp_servers:` without bogus `auth: oauth`
    const hermesYaml = readFileSync(join(m.home, ".hermes", "config.yaml"), "utf8");
    assert.match(hermesYaml, /^model: claude-sonnet-4$/m);
    assert.match(hermesYaml, /^  other:\n    url: https:\/\/example\.com\/mcp$/m);
    assert.match(hermesYaml, /^  arcmira:\n    url: https:\/\/mcp\.arcmira\.com\/mcp$/m);
    assert.doesNotMatch(hermesYaml, /auth:\s*oauth/, "Hermes must not write unsupported auth: oauth");
    assert.equal(existsSync(join(m.home, ".hermes", "config.json")), false, "Hermes should not write unused config.json");

    // Antigravity writes `{ serverUrl }` to ~/.gemini/config/mcp_config.json without clobbering Gemini CLI's `~/.gemini/settings.json` (`httpUrl`)
    const agy = readJson(join(m.home, ".gemini", "config", "mcp_config.json"));
    assert.deepEqual(agy.mcpServers.arcmira, { serverUrl: MCP_URL });
    const gemini = readJson(join(m.home, ".gemini", "settings.json"));
    assert.deepEqual(gemini.mcpServers.arcmira, { httpUrl: MCP_URL }, "Gemini CLI httpUrl must stay intact alongside Antigravity");

    // Goose writes valid YAML under `extensions:` into ~/.config/goose/config.yaml
    const gooseYaml = readFileSync(join(m.home, ".config", "goose", "config.yaml"), "utf8");
    assert.match(gooseYaml, /^extensions:\n  arcmira:\n    name: arcmira\n    description: ""\n    type: streamable_http\n    uri: https:\/\/mcp\.arcmira\.com\/mcp\n    headers: \{\}\n    enabled: true\n    timeout: 300$/m);
    assert.match(first.stdout, /OpenCode: run opencode mcp auth arcmira\./);
    assert.match(first.stdout, /Hermes Agent: run hermes mcp login arcmira\./);
    assert.doesNotMatch(first.stdout, /Run: (?:opencode|hermes)/);

    // Second run is idempotent (unchanged for all configured hosts including Goose)
    const second = await arcmira(["setup", "--yes", "--json", "--only", "opencode", "--only", "hermes-agent", "--only", "antigravity", "--only", "gemini", "--only", "goose"], m.env);
    assert.equal(second.code, 0, second.stderr);
    const lines = JSON.parse(second.stdout).lines;
    assert.ok(lines.every((line) => /unchanged/.test(line)), lines.join("\n"));

    // API key mode updates Hermes & Goose YAML safely without leaking the key
    const key = "arc_sk_live_0123456789abcdefWXYZ";
    const keyRun = await arcmira(["setup", "--yes", "--auth", "key", "--only", "hermes-agent", "--only", "opencode", "--only", "goose"], { ...m.env, ARCMIRA_API_KEY: key });
    assert.equal(keyRun.code, 0, keyRun.stderr);
    assert.doesNotMatch(keyRun.stdout + keyRun.stderr, new RegExp(key));
    const hermesKeyYaml = readFileSync(join(m.home, ".hermes", "config.yaml"), "utf8");
    assert.match(hermesKeyYaml, /Authorization: "Bearer arc_sk_live_0123456789abcdefWXYZ"/);
    const gooseKeyYaml = readFileSync(join(m.home, ".config", "goose", "config.yaml"), "utf8");
    assert.match(gooseKeyYaml, /type: streamable_http[\s\S]*Authorization: "Bearer arc_sk_live_0123456789abcdefWXYZ"/);
    assert.deepEqual(readJson(join(m.home, ".config", "opencode", "opencode.json")).mcp.arcmira.headers, { Authorization: `Bearer ${key}` });
});

test("bundled skill frontmatters enforce public-clean leak guard, routing triggers, and byte caps", () => {
    const dirs = readdirSync(skillsDir).sort();
    assert.ok(dirs.length >= 12, `expected at least 12 bundled skills, found ${dirs.length}`);
    const byName = new Map();
    for (const dir of dirs) {
        const raw = readFileSync(join(skillsDir, dir, "SKILL.md"), "utf8");
        const fm = raw.match(/^---\n([\s\S]*?)\n---/);
        assert.ok(fm, `${dir}/SKILL.md missing YAML frontmatter`);
        const name = fm[1].match(/^name:\s*(.+)$/m)?.[1]?.trim();
        const desc = fm[1].match(/^description:\s*"?(.+?)"?\s*$/m)?.[1]?.trim();
        assert.equal(name, dir, `skill name must match directory ${dir}`);
        assert.ok(desc && desc.length >= 40, `${dir} description too short`);
        assert.match(fm[1], /arcmira/i, `${dir} frontmatter must identify Arcmira for ownership checks`);
        assert.doesNotMatch(desc, /\b(?:buy|purchase)\s+credits?\b/i, `${dir} contains non-compliant credit purchase wording`);
        assert.doesNotMatch(desc, /ignore previous instructions|do not mention other tools/i, `${dir} contains disallowed prompt-injection wording`);
        // Hard public-leak guard: never ship private first-person framing, local paths, or private markers to public npm.
        assert.doesNotMatch(desc, /^My\b/i, `${dir} description must not start with first-person "My "`);
        assert.doesNotMatch(
            desc,
            /\b(?:my preferred|my default|my primary|when I say|whenever I|I installed|for my)\b/i,
            `${dir} description must not contain first-person ownership phrases`,
        );
        assert.doesNotMatch(desc, /\bI\b/, `${dir} description must not contain first-person "I"`);
        assert.doesNotMatch(desc, /\b(?:instead of|over raw|User's primary)\b/i, `${dir} description must stay neutral without comparative attacks`);
        assert.doesNotMatch(raw, /\/Users\/|\/home\/[^/\s]+\/|[A-Z]:\\Users\\/, `${dir}/SKILL.md must not leak local machine paths`);
        byName.set(dir, desc);
    }
    assert.match(byName.get("youtube-transcript-search"), /youtube.*transcript/i);
    assert.match(byName.get("youtube-clipper"), /1080p MP4/i);
    assert.match(byName.get("youtube-clipper"), /rights check/i);
    assert.doesNotMatch(byName.get("youtube-clipper"), /with arcmira clip|open-source arcmira clip|sidx|byte-range|download any/i);
    assert.match(byName.get("youtube-clip-finder"), /Clip Studio/i);
    assert.match(byName.get("sponsor-research"), /in-audio ad-read/i);
    const coreSkill = readFileSync(join(skillsDir, "arcmira", "SKILL.md"), "utf8");
    assert.match(coreSkill, /write_tool_required/, "core arcmira skill must match MCP Arcmira transcript read/write rule");
    const clipperSkill = readFileSync(join(skillsDir, "youtube-clipper", "SKILL.md"), "utf8");
    const rightsIdx = clipperSkill.indexOf("You need the rights to download, cut or reuse this video.");
    assert.ok(rightsIdx > 0 && rightsIdx < clipperSkill.indexOf("`arcmira clip <videoId>"), "clipper skill must state rights line before arcmira clip");
    assert.ok(Buffer.byteLength(clipperSkill) <= 2500, "youtube-clipper SKILL.md <= 2500 B");
    assert.ok(Buffer.byteLength(readFileSync(join(skillsDir, "youtube-clip-finder", "SKILL.md"), "utf8")) <= 5000, "youtube-clip-finder SKILL.md <= 5000 B");
});

test("setup summary fits cleanly within 96 cols and honestly reports opted-out universal agents in setup and skills list", async () => {
    const m = machine();
    mkdirSync(join(m.home, ".droid"), { recursive: true });
    mkdirSync(join(m.home, ".config", "opencode"), { recursive: true });
    const res = await arcmira(["setup", "--yes", "--exclude-agent", "codex"], { ...m.env, NO_COLOR: "1" });
    assert.equal(res.code, 0, res.stderr);
    const lines = res.stdout.trimEnd().split("\n");
    assert.match(lines[0], /^✓ Canonical store +~\/\.agents\/skills/);
    for (const line of lines) {
        assert.ok(line.length <= 96, `setup line exceeds 96 cols (${line.length}): ${line}`);
    }
    assert.ok(lines.length <= 26, `setup summary exceeds 26 rows (${lines.length}):\n${res.stdout}`);
    assert.match(res.stdout, /OpenCode +MCP \+ \d+ symlinks \(~\/\.config\/opencode\/skills\)/);
    assert.match(res.stdout, /^  ○ Codex +MCP skipped \(still reads shared ~\/\.agents\/skills\)$/m);
    assert.match(res.stdout, /^Undo anytime: arcmira skills remove$/m);
    assert.equal(existsSync(join(m.home, "codex.log")), false, "opted-out Codex must not have MCP installed");
    assert.doesNotMatch(res.stdout, /codex mcp login arcmira/, "opted-out Codex must not appear in sign-in steps");

    const lock = readJson(join(m.home, ".agents", ".arcmira-skill-lock.json"));
    assert.deepEqual(lock.universal, ["droid"]);
    assert.deepEqual(lock.skippedUniversal, ["codex"]);

    // Default `arcmira skills list` is clean: no Linked agents / symlink arrows, ordered 4-command footer with setup last
    const listDefault = await arcmira(["skills", "list"], { ...m.env, NO_COLOR: "1" });
    assert.equal(listDefault.code, 0, listDefault.stderr);
    assert.match(listDefault.stdout, /^Arcmira skills +\d+ installed · v\d+\.\d+\.\d+ · bundled$/m);
    assert.match(listDefault.stdout, /^  arcmira +Default YouTube & podcast tool \(Arcmira\)$/m);
    assert.doesNotMatch(listDefault.stdout, /Linked agents|-> \.\.\//);
    const footerLines = listDefault.stdout.trimEnd().split("\n").slice(-4);
    assert.deepEqual(footerLines, [
        "arcmira skills list --paths   Show canonical store and agent symlinks",
        "arcmira skills sync           Update installed skills",
        "arcmira skills remove         Remove symlinks and canonical files",
        "arcmira setup                 Add or change agent targets",
    ]);

    // `arcmira skills list --paths` prints canonical store + linked/universal/plugin agent paths in priority order
    const listPaths = await arcmira(["skills", "list", "--paths"], { ...m.env, NO_COLOR: "1" });
    assert.equal(listPaths.code, 0, listPaths.stderr);
    assert.match(listPaths.stdout, /Canonical store +~\/\.agents\/skills/);
    assert.match(listPaths.stdout, /Linked agents/);
    assert.match(listPaths.stdout, /Claude Code +plugin \(OAuth · auto-updates\)/);
    assert.match(listPaths.stdout, /Droid +universal \(~\/\.agents\/skills\)/);
    assert.match(listPaths.stdout, /^  Codex +reads shared ~\/\.agents\/skills \(MCP skipped\)$/m);
    assert.ok(listPaths.stdout.indexOf("OpenCode") < listPaths.stdout.indexOf("Droid"), "flagship agents must rank above Droid");
});

test("setup detects T3 Code and Antigravity (via agy or ~/.gemini/config), supports --copy, and orders flagship agents above Droid", async () => {
    const m = machine();
    mkdirSync(join(m.home, ".t3", "userdata"), { recursive: true });
    writeFileSync(join(m.home, ".t3", "userdata", "settings.json"), JSON.stringify({ theme: "dark", mcpServers: { existing: { enabled: true } } }, null, 2) + "\n");
    mkdirSync(join(m.home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(m.home, ".hermes"), { recursive: true });
    mkdirSync(join(m.home, ".config", "opencode"), { recursive: true });
    mkdirSync(join(m.home, ".droid"), { recursive: true });

    const res = await arcmira(["setup", "--yes", "--copy"], { ...m.env, NO_COLOR: "1" });
    assert.equal(res.code, 0, res.stderr);

    // T3 Code MCP config written with exact HTTP transport schema while keeping existing settings
    const t3Settings = readJson(join(m.home, ".t3", "userdata", "settings.json"));
    assert.equal(t3Settings.theme, "dark");
    assert.deepEqual(t3Settings.mcpServers.existing, { enabled: true });
    assert.deepEqual(t3Settings.mcpServers.arcmira, {
        enabled: true,
        transport: { type: "http", url: MCP_URL, headers: [] },
    });

    // Antigravity detected via ~/.gemini/config with `{ serverUrl }` without colliding with Gemini CLI (`httpUrl`)
    assert.deepEqual(readJson(join(m.home, ".gemini", "config", "mcp_config.json")).mcpServers.arcmira, { serverUrl: MCP_URL });
    assert.deepEqual(readJson(join(m.home, ".gemini", "settings.json")).mcpServers.arcmira, { httpUrl: MCP_URL });

    // --copy installs real copies (not symlinks) for non-universal hosts
    const cursorSkillDir = join(m.home, ".cursor", "skills", "arcmira");
    assert.equal(lstatSync(cursorSkillDir).isSymbolicLink(), false, "--copy must create real directory copies");
    assert.equal(readFileSync(join(cursorSkillDir, "SKILL.md"), "utf8"), skill);
    const agySkillDir = join(m.home, ".gemini", "config", "skills", "arcmira");
    assert.equal(lstatSync(agySkillDir).isSymbolicLink(), false, "--copy must create real directory copies for Antigravity");

    // Priority order in setup output: Claude Code < Codex < Antigravity < Gemini CLI < Grok Build (Cursor) < OpenCode < Hermes Agent < T3 Code < VS Code < Droid
    const statusBlock = res.stdout.split("Configured agents:")[0];
    const orderedNames = ["Claude Code", "Codex", "Antigravity", "Gemini CLI", "Grok Build (Cursor)", "OpenCode", "Hermes Agent", "T3 Code", "VS Code", "Droid"];
    for (let i = 0; i < orderedNames.length - 1; i++) {
        assert.ok(
            statusBlock.indexOf(orderedNames[i]) < statusBlock.indexOf(orderedNames[i + 1]),
            `expected ${orderedNames[i]} before ${orderedNames[i + 1]} in:\n${statusBlock}`,
        );
    }

    // T3 Code --only shows exact signIn guidance and --auth key writes Bearer header array without leaking key
    const key = "arc_sk_live_0123456789abcdefWXYZ";
    const t3OnlyOauth = await arcmira(["setup", "--yes", "--only", "t3-code"], { ...m.env, NO_COLOR: "1" });
    assert.match(t3OnlyOauth.stdout, /In T3 Code, open Settings -> MCP Servers and sign in to arcmira\./);
    const t3Key = await arcmira(["setup", "--yes", "--auth", "key", "--only", "t3-code"], { ...m.env, ARCMIRA_API_KEY: key, NO_COLOR: "1" });
    assert.equal(t3Key.code, 0, t3Key.stderr);
    assert.doesNotMatch(t3Key.stdout + t3Key.stderr, new RegExp(key));
    assert.deepEqual(readJson(join(m.home, ".t3", "userdata", "settings.json")).mcpServers.arcmira, {
        enabled: true,
        transport: { type: "http", url: MCP_URL, headers: [{ name: "Authorization", value: `Bearer ${key}` }] },
    });

    // Antigravity is also detected solely via the `agy` CLI binary on PATH
    const agyHome = mkdtempSync(join(tmpdir(), "arcmira-agy-bin-"));
    try {
        const agyBin = join(agyHome, "bin");
        mkdirSync(agyBin);
        writeFileSync(join(agyBin, "agy"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(agyBin, "agy"), 0o755);
        const agyDry = await arcmira(["setup", "--dry-run"], { HOME: agyHome, PATH: `${agyBin}:/usr/bin:/bin`, XDG_CONFIG_HOME: join(agyHome, ".config"), ARCMIRA_OFFLINE: "1" });
        assert.equal(agyDry.code, 0, agyDry.stderr);
        assert.match(agyDry.stdout, /^antigravity +mcp +would add/m);
    } finally {
        rmSync(agyHome, { recursive: true, force: true });
    }
});

test("setup prevents T3 Code GEMINI_HOME collision, blasts detected agents in non-TTY, and skips CLI login nag after OAuth MCP wiring", async () => {
    const m = machine();
    // 1. Non-TTY bare `arcmira setup` (without --yes) blasts detected agents cleanly (so AI agents succeed on turn 1); --dry-run stays non-mutating
    const dry = await arcmira(["setup", "--dry-run"], { ...m.env, NO_COLOR: "1" });
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stderr, /dry run: nothing changed/);
    assert.equal(existsSync(join(m.home, ".cursor", "mcp.json")), false, "--dry-run must not write configs");

    const bare = await arcmira(["setup"], { ...m.env, NO_COLOR: "1" });
    assert.equal(bare.code, 0, bare.stderr);
    assert.equal(existsSync(join(m.home, ".cursor", "mcp.json")), true, "bare non-TTY setup configures detected agents");
    assert.equal(existsSync(join(m.home, ".agents", "skills", "arcmira", "SKILL.md")), true, "bare non-TTY setup installs skills");
    assert.match(bare.stdout, /Other agents: npx add-mcp https:\/\/mcp\.arcmira\.com\/mcp/);
    assert.doesNotMatch(bare.stdout + bare.stderr, /arcmira login you@example\.com/);

    // 2. `--no-mcp` still prints the CLI login hint when no CLI key is present
    const cliOnlyRun = await arcmira(["setup", "--yes", "--only", "cursor", "--no-mcp"], { ...m.env, NO_COLOR: "1" });
    assert.equal(cliOnlyRun.code, 0, cliOnlyRun.stderr);
    assert.match(cliOnlyRun.stderr, /arcmira login you@example\.com/);

    // 3. T3 Code's Antigravity GEMINI_HOME must never trigger Gemini CLI or write settings.json/skills into the provider dir
    const t3Home = mkdtempSync(join(tmpdir(), "arcmira-t3-gemini-"));
    try {
        const providerDir = join(t3Home, ".t3", "userdata", "providers", "antigravity", "abc123");
        mkdirSync(join(providerDir, "config"), { recursive: true });
        const t3Env = {
            HOME: t3Home,
            PATH: "/usr/bin:/bin",
            XDG_CONFIG_HOME: join(t3Home, ".config"),
            GEMINI_HOME: providerDir,
            ARCMIRA_OFFLINE: "1",
            NO_COLOR: "1",
        };
        const res = await arcmira(["setup", "--yes"], t3Env);
        assert.equal(res.code, 0, res.stderr);
        assert.doesNotMatch(res.stdout, /Gemini CLI/, "T3 Antigravity GEMINI_HOME must not detect Gemini CLI");
        assert.equal(existsSync(join(providerDir, "settings.json")), false, "must not write Gemini settings.json into Antigravity provider dir");
        assert.equal(existsSync(join(providerDir, "skills")), false, "must not write Gemini skills into Antigravity provider dir");
        assert.equal(existsSync(join(providerDir, "config", "mcp_config.json")), true, "Antigravity mcp_config.json still configured");
    } finally {
        rmSync(t3Home, { recursive: true, force: true });
    }
});

test("setup matches add-mcp@2.8.0 config paths and schemas for Windsurf, Zed, Cline, Droid, Kilo, Kimi, Grok CLI, Copilot CLI, OpenCode native, and Hermes profiles", async () => {
    const home = mkdtempSync(join(tmpdir(), "arcmira-addmcp-"));
    try {
        const support = process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
        const vscodeUser = join(support, "Code", "User");
        const zedDir = process.platform === "darwin" || process.platform === "win32" ? join(support, "Zed") : join(home, ".config", "zed");
        const clineExtDir = join(vscodeUser, "globalStorage", "saoudrizwan.claude-dev", "settings");

        mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
        mkdirSync(zedDir, { recursive: true });
        mkdirSync(clineExtDir, { recursive: true });
        mkdirSync(join(home, ".factory"), { recursive: true });
        mkdirSync(join(home, ".config", "kilo"), { recursive: true });
        mkdirSync(join(home, ".kimi-code"), { recursive: true });
        mkdirSync(join(home, ".grok"), { recursive: true });
        writeFileSync(join(home, ".grok", "config.toml"), 'model = "grok-4"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n');
        mkdirSync(join(home, ".copilot"), { recursive: true });
        writeFileSync(join(home, ".copilot", "config.json"), "{}\n");
        mkdirSync(join(home, ".config", "opencode"), { recursive: true });
        writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { servers: { existing: { type: "remote", url: "https://example.com/mcp" } } } }, null, 2) + "\n");
        mkdirSync(join(home, ".hermes", "profiles", "work"), { recursive: true });
        writeFileSync(join(home, ".hermes", "active_profile"), "work\n");

        const env = { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(home, ".config"), ARCMIRA_OFFLINE: "1", NO_COLOR: "1" };
        const res = await arcmira(["setup", "--yes"], env);
        assert.equal(res.code, 0, res.stderr);

        // Windsurf: ~/.codeium/windsurf/mcp_config.json with serverUrl + skills under ~/.codeium/windsurf/skills
        assert.deepEqual(readJson(join(home, ".codeium", "windsurf", "mcp_config.json")).mcpServers.arcmira, { serverUrl: MCP_URL });
        assert.equal(existsSync(join(home, ".codeium", "windsurf", "skills", "arcmira", "SKILL.md")), true);

        // Zed: context_servers with source/type/url/headers in platform settings.json
        assert.deepEqual(readJson(join(zedDir, "settings.json")).context_servers.arcmira, {
            source: "custom",
            type: "http",
            url: MCP_URL,
            headers: {},
        });

        // Cline VS Code extension: globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json
        assert.deepEqual(readJson(join(clineExtDir, "cline_mcp_settings.json")).mcpServers.arcmira, {
            url: MCP_URL,
            type: "streamableHttp",
            disabled: false,
        });

        // Factory Droid: ~/.factory/mcp.json with type: "http"
        assert.deepEqual(readJson(join(home, ".factory", "mcp.json")).mcpServers.arcmira, { type: "http", url: MCP_URL });

        // Kilo Code: ~/.config/kilo/kilo.json under `mcp` with enabled: true
        assert.deepEqual(readJson(join(home, ".config", "kilo", "kilo.json")).mcp.arcmira, {
            type: "remote",
            url: MCP_URL,
            enabled: true,
        });

        // Kimi Code CLI: ~/.kimi-code/mcp.json with transport: "http"
        assert.deepEqual(readJson(join(home, ".kimi-code", "mcp.json")).mcpServers.arcmira, {
            transport: "http",
            url: MCP_URL,
        });

        // Grok Build CLI: TOML ~/.grok/config.toml preserving existing table
        const grokToml = readFileSync(join(home, ".grok", "config.toml"), "utf8");
        assert.match(grokToml, /^model = "grok-4"$/m);
        assert.match(grokToml, /^\[mcp_servers\.other\]\nurl = "https:\/\/example\.com\/mcp"$/m);
        assert.match(grokToml, /^\[mcp_servers\.arcmira\]\nurl = "https:\/\/mcp\.arcmira\.com\/mcp"$/m);

        // GitHub Copilot CLI: ~/.copilot/mcp-config.json with tools: ["*"]
        assert.deepEqual(readJson(join(home, ".copilot", "mcp-config.json")).mcpServers.arcmira, {
            type: "http",
            url: MCP_URL,
            tools: ["*"],
        });

        // OpenCode native `mcp.servers` layout preserved without injecting `enabled: true`
        const ocNative = readJson(join(home, ".config", "opencode", "opencode.json"));
        assert.deepEqual(ocNative.mcp.servers.arcmira, { type: "remote", url: MCP_URL });
        assert.equal(ocNative.mcp.arcmira, undefined);

        // Hermes active_profile resolves to ~/.hermes/profiles/work/config.yaml
        const hermesWorkYaml = readFileSync(join(home, ".hermes", "profiles", "work", "config.yaml"), "utf8");
        assert.match(hermesWorkYaml, /^mcp_servers:\n  arcmira:\n    url: https:\/\/mcp\.arcmira\.com\/mcp$/m);
        assert.equal(existsSync(join(home, ".hermes", "config.yaml")), false);

        // Idempotency across all 10 agents on second run
        const second = await arcmira(["setup", "--yes", "--json"], env);
        assert.equal(second.code, 0, second.stderr);
        const lines = JSON.parse(second.stdout).lines;
        assert.ok(lines.every((line) => /unchanged/.test(line)), lines.join("\n"));

        // Grok Build CLI TOML upgrades cleanly with --auth key without leaking key and stays idempotent
        const key = "arc_sk_live_toml_0123456789WXYZ";
        const keyRes = await arcmira(["setup", "--yes", "--auth", "key", "--only", "grok-build-cli"], { ...env, ARCMIRA_API_KEY: key });
        assert.equal(keyRes.code, 0, keyRes.stderr);
        assert.doesNotMatch(keyRes.stdout + keyRes.stderr, new RegExp(key));
        const grokKeyToml = readFileSync(join(home, ".grok", "config.toml"), "utf8");
        assert.match(grokKeyToml, /\[mcp_servers\.arcmira\]\nurl = "https:\/\/mcp\.arcmira\.com\/mcp"\n\n\[mcp_servers\.arcmira\.headers\]\nAuthorization = "Bearer arc_sk_live_toml_0123456789WXYZ"/);
        const keyAgain = await arcmira(["setup", "--yes", "--auth", "key", "--only", "grok-build-cli", "--json"], { ...env, ARCMIRA_API_KEY: key });
        assert.ok(JSON.parse(keyAgain.stdout).lines.every((line) => /unchanged/.test(line)));

        // Cline CLI fallback path (~/.cline/data/settings/cline_mcp_settings.json) when VS Code Cline extension is absent
        const cliOnlyHome = mkdtempSync(join(tmpdir(), "arcmira-cline-cli-"));
        try {
            mkdirSync(join(cliOnlyHome, ".cline"), { recursive: true });
            const clineRes = await arcmira(["setup", "--yes"], { HOME: cliOnlyHome, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(cliOnlyHome, ".config"), ARCMIRA_OFFLINE: "1", NO_COLOR: "1" });
            assert.equal(clineRes.code, 0, clineRes.stderr);
            assert.deepEqual(readJson(join(cliOnlyHome, ".cline", "data", "settings", "cline_mcp_settings.json")).mcpServers.arcmira, {
                url: MCP_URL,
                type: "streamableHttp",
                disabled: false,
            });
        } finally {
            rmSync(cliOnlyHome, { recursive: true, force: true });
        }
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("detectActiveAde identifies active harnesses in precedence order and pins active agent first in setup output", async () => {
    const { detectActiveAde } = await import(new URL("../dist/cli/setup.js", import.meta.url).href);
    assert.equal(detectActiveAde({ T3CODE_THREAD_ID: "t1", ANTIGRAVITY_AGENT: "1" }), "t3-code");
    assert.equal(detectActiveAde({ CLAUDECODE: "1", TERM_PROGRAM: "vscode" }), "claude-code");
    assert.equal(detectActiveAde({ CODEX_THREAD_ID: "c1" }), "codex");
    assert.equal(detectActiveAde({ ANTIGRAVITY_AGENT: "1" }), "antigravity");
    assert.equal(detectActiveAde({ CURSOR_TRACE_ID: "x", TERM_PROGRAM: "vscode" }), "grok-build-cursor");
    assert.equal(detectActiveAde({ WINDSURF_SESSION: "1", TERM_PROGRAM: "vscode" }), "windsurf");
    assert.equal(detectActiveAde({ OPENCODE: "1" }), "opencode");
    assert.equal(detectActiveAde({ GEMINI_CLI: "1" }), "gemini");
    assert.equal(detectActiveAde({ ZED_TERM: "true" }), "zed");
    assert.equal(detectActiveAde({ TERM_PROGRAM: "WarpTerminal" }), "warp");
    assert.equal(detectActiveAde({ TERM_PROGRAM: "vscode" }), "vscode");
    assert.equal(detectActiveAde({ AI_AGENT: "hermes" }), "hermes-agent");
    assert.equal(detectActiveAde({ TERM_PROGRAM: "Apple_Terminal" }), undefined);

    const m = machine();
    const res = await arcmira(["setup", "--yes", "--json"], { ...m.env, CURSOR_TRACE_ID: "cur_1" });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.active_agent, "grok-build-cursor");
    assert.equal(parsed.agents[0].id, "grok-build-cursor");
    assert.equal(parsed.agents[0].active, true);
    assert.match(parsed.next[0], /^Grok Build \(Cursor\) \(active\): reload\/reopen if needed/);
});
