#!/usr/bin/env node
// Fast-path --version / -v before importing any secondary modules or building the command table.
if (process.argv.length === 3 && (process.argv[2] === "--version" || process.argv[2] === "-v")) {
    process.stdout.write(`${require("../../package.json").version}\n`);
    process.exit(0);
}
/**
 * arcmira: the command line for the Arcmira API, on top of the TypeScript SDK in this package.
 * The commands mirror the tools of the Arcmira MCP server (https://github.com/arcmira/mcp).
 */
import { parseArgs } from "node:util";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Arcmira, ArcmiraClient } from "arcmira";
import type { Operation } from "./operations";
import { AGENTS, type AgentId } from "./agents";
import type { Auth, Skill } from "./setup";

const VERSION: string = require("../../package.json").version;

/** Lazy module loaders so offline, help, clip, and setup paths never pay SDK/schema/crypto startup costs. */
let sdkMod: typeof import("arcmira") | undefined;
const sdk = (): typeof import("arcmira") => (sdkMod ??= require("arcmira"));
const loadOperations = (): Operation[] => (require("./operations") as typeof import("./operations")).OPERATIONS;
const loadSetup = (): typeof import("./setup") => require("./setup");
const loadSkillsSync = (): typeof import("./skills-sync") => require("./skills-sync");
const loadUpdateCheck = (): typeof import("./update-check") => require("./update-check");
const uuid = (): string => (require("node:crypto") as typeof import("node:crypto")).randomUUID();

/** Read installed manifest revision from the skill lockfile without loading setup.ts on hot CLI paths. */
function readSkillsRev(): string | undefined {
    try {
        const home = process.env.HOME || process.env.USERPROFILE || homedir();
        const lockPath = join(process.env.AGENTS_HOME || join(home, ".agents"), ".arcmira-skill-lock.json");
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { manifestRev?: unknown };
        return typeof parsed.manifestRev === "string" && parsed.manifestRev.length > 0 ? parsed.manifestRev : undefined;
    } catch {
        return undefined;
    }
}

/** The SDK sends User-Agent arcmira/<version>; the CLI overrides it so API logs separate the two. */
const USER_AGENT = `arcmira-cli/${VERSION}`;
const DOCS_URL = "https://arcmira.com/docs";
const SKILLS_DIR = join(__dirname, "..", "..", "skills");
let cachedSkills: Skill[] | undefined;
/** Every skill bundled with this version: loaded lazily only when setup or a version refresh runs. */
function getSkills(): Skill[] {
    if (!cachedSkills) {
        cachedSkills = readdirSync(SKILLS_DIR)
            .filter((name) => existsSync(join(SKILLS_DIR, name, "SKILL.md")))
            .map((name) => ({ name, content: readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8") }));
    }
    return cachedSkills;
}

type OptionSpec = {
    type: "string" | "boolean";
    short?: string;
    multiple?: boolean;
    help: string;
    int?: [number, number];
    number?: true;
    oneOf?: readonly string[];
    aliases?: Record<string, string>;
    date?: true;
    reserved?: true;
};

type Values = Record<string, string | boolean | string[] | undefined>;

type Context = { client: ArcmiraClient; values: Values; positionals: string[]; baseUrl: string; apiKey?: string };

type Command = {
    section: "data" | "follow" | "account" | "any";
    /** operationIds this command calls, for `arcmira schema <command>`. */
    operations?: string[];
    summary: string;
    usage: string;
    examples: string[];
    options: Record<string, OptionSpec>;
    positionals?: "none" | "one" | "optional" | "text" | "many" | "any";
    needsKey?: false;
    run: (ctx: Context) => Promise<unknown>;
    print: (result: any, ctx: Context) => void;
    /** The exit code for a result that arrived but is not the data asked for; it may note why on stderr. Default 0. */
    exitCode?: (result: any, ctx: Context) => number;
};

/** Exit codes past 0 ok, 1 API or network error and 2 usage error. A pipeline sees them even with --json. 3 is retired. */
const EXIT_PENDING = 4;

/** The API prices reads in rows of 4 credits; people see credits. */
const CREDITS_PER_ROW = 4;

const GLOBAL: Record<string, OptionSpec> = {
    json: { type: "boolean", help: "Print the API response as JSON on stdout; errors as JSON on stderr." },
    key: { type: "string", help: "API key. Defaults to ARCMIRA_API_KEY, then the key saved by `arcmira login`." },
    "base-url": { type: "string", help: "API origin. Defaults to ARCMIRA_BASE_URL, then https://api.arcmira.com." },
    help: { type: "boolean", short: "h", help: "Show help." },
    version: { type: "boolean", short: "v", help: "Print the version." },
    "dry-run": { type: "boolean", reserved: true, help: "Print a write request without sending it." },
    force: { type: "boolean", reserved: true, help: "Skip the confirmation a delete asks for." },
    yes: { type: "boolean", short: "y", reserved: true, help: "Same as --force." },
    profile: { type: "string", reserved: true, help: "Use a named saved credential." },
    jq: { type: "string", reserved: true, help: "Filter --json output; pipe to jq meanwhile." },
};

/** Groups: `arcmira auth <sub>` runs the command named here. */
const GROUPS: Record<string, Record<string, string>> = {
    auth: { login: "login", logout: "logout", status: "whoami", token: "auth token" },
    transcripts: { get: "transcripts get", quote: "transcripts quote" },
    trackers: { list: "trackers list", create: "trackers create" },
    monitors: { list: "monitors list", create: "monitors create", update: "monitors update", trackers: "monitors trackers", add: "monitors add", attach: "monitors attach" },
    integrations: { slack: "integrations slack" },
};

/** Short names for commands that live in a group; help lists them as aliases, not commands. */
const ALIASES: Record<string, string> = { transcript: "transcripts get", follow: "trackers create" };

/** Names held for later versions, each with the way to reach the same endpoints today. */
const RESERVED: Record<string, string> = {
    keys: "manage keys at https://arcmira.com/dashboard/api",
};

/** Commands earlier versions had, each with what replaces it. */
const RETIRED: Record<string, string> = {
    "transcripts request": "an Arcmira read now starts the transcription itself: arcmira transcripts get <video> --quality arcmira",
    "transcripts status": "read the transcript again: arcmira transcripts get <video> --quality arcmira answers the job while it runs",
};

function normalizeTranscriptQuality(value: string | undefined): Arcmira.GetTranscriptsRequestQuality | undefined {
    switch (value) {
        case "arcmira":
        case "premium":
            return "arcmira";
        case "youtube":
        case "captions":
            return "youtube";
        default:
            return undefined;
    }
}

function normalizeTranscriptSource(value: string | undefined): Arcmira.SearchTranscriptsRequestSource | undefined {
    switch (value) {
        case "arcmira":
        case "arcmira_premium":
            return "arcmira";
        case "creator_captions":
            return "creator_captions";
        case "third_party_quick":
            return "third_party_quick";
        default:
            return undefined;
    }
}

class UsageError extends Error {
    /** oneLine: the message is the whole answer (a pointer elsewhere), so no hint or help line follows it. */
    constructor(message: string, readonly code = "invalid_usage", readonly hint?: string, readonly oneLine = false) {
        super(message);
    }
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "string" ? Number(value) : undefined);
const many = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === "string" ? [value] : []);
const seconds = (value: number | null | undefined): string => {
    const total = Math.max(0, Math.floor(value ?? 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return (h > 0 ? [h, m, s] : [m, s]).map((part, index) => (index === 0 ? String(part) : String(part).padStart(2, "0"))).join(":");
};
const day = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : "-");
const note = (text: string) => console.error(text);

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const ENTITY_ID = /^ent_\d+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const ENTITY_TYPES = ["person", "organization", "product", "topic", "channel"] as const;
const FEEDBACK_CATEGORIES = ["wrong_entity", "bad_data", "missing", "slow", "confusing", "other"] as const;
const MCP_CALL_ID = /^mcpc_[0-9a-f]{32}$/;

function videoIdOf(input: string): string {
    if (VIDEO_ID.test(input)) return input;
    try {
        const url = new URL(input);
        const fromQuery = url.searchParams.get("v");
        if (fromQuery && VIDEO_ID.test(fromQuery)) return fromQuery;
        const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
        if (VIDEO_ID.test(last)) return last;
    } catch {}
    throw new UsageError(`"${input}" is not a YouTube video id or URL`, "invalid_video");
}

/** Reads take ids. A name where an id belongs is a usage error naming the resolve call that finds the id, before any request. */
function needId(value: string, kind: "entity" | "channel", flag: string): void {
    if (kind === "entity" && !ENTITY_ID.test(value)) {
        throw new UsageError(`${flag} takes an entity id like ent_14, got "${value}"`, "id_required", `arcmira resolve "${value}"`);
    }
    if (kind === "channel" && !CHANNEL_ID.test(value)) {
        throw new UsageError(`${flag} takes a YouTube channel id (UC and 22 characters), got "${value}"`, "id_required", `arcmira resolve "${value.replace(/^@/, "")}" --type channel`);
    }
}

const rowLine = (row: { id: string; type: string; name: string; youtube_channel_id?: string | null }) => `${row.id}  ${row.type}  ${row.name}${row.youtube_channel_id ? `  ${row.youtube_channel_id}` : ""}`;

const configDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "arcmira");
const configPath = () => join(configDir(), "config.json");

function savedKey(): string | undefined {
    try {
        return str(JSON.parse(readFileSync(configPath(), "utf8")).api_key);
    } catch {
        return undefined;
    }
}

function saveKey(key: string): void {
    const target = configPath();
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
        writeFileSync(tmp, JSON.stringify({ api_key: key }, null, 2) + "\n", { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, target);
    } catch (error) {
        try { unlinkSync(tmp); } catch {}
        throw error;
    }
}

const withSlash = (baseUrl: string) => (baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

/** One HTTP call outside the SDK (login, api, docs). Non-2xx throws an ArcmiraError carrying the body and headers. */
async function send(url: URL, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Headers; body: unknown }> {
    let response: Response;
    try {
        response = await fetch(url, { method, headers: { "user-agent": USER_AGENT, accept: "application/json", ...headers }, body, signal: AbortSignal.timeout(60_000) });
    } catch (error) {
        const cause = (error as { cause?: { code?: string; message?: string } }).cause;
        throw new (sdk().ArcmiraError)({ message: `fetch failed: ${cause?.code ?? cause?.message ?? (error as Error).message}` });
    }
    const text = await response.text();
    let parsed: unknown = text;
    try {
        parsed = text ? JSON.parse(text) : "";
    } catch {}
    if (!response.ok) throw new (sdk().ArcmiraError)({ message: response.statusText, statusCode: response.status, body: parsed, rawResponse: response });
    return { status: response.status, headers: response.headers, body: parsed };
}

const postJson = async (baseUrl: string, path: string, body: unknown) =>
    (await send(new URL(path, withSlash(baseUrl)), "POST", { "content-type": "application/json" }, JSON.stringify(body))).body;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function readSource(source: string, flag: string): string {
    if (source === "-" || source === "@-") return readFileSync(0, "utf8");
    if (!source.startsWith("@")) return source;
    try {
        return readFileSync(source.slice(1), "utf8");
    } catch {
        throw new UsageError(`${flag}: cannot read ${source.slice(1)}`, "unreadable_file");
    }
}

function splitField(field: string, typed: boolean): [string, unknown] {
    const at = field.indexOf("=");
    if (at < 1) throw new UsageError(`${typed ? "-F" : "-f"} takes key=value, got "${field}"`, "invalid_field");
    const [key, raw] = [field.slice(0, at), field.slice(at + 1)];
    if (!typed) return [key, raw];
    if (raw === "true" || raw === "false") return [key, raw === "true"];
    if (raw === "null") return [key, null];
    if (/^-?\d+(\.\d+)?$/.test(raw)) return [key, Number(raw)];
    return [key, raw.startsWith("@") ? readSource(raw, "-F") : raw];
}

/** gh api grammar: fields go to the query string on GET and DELETE or beside --body, else into a JSON body. */
function apiRequest(positionals: string[], v: Values) {
    if (positionals.length === 0 || positionals.length > 2) throw new UsageError("api takes a method and a path, like: arcmira api GET /v1/me", "missing_argument");
    const [method, rawPath] = positionals.length === 1 ? ["GET", positionals[0]] : [positionals[0].toUpperCase(), positionals[1]];
    if (!METHODS.includes(method)) throw new UsageError(`"${positionals[0]}" is not a method; use ${METHODS.join(", ")}`, "invalid_method", closest(method, METHODS));
    if (/^[a-z]+:/i.test(rawPath)) throw new UsageError(`pass a path like /v1/me, not a URL; the origin comes from --base-url`, "invalid_path");
    if (v.paginate && method !== "GET") throw new UsageError("--paginate works with GET only", "invalid_option");
    const params = [...many(v["raw-field"]).map((f) => splitField(f, false)), ...many(v.field).map((f) => splitField(f, true))];
    const headers: Record<string, string> = {};
    for (const header of many(v.header)) {
        const at = header.indexOf(":");
        if (at < 1) throw new UsageError(`-H takes "Name: value", got "${header}"`, "invalid_header");
        headers[header.slice(0, at).trim().toLowerCase()] = header.slice(at + 1).trim();
    }
    let body = str(v.body) === undefined ? undefined : readSource(str(v.body)!, "--body");
    const query = new URLSearchParams();
    if (method === "GET" || method === "DELETE" || body !== undefined) {
        for (const [key, value] of params) query.append(key.replace(/\[\]$/, ""), value === null ? "" : String(value));
    } else if (params.length > 0) {
        const object: Record<string, unknown> = {};
        for (const [key, value] of params) {
            if (key.endsWith("[]")) ((object[key.slice(0, -2)] ??= []) as unknown[]).push(value);
            else object[key] = value;
        }
        body = JSON.stringify(object);
    }
    return { method, path: rawPath.replace(/^\/+/, "").replace(/^(?!v1(\/|$|\?))/, "v1/"), query, headers, body };
}

function collectionPage(value: unknown): { body: Record<string, unknown>; key: string; rows: unknown[]; cursor: string | null } {
    if (typeof value !== "object" || value === null) throw new UsageError("Pagination requires a JSON object", "invalid_page");
    const entries = Object.entries(value);
    const arrays = entries.filter(([key, field]) => Array.isArray(field) && ["mentions", "recommendations", "alerts", "episodes", "requests"].includes(key));
    if (arrays.length !== 1)
        throw new UsageError("Unknown or ambiguous pagination collection", "invalid_page");
    const [key, rows] = arrays[0];
    const body = Object.fromEntries(entries);
    const cursor = body.next_cursor;
    if (cursor !== null && typeof cursor !== "string") throw new UsageError("Pagination requires next_cursor", "invalid_page");
    return { body, key, rows, cursor };
}

async function runApi({ positionals, values: v, baseUrl, apiKey }: Context): Promise<unknown> {
    const request = apiRequest(positionals, v);
    const url = new URL(request.path, withSlash(baseUrl));
    request.query.forEach((value, key) => url.searchParams.append(key, value));
    const skillsRev = readSkillsRev();
    const headers: Record<string, string> = {
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(skillsRev ? { "x-arcmira-skills-rev": skillsRev } : {}),
        ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
        ...request.headers,
    };
    if (request.method === "POST" && !headers["idempotency-key"]) headers["idempotency-key"] = uuid();
    const call = async (target: URL) => {
        if (v.verbose) {
            note(`> ${request.method} ${target}`);
            if (headers["idempotency-key"]) note(`> idempotency-key: ${headers["idempotency-key"]}`);
        }
        const started = performance.now();
        const response = await send(target, request.method, headers, request.body);
        if (v.verbose) note(`< ${response.status}  request_id ${response.headers.get("x-request-id") ?? "-"}  ${Math.round(performance.now() - started)} ms`);
        return response.body;
    };
    const first = await call(url);
    if (!v.paginate) return first;
    const page = collectionPage(first);
    const rows = [...page.rows];
    const seen = new Set<string>();
    let next = page;
    while (next.cursor !== null) {
        if (seen.has(next.cursor)) throw new UsageError("Pagination repeated a cursor", "invalid_page");
        seen.add(next.cursor);
        url.searchParams.set("cursor", next.cursor);
        next = collectionPage(await call(url));
        if (next.key !== page.key) throw new UsageError("Pagination changed its collection", "invalid_page");
        rows.push(...next.rows);
    }
    return { ...page.body, [page.key]: rows, has_more: false, next_cursor: null };
}

const mask = (key: string) => (key.length < 16 ? "****" : `${/^[a-z]+_[a-z]+_/i.exec(key)?.[0] ?? ""}...${key.slice(-4)}`);

const WEBHOOK_VERIFICATION = {
    secret_format: "whsec_<32 hex chars>",
    key_derivation: "Strip leading 'whsec_' prefix if present; use the remaining UTF-8 string directly as the HMAC-SHA256 key (do not base64-decode).",
    signed_payload: "{X-Arcmira-Timestamp}.{raw_request_body}",
    signature_format: "sha256=<base64_hmac_sha256>",
    headers: {
        signature: "X-Arcmira-Signature",
        signature_previous: "X-Arcmira-Signature-Previous",
        timestamp: "X-Arcmira-Timestamp",
        delivery_id: "X-Arcmira-Delivery-Id",
        event: "X-Arcmira-Event",
    },
    replay_tolerance_seconds: 300,
    rotation: "During secret rotation, X-Arcmira-Signature-Previous holds the HMAC computed with the previous secret over the same {timestamp}.{raw_body}; accept if either matches in constant time.",
    dedupe: "Use X-Arcmira-Delivery-Id (dlv_...) as the idempotent retry deduplication key.",
} as const;

type SchemaResult = Operation[] | { webhook_verification: typeof WEBHOOK_VERIFICATION };

function schemaFor(target: string | undefined): SchemaResult {
    const operations = loadOperations();
    if (!target) return operations;
    if (target === "webhooks" || target === "webhook") return { webhook_verification: WEBHOOK_VERIFICATION };
    const byCommand = COMMANDS[ALIASES[target] ?? target]?.operations;
    const found = byCommand
        ? operations.filter((op) => byCommand.includes(op.operationId))
        : operations.filter((op) => op.operationId === target || op.path.split("/")[2] === target);
    if (found.length > 0) return found;
    if (RESERVED[target]) throw new UsageError(`${target} has no endpoint in the API yet; ${RESERVED[target]}`, "unknown_operation");
    const names = [...Object.keys(COMMANDS).filter((k) => COMMANDS[k].operations), "webhooks", ...operations.map((op) => op.operationId)];
    throw new UsageError(`no command or operation named "${target}"; arcmira schema lists them all`, "unknown_operation", closest(target, names));
}

function printWebhookVerification() {
    const w = WEBHOOK_VERIFICATION;
    console.log("webhook verification & retry dedupe:");
    console.log(`  headers      ${w.headers.signature}, ${w.headers.timestamp}, ${w.headers.delivery_id}, ${w.headers.event}`);
    console.log(`  rotation     ${w.headers.signature_previous} (previous secret over the same {timestamp}.{raw_body})`);
    console.log(`  secret       ${w.secret_format} -> strip 'whsec_' prefix; use remaining UTF-8 bytes directly (no base64 decode)`);
    console.log(`  signature    ${w.signature_format} = HMAC-SHA256(key, "${w.signed_payload}")`);
    console.log(`  replay/dedup verify ${w.headers.timestamp} within +- ${w.replay_tolerance_seconds}s; dedupe retries on ${w.headers.delivery_id}\n`);
}

function exampleCall(op: Operation): string {
    const path = op.path.replace(/\{([^}]+)\}/g, "<$1>");
    const required = [...op.params.filter((p) => p.in === "query"), ...(op.body ?? [])].filter((f) => f.required).map((f) => ` -f ${f.name}=<${f.name}>`);
    return `arcmira api ${op.method} ${path}${required.join("")}`;
}

function printSchema(result: SchemaResult, { positionals }: Context) {
    if (!Array.isArray(result)) {
        printWebhookVerification();
        return;
    }
    const ops = result;
    if (positionals.length === 0) {
        for (const op of ops) console.log(`${op.method.padEnd(7)}${op.path.padEnd(48)}${op.operationId}`);
        return note(`${ops.length} operations. Details: arcmira schema <command|operationId|webhooks>`);
    }
    for (const op of ops) {
        console.log(`${op.operationId}  ${op.method} ${op.path}\n  ${op.summary}`);
        for (const f of [...op.params.filter((p) => p.in !== "header"), ...(op.body ?? [])]) {
            const values = f.enum ? `  one of ${f.enum.join(", ")}` : "";
            console.log(`  ${f.in.padEnd(6)} ${f.name.padEnd(22)} ${f.type}${f.required ? ", required" : ""}${values}${f.description ? `  ${f.description}` : ""}`);
        }
        console.log(`  call: ${exampleCall(op)}\n`);
    }
    if (ops.some((op) => op.operationId === "create_monitor" || op.operationId === "update_monitor")) {
        printWebhookVerification();
    }
}

type DocHit = { title: string; link: string; content: string };

/** The docs site serves a public MCP endpoint; one stateless tools/call to its search tool answers a query. */
async function searchDocs(query: string): Promise<{ query: string; results: DocHit[] }> {
    const endpoint = new URL("mcp", withSlash(process.env.ARCMIRA_DOCS_URL || DOCS_URL));
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_arcmira_api", arguments: { query } } };
    const { body } = await send(endpoint, "POST", { "content-type": "application/json", accept: "application/json, text/event-stream" }, JSON.stringify(call));
    const messages = typeof body === "string" ? body.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5))) : [body];
    const content: { text?: string }[] = messages.find((m) => m?.result)?.result?.content ?? [];
    const results = content.map((part) => {
        const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(part.text ?? "")?.[1] ?? "";
        return { title: field("Title"), link: field("Link"), content: (part.text ?? "").split(/^Content: /m)[1]?.trim() ?? "" };
    });
    return { query, results: results.filter((r) => r.link) };
}

