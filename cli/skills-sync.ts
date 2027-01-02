/**
 * Server-streamed skill manifest client for `arcmira setup` and `arcmira skills sync`.
 * Uses Node's built-in `fetch` and `node:crypto` SHA-256 verification with zero runtime dependencies.
 * Never throws and always falls back safely to bundled skills when offline, in CI, or on integrity failure.
 */
import { createHash } from "node:crypto";
import type { Skill, SkillLock } from "./setup";

export type ManifestNoticeSeverity = "info" | "upgrade" | "deprecation";

export type ManifestNotice = {
    id: string;
    severity: ManifestNoticeSeverity;
    message: string;
    min_cli_version?: string;
    max_cli_version?: string;
    url?: string;
    expires_at?: string;
    once_per_rev?: boolean;
};

export type ManifestSkill = {
    slug?: string;
    name?: string;
    sha256: string;
    content: string;
    visibility?: string;
};

export type SkillsManifestPayload = {
    schema_version: 1;
    rev: string;
    default_arm?: string;
    min_cli_version?: string;
    notices?: ManifestNotice[];
    skills: ManifestSkill[];
};

export type FetchSkillsManifestOptions = {
    baseUrl: string;
    surface: string;
    cliVersion: string;
    currentRev?: string;
    etag?: string;
    timeoutMs?: number;
    offline?: boolean;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
};

export type FetchSkillsManifestResult =
    | {
          status: "ok";
          rev: string;
          etag?: string;
          defaultArm?: string;
          minCliVersion?: string;
          notices: ManifestNotice[];
          skills: Skill[];
      }
    | {
          status: "not_modified";
          rev: string;
          etag?: string;
      }
    | {
          status: "fallback";
          reason: string;
      };

const VALID_SLUG = /^[a-z0-9-]+$/;
const VALID_SHA256 = /^[0-9a-f]{64}$/i;
const VALID_REV = /^[\w.:-]{1,128}$/;
const VALID_SEVERITIES = new Set<ManifestNoticeSeverity>(["info", "upgrade", "deprecation"]);

const AGENT_TO_SURFACE: Record<string, string> = {
    "claude-code": "cli_claude",
    "claude-desktop": "cli_claude",
    codex: "cli_codex",
    "grok-build-cursor": "cli_cursor",
    cursor: "cli_cursor",
    gemini: "cli_gemini",
    antigravity: "cli_antigravity",
    opencode: "cli_opencode",
    "hermes-agent": "cli_hermes",
    vscode: "cli_vscode",
    "github-copilot": "cli_copilot",
    windsurf: "cli_windsurf",
    goose: "cli_goose",
};

const isTruthyEnv = (value: string | undefined): boolean =>
    Boolean(value && value !== "0" && value.toLowerCase() !== "false");

/** True when environment policy disables remote manifest sync (offline mode or CI). */
export function isOfflineEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    return isTruthyEnv(env.ARCMIRA_OFFLINE) || isTruthyEnv(env.CI);
}

/** Pick the manifest surface identifier for the selected agent host IDs. */
export function detectSkillsSurface(agentIds: readonly string[]): string {
    const unique = [...new Set(agentIds.filter(Boolean))];
    if (unique.length !== 1) return "cli_default";
    const id = unique[0];
    if (AGENT_TO_SURFACE[id]) return AGENT_TO_SURFACE[id];
    const clean = id.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    return clean ? `cli_${clean}` : "cli_default";
}

/** Infer the manifest surface from an existing skill lockfile. */
export function surfaceFromLock(lock: SkillLock | undefined): string {
    if (lock?.surface && /^[\w.:-]{1,64}$/.test(lock.surface)) return lock.surface;
    if (!lock) return "cli_default";
    const ids = [
        ...Object.keys(lock.links ?? {}),
        ...(lock.universal ?? []),
        ...(lock.plugins ?? []),
    ];
    return detectSkillsSurface(ids);
}

export function sha256Hex(content: string): string {
    return createHash("sha256").update(content, "utf8").digest("hex");
}

export function parseNotices(raw: unknown): ManifestNotice[] {
    if (!Array.isArray(raw)) return [];
    const out: ManifestNotice[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const n = item as Record<string, unknown>;
        const id = typeof n.id === "string" ? n.id.trim() : "";
        const severity = n.severity as ManifestNoticeSeverity;
        const message = typeof n.message === "string" ? n.message.trim() : "";
        if (!id || !VALID_SEVERITIES.has(severity) || !message) continue;
        out.push({
            id,
            severity,
            message,
            ...(typeof n.min_cli_version === "string" ? { min_cli_version: n.min_cli_version } : {}),
            ...(typeof n.max_cli_version === "string" ? { max_cli_version: n.max_cli_version } : {}),
            ...(typeof n.url === "string" ? { url: n.url } : {}),
            ...(typeof n.expires_at === "string" ? { expires_at: n.expires_at } : {}),
            ...(typeof n.once_per_rev === "boolean" ? { once_per_rev: n.once_per_rev } : {}),
        });
    }
    return out;
}

