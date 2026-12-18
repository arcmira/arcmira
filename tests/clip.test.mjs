import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";

const run = promisify(execFile);
const bin = new URL("../dist/cli/main.js", import.meta.url).pathname;

const clip = await import(new URL("../dist/cli/clip/index.js", import.meta.url).href);
const engine = await import(new URL("../dist/cli/clip/engine.js", import.meta.url).href);
const resolver = await import(new URL("../dist/cli/clip/resolver.js", import.meta.url).href);
const setup = await import(new URL("../dist/cli/setup.js", import.meta.url).href);
const updateCheck = await import(new URL("../dist/cli/update-check.js", import.meta.url).href);

/** Build a valid synthetic ISO-BMFF ftyp + moov + sidx buffer (v0 or v1, optional 64-bit extended box size). */
function buildSyntheticIso({ version = 0, extended = false, timescale = 1000, earliest = 0, firstOffset = 0, refs = [] }) {
    const ftyp = Buffer.alloc(16);
    ftyp.writeUInt32BE(16, 0);
    ftyp.write("ftyp", 4, "ascii");
    ftyp.write("isom", 8, "ascii");

    const moov = Buffer.alloc(24);
    moov.writeUInt32BE(24, 0);
    moov.write("moov", 4, "ascii");

    const bodyLen = 4 + 4 + 4 + (version === 0 ? 8 : 16) + 4 + refs.length * 12;
    const headerLen = extended ? 16 : 8;
    const sidxSize = headerLen + bodyLen;
    const sidx = Buffer.alloc(sidxSize);

    if (extended) {
        sidx.writeUInt32BE(1, 0);
        sidx.write("sidx", 4, "ascii");
        sidx.writeBigUInt64BE(BigInt(sidxSize), 8);
    } else {
        sidx.writeUInt32BE(sidxSize, 0);
        sidx.write("sidx", 4, "ascii");
    }

    let p = headerLen;
    sidx[p] = version;
    p += 4; // version + flags
    sidx.writeUInt32BE(1, p); // reference_ID
    p += 4;
    sidx.writeUInt32BE(timescale, p);
    p += 4;
    if (version === 0) {
        sidx.writeUInt32BE(earliest, p); p += 4;
        sidx.writeUInt32BE(firstOffset, p); p += 4;
    } else {
        sidx.writeBigUInt64BE(BigInt(earliest), p); p += 8;
        sidx.writeBigUInt64BE(BigInt(firstOffset), p); p += 8;
    }
    sidx.writeUInt16BE(0, p); p += 2;
    sidx.writeUInt16BE(refs.length, p); p += 2;
    for (const r of refs) {
        sidx.writeUInt32BE(r.size & 0x7fffffff, p); p += 4;
        sidx.writeUInt32BE(r.duration, p); p += 4;
        sidx.writeUInt32BE(r.sap === false ? 0 : 0x80000000, p); p += 4;
    }

    return { buf: Buffer.concat([ftyp, moov, sidx]), initEnd: ftyp.length + moov.length, sidxStart: ftyp.length + moov.length, sidxEnd: ftyp.length + moov.length + sidxSize };
}

test("parseVideoId accepts YouTube IDs and URLs and rejects non-YouTube domains", () => {
    assert.equal(clip.parseVideoId("v1X9Fqs5a14"), "v1X9Fqs5a14");
    assert.equal(clip.parseVideoId("https://www.youtube.com/watch?v=v1X9Fqs5a14&t=12"), "v1X9Fqs5a14");
    assert.equal(clip.parseVideoId("https://youtu.be/v1X9Fqs5a14?si=abc"), "v1X9Fqs5a14");
    assert.equal(clip.parseVideoId("https://youtube.com/shorts/v1X9Fqs5a14"), "v1X9Fqs5a14");
    assert.equal(clip.parseVideoId("https://m.youtube.com/embed/v1X9Fqs5a14"), "v1X9Fqs5a14");
    assert.equal(clip.parseVideoId("https://www.youtube.com/live/v1X9Fqs5a14"), "v1X9Fqs5a14");
    assert.throws(() => clip.parseVideoId("https://evil.example/watch?v=v1X9Fqs5a14"), /invalid YouTube/);
    assert.throws(() => clip.parseVideoId("not-an-id"), /invalid YouTube/);
});

