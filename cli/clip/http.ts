import http from "node:http";
import https from "node:https";
import { availableParallelism } from "node:os";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { ClipError } from "./types";

const MAX_REDIRECTS = 3;
const MIN_CHUNK_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024; // Stays safely below the 10 MiB GVS throttle cliff.
const MAX_RETRIES = 2;

const httpsV4Agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8, maxFreeSockets: 8, family: 4 });
const httpsAnyAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8, maxFreeSockets: 8 });
const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 8, maxFreeSockets: 8 });

let preferIpv4 = true;

export function closeHttpPools(): void {
    httpsV4Agent.destroy();
    httpsAnyAgent.destroy();
    httpAgent.destroy();
}

export function optimalConcurrency(taskCount: number): number {
    const cpu = typeof availableParallelism === "function" ? availableParallelism() : 4;
    const cap = Math.min(8, Math.max(4, cpu));
    return Math.max(1, Math.min(cap, taskCount));
}

export function chooseChunkSize(totalBytes: number): number {
    if (totalBytes <= MIN_CHUNK_BYTES) return totalBytes;
    const target = Math.ceil(totalBytes / 6);
    return Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, target));
}

export type HttpResponse = {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
};

export type RequestOptions = {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    timeoutMs?: number;
    headersTimeoutMs?: number;
    retries?: number;
    decompress?: boolean;
    maxBytes?: number;
    signal?: AbortSignal;
};

function isIpv4Unavailable(err: unknown): boolean {
    const code = (err as { code?: string })?.code;
    return code === "ENETUNREACH" || code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT";
}

