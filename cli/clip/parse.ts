import { ClipError, type Quality } from "./types";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
]);
const VALID_QUALITIES = new Set<Quality>(["1080p", "720p", "360p"]);

export function parseVideoId(input: string): string {
    const trimmed = input.trim();
    if (VIDEO_ID.test(trimmed)) return trimmed;
    try {
        const u = new URL(trimmed);
        const host = u.hostname.toLowerCase();
        const parts = u.pathname.split("/").filter(Boolean);
        if (host === "youtu.be") {
            const id = parts[0] ?? "";
            if (VIDEO_ID.test(id)) return id;
        } else if (YOUTUBE_HOSTS.has(host)) {
            const q = u.searchParams.get("v");
            if (q && VIDEO_ID.test(q)) return q;
            const kind = parts[0];
            const id = parts[1] ?? "";
            if ((kind === "shorts" || kind === "embed" || kind === "live" || kind === "v") && VIDEO_ID.test(id)) {
                return id;
            }
        }
    } catch {}
    throw new ClipError(`invalid YouTube video id or URL: ${input}`, 400, "invalid_video");
}

export function parseTimestamp(value: string): number {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    const parts = trimmed.split(":");
    if (parts.length < 2 || parts.length > 3) {
        throw new ClipError(`invalid timestamp: ${value}`, 400, "invalid_timestamp");
    }
    const lastIdx = parts.length - 1;
    for (let i = 0; i < parts.length; i++) {
        const pattern = i === lastIdx ? /^\d{1,2}(?:\.\d+)?$/ : /^\d+$/;
        if (!pattern.test(parts[i])) throw new ClipError(`invalid timestamp: ${value}`, 400, "invalid_timestamp");
    }
    const nums = parts.map(Number);
    const [h, m, s] = parts.length === 2 ? [0, ...nums] : nums;
    const seconds = h * 3600 + m * 60 + s;
    if ((parts.length === 3 && m >= 60) || s >= 60 || !Number.isFinite(seconds)) {
        throw new ClipError(`invalid timestamp: ${value}`, 400, "invalid_timestamp");
    }
    return seconds;
}

export function parseQuality(value: string | undefined, fallback: Quality = "1080p"): Quality {
    if (!value) return fallback;
    if (VALID_QUALITIES.has(value as Quality)) return value as Quality;
    throw new ClipError(`invalid quality "${value}"; expected 1080p, 720p, or 360p`, 400, "invalid_quality");
}

export function normalizeWindow(start: number, end: number, maxDuration?: number): { start: number; end: number; duration: number } {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        throw new ClipError("clip end must be greater than start and both must be non-negative", 400, "invalid_window");
    }
    const roundedStart = Math.round(start * 10) / 10;
    const roundedEnd = Math.round(end * 10) / 10;
    const duration = Math.round((roundedEnd - roundedStart) * 10) / 10;
    if (!Number.isFinite(duration) || duration <= 0) {
        throw new ClipError("clip window must have positive duration", 400, "invalid_window");
    }
    if (maxDuration !== undefined && (end - start > maxDuration || duration > maxDuration)) {
        throw new ClipError(`clip window exceeds maximum duration of ${maxDuration}s`, 400, "window_too_long");
    }
    return { start: roundedStart, end: roundedEnd, duration };
}

export function validateWindow(start: number, end: number, maxDuration?: number): { start: number; end: number; duration: number } {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
        throw new ClipError("clip end must be greater than start and both must be non-negative", 400, "invalid_window");
    }
    const duration = end - start;
    if (maxDuration !== undefined && duration > maxDuration) {
        throw new ClipError(`clip window exceeds maximum duration of ${maxDuration}s`, 400, "window_too_long");
    }
    return { start, end, duration };
}

export function qualityHeight(quality: Quality): number {
    return quality === "1080p" ? 1080 : quality === "720p" ? 720 : 360;
}

/** Format seconds into human MM:SS (or H:MM:SS at or above 1 hour). */
export function formatClock(seconds: number): string {
    const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Format an actual cached prewarm window, annotating keyframe alignment when bounds shifted. */
export function formatPrewarmWindow(
    requested: { start: number; end: number },
    actual: { actualStart: number; actualEnd: number },
): string {
    const reqLabel = `${formatClock(requested.start)}–${formatClock(requested.end)}`;
    const actLabel = `${formatClock(actual.actualStart)}–${formatClock(actual.actualEnd)}`;
    const shifted = actLabel !== reqLabel || Math.abs(actual.actualStart - requested.start) > 0.5 || Math.abs(actual.actualEnd - requested.end) > 0.5;
    return shifted ? `${actLabel} · keyframe-aligned` : actLabel;
}

/** Format a clip byte count in decimal MB (matching macOS Finder and Clip Studio). */
export function formatDecimalMb(bytes: number): string {
    const value = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
    return `${(value / 1_000_000).toFixed(2)} MB`;
}

export function studioWindow(focusStart: number, focusEnd: number, totalDuration?: number, cap = 60, max = 180): { start: number; end: number } {
    const span = focusEnd - focusStart;
    let start: number;
    let end: number;
    if (span >= cap) {
        start = Math.max(0, focusStart - 2);
        end = start + Math.min(max, span + 4);
    } else if (focusStart < 15) {
        start = 0;
        end = Math.max(cap, focusEnd + 4);
    } else {
        const mid = (focusStart + focusEnd) / 2;
        start = Math.max(0, mid - cap / 2);
        end = start + cap;
    }
    if (totalDuration && totalDuration > 0 && end > totalDuration) {
        end = totalDuration;
        start = Math.max(0, end - cap);
    }
    return { start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 };
}