/** One half-open window on every dated command: after is inclusive, before is exclusive, both read in UTC. */
const dateOptions: Record<string, OptionSpec> = {
    after: { type: "string", date: true, help: "Only media published at or after this date (YYYY-MM-DD, or ISO 8601 with an offset)." },
    before: { type: "string", date: true, help: "Only media published before this date. September is --after 2026-09-01 --before 2026-10-01." },
};
/** A plan's freshness gate ends the window earlier than asked; the echoed window says where. */
const windowCut = (window: Arcmira.PublicationWindow, sent: string | undefined): boolean =>
    window.before !== null && (sent === undefined || Date.parse(window.before) < Date.parse(sent));
const FOLLOW_TYPES = ["person", "organization", "org", "product", "topic", "channel"] as const;
const PERSON_MATCH_MODES = ["mentions", "appearances", "both"] as const;
const monitorOptions: Record<string, OptionSpec> = {
    frequency: { type: "string", short: "f", oneOf: ["realtime", "hourly", "daily", "weekly"], help: "realtime (each alert as it happens), hourly, daily or weekly (a digest)." },
    email: { type: "string", multiple: true, help: "Send alerts to this address. Repeat for more; replaces the list on update." },
    "webhook-url": { type: "string", help: "POST alerts to this HTTPS URL. The signing secret prints once." },
    "slack-integration": { type: "string", help: "Slack workspace id from arcmira integrations slack." },
    "slack-channel": { type: "string", help: "Slack channel id in that workspace." },
};
function monitorFields(v: Values) {
    const emails = many(v.email);
    const webhook = str(v["webhook-url"]);
    const slack = str(v["slack-channel"]);
    return {
        notify_frequency: str(v.frequency) as Arcmira.CreateMonitorsRequest.NotifyFrequency | undefined,
        notify_emails: emails.length > 0 ? emails : undefined,
        ...(webhook ? { notify_webhook: true, webhook_url: webhook } : {}),
        ...(slack ? { notify_slack: true, slack_channel_id: slack, slack_integration_id: str(v["slack-integration"]) } : {}),
    };
}
function printMonitor({ monitor: m, message }: Arcmira.MonitorMutationResponse) {
    console.log(`${m.id}  ${m.name}  ${m.notify_frequency ?? "-"}  ${m.tracker_count} trackers${m.paused ? "  paused" : ""}`);
    if (m.webhook_secret) console.log(`webhook secret (shown once): ${m.webhook_secret}`);
    note(message);
}
/** Whose plan and credits the key spends, and the caller's role there. */
const accountLine = ({ account, role }: Arcmira.MeResponse) => `account ${account.name ?? account.id} (${account.kind}, ${role})`;
const entityResultLine = (x: Arcmira.MonitorEntityResult) =>
    `${x.entity_id ?? x.name}  ${x.tracker_id ?? "-"}  ${x.attached ? (x.created ? "followed" : "attached") : `not added: ${x.reason ?? "unknown"}${x.current_monitor_id ? ` (monitor ${x.current_monitor_id})` : ""}`}`;
const trackerLine = (t: { id: string; entity_type: string; entity_name: string; paused: boolean; monitor_id?: string }) =>
    `${t.id}  ${t.entity_type.padEnd(12)}  ${t.entity_name}${t.monitor_id ? `  monitor ${t.monitor_id}` : ""}${t.paused ? "  paused" : ""}`;
const limit = (max: number, help: string): Record<string, OptionSpec> => ({ limit: { type: "string", short: "n", int: [1, max], help } });
const cursor: Record<string, OptionSpec> = { cursor: { type: "string", help: "Page cursor from the previous page (printed on stderr, or next_cursor in --json)." } };

function nextPage(response: { has_more?: boolean; next_cursor?: string | null }) {
    if (!response.has_more || !response.next_cursor) return;
    const dropped = ["--cursor", "--key"];
    const args = process.argv.slice(2).filter((arg, index, all) => !dropped.includes(arg) && !dropped.includes(all[index - 1]) && !dropped.some((flag) => arg.startsWith(`${flag}=`)));
    note(`more rows: arcmira ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")} --cursor ${response.next_cursor}`);
}


/** Filters take ids; each example resolves first when it starts from a name. */
const WORKED_EXAMPLES = [
    {
        task: "Has a show mentioned a company? Resolve both names, check the rows, then filter by the ids.",
        steps: ["arcmira resolve Ramp                      # ent_14  organization  Ramp", "arcmira resolve TBPN --type channel        # UC-DRzaGnL_vtBUpCFH5M0tg", "arcmira mentions --entity ent_14 --channel UC-DRzaGnL_vtBUpCFH5M0tg --after 2026-09-01"],
    },
    {
        task: "Who talks about a topic, on which shows, and when.",
        steps: ['arcmira search "agent payments" --after 2026-09-01 --limit 5', 'arcmira search "stablecoins" --channel UC-DRzaGnL_vtBUpCFH5M0tg --json | jq -r \'.chunks[].watch_url\''],
    },
    {
        task: "Who sponsors a show, and who recommends a product for free.",
        steps: ["arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg --status active", "arcmira recommendations ent_14 --kind organic --limit 20"],
    },
    {
        task: "Is a company getting more airtime than a rival.",
        steps: ["arcmira resolve Brex                      # ent_258320  organization  brex", "arcmira momentum ent_14 ent_258320"],
    },
    {
        task: "Get alerts when a name comes up, before or after it is indexed.",
        steps: ['arcmira monitors create "Fintech" --frequency daily', "arcmira follow Ramp --type org --monitor <monitor-id>", "arcmira monitors add <monitor-id> ent_258320"],
    },
    {
        task: "Read one video.",
        steps: ["arcmira transcript https://www.youtube.com/watch?v=CusJwCsDHHM --start 0 --end 300", "arcmira transcript CusJwCsDHHM --json | jq -r '.lines[].text'"],
    },
    {
        task: "Check coverage before you cite a channel.",
        steps: ["arcmira status UC-DRzaGnL_vtBUpCFH5M0tg", "arcmira episodes UC-DRzaGnL_vtBUpCFH5M0tg --limit 5"],
    },
    {
        task: "Any endpoint the commands do not cover.",
        steps: ["arcmira schema monitors", "arcmira api GET /v1/monitors/<monitor-id>/alerts -F limit=50"],
    },
];

const FIRST_PROMPT = "Use Arcmira: has TBPN mentioned Ramp this month? Resolve both names first, then give first and last seen with watch links.";

type SetupAgentSummary = {
    id: AgentId;
    name: string;
    active?: boolean;
    ok: boolean;
    skipped?: boolean;
    mcp: string;
    skills?: string;
    notes: string[];
};

type SetupResult = {
    dry_run: boolean;
    active_agent?: AgentId;
    auth: Auth["kind"];
    mcp_wired: boolean;
    canonical?: string;
    skill_count?: number;
    skills_rev?: string;
    skills_source?: "manifest" | "bundled";
    agents: SetupAgentSummary[];
    lines: string[];
    next: string[];
    updates: string[];
    first_prompt: string;
    cli_key: boolean;
    failed: number;
    mcp_skipped?: boolean;
};

function wrapLines(text: string, maxWidth: number, indent = "  ", firstIndent = indent): string[] {
    const limit = Math.max(40, maxWidth);
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const out: string[] = [];
    let prefix = firstIndent;
    let line = prefix;
    for (const word of words) {
        if (line === prefix) {
            line += word;
        } else if (line.length + 1 + word.length <= limit) {
            line += " " + word;
        } else {
            out.push(line);
            prefix = indent;
            line = prefix + word;
        }
    }
    if (line.length > 0) out.push(line);
    return out;
}

