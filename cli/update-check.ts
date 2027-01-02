/**
 * At most one registry read a day: is there a newer arcmira on npm? The answer is cached in the config directory, so every
 * other run reads a file. Never throws and never delays a command by more than the timeout.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseNotices, type ManifestNotice } from "./skills-sync";

export const REGISTRY_URL = "https://registry.npmjs.org/arcmira/latest";
const DAY_MS = 24 * 60 * 60 * 1000;

type Cache = { checked_at: number; latest: string };
type NoticeCache = { rev?: string; notices: ManifestNotice[]; seen: string[]; updated_at: number };

function writeAtomic(filePath: string, content: string): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
        writeFileSync(tmp, content, { mode: 0o600 });
        renameSync(tmp, filePath);
    } catch (error) {
        try { unlinkSync(tmp); } catch {}
        throw error;
    }
}

/** Numeric x.y.z comparison; returns -1, 0, or 1, or undefined for prerelease/malformed versions. */
export function compareSemver(a: string, b: string): number | undefined {
    const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : undefined);
    const [pa, pb] = [parse(a), parse(b)];
    if (!pa || !pb) return undefined;
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    return 0;
}

/** Numeric x.y.z comparison; a prerelease or malformed version never counts as newer. */
export function newer(latest: string, current: string): boolean {
    return (compareSemver(latest, current) ?? 0) > 0;
}

function readCache(path: string): Cache | undefined {
    try {
        const value = JSON.parse(readFileSync(path, "utf8"));
        return typeof value.checked_at === "number" && typeof value.latest === "string" ? value : undefined;
    } catch {
        return undefined;
    }
}

const pendingChecks = new Map<string, Promise<string | undefined>>();

/** The latest published version, from the cache when it is under a day old, else from the registry. */
export async function latestVersion(configDir: string, now = Date.now(), fetcher: typeof fetch = fetch, timeoutMs = 1500): Promise<string | undefined> {
    const path = join(configDir, "update-check.json");
    const cached = existsSync(path) ? readCache(path) : undefined;
    if (cached && now >= cached.checked_at && now - cached.checked_at < DAY_MS) return cached.latest || undefined;
    const pending = pendingChecks.get(path);
    if (pending) return pending;
    const check = refreshVersion(path, now, fetcher, timeoutMs, cached);
    pendingChecks.set(path, check);
    try {
        return await check;
    } finally {
        pendingChecks.delete(path);
    }
}

