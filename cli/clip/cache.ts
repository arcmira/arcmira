import type { ClipMode, ClipResult, Quality } from "./types";

type ByteEntry<T> = {
    key: string;
    value: T;
    size: number;
    expires: number;
};

/**
 * Bounded LRU byte cache with TTL expiration.
 * Shared across rendered clip windows and raw DASH media segments so memory never exceeds cap.
 */
export class LruByteCache<T> {
    private entries = new Map<string, ByteEntry<T>>();
    private bytes = 0;

    constructor(private readonly cap = 128 * 1024 * 1024, private readonly ttl = 600_000) {}

    get byteSize(): number {
        return this.bytes;
    }

    get size(): number {
        return this.entries.size;
    }

    get(key: string): T | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expires <= Date.now()) {
            this.delete(key);
            return undefined;
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.value;
    }

    set(key: string, value: T, size: number, ttlMs = this.ttl): void {
        this.pruneExpired();
        this.delete(key);
        if (!Number.isFinite(size) || size < 0 || size > this.cap || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
        const expires = Date.now() + ttlMs;
        this.entries.set(key, { key, value, size, expires });
        this.bytes += size;
        while (this.bytes > this.cap && this.entries.size > 0) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.delete(oldest);
        }
    }

    delete(key: string): void {
        const entry = this.entries.get(key);
        if (entry) {
            this.bytes -= entry.size;
            this.entries.delete(key);
        }
    }

    pruneExpired(now = Date.now()): void {
        for (const [key, entry] of this.entries) {
            if (entry.expires <= now) {
                this.bytes -= entry.size;
                this.entries.delete(key);
            }
        }
    }

    *values(): IterableIterator<T> {
        const now = Date.now();
        for (const [key, entry] of this.entries) {
            if (entry.expires <= now) {
                this.bytes -= entry.size;
                this.entries.delete(key);
                continue;
            }
            yield entry.value;
        }
    }

    clear(): void {
        this.entries.clear();
        this.bytes = 0;
    }
}

/** Backward-compatible Buffer LRU cache wrapper. */
export class WindowCache {
    private inner: LruByteCache<Buffer>;
    constructor(cap = 128 * 1024 * 1024, ttl = 600_000) {
        this.inner = new LruByteCache<Buffer>(cap, ttl);
    }
    get(key: string): Buffer | undefined {
        const hit = this.inner.get(key);
        return hit ? Buffer.from(hit) : undefined;
    }
    set(key: string, value: Buffer): void {
        this.inner.set(key, Buffer.from(value), value.byteLength);
    }
    delete(key: string): void {
        this.inner.delete(key);
    }
    clear(): void {
        this.inner.clear();
    }
}

export type CachedClipEntry = Omit<ClipResult, "cache"> & {
    videoId: string;
    mode: ClipMode;
    reqStart: number;
    reqEnd: number;
};

/**
 * Unified 128 MiB cache splitting capacity cleanly between rendered clip windows (96 MiB)
 * and raw DASH media segments (32 MiB) for instant shifted-window assembly.
 */
export class ClipStore {
    readonly windows: LruByteCache<CachedClipEntry>;
    readonly segments: LruByteCache<Buffer>;

    constructor(totalCapBytes = 128 * 1024 * 1024, ttlMs = 600_000) {
        const windowCap = Math.floor(totalCapBytes * 0.75);
        const segmentCap = totalCapBytes - windowCap;
        this.windows = new LruByteCache<CachedClipEntry>(windowCap, ttlMs);
        this.segments = new LruByteCache<Buffer>(segmentCap, ttlMs);
    }

    findCoveringWindow(videoId: string, start: number, end: number, quality: Quality): CachedClipEntry | undefined {
        let best: CachedClipEntry | undefined;
        for (const entry of this.windows.values()) {
            if (entry.videoId !== videoId || entry.quality !== quality || entry.mode !== "window") continue;
            if (entry.actualStart <= start + 0.05 && entry.actualEnd >= end - 0.05) {
                if (!best || entry.data.byteLength < best.data.byteLength) best = entry;
            }
        }
        return best;
    }

    clear(): void {
        this.windows.clear();
        this.segments.clear();
    }
}

export const windowKey = (videoId: string, start: number, end: number, quality: Quality, mode: ClipMode = "window", exact = false): string =>
    `${videoId}:${start}:${end}:${quality}${mode === "window" && !exact ? "" : `:${mode}:${exact ? "exact" : "copy"}`}`;

export const segmentKey = (videoId: string, itag: string, offset: number): string => `${videoId}:${itag}:${offset}`;