function isRetryableError(err: unknown): boolean {
    if (err instanceof ClipError) {
        if (err.code === "bad_protocol" || err.code === "bad_redirect" || err.code === "unexpected_length") return false;
        return err.statusCode >= 500 || err.statusCode === 429;
    }
    const code = (err as { code?: string })?.code;
    if (code === "ABORT_ERR" || (err as Error)?.name === "AbortError") return false;
    return true;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === "cookie" || lower === "authorization" || lower === "proxy-authorization" || lower === "x-goog-visitor-id" || lower === "host") {
            continue;
        }
        out[k] = v;
    }
    return out;
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === "content-length" || lower === "content-type" || lower === "transfer-encoding") {
            continue;
        }
        out[k] = v;
    }
    return out;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error("aborted"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function singleRequest(urlStr: string, opts: RequestOptions, useIpv4: boolean, redirectsLeft = MAX_REDIRECTS, deadline?: number): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
        if (opts.signal?.aborted) return reject(opts.signal.reason ?? new Error("aborted"));
        const effectiveDeadline = deadline ?? (opts.timeoutMs ? Date.now() + opts.timeoutMs : undefined);
        const remainingTimeout = effectiveDeadline !== undefined ? effectiveDeadline - Date.now() : undefined;
        if (remainingTimeout !== undefined && remainingTimeout <= 0) {
            return reject(new Error(`request timed out after ${opts.timeoutMs ?? 0}ms`));
        }
        const parsed = new URL(urlStr);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return reject(new ClipError(`unsupported redirect protocol ${parsed.protocol}`, 502, "bad_protocol"));
        }
        const isHttps = parsed.protocol === "https:";
        const mod = isHttps ? https : http;
        const agent = isHttps ? (useIpv4 ? httpsV4Agent : httpsAnyAgent) : httpAgent;
        const headers: Record<string, string> = { ...(opts.headers ?? {}) };
        if (opts.body !== undefined && !headers["content-length"] && !headers["Content-Length"]) {
            headers["content-length"] = String(Buffer.byteLength(opts.body));
        }

        let settled = false;
        let headersTimer: ReturnType<typeof setTimeout> | undefined;
        const clearTimers = () => {
            if (timer) clearTimeout(timer);
            if (headersTimer) { clearTimeout(headersTimer); headersTimer = undefined; }
            opts.signal?.removeEventListener("abort", onAbort);
        };
        const done = (err: unknown, res?: HttpResponse) => {
            if (settled) return;
            settled = true;
            clearTimers();
            if (err) reject(err);
            else resolve(res!);
        };

        const req = mod.request(
            parsed,
            { method: opts.method ?? "GET", headers, agent },
            (res) => {
                if (headersTimer) { clearTimeout(headersTimer); headersTimer = undefined; }
                const status = res.statusCode ?? 0;
                const loc = res.headers.location;
                const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
                if (isRedirect && loc && redirectsLeft > 0) {
                    res.resume();
                    let nextParsed: URL;
                    try {
                        nextParsed = new URL(loc, parsed);
                    } catch {
                        done(new ClipError(`invalid redirect location "${loc}"`, 502, "bad_redirect"));
                        return;
                    }
                    const method = (opts.method ?? "GET").toUpperCase();
                    const dropBody = status === 303
                        ? method !== "GET" && method !== "HEAD"
                        : (status === 301 || status === 302) && method === "POST";
                    let nextHeaders = opts.headers;
                    if (nextHeaders && nextParsed.origin !== parsed.origin) {
                        nextHeaders = stripSensitiveHeaders(nextHeaders);
                    }
                    if (nextHeaders && dropBody) {
                        nextHeaders = stripBodyHeaders(nextHeaders);
                    }
                    const nextOpts: RequestOptions = {
                        ...opts,
                        ...(nextHeaders ? { headers: nextHeaders } : {}),
                        ...(dropBody ? { method: "GET", body: undefined } : {}),
                    };
                    clearTimers();
                    singleRequest(nextParsed.toString(), nextOpts, useIpv4, redirectsLeft - 1, effectiveDeadline).then((r) => done(null, r), (e) => done(e));
                    return;
                }
                const cl = Number(res.headers["content-length"] ?? 0);
                if (opts.maxBytes && cl > opts.maxBytes) {
                    res.destroy();
                    done(new ClipError(`upstream response ${cl} bytes exceeds expected limit ${opts.maxBytes}`, 502, "unexpected_length"));
                    return;
                }
                const chunks: Buffer[] = [];
                let total = 0;
                res.on("data", (chunk: Buffer) => {
                    total += chunk.byteLength;
                    if (opts.maxBytes && total > opts.maxBytes) {
                        res.destroy();
                        done(new ClipError(`upstream stream exceeded limit ${opts.maxBytes} bytes`, 502, "unexpected_length"));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on("end", () => {
                    if (!res.complete) {
                        done(new ClipError("upstream response truncated", 502, "truncated_response"));
                        return;
                    }
                    try {
                        let body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
                        if (opts.decompress) {
                            const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
                            const zopts = opts.maxBytes ? { maxOutputLength: opts.maxBytes } : undefined;
                            if (enc === "br") body = brotliDecompressSync(body, zopts);
                            else if (enc === "gzip") body = gunzipSync(body, zopts);
                            else if (enc === "deflate") body = inflateSync(body, zopts);
                        }
                        done(null, { status, headers: res.headers, body });
                    } catch (err) {
                        done(err);
                    }
                });
                res.on("close", () => {
                    if (!settled && !res.complete) {
                        done(new ClipError("upstream response truncated", 502, "truncated_response"));
                    }
                });
                res.on("error", (err) => done(err));
            },
        );

        const onAbort = () => {
            req.destroy();
            done(opts.signal?.reason ?? new Error("request aborted"));
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });

        const timer = remainingTimeout !== undefined
            ? setTimeout(() => {
                req.destroy();
                done(new Error(`request timed out after ${opts.timeoutMs ?? remainingTimeout}ms`));
            }, remainingTimeout)
            : undefined;
        timer?.unref?.();

        if (opts.headersTimeoutMs) {
            headersTimer = setTimeout(() => {
                req.destroy();
                done(new Error(`response headers timed out after ${opts.headersTimeoutMs}ms`));
            }, opts.headersTimeoutMs);
            headersTimer.unref?.();
        }

        req.on("error", (err) => done(err));
        if (opts.body !== undefined) req.write(opts.body);
        req.end();
    });
}