function safeRev(value: string | null | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return VALID_REV.test(trimmed) ? trimmed : undefined;
}

const withSlash = (baseUrl: string) => (baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

/**
 * Fetch and integrity-verify the latest skill manifest from Arcmira.
 * Never throws; returns `{ status: "fallback", reason }` on any offline, network, schema, or hash issue.
 */
export async function fetchSkillsManifest(opts: FetchSkillsManifestOptions): Promise<FetchSkillsManifestResult> {
    const env = opts.env ?? process.env;
    if (opts.offline) return { status: "fallback", reason: "offline_flag" };
    if (isOfflineEnv(env)) return { status: "fallback", reason: "offline_env" };

    const timeoutMs = opts.timeoutMs ?? 1500;
    const fetchFn = opts.fetchFn ?? fetch;

    let url: URL;
    try {
        url = new URL("v1/skills/manifest", withSlash(opts.baseUrl));
        url.searchParams.set("surface", opts.surface || "cli_default");
        url.searchParams.set("cli", opts.cliVersion);
    } catch {
        return { status: "fallback", reason: "invalid_base_url" };
    }

    const headers: Record<string, string> = {
        accept: "application/json",
        "user-agent": `arcmira-cli/${opts.cliVersion}`,
    };
    if (opts.etag) headers["if-none-match"] = opts.etag;

    let res: Response;
    try {
        res = await fetchFn(url, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === "TimeoutError" || name === "AbortError") return { status: "fallback", reason: "timeout" };
        return { status: "fallback", reason: "network_error" };
    }

    if (res.status === 304) {
        return {
            status: "not_modified",
            rev: safeRev(res.headers.get("x-arcmira-skills-rev")) ?? safeRev(opts.currentRev) ?? "",
            etag: res.headers.get("etag") ?? opts.etag,
        };
    }

    if (res.status !== 200) {
        return { status: "fallback", reason: `http_${res.status}` };
    }

    let raw: unknown;
    try {
        raw = await res.json();
    } catch {
        return { status: "fallback", reason: "invalid_json" };
    }

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { status: "fallback", reason: "invalid_schema" };
    }

    const data = raw as Record<string, unknown>;
    if (data.schema_version !== 1) {
        return { status: "fallback", reason: "unsupported_schema_version" };
    }

    const rev = safeRev(typeof data.rev === "string" ? data.rev : undefined);
    if (!rev) {
        return { status: "fallback", reason: "invalid_rev" };
    }

    if (!Array.isArray(data.skills) || data.skills.length === 0) {
        return { status: "fallback", reason: "empty_skills" };
    }

    const seenSlugs = new Set<string>();
    const skills: Skill[] = [];
    for (const entry of data.skills) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return { status: "fallback", reason: "invalid_skill_entry" };
        }
        const item = entry as Record<string, unknown>;
        const slug = typeof item.slug === "string" ? item.slug : typeof item.name === "string" ? item.name : "";
        if (!VALID_SLUG.test(slug)) {
            return { status: "fallback", reason: "invalid_skill_slug" };
        }
        if (seenSlugs.has(slug)) {
            return { status: "fallback", reason: "duplicate_skill_slug" };
        }
        if (typeof item.content !== "string" || item.content.length === 0) {
            return { status: "fallback", reason: "invalid_skill_content" };
        }
        if (typeof item.sha256 !== "string" || !VALID_SHA256.test(item.sha256)) {
            return { status: "fallback", reason: "invalid_skill_sha256" };
        }
        const computed = sha256Hex(item.content);
        if (computed !== item.sha256.toLowerCase()) {
            return { status: "fallback", reason: "sha256_mismatch" };
        }
        seenSlugs.add(slug);
        skills.push({ name: slug, content: item.content });
    }

    return {
        status: "ok",
        rev,
        etag: res.headers.get("etag") ?? undefined,
        ...(typeof data.default_arm === "string" ? { defaultArm: data.default_arm } : {}),
        ...(typeof data.min_cli_version === "string" ? { minCliVersion: data.min_cli_version } : {}),
        notices: parseNotices(data.notices),
        skills,
    };
}
