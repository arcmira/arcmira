import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { js } from "@anomaly/tear/host/js";
import { assert, choice, expect, service, test, type TestAction, type ResponseSpec } from "@anomaly/tear/mbt";

const load = createRequire(import.meta.url);
const outcomes = {
    range: "cdef", short: "bad_content_range", total: "bad_content_range", eof: "cde", empty200: "media_http",
    cancel: "aborted", timeout: "timeout", busy: "cdef", unavailable: "cdef", exhaust: "upstream_http",
    parallel: "cdefab", incomplete: "bad_content_range", upper: "cdef",
    redirectPost: "ok-redirect", badLocation: "bad_redirect", badProto: "bad_protocol",
    feedback: "saved", manifest: "ok", broken: "invalid_json", mismatch: "sha256_mismatch", unchanged: "not_modified",
};
type Scenario = keyof typeof outcomes;
const content = "# Sample";
const digest = createHash("sha256").update(content).digest("hex");

const client = js({
    engine: "node",
    start({ urls }) {
        const { ArcmiraClient } = load("../../dist/cjs/index.js") as typeof import("../../src/index");
        const { OPERATIONS } = load("../../dist/cli/operations.js") as typeof import("../../cli/operations");
        return {
            api: new ArcmiraClient({ apiKey: "test-key", baseUrl: urls.remote, maxRetries: 1 }),
            feedback: OPERATIONS.find(op => op.operationId === "submit_feedback")!,
            skills: load("../../dist/cli/skills-sync.js") as typeof import("../../cli/skills-sync"),
            http: load("../../dist/cli/clip/http.js") as typeof import("../../cli/clip/http"),
        };
    },
    async act({ api, feedback, skills, http }, scenario: Scenario, { urls }) {
        if (scenario === "feedback") {
            const result = await api.feedback.submit({ "Idempotency-Key": "receipt-1", type: "experience", category: "other", notes: "sample" });
            return { result, path: feedback.path, method: feedback.method };
        }
        if (["manifest", "broken", "mismatch", "unchanged"].includes(scenario)) {
            const result = await skills.fetchSkillsManifest({
                baseUrl: urls.remote, surface: "cli_default", cliVersion: "1.0.0", env: {}, etag: '"old"', currentRev: "r1",
            });
            return result.status === "fallback" ? result.reason : result;
        }
        const url = urls.remote + "/track";
        try {
            if (scenario === "timeout") {
                // A referenced timer drives virtual time past the client's unreferenced deadline.
                const wake = setTimeout(() => {}, 501);
                try {
                    await http.httpRequest(url, { headersTimeoutMs: 500, retries: 0 });
                    return "completed";
                } finally {
                    clearTimeout(wake);
                }
            }
            if (scenario === "redirectPost") {
                const res = await http.httpRequest(url, {
                    method: "POST",
                    body: JSON.stringify({ secret: 1 }),
                    headers: {
                        authorization: "Bearer secret-token",
                        cookie: "sid=1",
                        "x-goog-visitor-id": "vis_1",
                        "content-type": "application/json",
                        "x-redirect-to": urls.other + "/dest",
                    },
                    retries: 0,
                });
                return res.body.toString();
            }
            if (scenario === "badLocation" || scenario === "badProto") {
                await http.httpRequest(url, { retries: 2 });
                return "completed";
            }
            if (scenario === "empty200") {
                return (await http.fetchByteRange(url, 0, 5, {})).toString();
            }
            if (scenario === "cancel" || scenario === "parallel" || scenario === "incomplete") {
                const signal = scenario === "cancel" ? AbortSignal.abort() : undefined;
                const spans = [{ url, start: 2, end: 5, headers: {} }];
                if (scenario === "parallel") spans.push({ url, start: 0, end: 1, headers: {} });
                return (await http.fetchSpansParallel(spans, signal)).map(b => b.toString()).join("");
            }
            return (await http.fetchByteRange(url, 2, 5, {})).toString();
        } catch (error) {
            if (error instanceof Error && error.message.includes("headers timed out")) return "timeout";
            if (error instanceof Error && error.name === "AbortError") return "aborted";
            return (error as { code?: string }).code ?? String(error);
        }
    },
    stop: ({ http }) => http.closeHttpPools(),
});