function clipClock(value: number): string {
    const total = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function extractSkillDescription(markdown: string): string {
    const fm = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return "";
    const line = fm[1].match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? "";
    if (!line) return "";
    if ((line.startsWith('"') && line.endsWith('"')) || (line.startsWith("'") && line.endsWith("'"))) {
        return line.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'").trim();
    }
    return line;
}

function summarizeSkillDescription(description: string, maxLen: number): string {
    if (!description) return "";
    const stripped = description
        .replace(/\s*\([^)]*['"`][^)]*\)/g, "")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
    const firstSentence = stripped.split(/(?<=[.!?])\s+/)[0] ?? stripped;
    const text = firstSentence.replace(/\.$/, "").trim();
    if (text.length <= maxLen) return text;
    const cut = text.slice(0, Math.max(1, maxLen - 1));
    const atWord = cut.lastIndexOf(" ");
    return (atWord > Math.floor(maxLen * 0.5) ? cut.slice(0, atWord) : cut).replace(/[.,;:—-]+$/, "").trimEnd() + "…";
}

const useColorOut = () => !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
const ansi = () => {
    const on = useColorOut();
    return {
        bold: (s: string) => (on ? `\x1b[1m${s}\x1b[0m` : s),
        dim: (s: string) => (on ? `\x1b[2m${s}\x1b[0m` : s),
        green: (s: string) => (on ? `\x1b[32m${s}\x1b[0m` : s),
        cyan: (s: string) => (on ? `\x1b[36m${s}\x1b[0m` : s),
        yellow: (s: string) => (on ? `\x1b[33m${s}\x1b[0m` : s),
    };
};

function shortPath(filePath: string): string {
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const cwd = process.cwd();
    if (filePath.startsWith(cwd + "/")) return filePath.slice(cwd.length + 1);
    if (home && (filePath === home || filePath.startsWith(home + "/"))) return "~" + filePath.slice(home.length);
    return filePath;
}

const interactive = () => Boolean(process.stdin.isTTY && process.stderr.isTTY);

async function ask(question: string): Promise<string> {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return (await rl.question(question)).trim();
    } finally {
        rl.close();
    }
}

/** `arcmira login` in one sitting: email, then the emailed code. Returns the saved key, or undefined when skipped. */
async function signInInteractively(baseUrl: string, why: string): Promise<string | undefined> {
    const email = await ask(`${why}\nEmail for an Arcmira key (Enter to skip): `);
    if (!email) return undefined;
    if (!email.includes("@")) throw new UsageError(`"${email}" is not an email address`, "missing_email", "arcmira login you@example.com");
    await postJson(baseUrl, "v1/signups", { email, src: "cli-setup" });
    const code = await ask(`Sent a code to ${email}. Code: `);
    if (!/^\d{6}$/.test(code)) throw new UsageError("the code is the six digits from the email", "invalid_code", `arcmira login ${email} --code <code>`);
    const verified = (await postJson(baseUrl, "v1/signups/verify", { email, code })) as { key: string };
    saveKey(verified.key);
    note(`Key saved to ${configPath()}.`);
    return verified.key;
}

async function runSetup({ values: v, apiKey, baseUrl }: Context): Promise<SetupResult> {
    const { MARKETPLACE, abbrevHome, apply, describe, detectActiveAde, hosts, installCanonicalSkillsDetailed, normalizeAgentId, plan, readCanonicalSkills, readSkillLock, recordPluginSkillLock, redact, selectAgentsInteractive, selectMcpAgentsInteractive, promptInstallMcpInteractive, SetupCancelledError, writeRecord } = loadSetup();
    const bundledSkills = getSkills();
    const dryRun = Boolean(v["dry-run"]);
    const only = [...new Set([...many(v.only), ...many(v.agent)].map((id) => normalizeAgentId(id as AgentId)))];
    const excluded = new Set(many(v["exclude-agent"]).map((id) => normalizeAgentId(id as AgentId)));
    const all = hosts();
    const detected = all.filter((h) => h.present);
    const detectedActive = detectActiveAde(process.env);
    let selected = (only.length > 0 ? all.filter((h) => only.includes(h.id)) : detected).filter((h) => !excluded.has(h.id));
    if (selected.length === 0) {
        throw new UsageError(`found none of ${all.map((h) => h.name).join(", ")} on this machine`, "no_agents", `arcmira setup --only ${AGENTS[0]}`);
    }
    const activeId = detectedActive && selected.some((h) => h.id === detectedActive) ? detectedActive : undefined;
    if (activeId) {
        selected = [
            ...selected.filter((h) => h.id === activeId),
            ...selected.filter((h) => h.id !== activeId),
        ];
    }
    let pickedInteractively = false;
    const mcpOnly = Boolean(v["mcp-only"]);
    const skipSkills = mcpOnly || Boolean(v["no-skills"]);
    const interactiveTwoStep = !skipSkills && interactive() && !v.yes && !v.json && !dryRun && only.length === 0;
    const detectedCandidates = detected.filter((h) => !excluded.has(h.id));
    if (interactiveTwoStep) {
        selected = await selectAgentsInteractive(selected, process.stdin, process.stderr, { activeId });
        if (selected.length === 0) throw new SetupCancelledError();
        pickedInteractively = true;
    }
    const selectedIds = new Set(selected.map((h) => h.id));
    const skippedUniversalHosts = only.length === 0 && !skipSkills
        ? detected.filter((h) => !h.plugin && h.universal && !selectedIds.has(h.id))
        : [];
    const canAsk = interactive() && !v.yes && !dryRun;
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const existingLock = readSkillLock(home, process.env);
    const { detectSkillsSurface, fetchSkillsManifest } = loadSkillsSync();
    const surface = detectSkillsSurface(selected.map((h) => h.id));
    let skills = bundledSkills;
    let skillsSource: "manifest" | "bundled" = "bundled";
    let lockMeta: { manifestRev?: string; manifestEtag?: string; surface?: string } = { surface };
    if (!skipSkills && !v.offline && !dryRun) {
        const fetched = await fetchSkillsManifest({
            baseUrl,
            surface,
            cliVersion: VERSION,
            currentRev: existingLock?.manifestRev,
            etag: existingLock?.manifestEtag,
            timeoutMs: 1500,
            env: process.env,
        });
        if (fetched.status === "ok") {
            skills = fetched.skills;
            skillsSource = "manifest";
            lockMeta = { manifestRev: fetched.rev, manifestEtag: fetched.etag, surface };
            try { loadUpdateCheck().saveManifestNotices(configDir(), fetched.rev, fetched.notices); } catch {}
        } else if (fetched.status === "not_modified") {
            const installed = readCanonicalSkills(existingLock);
            if (installed) {
                skills = installed;
                skillsSource = "manifest";
                lockMeta = {
                    manifestRev: fetched.rev || existingLock?.manifestRev,
                    manifestEtag: fetched.etag || existingLock?.manifestEtag,
                    surface,
                };
            }
        }
    }

    // Interactive setup is deliberately two-stage. Install skills before asking about MCP so
    // declining the optional connector never rolls back the selected agent skills.
    let skillReport: ReturnType<typeof installCanonicalSkillsDetailed> | undefined;
    const skillsSelected = skipSkills ? [] : [...selected];
    let mcpSkipped = false;
    if (interactiveTwoStep) {
        const canonicalHosts = skillsSelected.filter((h) => typeof h.skills === "string");
        let banner: string | undefined;
        if (canonicalHosts.length > 0) {
            skillReport = installCanonicalSkillsDetailed(
                canonicalHosts,
                skills,
                process.env,
                Boolean(v.copy),
                false,
                [],
                skippedUniversalHosts.map((h) => h.id),
                lockMeta,
            );
            const roots = [skillReport.canonical, ...skillReport.hosts.filter((h) => !h.universal).map((h) => h.dir)];
            writeRecord(configDir(), VERSION, [...new Set(roots)], skills.map((s) => s.name));
            const targetSummary = canonicalHosts.length === 1 ? canonicalHosts[0].name : `${canonicalHosts.length} agents`;
            banner = `✓ Skills installed (${skillReport.skillCount} skills -> ${abbrevHome(skillReport.canonical, home)} + ${targetSummary})`;
        }
        const mcpCandidates = detectedCandidates;
        if (!v["no-mcp"] && mcpCandidates.length > 0) {
            const decision = await promptInstallMcpInteractive(process.stdin, process.stderr, { banner });
            if (decision.install) {
                selected = await selectMcpAgentsInteractive(mcpCandidates, process.stdin, process.stderr, { activeId, banner });
                if (selected.length === 0) mcpSkipped = true;
            } else {
                selected = [];
                mcpSkipped = true;
            }
        } else {
            selected = [];
            mcpSkipped = true;
        }
    } else if (skipSkills && interactive() && !v.yes && !v.json && !dryRun && only.length === 0 && !v["no-mcp"]) {
        selected = await selectMcpAgentsInteractive(selected, process.stdin, process.stderr, { activeId });
        pickedInteractively = true;
        if (selected.length === 0) mcpSkipped = true;
    }

    let key = apiKey;
    // Ask for a key only after the interactive skills and MCP choices are complete.
    const needsInteractiveKey = canAsk && !key && v.auth === "key" && selected.length > 0;
    const needsLegacyInteractiveLogin = canAsk && !key && !skipSkills && !pickedInteractively && v.auth !== "key";
    if (needsInteractiveKey || needsLegacyInteractiveLogin) {
        key = await signInInteractively(baseUrl, v.auth === "key" ? "--auth key needs an Arcmira key." : "The arcmira command line needs a key; agents sign in on their own.");
    }
    if (v.auth === "key" && !key && selected.length > 0) throw new UsageError("--auth key needs a key: arcmira login you@example.com, or set ARCMIRA_API_KEY", "missing_key", "arcmira login you@example.com");
    const auth: Auth = v.auth === "key" ? { kind: "key", key: key ?? "" } : { kind: "oauth" };

    const actions = plan(selected, auth, skills);
    if (v["no-mcp"]) for (let i = actions.length - 1; i >= 0; i--) if (actions[i].target === "mcp" || actions[i].target === "plugin") actions.splice(i, 1);
    if (v["no-skills"]) for (let i = actions.length - 1; i >= 0; i--) if (actions[i].target === "skill") actions.splice(i, 1);
    const changes = actions.filter((a) => a.kind === "run" || a.kind === "json" || a.kind === "yaml" || a.kind === "toml" || a.kind === "file");
    if (canAsk && !pickedInteractively && changes.length > 0) {
        for (const action of changes) console.error(describe(action, auth, true));
        const answer = await ask("Apply these changes? [Y/n] ");
        if (/^n/i.test(answer)) throw new UsageError("setup cancelled; nothing changed", "cancelled", undefined, true);
    }
    const lines: string[] = [];
    const perHostActions = new Map<AgentId, Array<{ target: string; kind: string; detail: string; failed?: boolean }>>();
    let failed = 0;
    for (const action of actions) {
        const list = perHostActions.get(action.host) ?? [];
        perHostActions.set(action.host, list);
        if (dryRun) {
            lines.push(describe(action, auth, true));
            list.push({ target: action.target, kind: action.kind, detail: action.kind === "manual" || action.kind === "unchanged" ? action.detail : action.kind });
            continue;
        }
        try {
            apply(action);
            lines.push(describe(action, auth, false));
            list.push({ target: action.target, kind: action.kind, detail: action.kind === "manual" || action.kind === "unchanged" ? action.detail : action.kind });
        } catch (error) {
            failed++;
            const detail = ((error as { stderr?: Buffer }).stderr?.toString().trim() || (error as Error).message).split("\n")[0];
            lines.push(`${describe(action, auth, true).replace("would ", "failed to ")}  (${redact(detail, auth)})`);
            list.push({ target: action.target, kind: "failed", detail: redact(detail, auth), failed: true });
        }
    }

    const connected = new Set(actions.filter((a) => (a.target === "mcp" || a.target === "plugin") && (a.kind === "run" || a.kind === "json" || a.kind === "yaml" || a.kind === "toml" || a.kind === "unchanged")).map((a) => a.host));
    const pluginHostIds = selected
        .filter((h) => Boolean(h.plugin) && auth.kind === "oauth" && !v["no-mcp"] && connected.has(h.id))
        .map((h) => h.id);
    const canonicalHosts = skillsSelected.filter((h) =>
        typeof h.skills === "string" && (interactiveTwoStep || !(h.id === "claude-code" && auth.kind === "oauth")));
    if (!skipSkills && !skillReport && canonicalHosts.length > 0)
        skillReport = installCanonicalSkillsDetailed(
              canonicalHosts,
              skills,
              process.env,
              Boolean(v.copy),
              dryRun,
              pluginHostIds,
              skippedUniversalHosts.map((h) => h.id),
              lockMeta,
          );
    // If Step 3 added MCP for a universal host that was skipped in Step 1, refresh the lockfile so it is no longer marked skipped.
    const remainingSkippedUniversalHosts = skippedUniversalHosts.filter((h) => !selected.some((s) => s.id === h.id));
    if (skillReport && !dryRun && remainingSkippedUniversalHosts.length !== skippedUniversalHosts.length) {
        const addedUniversal = selected.filter((h) => !h.plugin && h.universal && !skillsSelected.some((s) => s.id === h.id));
        if (addedUniversal.length > 0) {
            skillReport = installCanonicalSkillsDetailed(
                [...canonicalHosts, ...addedUniversal],
                skills,
                process.env,
                Boolean(v.copy),
                false,
                pluginHostIds,
                remainingSkippedUniversalHosts.map((h) => h.id),
                lockMeta,
            );
        }
    }
    if (!dryRun && !skipSkills && pluginHostIds.length > 0) {
        recordPluginSkillLock(pluginHostIds, process.env, lockMeta);
    }

    if (skillReport) {
        if (dryRun) {
            const canonicalVerb = skillReport.canonicalChanged > 0 ? "would write" : "unchanged";
            const canonicalDetail = skillReport.canonicalChanged > 0
                ? `${skillReport.skillCount} skills (${abbrevHome(skillReport.canonical, home)})`
                : abbrevHome(skillReport.canonical, home);
            lines.push(`${"canonical".padEnd(20)}${"skill".padEnd(8)}${canonicalVerb.padEnd(16)}${canonicalDetail}`);
        }
        for (const hr of skillReport.hosts) {
            if (hr.installed === 0 && hr.skipped.length === 0) {
                lines.push(`${hr.hostId.padEnd(20)}${"skill".padEnd(8)}${"unchanged".padEnd(16)}${abbrevHome(hr.dir, home)}`);
            } else {
                const verb = dryRun ? "would install" : "installed";
                const modePlural = hr.mode === "copy" ? "copies" : "symlinks";
                const via = hr.universal ? `universal (${abbrevHome(hr.dir, home)})` : `${modePlural} in ${abbrevHome(hr.dir, home)}`;
                lines.push(`${hr.hostId.padEnd(20)}${"skill".padEnd(8)}${verb.padEnd(16)}${hr.installed + hr.unchanged} skills (${via})`);
            }
            for (const s of hr.skipped) {
                lines.push(`${hr.hostId.padEnd(20)}${"skill".padEnd(8)}${"by hand".padEnd(16)}${s.path} is another skill with the same name; left alone`);
            }
        }
        if (!dryRun) {
            const roots = [skillReport.canonical, ...skillReport.hosts.filter((h) => !h.universal).map((h) => h.dir)];
            writeRecord(configDir(), VERSION, [...new Set(roots)], skills.map((s) => s.name));
        }
    }

    const skillByHost = new Map(skillReport?.hosts.map((h) => [h.hostId, h]) ?? []);
    const summaryHosts = [...new Map([...skillsSelected, ...selected].map((h) => [h.id, h])).values()];
    const agents: SetupAgentSummary[] = summaryHosts.map((host) => {
        const acts = perHostActions.get(host.id) ?? [];
        const notes: string[] = [];
        let ok = true;
        let mcp = "skipped";
        let mcpSimple = false;
        const pluginActs = acts.filter((a) => a.target === "plugin" || a.target === "update");
        const mcpActs = acts.filter((a) => a.target === "mcp");
        if (pluginActs.length > 0) {
            if (pluginActs.some((a) => a.failed)) { mcp = "plugin failed"; ok = false; }
            else if (pluginActs.every((a) => a.kind === "unchanged")) mcp = "plugin unchanged (OAuth · auto-updates)";
            else mcp = dryRun ? "would install plugin (OAuth · auto-updates)" : "plugin installed (OAuth · auto-updates)";
            for (const m of mcpActs) if (m.kind === "manual") notes.push(redact(m.detail, auth));
        } else if (mcpActs.length > 0) {
            const m = mcpActs[0];
            if (m.failed) { mcp = "MCP failed"; ok = false; notes.push(m.detail); }
            else if (m.kind === "unchanged") { mcp = "MCP unchanged"; mcpSimple = true; }
            else if (m.kind === "manual") { mcp = "MCP by hand"; ok = false; notes.push(abbrevHome(redact(m.detail, auth), home)); }
            else { mcp = dryRun ? "MCP would add" : "MCP configured"; mcpSimple = !dryRun; }
        }
        let skillsDesc: string | undefined;
        const hr = skillByHost.get(host.id);
        if (hr) {
            const totalLinked = hr.installed + hr.unchanged;
            if (hr.universal) {
                skillsDesc = `universal (${abbrevHome(hr.dir, home)})`;
            } else {
                const modeWord = hr.mode === "copy" ? (totalLinked === 1 ? "copy" : "copies") : (totalLinked === 1 ? "symlink" : "symlinks");
                skillsDesc = `${totalLinked} ${modeWord} (${abbrevHome(hr.dir, home)})`;
            }
            for (const s of hr.skipped) notes.push(`${abbrevHome(s.path, home)} is another skill with the same name; left alone`);
        } else if (typeof host.skills !== "string") {
            skillsDesc = "skills via app upload";
        } else if (host.id === "claude-code" && auth.kind === "oauth") {
            skillsDesc = undefined; // plugin carries skills
        }
        const combinedMcp = mcpSimple && skillsDesc ? "MCP" : mcp;
        return { id: host.id, name: host.name, ...(host.id === activeId ? { active: true } : {}), ok, mcp: combinedMcp, skills: skillsDesc, notes };
    });
    if (skillReport && remainingSkippedUniversalHosts.length > 0) {
        const canonicalShort = abbrevHome(skillReport.canonical, home);
        for (const host of remainingSkippedUniversalHosts) {
            agents.push({
                id: host.id,
                name: host.name,
                ok: true,
                skipped: true,
                mcp: `MCP skipped (still reads shared ${canonicalShort})`,
                notes: [],
            });
        }
    }

    const viaPlugin = actions.some((a) => a.target === "plugin");
    const viaCanonical = Boolean(skillReport && skillReport.hosts.length > 0);
    const skillLinkPhrase = v.copy ? "with copies" : "with relative symlinks";
    const updates = [
        ...(viaPlugin ? [`Claude Code: auto-update on for the ${MARKETPLACE.name} marketplace (claude plugin update arcmira).`] : []),
        ...(viaCanonical ? [`Skills: canonical skills in ~/.agents/skills ${skillLinkPhrase} (npm i -g arcmira@latest).`] : []),
        ...(!viaPlugin && !viaCanonical ? ["The MCP server is remote and stays current on every call."] : []),
    ];
    const next: string[] = [];
    if (auth.kind === "oauth") {
        const directCliIds = new Set<AgentId>(["claude-code", "codex", "gemini", "opencode", "hermes-agent", "claude-desktop", "goose"]);
        const uiSignInHosts: typeof selected = [];
        for (const h of summaryHosts) {
            if (!connected.has(h.id)) continue;
            if (h.id === activeId) {
                if (h.id === "claude-code") {
                    next.push("Claude Code (active): run /mcp and Authenticate (or restart Claude Code if the plugin just installed).");
                } else if (h.id === "t3-code") {
                    next.push("T3 Code (active): open Settings -> MCP Servers, sign in to arcmira, then start a new thread.");
                } else if (directCliIds.has(h.id)) {
                    next.push(`${h.name} (active): ${h.signIn}`);
                } else {
                    next.push(`${h.name} (active): reload/reopen if needed, open MCP settings, and connect arcmira.`);
                }
                continue;
            }
            if (directCliIds.has(h.id)) next.push(`${h.name}: ${h.signIn}`);
            else uiSignInHosts.push(h);
        }
        if (uiSignInHosts.length === 1) {
            next.push(uiSignInHosts[0].signIn);
        } else if (uiSignInHosts.length > 1) {
            next.push(`Reload app if needed, then connect arcmira in settings: ${uiSignInHosts.map((h) => h.name).join(", ")}.`);
        }
    } else if (auth.kind === "key" && connected.has("codex")) {
        next.push("Codex: export ARCMIRA_API_KEY in the shell that starts Codex; it reads the key from there.");
    }
    process.exitCode = failed > 0 ? 1 : 0;
    return {
        dry_run: dryRun,
        ...(activeId ? { active_agent: activeId } : {}),
        auth: auth.kind,
        mcp_wired: connected.size > 0,
        canonical: skillReport ? abbrevHome(skillReport.canonical, home) : undefined,
        skill_count: skillReport?.skillCount,
        ...(lockMeta.manifestRev ? { skills_rev: lockMeta.manifestRev } : {}),
        ...(skillReport ? { skills_source: skillsSource } : {}),
        agents,
        lines,
        next,
        updates,
        first_prompt: FIRST_PROMPT,
        cli_key: Boolean(key),
        failed,
        ...(mcpSkipped ? { mcp_skipped: true } : {}),
    };
}


/** Credits from the plan, then the on-demand budget; rows only when the account has no credits block. */
function usageLine(me: Arcmira.MeResponse): string {
    const c = me.usage.credits;
    if (!c) return `rows used ${me.usage.rows_used} of ${me.usage.monthly_rows}${me.period_resets_at ? `, resets ${day(me.period_resets_at)}` : ""}`;
    const n = (x: number) => x.toLocaleString("en-US");
    const plan = c.plan.credits == null ? `${n(c.plan.used)} plan credits used` : `${n(c.plan.used)} of ${n(c.plan.credits)} plan credits used`;
    const onDemand = c.on_demand.enabled ? `, on-demand ${n(c.on_demand.used)}${c.on_demand.cap_credits == null ? "" : ` of ${n(c.on_demand.cap_credits)}`}` : ", on-demand off";
    const sources = [
        c.plan.credits == null ? null : `${n(Math.max(c.plan.credits - c.plan.used, 0))} plan`,
        c.granted ? `${n(c.granted)} granted` : null,
    ].filter(Boolean);
    const available = c.available == null ? "" : `, ${n(c.available)} available${sources.length > 1 ? ` (${sources.join(", ")})` : ""}`;
    return `${plan}${onDemand}${available}, resets ${day(c.plan.resets_at)}`;
}

const COMMANDS: Record<string, Command> = {
    search: {
        section: "data",
        operations: ["search"],
        summary: "Search spoken transcript passages for one topic or phrase, or browse newest passages by speaker, entity, or channel.",
        usage: "search [query] [--channel UC...] [--about ent_...] [--by ent_...] [--entity ent_...] [--kind sponsored|organic|mention] [--source S] [--fields full|compact] [--after DATE] [--before DATE] [--limit N]",
        examples: [
            'arcmira search "agent payments" --limit 3',
            'arcmira search "corporate cards" --about ent_14 --kind sponsored',
            "arcmira search --by ent_558 --limit 5",
            "arcmira search stablecoins --channel UC-DRzaGnL_vtBUpCFH5M0tg --after 2026-09-01 --before 2026-10-01",
        ],
        positionals: "text",
        options: {
            channel: { type: "string", multiple: true, short: "c", help: "Channel to search, by YouTube channel id (UC...). Repeat for up to 8." },
            entity: { type: "string", multiple: true, short: "e", help: "Passages with this entity, by ent_ id. Repeat for up to 8." },
            about: { type: "string", multiple: true, help: "Passages about this entity, by ent_ id. Repeat for up to 8." },
            by: { type: "string", multiple: true, help: "Passages spoken by this person, by ent_ id. Repeat for up to 8." },
            kind: { type: "string", multiple: true, oneOf: ["sponsored", "organic", "mention"], help: "Passage class: sponsored, organic or mention. Repeat to combine." },
            source: {
                type: "string",
                oneOf: ["arcmira", "creator_captions", "third_party_quick"],
                aliases: { arcmira_premium: "arcmira" },
                help: "arcmira, creator_captions or third_party_quick.",
            },
            fields: { type: "string", oneOf: ["full", "compact"], help: "full (default) or compact (omits redundant citation/label fields)." },
            ...dateOptions,
            ...limit(20, "Passages to return, 1 to 20. Default 5."),
        },
        run: ({ client, positionals, values: v }) =>
            client.transcripts.search({
                q: positionals.join(" ").trim() || undefined,
                channel_ids: many(v.channel).join(",") || undefined,
                entity_ids: many(v.entity).join(",") || undefined,
                about: many(v.about).join(",") || undefined,
                by: many(v.by).join(",") || undefined,
                kind: many(v.kind).join(",") || undefined,
                source: normalizeTranscriptSource(str(v.source)),
                fields: str(v.fields) as Arcmira.SearchTranscriptsRequestFields | undefined,
                after: str(v.after),
                before: str(v.before),
                limit: num(v.limit),
            }),
        print: (r: Arcmira.TranscriptSearchResponse, { values: v }) => {
            if (r.chunks.length === 0) console.log("No hits in the index.");
            const kindOnlySponsored = many(v.kind).length === 1 && many(v.kind)[0] === "sponsored";
            for (const c of r.chunks) {
                const isSponsored = (c as { sponsored?: boolean }).sponsored === true || kindOnlySponsored;
                const tag = isSponsored ? "[SPONSORED]  " : "";
                console.log(`${c.score.toFixed(3)}  ${tag}${c.channel_name ?? c.channel_id ?? "-"}  ${day(c.published_at)}  ${c.watch_url}`);
                console.log(`  ${c.text}`);
            }
            if (windowCut(r.window, str(v.before))) note(`Results stop at media published before ${day(r.window.before)}, where your plan's window ends.`);
            if (r.access) note(r.access.message);
            if (r.search_index.state === "catching_up" && r.search_index.missing_before) note(`Transcripts published before ${r.search_index.missing_before} are still being added to search.`);
        },
    },
    resolve: {
        section: "data",
        operations: ["resolve_entity"],
        summary: "Turn a name into one entity id: the best match, an assumed pick with its reason, or options to choose from.",
        usage: "resolve <name> [--type person|organization|product|topic|channel] [--context TEXT] [--limit N]",
        examples: ["arcmira resolve Ramp", "arcmira resolve TBPN --type channel", 'arcmira resolve Mercury --context "the startup bank"', "arcmira resolve Jordan --json | jq '.ask.options'"],
        positionals: "text",
        options: {
            type: { type: "string", short: "t", oneOf: ENTITY_TYPES, help: "Restrict candidates to one type. For a show pass channel and use its UC id." },
            context: { type: "string", help: 'What the user said about the name, in their words ("the startup bank", "on My First Million"). Settles close calls.' },
            ...limit(15, "Candidates to return, 1 to 15. Default 8."),
        },
        run: ({ client, positionals, values: v }) => client.entities.resolve({ q: positionals.join(" "), type: str(v.type) as Arcmira.ResolveEntitiesRequestType | undefined, context: str(v.context), limit: num(v.limit) }),
        print: (r: Arcmira.EntityResolveResponse) => {
            const page = (row: { page: string | null }) => (row.page ? `  ${row.page}` : "");
            if (r.best) console.log(`${rowLine(r.best)}${page(r.best)}`);
            else if (r.suggested) {
                console.log(`${rowLine(r.suggested)}${page(r.suggested)}`);
                console.log(`Assumed: ${r.suggested.name} (${r.suggested.type}), because ${r.suggested.evidence}. Say so when you use it, or pass --context to be sure.`);
            } else if (r.ask) {
                console.log(r.ask.question);
                for (const o of r.ask.options) console.log(`  ${o.id}  ${o.label}`);
                console.log("Pick one id, or pass --context with what you mean.");
            } else return console.log("No entity matches.");
            const picked = r.best?.id ?? r.suggested?.id;
            const others = r.ask ? [] : r.candidates.filter((c): c is Arcmira.ResolveCandidate => c !== null && c.id !== picked);
            if (others.length > 0) note(`Other matches:\n${others.map((c) => `  ${rowLine(c)}`).join("\n")}`);
        },
    },
    mentions: {
        section: "data",
        operations: ["list_mentions"],
        summary: "Catalog rows of where an entity was mentioned, newest first.",
        usage: "mentions <ent_...> [--channel UC...] [--appearance mentions|appearances|both] [--details brief|full] [--after DATE] [--before DATE] [--limit N] [--cursor C]",
        examples: ["arcmira mentions ent_14 --channel UC-DRzaGnL_vtBUpCFH5M0tg", "arcmira mentions ent_14 --appearance appearances --details full", "arcmira mentions --entity ent_14 --after 2026-08-01 --before 2026-09-01"],
        positionals: "optional",
        options: {
            entity: { type: "string", short: "e", help: "Entity, by ent_ id (or pass it as the first argument). arcmira resolve <name> prints it." },
            channel: { type: "string", short: "c", help: "Only this channel, by YouTube channel id (UC...)." },
            q: { type: "string", help: "Only mentions whose indexed text matches this query." },
            sentiment: { type: "string", oneOf: ["positive", "neutral", "negative"], help: "Sentiment filter." },
            appearance: { type: "string", oneOf: ["mentions", "appearances", "both"], help: "For people, mentions by others, their appearances, or both (default)." },
            "is-appearance": { type: "boolean", help: "Only a person's appearances. Equivalent to --appearance appearances." },
            details: { type: "string", oneOf: ["brief", "full"], help: "Brief (default) or full per-mention commercial details. Full requires Pro+." },
            ...dateOptions,
            ...limit(100, "Rows to return, 1 to 100. Default 10."),
            ...cursor,
        },
        run: async ({ client, positionals, values: v }) => {
            const positional = positionals[0];
            const flagged = str(v.entity);
            if (positional && flagged && positional !== flagged) {
                throw new UsageError(`mentions got two different entities ("${positional}" and "${flagged}")`, "invalid_option");
            }
            const entity_id = positional ?? flagged;
            if (!entity_id) throw new UsageError("mentions needs an ent_ id: arcmira mentions ent_14", "missing_entity", "arcmira resolve <name>");
            const appearance = str(v.appearance);
            if (appearance && v["is-appearance"] === true) throw new UsageError("use either --appearance or --is-appearance, not both", "invalid_option");
            const page = await client.mentions.list({
                entity_id,
                channel_id: str(v.channel),
                q: str(v.q),
                sentiment: str(v.sentiment) as Arcmira.ListMentionsRequestSentiment | undefined,
                is_appearance: appearance === "appearances" || v["is-appearance"] === true ? true : appearance === "mentions" ? false : undefined,
                after: str(v.after),
                before: str(v.before),
                details: str(v.details) === "full" ? "full" : undefined,
                limit: num(v.limit),
                cursor: str(v.cursor),
            });
            return page.response;
        },
        print: (r: Arcmira.MentionListResponse, { values: v }) => {
            if (r.mentions.length === 0) console.log("No mentions in the index.");
            for (const m of r.mentions) {
                const isSponsored = m.recommendations?.items?.some((item) => item.class === "sponsored") ?? false;
                const tag = isSponsored ? "[SPONSORED]  " : "";
                console.log(`${day(m.media.published_at)}  ${seconds(m.start_seconds).padStart(7)}  ${tag}${m.media.source_channel?.name ?? m.media.channel_id ?? "-"}  ${m.media.title ?? m.media.video_id}`);
            }
            if (windowCut(r.window, str(v.before))) note(`Results stop at media published before ${day(r.window.before)}, where your plan's window ends.`);
            nextPage(r);
        },
    },
    momentum: {
        section: "data",
        operations: ["get_entity_momentum"],
        summary: "Spoken-web heat for one to four entities: volume in a window of days against the same number of days before it. 10 credits per entity.",
        usage: "momentum <ent_...> [ent_... up to 4] [--days N]",
        examples: ["arcmira momentum ent_14", "arcmira momentum ent_14 ent_258320 --days 90"],
        positionals: "many",
        options: {
            days: { type: "string", int: [7, 365], help: "Lookback window in days, 7 to 365. Default 30." },
        },
        run: async ({ client, positionals, values: v }) => {
            if (positionals.length > 4) throw new UsageError("momentum takes one to four entities", "too_many_entities");
            return { momentum: await Promise.all(positionals.map((id) => client.entities.momentum({ id, days: num(v.days) }))) };
        },
        print: ({ momentum }: { momentum: Arcmira.EntityMomentumResponse[] }) => {
            const fmtPct = (pct: number | null | undefined) => (pct == null ? "n/a" : `${pct > 0 ? "+" : ""}${pct}%`);
            const fmtAbs = (n: number | null | undefined) => (n == null ? "" : ` (${n > 0 ? "+" : ""}${n})`);
            for (const r of momentum) {
                const v = r.volume as unknown as Record<string, number | null | undefined>;
                const parts: string[] = [];
                if (r.window.days !== 30 && v.mentions_window != null) {
                    parts.push(`mentions_window=${v.mentions_window}`);
                    if (v.mentions_prior_window != null) parts.push(`mentions_prior_window=${v.mentions_prior_window}`);
                    parts.push(`delta_window=${fmtPct(v.delta_window_pct)}${fmtAbs(v.delta_window_absolute)}`);
                    if (v.mentions_7d != null) parts.push(`mentions_7d=${v.mentions_7d}`);
                    if (v.total != null) parts.push(`total=${v.total}`);
                } else {
                    if (v.mentions_30d != null) parts.push(`mentions_30d=${v.mentions_30d}`);
                    if (v.mentions_prior_30d != null) parts.push(`mentions_prior_30d=${v.mentions_prior_30d}`);
                    if ("delta_30d_pct" in v || "delta_30d_absolute" in v) parts.push(`delta_30d=${fmtPct(v.delta_30d_pct)}${fmtAbs(v.delta_30d_absolute)}`);
                    if (v.mentions_7d != null) parts.push(`mentions_7d=${v.mentions_7d}`);
                    if (v.mentions_90d != null) parts.push(`mentions_90d=${v.mentions_90d}`);
                    if (v.total != null) parts.push(`total=${v.total}`);
                }
                console.log(`${r.entity.name} (${r.entity.id}): ${r.verdict}  ${r.window.days} days to ${day(r.window.before)}  ${parts.join("  ")}`);
                for (const s of r.top_shows.slice(0, 5)) console.log(`  ${String(s.mentions).padStart(5)}  ${s.channel_name ?? s.channel_id}`);
                if (r.paid_vs_organic) console.log(`  paid vs organic: ad reads ${r.paid_vs_organic.ad_reads}, endorsements ${r.paid_vs_organic.endorsements}, organic ${r.paid_vs_organic.organic}`);
                if (r.note) console.log(`  note: ${r.note}`);
            }
        },
    },
    sponsors: {
        section: "data",
        operations: ["list_channel_sponsors"],
        summary: "Recurring sponsors of a YouTube channel from the ad-read rollup.",
        usage: "sponsors <UC...> [--min-ad-reads N] [--status active|lapsed|ended|uncertain] [--limit N]",
        examples: ["arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg", "arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg --status active --limit 20"],
        positionals: "one",
        options: {
            "min-ad-reads": { type: "string", int: [1, 100], help: "Exclude sponsors with fewer ad reads. Default 3. Pro+." },
            status: { type: "string", oneOf: ["active", "lapsed", "ended", "uncertain"], help: "Filter by curated sponsorship status. Pro+." },
            ...limit(200, "Sponsors to return, 1 to 200. Pro+ past the free slice."),
        },
        run: ({ client, positionals: [channel_id], values: v }) =>
            client.channels.sponsors.list({
                channel_id,
                min_ad_reads: num(v["min-ad-reads"]),
                status: str(v.status) as Arcmira.channels.ListSponsorsRequestStatus | undefined,
                limit: num(v.limit),
            }),
        print: (r: Arcmira.ChannelSponsorsResponse) => {
            console.log(`${r.channel.name ?? r.channel.youtube_channel_id}: ${r.meta.count} of ${r.meta.total} sponsors`);
            for (const s of r.sponsors) {
                console.log(`${String(s.ad_reads).padStart(5)} ad reads  ${s.entity.name}  ${s.sponsor_status?.status ?? ""}  ${day(s.first_seen)} to ${day(s.last_seen)}`);
            }
            if (r.access) note(`${r.access.message}${r.access.unlock?.url ? `  ${r.access.unlock.url}` : ""}`);
        },
    },
    recommendations: {
        section: "data",
        operations: ["list_recommendations"],
        summary: "Who recommends an entity on air, and whether they were paid.",
        usage: "recommendations <ent_...> [--kind sponsored|organic|mention|all] [--channel UC...] [--after DATE] [--before DATE] [--limit N] [--cursor C]",
        examples: ["arcmira recommendations ent_14 --kind organic", "arcmira recommendations ent_14 --kind sponsored --after 2026-09-01"],
        positionals: "one",
        options: {
            kind: { type: "string", short: "k", oneOf: ["sponsored", "organic", "mention", "all"], help: "sponsored (paid ad reads), organic (unpaid), mention (neutral) or all. Default all." },
            channel: { type: "string", short: "c", help: "Only this channel, by YouTube channel id (UC...)." },
            ...dateOptions,
            ...limit(100, "Rows to return, 1 to 100, newest first. Default 10."),
            ...cursor,
        },
        run: async ({ client, positionals: [entity_id], values: v }) => {
            const kind = str(v.kind) ?? "all";
            const page = await client.recommendations.list({
                entity_id,
                class: kind === "all" ? undefined : (kind as Arcmira.ListRecommendationsRequestClass),
                channel_id: str(v.channel),
                after: str(v.after),
                before: str(v.before),
                limit: num(v.limit),
                cursor: str(v.cursor),
            });
            return page.response;
        },
        print: (r: Arcmira.RecommendationListResponse, { values: v }) => {
            if (r.recommendations.length === 0) console.log("No recommendations in the index.");
            for (const x of r.recommendations) {
                console.log(`${day(x.media.published_at)}  ${x.class.padEnd(9)}  ${x.media.source_channel?.name ?? x.media.channel_id ?? "-"}  ${x.media.title ?? x.media.video_id}${x.promo_code ? `  code ${x.promo_code}` : ""}`);
                if (x.verbatim_quote) console.log(`  "${x.verbatim_quote}"`);
            }
            if (windowCut(r.window, str(v.before))) note(`Results stop at media published before ${day(r.window.before)}, where your plan's window ends.`);
            nextPage(r);
        },
    },
    episodes: {
        section: "data",
        operations: ["list_channel_videos"],
        summary: "The newest indexed videos of a YouTube channel.",
        usage: "episodes <UC...> [--after DATE] [--before DATE] [--limit N] [--cursor C]",
        examples: ["arcmira episodes UClWkDGXEzsh77GAhs90wpXw --limit 1", "arcmira episodes UC-DRzaGnL_vtBUpCFH5M0tg --after 2026-09-01", "arcmira api GET /v1/channels/UC-DRzaGnL_vtBUpCFH5M0tg/videos -F limit=1 --paginate"],
        positionals: "one",
        options: { ...dateOptions, ...limit(25, "Episodes to return, 1 to 25. Default 10."), ...cursor },
        run: async ({ client, positionals: [channel_id], values: v }) =>
            (await client.channels.videos.list({ channel_id, after: str(v.after), before: str(v.before), limit: num(v.limit), cursor: str(v.cursor) })).response,
        print: (r: Arcmira.ChannelVideosResponse) => {
            if (r.episodes.length === 0) return console.log("Nothing indexed for this channel.");
            for (const e of r.episodes) console.log(`${day(e.published_at)}  ${e.video_id}  ${seconds(e.duration_seconds).padStart(7)}  ${e.title ?? ""}`);
            note(`indexed through ${day(r.indexed_through)}${r.index_age_days != null ? ` (${r.index_age_days} days ago)` : ""}`);
            nextPage(r);
        },
    },
    "transcripts get": {
        section: "data",
        operations: ["get_transcript"],
        summary: "Full transcript of one YouTube video from its URL or id.",
        usage: "transcripts get <video-url-or-id> [--quality arcmira|youtube] [--retry] [--language de,en] [--paragraphs] [--start S --end S] [--max-chars N] [--fields full|compact]",
        examples: [
            "arcmira transcripts get https://www.youtube.com/watch?v=CusJwCsDHHM --start 0 --end 120",
            "arcmira transcript CusJwCsDHHM --json | jq -r '.lines[].text'",
            "arcmira transcripts get CusJwCsDHHM --quality arcmira --json | jq -r '.lines[].text'",
        ],
        positionals: "one",
        options: {
            quality: {
                type: "string",
                oneOf: ["arcmira", "youtube"],
                aliases: { premium: "arcmira", captions: "youtube" },
                help: "arcmira (speaker-labeled, 22.4:1 proper-noun accuracy, 95% named speakers; 10 credits/started 5 min once per account, 5 on Ultra first 1,000h/mo) or youtube (YouTube captions; 5 credits/started 5 min of the requested window). Omit to serve an indexed Arcmira transcript automatically and fall back to YouTube captions if unindexed. Explicit arcmira on an unindexed video starts on-demand transcription using credits from your plan, then your on-demand budget, and exits 4 while pending.",
            },
            language: { type: "string", short: "l", help: "Language code or comma-separated priority list, like de,en." },
            paragraphs: { type: "boolean", help: "Paragraphs for reading instead of timestamped lines." },
            start: { type: "string", number: true, help: "Window start in seconds." },
            end: { type: "string", number: true, help: "Window end in seconds." },
            "max-chars": { type: "string", int: [1000, 100000], help: "Character budget (1000 to 100000) for server-side transcript pagination." },
            fields: { type: "string", oneOf: ["full", "compact"], help: "full (default) or compact (omits language catalogs)." },
            retry: { type: "boolean", help: "Arcmira transcripts only. Transcribe again after the last attempt failed; this uses credits again." },
        },
        run: ({ client, positionals: [video], values: v }) =>
            client.transcripts.get({
                video_id: videoIdOf(video),
                quality: normalizeTranscriptQuality(str(v.quality)),
                language: str(v.language),
                timestamps: v.paragraphs ? false : undefined,
                start: num(v.start),
                end: num(v.end),
                max_chars: num(v["max-chars"]),
                fields: str(v.fields) as Arcmira.GetTranscriptsRequestFields | undefined,
                retry: v.retry ? true : undefined,
            }),
        exitCode: (r: Arcmira.TranscriptResult) => {
            if (r.state === "ready") return 0;
            if (r.state === "failed") {
                const next = r.last_attempt.status === "refund_pending" ? "Its refund is still settling; try again later." : "Run it again with --retry to transcribe it again, which uses credits again.";
                note(`The last Arcmira transcription of ${r.video_id} ${r.last_attempt.status === "failed" ? "failed" : "was refunded"} (${r.last_attempt.error.replace(/\.$/, "")}). ${next}`);
                return 1;
            }
            const eta = r.job.eta_seconds != null ? `, about ${Math.max(1, Math.round(r.job.eta_seconds / 60))} min left` : "";
            note(`Arcmira transcript for ${r.video_id} is still ${r.job.status}${eta}. Run the same command again later; it reads this job and never uses credits twice.`);
            return EXIT_PENDING;
        },
        print: (r: Arcmira.TranscriptResult) => {
            if (r.state !== "ready") return;
            const names = new Map((r.speakers ?? []).map((s) => [s.id, s.name]));
            const who = (id: number | undefined) => (id == null ? "" : `${names.get(id) ?? `Speaker ${id}`}: `);
            for (const line of r.lines ?? []) console.log(`[${seconds(line.start)}] ${who(line.speaker)}${line.text}`);
            for (const p of r.paragraphs ?? []) console.log(`${who(p.speaker)}${p.text}\n`);
            note(`${r.video.title || r.video.id}  ${r.quality}  ${r.language}  ${(r.rows_billed * CREDITS_PER_ROW).toLocaleString("en-US")} credits`);
        },
    },
    "transcripts quote": {
        section: "data",
        operations: ["quote_transcription"],
        summary: "Free whole-video Arcmira transcript price, in credits, before you read it.",
        usage: "transcripts quote <video-url-or-id>",
        examples: ["arcmira transcripts quote CusJwCsDHHM", "arcmira transcripts quote CusJwCsDHHM --json"],
        positionals: "one",
        options: {},
        run: ({ client, positionals: [video] }) => client.transcripts.quote({ video_id: videoIdOf(video) }),
        print: (quote: Arcmira.PremiumQuote) => console.log(JSON.stringify(quote, null, 2)),
    },
    occurrences: {
        section: "data",
        operations: ["count_mentions"],
        summary: "Ranked counts of which entities a set of channels or videos mention.",
        usage: "occurrences --channel UC... [--channel ...] [--entity ent_...] [--video ID] [--type topic|person|organization|product|channel] [--mode mentions|appearances|both] [--after DATE] [--before DATE] [--limit N]",
        examples: ["arcmira occurrences --channel UC-DRzaGnL_vtBUpCFH5M0tg --type topic", "arcmira occurrences -c UC-DRzaGnL_vtBUpCFH5M0tg -c UClWkDGXEzsh77GAhs90wpXw -t organization -t product"],
        positionals: "none",
        options: {
            channel: { type: "string", multiple: true, short: "c", help: "Channel, by YouTube channel id (UC...). Repeat for up to 8; two or more also return shared." },
            entity: { type: "string", multiple: true, short: "e", help: "Entity to count, by ent_ id. Repeat for up to 20." },
            video: { type: "string", multiple: true, help: "11-character YouTube video id. Repeat for up to 20." },
            type: { type: "string", multiple: true, short: "t", oneOf: ENTITY_TYPES, help: "Entity type to count. Repeat to combine." },
            mode: { type: "string", oneOf: ["mentions", "appearances", "both"], help: "mentions (default), appearances or both." },
            ...dateOptions,
            ...limit(40, "Rows in the ranked table, 1 to 40. Default 20."),
        },
        run: async ({ client, values: v }) => {
            if (many(v.channel).length + many(v.entity).length + many(v.video).length === 0) throw new UsageError("occurrences needs at least one --channel, --entity or --video", "missing_scope");
            for (const video of many(v.video)) if (!VIDEO_ID.test(video)) throw new UsageError(`"${video}" is not an 11-character YouTube video id`, "invalid_video");
            return client.mentions.count({
                channel_ids: many(v.channel).join(",") || undefined,
                entity_ids: many(v.entity).join(",") || undefined,
                video_ids: many(v.video).join(",") || undefined,
                entity_types: many(v.type).join(",") || undefined,
                mode: str(v.mode) as Arcmira.CountMentionsRequestMode | undefined,
                after: str(v.after),
                before: str(v.before),
                limit: num(v.limit),
            });
        },
        print: (r: Arcmira.MentionCountsResponse) => {
            if (r.rows.length === 0) return console.log("No rows.");
            for (const row of r.rows) console.log(`${String(row.count).padStart(5)} episodes  ${String(row.occurrences).padStart(6)} times  ${row.type.padEnd(12)}  ${row.name}${row.channel_name ? `  on ${row.channel_name}` : ""}`);
            if (r.shared.length > 0) {
                console.log("shared across channels:");
                for (const s of r.shared) console.log(`  ${s.channel_count} channels  ${s.type.padEnd(12)}  ${s.name}`);
            }
        },
    },
    status: {
        section: "data",
        operations: ["get_me", "get_channel_coverage"],
        summary: "Your account, key and plan, or what the index holds for a channel.",
        usage: "status [UC...]",
        examples: ["arcmira status", "arcmira status UC-DRzaGnL_vtBUpCFH5M0tg"],
        positionals: "optional",
        options: {},
        run: ({ client, positionals: [channel_id] }) => (channel_id ? client.channels.coverage({ channel_id }) : client.me.get()),
        print: (r: any) => {
            if (r.channel) {
                const c = r.channel as Arcmira.ChannelCoverageResponse["channel"];
                console.log(`${c.youtube_channel_id}: ${c.searchable_videos} searchable videos, indexed through ${day(c.indexed_through)}`);
                return note(r.note);
            }
            const me = r as Arcmira.MeResponse;
            console.log(`${accountLine(me)}  plan ${me.tier}  ${usageLine(me)}  scopes ${me.scopes.join(",")}  key from ${keySource}`);
        },
    },
    "trackers create": {
        section: "follow",
        operations: ["add_monitor_entities"],
        summary: "Follow an exact name in a monitor. Alerts fire when newly analyzed media mention it, even before Arcmira has indexed it.",
        usage: "trackers create <exact name|UC...> --type person|organization|org|product|topic|channel --monitor ID [--person-match-mode mentions|appearances|both]",
        examples: [
            "arcmira follow Ramp --type org --monitor <monitor-id>",
            'arcmira follow "Sam Altman" --type person --person-match-mode both --monitor <monitor-id>',
            "arcmira trackers create UC-DRzaGnL_vtBUpCFH5M0tg --type channel --monitor <monitor-id>",
        ],
        positionals: "text",
        options: {
            type: { type: "string", short: "t", oneOf: FOLLOW_TYPES, help: "What the name is: person, organization (or org), product, topic or channel. Required. A channel is followed by its YouTube channel id." },
            monitor: { type: "string", short: "m", help: "The monitor that follows the name and alerts on it, by the id arcmira monitors list prints. Required." },
            "person-match-mode": { type: "string", oneOf: PERSON_MATCH_MODES, help: "For a person: mentions (default), appearances (on air) or both." },
        },
        run: ({ client, positionals, values: v }) => {
            const type = str(v.type)!;
            return client.monitors.entities.add({
                "Idempotency-Key": uuid(),
                id: str(v.monitor)!,
                names: [{ name: positionals.join(" "), type: (type === "org" ? "organization" : type) as Arcmira.monitors.AddEntitiesRequest.Names.Item.Type }],
                person_match_mode: str(v["person-match-mode"]) as Arcmira.monitors.AddEntitiesRequest.PersonMatchMode | undefined,
            });
        },
        print: (r: Arcmira.MonitorAddEntitiesResponse) => {
            for (const x of r.results) console.log(entityResultLine(x));
        },
        exitCode: (r: Arcmira.MonitorAddEntitiesResponse) => (r.results.every((x) => x.attached) ? 0 : 1),
    },
    "trackers list": {
        section: "follow",
        operations: ["list_trackers"],
        summary: "Every name the account follows.",
        usage: "trackers list",
        examples: ["arcmira trackers list", "arcmira trackers list --json | jq -r '.trackers[].id'"],
        positionals: "none",
        options: {},
        run: ({ client }) => client.trackers.list(),
        print: (r: Arcmira.TrackerListResponse) => {
            if (r.trackers.length === 0) return console.log("No trackers. Follow a name in a monitor: arcmira follow Ramp --type org --monitor <monitor-id>");
            for (const t of r.trackers) console.log(trackerLine(t));
        },
    },
    "monitors list": {
        section: "follow",
        operations: ["list_monitors"],
        summary: "The account's monitors: groups of followed names that alert together.",
        usage: "monitors list",
        examples: ["arcmira monitors list", "arcmira monitors list --json | jq -r '.monitors[] | .id + \"  \" + .name'"],
        positionals: "none",
        options: {},
        run: ({ client }) => client.monitors.list(),
        print: (r: Arcmira.MonitorListResponse) => {
            if (r.monitors.length === 0) return console.log('No monitors. Create one: arcmira monitors create "Fintech" --frequency daily');
            for (const m of r.monitors) console.log(`${m.id}  ${m.name}  ${m.notify_frequency ?? "-"}  ${m.tracker_count} trackers  ${m.alerts_this_month} alerts this month${m.paused ? "  paused" : ""}`);
        },
    },
    "monitors create": {
        section: "follow",
        operations: ["create_monitor"],
        summary: "Create a monitor and choose how it alerts: email, webhook or Slack.",
        usage: "monitors create <name> --frequency realtime|hourly|daily|weekly [--email ADDRESS ...] [--webhook-url URL] [--slack-integration ID --slack-channel ID]",
        examples: ['arcmira monitors create "Fintech" --frequency daily', 'arcmira monitors create "Launches" --frequency realtime --webhook-url https://example.com/hook'],
        positionals: "text",
        options: { ...monitorOptions },
        run: ({ client, positionals, values: v }) => {
            if (!str(v.frequency)) throw new UsageError("monitors create needs --frequency: realtime (as it happens), hourly, daily or weekly (a digest)", "missing_frequency");
            return client.monitors.create({ "Idempotency-Key": uuid(), name: positionals.join(" "), ...monitorFields(v) });
        },
        print: (r: Arcmira.MonitorMutationResponse) => printMonitor(r),
    },
    "monitors update": {
        section: "follow",
        operations: ["update_monitor"],
        summary: "Rename, pause, resume or change how a monitor alerts.",
        usage: "monitors update <monitor-id> [--name TEXT] [--frequency F] [--email ADDRESS ...] [--webhook-url URL] [--slack-integration ID --slack-channel ID] [--pause|--resume]",
        examples: ["arcmira monitors update <monitor-id> --pause", "arcmira monitors update <monitor-id> --frequency hourly --email you@example.com"],
        positionals: "one",
        options: {
            name: { type: "string", help: "New name, 1 to 100 characters." },
            ...monitorOptions,
            pause: { type: "boolean", help: "Stop alerts until --resume." },
            resume: { type: "boolean", help: "Alert again." },
        },
        run: ({ client, positionals: [id], values: v }) => {
            if (v.pause && v.resume) throw new UsageError("pass --pause or --resume, not both", "invalid_option");
            const fields = { name: str(v.name), ...monitorFields(v), paused: v.pause ? true : v.resume ? false : undefined };
            if (Object.values(fields).every((value) => value === undefined)) throw new UsageError("monitors update needs a field to change, like --pause", "missing_field");
            return client.monitors.update({ "Idempotency-Key": uuid(), id, ...fields });
        },
        print: (r: Arcmira.MonitorMutationResponse) => printMonitor(r),
    },
    "monitors trackers": {
        section: "follow",
        operations: ["list_monitor_trackers"],
        summary: "The names one monitor follows.",
        usage: "monitors trackers <monitor-id>",
        examples: ["arcmira monitors trackers <monitor-id>", "arcmira monitors trackers <monitor-id> --json | jq -r '.trackers[].entity_name'"],
        positionals: "one",
        options: {},
        run: ({ client, positionals: [id] }) => client.monitors.trackers.list({ id }),
        print: (r: Arcmira.MonitorTrackersResponse) => {
            if (r.trackers.length === 0) return console.log("This monitor follows nothing yet. Add entities: arcmira monitors add <monitor-id> ent_14");
            for (const t of r.trackers) console.log(trackerLine(t));
        },
    },
    "monitors add": {
        section: "follow",
        operations: ["add_monitor_entities"],
        summary: "Follow indexed entities by id on a monitor, creating a tracker for each.",
        usage: "monitors add <monitor-id> <ent_...> [ent_... up to 90] [--person-match-mode mentions|appearances|both]",
        examples: ["arcmira monitors add <monitor-id> ent_14 ent_258320", "arcmira monitors add <monitor-id> ent_91 --person-match-mode both"],
        positionals: "many",
        options: { "person-match-mode": { type: "string", oneOf: PERSON_MATCH_MODES, help: "For people: mentions (default), appearances (on air) or both." } },
        run: ({ client, positionals: [id, ...entity_ids], values: v }) =>
            client.monitors.entities.add({ "Idempotency-Key": uuid(), id, entity_ids: [...new Set(entity_ids)], person_match_mode: str(v["person-match-mode"]) as Arcmira.monitors.AddEntitiesRequest.PersonMatchMode | undefined }),
        print: (r: Arcmira.MonitorAddEntitiesResponse) => {
            for (const x of r.results) console.log(entityResultLine(x));
        },
    },
    "monitors attach": {
        section: "follow",
        operations: ["add_monitor_trackers"],
        summary: "Move existing trackers onto a monitor.",
        usage: "monitors attach <monitor-id> <trk_...> [trk_... up to 90]",
        examples: ["arcmira monitors attach <monitor-id> trk_123", "arcmira trackers list --json | jq -r '.trackers[].id' | xargs arcmira monitors attach <monitor-id>"],
        positionals: "many",
        options: {},
        run: ({ client, positionals: [id, ...tracker_ids] }) => client.monitors.trackers.add({ "Idempotency-Key": uuid(), id, tracker_ids: [...new Set(tracker_ids)] }),
        print: (r: Arcmira.MonitorAddTrackersResponse) => console.log(`${r.attached_count} attached to ${r.monitor_id}. ${r.message}`),
    },
    "integrations slack": {
        section: "follow",
        operations: ["list_slack_integrations"],
        summary: "Connected Slack workspaces and their channels, for monitors create --slack-integration.",
        usage: "integrations slack",
        examples: ["arcmira integrations slack", "arcmira integrations slack --json"],
        positionals: "none",
        options: {},
        run: ({ client }) => client.integrations.slack.list(),
        print: (r: Arcmira.SlackIntegrationListResponse) => {
            if (r.integrations.length === 0) return console.log("No Slack workspace connected. Connect one at https://arcmira.com/dashboard");
            for (const i of r.integrations) {
                console.log(`${i.id}  ${i.team_name}`);
                for (const c of i.channels) console.log(`  ${c.id}  ${c.name ?? ""}${c.id === i.default_channel_id ? "  (default)" : ""}`);
            }
        },
    },
    login: {
        section: "account",
        operations: ["create_signup", "verify_signup"],
        summary: "Get a key by email, or save one, so later commands need no ARCMIRA_API_KEY.",
        usage: "login <email> [--code CODE] | login --key arc_sk_...",
        examples: ["arcmira login you@example.com", "arcmira login you@example.com --code 482913", "arcmira login --key arc_sk_..."],
        positionals: "optional",
        needsKey: false,
        options: { code: { type: "string", help: "The six digit code emailed by `arcmira login <email>`." } },
        run: async ({ positionals: [email], values: v, baseUrl }) => {
            if (str(v.key)) {
                saveKey(str(v.key)!);
                return { saved: configPath() };
            }
            if (!email || !email.includes("@")) throw new UsageError("login needs an email address, or --key to save a key you have", "missing_email");
            if (!str(v.code)) {
                await postJson(baseUrl, "v1/signups", { email, src: "cli" });
                return { sent: email, next: `arcmira login ${email} --code <code from the email>` };
            }
            if (!/^\d{6}$/.test(str(v.code)!)) throw new UsageError("--code is the six digit code from the email", "invalid_code");
            const verified = (await postJson(baseUrl, "v1/signups/verify", { email, code: str(v.code) })) as { key: string; key_id: string; tier: string; rows_allotted: number };
            saveKey(verified.key);
            return { saved: configPath(), tier: verified.tier, key_id: verified.key_id, rows_allotted: verified.rows_allotted };
        },
        print: (r: { saved?: string; sent?: string; next?: string; tier?: string }) => {
            if (r.sent) return console.log(`Sent a code to ${r.sent}. Next: ${r.next}`);
            console.log(`Key saved to ${r.saved}${r.tier ? ` (plan ${r.tier})` : ""}. Try: arcmira status`);
        },
    },
    logout: {
        section: "account",
        summary: "Delete the key saved by `arcmira login`.",
        usage: "logout",
        examples: ["arcmira logout", "arcmira logout && arcmira login you@example.com"],
        positionals: "none",
        needsKey: false,
        options: {},
        run: async () => {
            rmSync(configPath(), { force: true });
            return { removed: configPath() };
        },
        print: (r: { removed: string }) => console.log(`Removed ${r.removed}`),
    },
    whoami: {
        section: "account",
        operations: ["get_me"],
        summary: "The key in use: the account it spends and your role there, its id, label, plan, scopes, rate limit, credits, and where it came from.",
        usage: "whoami",
        examples: ["arcmira whoami", "arcmira whoami --json"],
        positionals: "none",
        options: {},
        run: ({ client }) => client.me.get(),
        print: (me: Arcmira.MeResponse) => {
            console.log(`${accountLine(me)}  plan ${me.tier}  scopes ${me.scopes.join(",")}  rate limit ${me.rate_limit} a minute`);
            console.log(usageLine(me));
            const credential = [me.credential_kind === "oauth" ? "oauth token" : "key", me.key_label ? `"${me.key_label}"` : "", me.key_id ?? ""].filter(Boolean).join(" ");
            console.log(`${credential}${me.email_masked ? `  as ${me.email_masked}` : ""}  from ${keySource}`);
        },
    },
    "auth token": {
        section: "account",
        summary: "Print the key in use, masked; --reveal prints it whole for scripts.",
        usage: "auth token [--reveal]",
        examples: ["arcmira auth token", 'curl -H "Authorization: Bearer $(arcmira auth token --reveal)" https://api.arcmira.com/v1/me'],
        positionals: "none",
        options: { reveal: { type: "boolean", help: "Print the whole key on stdout and nothing else." } },
        run: async ({ apiKey, values }) => ({ key: values.reveal ? apiKey : mask(apiKey ?? ""), source: keySource }),
        print: (r: { key: string; source: string }, { values }) => console.log(values.reveal ? r.key : `${r.key}  from ${r.source}`),
    },
    setup: {
        section: "account",
        summary: "Connect the Arcmira MCP server and skills to Claude Code, Codex, Antigravity, Gemini CLI, Grok Build (Cursor), T3 Code, or other coding agents you choose.",
        usage: "setup [--only <agent>] [--exclude-agent <agent>] [--auth oauth|key] [--copy] [--dry-run] [--yes] [--mcp-only]",
        examples: ["arcmira setup", "arcmira setup --dry-run", "arcmira setup --mcp-only", "arcmira setup --only claude-code --only grok-build-cursor --yes"],
        positionals: "none",
        needsKey: false,
        options: {
            only: { type: "string", multiple: true, oneOf: AGENTS, help: "Set up this agent only, found or not. Repeat for more." },
            agent: { type: "string", multiple: true, oneOf: AGENTS, help: "Select an agent. Repeat for more." },
            "exclude-agent": { type: "string", multiple: true, oneOf: AGENTS, help: "Opt out an agent. Repeat for more." },
            auth: { type: "string", oneOf: ["oauth", "key"], help: "oauth (default): each agent signs in through the browser. key: send the key in use as a bearer header, no browser." },
            "dry-run": { type: "boolean", help: "Print planned MCP and skill changes without writing anything." },
            yes: { type: "boolean", short: "y", help: "Apply without asking." },
            copy: { type: "boolean", help: "Copy skill files instead of creating relative symlinks." },
            offline: { type: "boolean", help: "Use bundled fallback skills without fetching updates from the Arcmira manifest." },
            "no-skills": { type: "boolean", help: "Skip skill installation." },
            "no-mcp": { type: "boolean", help: "Skip MCP wiring." },
            "mcp-only": { type: "boolean", help: "Skip skills and configure MCP only." },
            json: { type: "boolean", help: "Print setup result as JSON." },
        },
        run: runSetup,
        exitCode: (r: SetupResult) => (r.failed > 0 ? 1 : 0),
        print: (r: SetupResult) => {
            const c = ansi();
            if (r.dry_run) {
                for (const line of r.lines) console.log(line);
                return note("dry run: nothing changed. Apply: arcmira setup --yes");
            }
            const maxCol = Math.min(process.stdout.columns || 96, 96);
            if (r.mcp_skipped && !r.canonical && r.agents.length === 0) {
                console.log(c.dim("MCP setup skipped; nothing changed."));
                console.log(c.dim("Add MCP anytime: arcmira setup --mcp-only"));
                return;
            }
            if (r.canonical && r.skill_count) {
                console.log(`${c.green("✓")} ${c.bold("Canonical store")}  ${r.canonical} ${c.dim(`(${r.skill_count} skills)`)}`);
            }
            const displayName = (a: SetupAgentSummary) => (a.active ? `${a.name} (active)` : a.name);
            const nameWidth = Math.min(r.active_agent ? 26 : 21, Math.max(12, ...r.agents.map((a) => displayName(a).length)) + 2);
            for (const a of r.agents) {
                if (a.skipped) {
                    console.log(c.dim(`  ○ ${a.name.padEnd(nameWidth)}${a.mcp}`));
                    continue;
                }
                const mark = a.ok ? c.green("✓") : c.yellow("!");
                const detail = a.skills
                    ? (a.mcp === "MCP"
                        ? `MCP + ${a.skills}`
                        : a.mcp === "skipped"
                            ? `${a.skills} ${c.dim("(MCP skipped)")}`
                            : `${a.mcp} · ${a.skills}`)
                    : a.mcp;
                const label = a.active ? c.green(displayName(a).padEnd(nameWidth)) : displayName(a).padEnd(nameWidth);
                console.log(`  ${mark} ${label}${detail}`);
                for (const extra of a.notes) {
                    for (const wrapped of wrapLines(extra, maxCol, "    ", "    ")) console.log(c.dim(wrapped));
                }
            }
            const configuredNames = r.agents.filter((a) => !a.skipped && a.ok).map((a) => a.name);
            if (configuredNames.length > 0) {
                for (const wrapped of wrapLines(`Configured agents: ${configuredNames.join(", ")}`, maxCol, "  ", "")) {
                    console.log(wrapped.startsWith("Configured agents:") ? wrapped.replace("Configured agents:", c.bold("Configured agents:")) : wrapped);
                }
            }
            if (r.next.length > 0) {
                console.log("");
                console.log(c.bold("Next, sign in once per agent:"));
                for (const step of r.next) {
                    for (const wrapped of wrapLines(step, maxCol, "    ", "  ")) console.log(wrapped);
                }
            }
            console.log("");
            console.log(c.bold("Updates (Arcmira ships weekly):"));
            for (const line of r.updates) {
                for (const wrapped of wrapLines(line, maxCol, "    ", "  ")) console.log(wrapped);
            }
            console.log("");
            for (const wrapped of wrapLines(`Then ask your agent: "${r.first_prompt}"`, maxCol, "  ", "")) console.log(wrapped);
            console.log(c.dim("Undo anytime: arcmira skills remove"));
            if (r.mcp_skipped || !r.mcp_wired) console.log(c.dim("Add MCP anytime: arcmira setup --mcp-only"));
            console.log(c.dim("Other agents: npx add-mcp https://mcp.arcmira.com/mcp"));
            if (!r.cli_key && !(r.auth === "oauth" && r.mcp_wired)) {
                note("The arcmira command line has no key yet: arcmira login you@example.com");
            }
        },
    },
    skills: {
        section: "account",
        summary: "List, sync, or remove Arcmira skills installed in the canonical store.",
        usage: "skills <list|sync|remove> [--paths] [--offline] [--json]",
        examples: ["arcmira skills list", "arcmira skills list --paths", "arcmira skills sync", "arcmira skills remove"],
        positionals: "one",
        needsKey: false,
        options: {
            paths: { type: "boolean", help: "Show canonical store and agent symlink paths (for skills list)." },
            offline: { type: "boolean", help: "Skip remote manifest fetch and use bundled fallback skills." },
            json: { type: "boolean", help: "Print JSON." },
            yes: { type: "boolean", short: "y", help: "Remove without asking." },
        },
        run: async ({ positionals, values, baseUrl }) => {
            const { abbrevHome, compareAgentPriority, hosts, installCanonicalSkillsDetailed, readCanonicalSkills, readSkillLock, recordPath, removeCanonicalSkills, updateSkillLockMeta, writeRecord } = loadSetup();
            const action = positionals[0];
            if (action === "list") {
                const home = process.env.HOME || process.env.USERPROFILE || homedir();
                const lock = readSkillLock(home, process.env);
                const allHosts = hosts(process.env);
                const { lstatSync } = await import("node:fs");
                const { relative } = await import("node:path");
                const linked = Object.entries(lock?.links ?? {})
                    .map(([id, names]) => {
                        const h = allHosts.find((x) => x.id === id);
                        const dir = typeof h?.skills === "string" ? h.skills : "";
                        const rel = dir && lock?.canonical ? (relative(dir, lock.canonical) || ".") : "../../.agents/skills";
                        let isLink = false;
                        if (dir && names.length > 0) {
                            try { isLink = lstatSync(join(dir, names[0])).isSymbolicLink(); } catch {}
                        }
                        return {
                            id,
                            name: h?.name ?? id,
                            dir: dir ? abbrevHome(dir, home) : id,
                            target: rel,
                            count: names.length,
                            mode: isLink ? (names.length === 1 ? "symlink" : "symlinks") : (names.length === 1 ? "copy" : "copies"),
                        };
                    })
                    .sort((a, b) => compareAgentPriority(a.id, b.id));
                const universal = (lock
                    ? Array.isArray(lock.universal)
                        ? lock.universal.map((id) => ({ id, name: allHosts.find((x) => x.id === id)?.name ?? id }))
                        : allHosts.filter((h) => h.present && h.universal).map((h) => ({ id: h.id, name: h.name }))
                    : []).sort((a, b) => compareAgentPriority(a.id, b.id));
                const skippedUniversal = (lock && Array.isArray(lock.skippedUniversal) && lock.skills.length > 0
                    ? lock.skippedUniversal.map((id) => ({ id, name: allHosts.find((x) => x.id === id)?.name ?? id }))
                    : []).sort((a, b) => compareAgentPriority(a.id, b.id));
                const plugins = (lock && Array.isArray(lock.plugins)
                    ? lock.plugins.map((id) => ({ id, name: allHosts.find((x) => x.id === id)?.name ?? id }))
                    : []).sort((a, b) => compareAgentPriority(a.id, b.id));
                const bundledByName = new Map(getSkills().map((s) => [s.name, s.content]));
                const sortedNames = [...(lock?.skills ?? [])].sort();
                const items = sortedNames.map((name) => {
                    let content = "";
                    if (lock?.canonical) {
                        try { content = readFileSync(join(lock.canonical, name, "SKILL.md"), "utf8"); } catch {}
                    }
                    if (!content) content = bundledByName.get(name) ?? "";
                    return { name, description: extractSkillDescription(content) };
                });
                const source = !lock ? null : lock.manifestRev ? "manifest" : sortedNames.length > 0 ? "bundled" : "plugin";
                return {
                    lock,
                    version: VERSION,
                    rev: lock?.manifestRev ?? null,
                    source,
                    total: sortedNames.length,
                    canonical: lock ? abbrevHome(lock.canonical, home) : undefined,
                    skills: lock?.skills ?? [],
                    items,
                    linked,
                    universal,
                    skippedUniversal,
                    plugins,
                };
            }
            if (action === "sync") {
                const home = process.env.HOME || process.env.USERPROFILE || homedir();
                const lock = readSkillLock(home, process.env);
                const allHosts = hosts(process.env);
                const { fetchSkillsManifest, surfaceFromLock } = loadSkillsSync();
                const surface = surfaceFromLock(lock);
                const hostIds = [...new Set([...Object.keys(lock?.links ?? {}), ...(lock?.universal ?? [])])];
                const targetHosts = hostIds
                    .map((id) => allHosts.find((h) => h.id === id))
                    .filter((h): h is NonNullable<typeof h> => Boolean(h));
                const pluginIds = (lock?.plugins ?? []) as AgentId[];
                const skippedUniversalIds = (lock?.skippedUniversal ?? []) as AgentId[];

                let fetched = await fetchSkillsManifest({
                    baseUrl,
                    surface,
                    cliVersion: VERSION,
                    currentRev: lock?.manifestRev,
                    etag: lock?.manifestEtag,
                    offline: Boolean(values.offline),
                    env: process.env,
                });

                if (fetched.status === "not_modified") {
                    const installed = readCanonicalSkills(lock);
                    if (lock && installed) {
                        const rev = fetched.rev || lock.manifestRev || null;
                        updateSkillLockMeta({ manifestRev: rev ?? undefined, manifestEtag: fetched.etag ?? lock.manifestEtag, surface }, process.env);
                        return {
                            action: "sync",
                            status: "up_to_date",
                            rev,
                            surface,
                            skill_count: lock.skills.length,
                            changed: 0,
                            canonical: abbrevHome(lock.canonical, home),
                            linked_agents: targetHosts.length,
                            source: "manifest",
                        };
                    }
                    // Canonical files were removed locally after caching an ETag; refetch unconditionally once.
                    fetched = await fetchSkillsManifest({
                        baseUrl,
                        surface,
                        cliVersion: VERSION,
                        currentRev: lock?.manifestRev,
                        offline: Boolean(values.offline),
                        env: process.env,
                    });
                }

                if (fetched.status === "ok") {
                    try { loadUpdateCheck().saveManifestNotices(configDir(), fetched.rev, fetched.notices); } catch {}
                    const report = installCanonicalSkillsDetailed(
                        targetHosts,
                        fetched.skills,
                        process.env,
                        false,
                        false,
                        pluginIds,
                        skippedUniversalIds,
                        { manifestRev: fetched.rev, manifestEtag: fetched.etag, surface },
                    );
                    if (existsSync(recordPath(configDir()))) {
                        const roots = [report.canonical, ...report.hosts.filter((h) => !h.universal).map((h) => h.dir)];
                        writeRecord(configDir(), VERSION, [...new Set(roots)], fetched.skills.map((s) => s.name));
                    }
                    return {
                        action: "sync",
                        status: "synced",
                        rev: fetched.rev,
                        surface,
                        skill_count: report.skillCount,
                        changed: report.canonicalChanged,
                        canonical: abbrevHome(report.canonical, home),
                        linked_agents: report.hosts.length,
                        source: "manifest",
                    };
                }

                const reason = fetched.status === "fallback" ? fetched.reason : "not_modified";
                const existing = readCanonicalSkills(lock);
                if (lock && existing) {
                    return {
                        action: "sync",
                        status: "fallback",
                        reason,
                        rev: lock.manifestRev ?? null,
                        surface,
                        skill_count: lock.skills.length,
                        changed: 0,
                        canonical: abbrevHome(lock.canonical, home),
                        linked_agents: targetHosts.length,
                        source: lock.manifestRev ? "cached" : "bundled",
                    };
                }

                const bundled = getSkills();
                const report = installCanonicalSkillsDetailed(
                    targetHosts,
                    bundled,
                    process.env,
                    false,
                    false,
                    pluginIds,
                    skippedUniversalIds,
                    { surface },
                );
                return {
                    action: "sync",
                    status: "fallback",
                    reason,
                    rev: null,
                    surface,
                    skill_count: report.skillCount,
                    changed: report.canonicalChanged,
                    canonical: abbrevHome(report.canonical, home),
                    linked_agents: report.hosts.length,
                    source: "bundled",
                };
            }
            if (action === "remove") return removeCanonicalSkills(process.env);
            throw new UsageError("skills takes list, sync, or remove", "invalid_subcommand", closest(action, ["list", "sync", "remove"]));
        },
        print: (r: any, ctx: Context) => {
            if (r.removed) return console.log(`Removed ${r.removed.length} skill paths.`);
            const c = ansi();
            if (r.action === "sync") {
                if (r.status === "synced") {
                    const agents = r.linked_agents > 0 ? c.dim(` · ${r.linked_agents} ${r.linked_agents === 1 ? "agent" : "agents"}`) : "";
                    return console.log(`${c.green("✓")} Synced ${r.skill_count} ${r.skill_count === 1 ? "skill" : "skills"} ${c.dim(`(${r.rev})`)}${agents}`);
                }
                if (r.status === "up_to_date") {
                    return console.log(`${c.green("✓")} Skills already up to date${r.rev ? ` ${c.dim(`(${r.rev})`)}` : ""}`);
                }
                const detail = r.source === "cached" && r.rev ? `keeping cached skills (${r.rev})` : `using bundled fallback (${r.skill_count} skills)`;
                return console.log(`${c.yellow("!")} Could not sync skills (${r.reason}); ${detail}.`);
            }
            if (!r.lock || (!r.skills?.length && !r.plugins?.length)) {
                return console.log("No Arcmira skills installed yet. Run: arcmira setup");
            }
            if (ctx.values.paths) {
                if (r.skills?.length) {
                    const revPart = r.rev ? ` · rev ${r.rev}` : "";
                    console.log(`${c.green("✓")} ${c.bold("Canonical store")}  ${r.canonical} ${c.dim(`(${r.skills.length} ${r.skills.length === 1 ? "skill" : "skills"}${revPart})`)}`);
                }
                const { compareAgentPriority } = loadSetup();
                const activeRows: Array<{ id: string; name: string; detail: string }> = [
                    ...(r.plugins ?? []).map((p: any) => ({ id: p.id, name: p.name, detail: c.dim("plugin (OAuth · auto-updates)") })),
                    ...(r.linked ?? []).map((item: any) => ({
                        id: item.id,
                        name: item.name,
                        detail: `${item.dir}/* -> ${item.target}/* ${c.dim(`(${item.count} ${item.mode})`)}`,
                    })),
                    ...(r.universal ?? []).map((u: any) => ({ id: u.id, name: u.name, detail: c.dim(`universal (${r.canonical})`) })),
                ].sort((a, b) => compareAgentPriority(a.id, b.id));
                const skippedRows: Array<{ id: string; name: string }> = [...(r.skippedUniversal ?? [])].sort((a, b) => compareAgentPriority(a.id, b.id));
                if (activeRows.length > 0 || skippedRows.length > 0) {
                    if (r.skills?.length) console.log("");
                    console.log(c.bold("Linked agents"));
                    const allNames = [...activeRows.map((x) => x.name), ...skippedRows.map((x) => x.name)];
                    const w = Math.min(22, Math.max(12, ...allNames.map((n: string) => n.length)) + 2);
                    for (const row of activeRows) {
                        console.log(`  ${row.name.padEnd(w)}${row.detail}`);
                    }
                    for (const s of skippedRows) {
                        console.log(c.dim(`  ${s.name.padEnd(w)}reads shared ${r.canonical} (MCP skipped)`));
                    }
                }
                return;
            }
            const maxCol = Math.min(process.stdout.columns || 96, 96);
            const items: Array<{ name: string; description: string }> = r.items ?? [];
            if (items.length > 0) {
                const versionLabel = r.rev ? `rev ${r.rev}` : `v${r.version ?? VERSION}`;
                const sourceLabel = r.source ?? "bundled";
                console.log(`${c.bold("Arcmira skills")}  ${c.dim(`${items.length} installed · ${versionLabel} · ${sourceLabel}`)}`);
                console.log("");
                const colWidth = Math.max(16, ...items.map((item) => item.name.length)) + 2;
                const descBudget = Math.max(24, maxCol - colWidth - 2);
                for (const item of items) {
                    const summary = summarizeSkillDescription(item.description, descBudget);
                    console.log(summary ? `  ${item.name.padEnd(colWidth)}${c.dim(summary)}` : `  ${item.name}`);
                }
            } else if (r.plugins?.length) {
                console.log(`${c.bold("Arcmira skills")}  ${c.dim(`plugin · v${r.version ?? VERSION} · auto-updates`)}`);
                console.log("");
                for (const p of r.plugins) console.log(`  ${p.name}  ${c.dim("marketplace plugin (OAuth · auto-updates)")}`);
            }
            console.log("");
            console.log(`arcmira skills list --paths   ${c.dim("Show canonical store and agent symlinks")}`);
            console.log(`arcmira skills sync           ${c.dim("Update installed skills")}`);
            console.log(`arcmira skills remove         ${c.dim("Remove symlinks and canonical files")}`);
            console.log(`arcmira setup                 ${c.dim("Add or change agent targets")}`);
        },
    },
    clip: {
        section: "any",
        summary: "Create a local MP4 clip, open a moment on Arcmira, or pair it with Clip Studio.",
        usage: "clip <videoIdOrUrl> --start <time> --end <time> [--quality 1080p|720p|360p] [--studio] | clip open <videoIdOrUrl> [--start <time> --end <time>]",
        examples: ["arcmira clip dQw4w9WgXcQ --start 120.4 --end 148.2 -o clip.mp4", "arcmira clip open dQw4w9WgXcQ --start 120.4 --end 148.2", "arcmira clip dQw4w9WgXcQ --start 2:00 --end 2:30 --studio", "arcmira clip doctor"],
        positionals: "any",
        needsKey: false,
        options: {
            start: { type: "string", help: "Start timestamp in seconds, MM:SS or HH:MM:SS." }, end: { type: "string", help: "End timestamp." }, output: { type: "string", short: "o", help: "Write an MP4 to this path." }, quality: { type: "string", oneOf: ["1080p", "720p", "360p"], help: "Requested quality." }, exact: { type: "boolean", help: "Trim exact frame boundaries (default when saving with -o)." }, fast: { type: "boolean", help: "Keyframe-aligned stream-copy without trimming boundary frames." }, studio: { type: "boolean", help: "Open this moment in Clip Studio paired with Local Engine." }, port: { type: "string", help: "Loopback port." }, host: { type: "string", help: "Serve host. Must be 127.0.0.1." }, "no-open": { type: "boolean", help: "Do not open a browser." }, "no-skills": { type: "boolean", help: "Suppress the post-clip setup tip." }, json: { type: "boolean", help: "Print JSON." },
        },
        run: async ({ positionals, values }) => (await import("./clip/index.js")).runClip(positionals, values),
        print: (r: any) => {
            if (!process.stdout.isTTY) {
                if (r.server && !r.studio) return note(`arcmira clip server listening on 127.0.0.1:${r.port}`);
                return console.log(JSON.stringify(r, null, 2));
            }
            const c = ansi();
            if (r.open) {
                console.log(`${c.green("✓")} ${c.bold("Opened in Arcmira Clip Studio")}`);
                console.log(`  ${c.cyan(r.url)}`);
                return;
            }
            if (r.studio) {
                console.log(`${c.green("✓")} ${c.bold("Arcmira Clip Studio ready")}`);
                console.log(`  ${c.cyan(r.url)}`);
                console.log(`  ${c.dim("Engine:")} http://127.0.0.1:${r.port} ${c.dim(`(${r.quality})`)}`);
                if (!r.reused) console.log(`  ${c.dim("Press Ctrl+C to stop local engine.")}`);
                return;
            }
            if (r.server) {
                console.log(`${c.green("✓")} ${c.bold("Arcmira clip engine listening")} on ${c.cyan(`http://127.0.0.1:${r.port}`)}`);
                console.log(`  ${c.dim("Press Ctrl+C to stop local engine.")}`);
                return;
            }
            if ("ffmpeg" in r) {
                console.log(`${r.ffmpeg ? c.green("✓") : c.yellow("!")} ffmpeg       ${r.ffmpeg ? "available" : "missing"}`);
                console.log(`${r.ytDlp ? c.green("✓") : c.dim("·")} yt-dlp       ${r.ytDlp ? (r.ytDlpVersion ?? "installed") : "not installed (optional fallback)"}`);
                console.log(`${c.green("✓")} resolver     ${r.resolver}`);
                console.log(`${c.green("✓")} loopback     127.0.0.1:${r.port}${r.daemonRunning ? " (running)" : " (ready)"}`);
                if (r.install) console.log(`\n${r.install}`);
                return;
            }
            const dest = r.output ? shortPath(String(r.output)) : "(memory buffer; pass -o <file.mp4> to save)";
            const dims = r.width && r.height ? `${r.width}x${r.height}` : r.quality;
            const mb = (Number(r.bytes ?? 0) / 1_000_000).toFixed(2);
            const dur = Number(r.duration ?? 0).toFixed(1);
            const elapsed = ((Number(r.elapsedMs ?? 0)) / 1000).toFixed(1);
            const reqDur = typeof r.requestedDuration === "number" ? r.requestedDuration : Number(r.end ?? 0) - Number(r.start ?? 0);
            const padded = !r.exact && Math.abs(Number(r.duration ?? 0) - reqDur) > 0.25;
            const mode = padded
                ? `stream-copy keyframe-aligned · requested ${reqDur.toFixed(1)}s`
                : (r.mode ?? (r.exact ? "smart-cut" : "stream-copy"));
            console.log(`${c.green("✓")} ${c.bold("Saved")} ${dest}`);
            console.log(`  ${dims} H.264/AAC · ${dur}s · ${mb} MB · faststart · ${mode} ${c.dim(`(${elapsed}s)`)}`);
            if (r.qualityDowngraded) console.log(`  ${c.yellow("Warning:")} ${r.warning ?? `Requested ${r.requestedQuality}, received ${r.height}p.`}`);
            console.log(`  ${c.dim("Open on Arcmira:")} arcmira clip open ${r.videoId} --start ${r.start} --end ${r.end}`);
            if (r.setupTip) {
                console.log(`  ${c.dim("Tip: connect Arcmira MCP + skills to your coding agents with: arcmira setup")}`);
            }
        },
    },
    feedback: {
        section: "any",
        operations: ["submit_feedback"],
        summary: "Report a missing source or capability, wrong result, or workflow issue.",
        usage: "feedback <notes> [--category missing|wrong_entity|bad_data|slow|confusing|other] [--source-url URL] [--request-id ID] [--mcp-call-id ID]",
        examples: [
            'arcmira feedback "Support playlist batch clipping" --category missing',
            'arcmira feedback "Channel missing from index" --category missing --source-url https://www.youtube.com/@TBPN',
            'arcmira feedback "Transcript query was slow" --category slow --json',
        ],
        positionals: "text",
        options: {
            category: { type: "string", short: "c", oneOf: FEEDBACK_CATEGORIES, help: "Problem category: missing, wrong_entity, bad_data, slow, confusing, or other (default other)." },
            "source-url": { type: "string", help: "Relevant YouTube video or channel URL." },
            "request-id": { type: "string", help: "Request id (req_...) from a prior API call." },
            "mcp-call-id": { type: "string", help: "MCP tool call id (mcpc_ and 32 lowercase hex digits)." },
        },
        run: ({ client, positionals, values: v }) =>
            client.feedback.submit({
                "Idempotency-Key": uuid(),
                type: "experience",
                category: (str(v.category) ?? "other") as Arcmira.SubmitFeedbackRequest.Category,
                notes: positionals.join(" ").trim(),
                source_url: str(v["source-url"]),
                request_id: str(v["request-id"]),
                mcp_call_id: str(v["mcp-call-id"]),
            }),
        print: (r: Arcmira.FeedbackResponse) => {
            const category = typeof r.query?.category === "string" ? ` (${r.query.category})` : "";
            console.log(`Logged ${r.feedback_id}${category}. Read status: arcmira api GET /v1/feedback/${r.feedback_id}`);
        },
    },
    examples: {
        section: "any",
        summary: "Worked examples: resolve a name, filter by its id, read a transcript, script with --json.",
        usage: "examples",
        examples: ["arcmira examples", "arcmira examples | grep sponsors"],
        positionals: "none",
        needsKey: false,
        options: {},
        run: async () => ({ examples: WORKED_EXAMPLES }),
        print: (r: { examples: typeof WORKED_EXAMPLES }) => {
            for (const e of r.examples) console.log(`# ${e.task}\n${e.steps.join("\n")}\n`);
            note(`Docs: ${DOCS_URL}   Each command: arcmira <command> --help`);
        },
    },
    api: {
        section: "any",
        summary: "Call any /v1 endpoint with the key in use and print the response body as JSON.",
        usage: "api <GET|POST|PATCH|PUT|DELETE> <path> [-f key=value] [-F key=value|@file] [-H 'Name: value'] [--body @file|-] [--paginate] [--verbose]",
        examples: [
            "arcmira api GET /v1/me",
            "arcmira api GET /v1/mentions -f entity_id=ent_14 -F limit=100 --paginate",
            "arcmira api POST /v1/monitors -f name=Launches -f notify_frequency=daily --verbose",
            "arcmira api PATCH /v1/monitors/<id> --body @monitor.json",
        ],
        positionals: "any",
        needsKey: false,
        options: {
            "raw-field": { type: "string", short: "f", multiple: true, help: "String parameter key=value: the query string on GET and DELETE, the JSON body otherwise." },
            field: { type: "string", short: "F", multiple: true, help: "Typed parameter key=value: true, false, null and numbers become JSON, @file reads a file, @- stdin; key[]=value appends." },
            header: { type: "string", short: "H", multiple: true, help: "Extra request header, 'Name: value'." },
            body: { type: "string", help: "Request body from @file, or - for stdin. -f and -F then go to the query string." },
            paginate: { type: "boolean", help: "GET only: follow next_cursor and combine the response collection (mentions, recommendations, episodes or requests)." },
            verbose: { type: "boolean", help: "Print the request, its Idempotency-Key, the status and request_id on stderr." },
        },
        run: runApi,
        print: (r: unknown) => {
            if (r !== "") console.log(typeof r === "string" ? r : JSON.stringify(r, null, 2));
        },
    },
    schema: {
        section: "any",
        summary: "Method, path, parameters and body fields of a command or endpoint, from the OpenAPI bundled in this version.",
        usage: "schema [command|operationId|path group|webhooks]",
        examples: ["arcmira schema", "arcmira schema sponsors", "arcmira schema webhooks", "arcmira schema monitors --json"],
        positionals: "any",
        needsKey: false,
        options: {},
        run: async ({ positionals }) => schemaFor(positionals.join(" ") || undefined),
        print: printSchema,
    },
    docs: {
        section: "any",
        summary: "Search the Arcmira docs, or print their address.",
        usage: "docs [query]",
        examples: ["arcmira docs", 'arcmira docs "recurring sponsors"'],
        positionals: "any",
        needsKey: false,
        options: {},
        run: async ({ positionals }) => (positionals.length > 0 ? searchDocs(positionals.join(" ")) : { url: DOCS_URL }),
        print: (r: { url?: string; results?: DocHit[] }) => {
            if (r.url) return console.log(`${r.url}\nEvery page is also served as markdown: append .md to its address. Search: arcmira docs <query>`);
            if (r.results!.length === 0) return console.log("No docs match.");
            for (const hit of r.results!.slice(0, 5)) console.log(`${hit.title}\n  ${hit.link}\n  ${hit.content.replace(/\s+/g, " ").slice(0, 200)}\n`);
            if (r.results!.length > 5) note(`${r.results!.length - 5} more with --json`);
        },
    },
};

let keySource = "";

function distance(a: string, b: string): number {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let prev = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const next = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
            prev = next;
        }
    }
    return row[b.length];
}

function closest(input: string, candidates: string[]): string | undefined {
    const [best] = candidates.map((c) => [c, distance(input, c)] as const).sort((x, y) => x[1] - y[1]);
    return best && best[1] <= Math.max(2, Math.floor(input.length / 3)) ? best[0] : undefined;
}

const optionLine = (key: string, spec: OptionSpec, width: number) =>
    `  --${key}${spec.short ? `, -${spec.short}` : ""}${spec.type === "string" ? " <value>" : ""}${spec.multiple ? " (repeatable)" : ""}`.padEnd(width) + spec.help;

const COLUMN = Math.max(...Object.keys(COMMANDS).map((key) => key.length)) + 2;

function help(name?: string): string {
    const lines: string[] = [];
    if (name && COMMANDS[name]) {
        const c = COMMANDS[name];
        lines.push(`arcmira ${c.usage}`, "", c.summary, "", "Options:");
        const mergedOptions: Record<string, OptionSpec> = {};
        for (const [key, spec] of Object.entries(c.options)) mergedOptions[key] = spec;
        for (const [key, spec] of Object.entries(GLOBAL)) if (!(key in mergedOptions)) mergedOptions[key] = spec;
        for (const [key, spec] of Object.entries(mergedOptions)) if (!spec.reserved) lines.push(optionLine(key, spec, 40));
        lines.push("", "Examples:", ...c.examples.map((e) => `  ${e}`));
        const alias = Object.keys(ALIASES).find((a) => ALIASES[a] === name);
        if (alias) lines.push("", `Alias: arcmira ${alias}`);
        if (c.operations) lines.push("", `Endpoint: arcmira schema ${name}`);
        return lines.join("\n");
    }
    if (name && GROUPS[name]) {
        lines.push(`arcmira ${name} <${Object.keys(GROUPS[name]).join("|")}> [options]`, "", "Commands:");
        for (const [sub, target] of Object.entries(GROUPS[name])) lines.push(`  ${name} ${sub}`.padEnd(COLUMN + 2) + (target === `${name} ${sub}` ? COMMANDS[target].summary : `Same as arcmira ${target}.`));
        for (const [alias, target] of Object.entries(ALIASES)) if (target.startsWith(`${name} `)) lines.push("", `Alias: arcmira ${alias} is arcmira ${target}.`);
        lines.push("", `Each command: arcmira ${name} <command> --help`);
        return lines.join("\n");
    }
    const sections: [Command["section"], string][] = [
        ["data", "Data commands (they mirror the Arcmira MCP client; filters take ids, arcmira resolve finds them):"],
        ["follow", "Follow and alert (these change the account):"],
        ["account", "Account:"],
        ["any", "Any endpoint:"],
    ];
    lines.push("arcmira <command> [options]", "", "Search the spoken web from the command line.");
    for (const [section, title] of sections) {
        lines.push("", title);
        for (const [key, c] of Object.entries(COMMANDS)) if (c.section === section) lines.push(`  ${key.padEnd(COLUMN)}${c.summary}`);
        if (section === "account") lines.push(`  ${"auth".padEnd(COLUMN)}auth login, auth logout and auth status are login, logout and whoami.`);
    }
    lines.push("", `Aliases: ${Object.entries(ALIASES).map(([alias, target]) => `${alias} is ${target}`).join(", ")}.`);
    lines.push("", `Not available yet, use arcmira api: ${Object.keys(RESERVED).join(", ")}.`, "", "Global options:");
    for (const [key, spec] of Object.entries(GLOBAL)) if (!spec.reserved) lines.push(optionLine(key, spec, 24));
    const reserved = Object.entries(GLOBAL).filter(([, spec]) => spec.reserved).map(([key, spec]) => `--${key}${spec.short ? `/-${spec.short}` : ""}`);
    lines.push(
        `Reserved flags, not available yet: ${reserved.join(", ")}. setup has its own --dry-run and --yes.`,
        "",
        "Examples:",
        "  arcmira setup                          connect the MCP server and skills to your coding agents, updates on",
        "  arcmira login you@example.com          email a code, then: arcmira login you@example.com --code 123456",
        "  arcmira resolve Ramp                   names to ent_ ids; filter with the id: arcmira mentions --entity ent_14",
        "  arcmira resolve TBPN --type channel    shows to UC ids: arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg",
        "  arcmira mentions --entity ent_14 --after 2026-09-01 --before 2026-10-01 --json",
        "  arcmira follow Ramp --type org -m ID   alerts on a name in a monitor, even before it is indexed",
        "  arcmira api GET /v1/monitors           any endpoint; arcmira schema lists them",
        "",
        "Key: --key, then ARCMIRA_API_KEY, then the key saved by `arcmira login`.",
        "Output: data on stdout, messages on stderr; --json prints the API response, and errors as JSON on stderr.",
        "Errors: every API error line carries the request_id to quote to support.",
        "Dates: --after is inclusive and --before exclusive, in UTC, on every dated command.",
        "Exit codes: 0 ok, 1 API or network error, 2 usage error (bad input, a name where an id belongs, no key),",
        "  4 Arcmira transcript still transcribing (run the same command again later; it never uses credits twice).",
        "Telemetry: none. The CLI sends only the API requests you ask for.",
        "Docs: https://arcmira.com/docs   Worked examples: arcmira examples   Each command: arcmira <command> --help",
    );
    return lines.join("\n");
}

function validate(name: string, command: Command, values: Values, positionals: string[]): void {
    const shape = command.positionals ?? "none";
    const scopedSearch = name === "search" && (many(values.channel).length > 0 || many(values.entity).length > 0 || many(values.about).length > 0 || many(values.by).length > 0);
    if (shape === "none" && positionals.length > 0) throw new UsageError(`${name} takes no positional arguments, got "${positionals.join(" ")}"`, "unexpected_argument");
    if ((shape === "one" || shape === "text" || shape === "many") && positionals.length === 0 && !scopedSearch) throw new UsageError(`${name} needs an argument: arcmira ${command.usage}`, "missing_argument");
    if (shape === "one" && positionals.length > 1) throw new UsageError(`${name} takes one argument, got ${positionals.length}; quote a name with spaces`, "unexpected_argument");
    if (shape === "optional" && positionals.length > 1) throw new UsageError(`${name} takes at most one argument, got ${positionals.length}; quote a name with spaces`, "unexpected_argument");
    const trimmedText = positionals.join(" ").trim();
    if (shape === "text" && !(scopedSearch && trimmedText.length === 0) && trimmedText.length < 2) throw new UsageError(`${name} needs a query of 2 or more characters`, "invalid_query");
    for (const [key, spec] of Object.entries(command.options)) {
        for (const value of many(values[key])) {
            if (spec.int) {
                const n = Number(value);
                if (!Number.isInteger(n) || n < spec.int[0] || n > spec.int[1]) throw new UsageError(`--${key} must be a whole number from ${spec.int[0]} to ${spec.int[1]}, got "${value}"`, "invalid_option");
            }
            if (spec.number && !(Number(value) >= 0)) throw new UsageError(`--${key} must be a number of seconds, got "${value}"`, "invalid_option");
            if (spec.oneOf) {
                const canonical = spec.aliases?.[value] ?? value;
                if (!spec.oneOf.includes(canonical)) throw new UsageError(`--${key} must be one of ${spec.oneOf.join(", ")}, got "${value}"`, "invalid_option", closest(value, [...spec.oneOf]));
            }
            if (spec.date && (!ISO_DATE.test(value) || Number.isNaN(Date.parse(value)) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10))) throw new UsageError(`--${key} must be a date like 2026-09-01, got "${value}"`, "invalid_date");
        }
    }
    for (const key of ["entity", "about", "by"]) if (key in command.options) for (const value of many(values[key])) needId(value, "entity", `--${key}`);
    if ("channel" in command.options) for (const value of many(values.channel)) needId(value, "channel", "--channel");
    if (name === "momentum" || name === "recommendations" || name === "mentions") for (const p of positionals) needId(p, "entity", name);
    if (name === "sponsors" || name === "episodes" || (name === "status" && positionals[0])) needId(positionals[0], "channel", name);
    if (name === "trackers create") {
        if (!values.type) throw new UsageError("trackers create needs --type: person, organization (or org), product, topic or channel", "missing_type");
        if (values.type === "channel") needId(positionals.join(" "), "channel", "a channel follow");
        if (!values.monitor) throw new UsageError("trackers create needs --monitor: every tracker lives in a monitor, which sets how it alerts", "missing_monitor", "arcmira monitors list");
    }
    if (name === "feedback") {
        const notes = positionals.join(" ").trim();
        if (notes.length > 4000) throw new UsageError("feedback notes must be 4,000 characters or fewer", "invalid_option");
        const mcpCallId = str(values["mcp-call-id"]);
        if (mcpCallId && !MCP_CALL_ID.test(mcpCallId)) {
            throw new UsageError(`--mcp-call-id must be mcpc_ followed by 32 lowercase hex digits, got "${mcpCallId}"`, "invalid_option");
        }
    }
    if (name === "monitors add" || name === "monitors attach") {
        const [, ...ids] = positionals;
        if (ids.length === 0 || ids.length > 90) throw new UsageError(`${name} takes a monitor id and 1 to 90 ${name === "monitors add" ? "entity" : "tracker"} ids`, "missing_argument");
        if (name === "monitors add") for (const id of ids) needId(id, "entity", name);
        else for (const id of ids) if (!/^trk_\S+$/.test(id)) throw new UsageError(`monitors attach takes tracker ids like trk_..., got "${id}"`, "id_required", "arcmira trackers list");
    }
}

