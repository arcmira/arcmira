import { js } from "@anomaly/tear/host/js";
import { choice, expect, test } from "@anomaly/tear/mbt";
import { buildSyntheticIso } from "../fixtures/iso.mjs";

const checks = ["exact", "timestamp", "rounded", "roundedCap", "unit", "offset", "empty", "emptyPastMax", "expiry", "evict", "ttl", "oversized", "badSize"] as const;
type Check = typeof checks[number];
const clip = js({
    engine: "bun",
    async start() {
        return {
            engine: await import("../../cli/clip/engine"),
            cache: await import("../../cli/clip/cache"),
            resolver: await import("../../cli/clip/resolver"),
            api: await import("../../cli/clip/index"),
        };
    },
    async act({ engine, cache, resolver, api }, check: Check) {
        if (check === "exact") {
            const base = { videoId: "abcdefghijk", end: 2, quality: "720p", mode: "clip", exact: true } as const;
            for (const start of [1.01, 1.04]) {
                const key = cache.windowKey(base.videoId, start, 2, base.quality, base.mode, true);
                engine.store.windows.set(key, {
                    ...base, requestedQuality: base.quality, reqStart: start, reqEnd: 2, actualStart: start, actualEnd: 2, duration: 2 - start,
                    data: Buffer.from(String(start)), resolver: "test", itag: "136",
                }, 4);
            }
            const result = await engine.makeClip({ ...base, start: 1.01 });
            return [result.cache, result.actualStart, result.data.toString()];
        }
        if (check === "evict" || check === "ttl") {
            const lru = new cache.LruByteCache<string>(4, 10);
            lru.set("a", "a", 2);
            lru.set("b", "b", 2);
            lru.get("a");
            lru.set("c", "c", 2);
            if (check === "ttl") await new Promise(resolve => setTimeout(resolve, 10));
            return [[...lru.values()], lru.byteSize];
        }
        if (check === "oversized") {
            const lru = new cache.LruByteCache<string>(4, 60_000);
            lru.set("a", "old", 2);
            lru.set("a", "big", 8);
            return [lru.get("a") ?? null, lru.byteSize];
        }
        if (check === "badSize") {
            const lru = new cache.LruByteCache<string>(4, 60_000);
            lru.set("a", "nan", Number.NaN);
            lru.set("b", "neg", -2);
            lru.set("c", "first", 3);
            lru.set("d", "second", 3);
            return [[...lru.values()], lru.byteSize];
        }
        if (check === "expiry") {
            const formats = [
                { itag: 137, url: "https://media.test/v?expire=2000000400" },
                { itag: 140, url: "https://media.test/a?expire=2000000100" },
            ];
            const direct = resolver.parseInnerTubePlayer({ streamingData: { adaptiveFormats: formats } });
            const fallback = await resolver.resolveYtDlp("abcdefghijk", async () => JSON.stringify({ formats }));
            return [direct?.expiresAt, fallback.expiresAt];
        }
        if (check === "unit") return api.parseByteRange("Bytes=1-", 3);
        try {
            if (check === "timestamp") return api.parseTimestamp("9".repeat(307) + ":00");
            if (check === "rounded") return api.normalizeWindow(0, Number.MAX_VALUE);
            if (check === "roundedCap") return api.normalizeWindow(0.049999999999999996, 180.05, 180);
            const refs = [{ duration: 1000, size: check === "empty" || check === "emptyPastMax" ? 0 : 16 }];
            const { buf } = buildSyntheticIso({ version: 1, refs });
            if (check === "offset") buf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER - buf.length), buf.length - 24);
            if (check === "emptyPastMax") buf.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 100n, buf.length - 24);
            const window = api.selectSidxWindow(api.parseSidx(buf), 0, 1);
            return [window.byteStart, window.byteEnd];
        } catch (error) {
            return (error as { code?: string }).code ?? (error as Error).message;
        }
    },
    stop: ({ engine }) => engine.clearClipState(),
});

const expected = {
    exact: ["HIT", 1.01, "1.01"],
    timestamp: "invalid_timestamp",
    rounded: "invalid_window",
    roundedCap: "window_too_long",
    unit: { kind: "ok", start: 1, end: 2 },
    offset: "sidx segment end exceeds safe integer range",
    empty: "sidx segment is empty",
    emptyPastMax: "sidx segment is empty",
    expiry: [2000000040000, 2000000040000],
    evict: [["a", "c"], 4],
    ttl: [[], 0],
    oversized: [null, 0],
    badSize: [["second"], 3],
};

export default test({
    id: "clip",
    hosts: { clip },
    maxSteps: checks.length,
    state: () => ({ remaining: [...checks] }),
    choices: w => w.state.remaining.map(s => choice({ clip: s })),
    reply(w, sent, result) {
        const check = sent.action as Check;
        expect(result, check).toEqual(expected[check]);
        w.state.remaining = w.state.remaining.filter(v => v !== check);
    },
});
