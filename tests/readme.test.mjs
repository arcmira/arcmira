import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ArcmiraClient } from "arcmira";
import { startFake } from "./fake-v1.mjs";

const CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
function runCli(args, env, stdin) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (status) => resolve({ status, stdout, stderr }));
        if (stdin !== undefined) child.stdin.write(stdin);
        child.stdin.end();
    });
}

class FixedDate extends Date {
    static now() { return Date.parse("2026-10-17T12:00:00.000Z"); }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
test("jsr/README.md examples return quotes, transcripts, and an attached tracker", async () => {
    const fake = await startFake();
    const output = [];
    class LocalClient extends ArcmiraClient {
        constructor(options) { super({ ...options, baseUrl: fake.baseUrl, maxRetries: 0 }); }
    }
    try {
        const markdown = readFileSync(new URL("../jsr/README.md", import.meta.url), "utf8");
        const examples = [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)];
        assert.equal(examples.length, 3);
        for (const [, example] of examples) {
            const code = example.replace(/^import .*;\n/gm, "");
            await new AsyncFunction("ArcmiraClient", "process", "Deno", "console", "Date", code)(
                LocalClient,
                { env: { ARCMIRA_API_KEY: "fixture-key" } },
                { env: { get: () => "fixture-key" } },
                { log: (...args) => output.push(args) }, FixedDate,
            );
        }
        assert.ok(output.some(row => row[0] === "01\nGPU demand on air\n"));
        assert.ok(output.some(row => row[0] === "Watch:      https://arcmira.com/watch?v=dQw4w9WgXcQ&t=1\n--\n"));
        assert.ok(output.some(row => row[0] === 0 && row[1] === "Welcome back to the show."));
        assert.ok(output.some(row => row[0] === "trk_200"));
        assert.deepEqual(fake.requests.map(r => [r.method, r.path]), [
            ["GET", "/v1/search"], ["GET", "/v1/transcripts/dQw4w9WgXcQ"],
            ["POST", "/v1/monitors"], ["POST", "/v1/monitors/mon_2/entities"],
        ]);
        assert.deepEqual(fake.requests[0].query, { q: "GPU demand", after: "2026-08-18T12:00:00.000Z", before: "2026-10-17T12:00:00.000Z", limit: "20" });
        assert.deepEqual(fake.requests[2].body, { name: "Company watch", notify_frequency: "realtime", notify_emails: ["you@example.com"] });
        assert.deepEqual(fake.requests[3].body, { names: [{ name: "PlanetScale", type: "organization" }] });
        assert.ok(fake.requests.every(r => r.headers.authorization === "Bearer fixture-key"));
    } finally { await fake.close(); }
});