async function refreshVersion(path: string, now: number, fetcher: typeof fetch, timeoutMs: number, cached?: Cache): Promise<string | undefined> {
    let latest: string | undefined;
    try {
        const res = await fetcher(REGISTRY_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
        const version = res.ok ? ((await res.json()) as { version?: unknown }).version : undefined;
        if (typeof version === "string" && version) latest = version;
    } catch {}
    // A different invocation may have refreshed the file during the request.
    // Ignore an unchanged future timestamp after a clock rollback, and do not let a failing peer's
    // stale carryover discard a fresh version we just fetched.
    const current = readCache(path);
    const peerUpdated = current && current.checked_at >= now && (current.checked_at !== cached?.checked_at || current.latest !== cached.latest);
    if (peerUpdated) {
        const peerHasFreshVersion = Boolean(current.latest) && current.latest !== (cached?.latest ?? "");
        if (!latest || peerHasFreshVersion) return current.latest || undefined;
    }
    const checkedAt = peerUpdated ? Math.max(now, current.checked_at) : now;
    // A failed read is cached too, so an offline machine waits once a day, not on every command.
    try {
        writeAtomic(path, JSON.stringify({ checked_at: checkedAt, latest: latest ?? cached?.latest ?? "" }) + "\n");
    } catch {}
    return (latest ?? cached?.latest) || undefined;
}

/** The one-line notice, or undefined when this CLI is current or the check is off (ARCMIRA_NO_UPDATE_CHECK, CI). */
export async function updateNotice(configDir: string, current: string, env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): Promise<string | undefined> {
    if (env.ARCMIRA_NO_UPDATE_CHECK || env.CI) return undefined;
    const latest = await latestVersion(configDir, Date.now(), fetcher);
    if (!latest || !newer(latest, current)) return undefined;
    return `arcmira ${latest} is out (this is ${current}). Update: npm i -g arcmira@latest. The next run refreshes the skills setup installed.`;
}

function readNoticeCache(path: string): NoticeCache | undefined {
    try {
        const value = JSON.parse(readFileSync(path, "utf8")) as Partial<NoticeCache>;
        if (!value || !Array.isArray(value.notices) || !Array.isArray(value.seen)) return undefined;
        return {
            rev: typeof value.rev === "string" ? value.rev : undefined,
            notices: parseNotices(value.notices),
            seen: value.seen.filter((s): s is string => typeof s === "string"),
            updated_at: typeof value.updated_at === "number" ? value.updated_at : 0,
        };
    } catch {
        return undefined;
    }
}

/** Cache notices returned by the skills manifest while preserving previously displayed notice keys. */
export function saveManifestNotices(configDir: string, rev: string, notices: ManifestNotice[], now = Date.now()): void {
    const path = join(configDir, "skill-notices.json");
    const existing = existsSync(path) ? readNoticeCache(path) : undefined;
    const next: NoticeCache = {
        rev,
        notices,
        seen: existing?.seen ?? [],
        updated_at: now,
    };
    writeAtomic(path, JSON.stringify(next, null, 2) + "\n");
}

function formatManifestNotice(notice: ManifestNotice): string {
    const prefix = notice.severity === "deprecation" ? "Deprecation: " : notice.severity === "upgrade" ? "Update: " : "";
    const suffix = notice.url ? ` (${notice.url})` : "";
    return `[arcmira] ${prefix}${notice.message}${suffix}`;
}

function noticeApplies(notice: ManifestNotice, currentVersion: string, now: number): boolean {
    if (notice.expires_at) {
        const exp = Date.parse(notice.expires_at);
        if (Number.isNaN(exp) || now >= exp) return false;
    }
    if (notice.min_cli_version) {
        const cmp = compareSemver(currentVersion, notice.min_cli_version);
        if (cmp === undefined || cmp < 0) return false;
    }
    if (notice.max_cli_version) {
        const cmp = compareSemver(currentVersion, notice.max_cli_version);
        if (cmp === undefined || cmp > 0) return false;
    }
    return true;
}

/**
 * Return the next unseen manifest broadcast notice for interactive TTY stderr runs, marking it seen.
 * Never returns anything in `--json`, non-TTY, `CI`, or `ARCMIRA_NO_UPDATE_CHECK` environments.
 */
export function nextBroadcastNotice(
    configDir: string,
    currentVersion: string,
    env: NodeJS.ProcessEnv = process.env,
    options: { isTTY?: boolean; json?: boolean; now?: number } = {},
): string | undefined {
    const isTTY = options.isTTY ?? Boolean(process.stderr.isTTY);
    if (!isTTY || options.json || env.ARCMIRA_NO_UPDATE_CHECK || env.CI) return undefined;
    const path = join(configDir, "skill-notices.json");
    if (!existsSync(path)) return undefined;
    const cache = readNoticeCache(path);
    if (!cache || cache.notices.length === 0) return undefined;

    const now = options.now ?? Date.now();
    const seen = new Set(cache.seen);
    for (const notice of cache.notices) {
        if (!noticeApplies(notice, currentVersion, now)) continue;
        const dedupeKey = notice.once_per_rev && cache.rev ? `${notice.id}:${cache.rev}` : notice.id;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const boundedSeen = [...seen].slice(-200);
        try {
            writeAtomic(path, JSON.stringify({ ...cache, seen: boundedSeen }, null, 2) + "\n");
        } catch {}
        return formatManifestNotice(notice);
    }
    return undefined;
}