const LEADING_VIDEO_ID = /^-[A-Za-z0-9_-]{10}$/;

/**
 * `node:util` interprets a leading-hyphen YouTube id as a short-option group.
 * Preserve normal option errors while making the unambiguous 11-character id
 * positional. An explicit `--` continues to use parseArgs' native behavior.
 */
function protectLeadingVideoId(name: string | undefined, argv: string[], specs: Record<string, OptionSpec>): { args: string[]; sentinel?: string; videoId?: string } {
    if (name !== "transcripts get" && name !== "transcripts quote" && name !== "clip") return { args: argv };
    const args = [...argv];
    let optionValuePending = false;
    for (let i = 0; i < args.length; i++) {
        const token = args[i];
        if (optionValuePending) {
            optionValuePending = false;
            continue;
        }
        if (token === "--") return { args };
        if (token.startsWith("--")) {
            const [key, value] = token.slice(2).split("=", 2);
            if (key in specs) {
                if (value === undefined && specs[key]?.type === "string") optionValuePending = true;
                continue;
            }
        }
        if (LEADING_VIDEO_ID.test(token)) {
            const sentinel = `__arcmira_video_id_${i}__`;
            args[i] = sentinel;
            return { args, sentinel, videoId: token };
        }
        if (!token.startsWith("-")) continue;
        if (token.startsWith("--")) continue;
        const short = token.slice(1);
        const spec = Object.values(specs).find((candidate) => candidate.short === short);
        if (token.length === 2 && spec?.type === "string") optionValuePending = true;
    }
    return { args };
}