test("README.md CLI commands execute cleanly against v1", async () => {
    const fake = await startFake();
    try {
        const markdown = readFileSync(new URL("../README.md", import.meta.url), "utf8");
        assert.doesNotMatch(markdown, /[\u2014\u2013]/, "README contains no em/en dashes");
        assert.doesNotMatch(markdown, /you@example\.com/, "README does not show email placeholder login");
        assert.ok(markdown.includes("npm install -g arcmira@latest && arcmira setup` right now (run with `--yes` if your terminal gets blocked"), "README carries the Autoconfig and demo prompt");
        assert.ok(markdown.includes("<summary>Search exact quotes and filter by speaker</summary>"), "README uses speaker-search fold");
        const env = { ...process.env, ARCMIRA_NO_UPDATE_CHECK: "1", ARCMIRA_OFFLINE: "1" };
        for (const args of [
            ["search", "how hard can it be", "--limit", "5"],
            ["resolve", "Jensen Huang", "--type", "person"],
            ["search", "America", "--by", "ent_122115", "--limit", "5"],
            ["feedback", "Need the full catalogue of 200 specific fintech channels please email me!", "--category", "missing"],
            ["momentum", "ent_125247", "ent_124090", "--days", "90"],
            ["recommendations", "ent_14", "--kind", "organic", "--limit", "5"],
            ["recommendations", "ent_14", "--kind", "sponsored", "--limit", "5"],
            ["mentions", "ent_207872", "--sentiment", "negative", "--limit", "5"],
            ["sponsors", "UC-DRzaGnL_vtBUpCFH5M0tg", "--limit", "5"],
            ["monitors", "create", "Zeal's fans", "--frequency", "realtime", "--webhook-url", "https://your-agent.example/hook"],
            ["monitors", "add", "mon_123", "ent_2"],
            ["transcripts", "quote", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
            ["transcripts", "get", "dQw4w9WgXcQ", "--quality", "arcmira"],
        ]) {
            const res = await runCli([...args, "--base-url", fake.baseUrl, "--key", "fixture-key"], env);
            assert.equal(res.status, 0, `arcmira ${args.join(" ")} failed: ${res.stderr}`);
        }
        assert.deepEqual(fake.requests.map(r => [r.method, r.path]), [
            ["GET", "/v1/search"],
            ["GET", "/v1/entities/resolve"],
            ["GET", "/v1/search"],
            ["POST", "/v1/feedback"],
            ["GET", "/v1/entities/ent_125247/momentum"],
            ["GET", "/v1/entities/ent_124090/momentum"],
            ["GET", "/v1/recommendations"],
            ["GET", "/v1/recommendations"],
            ["GET", "/v1/mentions"],
            ["GET", "/v1/channels/UC-DRzaGnL_vtBUpCFH5M0tg/sponsors"],
            ["POST", "/v1/monitors"],
            ["POST", "/v1/monitors/mon_123/entities"],
            ["GET", "/v1/transcripts/dQw4w9WgXcQ/quote"],
            ["GET", "/v1/transcripts/dQw4w9WgXcQ"],
        ]);
    } finally { await fake.close(); }
});

test("the supplier comparison resolves a speaker and searches both publication windows", async () => {
    const fake = await startFake();
    const output = [];
    class LocalClient extends ArcmiraClient {
        constructor(options) { super({ ...options, baseUrl: fake.baseUrl, maxRetries: 0 }); }
    }
    try {
        const guide = readFileSync(new URL("../GUIDE.md", import.meta.url), "utf8");
        const section = guide.split("## Compare a speaker's comments over time\n")[1].split("\n## ")[0];
        const code = section.match(/```ts\n([\s\S]*?)```/)[1].replace(/^import .*;\n/gm, "");
        await new AsyncFunction("ArcmiraClient", "process", "console", "Date", code)(
            LocalClient, { env: { ARCMIRA_API_KEY: "fixture-key" } },
            { log: (...args) => output.push(args) }, FixedDate,
        );
        assert.deepEqual(fake.requests.map(r => [r.method, r.path]), [
            ["GET", "/v1/entities/resolve"],
            ...Array.from({ length: 6 }, () => ["GET", "/v1/search"]),
        ]);
        assert.deepEqual(fake.requests[0].query, {
            q: "Jensen Huang", type: "person", context: "NVIDIA CEO",
        });
        assert.deepEqual(fake.requests.slice(1).map(r => r.query), [
            ...["TSMC", "GPU demand", "capacity"].map(q => ({
                q, by: "ent_14", after: "2026-08-18T12:00:00.000Z",
                before: "2026-09-17T12:00:00.000Z", limit: "20",
            })),
            ...["TSMC", "GPU demand", "capacity"].map(q => ({
                q, by: "ent_14", after: "2026-09-17T12:00:00.000Z",
                before: "2026-10-17T12:00:00.000Z", limit: "20",
            })),
        ]);
        for (const query of ["TSMC", "GPU demand", "capacity"]) {
            assert.equal(output.filter(row => row[0] === `01\n${query} on air\n`).length, 2);
        }
        assert.equal(output.filter(row => row[0] === "Watch:      https://arcmira.com/watch?v=dQw4w9WgXcQ&t=1\n--\n").length, 6);
    } finally { await fake.close(); }
});
