import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startFake } from "./fake-v1.mjs";

const run = promisify(execFile);
const fake = await startFake();
const bin = new URL("../dist/cli/main.js", import.meta.url).pathname;

async function arcmira(args, env = { ARCMIRA_API_KEY: "test-key" }) {
    try {
        const { stdout, stderr } = await run(process.execPath, [bin, ...args], { env: { ...process.env, ARCMIRA_API_KEY: undefined, ...env, ARCMIRA_BASE_URL: fake.baseUrl } });
        return { code: 0, stdout, stderr };
    } catch (error) {
        return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
}

test.after(() => fake.close());

const COMMANDS = {
    search: ["search", "agent payments", "--limit", "3"],
    resolve: ["resolve", "Ramp"],
    mentions: ["mentions", "--entity", "ent_14"],
    momentum: ["momentum", "ent_14"],
    sponsors: ["sponsors", "UC-DRzaGnL_vtBUpCFH5M0tg"],
    recommendations: ["recommendations", "ent_14", "--kind", "organic"],
    episodes: ["episodes", "UC-DRzaGnL_vtBUpCFH5M0tg", "-n", "2"],
    "transcripts get": ["transcripts", "get", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
    "transcripts quote": ["transcripts", "quote", "dQw4w9WgXcQ"],
    occurrences: ["occurrences", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg", "--type", "topic"],
    status: ["status", "UC-DRzaGnL_vtBUpCFH5M0tg"],
    "trackers list": ["trackers", "list"],
    "monitors list": ["monitors", "list"],
    "monitors create": ["monitors", "create", "Fintech", "--frequency", "daily"],
    "monitors update": ["monitors", "update", "mon_1", "--pause"],
    "monitors trackers": ["monitors", "trackers", "mon_1"],
    "monitors add": ["monitors", "add", "mon_1", "ent_14", "ent_258320"],
    "monitors attach": ["monitors", "attach", "mon_1", "trk_1"],
    "integrations slack": ["integrations", "slack"],
    whoami: ["whoami"],
    feedback: ["feedback", "Need YouTube comments search", "--category", "missing"],
    api: ["api", "GET", "/v1/me"],
};

for (const [name, args] of Object.entries(COMMANDS)) {
    test(`${name} prints a human view and JSON`, async () => {
        const human = await arcmira(args);
        assert.equal(human.code, 0, human.stderr);
        assert.ok(human.stdout.trim().length > 0);
        const json = await arcmira([...args, "--json"]);
        assert.equal(json.code, 0, json.stderr);
        assert.equal(typeof JSON.parse(json.stdout), "object");
    });
}

test("--help lists every command and each command has its own help", async () => {
    const top = await arcmira(["--help"], {});
    assert.equal(top.code, 0);
    for (const name of Object.keys(COMMANDS)) assert.match(top.stdout, new RegExp(`^  ${name} `, "m"));
    const one = await arcmira(["search", "--help"], {});
    assert.equal(one.code, 0);
    assert.match(one.stdout, /--channel/);
});

test("transcript is an alias of transcripts get, listed as an alias", async () => {
    const alias = await arcmira(["transcript", "dQw4w9WgXcQ"]);
    const full = await arcmira(["transcripts", "get", "dQw4w9WgXcQ"]);
    assert.equal(alias.code, 0);
    assert.equal(alias.stdout, full.stdout);
    const top = await arcmira(["--help"], {});
    assert.doesNotMatch(top.stdout, /^  transcript /m);
    assert.match(top.stdout, /^Aliases: transcript is transcripts get, follow is trackers create\.$/m);
});

test("an Arcmira read is one GET: 202 exits 4 with the eta, the next read prints the transcript", async () => {
    const first = await arcmira(["transcripts", "get", "arcmiraVid1", "--quality", "arcmira"]);
    assert.equal(first.code, 4);
    assert.equal(first.stdout, "");
    assert.match(first.stderr, /Arcmira transcript for arcmiraVid1 is still queued, about 3 min left\. Run the same command again later; it reads this job and never uses credits twice\./);
    assert.equal(fake.requests.at(-1).query.quality, "arcmira");
    const second = await arcmira(["transcripts", "get", "arcmiraVid1", "--quality", "arcmira"]);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /John Coogan: Ramp has been on the show/);
    assert.equal(fake.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/v1/transcri")).length, 0, "no POST");
    const json = await arcmira(["transcripts", "get", "pendingVid1", "--quality", "arcmira", "--json"]);
    assert.equal(json.code, 4);
    assert.equal(JSON.parse(json.stdout).state, "pending");
});

test("transcripts get handles --quality arcmira, --quality youtube, omitted default, and legacy premium/captions aliases", async () => {
    const omitted = await arcmira(["transcripts", "get", "indexedVid1", "--json"]);
    assert.equal(omitted.code, 0, omitted.stderr);
    assert.equal(fake.requests.at(-1).query.quality, undefined);
    assert.equal(JSON.parse(omitted.stdout).quality, "arcmira");
    assert.equal(JSON.parse(omitted.stdout).source, "arcmira");

    const yt = await arcmira(["transcripts", "get", "dQw4w9WgXcQ", "--quality", "youtube", "--json"]);
    assert.equal(yt.code, 0, yt.stderr);
    assert.equal(fake.requests.at(-1).query.quality, "youtube");
    assert.equal(JSON.parse(yt.stdout).quality, "youtube");

    const legacyPremium = await arcmira(["transcripts", "get", "pendingVid2", "--quality", "premium", "--json"]);
    assert.equal(legacyPremium.code, 4);
    assert.equal(fake.requests.at(-1).query.quality, "arcmira");
    assert.equal(JSON.parse(legacyPremium.stdout).state, "pending");

    const legacyCaptions = await arcmira(["transcripts", "get", "dQw4w9WgXcQ", "--quality", "captions", "--json"]);
    assert.equal(legacyCaptions.code, 0, legacyCaptions.stderr);
    assert.equal(fake.requests.at(-1).query.quality, "youtube");
    assert.equal(JSON.parse(legacyCaptions.stdout).quality, "youtube");

    const invalid = await arcmira(["transcripts", "get", "dQw4w9WgXcQ", "--quality", "best"]);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /--quality must be one of arcmira, youtube, got "best"/);
});

test("a failed Arcmira transcription exits 1 and transcribes again only with --retry", async () => {
    const failed = await arcmira(["transcripts", "get", "failedVid01", "--quality", "arcmira"]);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /The last Arcmira transcription of failedVid01 was refunded \(Transcription timed out\)\. Run it again with --retry to transcribe it again, which uses credits again\./);
    const retried = await arcmira(["transcripts", "get", "failedVid01", "--quality", "arcmira", "--retry"]);
    assert.equal(retried.code, 4);
    assert.equal(fake.requests.at(-1).query.retry, "true");
    assert.equal(fake.requests.at(-1).query.quality, "arcmira");
});

test("a refused Arcmira read exits 1 with the quote and the unlock", async () => {
    const quota = await arcmira(["transcripts", "get", "brokeVid001", "--quality", "arcmira"]);
    assert.equal(quota.code, 1);
    assert.match(quota.stderr, /^error 402 quota_exceeded quota_exceeded: /m);
    assert.match(quota.stderr, /^quote: 5 rows, 20 credits from mixed$/m);
    const quotaJson = await arcmira(["transcripts", "get", "brokeVid001", "--quality", "arcmira", "--json"]);
    assert.equal(quotaJson.code, 1);
    assert.equal(JSON.parse(quotaJson.stderr).error.retryable, false);
    const plan = await arcmira(["transcripts", "get", "freeVid0001", "--quality", "arcmira", "--json"]);
    assert.equal(plan.code, 1);
    assert.equal(JSON.parse(plan.stderr).error.details.quote.rows, 5);
});

test("retired commands and flags say what replaced them, exit 2, no call", async () => {
    const before = fake.requests.length;
    const request = await arcmira(["transcripts", "request", "dQw4w9WgXcQ"]);
    assert.equal(request.code, 2);
    assert.match(request.stderr, /^arcmira transcripts request is gone since 0\.4\.0; an Arcmira read now starts the transcription itself/);
    assert.equal((await arcmira(["transcripts", "status", "2f2b4a3e-8d1c-4c8e-9a0f-1b2c3d4e5f60"])).code, 2);
    const wait = await arcmira(["transcripts", "get", "arcmiraVid3", "--quality", "arcmira", "--wait"]);
    assert.equal(wait.code, 2);
    assert.match(wait.stderr, /Unknown option '--wait'/);
    assert.equal(fake.requests.length, before);
});

test("reads take ids: a name where an id belongs exits 2 naming the resolve call, before any request", async () => {
    const before = fake.requests.length;
    const cases = [
        [["mentions", "--entity", "Ramp"], /--entity takes an entity id like ent_14, got "Ramp"\ntry: arcmira resolve "Ramp"/],
        [["mentions", "--entity", "ent_14", "--channel", "TBPN"], /--channel takes a YouTube channel id \(UC and 22 characters\), got "TBPN"\ntry: arcmira resolve "TBPN" --type channel/],
        [["sponsors", "@TBPNLive"], /try: arcmira resolve "TBPNLive" --type channel/],
        [["recommendations", "Ramp"], /recommendations takes an entity id/],
        [["momentum", "ent_14", "Brex"], /momentum takes an entity id like ent_14, got "Brex"/],
        [["search", "cards", "--by", "Eric Glyman"], /--by takes an entity id/],
        [["occurrences", "--channel", "TBPN"], /--channel takes a YouTube channel id/],
    ];
    for (const [args, message] of cases) {
        const out = await arcmira(args);
        assert.equal(out.code, 2, args.join(" "));
        assert.match(out.stderr, message);
    }
    const json = await arcmira(["mentions", "--entity", "Ramp", "--json"]);
    assert.equal(JSON.parse(json.stderr).error.code, "id_required");
    assert.equal(fake.requests.length, before);
});

test("dated commands send after and before as given", async () => {
    await arcmira(["mentions", "--entity", "ent_14", "--after", "2026-09-01", "--before", "2026-10-01"]);
    assert.deepEqual(fake.requests.at(-1).query, { entity_id: "ent_14", after: "2026-09-01", before: "2026-10-01" });
    await arcmira(["occurrences", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg", "--after", "2026-09-01T00:00:00Z"]);
    assert.equal(fake.requests.at(-1).query.after, "2026-09-01T00:00:00Z");
    for (const path of ["/v1/search", "/v1/mentions", "/v1/mentions/counts"]) {
        for (const q of fake.requests.filter((r) => r.path === path)) assert.deepEqual(Object.keys(q.query).filter((k) => /date_|published_/.test(k)), [], path);
    }
});

test("leading-hyphen YouTube ids stay positional and unknown flags still fail", async () => {
    const direct = await arcmira(["transcripts", "get", "-9LFj6YOK2U", "--start", "10", "--end", "20", "--json"]);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(fake.requests.at(-1).path, "/v1/transcripts/-9LFj6YOK2U");
    assert.equal(fake.requests.at(-1).query.start, "10");
    assert.equal(fake.requests.at(-1).query.end, "20");
    const separated = await arcmira(["transcripts", "get", "--json", "--", "-9LFj6YOK2U"]);
    assert.equal(separated.code, 0, separated.stderr);
    assert.equal(fake.requests.at(-1).path, "/v1/transcripts/-9LFj6YOK2U");
    const quote = await arcmira(["transcripts", "quote", "-9LFj6YOK2U", "--json"]);
    assert.equal(quote.code, 0, quote.stderr);
    assert.equal(fake.requests.at(-1).path, "/v1/transcripts/-9LFj6YOK2U/quote");
    assert.equal((await arcmira(["clip", "-9LFj6YOK2U", "--help"], {})).code, 0);
    for (const flag of ["-z", "--bogus"]) {
        const out = await arcmira(["transcripts", "get", flag]);
        assert.equal(out.code, 2, flag);
        assert.match(out.stderr, /Unknown option/);
    }
});

test("mentions exposes the list filters supported by the SDK", async () => {
    const out = await arcmira([
        "mentions", "--entity", "ent_14", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg",
        "--q", "launch", "--sentiment", "positive", "--appearance", "appearances", "--details", "full",
    ]);
    assert.equal(out.code, 0, out.stderr);
    assert.deepEqual(fake.requests.at(-1).query, {
        entity_id: "ent_14",
        channel_id: "UC-DRzaGnL_vtBUpCFH5M0tg",
        q: "launch",
        sentiment: "positive",
        is_appearance: "true",
        details: "full",
    });
    const brief = await arcmira(["mentions", "--entity", "ent_14", "--details", "brief"]);
    assert.equal(brief.code, 0, brief.stderr);
    assert.equal(fake.requests.at(-1).query.details, undefined);
    const direct = await arcmira(["mentions", "ent_14", "--is-appearance"]);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(fake.requests.at(-1).query.entity_id, "ent_14");
    assert.equal(fake.requests.at(-1).query.is_appearance, "true");
    const badName = await arcmira(["mentions", "Ramp"]);
    assert.equal(badName.code, 2);
    assert.match(badName.stderr, /mentions takes an entity id/);
});

test("kind maps to the API's class; all sends none", async () => {
    await arcmira(["recommendations", "ent_14", "--kind", "sponsored", "--json"]);
    assert.equal(fake.requests.at(-1).path, "/v1/recommendations");
    assert.deepEqual(fake.requests.at(-1).query, { entity_id: "ent_14", class: "sponsored" });
    await arcmira(["recommendations", "ent_14"]);
    assert.equal(fake.requests.at(-1).query.class, undefined);
});

test("follow adds an exact name to a monitor through the entities route and maps org", async () => {
    const json = await arcmira(["follow", "Ramp", "--type", "org", "--monitor", "mon_1", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    const add = fake.requests.at(-1);
    assert.deepEqual([add.method, add.path, add.body], ["POST", "/v1/monitors/mon_1/entities", { names: [{ name: "Ramp", type: "organization" }] }]);
    assert.ok(add.headers["idempotency-key"], "writes carry an Idempotency-Key");
    assert.equal(JSON.parse(json.stdout).results[0].tracker_id, "trk_200");
    const human = await arcmira(["follow", "Sam Altman", "--type", "person", "--person-match-mode", "both", "-m", "mon_1"]);
    assert.equal(human.code, 0, human.stderr);
    assert.deepEqual(fake.requests.at(-1).body, { names: [{ name: "Sam Altman", type: "person" }], person_match_mode: "both" });
    assert.equal(human.stdout, "Sam Altman  trk_200  followed\n");
    const elsewhere = await arcmira(["follow", "brex", "--type", "org", "--monitor", "mon_1"]);
    assert.equal(elsewhere.code, 1);
    assert.equal(elsewhere.stdout, "brex  trk_9  not added: tracked_in_another_monitor (monitor mon_9)\n");
    assert.equal(fake.requests.some((r) => r.path === "/v1/trackers" && r.method === "POST"), false);
});

test("follow checks its type and monitor, and takes a channel by UC id only", async () => {
    const before = fake.requests.length;
    assert.match((await arcmira(["follow", "Ramp", "--monitor", "mon_1"])).stderr, /trackers create needs --type/);
    const noMonitor = await arcmira(["follow", "Ramp", "--type", "org"]);
    assert.equal(noMonitor.code, 2);
    assert.match(noMonitor.stderr, /trackers create needs --monitor/);
    const show = await arcmira(["follow", "TBPN", "--type", "channel", "--monitor", "mon_1"]);
    assert.equal(show.code, 2);
    assert.match(show.stderr, /try: arcmira resolve "TBPN" --type channel/);
    assert.equal(fake.requests.length, before);
    const byId = await arcmira(["trackers", "create", "UC-DRzaGnL_vtBUpCFH5M0tg", "--type", "channel", "--monitor", "mon_1", "--json"]);
    assert.equal(byId.code, 0, byId.stderr);
    assert.deepEqual(fake.requests.at(-1).body, { names: [{ name: "UC-DRzaGnL_vtBUpCFH5M0tg", type: "channel" }] });
});

test("whoami and status name the account the key spends and the caller's role", async () => {
    const who = await arcmira(["whoami"]);
    assert.equal(who.code, 0, who.stderr);
    assert.match(who.stdout, /^account Acme \(team, admin\)  plan ultra  scopes /m);
    assert.match(who.stdout, /  as z\*\*\*@example\.com  from /);
    assert.doesNotMatch(who.stdout, /account z\*\*\*/);
    const status = await arcmira(["status"]);
    assert.match(status.stdout, /^account Acme \(team, admin\)  plan ultra  /m);
});

test("monitors create and update send snake_case fields; a webhook prints its secret once", async () => {
    const created = await arcmira(["monitors", "create", "Launches", "--frequency", "realtime", "--email", "a@example.com", "--email", "b@example.com", "--webhook-url", "https://example.com/hook"]);
    assert.equal(created.code, 0, created.stderr);
    assert.deepEqual(fake.requests.at(-1).body, { name: "Launches", notify_frequency: "realtime", notify_emails: ["a@example.com", "b@example.com"], notify_webhook: true, webhook_url: "https://example.com/hook" });
    assert.match(created.stdout, /^webhook secret \(shown once\): whsec_once$/m);
    const weekly = await arcmira(["monitors", "create", "Weekly digest", "--frequency", "weekly"]);
    assert.equal(weekly.code, 0, weekly.stderr);
    assert.deepEqual(fake.requests.at(-1).body, { name: "Weekly digest", notify_frequency: "weekly" });
    assert.equal((await arcmira(["monitors", "create", "Launches"])).code, 2);
    await arcmira(["monitors", "update", "mon_1", "--resume", "--name", "Fintech daily"]);
    assert.deepEqual(fake.requests.at(-1).body, { name: "Fintech daily", paused: false });
    assert.equal((await arcmira(["monitors", "update", "mon_1"])).code, 2);
    assert.equal((await arcmira(["monitors", "update", "mon_1", "--pause", "--resume"])).code, 2);
    assert.equal((await arcmira(["monitors", "add", "mon_1", "Ramp"])).code, 2);
    assert.equal((await arcmira(["monitors", "attach", "mon_1", "ent_14"])).code, 2);
});

test("a plan gate exits 1 with the unlock link", async () => {
    const out = await arcmira(["momentum", "ent_402"]);
    assert.equal(out.code, 1);
    assert.match(out.stderr, /quota_exceeded usage_limit_exceeded/);
    assert.match(out.stderr, /https:\/\/arcmira\.com\/pricing/);
});

test("usage errors exit 2", async () => {
    assert.equal((await arcmira(["sponsors", "UC-DRzaGnL_vtBUpCFH5M0t"])).code, 2);
    assert.equal((await arcmira(["recommendations", "ent_14", "--kind", "ad_read"])).code, 2);
    assert.equal((await arcmira(["nonsense"])).code, 2);
    assert.equal((await arcmira(["search", "x"], {})).code, 2);
});

test("--key overrides the environment", async () => {
    await arcmira(["status", "UC-DRzaGnL_vtBUpCFH5M0tg", "--key", "flag-key", "--json"]);
    assert.equal(fake.requests[fake.requests.length - 1].headers.authorization, "Bearer flag-key");
});

test("the conformance ruler passes every check", async () => {
    const { stdout } = await run(process.execPath, [new URL("../scripts/cli-audit/conformance.mjs", import.meta.url).pathname], { maxBuffer: 1 << 24 });
    const total = /total (\d+)\/(\d+)/.exec(stdout);
    assert.ok(total && total[1] === total[2], stdout);
});

test("every command's help ends with 2 to 4 examples", async () => {
    const top = await arcmira(["--help"], {});
    const names = [...top.stdout.split("\nAliases:")[0].matchAll(/^  ([a-z]+(?: [a-z]+)?)  /gm)].map((m) => m[1]).filter((name) => name !== "auth");
    assert.ok(names.includes("setup") && names.includes("examples"), names.join(","));
    for (const name of names) {
        const help = await arcmira([...name.split(" "), "--help"], {});
        const examples = help.stdout.split("Examples:\n")[1]?.split("\n\n")[0].split("\n").filter(Boolean) ?? [];
        assert.ok(examples.length >= 2 && examples.length <= 4, `${name}: ${examples.length} examples`);
    }
});

test("examples resolve a name before filtering by its id", async () => {
    const r = await arcmira(["examples"], {});
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.indexOf("arcmira resolve Ramp") < r.stdout.indexOf("arcmira mentions --entity ent_14"));
});

test("search sends ids and the class vocabulary to GET /v1/search", async () => {
    const r = await arcmira(["search", "corporate cards", "--about", "ent_14", "--by", "ent_91", "--kind", "organic", "--kind", "mention", "--channel", "UC-DRzaGnL_vtBUpCFH5M0tg"]);
    assert.equal(r.code, 0, r.stderr);
    const sent = fake.requests.at(-1);
    assert.equal(sent.path, "/v1/search");
    assert.deepEqual(sent.query, { q: "corporate cards", channel_ids: "UC-DRzaGnL_vtBUpCFH5M0tg", about: "ent_14", by: "ent_91", kind: "organic,mention" });
    assert.match(r.stdout, /https:\/\/arcmira\.com\/watch\?v=dQw4w9WgXcQ&t=1/);
    const browse = await arcmira(["search", "--by", "ent_91", "--limit", "5"]);
    assert.equal(browse.code, 0, browse.stderr);
    assert.deepEqual(fake.requests.at(-1).query, { by: "ent_91", limit: "5" });
    assert.equal(fake.requests.at(-1).queryHasQ, false);
    const about = await arcmira(["search", "--about", "ent_140750", "--kind", "sponsored", "--fields", "compact", "--source", "arcmira"]);
    assert.equal(about.code, 0, about.stderr);
    assert.equal(fake.requests.at(-1).queryHasQ, false);
    assert.equal(fake.requests.at(-1).query.q, undefined);
    assert.equal(fake.requests.at(-1).query.about, "ent_140750");
    assert.equal(fake.requests.at(-1).query.fields, "compact");
    assert.equal(fake.requests.at(-1).query.kind, "sponsored");
    assert.equal(fake.requests.at(-1).query.source, "arcmira");
    const legacySource = await arcmira(["search", "agent payments", "--source", "arcmira_premium"]);
    assert.equal(legacySource.code, 0, legacySource.stderr);
    assert.equal(fake.requests.at(-1).query.source, "arcmira");
    const compactTranscript = await arcmira(["transcripts", "get", "dQw4w9WgXcQ", "--max-chars", "5000", "--fields", "compact"]);
    assert.equal(compactTranscript.code, 0, compactTranscript.stderr);
    assert.equal(fake.requests.at(-1).query.max_chars, "5000");
    assert.equal(fake.requests.at(-1).query.fields, "compact");
    const emptyScoped = await arcmira(["search", "   ", "--about", "ent_140750"]);
    assert.equal(emptyScoped.code, 0, emptyScoped.stderr);
    assert.equal(fake.requests.at(-1).queryHasQ, false);
    const query = await arcmira(["search", "agent payments"]);
    assert.equal(query.code, 0, query.stderr);
    assert.equal(fake.requests.at(-1).query.q, "agent payments");
    assert.equal((await arcmira(["search"])).code, 2);
    assert.equal((await arcmira(["search", "--kind", "sponsored"])).code, 2);
    assert.equal((await arcmira(["search", "   "])).code, 2);
    assert.equal((await arcmira(["search", "x", "--by", "ent_91"])).code, 2);
    assert.equal((await arcmira(["search", "x y", "--kind", "recommendation_organic"])).code, 2);
    assert.equal((await arcmira(["search", "x y", "--about", "ent_abc"])).code, 2);
});

test("resolve prints best, states an assumed suggestion, and lists ask options plainly", async () => {
    const best = await arcmira(["resolve", "Ramp", "--context", "the corporate card"]);
    assert.equal(best.code, 0, best.stderr);
    assert.match(best.stdout, /^ent_14  organization  Ramp/m);
    assert.equal(fake.requests.findLast((q) => q.path === "/v1/entities/resolve").query.context, "the corporate card");
    const assumed = await arcmira(["resolve", "Sam"]);
    assert.match(assumed.stdout, /Assumed: Sam Altman \(person\), because it has 4,401 appearances/);
    const ask = await arcmira(["resolve", "Jordan"]);
    assert.equal(ask.code, 0, ask.stderr);
    assert.match(ask.stdout, /Which Jordan do you mean\?\n  ent_7  Jordan \(organization\), sneaker brand\n  ent_8  Michael Jordan \(person\), basketball player/);
});

test("feedback submits experience feedback with category, notes, metadata, and idempotency key", async () => {
    const res = await arcmira([
        "feedback",
        "Add YouTube playlist batch clipping",
        "--category",
        "missing",
        "--source-url",
        "https://www.youtube.com/@TBPN",
        "--request-id",
        "req_123",
        "--mcp-call-id",
        "mcpc_0123456789abcdef0123456789abcdef",
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Logged fbk_42 \(missing\)\. Read status: arcmira api GET \/v1\/feedback\/fbk_42/);
    const sent = fake.requests.at(-1);
    assert.equal(sent.method, "POST");
    assert.equal(sent.path, "/v1/feedback");
    assert.match(sent.headers["idempotency-key"] ?? "", /^[0-9a-f-]{36}$/);
    assert.deepEqual(sent.body, {
        type: "experience",
        category: "missing",
        notes: "Add YouTube playlist batch clipping",
        source_url: "https://www.youtube.com/@TBPN",
        request_id: "req_123",
        mcp_call_id: "mcpc_0123456789abcdef0123456789abcdef",
    });

    // Defaults category to "other" when omitted and joins unquoted multi-word notes
    const def = await arcmira(["feedback", "Clips", "work", "great", "--json"]);
    assert.equal(def.code, 0, def.stderr);
    assert.equal(JSON.parse(def.stdout).feedback_id, "fbk_42");
    assert.deepEqual(fake.requests.at(-1).body, {
        type: "experience",
        category: "other",
        notes: "Clips work great",
    });

    // Rejects invalid category or mcp-call-id before making a request
    const before = fake.requests.length;
    assert.equal((await arcmira(["feedback", "Missing show", "--category", "nope"])).code, 2);
    assert.equal((await arcmira(["feedback", "Missing show", "--mcp-call-id", "not_valid"])).code, 2);
    assert.equal(fake.requests.length, before);
});

test("schema documents webhook HMAC-SHA256 signing, rotation, and X-Arcmira-Delivery-Id retry dedupe", async () => {
    const wh = await arcmira(["schema", "webhooks"], {});
    assert.equal(wh.code, 0, wh.stderr);
    assert.match(wh.stdout, /whsec_/);
    assert.match(wh.stdout, /sha256=<base64_hmac_sha256>/);
    assert.match(wh.stdout, /X-Arcmira-Timestamp/);
    assert.match(wh.stdout, /X-Arcmira-Signature-Previous/);
    assert.match(wh.stdout, /X-Arcmira-Delivery-Id/);

    const whJson = await arcmira(["schema", "webhooks", "--json"], {});
    assert.equal(whJson.code, 0, whJson.stderr);
    const parsed = JSON.parse(whJson.stdout).webhook_verification;
    assert.equal(parsed.headers.delivery_id, "X-Arcmira-Delivery-Id");
    assert.equal(parsed.headers.signature_previous, "X-Arcmira-Signature-Previous");
    assert.equal(parsed.signed_payload, "{X-Arcmira-Timestamp}.{raw_request_body}");

    const mon = await arcmira(["schema", "monitors", "create"], {});
    assert.equal(mon.code, 0, mon.stderr);
    assert.match(mon.stdout, /webhook verification & retry dedupe:/);
    assert.match(mon.stdout, /X-Arcmira-Delivery-Id/);
});

test("search and mentions visibly badge sponsored passages with [SPONSORED]", async () => {
    const s = await arcmira(["search", "sponsored_chunk"]);
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, /\[SPONSORED\]/);

    const m = await arcmira(["mentions", "ent_14", "--details", "full"]);
    assert.equal(m.code, 0, m.stderr);
    assert.match(m.stdout, /\[SPONSORED\]/);
});

test("momentum --days N prints requested window stats cleanly without conflicting 30d delta while --json stays intact", async () => {
    const human90 = await arcmira(["momentum", "ent_14", "--days", "90"]);
    assert.equal(human90.code, 0, human90.stderr);
    assert.match(human90.stdout, /90 days to .*mentions_window=410  mentions_prior_window=245  delta_window=\+67\.3% \(\+165\)/);
    assert.doesNotMatch(human90.stdout, /delta_30d|mentions_30d/);

    const json90 = await arcmira(["momentum", "ent_14", "--days", "90", "--json"]);
    assert.equal(json90.code, 0, json90.stderr);
    const parsed = JSON.parse(json90.stdout).momentum[0];
    assert.equal(parsed.window.days, 90);
    assert.equal(parsed.volume.delta_30d_pct, 0);
    assert.equal(parsed.volume.delta_window_pct, 67.3);
});
