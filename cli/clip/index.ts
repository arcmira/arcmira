import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createClipServer } from "./server";
import { hasFfmpeg, makeClip, prewarm, shutdownClipEngine } from "./engine";
import { closeHttpPools, httpRequest } from "./http";
import { formatPrewarmWindow, parseQuality, parseTimestamp, parseVideoId, studioWindow, validateWindow } from "./parse";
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

    const input = positionals[0];
    if (!input) throw new Error("clip needs a video id or URL");

    if (!values["no-skills"] && !values.json && process.stdin.isTTY && process.stderr.isTTY) {
        const { readSkillLock, hosts, installCanonicalSkills } = await import("../setup.js");
        const home = process.env.HOME || process.env.USERPROFILE || homedir();
        if (!readSkillLock(home)) {
            const { createInterface } = await import("node:readline/promises");
            const rl = createInterface({ input: process.stdin, output: process.stderr });
            const answer = (await rl.question("Install Arcmira skills and MCP wiring for detected agents? [Y/n] ")).trim();
            rl.close();
            if (!/^n/i.test(answer)) {
                const skillsDir = join(__dirname, "..", "..", "..", "skills");
                const skills = readdirSync(skillsDir)
                    .filter((name) => {
                        try { return Boolean(readFileSync(join(skillsDir, name, "SKILL.md"))); } catch { return false; }
                    })
                    .map((name) => ({ name, content: readFileSync(join(skillsDir, name, "SKILL.md"), "utf8") }));
                installCanonicalSkills(hosts().filter((h) => h.present), skills);
            }
        }
    }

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
        const padded = studioWindow(win.start, win.end);
        const origin = String(values["studio-origin"] ?? process.env.ARCMIRA_STUDIO_ORIGIN ?? "https://arcmira.com").replace(/\/+$/, "");

        const existing = requestedPort !== 0 ? await probeRunningDaemon(requestedPort) : { running: false, port: requestedPort };
        if (existing.running) {
            const target = `${origin}/watch?v=${id}&clip=1&start=${win.start}&end=${win.end}&clipEngine=local&clipPort=${existing.port}&src=cli`;
            // Trigger prewarm on the running daemon (returns 202 in ~1ms) and open browser immediately.
            if (!values["no-open"]) openBrowser(target);
            await httpRequest(
                `http://127.0.0.1:${existing.port}/prewarm?v=${encodeURIComponent(id)}&start=${padded.start}&end=${padded.end}&quality=${quality}`,
                { timeoutMs: 1_000, retries: 0 },
            ).catch(() => {});
            closeHttpPools();
            return { ok: true, videoId: id, start: win.start, end: win.end, quality, port: existing.port, url: target, reused: true, studio: true, prewarm: padded };
        }

        // Start prewarming the padded window BEFORE opening the browser so network I/O overlaps Chrome boot!
        const prewarmStart = performance.now();
        const prewarmJob = prewarm({ videoId: id, start: padded.start, end: padded.end, quality, mode: "window" });
        const bound = await listenWithFallback(requestedPort, "127.0.0.1", true);
        (globalThis as Record<string, unknown>).__arcmiraClipKeepAlive = true;
        installShutdownHandlers(bound.server);

        const target = `${origin}/watch?v=${id}&clip=1&start=${win.start}&end=${win.end}&clipEngine=local&clipPort=${bound.port}&src=cli`;
        if (!values["no-open"]) openBrowser(target);

        if (!values.json && process.stdout.isTTY) {
            const useColor = !process.env.NO_COLOR;
            const green = (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);
            const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
            void prewarmJob.then((res) => {
                if (!res.ok) return;
                const sec = ((performance.now() - prewarmStart) / 1000).toFixed(1);
                const range = formatPrewarmWindow(padded, res);
                process.stdout.write(`${green("✓")} Prewarmed ${quality} window (${range}) ${dim(`in ${sec}s`)}\n`);
            });
        }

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
            prewarm: padded,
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

    const useExact = values.fast ? false : Boolean(values.exact ?? values.output);
    try {
        const clip = await makeClip({ videoId: id, start: win.start, end: win.end, quality, exact: useExact, mode: "clip", onProgress });
        if (values.output) {
            await writeAtomicFile(String(values.output), clip.data);
        }
        if (showedPhase) process.stderr.write("\r\x1b[2K");
        const elapsedMs = Math.round(performance.now() - started);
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
            width: clip.width,
            height: clip.height,
            itag: clip.itag,
            exact: clip.exact,
            mode: clip.exact ? "smart-cut" : "stream-copy",
            bytes: clip.data.length,
            elapsedMs,
            resolver: clip.resolver,
            cache: clip.cache,
            output: values.output ?? null,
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
export { parseInnerTubePlayer, resolveInnerTube, resolveVisionOs, resolveYtDlp, extractVisitorData, detectYtDlp } from "./resolver";
export { WindowCache, ClipStore, windowKey } from "./cache";
export { shutdownClipEngine, clearClipState } from "./engine";