function parse(name: string | undefined, argv: string[]) {
    const options: Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }> = {};
    const specs = { ...GLOBAL, ...(name ? COMMANDS[name]?.options ?? {} : {}) };
    for (const [key, spec] of Object.entries(specs)) options[key] = { type: spec.type, ...(spec.short ? { short: spec.short } : {}), ...(spec.multiple ? { multiple: true } : {}) };
    try {
        const protectedArg = protectLeadingVideoId(name, argv, specs);
        const parsed = parseArgs({ args: protectedArg.args, options, allowPositionals: true, strict: true });
        if (protectedArg.sentinel && protectedArg.videoId) {
            parsed.positionals = parsed.positionals.map((value) => (value === protectedArg.sentinel ? protectedArg.videoId! : value));
        }
        return parsed;
    } catch (error) {
        const message = (error as Error).message.split("\n")[0];
        const flag = /Unknown option '(-{1,2}[^']+)'/.exec(message)?.[1];
        const suggestion = flag ? closest(flag.replace(/^-+/, ""), Object.keys(specs)) : undefined;
        throw new UsageError(message.replace(/\. To specify a positional argument.*/, ""), flag ? "unknown_option" : "invalid_option", suggestion ? `--${suggestion}` : undefined);
    }
}

function fail(error: unknown, json: boolean, name: string | undefined, baseUrl = ""): number {
    if ((error as { code?: string; name?: string })?.code === "cancelled" && (error as Error)?.name !== "UsageError") {
        const message = (error as Error).message;
        if (json) console.error(JSON.stringify({ error: { type: "usage_error", code: "cancelled", message } }));
        else console.error(message);
        return 2;
    }
    if (error instanceof UsageError) {
        const hint = error.hint ? (error.hint.startsWith("--") ? `did you mean ${error.hint}?` : error.hint.startsWith("arcmira") ? `try: ${error.hint}` : `did you mean ${error.hint}?`) : undefined;
        const more = `run: arcmira ${name && COMMANDS[name] ? `${name} ` : ""}--help`;
        if (json) console.error(JSON.stringify({ error: { type: "usage_error", code: error.code, message: error.message, ...(error.oneLine ? {} : { hint: hint ?? more }) } }));
        else console.error(error.oneLine ? error.message : `error: ${error.message}${hint ? `\n${hint}` : ""}\n${more}`);
        return 2;
    }
    if (sdkMod && error instanceof sdkMod.ArcmiraError && error.statusCode === undefined) {
        const message = `could not reach ${baseUrl}: ${error.message.replace(/^.*?:\s*/, "")}`;
        if (json) console.error(JSON.stringify({ error: { type: "network_error", code: "request_failed", message } }));
        else console.error(`error: ${message}\ncheck the network, or --base-url / ARCMIRA_BASE_URL`);
        return 1;
    }
    if (sdkMod && error instanceof sdkMod.ArcmiraError) {
        const body = error.body as Arcmira.Error_ | undefined;
        const detail = body && typeof body.error === "object" && body.error ? body.error : null;
        const requestId = detail?.request_id || error.requestId;
        if (json) {
            console.error(JSON.stringify(detail ? { ...body, error: { ...detail, request_id: requestId } } : { error: { type: "api_error", code: `http_${error.statusCode ?? "error"}`, message: error.message.split("\n")[0], request_id: requestId } }));
            return 1;
        }
        const lines = [detail ? `error ${error.statusCode} ${detail.type} ${detail.code}: ${detail.message}` : `error ${error.statusCode ?? ""}: ${error.message.split("\n")[0]}`];
        const quote = detail?.details?.quote;
        if (quote) lines.push(`quote: ${quote.rows} rows${quote.charge ? `, ${quote.charge.amount} ${quote.charge.unit} from ${quote.charge.from}` : ""}`);
        if (detail?.unlock?.url) lines.push(`unlock: ${detail.unlock.url}`);
        else if (detail?.doc_url) lines.push(`docs: ${detail.doc_url}`);
        if (requestId) lines.push(`request_id: ${requestId}`);
        if (error.statusCode === 401) lines.push("try: arcmira login");
        else if (/entity|channel|id_required/.test(detail?.code ?? "")) lines.push('try: arcmira resolve "<name>" and pass the id it prints');
        console.error(lines.join("\n"));
        return 1;
    }
    const message = (error as Error).message;
    if (json) console.error(JSON.stringify({ error: { type: "network_error", code: "request_failed", message } }));
    else console.error(`error: ${message}`);
    return 1;
}

