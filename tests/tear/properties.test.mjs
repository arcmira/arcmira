import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { buildSyntheticIso } from "../fixtures/iso.mjs";
import { LruByteCache, WindowCache } from "../../dist/cli/clip/cache.js";
import { parseByteRange } from "../../dist/cli/clip/server.js";
import { formatClock, normalizeWindow, parseTimestamp } from "../../dist/cli/clip/parse.js";
import { findInitAndSidxBounds, parseSidx, selectSidxWindow } from "../../dist/cli/clip/sidx.js";
import { parseInnerTubePlayer } from "../../dist/cli/clip/resolver.js";

const int = (min, max) => gen.int({ min, max });
const options = { seed: 2027, maxRuns: 200 };

propTest("timestamps and normalized windows round trip", options, property(int(0, 400000), int(1, 1800), (start, ticks) => {
    assert.equal(parseTimestamp(formatClock(start)), start);
    const window = normalizeWindow(start, start + ticks / 10, 180);
    assert.equal(window.duration, ticks / 10);
    assert.ok(window.duration <= 180);
    assert.deepEqual(normalizeWindow(window.start, window.end, 180), window);
}));

propTest("byte ranges select exactly the requested bytes", options,
    property(int(0, 64), int(0, 80), int(0, 80), gen.constantFrom("bytes", "BYTES", "Bytes"), (total, start, end, unit) => {
        const data = Buffer.from(Array.from({ length: total }, (_, i) => i));
        for (const [spec, expected] of [
            [start + "-" + end, data.subarray(start, end + 1)],
            [start + "-", data.subarray(start)],
            ["-" + end, data.subarray(Math.max(0, total - end))],
        ]) {
            const parsed = parseByteRange(unit + "=" + spec, total);
            if (!expected.length) assert.equal(parsed.kind, "unsatisfiable");
            else {
                assert.equal(parsed.kind, "ok");
                assert.equal(parsed.start, expected[0]);
                assert.equal(parsed.end, expected.at(-1));
            }
        }
        assert.equal(parseByteRange(unit + "=0-1,2-3", total).kind, "unsatisfiable");
    }));

const segments = gen.array(gen.record({ duration: int(1, 3000), size: int(1, 8192), sap: gen.bool() }), { minLength: 1, maxLength: 12 });
propTest("MP4 offsets, times and inclusive SIDX windows survive subarray views", options,
    property(segments, gen.bool(), gen.bool(), int(0, 500), int(0, 64), (refs, wide, extended, earliest, firstOffset) => {
        const { buf, initEnd, sidxEnd } = buildSyntheticIso({ refs, version: Number(wide), extended, earliest, firstOffset });
        const view = Buffer.concat([Buffer.alloc(3), buf, Buffer.alloc(firstOffset)]).subarray(3);
        const parsed = parseSidx(view);
        assert.equal(parsed.length, refs.length);
        assert.deepEqual(findInitAndSidxBounds(view), {
            initEnd, sidxStart: initEnd, sidxEnd, firstSegmentOffset: view.length, complete: true,
        });
        let offset = view.length;
        let ticks = earliest;
        for (const [i, { size, duration, sap }] of refs.entries()) {
            assert.deepEqual(parsed[i], { offset, size, duration: duration / 1000, time: ticks / 1000, startsWithSap: sap });
            offset += size;
            ticks += duration;
        }
        const whole = selectSidxWindow(parsed, 0, ticks / 1000 + 1);
        assert.equal(whole.byteStart, view.length);
        assert.equal(whole.byteEnd, offset - 1);
        const truncated = view.subarray(0, sidxEnd - 1);
        assert.equal(findInitAndSidxBounds(truncated).complete, false);
        assert.throws(() => parseSidx(truncated), /truncated/);
    }));

propTest("split streams expire with the earliest signed URL", options,
    property(int(1, 2000), int(1, 2000), gen.bool(), (video, audio, reverse) => {
        const formats = [
            { itag: 137, url: "https://media.test/v?expire=" + (2000000000 + video) },
            { itag: 140, url: "https://media.test/a?expire=" + (2000000000 + audio) },
        ];
        const result = parseInnerTubePlayer({ streamingData: { adaptiveFormats: reverse ? formats.reverse() : formats } });
        assert.equal(result.video.itag, 137);
        assert.equal(result.audio.itag, 140);
        assert.equal(result.expiresAt, (2000000000 + Math.min(video, audio) - 60) * 1000);
    }));

const commands = gen.array(gen.record({
    op: gen.constantFrom("put", "put", "get", "delete", "clear"),
    key: gen.constantFrom("a", "b", "c", "d"),
    bytes: int(0, 14),
}), { minLength: 3, maxLength: 40 });

propTest("cache contents account for every byte across writes, reads and eviction", options, property(commands, actions => {
    const lru = new LruByteCache(10);
    const windows = new WindowCache(10);
    const model = new Map();
    let modelBytes = 0;
    for (const { op, key, bytes } of actions) {
        if (op === "put") {
            const data = Buffer.alloc(bytes, key);
            windows.set(key, data);
            lru.set(key, Buffer.from(data), bytes);
            data.fill(0);
            if (model.has(key)) {
                modelBytes -= model.get(key).length;
                model.delete(key);
            }
            if (bytes <= 10) {
                const expected = Buffer.alloc(bytes, key);
                model.set(key, expected);
                modelBytes += bytes;
                while (modelBytes > 10 && model.size > 0) {
                    const oldest = model.keys().next().value;
                    modelBytes -= model.get(oldest).length;
                    model.delete(oldest);
                }
                assert.deepEqual(windows.get(key), expected);
            } else {
                assert.equal(windows.get(key), undefined);
                assert.equal(lru.get(key), undefined);
            }
        } else if (op === "get") {
            const copy = windows.get(key);
            const hit = lru.get(key);
            const expected = model.get(key);
            if (expected !== undefined) {
                model.delete(key);
                model.set(key, expected);
            }
            assert.deepEqual(copy, expected);
            assert.deepEqual(hit, expected);
            copy?.fill(0);
            assert.deepEqual(windows.get(key), expected);
        } else if (op === "delete") {
            windows.delete(key);
            lru.delete(key);
            if (model.has(key)) {
                modelBytes -= model.get(key).length;
                model.delete(key);
            }
        } else {
            windows.clear();
            lru.clear();
            model.clear();
            modelBytes = 0;
        }
        const live = [...lru.values()];
        assert.deepEqual(live, [...model.values()]);
        assert.equal(live.length, lru.size);
        assert.equal(lru.byteSize, modelBytes);
        assert.ok(lru.byteSize <= 10);
    }
}));