test("parseTimestamp and parseQuality validate bounds strictly", () => {
    assert.equal(clip.parseTimestamp("120.4"), 120.4);
    assert.equal(clip.parseTimestamp("2:00.5"), 120.5);
    assert.equal(clip.parseTimestamp("1:02:03.25"), 3723.25);
    assert.throws(() => clip.parseTimestamp("1:99"), /invalid timestamp/);
    assert.throws(() => clip.parseTimestamp("99:99"), /invalid timestamp/);
    assert.throws(() => clip.parseTimestamp("1:60:00"), /invalid timestamp/);
    assert.throws(() => clip.parseTimestamp("-5"), /invalid timestamp/);

    assert.equal(clip.parseQuality(undefined), "1080p");
    assert.equal(clip.parseQuality("720p"), "720p");
    assert.equal(clip.parseQuality("360p"), "360p");
    assert.throws(() => clip.parseQuality("4k"), /invalid quality/);
});

test("normalizeWindow and studioWindow match Clip Studio prewarm contract", () => {
    assert.deepEqual(clip.normalizeWindow(10.04, 25.06), { start: 10, end: 25.1, duration: 15.1 });
    assert.throws(() => clip.normalizeWindow(20, 10), /greater than start/);
    assert.throws(() => clip.normalizeWindow(0, 200, 180), /exceeds maximum/);

    // Mid-video focus (120.4..148.2 -> mid=134.3, cap=60 -> 104.3..164.3)
    assert.deepEqual(clip.studioWindow(120.4, 148.2, 12074), { start: 104.3, end: 164.3 });
    // Near start (<15s -> starts at 0)
    assert.deepEqual(clip.studioWindow(5, 20, 500), { start: 0, end: 60 });
    // Long clip (>=60s -> padded -2/+4, capped at 180)
    assert.deepEqual(clip.studioWindow(100, 170, 500), { start: 98, end: 172 });
    // Near end of video -> clamped to totalDuration
    assert.deepEqual(clip.studioWindow(480, 495, 500), { start: 440, end: 500 });

    // Human MM:SS / H:MM:SS clock formatting for --studio prewarm banner
    assert.equal(clip.formatClock(104.3), "1:44");
    assert.equal(clip.formatClock(164.3), "2:44");
    assert.equal(clip.formatClock(3661), "1:01:01");

    // Decimal MB size formatting matching macOS Finder & Clip Studio
    assert.equal(clip.formatDecimalMb(1_500_000), "1.50 MB");
    assert.equal(clip.formatDecimalMb(11_480_000), "11.48 MB");
    assert.equal(clip.formatDecimalMb(0), "0.00 MB");

    // Actual keyframe-aligned prewarm window formatting
    assert.equal(
        clip.formatPrewarmWindow({ start: 104.3, end: 164.3 }, { actualStart: 104.1, actualEnd: 170.2 }),
        "1:44–2:50 · keyframe-aligned",
    );
    assert.equal(
        clip.formatPrewarmWindow({ start: 104.3, end: 164.3 }, { actualStart: 104.3, actualEnd: 164.3 }),
        "1:44–2:44",
    );
});

test("sidx parser supports v0, v1, extended boxes, file-absolute offsets, and tight SAP window selection", () => {
    const v0 = buildSyntheticIso({
        version: 0,
        timescale: 1000,
        earliest: 0,
        firstOffset: 16,
        refs: [
            { size: 5000, duration: 5000, sap: true },
            { size: 6000, duration: 5000, sap: true },
            { size: 7000, duration: 5000, sap: true },
            { size: 8000, duration: 5000, sap: false },
        ],
    });
    const bounds0 = clip.findInitAndSidxBounds(v0.buf);
    assert.equal(bounds0.initEnd, v0.initEnd);
    assert.equal(bounds0.sidxStart, v0.sidxStart);
    assert.equal(bounds0.sidxEnd, v0.sidxEnd);
    assert.equal(bounds0.firstSegmentOffset, v0.sidxEnd + 16);

    const refs0 = clip.parseSidx(v0.buf);
    assert.equal(refs0.length, 4);
    assert.equal(refs0[0].offset, v0.sidxEnd + 16);
    assert.equal(refs0[1].offset, v0.sidxEnd + 16 + 5000);
    assert.equal(refs0[3].startsWithSap, false);

    // Tight selection on SAP boundary [5..10]: only segment 1 (no extra leading/trailing segments!)
    const tight = clip.selectSidxWindow(refs0, 5, 10);
    assert.equal(tight.actualStart, 5);
    assert.equal(tight.actualEnd, 10);
    assert.equal(tight.refs.length, 1);

    // Non-SAP segment [16..19]: steps back to SAP segment 2 at t=10
    const nonSap = clip.selectSidxWindow(refs0, 16, 19);
    assert.equal(nonSap.actualStart, 10);
    assert.equal(nonSap.actualEnd, 20);
    assert.equal(nonSap.refs.length, 2);

    // Version 1 + 64-bit extended box header
    const v1 = buildSyntheticIso({
        version: 1,
        extended: true,
        timescale: 90000,
        earliest: 900000,
        firstOffset: 0,
        refs: [{ size: 12345, duration: 450000, sap: true }],
    });
    const refs1 = clip.parseSidx(v1.buf);
    assert.equal(refs1[0].time, 10);
    assert.equal(refs1[0].duration, 5);
    assert.equal(refs1[0].offset, v1.sidxEnd);

    // Truncated sidx returns complete: false
    const truncBounds = clip.findInitAndSidxBounds(v0.buf.subarray(0, v0.sidxEnd - 8));
    assert.equal(truncBounds.complete, false);
    assert.equal(truncBounds.sidxEnd, v0.sidxEnd);

    // Zero timescale rejected
    const bad = buildSyntheticIso({ version: 0, timescale: 0, refs: [{ size: 100, duration: 100 }] });
    assert.throws(() => clip.parseSidx(bad.buf), /timescale/);
});