const GLOBAL_WITH_VALUE = Object.entries(GLOBAL).filter(([, spec]) => spec.type === "string").map(([key]) => `--${key}`);
const TOP_NAMES = [...Object.keys(COMMANDS).filter((key) => !key.includes(" ")), ...Object.keys(GROUPS), ...Object.keys(ALIASES), ...Object.keys(RESERVED)];

/** The command a word (and for a group, the next word) names, and how many words it took. */
function commandAt(words: string[]): { key: string; depth: number } | { group: string } | undefined {
    const [first, second] = words;
    if (COMMANDS[first] && !first.includes(" ")) return { key: first, depth: 1 };
    if (ALIASES[first]) return { key: ALIASES[first], depth: 1 };
    if (!GROUPS[first]) return undefined;
    if (!second || second.startsWith("-")) return { group: first };
    if (GROUPS[first][second]) return { key: GROUPS[first][second], depth: 2 };
    if (RETIRED[`${first} ${second}`]) throw new UsageError(`arcmira ${first} ${second} is gone since 0.4.0; ${RETIRED[`${first} ${second}`]}`, "command_retired", undefined, true);
    throw new UsageError(`unknown command "${first} ${second}"`, "unknown_command", closest(second, Object.keys(GROUPS[first])));
}

function notAvailable(name: string, json: boolean): number {
    const message = `arcmira ${name} is not available yet; ${RESERVED[name]}`;
    console.error(json ? JSON.stringify({ error: { type: "usage_error", code: "not_available", message } }) : message);
    return 2;
}