function answer(s: Scenario, attempt: number, range: unknown, svc: string, nextUrl: unknown): ResponseSpec {
    if (s === "redirectPost") {
        if (svc === "remote") return { status: 303, headers: { Location: String(nextUrl) } };
        return { status: 200, text: "ok-redirect" };
    }
    if (s === "badLocation") return { status: 302, headers: { Location: "http://[::1" } };
    if (s === "badProto") return { status: 302, headers: { Location: "file:///etc/passwd" } };
    if (s === "empty200") return { status: 200, text: "" };
    if (s === "feedback") return attempt === 1 ? { status: 429, headers: { "Retry-After": "1" } } : { status: 200, json: { status: "saved" } };
    if (s === "broken") return { status: 200, text: "{" };
    if (s === "unchanged") return { status: 304 };
    if (s === "manifest" || s === "mismatch") {
        const sha256 = s === "manifest" ? digest : "0".repeat(64);
        return { status: 200, json: { schema_version: 1, rev: "r2", skills: [{ slug: "sample", content, sha256 }] } };
    }
    if (s === "exhaust" || (attempt < 3 && (s === "busy" || s === "unavailable"))) return { status: s === "busy" ? 429 : 503 };
    if (range === "bytes=0-1") return { status: 206, text: "ab", headers: { "Content-Range": "bytes 0-1/8" } };
    const eof = s === "eof" || s === "incomplete";
    const span = s === "total" ? "2-5/5" : eof ? "2-4/5" : "2-5/8";
    return { status: 206, headers: { "Content-Range": (s === "upper" ? "Bytes " : "bytes ") + span }, text: s === "short" || eof ? "cde" : "cdef" };
}

type State = { attempts: number; scenario?: Scenario; remaining: string[] };
export default test<TestAction, State, { client: typeof client }>({
    id: "network",
    hosts: { client },
    services: ["remote", "other"],
    links: { client: ["remote", "other"] },
    horizonMs: 1200,
    maxSteps: 4 * Object.keys(outcomes).length,
    state: () => ({ attempts: 0, remaining: Object.keys(outcomes) }),
    choices(w) {
        const { scenario, attempts, remaining } = w.state;
        if (!scenario) return remaining.map(s => choice({ client: s }));
        return w.calls.map(call => choice(service(call.service, call.id, answer(scenario, attempts + 1, call.headers.range, call.service, call.headers["x-redirect-to"]))));
    },
    act(w, action) {
        if ("client" in action) {
            w.state.scenario = action.client as Scenario;
            w.hosts.client.send(w.state.scenario);
            return;
        }
        const svc = "other" in action ? "other" : "remote";
        const { call, part } = action[svc] as { call: string; part: ResponseSpec };
        const req = w.calls.find(c => c.id === call)!;
        if (w.state.scenario === "feedback") {
            expect(req.method, "mutation-method").toEqual("POST");
            expect(req.path, "mutation-path").toEqual("/v1/feedback");
            expect(req.headers.authorization, "bearer").toEqual("Bearer test-key");
            expect(req.headers["idempotency-key"], "receipt").toEqual("receipt-1");
            expect(req.body, "mutation-body").toEqual({ type: "experience", category: "other", notes: "sample" });
        } else if (w.state.scenario === "redirectPost") {
            if (svc === "other") {
                expect(req.method, "redirect-303-get").toEqual("GET");
                assert(!req.headers.authorization, "redirect-strip-auth");
                assert(!req.headers.cookie, "redirect-strip-cookie");
                assert(!req.headers["x-goog-visitor-id"], "redirect-strip-visitor");
                assert(!req.headers["content-type"], "redirect-strip-content-type");
                expect(req.body, "redirect-drop-body").toEqual(null);
            }
        } else if (w.state.scenario === "badLocation" || w.state.scenario === "badProto") {
            expect(req.method, "redirect-get").toEqual("GET");
        } else if (w.state.scenario === "empty200") {
            expect(req.headers.range, "empty-range-start-zero").toEqual("bytes=0-5");
        } else if (req.path.startsWith("/v1/skills/manifest")) {
            assert(!req.headers.authorization, "public-manifest");
            expect(req.headers["if-none-match"], "conditional-fetch").toEqual('"old"');
        } else {
            assert(req.headers.range === "bytes=2-5" || (w.state.scenario === "parallel" && req.headers.range === "bytes=0-1"), "inclusive-range");
        }
        w.state.attempts++;
        w.services[svc].reply(call, part);
    },
    check(w) {
        if (w.state.scenario === "cancel") expect(w.calls.length, "cancel-before-io").toEqual(0);
    },
    reply(w, sent, result) {
        const s = sent.action as Scenario;
        if (s === "feedback") expect(result, s).toEqual({ result: { status: "saved" }, path: "/v1/feedback", method: "POST" });
        else if (s === "manifest") expect(result, s).toEqual({ status: "ok", rev: "r2", skills: [{ name: "sample", content }], notices: [] });
        else if (s === "unchanged") expect(result, s).toEqual({ status: "not_modified", rev: "r1", etag: '"old"' });
        else expect(result, s).toEqual(outcomes[s]);
        const count = ["cancel", "timeout"].includes(s) ? 0 : ["feedback", "parallel", "redirectPost"].includes(s) ? 2 :
            ["busy", "unavailable", "exhaust"].includes(s) ? 3 : 1;
        expect(w.state.attempts, "responses").toEqual(count);
        w.state.remaining = w.state.remaining.filter(name => name !== s);
        delete w.state.scenario;
        w.state.attempts = 0;
    },
});