test("resolver extracts visitor data and enforces H.264/AAC quality ladders in InnerTube and yt-dlp", async () => {
    const sw = `)]}'\n[[null,null,[[["x",null,null,null,null,null,null,null,null,null,null,null,null,"CgtWSVNJVE9SX1RFU1RfMTIzNDU2Nzg="]]]]]`;
    assert.equal(clip.extractVisitorData(sw), "CgtWSVNJVE9SX1RFU1RfMTIzNDU2Nzg=");
    assert.equal(clip.extractVisitorData(`"CgtGQUxMQkFDS19WSVNJVE9SXzEyMzQ="`), "CgtGQUxMQkFDS19WSVNJVE9SXzEyMzQ=");

    const payload = {
        videoDetails: { lengthSeconds: "300" },
        streamingData: {
            adaptiveFormats: [
                { itag: 137, url: "https://rr1.googlevideo.com/v?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.640028"', height: 1080 },
                { itag: 299, url: "https://rr1.googlevideo.com/v60?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.64002A"', height: 1080, fps: 60 },
                { itag: 136, url: "https://rr1.googlevideo.com/v?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.4d401f"', height: 720 },
                { itag: 298, url: "https://rr1.googlevideo.com/v60-720?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.4d4020"', height: 720, fps: 60 },
                { itag: 134, url: "https://rr1.googlevideo.com/v?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.4d401e"', height: 360 },
                { itag: 140, url: "https://rr1.googlevideo.com/a?expire=1900000000", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000 },
            ],
            formats: [
                { itag: 18, url: "https://rr1.googlevideo.com/p?expire=1900000000", mimeType: 'video/mp4; codecs="avc1.42001E"', height: 360, audioQuality: "AUDIO_QUALITY_LOW" },
            ],
        },
    };
    assert.equal(clip.parseInnerTubePlayer(payload, "1080p")?.video.itag, 137);
    assert.equal(clip.parseInnerTubePlayer(payload, "720p")?.video.itag, 136);
    assert.equal(clip.parseInnerTubePlayer(payload, "360p")?.video.itag, 134);
    assert.equal(clip.parseInnerTubePlayer(payload, "720p")?.audio?.itag, 140);
    const only60 = { ...payload, streamingData: { ...payload.streamingData, adaptiveFormats: payload.streamingData.adaptiveFormats.filter((f) => [299, 298, 140].includes(f.itag)) } };
    assert.equal(clip.parseInnerTubePlayer(only60, "1080p")?.video.itag, 299);
    assert.equal(clip.parseInnerTubePlayer(only60, "720p")?.video.itag, 298);

    const mockFetch = async () => new Response(JSON.stringify(payload), { status: 200 });
    const resolved720 = await clip.resolveInnerTube("v1X9Fqs5a14", mockFetch, "720p");
    assert.equal(resolved720.video.itag, 136);

    const ytdlpJson = JSON.stringify({
        duration: 300,
        formats: [
            { format_id: "399", url: "https://rr1.googlevideo.com/av1", vcodec: "av01" },
            { format_id: "136", url: "https://rr1.googlevideo.com/720", vcodec: "avc1" },
            { format_id: "140", url: "https://rr1.googlevideo.com/aac", acodec: "mp4a" },
        ],
    });
    const resolvedFallback = await clip.resolveYtDlp("v1X9Fqs5a14", async () => ytdlpJson, "720p");
    assert.equal(resolvedFallback.video.format_id, "136");
    assert.equal(resolvedFallback.audio?.format_id, "140");
    // yt-dlp fallback when 1080p is absent on a 720p-only video (no mimeType field in yt-dlp JSON)
    const resolved1080From720YtDlp = await clip.resolveYtDlp("v1X9Fqs5a14", async () => ytdlpJson, "1080p");
    assert.equal(resolved1080From720YtDlp.video.format_id, "136");

    // resolveStreams falls through when VisionOS only yields 360p, picking higher resolution from Android VR or yt-dlp
    const mkResolved = (itag, height, resolver) => ({
        video: { itag, url: `https://rr1.googlevideo.com/${itag}`, height, width: height === 1080 ? 1920 : height === 720 ? 1280 : 640 },
        audio: { itag: 140, url: "https://rr1.googlevideo.com/140" },
        resolver,
    });
    const upgraded = await clip.resolveStreams("v1X9Fqs5a14", "1080p", undefined, {
        resolveVisionOs: async () => mkResolved(134, 360, "innertube-visionos"),
        resolveInnerTube: async () => mkResolved(299, 1080, "innertube-android-vr"),
        detectYtDlp: async () => ({ installed: false, numeric: 0 }),
        findOnPath: () => undefined,
    });
    assert.equal(upgraded.resolver, "innertube-android-vr");
    assert.equal(upgraded.video.itag, 299);

    // Keeps highest available across all resolvers when none reaches 1080p
    const bestAvailable = await clip.resolveStreams("v1X9Fqs5a14", "1080p", undefined, {
        resolveVisionOs: async () => mkResolved(134, 360, "innertube-visionos"),
        resolveInnerTube: async () => mkResolved(298, 720, "innertube-android-vr"),
        detectYtDlp: async () => ({ installed: true, bin: "yt-dlp", numeric: 20261021 }),
        resolveYtDlp: async () => mkResolved(134, 360, "yt-dlp"),
        findOnPath: () => undefined,
    });
    assert.equal(bestAvailable.resolver, "innertube-android-vr");
    assert.equal(bestAvailable.video.itag, 298);

    // Quality classification: cinemascope 1920x800 itag 137 is NOT downgraded, 640x360 itag 134 IS downgraded
    const cinema = clip.classifyStreamQuality({ itag: 137, width: 1920, height: 800 }, "1080p");
    assert.equal(cinema.actualQuality, "1080p");
    assert.equal(cinema.qualityDowngraded, false);
    assert.equal(cinema.warning, undefined);
    const downgraded = clip.classifyStreamQuality({ itag: 134, width: 640, height: 360 }, "1080p");
    assert.equal(downgraded.actualQuality, "360p");
    assert.equal(downgraded.qualityDowngraded, true);
    assert.match(downgraded.warning, /Requested 1080p.*360p/);
});

test("WindowCache and ClipStore enforce LRU cap, isolation, and covering-window hits", () => {
    const wc = new clip.WindowCache(10, 60_000);
    wc.set("a", Buffer.from("123456"));
    const got = wc.get("a");
    got[0] = 0; // Mutate returned copy
    assert.equal(wc.get("a").toString(), "123456");
    wc.set("b", Buffer.from("abcdef")); // 6 + 6 > 10 -> evicts "a"
    assert.equal(wc.get("a"), undefined);
    assert.equal(wc.get("b").toString(), "abcdef");

    const cs = new clip.ClipStore(1024 * 1024, 60_000);
    const data = Buffer.from("fake-mp4-data");
    cs.windows.set("k1", {
        videoId: "v1X9Fqs5a14", mode: "window", reqStart: 100, reqEnd: 160,
        data, resolver: "innertube-visionos", videoDuration: 12074,
        actualStart: 98, actualEnd: 165, duration: 67, itag: "137+140", quality: "1080p", exact: false,
    }, data.length);
    assert.ok(cs.findCoveringWindow("v1X9Fqs5a14", 110, 150, "1080p"));
    assert.equal(cs.findCoveringWindow("v1X9Fqs5a14", 110, 150, "720p"), undefined);
    assert.equal(cs.findCoveringWindow("v1X9Fqs5a14", 90, 150, "1080p"), undefined);
});

test("loopback clip server enforces CORS/PNA, Vary, Range 206/416, HEAD, ETag 304, and X-Clip headers", async () => {
    assert.deepEqual(clip.parseByteRange("bytes=0-9", 100), { kind: "ok", start: 0, end: 9 });
    assert.deepEqual(clip.parseByteRange("bytes=90-", 100), { kind: "ok", start: 90, end: 99 });
    assert.deepEqual(clip.parseByteRange("bytes=-10", 100), { kind: "ok", start: 90, end: 99 });
    assert.deepEqual(clip.parseByteRange("bytes=100-", 100), { kind: "unsatisfiable" });
    assert.deepEqual(clip.parseByteRange("bytes=50-10", 100), { kind: "unsatisfiable" });
    assert.deepEqual(clip.parseByteRange("bytes=-0", 100), { kind: "unsatisfiable" });
    assert.deepEqual(clip.parseByteRange("bytes=0-1,2-3", 100), { kind: "unsatisfiable" });

    engine.clearClipState();
    const body = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const key = clip.windowKey("v1X9Fqs5a14", 10, 40, "1080p", "window", false);
    engine.store.windows.set(key, {
        videoId: "v1X9Fqs5a14", mode: "window", reqStart: 10, reqEnd: 40,
        data: body, resolver: "innertube-visionos", videoDuration: 12074,
        actualStart: 9.5, actualEnd: 41.2, duration: 31.7, itag: "137+140", quality: "1080p", exact: false,
    }, body.length);

    const server = clip.createClipServer(0, "127.0.0.1");
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
        // Preflight CORS + PNA + Vary
        const pre = await fetch(`${base}/clip-window`, { method: "OPTIONS", headers: { Origin: "https://preview.arcmira.com" } });
        assert.equal(pre.status, 204);
        assert.equal(pre.headers.get("access-control-allow-origin"), "https://preview.arcmira.com");
        assert.equal(pre.headers.get("access-control-allow-private-network"), "true");
        assert.equal(pre.headers.get("vary"), "Origin");
        assert.match(pre.headers.get("access-control-expose-headers") ?? "", /X-Clip-Video-Duration/);

        // Disallowed Origin -> 403
        const badOrigin = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });
        assert.equal(badOrigin.status, 403);

        // /health reports actual bound port + additive cliVersion and skillsRev attribution fields
        const pkgVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
        const health = await fetch(`${base}/health`, { headers: { Origin: "https://arcmira.com" } });
        assert.equal(health.status, 200);
        const hj = await health.json();
        assert.equal(hj.engine, "arcmira-clipd");
        assert.equal(hj.port, port);
        assert.equal(hj.cliVersion, pkgVersion);
        assert.ok(hj.skillsRev === null || typeof hj.skillsRev === "string");

        // Full GET + headers
        const full = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { headers: { Origin: "https://arcmira.com" } });
        assert.equal(full.status, 200);
        assert.equal(Buffer.from(await full.arrayBuffer()).toString(), body.toString());
        assert.equal(full.headers.get("x-clip-cache"), "HIT");
        assert.equal(full.headers.get("x-clip-window-start"), "9.5");
        assert.equal(full.headers.get("x-clip-window-end"), "41.2");
        assert.equal(full.headers.get("x-clip-video-duration"), "12074");
        assert.equal(full.headers.get("x-clip-duration"), "31.7");
        assert.equal(full.headers.get("x-clip-itag"), "137+140");
        assert.equal(full.headers.get("x-clip-engine"), "arcmira-clipd");
        const etag = full.headers.get("etag");
        assert.ok(etag);

        // ETag 304
        const notMod = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { headers: { "If-None-Match": etag } });
        assert.equal(notMod.status, 304);

        // HEAD
        const head = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-length"), String(body.length));
        assert.equal((await head.arrayBuffer()).byteLength, 0);

        // Range 206 bounded + suffix + 416
        const r1 = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { headers: { Range: "bytes=0-9" } });
        assert.equal(r1.status, 206);
        assert.equal(r1.headers.get("content-range"), `bytes 0-9/${body.length}`);
        assert.equal(await r1.text(), "0123456789");

        const r2 = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { headers: { Range: "bytes=-4" } });
        assert.equal(r2.status, 206);
        assert.equal(await r2.text(), "wxyz");

        const r416 = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=1080p`, { headers: { Range: "bytes=9999-" } });
        assert.equal(r416.status, 416);

        // Invalid query -> 400
        const badQ = await fetch(`${base}/clip-window?v=v1X9Fqs5a14&start=10&end=40&quality=8k`);
        assert.equal(badQ.status, 400);

        // prewarm() returns actual keyframe-aligned window bounds on success and { ok: false, error } on failure
        const pwOk = await engine.prewarm({ videoId: "v1X9Fqs5a14", start: 10, end: 40, quality: "1080p", mode: "window" });
        assert.deepEqual(pwOk, { ok: true, actualStart: 9.5, actualEnd: 41.2 });
        const pwFail = await engine.prewarm({ videoId: "v1X9Fqs5a14", start: 40, end: 10, quality: "1080p", mode: "window" });
        assert.equal(pwFail.ok, false);
        assert.match(pwFail.error, /greater than start/);
    } finally {
        engine.clearClipState();
        await new Promise((r) => server.close(r));
    }
});

test("agent registry, canonical symlinks, lockfile, skills list (--paths & default), and safe remove preserving third-party skills", async () => {
    assert.equal(setup.AGENTS.length, 66);
    assert.ok(setup.AGENTS.includes("t3-code"));
    const home = mkdtempSync(join(tmpdir(), "arcmira-skills-"));
    try {
        mkdirSync(join(home, ".cursor"), { recursive: true });
        mkdirSync(join(home, ".agents", "skills", "third-party-skill"), { recursive: true });
        writeFileSync(join(home, ".agents", "skills", "third-party-skill", "SKILL.md"), "---\nname: third-party-skill\ndescription: unrelated user skill\n---\n");

        const env = { HOME: home, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: join(home, ".config") };
        const detected = setup.hosts(env);
        const presentCursors = detected.filter((h) => h.present && h.name === "Grok Build (Cursor)");
        assert.equal(presentCursors.length, 1, "Grok Build (Cursor) is deduplicated to one host");
        assert.equal(presentCursors[0].id, "grok-build-cursor");
        assert.doesNotMatch(presentCursors[0].signIn, /\bIn Cursor\b/);

        const sampleSkills = [{ name: "youtube-clipper", content: "---\nname: youtube-clipper\ndescription: Arcmira clip skill\n---\nbody\n" }];
        const lock = setup.installCanonicalSkills(presentCursors, sampleSkills, env, false);
        assert.equal(lock.version, 1);
        assert.ok(existsSync(join(home, ".agents", "skills", "youtube-clipper", "SKILL.md")));

        const cursorLink = join(home, ".cursor", "skills", "youtube-clipper");
        assert.equal(lstatSync(cursorLink).isSymbolicLink(), true);
        assert.equal(readlinkSync(cursorLink).startsWith(".."), true, "uses relative symlink");

        // CLI skills list (JSON, clean default, and --paths) and remove
        const list = await run(process.execPath, [bin, "skills", "list", "--json"], { env });
        const listJson = JSON.parse(list.stdout);
        assert.deepEqual(listJson.skills, ["youtube-clipper"]);
        assert.equal(listJson.total, 1);
        assert.equal(listJson.source, "bundled");
        assert.equal(listJson.items[0].description, "Arcmira clip skill");

        const listHuman = await run(process.execPath, [bin, "skills", "list"], { env: { ...env, NO_COLOR: "1" } });
        assert.match(listHuman.stdout, /^Arcmira skills +1 installed · v\d+\.\d+\.\d+ · bundled$/m);
        assert.match(listHuman.stdout, /^  youtube-clipper +Arcmira clip skill$/m);
        assert.doesNotMatch(listHuman.stdout, /Linked agents|-> \.\.\//);
        assert.match(listHuman.stdout, /arcmira skills list --paths[\s\S]*arcmira skills sync[\s\S]*arcmira skills remove[\s\S]*arcmira setup/);

        const listPaths = await run(process.execPath, [bin, "skills", "list", "--paths"], { env: { ...env, NO_COLOR: "1" } });
        assert.match(listPaths.stdout, /Canonical store +~\/\.agents\/skills \(1 skill\)/);
        assert.match(listPaths.stdout, /Linked agents/);
        assert.match(listPaths.stdout, /Grok Build \(Cursor\) +~\/\.cursor\/skills\/\* -> \.\.\/\.\.\/\.agents\/skills\/\* \(1 symlink\)/);

        const rem = await run(process.execPath, [bin, "skills", "remove", "--json"], { env });
        assert.ok(JSON.parse(rem.stdout).removed.length >= 2);
        assert.equal(existsSync(join(home, ".agents", "skills", "youtube-clipper")), false);
        assert.equal(existsSync(cursorLink), false);
        // Critical safety invariant: third-party skill in ~/.agents/skills MUST survive!
        assert.equal(existsSync(join(home, ".agents", "skills", "third-party-skill", "SKILL.md")), true);
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
});

test("raw TTY selector handles split ANSI escape chunks and update-check handles clock rollback", async () => {
    const input = new PassThrough();
    input.setRawMode = () => input;
    const output = new Writable({ write(_c, _e, cb) { cb(); } });
    const mockHosts = ["claude-code", "codex", "gemini"].map((id) => ({ id, name: id, present: true, skills: "/tmp/s", mcp: { kind: "manual", steps: [] }, signIn: "" }));
    const promise = setup.selectAgentsInteractive(mockHosts, input, output);
    // Send Down arrow split across 3 separate stream chunks: "\x1b", "[", "B", then Space + Enter
    input.write("\u001b");
    input.write("[");
    input.write("B");
    input.write(" \r");
    const chosen = await promise;
    assert.deepEqual(chosen.map((h) => h.id), ["claude-code", "gemini"]);

    // Clock rollback: cached checked_at in the future must NOT prevent refresh
    const dir = mkdtempSync(join(tmpdir(), "arcmira-clock-"));
    try {
        const now = Date.now();
        writeFileSync(join(dir, "update-check.json"), JSON.stringify({ checked_at: now + 3_600_000, latest: "0.0.1" }));
        let calls = 0;
        const latest = await updateCheck.latestVersion(dir, now, async () => (calls++, new Response(JSON.stringify({ version: "9.9.9" }))));
        assert.equal(calls, 1);
        assert.equal(latest, "9.9.9");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("selectAgentsInteractive sorts hosts in canonical priority order with upfront target paths, respects NO_COLOR, and never hoists Droid above flagship agents", async () => {
    const prevNoColor = process.env.NO_COLOR;
    const prevHome = process.env.HOME;
    process.env.NO_COLOR = "1";
    process.env.HOME = "/tmp/fakehome";
    try {
        const input = new PassThrough();
        input.setRawMode = () => input;
        let rendered = "";
        const output = new Writable({ write(chunk, _e, cb) { rendered += chunk.toString("utf8"); cb(); } });
        const mockHosts = [
            { id: "droid", name: "Droid", present: true, universal: true, skills: "/tmp/fakehome/.agents/skills", mcp: { kind: "json", path: "/tmp/fakehome/.droid/mcp.json", field: "mcpServers", entry: () => ({}) }, signIn: "" },
            { id: "grok-build-cursor", name: "Grok Build (Cursor)", present: true, skills: "/tmp/fakehome/.cursor/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "t3-code", name: "T3 Code", present: true, universal: true, skills: "/tmp/fakehome/.agents/skills", mcp: { kind: "json", path: "/tmp/fakehome/.t3/userdata/settings.json", field: "mcpServers", entry: () => ({}) }, signIn: "" },
            { id: "hermes-agent", name: "Hermes Agent", present: true, skills: "/tmp/fakehome/.hermes/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "opencode", name: "OpenCode", present: true, skills: "/tmp/fakehome/.config/opencode/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "antigravity", name: "Antigravity", present: true, skills: "/tmp/fakehome/.gemini/config/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "gemini", name: "Gemini CLI", present: true, skills: "/tmp/fakehome/.gemini/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "codex", name: "Codex", present: true, universal: true, skills: "/tmp/fakehome/.agents/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
            { id: "claude-code", name: "Claude Code", present: true, plugin: { knownMarketplaces: "/tmp/k", installedPlugins: "/tmp/i", settings: "/tmp/s" }, skills: "/tmp/fakehome/.claude/skills", mcp: { kind: "manual", steps: [] }, signIn: "" },
        ];
        const promise = setup.selectAgentsInteractive(mockHosts, input, output);
        input.write("\r");
        const chosen = await promise;
        assert.deepEqual(chosen.map((h) => h.id), [
            "claude-code",
            "codex",
            "antigravity",
            "gemini",
            "grok-build-cursor",
            "opencode",
            "hermes-agent",
            "t3-code",
            "droid",
        ]);
        assert.match(rendered, /Detected 9 local agents · Global \+ Canonical Symlink/);
        assert.match(rendered, /Claude Code +~\/\.claude\/skills/);
        assert.match(rendered, /Codex +~\/\.agents\/skills/);
        assert.match(rendered, /Antigravity +~\/\.gemini\/config\/skills/);
        assert.match(rendered, /T3 Code +~\/\.agents\/skills/);
        assert.match(rendered, /Droid +~\/\.agents\/skills/);
        assert.ok(rendered.indexOf("Antigravity") < rendered.indexOf("Droid"), "Droid must never hoist above Antigravity");
        assert.ok(rendered.indexOf("Hermes Agent") < rendered.indexOf("T3 Code"), "Hermes Agent comes before T3 Code");
        assert.ok(rendered.indexOf("T3 Code") < rendered.indexOf("Droid"), "T3 Code comes before Droid");
        assert.ok(rendered.endsWith("\n"));
        assert.doesNotMatch(rendered, /\x1b\[3[0-9]m/, "NO_COLOR suppresses ANSI color escapes");
    } finally {
        if (prevNoColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = prevNoColor;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
    }
});

test("arcmira clip --studio stays alive on ephemeral port, prints clipEngine=local URL, and shuts down on SIGINT", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [bin, "clip", "dQw4w9WgXcQ", "--start", "10", "--end", "25", "--studio", "--no-open", "--no-skills", "--port", "0", "--json"], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    try {
        const parsed = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`studio timed out; stdout=${stdout}`)), 10_000);
            child.stdout.on("data", (chunk) => {
                stdout += chunk.toString("utf8");
                try {
                    const obj = JSON.parse(stdout);
                    clearTimeout(timer);
                    resolve(obj);
                } catch {}
            });
            child.once("exit", (code) => {
                clearTimeout(timer);
                reject(new Error(`studio exited prematurely with code ${code}; stdout=${stdout}`));
            });
        });
        assert.equal(parsed.ok, true);
        assert.equal(parsed.studio, true);
        assert.ok(parsed.port > 0);
        assert.equal(parsed.url, `https://arcmira.com/watch?v=dQw4w9WgXcQ&clip=1&start=10&end=25&clipEngine=local&clipPort=${parsed.port}&src=cli`);
        // Confirm server stays alive and serves /health
        const health = await fetch(`http://127.0.0.1:${parsed.port}/health`);
        assert.equal(health.status, 200);
        const hj = await health.json();
        assert.equal(hj.engine, "arcmira-clipd");
        assert.equal(hj.port, parsed.port);
    } finally {
        child.kill("SIGINT");
        await new Promise((resolve) => child.once("exit", resolve));
    }
});

