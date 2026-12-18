import { spawn } from "node:child_process";
import { rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createClipServer } from "./server";
import { hasFfmpeg, makeClip, shutdownClipEngine } from "./engine";
import { closeHttpPools, httpRequest } from "./http";
import { parseQuality, parseTimestamp, parseVideoId, validateWindow } from "./parse";
import { detectYtDlp } from "./resolver";
import type { Quality } from "./types";

async function probeRunningDaemon(port: number): Promise<{ running: boolean; port: number }> {
    try {
        const res = await httpRequest(`http://127.0.0.1:${port}/health`, { timeoutMs: 180, retries: 0 });
        if (res.status === 200) {
            const parsed = JSON.parse(res.body.toString("utf8")) as { engine?: string; port?: number };
            if (parsed.engine === "arcmira-clipd") {
                return { running: true, port: parsed.port ?? port };
            }
        }
    } catch {}
    return { running: false, port };
}

function listenWithFallback(port: number, host: string, allowEphemeralFallback: boolean) {
    const server = createClipServer(port, host);
    return new Promise<{ server: ReturnType<typeof createClipServer>; port: number }>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
            if (allowEphemeralFallback && err.code === "EADDRINUSE" && port !== 0) {
                server.removeListener("error", onError);
                server.once("error", reject);
                server.listen(0, host, () => {
                    const addr = server.address();
                    resolve({ server, port: addr && typeof addr === "object" ? addr.port : 0 });
                });
                return;
            }
            reject(err);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
            server.removeListener("error", onError);
            const addr = server.address();
            resolve({ server, port: addr && typeof addr === "object" ? addr.port : port });
        });
    });
}

function openBrowser(url: string): void {
    try {
        if (process.platform === "darwin") {
            const child = spawn("open", [url], { stdio: "ignore", detached: true });
            child.unref();
        } else if (process.platform === "win32") {
            const child = spawn("cmd.exe", ["/c", "start", "", url], { stdio: "ignore", detached: true });
            child.unref();
        } else {
            const child = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
            child.unref();
        }
    } catch {}
}

function installShutdownHandlers(server: ReturnType<typeof createClipServer>): void {
    let closing = false;
    const shutdown = () => {
        if (closing) return;
        closing = true;
        shutdownClipEngine();
        server.close(() => process.exit(0));
        const force = setTimeout(() => process.exit(0), 1500);
        force.unref();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}

async function writeAtomicFile(targetPath: string, data: Buffer): Promise<void> {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
        await writeFile(tmp, data);
        await rename(tmp, targetPath);
    } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
    }
}

export async function doctor(): Promise<Record<string, unknown>> {
    const [ffmpeg, ytdlp, daemon] = await Promise.all([
        hasFfmpeg(),
        detectYtDlp(true),
        probeRunningDaemon(47891),
    ]);
    closeHttpPools();
    return {
        ok: ffmpeg,
        engine: "arcmira-clipd",
        ffmpeg,
        ytDlp: ytdlp.installed,
        ytDlpVersion: ytdlp.version,
        resolver: "innertube-visionos",
        port: 47891,
        daemonRunning: daemon.running,
        install: ffmpeg ? undefined : "Install ffmpeg with brew install ffmpeg, apt install ffmpeg, or winget install Gyan.FFmpeg",
    };
}

