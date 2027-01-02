import fs from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { js } from "@anomaly/tear/host/js";
import { choice, expect, test } from "@anomaly/tear/mbt";

const load = createRequire(import.meta.url);
const scenarios = ["concurrent", "late", "peerFail", "offline", "corrupt", "notice", "partial", "install"] as const;
type Scenario = typeof scenarios[number];

const disk = js({
    engine: "node",
    start: () => ({
        update: load("../../dist/cli/update-check.js") as typeof import("../../cli/update-check"),
        setup: load("../../dist/cli/setup.js") as typeof import("../../cli/setup"),
    }),
    async act({ update, setup }, scenario: Scenario, ctx) {
        const dir = join(ctx.dataDir, scenario);
        fs.mkdirSync(dir, { recursive: true });
        const file = join(dir, "update-check.json");
        const now = Date.now();
        const version = "2.0.0";
        const fresh = { checked_at: now, latest: version };
        const old = { checked_at: now - 86_400_000, latest: "1.0.0" };
        if (scenario === "notice") {
            const notice = { id: "tip", severity: "info", message: "hello", once_per_rev: true };
            const path = join(dir, "skill-notices.json");
            fs.writeFileSync(path, JSON.stringify({ rev: "one", seen: [], notices: [null, {}, notice] }));
            const read = () => update.nextBroadcastNotice(dir, version, {}, { isTTY: true }) ?? null;
            try {
                const first = read();
                const repeat = read();
                update.saveManifestNotices(dir, "two", [{ ...notice, severity: "info" }]);
                return [first, repeat, read()];
            } catch (e) {
                return String(e);
            }
        }
        if (scenario === "install") {
            const skills = [{ name: "sample", content: "---\nname: arcmira\n---\nhello" }];
            const install = () => setup.installCanonicalSkillsDetailed([], skills, { HOME: dir }).canonicalChanged;
            return [install(), install(), fs.readFileSync(join(dir, ".agents/skills/sample/SKILL.md"), "utf8") === skills[0].content];
        }
        fs.writeFileSync(file, scenario === "corrupt" ? '{"latest":' : scenario === "offline" ? JSON.stringify({ checked_at: old.checked_at, latest: "" }) : JSON.stringify(old));
        let reads = 0;
        const refresh = async () => {
            reads++;
            return Response.json({ version });
        };
        if (scenario === "offline") {
            const latest = await update.latestVersion(dir, now, async () => {
                throw new Error("offline");
            });
            return latest === undefined ? null : latest;
        }
        if (scenario === "concurrent") {
            const pair = await Promise.all([update.latestVersion(dir, now, refresh), update.latestVersion(dir, now, refresh)]);
            return { pair, reads };
        }
        if (scenario === "late") {
            // Another invocation finishes while the first invocation waits for the registry.
            const latest = await update.latestVersion(dir, now, async () => {
                fs.writeFileSync(file, JSON.stringify({ ...fresh, checked_at: now + 1 }));
                return new Response("{");
            });
            return [latest, JSON.parse(fs.readFileSync(file, "utf8")).latest];
        }
        if (scenario === "peerFail") {
            // Another invocation started 1ms later, failed offline, and carried forward the stale cached version.
            const latest = await update.latestVersion(dir, now, async () => {
                fs.writeFileSync(file, JSON.stringify({ checked_at: now + 1, latest: old.latest }));
                return Response.json({ version });
            });
            return [latest, JSON.parse(fs.readFileSync(file, "utf8")).latest];
        }
        if (scenario === "partial") {
            const write = fs.writeFileSync;
            let interrupted = false;
            try {
                fs.writeFileSync = (path, data, options) => {
                    if (!String(path).startsWith(file + ".tmp.")) return write(path, data, options);
                    write(path, "{", options);
                    interrupted = true;
                    throw new Error("disk full");
                };
                await update.latestVersion(dir, now, refresh);
            } finally {
                fs.writeFileSync = write;
            }
            return [interrupted, fs.readdirSync(dir), JSON.parse(fs.readFileSync(file, "utf8")).latest];
        }
        await update.latestVersion(dir, now, refresh);
        await update.latestVersion(dir, now + 86_399_999, refresh);
        return [reads, JSON.parse(fs.readFileSync(file, "utf8")).latest];
    },
});

const expected = {
    concurrent: { pair: ["2.0.0", "2.0.0"], reads: 1 },
    late: ["2.0.0", "2.0.0"],
    peerFail: ["2.0.0", "2.0.0"],
    offline: null,
    corrupt: [1, "2.0.0"],
    partial: [true, ["update-check.json"], "1.0.0"],
    notice: ["[arcmira] hello", null, "[arcmira] hello"],
    install: [1, 0, true],
};

export default test({
    id: "storage",
    hosts: { disk },
    maxSteps: scenarios.length,
    state: () => ({ remaining: [...scenarios] }),
    choices: w => w.state.remaining.map(s => choice({ disk: s })),
    reply(w, sent, result) {
        const s = sent.action as Scenario;
        expect(result, s).toEqual(expected[s]);
        w.state.remaining = w.state.remaining.filter(v => v !== s);
    },
});
