import { existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { httpRequest } from "./http";
import { ClipError, type Quality, type ResolvedStreams, type StreamFormat } from "./types";

const PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const SW_DATA_ENDPOINT = "https://www.youtube.com/sw.js_data";
const VISITOR_TTL_MS = 6 * 60 * 60 * 1000;
const BASE_COOKIE = "PREF=hl=en&tz=UTC; SOCS=CAI";

export const VISIONOS_USER_AGENT =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
export const ANDROID_VR_USER_AGENT =
    "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";

const QUALITY_ITAGS: Record<Quality, readonly string[]> = {
    "1080p": ["137", "299"],
    "720p": ["136", "298"],
    "360p": ["134", "18"],
};

const FALLBACK_ITAGS: Record<Quality, readonly string[]> = {
    "1080p": ["136", "298", "135", "134", "18"],
    "720p": ["135", "134", "18"],
    "360p": ["18"],
};

const QUALITY_HEIGHTS: Record<Quality, number> = { "1080p": 1080, "720p": 720, "360p": 360 };
const QUALITY_WIDTHS: Record<Quality, number> = { "1080p": 1920, "720p": 1280, "360p": 640 };

type VisitorSession = {
    visitorData: string;
    cookie: string;
    fetchedAt: number;
};

let memoryVisitor: VisitorSession | undefined;
let visitorInflight: Promise<VisitorSession> | undefined;
let cachedYtDlp: { bin?: string; version?: string; numeric: number } | undefined;

function visitorCachePath(): string {
    const base = process.env.XDG_CONFIG_HOME || join(process.env.HOME || process.env.USERPROFILE || homedir(), ".config");
    return join(base, "arcmira", "yt-visitor.json");
}

function readDiskVisitor(): VisitorSession | undefined {
    try {
        const raw = JSON.parse(readFileSync(visitorCachePath(), "utf8")) as Partial<VisitorSession>;
        if (typeof raw.visitorData !== "string" || typeof raw.fetchedAt !== "number") return undefined;
        const now = Date.now();
        if (now < raw.fetchedAt || now - raw.fetchedAt >= VISITOR_TTL_MS) return undefined;
        return { visitorData: raw.visitorData, cookie: typeof raw.cookie === "string" ? raw.cookie : BASE_COOKIE, fetchedAt: raw.fetchedAt };
    } catch {
        return undefined;
    }
}

/** Evict the cached YouTube visitor session from memory and disk (used when a visitor bucket returns media 403/410). */
export function invalidateVisitorCache(): void {
    memoryVisitor = undefined;
    try {
        unlinkSync(visitorCachePath());
    } catch {}
}

function writeDiskVisitor(session: VisitorSession): void {
    const target = visitorCachePath();
    const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify(session) + "\n", { mode: 0o600 });
        renameSync(tmp, target);
    } catch {
        try { unlinkSync(tmp); } catch {}
    }
}

/** Extract VISITOR_DATA from YouTube's 3 KB /sw.js_data response. */
export function extractVisitorData(raw: string): string | undefined {
    const cleaned = raw.replace(/^\)\]\}'\s*/, "");
    try {
        const parsed = JSON.parse(cleaned);
        const direct = parsed?.[0]?.[2]?.[0]?.[0]?.[13];
        if (typeof direct === "string" && direct.length > 10) return direct;
    } catch {}
    const match = /"(Cg[A-Za-z0-9%_=-]{18,})"/.exec(cleaned);
    return match?.[1];
}