export async function runClip(positionals: string[], values: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (positionals[0] === "doctor") return doctor();

    if (positionals[0] === "serve") {
        const port = Number(values.port ?? 47891);
        const host = String(values.host ?? "127.0.0.1");
        if (host !== "127.0.0.1") throw new Error("clip server only binds to 127.0.0.1");
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${values.port}`);
        const bound = await listenWithFallback(port, host, false);
        (globalThis as Record<string, unknown>).__arcmiraClipKeepAlive = true;
        installShutdownHandlers(bound.server);
        const result: Record<string, unknown> = { ok: true, engine: "arcmira-clipd", host, port: bound.port };
        Object.defineProperty(result, "server", { value: bound.server, enumerable: false });
        return result;
    }

    if (positionals[0] === "open") {
        const openInput = positionals[1];
        if (!openInput) throw new Error("clip open needs a video id or URL");
        const id = parseVideoId(openInput);
        const origin = (process.env.ARCMIRA_STUDIO_ORIGIN ?? "https://arcmira.com").replace(/\/+$/, "");
        const params = new URLSearchParams({ v: id, clip: "1" });
        let startOut: number | undefined;
        let endOut: number | undefined;
        if (values.start !== undefined && values.end !== undefined) {
            const win = validateWindow(parseTimestamp(String(values.start)), parseTimestamp(String(values.end)));
            startOut = win.start;
            endOut = win.end;
            params.set("start", String(win.start));
            params.set("end", String(win.end));
        } else if (values.start !== undefined) {
            startOut = parseTimestamp(String(values.start));
            params.set("start", String(startOut));
        } else if (values.end !== undefined) {
            throw new Error("clip open --end requires --start");
        }
        params.set("src", "cli");
        const target = `${origin}/watch?${params.toString()}`;
        if (!values["no-open"]) openBrowser(target);
        return {
            ok: true,
            open: true,
            videoId: id,
            ...(startOut !== undefined ? { start: startOut } : {}),
            ...(endOut !== undefined ? { end: endOut } : {}),
            url: target,
        };
    }

    const input = positionals[0];
    if (!input) throw new Error("clip needs a video id or URL");

    const id = parseVideoId(input);
    const start = parseTimestamp(String(values.start ?? "0"));
    const end = parseTimestamp(String(values.end ?? "0"));
    const quality: Quality = parseQuality(typeof values.quality === "string" ? values.quality : undefined);
    const win = validateWindow(start, end);

    if (values.studio) {
        const requestedPort = Number(values.port ?? 47891);
        if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
            throw new Error(`invalid port: ${values.port}`);
        }
        const origin = (process.env.ARCMIRA_STUDIO_ORIGIN ?? "https://arcmira.com").replace(/\/+$/, "");

        const existing = requestedPort !== 0 ? await probeRunningDaemon(requestedPort) : { running: false, port: requestedPort };
        if (existing.running) {
            const target = `${origin}/watch?v=${id}&clip=1&start=${win.start}&end=${win.end}&clipEngine=local&clipPort=${existing.port}&src=cli`;
            if (!values["no-open"]) openBrowser(target);
            closeHttpPools();
            return { ok: true, videoId: id, start: win.start, end: win.end, quality, port: existing.port, url: target, reused: true, studio: true };
        }

        const bound = await listenWithFallback(requestedPort, "127.0.0.1", true);
        (globalThis as Record<string, unknown>).__arcmiraClipKeepAlive = true;
        installShutdownHandlers(bound.server);

        const target = `${origin}/watch?v=${id}&clip=1&start=${win.start}&end=${win.end}&clipEngine=local&clipPort=${bound.port}&src=cli`;
        if (!values["no-open"]) openBrowser(target);

        const result: Record<string, unknown> = {
            ok: true,
            videoId: id,
            start: win.start,
            end: win.end,
            quality,
            port: bound.port,
            url: target,
            reused: false,
            studio: true,
        };
        Object.defineProperty(result, "server", { value: bound.server, enumerable: false });
        return result;
    }

    const showProgress = Boolean(!values.json && process.stderr.isTTY);
    const useColorErr = showProgress && !process.env.NO_COLOR;
    let showedPhase = false;
    const onProgress = showProgress
        ? (phase: string) => {
            showedPhase = true;
            const text = useColorErr ? `\x1b[2m${phase}\x1b[0m` : phase;
            process.stderr.write(`\r\x1b[2K${text}`);
        }
        : undefined;
    const started = performance.now();

    if (!values.json) {
        process.stderr.write("You need the rights to download, cut or reuse this video. Arcmira finds the moment and gives you the link and the seconds. It grants no rights to the video.\n");
    }
    const useExact = values.fast ? false : Boolean(values.exact ?? values.output);
    try {
        const clip = await makeClip({ videoId: id, start: win.start, end: win.end, quality, exact: useExact, mode: "clip", onProgress });
        if (values.output) {
            await writeAtomicFile(String(values.output), clip.data);
        }
        if (showedPhase) process.stderr.write("\r\x1b[2K");
        const elapsedMs = Math.round(performance.now() - started);
        let setupTip = false;
        if (!values["no-skills"] && !values.json && process.stdout.isTTY) {
            try {
                const { readSkillLock } = await import("../setup.js");
                const home = process.env.HOME || process.env.USERPROFILE || homedir();
                setupTip = !readSkillLock(home);
            } catch {}
        }
        return {
            ok: true,
            videoId: id,
            start: win.start,
            end: win.end,
            requestedDuration: Number(win.duration.toFixed(3)),
            actualStart: Number(clip.actualStart.toFixed(3)),
            actualEnd: Number(clip.actualEnd.toFixed(3)),
            duration: Number(clip.duration.toFixed(3)),
            quality: clip.quality,
            requestedQuality: clip.requestedQuality,
            actualQuality: clip.actualQuality,
            width: clip.width,
            height: clip.height,
            itag: clip.itag,
            ...(clip.qualityDowngraded ? { qualityDowngraded: true, warning: clip.warning } : {}),
            exact: clip.exact,
            mode: clip.exact ? "smart-cut" : "stream-copy",
            bytes: clip.data.length,
            elapsedMs,
            resolver: clip.resolver,
            cache: clip.cache,
            output: values.output ?? null,
            ...(setupTip ? { setupTip: true } : {}),
        };
    } catch (err) {
        if (showedPhase) process.stderr.write("\r\x1b[2K");
        throw err;
    } finally {
        closeHttpPools();
    }
}

export { createClipServer, parseByteRange } from "./server";
export { formatClock, formatDecimalMb, formatPrewarmWindow, parseVideoId, parseTimestamp, parseQuality, normalizeWindow, studioWindow } from "./parse";
export { parseSidx, findInitAndSidxBounds, selectSidxWindow } from "./sidx";
export { classifyStreamQuality, parseInnerTubePlayer, resolveInnerTube, resolveStreams, resolveVisionOs, resolveYtDlp, extractVisitorData, detectYtDlp } from "./resolver";
export { WindowCache, ClipStore, windowKey } from "./cache";
export { shutdownClipEngine, clearClipState } from "./engine";
