/**
 * `arcmira setup`: connect the Arcmira MCP server and install the Arcmira skills in every coding agent found on this machine,
 * with updates on: Claude Code gets the arcmira plugin with marketplace auto-update, the rest get skill copies this CLI refreshes after each upgrade.
 * Planning reads the current state and never writes; applying runs the plan. Running it twice changes nothing the second time.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync, symlinkSync, lstatSync, unlinkSync, rmSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { AGENTS, type AgentId } from "./agents";
export { AGENTS, type AgentId };

export const MCP_URL = "https://mcp.arcmira.com/mcp";
const SERVER = "arcmira";
const AGENT_PRIORITY = new Map<string, number>(AGENTS.map((id, index) => [id, index]));

/** Compare two agent IDs by canonical flagship display priority. */
export function compareAgentPriority(a: AgentId | string, b: AgentId | string): number {
    return (AGENT_PRIORITY.get(a) ?? AGENTS.length) - (AGENT_PRIORITY.get(b) ?? AGENTS.length) || a.localeCompare(b);
}
/** The public repository that is both the MCP server and the Claude Code marketplace holding the arcmira plugin. */
export const MARKETPLACE = { name: "arcmira", repo: "arcmira/mcp", plugin: "arcmira@arcmira" } as const;

/** A skill as bundled with this CLI: skills/<name>/SKILL.md. */
export type Skill = { name: string; content: string };

export type SkillLock = {
    version: 1;
    canonical: string;
    skills: string[];
    links: Record<string, string[]>;
    universal?: string[];
    skippedUniversal?: string[];
    plugins?: string[];
    manifestRev?: string;
    manifestEtag?: string;
    surface?: string;
    installedAt: string;
};

export type SkillLockMeta = {
    manifestRev?: string;
    manifestEtag?: string;
    surface?: string;
};

const envOrHomeAgents = (home: string, env: NodeJS.ProcessEnv = process.env) => join(env.AGENTS_HOME || join(home, ".agents"));
export const skillLockPath = (home = process.env.HOME || process.env.USERPROFILE || homedir(), env: NodeJS.ProcessEnv = process.env) =>
    join(envOrHomeAgents(home, env), ".arcmira-skill-lock.json");

export function readSkillLock(home = process.env.HOME || process.env.USERPROFILE || homedir(), env: NodeJS.ProcessEnv = process.env): SkillLock | undefined {
    try {
        const value = JSON.parse(readFileSync(skillLockPath(home, env), "utf8"));
        return value && value.version === 1 && typeof value.canonical === "string" ? value as SkillLock : undefined;
    } catch { return undefined; }
}

function removePath(path: string): void {
    try { const stat = lstatSync(path); if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(path, { recursive: true }); else unlinkSync(path); } catch {}
}

function writeAtomic(filePath: string, content: string, mode?: number): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
        writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined);
        renameSync(tmp, filePath);
    } catch (error) {
        try { unlinkSync(tmp); } catch {}
        throw error;
    }
}

export type HostSkillReport = {
    hostId: AgentId;
    name: string;
    dir: string;
    universal: boolean;
    mode: "universal" | "symlink" | "copy";
    installed: number;
    unchanged: number;
    skipped: Array<{ name: string; path: string }>;
    relativeTarget?: string;
};

export type InstallCanonicalResult = {
    lock: SkillLock;
    canonical: string;
    skillCount: number;
    canonicalChanged: number;
    hosts: HostSkillReport[];
};

export function abbrevHome(fullPath: string, home = process.env.HOME || process.env.USERPROFILE || homedir()): string {
    if (!home) return fullPath;
    const cleanHome = home.endsWith("/") || home.endsWith("\\") ? home.slice(0, -1) : home;
    if (fullPath === cleanHome) return "~";
    if (fullPath.startsWith(cleanHome + "/") || fullPath.startsWith(cleanHome + "\\")) {
        return "~" + fullPath.slice(cleanHome.length);
    }
    return fullPath;
}

/** Normalize legacy CLI agent aliases (such as "cursor") onto canonical host ids. */
export function normalizeAgentId(id: AgentId): AgentId {
    return id === "cursor" ? "grok-build-cursor" : id;
}

/** Install one canonical copy and relative symlinks for every selected host, returning a compact report. */
export function installCanonicalSkillsDetailed(
    selected: Host[],
    skills: Skill[],
    env: NodeJS.ProcessEnv = process.env,
    copy = false,
    dryRun = false,
    pluginHostIds: AgentId[] = [],
    skippedUniversalHostIds: AgentId[] = [],
    meta?: SkillLockMeta,
): InstallCanonicalResult {
    const home = env.HOME || env.USERPROFILE || homedir();
    const canonical = env.AGENTS_HOME ? join(env.AGENTS_HOME, "skills") : join(home, ".agents", "skills");
    if (!dryRun) mkdirSync(canonical, { recursive: true });
    let canonicalChanged = 0;
    for (const skill of skills) {
        const path = join(canonical, skill.name, "SKILL.md");
        const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
        if (current === skill.content) continue;
        if (current === undefined || isOurs(current)) {
            canonicalChanged++;
            if (!dryRun) writeAtomic(path, skill.content);
        }
    }
    const links: Record<string, string[]> = {};
    const hostReports: HostSkillReport[] = [];
    for (const host of selected) {
        if (typeof host.skills !== "string") continue;
        if (host.universal || host.skills === canonical) {
            hostReports.push({
                hostId: host.id,
                name: host.name,
                dir: canonical,
                universal: true,
                mode: "universal",
                installed: canonicalChanged,
                unchanged: skills.length - canonicalChanged,
                skipped: [],
            });
            continue;
        }
        links[host.id] = [];
        if (!dryRun) mkdirSync(host.skills, { recursive: true });
        let installed = 0;
        let unchanged = 0;
        let usedCopy = copy;
        const skipped: Array<{ name: string; path: string }> = [];
        const relativeDir = relative(host.skills, canonical) || ".";

        for (const skill of skills) {
            const destination = join(host.skills, skill.name);
            const target = join(canonical, skill.name);
            const linkTarget = relative(host.skills, target) || ".";
            try {
                let stat: ReturnType<typeof lstatSync> | undefined;
                try { stat = lstatSync(destination); } catch {}
                if (stat) {
                    if (!copy && stat.isSymbolicLink()) {
                        const existingTarget = readlinkSync(destination);
                        if (existingTarget === linkTarget || resolve(dirname(destination), existingTarget) === resolve(target)) {
                            unchanged++;
                            links[host.id].push(skill.name);
                            continue;
                        }
                        if (!dryRun) removePath(destination);
                    } else {
                        const mdPath = join(destination, "SKILL.md");
                        let existingContent: string | undefined;
                        try { existingContent = readFileSync(mdPath, "utf8"); } catch {}
                        if (existingContent !== undefined && !isOurs(existingContent)) {
                            skipped.push({ name: skill.name, path: mdPath });
                            continue;
                        }
                        if (copy && !stat.isSymbolicLink() && existingContent === skill.content) {
                            unchanged++;
                            links[host.id].push(skill.name);
                            continue;
                        }
                        if (!dryRun) removePath(destination);
                    }
                }
                if (!dryRun) {
                    try {
                        if (copy) throw new Error("copy requested");
                        symlinkSync(linkTarget, destination, process.platform === "win32" ? "junction" : "dir");
                    } catch {
                        usedCopy = true;
                        writeAtomic(join(destination, "SKILL.md"), skill.content);
                    }
                }
                installed++;
                links[host.id].push(skill.name);
            } catch {
                /* leave user-owned files untouched */
            }
        }
        hostReports.push({
            hostId: host.id,
            name: host.name,
            dir: host.skills,
            universal: false,
            mode: usedCopy ? "copy" : "symlink",
            installed,
            unchanged,
            skipped,
            relativeTarget: relativeDir,
        });
    }
    const universalIds = hostReports.filter((h) => h.universal).map((h) => h.hostId);
    const skippedUniversal = [...new Set(skippedUniversalHostIds)].filter((id) => !universalIds.includes(id));
    const plugins = [...new Set(pluginHostIds)];
    const lock: SkillLock = {
        version: 1,
        canonical,
        skills: skills.map((s) => s.name),
        links,
        universal: universalIds,
        ...(skippedUniversal.length > 0 ? { skippedUniversal } : {}),
        ...(plugins.length > 0 ? { plugins } : {}),
        ...(meta?.manifestRev ? { manifestRev: meta.manifestRev } : {}),
        ...(meta?.manifestEtag ? { manifestEtag: meta.manifestEtag } : {}),
        ...(meta?.surface ? { surface: meta.surface } : {}),
        installedAt: new Date().toISOString(),
    };
    if (!dryRun) {
        const lockPath = join(dirname(canonical), ".arcmira-skill-lock.json");
        writeAtomic(lockPath, JSON.stringify(lock, null, 2) + "\n");
    }
    return { lock, canonical, skillCount: skills.length, canonicalChanged, hosts: hostReports };
}

/** Record plugin-only installations into the skill lockfile without creating canonical skill copies. */
export function recordPluginSkillLock(pluginHostIds: AgentId[], env: NodeJS.ProcessEnv = process.env, meta?: SkillLockMeta): SkillLock {
    const home = env.HOME || env.USERPROFILE || homedir();
    const canonical = env.AGENTS_HOME ? join(env.AGENTS_HOME, "skills") : join(home, ".agents", "skills");
    const existing = readSkillLock(home, env);
    const plugins = [...new Set([...(existing?.plugins ?? []), ...pluginHostIds])];
    const manifestRev = meta?.manifestRev ?? existing?.manifestRev;
    const manifestEtag = meta?.manifestEtag ?? existing?.manifestEtag;
    const surface = meta?.surface ?? existing?.surface;
    const lock: SkillLock = {
        version: 1,
        canonical: existing?.canonical ?? canonical,
        skills: existing?.skills ?? [],
        links: existing?.links ?? {},
        universal: existing?.universal ?? [],
        ...(existing?.skippedUniversal?.length ? { skippedUniversal: existing.skippedUniversal } : {}),
        plugins,
        ...(manifestRev ? { manifestRev } : {}),
        ...(manifestEtag ? { manifestEtag } : {}),
        ...(surface ? { surface } : {}),
        installedAt: new Date().toISOString(),
    };
    writeAtomic(skillLockPath(home, env), JSON.stringify(lock, null, 2) + "\n");
    return lock;
}

