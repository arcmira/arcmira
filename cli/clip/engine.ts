import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipStore, WindowCache, segmentKey, windowKey, type CachedClipEntry } from "./cache";
import { closeHttpPools, fetchByteRange, fetchSpansParallel, type SpanTask } from "./http";
import { parseQuality, parseVideoId, validateWindow } from "./parse";
import { ANDROID_VR_USER_AGENT, classifyStreamQuality, invalidateVisitorCache, resolveStreams } from "./resolver";
import { findInitAndSidxBounds, parseSidx, selectSidxWindow, type SidxReference, type SidxWindow } from "./sidx";
import { ClipError, type ClipMode, type ClipRequest, type ClipResult, type Quality, type ResolvedStreams, type StreamFormat } from "./types";

const MAX_SESSIONS = 32;
const SESSION_TTL_MS = 600_000;
const FFMPEG_TIMEOUT_MS = 60_000;

type Track = {
    format: StreamFormat;
    itag: string;
    headers: Record<string, string>;
    init: Buffer;
    refs: SidxReference[];
    duration: number;
    progressive?: boolean;
};

type Session = {
    videoId: string;
    quality: Quality;
    video: Track;
    audio?: Track;
    duration?: number;
    itag: string;
    resolver: string;
    expires: number;
};

type InflightSegment = {
    promise: Promise<Buffer>;
    prefetch: boolean;
    abort?: () => void;
};

export const store = new ClipStore(128 * 1024 * 1024, SESSION_TTL_MS);
/** Exported for backward compatibility with existing consumers/tests. */
export const cache = new WindowCache(128 * 1024 * 1024, SESSION_TTL_MS);

const sessions = new Map<string, Session>();
const sessionInflight = new Map<string, Promise<Session>>();
const clipInflight = new Map<string, Promise<ClipResult>>();
const segmentInflight = new Map<string, InflightSegment>();
const activeChildren = new Set<ChildProcess>();

let ffmpegAvailablePromise: Promise<boolean> | undefined;
let videoToolboxPromise: Promise<boolean> | undefined;
let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
const prefetchWaves = new Set<{ ac: AbortController; keys: Set<string> }>();
let stateEpoch = 0;

export function hasFfmpeg(forceRefresh = false): Promise<boolean> {
    if (!forceRefresh && ffmpegAvailablePromise) return ffmpegAvailablePromise;
    const p = new Promise<boolean>((resolve) => {
        const child = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
        child.on("error", () => resolve(false));
        child.on("exit", (code) => resolve(code === 0));
    });
    ffmpegAvailablePromise = p;
    return p;
}