export async function httpRequest(urlStr: string, opts: RequestOptions = {}): Promise<HttpResponse> {
    const maxRetries = opts.retries ?? MAX_RETRIES;
    let lastError: unknown;
    let ipv4FallbackTried = false;
    for (let attempt = 0; attempt <= maxRetries; ) {
        try {
            const res = await singleRequest(urlStr, opts, preferIpv4);
            if (res.status >= 500 || res.status === 429) {
                throw new ClipError(`upstream HTTP ${res.status}`, res.status, "upstream_http");
            }
            return res;
        } catch (err) {
            lastError = err;
            if (preferIpv4 && !ipv4FallbackTried && isIpv4Unavailable(err)) {
                preferIpv4 = false;
                ipv4FallbackTried = true;
                continue;
            }
            if (attempt >= maxRetries || !isRetryableError(err) || opts.signal?.aborted) break;
            attempt++;
            const delay = 120 * attempt + Math.floor(Math.random() * 80);
            try {
                await sleepAbortable(delay, opts.signal);
            } catch (abortErr) {
                lastError = abortErr;
                break;
            }
        }
    }
    throw lastError ?? new ClipError("upstream request failed", 502, "upstream_failed");
}

function isGoogleVideo(urlStr: string): boolean {
    try {
        return new URL(urlStr).hostname.endsWith(".googlevideo.com");
    } catch {
        return false;
    }
}

function appendRangeQuery(urlStr: string, start: number, end: number): string {
    // String-append so existing signed query parameters are never re-encoded or reordered.
    const sep = urlStr.includes("?") ? "&" : "?";
    return `${urlStr}${sep}range=${start}-${end}`;
}

function rangeLength(start: number, end: number): number {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || !Number.isSafeInteger(end - start + 1)) {
        throw new ClipError("invalid byte range", 400, "invalid_range");
    }
    return end - start + 1;
}

function checkedRange(res: HttpResponse, start: number, end: number): Buffer {
    const cr = String(res.headers["content-range"] ?? "");
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(cr);
    if (!match) {
        throw new ClipError(`missing or invalid Content-Range "${cr}"`, 502, "bad_content_range");
    }
    const rStart = Number(match[1]);
    const rEnd = Number(match[2]);
    const total = match[3] === "*" ? undefined : Number(match[3]);
    const spanLen = rEnd - rStart + 1;
    const validEnd = rEnd === end || (total !== undefined && rEnd === total - 1 && rEnd <= end);
    if ((total !== undefined && (!Number.isSafeInteger(total) || total <= rEnd)) ||
        rStart !== start || rEnd < rStart || !validEnd || res.body.byteLength !== spanLen) {
        throw new ClipError(`unexpected Content-Range "${cr}" (body ${res.body.byteLength}B) for bytes ${start}-${end}`, 502, "bad_content_range");
    }
    return res.body;
}

/**
 * Fetch an exact inclusive byte range [start..end] with upstream validation.
 * On googlevideo.com uses &range=start-end (measured fastest unthrottled path) with strict length
 * validation and automatic fallback to HTTP Range header (206 + Content-Range check).
 */