/** Update manifest sync metadata in an existing lockfile without rewriting skill files. */
export function updateSkillLockMeta(meta: SkillLockMeta, env: NodeJS.ProcessEnv = process.env): SkillLock | undefined {
    const home = env.HOME || env.USERPROFILE || homedir();
    const existing = readSkillLock(home, env);
    if (!existing) return undefined;
    const manifestRev = meta.manifestRev ?? existing.manifestRev;
    const manifestEtag = meta.manifestEtag ?? existing.manifestEtag;
    const surface = meta.surface ?? existing.surface;
    const lock: SkillLock = {
        ...existing,
        ...(manifestRev ? { manifestRev } : {}),
        ...(manifestEtag ? { manifestEtag } : {}),
        ...(surface ? { surface } : {}),
        installedAt: new Date().toISOString(),
    };
    writeAtomic(skillLockPath(home, env), JSON.stringify(lock, null, 2) + "\n");
    return lock;
}

/** Read currently installed canonical skills when all lockfile skills exist on disk. */
export function readCanonicalSkills(lock: SkillLock | undefined): Skill[] | undefined {
    if (!lock || !Array.isArray(lock.skills) || lock.skills.length === 0) return undefined;
    const out: Skill[] = [];
    for (const name of lock.skills) {
        if (!/^[a-z0-9-]+$/.test(name)) return undefined;
        const mdPath = join(lock.canonical, name, "SKILL.md");
        if (!existsSync(mdPath)) return undefined;
        try {
            out.push({ name, content: readFileSync(mdPath, "utf8") });
        } catch {
            return undefined;
        }
    }
    return out;
}

/** Install one canonical copy and relative links for every selected host. */
export function installCanonicalSkills(selected: Host[], skills: Skill[], env: NodeJS.ProcessEnv = process.env, copy = false): SkillLock {
    return installCanonicalSkillsDetailed(selected, skills, env, copy, false).lock;
}

export function removeCanonicalSkills(env: NodeJS.ProcessEnv = process.env): { removed: string[]; lock?: SkillLock } {
    const home = env.HOME || env.USERPROFILE || homedir();
    const lock = readSkillLock(home, env);
    if (!lock) return { removed: [] };
    const removed: string[] = [];
    const allHosts = hosts(env);
    for (const [agent, names] of Object.entries(lock.links)) {
        const root = allHosts.find((h) => h.id === agent)?.skills;
        if (typeof root !== "string") continue;
        for (const name of names) {
            const targetPath = join(root, name);
            const expectedCanonical = resolve(join(lock.canonical, name));
            try {
                const stat = lstatSync(targetPath);
                if (stat.isSymbolicLink()) {
                    const resolvedLink = resolve(dirname(targetPath), readlinkSync(targetPath));
                    if (resolvedLink !== expectedCanonical) continue;
                } else {
                    const md = join(targetPath, "SKILL.md");
                    if (existsSync(md) && !isOurs(readFileSync(md, "utf8"))) continue;
                }
                removePath(targetPath);
                removed.push(targetPath);
            } catch {}
        }
    }
    for (const name of lock.skills) {
        const skillDir = join(lock.canonical, name);
        try {
            lstatSync(skillDir);
            const md = join(skillDir, "SKILL.md");
            if (existsSync(md) && !isOurs(readFileSync(md, "utf8"))) continue;
            removePath(skillDir);
            removed.push(skillDir);
        } catch {}
    }
    try { unlinkSync(skillLockPath(home, env)); } catch {}
    return { removed, lock };
}

export type Auth = { kind: "oauth" } | { kind: "key"; key: string };

/** How a host stores its MCP servers. */
type McpStore =
    /** The host's own CLI owns the config (Claude Code's ~/.claude.json, Codex's TOML): ask it, then tell it. */
    | { kind: "cli"; bin: string; found?: string; has: string[]; add: (auth: Auth) => string[] }
    /** A JSON file the host reads; `field` (supports dotted paths like `mcp.servers`) holds the servers object. */
    | { kind: "json"; path: string; field: string; entry: (auth: Auth) => Record<string, unknown> }
    /** A YAML file the host reads; `section` holds the mapping of named servers (e.g. Hermes `mcp_servers`, Goose `extensions`). */
    | { kind: "yaml"; path: string; section: string; lines: (auth: Auth) => string[] }
    /** A TOML file the host reads; `section` holds named server tables (e.g. Grok Build CLI `[mcp_servers.arcmira]`). */
    | { kind: "toml"; path: string; section: string; lines: (auth: Auth) => string[] }
    /** No file or command to write: the user adds the connector in the app. */
    | { kind: "manual"; steps: string[] };

/** Claude Code's plugin records, which say whether the arcmira marketplace is known, the plugin installed, and auto-update on. */
type PluginStore = { knownMarketplaces: string; installedPlugins: string; settings: string };

export type Host = {
    id: AgentId;
    name: string;
    present: boolean;
    mcp: McpStore;
    /** Set for a host that installs the arcmira plugin (MCP server and skills together) when it signs in with OAuth. */
    plugin?: PluginStore;
    /** The directory skills go in, one folder per skill, or why there is none. */
    skills: string | { none: string };
    /** Universal agents consume the canonical store directly. */
    universal?: boolean;
    /** What the user does once after setup with OAuth. */
    signIn: string;
};

export class SetupCancelledError extends Error {
    readonly code = "cancelled";
    constructor() { super("setup cancelled; nothing changed"); }
}

export type TtyInput = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
export type TtyOutput = NodeJS.WriteStream;

const ACTIVE_AGENT_ALIASES: Record<string, AgentId> = {
    claude: "claude-code",
    "claude-code": "claude-code",
    cowork: "claude-code",
    codex: "codex",
    antigravity: "antigravity",
    agy: "antigravity",
    gemini: "gemini",
    "gemini-cli": "gemini",
    cursor: "grok-build-cursor",
    "cursor-cli": "grok-build-cursor",
    "grok-build-cursor": "grok-build-cursor",
    grok: "grok-build-cli",
    "grok-build": "grok-build-cli",
    "grok-build-cli": "grok-build-cli",
    opencode: "opencode",
    hermes: "hermes-agent",
    "hermes-agent": "hermes-agent",
    t3: "t3-code",
    t3code: "t3-code",
    "t3-code": "t3-code",
    vscode: "vscode",
    "github-copilot": "github-copilot",
    "github-copilot-cli": "github-copilot",
    windsurf: "windsurf",
    cascade: "windsurf",
    cline: "cline",
    "cline-cli": "cline",
    zed: "zed",
    kilo: "kilo-code",
    kilocode: "kilo-code",
    "kilo-code": "kilo-code",
    goose: "goose",
    droid: "droid",
    factory: "droid",
    "factory-droid": "droid",
    warp: "warp",
    kimi: "kimi-code-cli",
    "kimi-code": "kimi-code-cli",
    "kimi-code-cli": "kimi-code-cli",
};

/**
 * Detect the active ADE or coding-agent harness running this shell from environment variables.
 * Outer desktop harnesses (T3 Code) win over inner provider flags; inner CLI agents win over parent IDE terminals;
 * VS Code forks (Cursor, Windsurf) win over generic VS Code terminal env vars.
 */
