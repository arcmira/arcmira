import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasFfmpeg, makeClip, prewarm } from "./engine";
import { normalizeWindow, parseQuality, parseTimestamp, parseVideoId } from "./parse";
import { detectYtDlp } from "./resolver";
import { ClipError } from "./types";

export const CLIP_VERSION = "1.1.0";

let cachedCliVersion: string | undefined;
function getCliVersion(): string {
    if (cachedCliVersion === undefined) {
        try {
            const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "package.json"), "utf8")) as { version?: unknown };
            cachedCliVersion = typeof pkg.version === "string" ? pkg.version : "0.0.0";
        } catch {
            cachedCliVersion = "0.0.0";
        }
    }
    return cachedCliVersion;
}

function readSkillsRevSync(): string | null {
    try {
        const home = process.env.HOME || process.env.USERPROFILE || homedir();
        const lockPath = join(process.env.AGENTS_HOME || join(home, ".agents"), ".arcmira-skill-lock.json");
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { manifestRev?: unknown };
        return typeof parsed.manifestRev === "string" && parsed.manifestRev.length > 0 ? parsed.manifestRev : null;
    } catch {
        return null;
    }
}
export const ALLOWED_ORIGIN =
    /^(https:\/\/(?:arcmira\.com|www\.arcmira\.com|preview\.arcmira\.com)|https:\/\/[^/]+\.arcmira\.workers\.dev|http:\/\/(?:localhost|127\.0\.0\.1):\d+)$/;

export function applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = String(req.headers.origin ?? "");
    res.setHeader("Vary", "Origin");
    if (ALLOWED_ORIGIN.test(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
    }
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range, If-None-Match, X-Requested-With");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Length, Content-Range, Accept-Ranges, ETag, X-Clip-Window-Start, X-Clip-Window-End, X-Clip-Video-Duration, X-Clip-Duration, X-Clip-Quality, X-Clip-Requested-Quality, X-Clip-Actual-Quality, X-Clip-Quality-Downgraded, X-Clip-Warning, X-Clip-Itag, X-Clip-Engine, X-Clip-Cache",
    );
}

export type ParsedRange =
    | { kind: "none" }
    | { kind: "ok"; start: number; end: number }
    | { kind: "unsatisfiable" };

/** Spec-compliant RFC 9110 single-range byte parser supporting open, bounded, and suffix ranges. */
export function parseByteRange(header: string | undefined, total: number): ParsedRange {
    if (!header) return { kind: "none" };
    const trimmed = header.trim();
    if (!trimmed.startsWith("bytes=") || trimmed.includes(",")) return { kind: "unsatisfiable" };
    const spec = trimmed.slice(6).trim();
    const dash = spec.indexOf("-");
    if (dash < 0) return { kind: "unsatisfiable" };
    const left = spec.slice(0, dash).trim();
    const right = spec.slice(dash + 1).trim();
    if (total <= 0) return { kind: "unsatisfiable" };

    if (left === "" && right === "") return { kind: "unsatisfiable" };
    if (left === "") {
        if (!/^\d+$/.test(right)) return { kind: "unsatisfiable" };
        const suffix = Number(right);
        if (suffix <= 0) return { kind: "unsatisfiable" };
        const start = Math.max(0, total - suffix);
        return { kind: "ok", start, end: total - 1 };
    }
    if (!/^\d+$/.test(left)) return { kind: "unsatisfiable" };
    const start = Number(left);
    if (start >= total) return { kind: "unsatisfiable" };

    if (right === "") {
        return { kind: "ok", start, end: total - 1 };
    }
    if (!/^\d+$/.test(right)) return { kind: "unsatisfiable" };
    const end = Math.min(Number(right), total - 1);
    if (end < start) return { kind: "unsatisfiable" };
    return { kind: "ok", start, end };
}