function hasVideoToolbox(): Promise<boolean> {
    if (process.platform !== "darwin") return Promise.resolve(false);
    if (videoToolboxPromise) return videoToolboxPromise;
    videoToolboxPromise = new Promise<boolean>((resolve) => {
        const child = spawn("ffmpeg", ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
        child.on("error", () => resolve(false));
        child.on("exit", (code) => resolve(code === 0 && out.includes("h264_videotoolbox")));
    });
    return videoToolboxPromise;
}

export function cancelPrefetch(keepKeys?: Set<string>): void {
    if (prefetchTimer) {
        clearTimeout(prefetchTimer);
        prefetchTimer = undefined;
    }
    for (const wave of [...prefetchWaves]) {
        let overlaps = false;
        if (keepKeys) {
            for (const k of wave.keys) {
                if (keepKeys.has(k)) { overlaps = true; break; }
            }
        }
        if (!overlaps) {
            wave.ac.abort(new Error(keepKeys ? "prefetch preempted" : "prefetch cancelled"));
            prefetchWaves.delete(wave);
        }
    }
}

export function shutdownClipEngine(): void {
    cancelPrefetch();
    for (const child of activeChildren) {
        try { child.kill("SIGKILL"); } catch {}
    }
    activeChildren.clear();
    closeHttpPools();
}

export function clearClipState(): void {
    stateEpoch++;
    shutdownClipEngine();
    store.clear();
    cache.clear();
    sessions.clear();
    sessionInflight.clear();
    clipInflight.clear();
    segmentInflight.clear();
}

async function loadTrack(format: StreamFormat, duration: number, allowProgressive: boolean, signal?: AbortSignal): Promise<Track> {
    if (!format.url) throw new ClipError("stream has no direct URL", 502, "missing_stream_url");
    const headers = format.http_headers ?? { "User-Agent": ANDROID_VR_USER_AGENT };
    const itag = String(format.itag ?? format.format_id ?? "unknown");

    // Use exact indexRange from InnerTube when available (~15-27 KiB instead of speculative 256 KiB).
    const idxEnd = Number(format.indexRange?.end ?? 0);
    const initialEnd = Number.isFinite(idxEnd) && idxEnd > 0 && idxEnd <= 2 * 1024 * 1024 ? idxEnd : 262_143;
    let source = await fetchByteRange(format.url, 0, initialEnd, headers, signal);

    let bounds;
    try {
        bounds = findInitAndSidxBounds(source);
    } catch (err) {
        if (allowProgressive) {
            return { format, itag, headers, init: Buffer.alloc(0), refs: [], duration, progressive: true };
        }
        throw err;
    }

    if (!bounds.complete) {
        const neededEnd = Math.max(bounds.sidxEnd, bounds.firstSegmentOffset);
        if (neededEnd > source.byteLength) {
            const tail = await fetchByteRange(format.url, source.byteLength, neededEnd - 1, headers, signal);
            source = Buffer.concat([source, tail]);
            bounds = findInitAndSidxBounds(source);
        }
    }

    const refs = parseSidx(source);
    const initEnd = Math.min(source.byteLength, bounds.firstSegmentOffset);
    return { format, itag, headers, init: source.subarray(0, initEnd), refs, duration };
}

async function getSession(videoId: string, quality: Quality, forceRefresh = false, signal?: AbortSignal): Promise<Session> {
    const key = `${videoId}:${quality}`;
    if (!forceRefresh) {
        const existing = sessions.get(key);
        if (existing && existing.expires > Date.now()) {
            sessions.delete(key);
            sessions.set(key, existing);
            return existing;
        }
    } else {
        sessions.delete(key);
    }

    let promise = !forceRefresh ? sessionInflight.get(key) : undefined;
    if (!promise) {
        const epoch = stateEpoch;
        promise = (async () => {
            const streams: ResolvedStreams = await resolveStreams(videoId, quality, signal);
            const duration = streams.duration ?? 0;
            const [video, audio] = await Promise.all([
                loadTrack(streams.video, duration, !streams.audio, signal),
                streams.audio ? loadTrack(streams.audio, duration, false, signal) : Promise.resolve(undefined),
            ]);
            const resolvedDuration = duration || (video.refs.length ? video.refs[video.refs.length - 1].time + video.refs[video.refs.length - 1].duration : undefined);
            const expires = Math.min(Date.now() + SESSION_TTL_MS, streams.expiresAt ?? Date.now() + SESSION_TTL_MS);
            const session: Session = {
                videoId,
                quality,
                video,
                audio,
                duration: resolvedDuration,
                itag: `${video.itag}${audio ? `+${audio.itag}` : ""}`,
                resolver: streams.resolver,
                expires,
            };
            if (epoch === stateEpoch) {
                while (sessions.size >= MAX_SESSIONS) {
                    const oldest = sessions.keys().next().value;
                    if (oldest === undefined) break;
                    sessions.delete(oldest);
                }
                sessions.set(key, session);
            }
            return session;
        })();
        sessionInflight.set(key, promise);
    }

    try {
        return await promise;
    } finally {
        if (sessionInflight.get(key) === promise) sessionInflight.delete(key);
    }
}

type MissingGroup = {
    track: Track;
    refs: SidxReference[];
    indices: number[];
    span: SpanTask;
    targetArray: Buffer[];
    resolvers: Array<{ key: string; resolve: (buf: Buffer) => void; reject: (err: unknown) => void }>;
};

type AwaitItem = {
    targetArray: Buffer[];
    index: number;
    promise: Promise<Buffer>;
};

function planMissingSegments(
    videoId: string,
    track: Track,
    refs: SidxReference[],
    targetArray: Buffer[],
    isPrefetch: boolean,
    awaitItems: AwaitItem[],
): MissingGroup[] {
    const groups: MissingGroup[] = [];
    let current: MissingGroup | undefined;

    for (let i = 0; i < refs.length; i++) {
        const ref = refs[i];
        const key = segmentKey(videoId, track.itag, ref.offset);
        const hit = store.segments.get(key);
        if (hit) {
            targetArray[i] = hit;
            current = undefined;
            continue;
        }
        const inflight = segmentInflight.get(key);
        if (inflight) {
            awaitItems.push({ targetArray, index: i, promise: inflight.promise });
            current = undefined;
            continue;
        }

        let resFn!: (buf: Buffer) => void;
        let rejFn!: (err: unknown) => void;
        const segPromise = new Promise<Buffer>((res, rej) => { resFn = res; rejFn = rej; });
        // Prevent unhandled rejections if a prefetch caller aborts while nobody else awaits it.
        segPromise.catch(() => {});
        segmentInflight.set(key, { promise: segPromise, prefetch: isPrefetch });

        if (current && ref.offset === current.span.end + 1) {
            current.refs.push(ref);
            current.indices.push(i);
            current.span.end = ref.offset + ref.size - 1;
            current.resolvers.push({ key, resolve: resFn, reject: rejFn });
        } else {
            current = {
                track,
                refs: [ref],
                indices: [i],
                span: { url: track.format.url!, start: ref.offset, end: ref.offset + ref.size - 1, headers: track.headers },
                targetArray,
                resolvers: [{ key, resolve: resFn, reject: rejFn }],
            };
            groups.push(current);
        }
    }
    return groups;
}

/**
 * Fetch only cache-missing DASH segments for BOTH video and audio in one shared parallel pool,
 * coalescing with any already-in-flight prefetch segments and caching each segment individually.
 */
async function fetchTrackSegments(
    session: Session,
    videoRefs: SidxReference[],
    audioRefs: SidxReference[] | undefined,
    isPrefetch = false,
    signal?: AbortSignal,
): Promise<{ videoSegs: Buffer[]; audioSegs?: Buffer[] }> {
    const videoSegs = new Array<Buffer>(videoRefs.length);
    const audioSegs = session.audio && audioRefs ? new Array<Buffer>(audioRefs.length) : undefined;
    const awaitItems: AwaitItem[] = [];

    const groups: MissingGroup[] = [
        ...planMissingSegments(session.videoId, session.video, videoRefs, videoSegs, isPrefetch, awaitItems),
        ...(session.audio && audioRefs && audioSegs
            ? planMissingSegments(session.videoId, session.audio, audioRefs, audioSegs, isPrefetch, awaitItems)
            : []),
    ];

    const epoch = stateEpoch;
    const fetchPromise = (async () => {
        if (groups.length === 0) return;
        try {
            const fetched = await fetchSpansParallel(groups.map((g) => g.span), signal);
            const ttl = Math.max(30_000, Math.min(SESSION_TTL_MS, session.expires - Date.now()));
            for (let gi = 0; gi < groups.length; gi++) {
                const group = groups[gi];
                const raw = fetched[gi];
                let cursor = 0;
                for (let ri = 0; ri < group.refs.length; ri++) {
                    const ref = group.refs[ri];
                    const seg = raw.subarray(cursor, cursor + ref.size);
                    cursor += ref.size;
                    group.targetArray[group.indices[ri]] = seg;
                    const entry = group.resolvers[ri];
                    if (epoch === stateEpoch) {
                        store.segments.set(entry.key, seg, seg.byteLength, ttl);
                    }
                    segmentInflight.delete(entry.key);
                    entry.resolve(seg);
                }
            }
        } catch (err) {
            for (const group of groups) {
                for (const entry of group.resolvers) {
                    segmentInflight.delete(entry.key);
                    entry.reject(err);
                }
            }
            throw err;
        }
    })();

    const awaitPromise = Promise.all(
        awaitItems.map(async (item) => {
            item.targetArray[item.index] = await item.promise;
        }),
    );

    await Promise.all([fetchPromise, awaitPromise]);
    return { videoSegs, audioSegs };
}

function runFfmpeg(
    args: string[],
    pipes: { stdin?: Buffer; fd3?: Buffer } = {},
    signal?: AbortSignal,
): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("ffmpeg aborted"));
        const stdio: Array<"ignore" | "pipe"> = [
            pipes.stdin ? "pipe" : "ignore",
            "ignore",
            "pipe",
            ...(pipes.fd3 ? (["pipe"] as const) : []),
        ];
        const child = spawn("ffmpeg", args, { stdio });
        activeChildren.add(child);

        let stderr = "";
        let settled = false;
        const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            activeChildren.delete(child);
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (err) reject(err);
            else resolve();
        };

        const onAbort = () => {
            try { child.kill("SIGKILL"); } catch {}
            finish(signal?.reason ?? new Error("ffmpeg aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            finish(new ClipError(`ffmpeg timed out after ${FFMPEG_TIMEOUT_MS}ms`, 504, "ffmpeg_timeout"));
        }, FFMPEG_TIMEOUT_MS);
        timer.unref?.();

        child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        child.on("error", (err) => finish(err));
        child.on("exit", (code) => {
            if (code === 0) finish();
            else finish(new ClipError(stderr.trim() || `ffmpeg exited ${code}`, 500, "ffmpeg_failed"));
        });

        if (pipes.stdin && child.stdin) {
            child.stdin.on("error", () => {});
            child.stdin.end(pipes.stdin);
        }
        if (pipes.fd3 && child.stdio[3] && "end" in child.stdio[3]) {
            const extra = child.stdio[3] as NodeJS.WritableStream;
            extra.on("error", () => {});
            extra.end(pipes.fd3);
        }
    });
}