test("invalidateVisitorCache evicts disk yt-visitor.json cleanly on 403/410 retries", () => {
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const dir = mkdtempSync(join(tmpdir(), "arcmira-visitor-"));
    try {
        process.env.XDG_CONFIG_HOME = dir;
        const cacheFile = join(dir, "arcmira", "yt-visitor.json");
        mkdirSync(join(dir, "arcmira"), { recursive: true });
        writeFileSync(cacheFile, JSON.stringify({ visitorData: "CgTestVisitorData1234567890", cookie: "SOCS=CAI", fetchedAt: Date.now() }));
        assert.equal(existsSync(cacheFile), true);
        resolver.invalidateVisitorCache();
        assert.equal(existsSync(cacheFile), false, "evicts poisoned visitor file from disk");
    } finally {
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("arcmira clip open builds site watch URL without daemon and hides --studio-origin from public CLI", async () => {
    const res = await run(process.execPath, [bin, "clip", "open", "dQw4w9WgXcQ", "--start", "120.4", "--end", "148.2", "--no-open", "--json"]);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed, {
        ok: true,
        open: true,
        videoId: "dQw4w9WgXcQ",
        start: 120.4,
        end: 148.2,
        url: "https://arcmira.com/watch?v=dQw4w9WgXcQ&clip=1&start=120.4&end=148.2&src=cli",
    });

    // Leading-hyphen video ID + env-only ARCMIRA_STUDIO_ORIGIN override
    const preview = await run(process.execPath, [bin, "clip", "open", "-9LFj6YOK2U", "--start", "10", "--no-open", "--json"], {
        env: { ...process.env, ARCMIRA_STUDIO_ORIGIN: "https://preview.arcmira.com/" },
    });
    assert.equal(JSON.parse(preview.stdout).url, "https://preview.arcmira.com/watch?v=-9LFj6YOK2U&clip=1&start=10&src=cli");

    // --studio-origin is hidden from public --help and rejected as an unknown CLI option
    const clipHelp = await run(process.execPath, [bin, "clip", "--help"]);
    assert.doesNotMatch(clipHelp.stdout, /--studio-origin/);
    assert.match(clipHelp.stdout, /clip open/);
    await assert.rejects(
        run(process.execPath, [bin, "clip", "open", "dQw4w9WgXcQ", "--studio-origin", "https://evil.example", "--no-open"]),
        (err) => err.code === 2 && /Unknown option '--studio-origin'/.test(err.stderr),
    );
});