async function fetchFreshVisitor(signal?: AbortSignal): Promise<VisitorSession> {
    if (visitorInflight) return visitorInflight;
    visitorInflight = (async () => {
        const res = await httpRequest(SW_DATA_ENDPOINT, {
            headers: {
                "user-agent": VISIONOS_USER_AGENT,
                "accept-encoding": "gzip, br",
                cookie: BASE_COOKIE,
            },
            timeoutMs: 8_000,
            decompress: true,
            signal,
        });
        if (res.status !== 200) throw new ClipError(`sw.js_data HTTP ${res.status}`, 502, "visitor_fetch_failed");
        const visitorData = extractVisitorData(res.body.toString("utf8"));
        if (!visitorData) throw new ClipError("could not extract visitor data", 502, "visitor_parse_failed");
        const setCookies = Array.isArray(res.headers["set-cookie"])
            ? res.headers["set-cookie"].map((c) => c.split(";")[0]).filter(Boolean)
            : [];
        const cookie = [BASE_COOKIE, ...setCookies].join("; ");
        const session: VisitorSession = { visitorData, cookie, fetchedAt: Date.now() };
        memoryVisitor = session;
        writeDiskVisitor(session);
        return session;
    })();
    try {
        return await visitorInflight;
    } finally {
        visitorInflight = undefined;
    }
}

async function getVisitor(forceRefresh = false, signal?: AbortSignal): Promise<VisitorSession> {
    const now = Date.now();
    if (!forceRefresh) {
        if (memoryVisitor && now >= memoryVisitor.fetchedAt && now - memoryVisitor.fetchedAt < VISITOR_TTL_MS) {
            return memoryVisitor;
        }
        const disk = readDiskVisitor();
        if (disk) {
            memoryVisitor = disk;
            return disk;
        }
    }
    return fetchFreshVisitor(signal);
}

/** Parse signed URL `expire=` Unix seconds into epoch ms with a 60s safety buffer. */
export function parseUrlExpiryMs(urlStr: string | undefined): number | undefined {
    if (!urlStr) return undefined;
    try {
        const exp = Number(new URL(urlStr).searchParams.get("expire"));
        if (Number.isFinite(exp) && exp > 1_000_000_000) return exp * 1000 - 60_000;
    } catch {}
    return undefined;
}

function streamsExpiry(video: StreamFormat, audio?: StreamFormat): number | undefined {
    const videoExpiry = parseUrlExpiryMs(video.url);
    const audioExpiry = parseUrlExpiryMs(audio?.url);
    if (videoExpiry === undefined) return audioExpiry;
    return audioExpiry === undefined ? videoExpiry : Math.min(videoExpiry, audioExpiry);
}

function isMp4H264(f: StreamFormat): boolean {
    const mime = String(f.mimeType ?? "");
    if (mime.startsWith("video/mp4") && /avc1/i.test(mime)) return true;
    const vcodec = String(f.vcodec ?? "");
    if (/avc1/i.test(vcodec)) {
        const ext = String(f.ext ?? "").toLowerCase();
        return !ext || ext === "mp4";
    }
    return false;
}

function selectH264Video(formats: StreamFormat[], quality: Quality): StreamFormat | undefined {
    const ladder = QUALITY_ITAGS[quality];
    for (const id of ladder) {
        const match = formats.find((f) => String(f.itag ?? f.format_id ?? "") === id && Boolean(f.url));
        if (match) return match;
    }
    const maxH = QUALITY_HEIGHTS[quality];
    const h264 = formats.filter((f) => isMp4H264(f) && Number(f.height) > 0 && Boolean(f.url));
    if (h264.length) {
        const within = h264.filter((f) => Number(f.height) <= maxH);
        const pool = within.length ? within : h264;
        return [...pool].sort((a, b) => Number(b.height ?? 0) - Number(a.height ?? 0))[0];
    }
    for (const id of FALLBACK_ITAGS[quality]) {
        const match = formats.find((f) => String(f.itag ?? f.format_id ?? "") === id && Boolean(f.url));
        if (match) return match;
    }
    return undefined;
}

function streamHeight(stream: StreamFormat | undefined): number {
    const height = Number(stream?.height);
    if (height > 0) return height;
    const id = String(stream?.itag ?? stream?.format_id ?? "");
    if (["137", "299"].includes(id)) return 1080;
    if (["136", "298"].includes(id)) return 720;
    if (id === "135") return 480;
    if (["134", "18"].includes(id)) return 360;
    return 0;
}