export function createClipServer(port = 47891, host = "127.0.0.1") {
    const server = createServer(async (req, res) => {
        applyCors(req, res);
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            return res.end();
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { "content-type": "application/json", allow: "GET, HEAD, OPTIONS" });
            return res.end(JSON.stringify({ error: "method not allowed" }));
        }

        const origin = req.headers.origin;
        if (origin && !ALLOWED_ORIGIN.test(String(origin))) {
            res.writeHead(403, { "content-type": "application/json" });
            return res.end(JSON.stringify({ error: "origin not allowed" }));
        }

        const url = new URL(req.url ?? "/", `http://${host}:${port}`);
        const isHead = req.method === "HEAD";

        try {
            if (url.pathname === "/health") {
                const [healthy, ytdlp] = await Promise.all([hasFfmpeg(), detectYtDlp(false)]);
                const address = server.address();
                const actualPort = address && typeof address === "object" ? address.port : port;
                const payload = JSON.stringify({
                    ok: true,
                    engine: "arcmira-clipd",
                    version: CLIP_VERSION,
                    cliVersion: getCliVersion(),
                    skillsRev: readSkillsRevSync(),
                    port: actualPort,
                    hasFfmpeg: healthy,
                    resolver: "innertube-visionos+android-vr+yt-dlp",
                    ytdlpVersion: ytdlp.version ?? null,
                    qualities: ["1080p", "720p", "360p"],
                });
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
                return res.end(isHead ? undefined : payload);
            }

            if (url.pathname === "/prewarm") {
                const videoId = parseVideoId(url.searchParams.get("v") ?? "");
                const start = parseTimestamp(url.searchParams.get("start") ?? "0");
                const end = parseTimestamp(url.searchParams.get("end") ?? "0");
                const quality = parseQuality(url.searchParams.get("quality") ?? undefined);
                const win = normalizeWindow(start, end, 180);
                void prewarm({ videoId, start: win.start, end: win.end, quality, mode: "window" });
                const payload = JSON.stringify({ ok: true, videoId, start: win.start, end: win.end, quality, status: "prewarming" });
                res.writeHead(202, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
                return res.end(isHead ? undefined : payload);
            }

            if (url.pathname !== "/clip-window") {
                res.writeHead(404, { "content-type": "application/json" });
                return res.end(isHead ? undefined : JSON.stringify({ error: "not found" }));
            }

            const videoId = parseVideoId(url.searchParams.get("v") ?? "");
            const start = parseTimestamp(url.searchParams.get("start") ?? "0");
            const end = parseTimestamp(url.searchParams.get("end") ?? "0");
            const quality = parseQuality(url.searchParams.get("quality") ?? undefined);
            const win = normalizeWindow(start, end, 180);

            const ac = new AbortController();
            res.on("close", () => {
                if (!res.writableEnded) ac.abort(new Error("client disconnected"));
            });

            const clip = await makeClip({ videoId, start: win.start, end: win.end, quality, mode: "window", signal: ac.signal });
            if (ac.signal.aborted) return;

            const total = clip.data.byteLength;
            const etag = `"${videoId}-${clip.itag}-${clip.actualStart.toFixed(2)}-${clip.actualEnd.toFixed(2)}-${total}"`;
            const headers: Record<string, string> = {
                "content-type": "video/mp4",
                "content-length": String(total),
                "accept-ranges": "bytes",
                "cache-control": "private, max-age=600",
                etag,
                "X-Clip-Window-Start": String(clip.actualStart),
                "X-Clip-Window-End": String(clip.actualEnd),
                "X-Clip-Video-Duration": String(clip.videoDuration ?? clip.duration),
                "X-Clip-Duration": String(Number(clip.duration.toFixed(3))),
                "X-Clip-Quality": clip.quality,
                "X-Clip-Requested-Quality": clip.requestedQuality ?? clip.quality,
                "X-Clip-Actual-Quality": clip.actualQuality ?? clip.quality,
                ...(clip.qualityDowngraded ? { "X-Clip-Quality-Downgraded": "true", "X-Clip-Warning": clip.warning ?? "" } : {}),
                "X-Clip-Itag": clip.itag,
                "X-Clip-Engine": "arcmira-clipd",
                "X-Clip-Cache": clip.cache,
            };

            if (!req.headers.range && req.headers["if-none-match"] === etag) {
                res.writeHead(304, headers);
                return res.end();
            }

            const range = parseByteRange(req.headers.range, total);
            if (range.kind === "unsatisfiable") {
                res.writeHead(416, { ...headers, "content-range": `bytes */${total}`, "content-length": "0" });
                return res.end();
            }
            if (range.kind === "ok") {
                const length = range.end - range.start + 1;
                headers["content-range"] = `bytes ${range.start}-${range.end}/${total}`;
                headers["content-length"] = String(length);
                res.writeHead(206, headers);
                return res.end(isHead ? undefined : clip.data.subarray(range.start, range.end + 1));
            }

            res.writeHead(200, headers);
            return res.end(isHead ? undefined : clip.data);
        } catch (error) {
            if (res.headersSent || res.destroyed) return;
            const status = error instanceof ClipError ? error.statusCode : 500;
            const payload = JSON.stringify({ error: (error as Error).message });
            res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
            return res.end(isHead ? undefined : payload);
        }
    });

    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
    return server;
}