export function detectActiveAde(env: NodeJS.ProcessEnv = process.env): AgentId | undefined {
    const explicit = env.AI_AGENT?.trim().toLowerCase();
    if (explicit && ACTIVE_AGENT_ALIASES[explicit]) return ACTIVE_AGENT_ALIASES[explicit];

    if (env.T3CODE_THREAD_ID || env.T3CODE_CLI_PATH || env.T3CODE_DESKTOP_HOST_SCOPE || env.T3_ACP_MCP_NODE) return "t3-code";
    if (env.CLAUDECODE || env.CLAUDE_CODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
    if (env.CODEX_SANDBOX || env.CODEX_CI || env.CODEX_THREAD_ID) return "codex";
    if (env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_APP_DATA_DIR) return "antigravity";
    if (env.GEMINI_CLI) return "gemini";
    if (env.OPENCODE === "1" || env.OPENCODE_CLIENT || env.OPENCODE_PID) return "opencode";
    if (env.HERMES_SESSION_ID || env.HERMES_PROFILE) return "hermes-agent";
    if (env.GOOSE_SESSION_ID || env.GOOSE_MODE) return "goose";
    if (env.FACTORY_DROID || env.DROID_SESSION_ID) return "droid";
    if (env.COPILOT_MODEL || env.COPILOT_ALLOW_ALL || env.COPILOT_GITHUB_TOKEN) return "github-copilot";
    if (env.GROK_CLI || env.GROK_SESSION_ID) return "grok-build-cli";
    if (env.KIMI_CODE_SESSION || env.KIMI_SESSION_ID) return "kimi-code-cli";

    if (
        env.CURSOR_AGENT ||
        env.CURSOR_TRACE_ID ||
        env.CURSOR_EXTENSION_HOST_ROLE === "agent-exec" ||
        env.TERM_PROGRAM === "Cursor" ||
        env.__CFBundleIdentifier === "com.todesktop.230313mzl4w4u92"
    ) {
        return "grok-build-cursor";
    }
    if (env.WINDSURF_SESSION || env.TERM_PROGRAM === "Windsurf" || env.__CFBundleIdentifier === "com.exafunction.windsurf") {
        return "windsurf";
    }
    if (env.ZED_TERM === "true" || env.ZED_TERM === "1" || env.TERM_PROGRAM === "zed") return "zed";
    if (env.TERM_PROGRAM === "WarpTerminal") return "warp";
    if (env.VSCODE_IPC_HOOK_CLI || env.VSCODE_GIT_IPC_HANDLE || env.TERM_PROGRAM === "vscode") return "vscode";
    return undefined;
}

export type SelectAgentsOptions = {
    activeId?: AgentId;
    banner?: string;
};

export type McpPromptOptions = {
    banner?: string;
};

export type McpPromptResult = { install: boolean };

type InteractiveColors = { bold: (s: string) => string; dim: (s: string) => string; cyan: (s: string) => string; green: (s: string) => string };

function interactiveColors(output: TtyOutput): InteractiveColors {
    const useColor = !process.env.NO_COLOR && Boolean(output.isTTY || process.env.FORCE_COLOR);
    return {
        bold: (s) => useColor ? `\x1b[1m${s}\x1b[0m` : s,
        dim: (s) => useColor ? `\x1b[2m${s}\x1b[0m` : s,
        cyan: (s) => useColor ? `\x1b[36m${s}\x1b[0m` : s,
        green: (s) => useColor ? `\x1b[32m${s}\x1b[0m` : s,
    };
}

/** Consume one key or complete ANSI CSI/SS3 sequence from a raw stdin buffer without mistaking arrow keys for Escape. */
function takeKeyEvent(pending: string): { key: string; rest: string } | "wait" {
    if (pending[0] !== "\u001b") return { key: pending[0], rest: pending.slice(1) };
    if (pending.length === 1) return { key: "\u001b", rest: "" };
    if (pending[1] === "[") {
        // CSI sequence: ESC [ <parameter bytes 0x30-0x3f>* <intermediate 0x20-0x2f>* <final 0x40-0x7e>
        let i = 2;
        while (i < pending.length && pending.charCodeAt(i) >= 0x20 && pending.charCodeAt(i) <= 0x3f) i++;
        if (i >= pending.length) return "wait";
        return { key: pending.slice(0, i + 1), rest: pending.slice(i + 1) };
    }
    if (pending[1] === "O") {
        if (pending.length < 3) return "wait";
        return { key: pending.slice(0, 3), rest: pending.slice(3) };
    }
    return { key: "\u001b", rest: pending.slice(1) };
}

/** Compact Yes/No prompt used after skills are installed. No is a successful finish. */
export async function promptInstallMcpInteractive(
    input: TtyInput = process.stdin,
    output: TtyOutput = process.stderr,
    options: McpPromptOptions = {},
): Promise<McpPromptResult> {
    const c = interactiveColors(output);
    let cursor = 0;
    let pending = "";
    let settled = false;
    let resolvePromise: ((result: McpPromptResult) => void) | undefined;
    const choices = [
        ["Yes", "Choose which installed agents get MCP"],
        ["No", "Finish with CLI + skills only"],
    ] as const;
    const cleanup = () => {
        if (settled) return;
        settled = true;
        input.removeListener("data", onData);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        try { input.setRawMode?.(false); } catch {}
        try { input.pause(); } catch {}
        output.write("\x1b[?25h\n");
    };
    const finish = (install: boolean) => { cleanup(); resolvePromise?.({ install }); };
    const render = () => {
        const lines = [
            ...(options.banner ? [c.green(options.banner), ""] : []),
            c.bold("Install the Arcmira MCP server?") + " " + c.dim(`(optional · connects ${MCP_URL})`),
            c.dim("↑/↓ or j/k to move · Enter to confirm · y yes · n no"),
            "",
            ...choices.map(([label, hint], index) => `${index === cursor ? c.cyan("❯") : " "} ${index === cursor ? c.green(c.bold(label)) : c.dim(label)}  ${c.dim("- " + hint)}`),
        ];
        output.write("\x1b[2J\x1b[H" + lines.join("\n") + "\n");
    };
    const onSignal = () => finish(false);
    const handle = (key: string) => {
        if (key === "y" || key === "Y") return finish(true);
        if (key === "n" || key === "N" || key === "q" || key === "Q" || key === "\u001b" || key === "\u0003") return finish(false);
        if (key === "\r" || key === "\n") return finish(cursor === 0);
        if (key === "\u001b[A" || key === "\u001bOA" || key === "k") { cursor = (cursor + 1) % 2; render(); }
        else if (key === "\u001b[B" || key === "\u001bOB" || key === "j") { cursor = (cursor + 1) % 2; render(); }
    };
    const onData = (chunk: Buffer | string) => {
        pending += Buffer.from(chunk).toString("utf8");
        while (pending.length > 0 && !settled) {
            const event = takeKeyEvent(pending);
            if (event === "wait") return;
            pending = event.rest;
            handle(event.key);
        }
    };
    const promise = new Promise<McpPromptResult>((resolve) => { resolvePromise = resolve; });
    input.setRawMode?.(true); input.resume(); input.on("data", onData);
    process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
    output.write("\x1b[?25l"); render();
    return promise;
}

/** Select only installed MCP-capable hosts. Active ADE is the sole default selection (0 selected when no active ADE). */
export async function selectMcpAgentsInteractive(
    detected: Host[],
    input: TtyInput = process.stdin,
    output: TtyOutput = process.stderr,
    options: SelectAgentsOptions = {},
): Promise<Host[]> {
    const activeId = options.activeId && detected.some((h) => h.id === options.activeId) ? options.activeId : undefined;
    const visible = [...detected].sort((a, b) => {
        if (activeId && a.id !== b.id) {
            if (a.id === activeId) return -1;
            if (b.id === activeId) return 1;
        }
        return compareAgentPriority(a.id, b.id);
    });
    if (visible.length === 0) return [];
    const c = interactiveColors(output);
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const targetHint = (host: Host): string => {
        if (host.plugin) return "plugin (OAuth)";
        if (host.mcp.kind === "json") return abbrevHome(host.mcp.path, home);
        if (host.mcp.kind === "toml") return abbrevHome(host.mcp.path, home);
        if (host.mcp.kind === "yaml") return abbrevHome(host.mcp.path, home);
        if (host.mcp.kind === "cli") return host.id === "codex" ? "~/.codex/config.toml" : `${host.mcp.bin} config`;
        return "manual";
    };
    const selected = new Set<AgentId>(activeId ? [activeId] : []);
    const nameWidth = Math.min(30, Math.max(12, ...visible.map((h) => (h.id === activeId ? `${h.name} (active)` : h.name).length)) + 2);
    let cursor = 0;
    let pending = "";
    let settled = false;
    let resolvePromise: ((hosts: Host[]) => void) | undefined;
    const cleanup = () => {
        if (settled) return;
        settled = true;
        input.removeListener("data", onData);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        try { input.setRawMode?.(false); } catch {}
        try { input.pause(); } catch {}
        output.write("\x1b[?25h\n");
    };
    const finish = (hosts: Host[]) => { cleanup(); resolvePromise?.(hosts); };
    const render = () => {
        const header = activeId
            ? `${c.bold("Choose MCP agents")}  ${c.green(`Active: ${visible[0].name}`)} ${c.dim(`· ${visible.length} installed · ${MCP_URL}`)}`
            : `${c.bold("Choose MCP agents")}  ${c.dim(`${visible.length} installed · ${MCP_URL}`)}`;
        const controls = selected.size > 0
            ? c.dim(`Enter installs ${selected.size} selected · Space toggles · ↑/↓ move · a toggles all · Esc/q skips MCP`)
            : c.dim("Space toggles · a selects all · ↑/↓ move · Enter/Esc skips MCP");
        const lines = [
            ...(options.banner ? [c.green(options.banner), ""] : []),
            header,
            controls,
            "",
            ...visible.map((host, index) => {
                const focused = index === cursor;
                const checked = selected.has(host.id);
                const active = host.id === activeId;
                const label = (active ? `${host.name} (active)` : host.name).padEnd(nameWidth);
                const styledLabel = checked
                    ? (active ? c.green(c.bold(label)) : activeId ? c.green(label) : label)
                    : c.dim(label);
                return `${focused ? c.cyan("❯") : " "} ${checked ? c.green("●") : c.dim("○")} ${styledLabel}${c.dim(targetHint(host))}`;
            }),
        ];
        output.write("\x1b[2J\x1b[H" + lines.join("\n") + "\n");
    };
    const onSignal = () => finish([]);
    const handle = (key: string) => {
        if (key === "\u0003" || key === "\u001b" || key === "q" || key === "Q") return finish([]);
        if (key === "\r" || key === "\n") return finish(visible.filter((h) => selected.has(h.id)));
        if (key === " ") { const id = visible[cursor].id; selected.has(id) ? selected.delete(id) : selected.add(id); render(); return; }
        if (key === "a" || key === "A") { const all = selected.size !== visible.length; selected.clear(); if (all) visible.forEach((h) => selected.add(h.id)); render(); return; }
        if (key === "\u001b[A" || key === "\u001bOA" || key === "k") { cursor = (cursor + visible.length - 1) % visible.length; render(); return; }
        if (key === "\u001b[B" || key === "\u001bOB" || key === "j") { cursor = (cursor + 1) % visible.length; render(); }
    };
    const onData = (chunk: Buffer | string) => {
        pending += Buffer.from(chunk).toString("utf8");
        while (pending.length > 0 && !settled) {
            const event = takeKeyEvent(pending);
            if (event === "wait") return;
            pending = event.rest;
            handle(event.key);
        }
    };
    const promise = new Promise<Host[]>((resolve) => { resolvePromise = resolve; });
    input.setRawMode?.(true); input.resume(); input.on("data", onData);
    process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
    output.write("\x1b[?25l"); render();
    return promise;
}

/**
 * One-screen raw-mode selector. When `activeId` matches a detected host, it pins that active ADE
 * at the top in green (pre-selected) with the rest below in grey so Enter blasts the active ADE
 * immediately, Space toggles extras, and `a` toggles all. Without an active ADE, all detected hosts
 * start selected in canonical flagship priority order.
 */
export async function selectAgentsInteractive(
    detected: Host[],
    input: TtyInput = process.stdin,
    output: TtyOutput = process.stderr,
    options: SelectAgentsOptions = {},
): Promise<Host[]> {
    const activeId = options.activeId && detected.some((h) => h.id === options.activeId) ? options.activeId : undefined;
    const visible = [...detected].sort((a, b) => {
        if (activeId) {
            if (a.id === activeId) return -1;
            if (b.id === activeId) return 1;
        }
        return compareAgentPriority(a.id, b.id);
    });
    if (visible.length === 0) throw new SetupCancelledError();

    const useColor = !process.env.NO_COLOR && Boolean(output.isTTY || process.env.FORCE_COLOR);
    const bold = (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s);
    const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
    const cyan = (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s);
    const green = (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);

    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const rowName = (host: Host) => (host.id === activeId ? `${host.name} (active)` : host.name);
    const nameWidth = Math.min(activeId ? 28 : 22, Math.max(12, ...visible.map((h) => rowName(h).length)) + 2);
    const selected = activeId ? new Set<AgentId>([activeId]) : new Set(visible.map((host) => host.id));
    let cursor = 0;
    let raw = false;
    let settled = false;
    const cleanup = () => {
        if (settled) return;
        settled = true;
        input.removeListener("data", onData);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        try { input.setRawMode?.(false); } catch {}
        try { input.pause(); } catch {}
        output.write("\x1b[?25h\n");
    };
    const targetHint = (host: Host): string => typeof host.skills === "string" ? abbrevHome(host.skills, home) : "manual";
    const formatRow = (host: Host, index: number) => {
        const focused = index === cursor;
        const checked = selected.has(host.id);
        const isActive = host.id === activeId;
        const ptr = focused ? cyan("❯") : " ";
        const mark = checked ? green("●") : dim("○");
        const paddedName = rowName(host).padEnd(nameWidth);
        const label = checked
            ? (isActive ? green(bold(paddedName)) : activeId ? green(paddedName) : paddedName)
            : dim(paddedName);
        return `${ptr} ${mark} ${label}${dim(targetHint(host))}`;
    };
    const render = () => {
        const header = activeId
            ? `${bold("Arcmira setup")}  ${green(`Active: ${visible[0].name}`)} ${dim(`· Detected ${visible.length} local agents`)}`
            : `${bold("Arcmira setup")}  ${dim(`Detected ${visible.length} local agents · Global + Canonical Symlink`)}`;
        const controls = activeId
            ? dim("Enter installs selected · Space toggles · ↑/↓ move · a selects all · q cancels")
            : dim("Enter installs selected · Space toggles · ↑/↓ move · a toggles all · q cancels");
        const lines = [
            header,
            controls,
            "",
            ...visible.map((host, idx) => formatRow(host, idx)),
        ];
        output.write("\x1b[2J\x1b[H" + lines.join("\n") + "\n");
    };
    const onSignal = () => finish(new SetupCancelledError());
    const finish = (error?: Error) => {
        cleanup();
        if (error) rejectPromise?.(error);
        else resolvePromise?.(visible.filter((host) => selected.has(host.id)));
    };
    let pending = "";
    const handleKey = (key: string): boolean => {
        if (key === "\u0003" || key === "q" || key === "Q") { finish(new SetupCancelledError()); return true; }
        if (key === "\r" || key === "\n") { finish(); return true; }
        if (key === " ") { const id = visible[cursor].id; selected.has(id) ? selected.delete(id) : selected.add(id); render(); return false; }
        if (key === "a" || key === "A") { const all = selected.size !== visible.length; selected.clear(); if (all) for (const host of visible) selected.add(host.id); render(); return false; }
        if (key === "\u001b[A" || key === "k") { cursor = (cursor + visible.length - 1) % visible.length; render(); return false; }
        if (key === "\u001b[B" || key === "j") { cursor = (cursor + 1) % visible.length; render(); return false; }
        return false;
    };
    const onData = (chunk: Buffer | string) => {
        pending += Buffer.from(chunk).toString("utf8");
        while (pending.length > 0 && !settled) {
            if (pending[0] === "\u001b") {
                if (pending.length === 1) return;
                if (pending[1] === "[") {
                    if (pending.length < 3) return;
                    const seq = pending.slice(0, 3);
                    pending = pending.slice(3);
                    if (handleKey(seq)) return;
                    continue;
                }
                pending = pending.slice(1);
                continue;
            }
            const ch = pending[0];
            pending = pending.slice(1);
            if (handleKey(ch)) return;
        }
    };
    let resolvePromise: ((hosts: Host[]) => void) | undefined;
    let rejectPromise: ((error: Error) => void) | undefined;
    const promise = new Promise<Host[]>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
    try {
        input.setRawMode?.(true); raw = true;
        input.resume(); input.on("data", onData);
        process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
        output.write("\x1b[?25l"); render();
        return await promise;
    } finally {
        if (raw) cleanup();
    }
}

export type Target = "mcp" | "plugin" | "skill" | "update";

/** One change setup makes or reports. A json action sets `field`.`name` in the file; `merge` keeps the keys already there. */
export type Action =
    | { host: AgentId; target: Target; kind: "run"; argv: string[] }
    | { host: AgentId; target: Target; kind: "json"; path: string; field: string; name: string; entry: Record<string, unknown>; merge?: boolean; summary: string }
    | { host: AgentId; target: Target; kind: "yaml"; path: string; section: string; name: string; lines: string[]; summary: string }
    | { host: AgentId; target: Target; kind: "toml"; path: string; section: string; name: string; lines: string[]; summary: string }
    | { host: AgentId; target: "skill"; kind: "file"; path: string; content: string; replaces: boolean }
    | { host: AgentId; target: Target; kind: "unchanged" | "manual"; detail: string };

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
    const exts = platform() === "win32" ? (env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
    return (env.PATH ?? "").split(delimiter).some((dir) => dir && exts.some((ext) => existsSync(join(dir, bin + ext))));
}

/** A bare name when it is on PATH, else the first install location that exists (Claude Code's local install is often only a shell alias). */
function findBin(bin: string, env: NodeJS.ProcessEnv, installs: string[] = []): string | undefined {
    return onPath(bin, env) ? bin : installs.find((path) => existsSync(path));
}

/** Per-user config directories, by platform, for the apps that keep one outside $HOME dotfiles. */
function appSupport(home: string, env: NodeJS.ProcessEnv): string | undefined {
    if (platform() === "darwin") return join(home, "Library", "Application Support");
    if (platform() === "win32") return env.APPDATA;
    return env.XDG_CONFIG_HOME || join(home, ".config");
}

function expandHomePath(raw: string, home: string): string {
    if (raw === "~") return home;
    if (/^~[\\/]/.test(raw)) return join(home, raw.slice(2));
    return raw;
}

const HERMES_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Resolve Hermes active profile directory when `<hermesRoot>/active_profile` names a non-default profile. */
function resolveHermesConfigDir(root: string): string {
    const activeProfilePath = join(root, "active_profile");
    if (basename(dirname(root)) === "profiles" || !existsSync(activeProfilePath)) return root;
    try {
        const profile = readFileSync(activeProfilePath, "utf8").trim().toLowerCase();
        if (!profile || profile === "default" || !HERMES_PROFILE_RE.test(profile)) return root;
        return join(root, "profiles", profile);
    } catch {
        return root;
    }
}

function isOpenCodeServerLike(value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    return (
        obj.type === "local" ||
        obj.type === "remote" ||
        typeof obj.url === "string" ||
        typeof obj.command === "string" ||
        Array.isArray(obj.command)
    );
}

/** Detect whether an existing OpenCode config uses the native `mcp.servers` map or legacy top-level `mcp`. */
function resolveOpenCodeMcpLayout(configPath: string): { field: "mcp" | "mcp.servers"; native: boolean } {
    const doc = readJson(configPath);
    if (doc === "absent" || doc === "unreadable") return { field: "mcp", native: false };
    const mcp = objectAt(doc, "mcp");
    if (!mcp) return { field: "mcp", native: false };
    const servers = objectAt(mcp, "servers");
    if (!servers || isOpenCodeServerLike(servers)) return { field: "mcp", native: false };
    if (SERVER in servers) return { field: "mcp.servers", native: true };
    const hasLegacy = Object.entries(mcp).some(([k, v]) => k !== "servers" && k !== "timeout" && isOpenCodeServerLike(v));
    return hasLegacy ? { field: "mcp", native: false } : { field: "mcp.servers", native: true };
}

export function hosts(env: NodeJS.ProcessEnv = process.env): Host[] {
    const home = env.HOME || env.USERPROFILE || homedir();
    const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
    const support = appSupport(home, env);
    const vscodeUser = support ? join(support, "Code", "User") : join(home, ".vscode");
    const desktop = support && platform() !== "linux" ? join(support, "Claude") : undefined;
    const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    const grokHome = env.GROK_HOME || join(home, ".grok");
    const copilotHome = env.COPILOT_HOME || join(home, ".copilot");
    const kimiHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
    const hermesRoot = env.HERMES_HOME?.trim()
        ? expandHomePath(env.HERMES_HOME.trim(), home)
        : platform() === "win32"
            ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "hermes")
            : join(home, ".hermes");
    const hermesConfigDir = resolveHermesConfigDir(hermesRoot);
    const gooseConfigPath = platform() === "win32"
        ? join(env.APPDATA || join(home, "AppData", "Roaming"), "Block", "goose", "config", "config.yaml")
        : platform() === "darwin"
            ? join(home, ".config", "goose", "config.yaml")
            : join(xdgConfig, "goose", "config.yaml");
    const zedConfigDir = platform() === "darwin" || platform() === "win32"
        ? join(support ?? xdgConfig, "Zed")
        : join(xdgConfig, "zed");
    const windsurfDir = join(home, ".codeium", "windsurf");
    const clineExtDir = join(vscodeUser, "globalStorage", "saoudrizwan.claude-dev", "settings");
    const clineCliRoot = env.CLINE_DIR || join(home, ".cline");
    const clineCliDir = join(clineCliRoot, "data", "settings");
    const kiloConfigDir = join(xdgConfig, "kilo");
    const kiloVscodeStorage = join(vscodeUser, "globalStorage", "kilocode.kilo-code");
    const opencodeDir = join(xdgConfig, "opencode");
    const opencodeConfigPath = existsSync(join(opencodeDir, "opencode.json"))
        ? join(opencodeDir, "opencode.json")
        : existsSync(join(opencodeDir, "opencode.jsonc"))
            ? join(opencodeDir, "opencode.jsonc")
            : join(opencodeDir, "opencode.json");
    const opencodeLayout = resolveOpenCodeMcpLayout(opencodeConfigPath);
    const rawGeminiHome = env.GEMINI_HOME;
    const antigravityProviderHome = Boolean(
        rawGeminiHome && (
            /[\\/]\.t3[\\/]userdata[\\/]providers[\\/]antigravity(?:[\\/]|$)/.test(rawGeminiHome) ||
            Boolean(env.ANTIGRAVITY_APP_DATA_DIR && env.ANTIGRAVITY_APP_DATA_DIR.startsWith(rawGeminiHome))
        )
    );
    const geminiHome = env.GEMINI_CLI_HOME || (antigravityProviderHome ? join(home, ".gemini") : rawGeminiHome || join(home, ".gemini"));
    const antigravityHome = rawGeminiHome || join(home, ".gemini");
    const claude = findBin("claude", env, [join(claudeDir, "local", "claude")]);
    const codex = findBin("codex", env);
    const canonical = join(env.AGENTS_HOME || join(home, ".agents"), "skills");
    const binPresent = (name: string, dirs: string[] = []) => Boolean(findBin(name, env, dirs));
    const pathPresent = (p: string) => existsSync(p);
    const appPresent = (name: string) => platform() === "darwin" && !home.startsWith(tmpdir()) && !home.startsWith("/var/folders/") && existsSync(join("/Applications", `${name}.app`));
    const clineConfigPath = pathPresent(clineExtDir)
        ? join(clineExtDir, "cline_mcp_settings.json")
        : pathPresent(clineCliRoot)
            ? join(clineCliDir, "cline_mcp_settings.json")
            : pathPresent(vscodeUser)
                ? join(clineExtDir, "cline_mcp_settings.json")
                : join(clineCliDir, "cline_mcp_settings.json");
    const kiloConfigPath = existsSync(join(kiloConfigDir, "kilo.jsonc"))
        ? join(kiloConfigDir, "kilo.jsonc")
        : join(kiloConfigDir, "kilo.json");

    const known: Host[] = [
        {
            id: "claude-code",
            name: "Claude Code",
            present: claude !== undefined,
            mcp: {
                kind: "cli",
                bin: "claude",
                found: claude,
                has: ["mcp", "get", SERVER],
                add: (auth) => ["mcp", "add", "--transport", "http", "--scope", "user", SERVER, MCP_URL, ...(auth.kind === "key" ? ["--header", `Authorization: Bearer ${auth.key}`] : [])],
            },
            plugin: {
                knownMarketplaces: join(claudeDir, "plugins", "known_marketplaces.json"),
                installedPlugins: join(claudeDir, "plugins", "installed_plugins.json"),
                settings: join(claudeDir, "settings.json"),
            },
            skills: join(claudeDir, "skills"),
            signIn: "run /mcp and Authenticate (or: claude mcp login plugin:arcmira:arcmira).",
        },
        {
            id: "codex",
            name: "Codex",
            present: codex !== undefined,
            mcp: {
                kind: "cli",
                bin: "codex",
                found: codex,
                has: ["mcp", "get", SERVER],
                add: (auth) => ["mcp", "add", SERVER, "--url", MCP_URL, ...(auth.kind === "key" ? ["--bearer-token-env-var", "ARCMIRA_API_KEY"] : [])],
            },
            skills: canonical,
            universal: true,
            signIn: "run codex mcp login arcmira.",
        },
        {
            id: "grok-build-cursor",
            name: "Grok Build (Cursor)",
            present: existsSync(join(home, ".cursor")),
            mcp: { kind: "json", path: join(home, ".cursor", "mcp.json"), field: "mcpServers", entry: (auth) => ({ url: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }) },
            skills: join(home, ".cursor", "skills"),
            signIn: "In Grok Build (Cursor), open Settings, then MCP, and choose Connect beside arcmira.",
        },
        {
            id: "grok-build-cli",
            name: "Grok Build CLI",
            present: binPresent("grok") || pathPresent(grokHome),
            mcp: {
                kind: "toml",
                path: join(grokHome, "config.toml"),
                section: "mcp_servers",
                lines: (auth) =>
                    auth.kind === "key"
                        ? [`url = ${JSON.stringify(MCP_URL)}`, "", `[mcp_servers.${SERVER}.headers]`, `Authorization = ${JSON.stringify(`Bearer ${auth.key}`)}`]
                        : [`url = ${JSON.stringify(MCP_URL)}`],
            },
            skills: join(grokHome, "skills"),
            signIn: "Open Grok Build CLI and authenticate arcmira when prompted.",
        },
        {
            id: "vscode",
            name: "VS Code",
            present: existsSync(vscodeUser),
            mcp: { kind: "json", path: join(vscodeUser, "mcp.json"), field: "servers", entry: (auth) => ({ type: "http", url: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }) },
            skills: join(home, ".copilot", "skills"),
            signIn: "In VS Code, run MCP: List Servers, pick arcmira, and choose Start; approve the sign in.",
        },
        {
            id: "github-copilot",
            name: "GitHub Copilot",
            present:
                binPresent("copilot") ||
                pathPresent(join(copilotHome, "mcp-config.json")) ||
                pathPresent(join(copilotHome, "config.json")) ||
                (pathPresent(copilotHome) && !pathPresent(vscodeUser)),
            mcp: {
                kind: "json",
                path: join(copilotHome, "mcp-config.json"),
                field: "mcpServers",
                entry: (auth) => ({ type: "http", url: MCP_URL, tools: ["*"], ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }),
            },
            skills: join(copilotHome, "skills"),
            signIn: "Open GitHub Copilot CLI and authenticate arcmira.",
        },
        {
            id: "gemini",
            name: "Gemini CLI",
            present: onPath("gemini", env) || existsSync(geminiHome),
            mcp: { kind: "json", path: join(geminiHome, "settings.json"), field: "mcpServers", entry: (auth) => ({ httpUrl: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }) },
            skills: join(geminiHome, "skills"),
            signIn: "run /mcp auth arcmira.",
        },
        {
            id: "claude-desktop",
            name: "Claude Desktop",
            present: desktop !== undefined && existsSync(desktop),
            mcp: {
                kind: "manual",
                steps: [`Customize -> Connectors -> Add custom connector (${MCP_URL}).`],
            },
            skills: { none: "Claude Desktop takes skills as an upload: Customize, then Skills." },
            signIn: "Claude Desktop signs in when you add the connector.",
        },
        {
            id: "antigravity",
            name: "Antigravity",
            present:
                binPresent("antigravity") ||
                binPresent("agy") ||
                pathPresent(join(home, ".antigravity")) ||
                pathPresent(join(antigravityHome, "antigravity")) ||
                pathPresent(join(antigravityHome, "config")) ||
                pathPresent(join(antigravityHome, "config", "mcp_config.json")) ||
                appPresent("Antigravity"),
            mcp: {
                kind: "json",
                path: join(antigravityHome, "config", "mcp_config.json"),
                field: "mcpServers",
                entry: (auth) => ({ serverUrl: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }),
            },
            skills: join(antigravityHome, "config", "skills"),
            signIn: "In Antigravity, open MCP Servers and authenticate arcmira.",
        },
        {
            id: "t3-code",
            name: "T3 Code",
            present: pathPresent(join(home, ".t3", "userdata")) || pathPresent(join(home, ".t3")) || appPresent("T3 Code"),
            mcp: {
                kind: "json",
                path: join(home, ".t3", "userdata", "settings.json"),
                field: "mcpServers",
                entry: (auth) => ({
                    enabled: true,
                    transport: {
                        type: "http",
                        url: MCP_URL,
                        headers: auth.kind === "key" ? [{ name: "Authorization", value: `Bearer ${auth.key}` }] : [],
                    },
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "In T3 Code, open Settings -> MCP Servers and sign in to arcmira.",
        },
        {
            id: "opencode",
            name: "OpenCode",
            present: binPresent("opencode") || pathPresent(opencodeDir) || appPresent("OpenCode"),
            mcp: {
                kind: "json",
                path: opencodeConfigPath,
                field: opencodeLayout.field,
                entry: (auth) => ({
                    type: "remote",
                    url: MCP_URL,
                    ...(opencodeLayout.native ? {} : { enabled: true }),
                    ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}),
                }),
            },
            skills: join(opencodeDir, "skills"),
            signIn: "run opencode mcp auth arcmira.",
        },
        {
            id: "hermes-agent",
            name: "Hermes Agent",
            present: binPresent("hermes") || pathPresent(hermesRoot),
            mcp: {
                kind: "yaml",
                path: join(hermesConfigDir, "config.yaml"),
                section: "mcp_servers",
                lines: (auth) =>
                    auth.kind === "key"
                        ? [`url: ${MCP_URL}`, "headers:", `  Authorization: ${JSON.stringify(`Bearer ${auth.key}`)}`]
                        : [`url: ${MCP_URL}`],
            },
            skills: join(hermesRoot, "skills"),
            signIn: "run hermes mcp login arcmira.",
        },
        {
            id: "goose",
            name: "Goose",
            present: binPresent("goose") || pathPresent(dirname(gooseConfigPath)) || pathPresent(gooseConfigPath),
            mcp: {
                kind: "yaml",
                path: gooseConfigPath,
                section: "extensions",
                lines: (auth) =>
                    auth.kind === "key"
                        ? [
                              `name: ${SERVER}`,
                              'description: ""',
                              "type: streamable_http",
                              `uri: ${MCP_URL}`,
                              "headers:",
                              `  Authorization: ${JSON.stringify(`Bearer ${auth.key}`)}`,
                              "enabled: true",
                              "timeout: 300",
                          ]
                        : [
                              `name: ${SERVER}`,
                              'description: ""',
                              "type: streamable_http",
                              `uri: ${MCP_URL}`,
                              "headers: {}",
                              "enabled: true",
                              "timeout: 300",
                          ],
            },
            skills: canonical,
            universal: true,
            signIn: "In Goose, authorize arcmira when prompted on first use.",
        },
        {
            id: "windsurf",
            name: "Windsurf",
            present: pathPresent(windsurfDir) || pathPresent(join(home, ".windsurf")) || appPresent("Windsurf"),
            mcp: {
                kind: "json",
                path: join(windsurfDir, "mcp_config.json"),
                field: "mcpServers",
                entry: (auth) => ({ serverUrl: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }),
            },
            skills: join(windsurfDir, "skills"),
            signIn: "Open Windsurf MCP settings and connect arcmira.",
        },
        {
            id: "cline",
            name: "Cline",
            present: pathPresent(clineExtDir) || pathPresent(clineCliDir) || pathPresent(clineCliRoot),
            mcp: {
                kind: "json",
                path: clineConfigPath,
                field: "mcpServers",
                entry: (auth) => ({
                    url: MCP_URL,
                    type: "streamableHttp",
                    disabled: false,
                    ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}),
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Cline MCP Servers settings and connect arcmira.",
        },
        {
            id: "zed",
            name: "Zed",
            present: pathPresent(zedConfigDir) || pathPresent(join(home, ".config", "zed")) || pathPresent(join(home, ".zed")) || appPresent("Zed"),
            mcp: {
                kind: "json",
                path: join(zedConfigDir, "settings.json"),
                field: "context_servers",
                entry: (auth) => ({
                    source: "custom",
                    type: "http",
                    url: MCP_URL,
                    headers: auth.kind === "key" ? bearer(auth.key) : {},
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Zed Agent Panel settings and connect arcmira.",
        },
        {
            id: "kilo-code",
            name: "Kilo Code",
            present: pathPresent(kiloConfigDir) || pathPresent(kiloVscodeStorage) || pathPresent(join(home, ".kilocode")),
            mcp: {
                kind: "json",
                path: kiloConfigPath,
                field: "mcp",
                entry: (auth) => ({
                    type: "remote",
                    url: MCP_URL,
                    enabled: true,
                    ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}),
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Kilo Code MCP settings and connect arcmira.",
        },
        {
            id: "droid",
            name: "Droid",
            present: binPresent("droid") || pathPresent(join(home, ".factory")) || pathPresent(join(home, ".droid")),
            mcp: {
                kind: "json",
                path: join(home, ".factory", "mcp.json"),
                field: "mcpServers",
                entry: (auth) => ({
                    type: "http",
                    url: MCP_URL,
                    ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}),
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Factory Droid settings and connect arcmira.",
        },
        {
            id: "warp",
            name: "Warp",
            present: pathPresent(join(home, ".warp")),
            mcp: {
                kind: "json",
                path: join(home, ".warp", "mcp.json"),
                field: "mcpServers",
                entry: (auth) => ({ url: MCP_URL, ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}) }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Warp MCP settings and connect arcmira.",
        },
        {
            id: "kimi-code-cli",
            name: "Kimi Code CLI",
            present: binPresent("kimi") || pathPresent(kimiHome) || pathPresent(join(home, ".kimi")),
            mcp: {
                kind: "json",
                path: join(kimiHome, "mcp.json"),
                field: "mcpServers",
                entry: (auth) => ({
                    transport: "http",
                    url: MCP_URL,
                    ...(auth.kind === "key" ? { headers: bearer(auth.key) } : {}),
                }),
            },
            skills: canonical,
            universal: true,
            signIn: "Open Kimi Code CLI and authenticate arcmira.",
        },
    ];
    // Keep the full registry visible to callers while only present hosts are selected by setup.
    const genericNames: Record<string, string> = { "roo-cline": "Roo Code", "amazon-q": "Amazon Q", aider: "Aider", continue: "Continue", augment: "Augment", kiro: "Kiro", trae: "Trae", junie: "Junie", codeium: "Codeium", "sourcegraph-cody": "Sourcegraph Cody", tabnine: "Tabnine", replit: "Replit", "firebase-studio": "Firebase Studio", bolt: "Bolt", v0: "v0", lovable: "Lovable", qodo: "Qodo", devin: "Devin", openhands: "OpenHands", plandex: "Plandex", mentat: "Mentat", "gpt-pilot": "GPT Pilot", sweep: "Sweep", supermaven: "Supermaven", void: "Void", lapce: "Lapce", neovim: "Neovim", emacs: "Emacs", jetbrains: "JetBrains", "visual-studio": "Visual Studio", xcode: "Xcode", "android-studio": "Android Studio", unity: "Unity", "unreal-engine": "Unreal Engine", "roblox-studio": "Roblox Studio", raycast: "Raycast", notion: "Notion", slack: "Slack", discord: "Discord", linear: "Linear", asana: "Asana", "chatgpt-desktop": "ChatGPT Desktop", manus: "Manus", pi: "Pi", custom: "Custom agent" };
    for (const id of AGENTS) if (!known.some((h) => h.id === id) && genericNames[id]) known.push({ id, name: genericNames[id], present: false, skills: canonical, universal: true, mcp: { kind: "manual", steps: [`Add ${MCP_URL} in ${genericNames[id]}.`] }, signIn: `Open ${genericNames[id]} and authenticate arcmira.` });
    return known.sort((a, b) => compareAgentPriority(a.id, b.id));
}

/** Remove JSONC comments and trailing commas without touching string contents or URLs. */
export function stripJsonCommentsAndTrailingCommas(text: string): string {
    // Pass 1: strip // and /* */ comments outside double-quoted strings.
    let noComments = "";
    let quote = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (quote) {
            noComments += ch;
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') quote = false;
            continue;
        }
        if (ch === '"') { quote = true; noComments += ch; continue; }
        if (ch === "/" && next === "/") {
            i += 2;
            while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
            if (i < text.length) noComments += text[i];
            continue;
        }
        if (ch === "/" && next === "*") {
            const start = i;
            i += 2;
            let closed = false;
            while (i < text.length) {
                if (text[i] === "*" && text[i + 1] === "/") { closed = true; i++; break; }
                if (text[i] === "\n" || text[i] === "\r") noComments += text[i];
                i++;
            }
            if (!closed) return text.slice(start); // leave invalid unclosed block comment for JSON.parse to reject
            continue;
        }
        noComments += ch;
    }
    // Pass 2: strip trailing commas before } or ] (now safe even when a comment followed the comma).
    let out = "";
    quote = false;
    escaped = false;
    for (let i = 0; i < noComments.length; i++) {
        const ch = noComments[i];
        if (quote) {
            out += ch;
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') quote = false;
            continue;
        }
        if (ch === '"') { quote = true; out += ch; continue; }
        if (ch === ",") {
            let look = i + 1;
            while (/\s/.test(noComments[look] ?? "")) look++;
            if (noComments[look] === "}" || noComments[look] === "]") continue;
        }
        out += ch;
    }
    return out;
}

/** JSON with comments is valid in some of these files (VS Code's mcp.json). */
export function readJson(path: string): Record<string, unknown> | "absent" | "unreadable" {
    if (!existsSync(path)) return "absent";
    try {
        const text = readFileSync(path, "utf8");
        const value = text.trim() === "" ? {} : JSON.parse(stripJsonCommentsAndTrailingCommas(text));
        return value && typeof value === "object" && !Array.isArray(value) ? value : "unreadable";
    } catch {
        return "unreadable";
    }
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Locate a top-level YAML mapping section and an optional named child block within it without external YAML parsers. */
function inspectYamlServer(
    text: string,
    section: string,
    name: string,
): { kind: "missing-section" } | { kind: "inline-empty"; lineIndex: number } | { kind: "unreadable" } | { kind: "section"; sectionLine: number; sectionEnd: number; indent: string; entryStart?: number; entryEnd?: number; entryLines?: string[] } {
    const rawLines = text.replace(/\r\n/g, "\n").split("\n");
    const sectionRe = new RegExp(`^${section}:(?:\\s*(?:#.*)?)?$`);
    const inlineEmptyRe = new RegExp(`^${section}:\\s*(?:\\{\\s*\\}|~|null|Null|NULL)(?:\\s*#.*)?$`);
    const inlineOtherRe = new RegExp(`^${section}:\\s*\\S`);
    let sectionLine = -1;
    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        if (sectionRe.test(line)) { sectionLine = i; break; }
        if (inlineEmptyRe.test(line)) return { kind: "inline-empty", lineIndex: i };
        if (inlineOtherRe.test(line)) return { kind: "unreadable" };
    }
    if (sectionLine === -1) return { kind: "missing-section" };
    let sectionEnd = sectionLine + 1;
    while (sectionEnd < rawLines.length) {
        const line = rawLines[sectionEnd];
        if (line.trim() === "" || /^\s*#/.test(line) || /^\s+/.test(line)) sectionEnd++;
        else break;
    }
    while (sectionEnd > sectionLine + 1 && rawLines[sectionEnd - 1].trim() === "") sectionEnd--;

    let indent = "  ";
    for (let i = sectionLine + 1; i < sectionEnd; i++) {
        const m = rawLines[i].match(/^(\s+)([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
        if (m) { indent = m[1]; break; }
    }
    const keyRe = new RegExp(`^${indent}${name}:(?:\\s*(?:#.*)?)?$`);
    for (let i = sectionLine + 1; i < sectionEnd; i++) {
        if (keyRe.test(rawLines[i])) {
            let entryEnd = i + 1;
            const childPrefix = indent + " ";
            while (entryEnd < sectionEnd) {
                const l = rawLines[entryEnd];
                if (l.trim() === "" || /^\s*#/.test(l) || l.startsWith(childPrefix) || l.startsWith(indent + "\t")) entryEnd++;
                else break;
            }
            while (entryEnd > i + 1 && rawLines[entryEnd - 1].trim() === "") entryEnd--;
            const bodyIndent = indent + "  ";
            const entryLines = rawLines.slice(i + 1, entryEnd).map((l) => (l.startsWith(bodyIndent) ? l.slice(bodyIndent.length) : l.trimStart()));
            return { kind: "section", sectionLine, sectionEnd, indent, entryStart: i, entryEnd, entryLines };
        }
    }
    return { kind: "section", sectionLine, sectionEnd, indent };
}

function mergeYamlServer(existing: string | undefined, section: string, name: string, lines: string[]): string {
    const buildBlock = (indent: string) => [
        `${indent}${name}:`,
        ...lines.map((l) => `${indent}  ${l}`),
    ];
    if (!existing || existing.trim() === "") {
        return [`${section}:`, ...buildBlock("  "), ""].join("\n");
    }
    const info = inspectYamlServer(existing, section, name);
    if (info.kind === "unreadable") throw new Error(`cannot safely merge "${name}" under "${section}" in YAML`);
    const rawLines = existing.replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    if (info.kind === "missing-section") {
        if (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() !== "") rawLines.push("");
        rawLines.push(`${section}:`, ...buildBlock("  "));
        return rawLines.join("\n") + "\n";
    }
    if (info.kind === "inline-empty") {
        rawLines.splice(info.lineIndex, 1, `${section}:`, ...buildBlock("  "));
        return rawLines.join("\n") + "\n";
    }
    const block = buildBlock(info.indent);
    if (info.entryStart !== undefined && info.entryEnd !== undefined) {
        rawLines.splice(info.entryStart, info.entryEnd - info.entryStart, ...block);
    } else {
        rawLines.splice(info.sectionEnd, 0, ...block);
    }
    return rawLines.join("\n") + "\n";
}

function parseTomlHeader(line: string): string[] | undefined {
    const m = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (!m) return undefined;
    const raw = m[1].trim();
    const parts: string[] = [];
    let cur = "";
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            if (ch === "\\" && quote === '"' && i + 1 < raw.length) { cur += raw[++i]; continue; }
            if (ch === quote) { quote = null; continue; }
            cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === ".") {
            parts.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (quote) return undefined;
    parts.push(cur.trim());
    return parts.every((p) => p.length > 0) ? parts : undefined;
}

/** Locate `[section.name]` and any `[section.name.*]` sub-table spans in a TOML file without external parsers. */
function inspectTomlServer(
    text: string,
    section: string,
    name: string,
): { kind: "unreadable" } | { kind: "missing" } | { kind: "present"; spans: Array<[number, number]>; normalizedLines: string[] } {
    const rawLines = text.replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const inlineKeyRe = new RegExp(`^\\s*(?:["']?)${name}(?:["']?)\\s*=`);
    const spans: Array<[number, number]> = [];
    let currentHeader: string[] | undefined;
    let openStart: number | undefined;
    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i];
        if (/^\s*\[\[/.test(line)) {
            if (openStart !== undefined) { spans.push([openStart, i]); openStart = undefined; }
            currentHeader = undefined;
            continue;
        }
        const header = parseTomlHeader(line);
        if (header) {
            if (openStart !== undefined) { spans.push([openStart, i]); openStart = undefined; }
            currentHeader = header;
            if (header.length >= 2 && header[0] === section && header[1] === name) {
                openStart = i;
            }
            continue;
        }
        if (currentHeader && currentHeader.length === 1 && currentHeader[0] === section && inlineKeyRe.test(line)) {
            return { kind: "unreadable" };
        }
    }
    if (openStart !== undefined) spans.push([openStart, rawLines.length]);
    if (spans.length === 0) return { kind: "missing" };
    const normalizedLines: string[] = [];
    for (const [start, end] of spans) {
        let trimEnd = end;
        while (trimEnd > start + 1 && rawLines[trimEnd - 1].trim() === "") trimEnd--;
        for (let i = start; i < trimEnd; i++) {
            const trimmed = rawLines[i].trim();
            if (trimmed === "" || trimmed.startsWith("#")) continue;
            normalizedLines.push(trimmed);
        }
    }
    return { kind: "present", spans, normalizedLines };
}

function mergeTomlServer(existing: string | undefined, section: string, name: string, lines: string[]): string {
    const block = [`[${section}.${name}]`, ...lines];
    if (!existing || existing.trim() === "") {
        return block.join("\n") + "\n";
    }
    const info = inspectTomlServer(existing, section, name);
    if (info.kind === "unreadable") throw new Error(`cannot safely merge "${name}" under "[${section}]" in TOML`);
    const rawLines = existing.replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    if (info.kind === "missing") {
        if (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() !== "") rawLines.push("");
        rawLines.push(...block);
        return rawLines.join("\n") + "\n";
    }
    // Replace the first span with the updated block and remove any secondary sub-table spans cleanly.
    for (let i = info.spans.length - 1; i >= 1; i--) {
        const [start, end] = info.spans[i];
        rawLines.splice(start, end - start);
    }
    const [firstStart, firstEnd] = info.spans[0];
    let trimEnd = firstEnd;
    while (trimEnd > firstStart + 1 && rawLines[trimEnd - 1].trim() === "") trimEnd--;
    rawLines.splice(firstStart, trimEnd - firstStart, ...block);
    return rawLines.join("\n") + "\n";
}

function getJsonMapAtField(root: JsonObject, field: string): JsonObject | undefined | "unreadable" {
    const parts = field.split(".");
    let cur: unknown = root;
    for (const part of parts) {
        if (cur === undefined) return undefined;
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) return "unreadable";
        cur = (cur as JsonObject)[part];
    }
    if (cur === undefined) return undefined;
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return "unreadable";
    return cur as JsonObject;
}

function setJsonEntryAtField(root: JsonObject, field: string, name: string, entry: Record<string, unknown>, merge?: boolean): JsonObject {
    const parts = field.split(".");
    const update = (node: JsonObject, idx: number): JsonObject => {
        const key = parts[idx];
        const existingChild = objectAt(node, key);
        if (node[key] !== undefined && !existingChild) {
            throw new Error(`field "${parts.slice(0, idx + 1).join(".")}" is not a JSON object`);
        }
        if (idx === parts.length - 1) {
            const map = existingChild ?? {};
            const nextEntry = merge ? { ...(objectAt(map, name) ?? {}), ...entry } : entry;
            return { ...node, [key]: { ...map, [name]: nextEntry } };
        }
        return { ...node, [key]: update(existingChild ?? {}, idx + 1) };
    };
    return update(root, 0);
}

function planMcp(host: Host, auth: Auth, env: NodeJS.ProcessEnv): Action {
    const store = host.mcp;
    if (store.kind === "manual") return { host: host.id, target: "mcp", kind: "manual", detail: store.steps.join(" ") };
    if (store.kind === "cli") {
        if (!store.found) return { host: host.id, target: "mcp", kind: "manual", detail: `${store.bin} is not on PATH; run: ${[store.bin, ...store.add(auth)].map(shellWord).join(" ")}` };
        const probe = spawnSync(store.found, store.has, { env, stdio: "ignore", timeout: 20_000 });
        if (probe.status === 0) return { host: host.id, target: "mcp", kind: "unchanged", detail: `already configured (${store.bin} ${store.has.join(" ")})` };
        return { host: host.id, target: "mcp", kind: "run", argv: [store.found, ...store.add(auth)] };
    }
    if (store.kind === "yaml") {
        const lines = store.lines(auth);
        if (existsSync(store.path)) {
            let text: string;
            try { text = readFileSync(store.path, "utf8"); } catch { return { host: host.id, target: "mcp", kind: "manual", detail: `cannot read ${store.path}; add "${SERVER}" under "${store.section}"` }; }
            const info = inspectYamlServer(text, store.section, SERVER);
            if (info.kind === "unreadable") {
                return { host: host.id, target: "mcp", kind: "manual", detail: `${store.path} has a non-block "${store.section}" section; add "${SERVER}" manually` };
            }
            if (info.kind === "section" && info.entryStart !== undefined) {
                const same = info.entryLines && info.entryLines.length === lines.length && info.entryLines.every((l, i) => l.trim() === lines[i].trim());
                if (auth.kind === "oauth" || same) return { host: host.id, target: "mcp", kind: "unchanged", detail: `already in ${store.path}` };
            }
        }
        return { host: host.id, target: "mcp", kind: "yaml", path: store.path, section: store.section, name: SERVER, lines, summary: `"${SERVER}" to ${store.path}` };
    }
    if (store.kind === "toml") {
        const lines = store.lines(auth);
        const expectedNorm = [`[${store.section}.${SERVER}]`, ...lines].map((l) => l.trim()).filter(Boolean);
        if (existsSync(store.path)) {
            let text: string;
            try { text = readFileSync(store.path, "utf8"); } catch { return { host: host.id, target: "mcp", kind: "manual", detail: `cannot read ${store.path}; add [${store.section}.${SERVER}] manually` }; }
            const info = inspectTomlServer(text, store.section, SERVER);
            if (info.kind === "unreadable") {
                return { host: host.id, target: "mcp", kind: "manual", detail: `${store.path} uses an inline "${SERVER}" entry under [${store.section}]; update manually` };
            }
            if (info.kind === "present") {
                const same = info.normalizedLines.length === expectedNorm.length && info.normalizedLines.every((l, i) => l === expectedNorm[i]);
                if (auth.kind === "oauth" || same) return { host: host.id, target: "mcp", kind: "unchanged", detail: `already in ${store.path}` };
            }
        }
        return { host: host.id, target: "mcp", kind: "toml", path: store.path, section: store.section, name: SERVER, lines, summary: `"${SERVER}" to ${store.path}` };
    }
    const entry = store.entry(auth);
    const current = readJson(store.path);
    const manual = `add "${SERVER}": ${JSON.stringify(entry)} under "${store.field}" in ${store.path}`;
    if (current === "unreadable") return { host: host.id, target: "mcp", kind: "manual", detail: `${store.path} is not plain JSON; ${manual}` };
    const map = current === "absent" ? undefined : getJsonMapAtField(current, store.field);
    if (map === "unreadable") return { host: host.id, target: "mcp", kind: "manual", detail: `${store.path} has a non-object "${store.field}" field; ${manual}` };
    const existing = map?.[SERVER];
    if (existing !== undefined && (auth.kind === "oauth" || sameJson(existing, entry))) return { host: host.id, target: "mcp", kind: "unchanged", detail: `already in ${store.path}` };
    return { host: host.id, target: "mcp", kind: "json", path: store.path, field: store.field, name: SERVER, entry, summary: `"${SERVER}" to ${store.path}` };
}

/** Every Arcmira skill says so in its description, so setup never replaces a same-named skill someone else wrote. */
export const isOurs = (text: string) => /^---\n[\s\S]*?(arcmira)[\s\S]*?\n---\n/i.test(text);

type JsonObject = Record<string, unknown>;
const objectAt = (value: unknown, key: string): JsonObject | undefined => {
    const inner = value && typeof value === "object" ? (value as JsonObject)[key] : undefined;
    return inner && typeof inner === "object" && !Array.isArray(inner) ? (inner as JsonObject) : undefined;
};

/**
 * Claude Code with OAuth: the arcmira plugin from the arcmira/mcp marketplace carries the MCP server and every skill, and
 * `autoUpdate` on the marketplace's extraKnownMarketplaces entry in ~/.claude/settings.json turns background updates on
 * (off by default for a third-party marketplace; marketplace.json has no field for it).
 */
function planPlugin(host: Host, store: PluginStore, bin: string, env: NodeJS.ProcessEnv): Action[] {
    const actions: Action[] = [];
    const known = objectAt(readJson(store.knownMarketplaces), MARKETPLACE.name);
    actions.push(known ? { host: host.id, target: "plugin", kind: "unchanged", detail: `marketplace ${MARKETPLACE.name} (${MARKETPLACE.repo})` } : { host: host.id, target: "plugin", kind: "run", argv: [bin, "plugin", "marketplace", "add", MARKETPLACE.repo] });
    const installed = objectAt(readJson(store.installedPlugins), "plugins")?.[MARKETPLACE.plugin] !== undefined;
    actions.push(installed ? { host: host.id, target: "plugin", kind: "unchanged", detail: MARKETPLACE.plugin } : { host: host.id, target: "plugin", kind: "run", argv: [bin, "plugin", "install", MARKETPLACE.plugin, "--scope", "user"] });
    const settings = readJson(store.settings);
    const toggle = "in Claude Code, run /plugin, open Marketplaces, pick arcmira, and choose Enable auto-update";
    if (settings === "unreadable") actions.push({ host: host.id, target: "update", kind: "manual", detail: `${store.settings} is not plain JSON; ${toggle}` });
    else {
        const entry = objectAt(objectAt(settings, "extraKnownMarketplaces"), MARKETPLACE.name);
        actions.push(
            entry?.autoUpdate === true
                ? { host: host.id, target: "update", kind: "unchanged", detail: `auto-update on for marketplace ${MARKETPLACE.name}` }
                : { host: host.id, target: "update", kind: "json", path: store.settings, field: "extraKnownMarketplaces", name: MARKETPLACE.name, entry: { source: entry?.source ?? { source: "github", repo: MARKETPLACE.repo }, autoUpdate: true }, merge: true, summary: `auto-update on for marketplace ${MARKETPLACE.name} in ${store.settings}` },
        );
    }
    const direct = spawnSync(bin, ["mcp", "get", SERVER], { env, stdio: "ignore", timeout: 20_000 });
    if (direct.status === 0) actions.push({ host: host.id, target: "mcp", kind: "manual", detail: `remove duplicate direct server: claude mcp remove ${SERVER} --scope user` });
    return actions;
}

export function plan(selected: Host[], auth: Auth, _skills: Skill[], env: NodeJS.ProcessEnv = process.env): Action[] {
    return selected.flatMap((host) => {
        const bin = host.mcp.kind === "cli" ? host.mcp.found : undefined;
        if (host.plugin && bin && auth.kind === "oauth") return planPlugin(host, host.plugin, bin, env);
        const mcpAction = planMcp(host, auth, env);
        if (typeof host.skills !== "string") {
            return [mcpAction, { host: host.id, target: "skill", kind: "manual", detail: host.skills.none }];
        }
        // Canonical store + relative symlinks are managed by installCanonicalSkillsDetailed (no legacy file copies).
        return [mcpAction];
    });
}

export function apply(action: Action, env: NodeJS.ProcessEnv = process.env): void {
    if (action.kind === "run") {
        execFileSync(action.argv[0], action.argv.slice(1), { env, stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
    } else if (action.kind === "json") {
        const current = readJson(action.path);
        if (current === "unreadable") throw new Error(`${action.path} is not plain JSON; left as it is`);
        const root = current === "absent" ? {} : current;
        const updated = setJsonEntryAtField(root, action.field, action.name, action.entry, action.merge);
        writeAtomic(action.path, JSON.stringify(updated, null, 2) + "\n");
    } else if (action.kind === "yaml") {
        const existing = existsSync(action.path) ? readFileSync(action.path, "utf8") : undefined;
        writeAtomic(action.path, mergeYamlServer(existing, action.section, action.name, action.lines));
    } else if (action.kind === "toml") {
        const existing = existsSync(action.path) ? readFileSync(action.path, "utf8") : undefined;
        writeAtomic(action.path, mergeTomlServer(existing, action.section, action.name, action.lines));
    } else if (action.kind === "file") {
        writeAtomic(action.path, action.content);
    }
}

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** Never print a key: a bearer value in a command or entry shows as its last four characters. */
export const redact = (text: string, auth: Auth) => (auth.kind === "key" ? text.split(auth.key).join(`...${auth.key.slice(-4)}`) : text);

export function describe(action: Action, auth: Auth, dryRun: boolean): string {
    const verb = (done: "added" | "installed" | "updated" | "set") => (dryRun ? `would ${{ added: "add", installed: "install", updated: "update", set: "set" }[done]}` : done);
    const [status, detail] = ((): [string, string] => {
        switch (action.kind) {
            case "run":
                return [verb("added"), action.argv.map(shellWord).join(" ")];
            case "json":
                return [action.target === "update" ? verb("set") : verb("added"), action.summary];
            case "yaml":
            case "toml":
                return [verb("added"), action.summary];
            case "file":
                return [action.replaces ? verb("updated") : verb("installed"), action.path];
            case "unchanged":
                return ["unchanged", action.detail];
            case "manual":
                return ["by hand", action.detail];
        }
    })();
    return redact(`${action.host.padEnd(20)}${action.target.padEnd(8)}${status.padEnd(16)}${detail}`, auth);
}

/** The skill directories setup wrote to, so a newer CLI can refresh those copies and add skills it bundles for the first time. */
type SetupRecord = { version: string; roots: string[]; names?: string[] };

export function recordPath(configDir: string): string {
    return join(configDir, "setup.json");
}

export function writeRecord(configDir: string, version: string, roots: string[], names: string[]): void {
    const previous = readRecord(configDir)?.roots ?? [];
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeAtomic(recordPath(configDir), JSON.stringify({ version, roots: [...new Set([...previous, ...roots])], names }, null, 2) + "\n");
}

function readRecord(configDir: string): SetupRecord | undefined {
    const value = readJson(recordPath(configDir));
    return typeof value === "object" && typeof value.version === "string" && Array.isArray(value.roots) ? (value as SetupRecord) : undefined;
}

/** The skills directory of a skill file setup wrote: <root>/<name>/SKILL.md. */
export const skillRoot = (path: string) => dirname(dirname(path));

/**
 * After an upgrade, rewrite the Arcmira skills in each directory setup used (including the canonical
 * store and linked host symlinks for skills newly introduced in this version).
 * A skill the user deleted stays deleted, and a same-named skill someone else wrote is never touched.
 * Returns how many directories changed.
 */
export function refreshSkills(configDir: string, version: string, skills: Skill[], env: NodeJS.ProcessEnv = process.env): number {
    const record = readRecord(configDir);
    if (!record || record.version === version) return 0;
    const known = new Set(record.names ?? skills.map((s) => s.name));
    const home = env.HOME || env.USERPROFILE || homedir();
    const lock = readSkillLock(home, env);
    const changedRoots = new Set<string>();
    for (const root of record.roots) {
        if (!existsSync(root)) continue;
        let changed = false;
        const isLinkedRoot = lock && root !== lock.canonical && existsSync(lock.canonical);
        for (const skill of skills) {
            const skillDir = join(root, skill.name);
            const path = join(skillDir, "SKILL.md");
            let stat: ReturnType<typeof lstatSync> | undefined;
            try { stat = lstatSync(skillDir); } catch {}
            const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
            if (current === skill.content) continue;
            if (current === undefined) {
                if (known.has(skill.name)) continue;
                if (isLinkedRoot && !stat) {
                    const target = join(lock.canonical, skill.name);
                    if (existsSync(join(target, "SKILL.md"))) {
                        try {
                            symlinkSync(relative(root, target) || ".", skillDir, process.platform === "win32" ? "junction" : "dir");
                            changed = true;
                            continue;
                        } catch {}
                    }
                }
                writeAtomic(path, skill.content);
                changed = true;
            } else if (isOurs(current)) {
                writeAtomic(path, skill.content);
                changed = true;
            }
        }
        if (changed) changedRoots.add(root);
    }
    writeRecord(configDir, version, [], skills.map((s) => s.name));
    if (changedRoots.size === 0) return 0;
    const nonCanonical = [...changedRoots].filter((r) => !lock || r !== lock.canonical);
    return nonCanonical.length > 0 ? nonCanonical.length : changedRoots.size;
}