async function muxProgressive(track: Track, start: number, end: number, exact: boolean, signal?: AbortSignal): Promise<Buffer> {
    const dir = await fs.mkdtemp(join(tmpdir(), "arcmira-prog-"));
    try {
        const outPath = join(dir, "out.mp4");
        const ua = track.headers["User-Agent"] || ANDROID_VR_USER_AGENT;
        const dur = Math.max(0.25, end - start);
        const args = [
            "-hide_banner", "-loglevel", "error", "-y",
            "-user_agent", ua,
            "-ss", start.toFixed(4),
            "-i", track.format.url!,
            "-t", dur.toFixed(4),
            ...(exact ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac"] : ["-c", "copy"]),
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            outPath,
        ];
        await runFfmpeg(args, {}, signal);
        return await fs.readFile(outPath);
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

async function muxStreamCopy(
    videoBuf: Buffer,
    audioBuf: Buffer | undefined,
    audioOffset: number,
    duration: number,
    signal?: AbortSignal,
): Promise<Buffer> {
    const dir = await fs.mkdtemp(join(tmpdir(), "arcmira-clip-"));
    try {
        const outPath = join(dir, "out.mp4");
        const args = [
            "-hide_banner", "-loglevel", "error", "-y",
            "-i", "pipe:0",
            ...(audioBuf ? ["-ss", audioOffset.toFixed(4), "-i", "pipe:3"] : []),
            "-t", duration.toFixed(4),
            "-map", "0:v:0",
            ...(audioBuf ? ["-map", "1:a:0"] : []),
            "-c", "copy",
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            outPath,
        ];
        await runFfmpeg(args, { stdin: videoBuf, fd3: audioBuf }, signal);
        return await fs.readFile(outPath);
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Frame-exact Smart-Cut: re-encode ONLY the partial leading GOP [start..nextKeyframe]
 * while stream-copying the entire tail via MPEG-TS in parallel, then join via concat demuxer
 * with -c:a copy (~300-480ms vs ~4.9s full re-encode, <5ms PCM-verified A/V sync).
 */
async function muxExactClip(
    session: Session,
    vw: SidxWindow,
    aw: SidxWindow | undefined,
    videoSegs: Buffer[],
    audioSegs: Buffer[] | undefined,
    reqStart: number,
    reqEnd: number,
    signal?: AbortSignal,
): Promise<Buffer> {
    const totalDur = Math.max(0.1, reqEnd - reqStart);
    const leadStart = Math.max(0, reqStart - vw.actualStart);
    const audioBuf = session.audio && audioSegs ? Buffer.concat([session.audio.init, ...audioSegs]) : undefined;
    const audioSeek = aw ? Math.max(0, reqStart - aw.actualStart) : 0;

    // If start is already right on a keyframe (<50ms), pure stream-copy is frame-exact in ~60ms!
    if (leadStart < 0.05) {
        const videoBuf = Buffer.concat([session.video.init, ...videoSegs]);
        return muxStreamCopy(videoBuf, audioBuf, audioSeek, totalDur, signal);
    }

    const dir = await fs.mkdtemp(join(tmpdir(), "arcmira-exact-"));
    try {
        const outPath = join(dir, "out.mp4");
        const spliceIdx = vw.refs.findIndex((r, idx) => idx > 0 && r.startsWithSap && r.time > reqStart + 0.05 && r.time < reqEnd - 0.15);

        if (spliceIdx > 0) {
            try {
                const spliceTime = vw.refs[spliceIdx].time;
                const leadDur = spliceTime - reqStart;
                const tailDur = Math.max(0.05, reqEnd - spliceTime);
                const leadInPath = join(dir, "lead_in.mp4");
                const audioInPath = audioBuf ? join(dir, "audio_in.m4a") : undefined;
                const leadPath = join(dir, "lead.ts");
                const tailPath = join(dir, "tail.ts");
                const listPath = join(dir, "list.txt");

                const leadVideo = Buffer.concat([session.video.init, ...videoSegs.slice(0, spliceIdx)]);
                const tailVideo = Buffer.concat([session.video.init, ...videoSegs.slice(spliceIdx)]);
                const escapeConcat = (p: string) => p.replace(/\\/g, "/").replace(/'/g, "'\\''");

                // Write tiny seekable leading GOP (~1 MB) and audio (~1 MB) in parallel so -ss is sample-accurate (<5ms sync).
                await Promise.all([
                    fs.writeFile(leadInPath, leadVideo),
                    audioInPath && audioBuf ? fs.writeFile(audioInPath, audioBuf) : Promise.resolve(),
                    fs.writeFile(listPath, `file '${escapeConcat(leadPath)}'\nfile '${escapeConcat(tailPath)}'\n`),
                ]);

                const useVt = leadDur > 4.0 && (await hasVideoToolbox());
                const leadEncodeArgs = useVt
                    ? [
                        "-hide_banner", "-loglevel", "error", "-y",
                        "-ss", leadStart.toFixed(4), "-i", leadInPath,
                        "-t", leadDur.toFixed(4),
                        "-an", "-c:v", "h264_videotoolbox", "-q:v", "65", "-allow_sw", "1",
                        "-muxdelay", "0", "-muxpreload", "0",
                        "-f", "mpegts", leadPath,
                    ]
                    : [
                        "-hide_banner", "-loglevel", "error", "-y",
                        "-ss", leadStart.toFixed(4), "-i", leadInPath,
                        "-t", leadDur.toFixed(4),
                        "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                        "-x264-params", "open-gop=0:sps-id=1:repeat-headers=1",
                        "-pix_fmt", "yuv420p",
                        "-muxdelay", "0", "-muxpreload", "0",
                        "-f", "mpegts", leadPath,
                    ];

                const tailCopyArgs = [
                    "-hide_banner", "-loglevel", "error", "-y",
                    "-i", "pipe:0",
                    "-t", tailDur.toFixed(4),
                    "-an", "-c:v", "copy", "-bsf:v", "h264_mp4toannexb",
                    "-avoid_negative_ts", "make_zero",
                    "-muxdelay", "0", "-muxpreload", "0",
                    "-f", "mpegts", tailPath,
                ];

                await Promise.all([
                    runFfmpeg(leadEncodeArgs, {}, signal),
                    runFfmpeg(tailCopyArgs, { stdin: tailVideo }, signal),
                ]);

                const [leadStat, tailStat] = await Promise.all([fs.stat(leadPath), fs.stat(tailPath)]);
                if (leadStat.size < 1024 || tailStat.size < 1024) {
                    throw new Error("smart-cut produced empty segment");
                }

                const concatArgs = [
                    "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "concat", "-safe", "0", "-i", listPath,
                    ...(audioInPath ? ["-ss", audioSeek.toFixed(4), "-i", audioInPath] : []),
                    "-t", totalDur.toFixed(4),
                    "-map", "0:v:0",
                    ...(audioInPath ? ["-map", "1:a:0"] : []),
                    "-c:v", "copy", "-tag:v", "avc3",
                    ...(audioInPath ? ["-c:a", "copy"] : []),
                    "-avoid_negative_ts", "make_zero",
                    "-movflags", "+faststart",
                    outPath,
                ];
                await runFfmpeg(concatArgs, {}, signal);
                return await fs.readFile(outPath);
            } catch (err) {
                if (signal?.aborted) throw err;
                // Fall back to single-pass seekable full re-encode below.
            }
        }

        const videoInPath = join(dir, "video_in.mp4");
        const audioInPath = audioBuf ? join(dir, "audio_in.m4a") : undefined;
        await Promise.all([
            fs.writeFile(videoInPath, Buffer.concat([session.video.init, ...videoSegs])),
            audioInPath && audioBuf ? fs.writeFile(audioInPath, audioBuf) : Promise.resolve(),
        ]);
        const useVt = totalDur > 6.0 && (await hasVideoToolbox());
        const fullArgs = [
            "-hide_banner", "-loglevel", "error", "-y",
            "-ss", leadStart.toFixed(4), "-i", videoInPath,
            ...(audioInPath ? ["-ss", audioSeek.toFixed(4), "-i", audioInPath] : []),
            "-t", totalDur.toFixed(4),
            "-map", "0:v:0",
            ...(audioInPath ? ["-map", "1:a:0"] : []),
            ...(useVt
                ? ["-c:v", "h264_videotoolbox", "-q:v", "65", "-allow_sw", "1"]
                : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]),
            ...(audioInPath ? ["-c:a", "copy"] : []),
            "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart",
            outPath,
        ];
        await runFfmpeg(fullArgs, {}, signal);
        return await fs.readFile(outPath);
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Idle speculative readahead of the next +30s of DASH segments for Clip Studio scrubbing.
 * Fetches incrementally in small waves so partial progress is immediately stored in the segment cache
 * and coalesced with incoming foreground requests.
 */
function schedulePrefetchAhead(session: Session, fromSec: number): void {
    const total = session.duration ?? 0;
    if (session.video.progressive || !total || fromSec >= total - 1) return;
    cancelPrefetch();
    const epoch = stateEpoch;
    const aheadEnd = Math.min(total, fromSec + 30);

    prefetchTimer = setTimeout(() => {
        prefetchTimer = undefined;
        if (epoch !== stateEpoch) return;
        const vw = selectSidxWindow(session.video.refs, fromSec, aheadEnd);
        const aw = session.audio ? selectSidxWindow(session.audio.refs, vw.actualStart, vw.actualEnd) : undefined;
        const mid = Math.ceil(vw.refs.length / 2);
        const aMid = aw ? Math.ceil(aw.refs.length / 2) : 0;

        const runWave = async (vSlice: SidxReference[], aSlice: SidxReference[] | undefined) => {
            if (epoch !== stateEpoch || vSlice.length === 0) return;
            const ac = new AbortController();
            const keys = new Set<string>([
                ...vSlice.map((r) => segmentKey(session.videoId, session.video.itag, r.offset)),
                ...(session.audio && aSlice ? aSlice.map((r) => segmentKey(session.videoId, session.audio!.itag, r.offset)) : []),
            ]);
            const wave = { ac, keys };
            prefetchWaves.add(wave);
            try {
                await fetchTrackSegments(session, vSlice, aSlice, true, ac.signal);
            } finally {
                prefetchWaves.delete(wave);
            }
        };

        (async () => {
            await runWave(vw.refs.slice(0, mid), aw?.refs.slice(0, aMid));
            if (epoch === stateEpoch && mid < vw.refs.length) {
                await runWave(vw.refs.slice(mid), aw?.refs.slice(aMid));
            }
        })().catch(() => {});
    }, 50);
    prefetchTimer.unref?.();
}

export async function makeClip(input: ClipRequest): Promise<ClipResult> {
    const videoId = parseVideoId(input.videoId);
    const quality = parseQuality(input.quality);
    const mode: ClipMode = input.mode ?? "window";
    const exact = Boolean(input.exact && mode === "clip");
    const win = validateWindow(input.start, input.end, mode === "window" ? 180 : undefined);

    if (!(await hasFfmpeg())) {
        throw new ClipError("ffmpeg is not installed; install with brew install ffmpeg, apt install ffmpeg, or winget install Gyan.FFmpeg", 503, "ffmpeg_missing");
    }

    const key = windowKey(videoId, win.start, win.end, quality, mode, exact);

    // 1. Exact cache hit
    const exactHit = store.windows.get(key);
    if (exactHit) {
        return { ...exactHit, cache: "HIT" };
    }

    // 2. Covering-window hit for Studio requests
    if (mode === "window") {
        const covering = store.findCoveringWindow(videoId, win.start, win.end, quality);
        if (covering) {
            return { ...covering, cache: "HIT" };
        }
    }

    // 3. In-flight coalescing
    let promise = clipInflight.get(key);
    if (!promise) {
        const epoch = stateEpoch;
        promise = (async () => {
            let attempt = 0;
            while (true) {
                try {
                    input.onProgress?.("Resolving streams…");
                    const session = await getSession(videoId, quality, attempt > 0, input.signal);
                    const { width, height, actualQuality, qualityDowngraded, warning } = classifyStreamQuality(session.video.format, quality);

                    if (session.video.progressive) {
                        input.onProgress?.(`Fetching ${quality} stream…`);
                        const data = await muxProgressive(session.video, win.start, win.end, exact, input.signal);
                        const entry: CachedClipEntry = {
                            videoId,
                            mode,
                            reqStart: win.start,
                            reqEnd: win.end,
                            data,
                            resolver: session.resolver,
                            videoDuration: session.duration,
                            actualStart: win.start,
                            actualEnd: win.end,
                            duration: win.duration,
                            itag: session.itag,
                            quality,
                            requestedQuality: quality,
                            actualQuality,
                            qualityDowngraded,
                            warning,
                            width,
                            height,
                            exact,
                        };
                        if (epoch === stateEpoch) store.windows.set(key, entry, data.byteLength);
                        return { ...entry, cache: "MISS" as const };
                    }

                    const vw = selectSidxWindow(session.video.refs, win.start, win.end);
                    const aw = session.audio ? selectSidxWindow(session.audio.refs, vw.actualStart, vw.actualEnd) : undefined;

                    // Keep any prefetch segments we actually need; cancel unrelated prefetch work!
                    const neededKeys = new Set<string>([
                        ...vw.refs.map((r) => segmentKey(videoId, session.video.itag, r.offset)),
                        ...(session.audio && aw ? aw.refs.map((r) => segmentKey(videoId, session.audio!.itag, r.offset)) : []),
                    ]);
                    cancelPrefetch(neededKeys);

                    input.onProgress?.(`Fetching ${quality} range…`);
                    const { videoSegs, audioSegs } = await fetchTrackSegments(session, vw.refs, aw?.refs, false, input.signal);
                    input.onProgress?.("Muxing faststart MP4…");
                    let data: Buffer;
                    let actualStart: number;
                    let actualEnd: number;

                    if (exact) {
                        data = await muxExactClip(session, vw, aw, videoSegs, audioSegs, win.start, win.end, input.signal);
                        actualStart = win.start;
                        actualEnd = win.end;
                    } else if (mode === "clip") {
                        const videoBuf = Buffer.concat([session.video.init, ...videoSegs]);
                        const audioBuf = session.audio && audioSegs ? Buffer.concat([session.audio.init, ...audioSegs]) : undefined;
                        const audioOffset = aw ? Math.max(0, vw.actualStart - aw.actualStart) : 0;
                        const clipEnd = Math.min(vw.actualEnd, win.end);
                        const clipDur = Math.max(0.25, clipEnd - vw.actualStart);
                        data = await muxStreamCopy(videoBuf, audioBuf, audioOffset, clipDur, input.signal);
                        actualStart = vw.actualStart;
                        actualEnd = vw.actualStart + clipDur;
                    } else {
                        const videoBuf = Buffer.concat([session.video.init, ...videoSegs]);
                        const audioBuf = session.audio && audioSegs ? Buffer.concat([session.audio.init, ...audioSegs]) : undefined;
                        const audioOffset = aw ? Math.max(0, vw.actualStart - aw.actualStart) : 0;
                        const windowDur = Math.max(0.25, vw.actualEnd - vw.actualStart);
                        data = await muxStreamCopy(videoBuf, audioBuf, audioOffset, windowDur, input.signal);
                        actualStart = vw.actualStart;
                        actualEnd = vw.actualEnd;
                    }

                    const entry: CachedClipEntry = {
                        videoId,
                        mode,
                        reqStart: win.start,
                        reqEnd: win.end,
                        data,
                        resolver: session.resolver,
                        videoDuration: session.duration,
                        actualStart,
                        actualEnd,
                        duration: Math.max(0.1, actualEnd - actualStart),
                        itag: session.itag,
                        quality,
                        requestedQuality: quality,
                        actualQuality,
                        qualityDowngraded,
                        warning,
                        width,
                        height,
                        exact,
                    };
                    if (epoch === stateEpoch) {
                        store.windows.set(key, entry, data.byteLength);
                        if (mode === "window") {
                            schedulePrefetchAhead(session, actualEnd);
                        }
                    }
                    return { ...entry, cache: "MISS" as const };
                } catch (err) {
                    if (attempt < 2 && err instanceof ClipError && (err.statusCode === 403 || err.statusCode === 410)) {
                        invalidateVisitorCache();
                        attempt++;
                        continue;
                    }
                    throw err;
                }
            }
        })();
        clipInflight.set(key, promise);
    }

    try {
        return await promise;
    } finally {
        if (clipInflight.get(key) === promise) clipInflight.delete(key);
    }
}

export type PrewarmResult =
    | { ok: true; actualStart: number; actualEnd: number }
    | { ok: false; error: string };

export async function prewarm(input: ClipRequest): Promise<PrewarmResult> {
    try {
        const clip = await makeClip({ ...input, mode: "window" });
        return { ok: true, actualStart: clip.actualStart, actualEnd: clip.actualEnd };
    } catch (err) {
        return { ok: false, error: (err as Error).message };
    }
}