function maybeRefreshSkills(dir: string): void {
    try {
        const setupJson = join(dir, "setup.json");
        if (!existsSync(setupJson)) return;
        const parsed = JSON.parse(readFileSync(setupJson, "utf8")) as { version?: unknown };
        if (parsed.version === VERSION) return;
        const refreshed = loadSetup().refreshSkills(dir, VERSION, getSkills());
        if (refreshed > 0) note(`arcmira ${VERSION}: refreshed the Arcmira skills in ${refreshed} agent${refreshed === 1 ? "" : "s"}`);
    } catch {}
}

async function main(argv: string[]): Promise<number> {
    const nameAt = argv.findIndex((arg, index) => !arg.startsWith("-") && !GLOBAL_WITH_VALUE.includes(argv[index - 1]));
    const json = argv.includes("--json");
    const words = nameAt === -1 ? [] : argv.slice(nameAt);
    if (words[0] === "help") {
        const target = words[1] && GROUPS[words[1]] && words[2] ? GROUPS[words[1]][words[2]] : ALIASES[words[1]] ?? words[1];
        return (console.log(help(target)), 0);
    }
    if (words[0] && RESERVED[words[0]]) return notAvailable(words[0], json);
    let found: ReturnType<typeof commandAt>;
    try {
        found = words[0] ? commandAt(words) : undefined;
        if (words[0] && !found) throw new UsageError(`unknown command "${words[0]}"`, "unknown_command", closest(words[0], TOP_NAMES));
    } catch (error) {
        return fail(error, json, undefined);
    }
    if (found && "group" in found) return (console.log(help(found.group)), 0);
    const name = found?.key;
    let parsed: ReturnType<typeof parse>;
    try {
        parsed = parse(name, argv);
    } catch (error) {
        return fail(error, json, name);
    }
    const values = parsed.values as Values;
    if (values.version) return (console.log(VERSION), 0);
    if (!name || values.help) return (console.log(help(name)), 0);
    const command = COMMANDS[name];
    const positionals = parsed.positionals.slice(found!.depth);
    const baseUrl = str(values["base-url"]) ?? process.env.ARCMIRA_BASE_URL ?? "https://api.arcmira.com";
    if (name !== "clip") maybeRefreshSkills(configDir());
    const wantUpdate = name !== "clip" && process.stderr.isTTY && !values.json;
    const notice = wantUpdate ? loadUpdateCheck().updateNotice(configDir(), VERSION).catch(() => undefined) : Promise.resolve(undefined);
    const code = await runCommand(name, command, values, positionals, baseUrl);
    const line = await notice;
    if (line) note(line);
    if (wantUpdate) {
        const broadcast = loadUpdateCheck().nextBroadcastNotice(configDir(), VERSION, process.env, { isTTY: Boolean(process.stderr.isTTY), json: Boolean(values.json) });
        if (broadcast) note(broadcast);
    }
    return code;
}