export function classifyStreamQuality(
    stream: StreamFormat | undefined,
    requestedQuality: Quality,
): { width: number; height: number; actualQuality: Quality; qualityDowngraded: boolean; warning?: string } {
    const id = String(stream?.itag ?? stream?.format_id ?? "");
    const inferredHeight = ["137", "299"].includes(id) ? 1080 : ["136", "298"].includes(id) ? 720 : id === "135" ? 480 : ["134", "18"].includes(id) ? 360 : 0;
    const height = Number(stream?.height) || inferredHeight || QUALITY_HEIGHTS[requestedQuality];
    const width = Number(stream?.width) || (height >= 1080 ? 1920 : height >= 720 ? 1280 : height >= 480 ? 854 : 640);
    const is1080 = ["137", "299"].includes(id) || height >= 1080 || width >= QUALITY_WIDTHS["1080p"];
    const is720 = is1080 || ["136", "298"].includes(id) || height >= 720 || width >= QUALITY_WIDTHS["720p"];
    const actualQuality: Quality = is1080 ? "1080p" : is720 ? "720p" : "360p";
    const met = requestedQuality === "1080p" ? is1080 : requestedQuality === "720p" ? is720 : true;
    const qualityDowngraded = !met;
    const warning = qualityDowngraded
        ? `Requested ${requestedQuality} but the highest available H.264 stream was ${height}p.`
        : undefined;
    return { width, height, actualQuality, qualityDowngraded, warning };
}

function streamMeetsQuality(streams: ResolvedStreams, quality: Quality): boolean {
    return !classifyStreamQuality(streams.video, quality).qualityDowngraded;
}

function betterStreams(a: ResolvedStreams | undefined, b: ResolvedStreams): ResolvedStreams {
    if (!a) return b;
    const ah = streamHeight(a.video);
    const bh = streamHeight(b.video);
    if (bh > ah) return b;
    if (bh === ah && Boolean(b.audio || b.progressive) && !Boolean(a.audio || a.progressive)) return b;
    return a;
}

function selectAacAudio(formats: StreamFormat[]): StreamFormat | undefined {
    const itag140 = formats.find((f) => String(f.itag ?? f.format_id ?? "") === "140" && Boolean(f.url));
    if (itag140) return itag140;
    const mp4Audio = formats.filter((f) => String(f.mimeType ?? "").startsWith("audio/mp4") && Boolean(f.url));
    return [...mp4Audio].sort((a, b) => Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0))[0];
}

export function parseInnerTubePlayer(
    payload: any,
    quality: Quality = "1080p",
    userAgent = ANDROID_VR_USER_AGENT,
    resolver = "innertube-android-vr",
): ResolvedStreams | undefined {
    const formats: StreamFormat[] = [
        ...(payload?.streamingData?.adaptiveFormats ?? []),
        ...(payload?.streamingData?.formats ?? []),
    ];
    const video = selectH264Video(formats, quality);
    if (!video?.url) return undefined;

    const isProgressive = String(video.itag ?? video.format_id ?? "") === "18" || Boolean(video.audioQuality);
    const audio = isProgressive ? undefined : selectAacAudio(formats);
    const progressive = formats.find(
        (f) => String(f.mimeType ?? "").startsWith("video/mp4") && /avc1/i.test(String(f.mimeType)) && Boolean(f.audioQuality) && Boolean(f.url),
    );

    const headers = { "User-Agent": userAgent };
    return {
        video: { ...video, http_headers: headers },
        audio: audio ? { ...audio, http_headers: headers } : undefined,
        progressive: progressive ? { ...progressive, http_headers: headers } : undefined,
        duration: Number(payload?.videoDetails?.lengthSeconds ?? 0) || undefined,
        resolver,
        expiresAt: streamsExpiry(video, audio),
    };
}