export async function fetchByteRange(
    urlStr: string,
    start: number,
    end: number,
    headers: Record<string, string>,
    signal?: AbortSignal,
): Promise<Buffer> {
    const expectedLen = rangeLength(start, end);
    // Allow small slack only when end could exceed EOF on speculative head probes; reject giant 200 full files.
    const maxBytes = expectedLen + 1024;

    if (isGoogleVideo(urlStr)) {
        try {
            const rangedUrl = appendRangeQuery(urlStr, start, end);
            const res = await httpRequest(rangedUrl, { headers, timeoutMs: 15_000, headersTimeoutMs: 4_000, maxBytes, signal });
            if (res.status === 206) return checkedRange(res, start, end);
            if (res.status === 200 && res.body.byteLength === expectedLen) return res.body;
            if (res.status === 403 || res.status === 410) {
                throw new ClipError(`media request failed ${res.status}`, res.status, "media_forbidden");
            }
        } catch (err) {
            if (err instanceof ClipError && (err.statusCode === 403 || err.statusCode === 410)) throw err;
            if (signal?.aborted) throw err;
            // Fall through to standard HTTP Range header.
        }
    }

    const res = await httpRequest(urlStr, {
        headers: { ...headers, Range: `bytes=${start}-${end}` },
        timeoutMs: 15_000,
        headersTimeoutMs: 4_000,
        maxBytes,
        signal,
    });
    if (res.status === 206) return checkedRange(res, start, end);
    if (res.status === 200 && start === 0 && res.body.byteLength > 0 && res.body.byteLength <= expectedLen) {
        return res.body;
    }
    throw new ClipError(`media request failed ${res.status}`, res.status === 403 || res.status === 410 ? res.status : 502, "media_http");
}

export type SpanTask = {
    url: string;
    start: number;
    end: number;
    headers: Record<string, string>;
};

/**
 * Fetch multiple byte spans (e.g. interleaved video + audio missing segment ranges) in one shared
 * bounded-concurrency worker pool with adaptive chunking (<= 4 MiB) and fail-fast cancellation.
 */
export async function fetchSpansParallel(spans: SpanTask[], signal?: AbortSignal): Promise<Buffer[]> {
    signal?.throwIfAborted();
    if (spans.length === 0) return [];
    const totalBytes = spans.reduce((sum, s) => sum + rangeLength(s.start, s.end), 0);
    const chunkSize = chooseChunkSize(totalBytes);

    type Piece = { spanIndex: number; pieceIndex: number; url: string; start: number; end: number; headers: Record<string, string> };
    const pieces: Piece[] = [];
    const spanPieceCounts = new Array<number>(spans.length).fill(0);

    for (let si = 0; si < spans.length; si++) {
        const span = spans[si];
        let pi = 0;
        for (let p = span.start; p <= span.end; p += chunkSize) {
            pieces.push({
                spanIndex: si,
                pieceIndex: pi++,
                url: span.url,
                start: p,
                end: Math.min(span.end, p + chunkSize - 1),
                headers: span.headers,
            });
        }
        spanPieceCounts[si] = pi;
    }

    const spanBuffers: Buffer[][] = spanPieceCounts.map((count) => new Array<Buffer>(count));
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort(signal?.reason);
    signal?.addEventListener("abort", onParentAbort, { once: true });

    let next = 0;
    const workers = optimalConcurrency(pieces.length);
    const runWorker = async () => {
        while (!localAbort.signal.aborted) {
            const idx = next++;
            if (idx >= pieces.length) return;
            const piece = pieces[idx];
            const buf = await fetchByteRange(piece.url, piece.start, piece.end, piece.headers, localAbort.signal);
            // EOF is valid on a track probe, but indexed segments must be complete.
            if (buf.byteLength !== piece.end - piece.start + 1) {
                throw new ClipError("incomplete media segment", 502, "bad_content_range");
            }
            spanBuffers[piece.spanIndex][piece.pieceIndex] = buf;
        }
    };

    try {
        await Promise.all(Array.from({ length: workers }, () => runWorker()));
    } catch (err) {
        localAbort.abort(err);
        throw err;
    } finally {
        signal?.removeEventListener("abort", onParentAbort);
    }

    signal?.throwIfAborted();
    return spanBuffers.map((parts) => (parts.length === 1 ? parts[0] : Buffer.concat(parts)));
}