async function runCommand(name: string, command: Command, values: Values, positionals: string[], baseUrl: string): Promise<number> {
    try {
        for (const [key, spec] of Object.entries(GLOBAL)) {
            if (spec.reserved && !(key in command.options) && values[key] !== undefined) throw new UsageError(`--${key} is reserved for a later version of arcmira and does nothing yet`, "reserved_option");
        }
        validate(name, command, values, positionals);
        const flagKey = str(values.key);
        const envKey = process.env.ARCMIRA_API_KEY || undefined;
        const apiKey = flagKey ?? envKey ?? savedKey();
        keySource = flagKey ? "--key" : envKey ? "ARCMIRA_API_KEY" : configPath();
        if (!apiKey && command.needsKey !== false) {
            throw new UsageError("no API key. Get one with `arcmira login you@example.com` (emails a code), or set ARCMIRA_API_KEY", "missing_key");
        }
        let cachedClient: ArcmiraClient | undefined;
        const skillsRev = readSkillsRev();
        const sdkHeaders: Record<string, string> = {
            "User-Agent": USER_AGENT,
            ...(skillsRev ? { "X-Arcmira-Skills-Rev": skillsRev } : {}),
        };
        const ctx: Context = {
            get client() {
                return (cachedClient ??= new (sdk().ArcmiraClient)({ apiKey: apiKey ?? "", baseUrl, maxRetries: 1, headers: sdkHeaders }));
            },
            values,
            positionals,
            baseUrl,
            apiKey,
        };
        const result = await command.run(ctx);
        if (values.json) console.log(JSON.stringify(result, null, 2));
        else command.print(result, ctx);
        return command.exitCode?.(result, ctx) ?? 0;
    } catch (error) {
        return fail(error, Boolean(values.json), name, baseUrl);
    }
}

// Exit once stdout and stderr have drained: process.exit alone cuts a piped write short.
main(process.argv.slice(2)).then((code) => {
    let open = 2;
    const drained = () => --open === 0 && !(globalThis as Record<string, unknown>).__arcmiraClipKeepAlive && process.exit(code);
    process.stdout.write("", drained);
    process.stderr.write("", drained);
});