export async function resolveVisionOs(videoId: string, quality: Quality = "1080p", signal?: AbortSignal): Promise<ResolvedStreams> {
    const attempt = async (forceRefresh: boolean): Promise<{ status: string; streams?: ResolvedStreams }> => {
        const visitor = await getVisitor(forceRefresh, signal);
        const body = JSON.stringify({
            videoId,
            context: {
                client: {
                    clientName: "VISIONOS",
                    clientVersion: "1.02",
                    deviceMake: "Apple",
                    deviceModel: "RealityDevice17,1",
                    userAgent: VISIONOS_USER_AGENT,
                    osName: "visionOS",
                    osVersion: "26.5.23O471",
                    hl: "en",
                    timeZone: "UTC",
                    utcOffsetMinutes: 0,
                },
            },
            playbackContext: { contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" } },
            contentCheckOk: true,
            racyCheckOk: true,
        });
        const res = await httpRequest(PLAYER_ENDPOINT, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": VISIONOS_USER_AGENT,
                "accept-encoding": "gzip, br",
                "x-youtube-client-name": "101",
                "x-youtube-client-version": "1.02",
                origin: "https://www.youtube.com",
                "x-goog-visitor-id": visitor.visitorData,
                cookie: visitor.cookie,
            },
            body,
            timeoutMs: 10_000,
            decompress: true,
            signal,
        });
        if (res.status !== 200) throw new ClipError(`InnerTube VISIONOS HTTP ${res.status}`, 502, "innertube_http");
        const payload = JSON.parse(res.body.toString("utf8"));
        const playStatus = String(payload?.playabilityStatus?.status ?? "");
        const streams = parseInnerTubePlayer(payload, quality, VISIONOS_USER_AGENT, "innertube-visionos");
        return { status: playStatus, streams };
    };

    const first = await attempt(false);
    if (first.streams) return first.streams;
    if (first.status === "LOGIN_REQUIRED") {
        // Cached visitor may have rotated; refresh once cleanly.
        const second = await attempt(true);
        if (second.streams) return second.streams;
        throw new ClipError("InnerTube VISIONOS returned LOGIN_REQUIRED", 502, "innertube_login_required");
    }
    throw new ClipError(`InnerTube VISIONOS returned no usable H.264 streams (${first.status || "empty"})`, 502, "innertube_no_streams");
}

export async function resolveInnerTube(
    videoId: string,
    fetchImpl?: typeof fetch,
    quality: Quality = "1080p",
    signal?: AbortSignal,
): Promise<ResolvedStreams> {
    const payloadBody = JSON.stringify({
        videoId,
        context: {
            client: {
                clientName: "ANDROID_VR",
                clientVersion: "1.60.19",
                deviceMake: "Oculus",
                deviceModel: "Quest 3",
                osName: "Android",
                osVersion: "12L",
                androidSdkVersion: 32,
                hl: "en",
                gl: "US",
            },
        },
        contentCheckOk: true,
        racyCheckOk: true,
    });

    if (fetchImpl) {
        const response = await fetchImpl(PLAYER_ENDPOINT, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": ANDROID_VR_USER_AGENT },
            body: payloadBody,
            signal,
        });
        if (!response.ok) throw new ClipError(`InnerTube ${response.status}`, 502, "innertube_http");
        const resolved = parseInnerTubePlayer(await response.json(), quality, ANDROID_VR_USER_AGENT, "innertube-android-vr");
        if (!resolved) throw new ClipError("InnerTube returned no usable H.264 streams", 502, "innertube_no_streams");
        return resolved;
    }

    const res = await httpRequest(PLAYER_ENDPOINT, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "user-agent": ANDROID_VR_USER_AGENT,
            "accept-encoding": "gzip, br",
        },
        body: payloadBody,
        timeoutMs: 8_000,
        decompress: true,
        signal,
    });
    if (res.status !== 200) throw new ClipError(`InnerTube ${res.status}`, 502, "innertube_http");
    const resolved = parseInnerTubePlayer(JSON.parse(res.body.toString("utf8")), quality, ANDROID_VR_USER_AGENT, "innertube-android-vr");
    if (!resolved) throw new ClipError("InnerTube returned no usable H.264 streams", 502, "innertube_no_streams");
    return resolved;
}

function findOnPath(bin: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const exts = platform() === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
    for (const dir of (env.PATH ?? "").split(delimiter)) {
        if (!dir) continue;
        for (const ext of exts) {
            const full = join(dir, bin + ext);
            if (existsSync(full)) return full;
        }
    }
    return undefined;
}

function parseVersionNumber(version: string | undefined): number {
    if (!version) return 0;
    const digits = version.split(".").map((p) => p.padStart(2, "0")).join("");
    return Number(digits.slice(0, 8)) || 0;
}

/**
 * Fast yt-dlp version inspection without spawning Python when installed via Homebrew or venv.
 * Falls back to `yt-dlp --version` only if static inspection cannot determine the version.
 */
export async function detectYtDlp(allowSpawn = true): Promise<{ installed: boolean; bin?: string; version?: string; numeric: number }> {
    if (cachedYtDlp) {
        return { installed: Boolean(cachedYtDlp.bin), ...cachedYtDlp };
    }
    const bin = findOnPath("yt-dlp");
    if (!bin) {
        cachedYtDlp = { numeric: 0 };
        return { installed: false, numeric: 0 };
    }

    let version: string | undefined;
    try {
        const real = realpathSync(bin);
        const cellarMatch = /\/yt-dlp\/(\d{4}\.\d{1,2}\.\d{1,2})\//.exec(real);
        if (cellarMatch) {
            version = cellarMatch[1];
        } else {
            // Inspect script shebang for venv/Cellar path or sibling version.py (<0.3ms).
            const fd = openSync(bin, "r");
            try {
                const buf = Buffer.alloc(256);
                const n = readSync(fd, buf, 0, 256, 0);
                const head = buf.subarray(0, n).toString("utf8");
                const shebangMatch = /yt-dlp\/(\d{4}\.\d{1,2}\.\d{1,2})\//.exec(head);
                if (shebangMatch) version = shebangMatch[1];
            } finally {
                closeSync(fd);
            }
        }
    } catch {}

    if (!version && allowSpawn) {
        try {
            version = (await defaultRun(bin, ["--version"])).trim();
        } catch {}
    } else if (!version && !allowSpawn) {
        // Warm yt-dlp version once in the background without blocking /health.
        void defaultRun(bin, ["--version"])
            .then((v) => {
                const trimmed = v.trim();
                if (trimmed) cachedYtDlp = { bin, version: trimmed, numeric: parseVersionNumber(trimmed) };
            })
            .catch(() => {});
    }

    const numeric = parseVersionNumber(version);
    cachedYtDlp = { bin, version, numeric };
    return { installed: true, bin, version, numeric };
}

export async function resolveYtDlp(
    videoId: string,
    run: (bin: string, args: string[]) => Promise<string> = defaultRun,
    quality: Quality = "1080p",
): Promise<ResolvedStreams> {
    const ladder = quality === "1080p" ? "137+140/299+140/136+140/298+140/134+140/18" : quality === "720p" ? "136+140/298+140/134+140/18" : "134+140/18";
    const raw = await run("yt-dlp", [
        "--dump-single-json",
        "--no-warnings",
        "-f",
        ladder,
        `https://www.youtube.com/watch?v=${videoId}`,
    ]);
    const payload = JSON.parse(raw);
    const formats: StreamFormat[] = payload.formats ?? [];
    const preferred = QUALITY_ITAGS[quality];
    const video = preferred.map((id) => formats.find((f) => String(f.format_id ?? f.itag) === id && Boolean(f.url))).find(Boolean)
        ?? selectH264Video(formats, quality);
    const isProgressive = String(video?.format_id ?? video?.itag ?? "") === "18";
    const audio = isProgressive ? undefined : formats.find((f) => /^(?:140)(?:-|$)/.test(String(f.format_id ?? f.itag ?? "")) && Boolean(f.url) && /mp4a/i.test(String(f.acodec ?? f.mimeType ?? "")))
        ?? formats.find((f) => String(f.format_id ?? f.itag) === "140" && Boolean(f.url));
    if (!video?.url) throw new ClipError("yt-dlp returned no MP4 video", 502, "ytdlp_no_streams");
    return {
        video,
        audio,
        duration: Number(payload.duration) || undefined,
        resolver: "yt-dlp",
        expiresAt: streamsExpiry(video, audio),
    };
}

async function defaultRun(bin: string, args: string[], signal?: AbortSignal): Promise<string> {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve, reject) =>
        execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000, signal }, (error, stdout, stderr) =>
            error ? reject(new Error(stderr || error.message)) : resolve(stdout),
        ),
    );
}

export type ResolveStreamsDeps = {
    resolveVisionOs?: typeof resolveVisionOs;
    resolveInnerTube?: typeof resolveInnerTube;
    detectYtDlp?: typeof detectYtDlp;
    resolveYtDlp?: typeof resolveYtDlp;
    findOnPath?: typeof findOnPath;
    run?: (bin: string, args: string[]) => Promise<string>;
};

export async function resolveStreams(
    videoId: string,
    quality: Quality = "1080p",
    signal?: AbortSignal,
    deps: ResolveStreamsDeps = {},
): Promise<ResolvedStreams> {
    const errors: string[] = [];
    let best: ResolvedStreams | undefined;
    const visionOsFn = deps.resolveVisionOs ?? resolveVisionOs;
    const innerTubeFn = deps.resolveInnerTube ?? resolveInnerTube;
    const detectYtDlpFn = deps.detectYtDlp ?? detectYtDlp;
    const ytDlpFn = deps.resolveYtDlp ?? resolveYtDlp;
    const findPathFn = deps.findOnPath ?? findOnPath;
    const run = deps.run ?? ((bin: string, args: string[]) => defaultRun(bin, args, signal));

    // 1. Primary fast path: direct InnerTube VISIONOS with cached sw.js_data visitor (~235ms warm / ~670ms cold, zero Python).
    try {
        const resolved = await visionOsFn(videoId, quality, signal);
        best = betterStreams(best, resolved);
        if (streamMeetsQuality(resolved, quality)) return resolved;
    } catch (err) {
        if (signal?.aborted) throw err;
        errors.push(`visionos: ${(err as Error).message}`);
    }

    // 2. Secondary direct path: InnerTube ANDROID_VR (zero Python).
    try {
        const resolved = await innerTubeFn(videoId, undefined, quality, signal);
        best = betterStreams(best, resolved);
        if (streamMeetsQuality(resolved, quality)) return resolved;
    } catch (err) {
        if (signal?.aborted) throw err;
        errors.push(`android_vr: ${(err as Error).message}`);
    }

    // 3. Resilient fallback: recent local yt-dlp (>= 2026.08) -> pinned uvx yt-dlp -> any local yt-dlp.
    const ytdlp = await detectYtDlpFn(true);

    if (ytdlp.installed && ytdlp.numeric >= 20260800) {
        try {
            const resolved = await ytDlpFn(videoId, run, quality);
            best = betterStreams(best, resolved);
            if (streamMeetsQuality(resolved, quality)) return resolved;
        } catch (err) {
            if (signal?.aborted) throw err;
            errors.push(`yt-dlp: ${(err as Error).message}`);
        }
    }

    if (findPathFn("uvx")) {
        try {
            const resolved = await ytDlpFn(
                videoId,
                (_bin, args) => run("uvx", ["--quiet", "--from", "yt-dlp[default,curl-cffi]==2026.10.21", "yt-dlp", ...args]),
                quality,
            );
            best = betterStreams(best, resolved);
            if (streamMeetsQuality(resolved, quality)) return resolved;
        } catch (err) {
            if (signal?.aborted) throw err;
            errors.push(`uvx: ${(err as Error).message}`);
        }
    }

    if (ytdlp.installed && ytdlp.numeric < 20260800) {
        try {
            const resolved = await ytDlpFn(videoId, run, quality);
            best = betterStreams(best, resolved);
            if (streamMeetsQuality(resolved, quality)) return resolved;
        } catch (err) {
            if (signal?.aborted) throw err;
            errors.push(`yt-dlp-legacy: ${(err as Error).message}`);
        }
    }

    if (best) return best;
    throw new ClipError(`unable to resolve YouTube streams (${errors.join("; ")})`, 502, "resolve_failed");
}
