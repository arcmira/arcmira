<p align="center">
  <a href="https://arcmira.com">
    <img src="https://mcp.arcmira.com/icon.png" width="80" height="80" alt="Arcmira logo" />
  </a>
</p>

<h1 align="center">Arcmira</h1>

<p align="center">
  <strong>The search engine for the spoken web.</strong>
</p>

<p align="center">
  Search and monitor what YouTube and podcasts say, with exact quotes, speaker attribution, dates, and a link to the clip. Transcribe any public YouTube video on demand with speaker labels. Built for AI agents, works in your terminal and data pipelines.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/arcmira"><img src="https://img.shields.io/npm/v/arcmira.svg?style=flat" alt="npm package version" /></a>
  <a href="https://arcmira.com/pricing"><img src="https://img.shields.io/badge/Free-300_credits%2Fmo-1f883d?style=flat" alt="Free tier 300 credits per month" /></a>
  <a href="https://arcmira.com/docs/transcript-name-comparison"><img src="https://img.shields.io/badge/Name_accuracy-21%3A1_vs_auto--captions-0969da?style=flat" alt="21:1 name accuracy in 167-video review" /></a>
  <a href="https://github.com/arcmira/arcmira/blob/master/LICENSE"><img src="https://img.shields.io/badge/Zero_deps-Apache--2.0-555555?style=flat" alt="Zero runtime dependencies, Apache-2.0 license" /></a>
</p>

<p align="center">
  <a href="https://arcmira.com">Website</a> ·
  <a href="https://arcmira.com/docs/authentication">Get an API key</a> ·
  <a href="https://arcmira.com/docs">Docs</a> ·
  <a href="https://arcmira.com/pricing">Pricing</a> ·
  <a href="https://github.com/arcmira/mcp">MCP Server</a> ·
  <a href="https://github.com/arcmira/arcmira/blob/master/GUIDE.md">SDK Guide</a>
</p>

## Install Arcmira

```sh
npm i -g arcmira && arcmira setup
```

Your AI agents can now search, quote, transcribe, and monitor the spoken web (MCP and 12 skills). Zero runtime dependencies.

## Ask the spoken web

**Ask your agent** (add `"use arcmira"` to any question to send it to Arcmira first)

```text
use arcmira: what are founders and investors saying about AI agents in the last 60 days? Exact quotes, speakers, dates, and timestamped links.
```

**Or run it yourself**

```sh
arcmira login you@example.com
arcmira search "how hard can it be" --limit 5
arcmira transcripts get dQw4w9WgXcQ --quality premium
```

Example search hit (formatted excerpt; pass `--json` for full fields including transcript source):

```text
Jensen Huang: You want to imagine in your head, how hard can it be?
You know, I got a whole bunch of AI agents helping me anyways.
And so how hard can it be?

Channel:    Y Combinator · Published: 2026-07-26 · Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=I4B37S1dyQQ&t=2838
```

`arcmira login` emails a 6-digit code; finish with `arcmira login you@example.com --code <code>` (`arcmira status` checks your key and plan). If a Premium video is still transcribing, `transcripts get` exits `4`; rerun the same command later and it never charges twice.

**Speaker-labeled Premium** (`60cr/15min`) beats YouTube auto-captions **21:1** on disputed names (`Palantir` vs `Palunteer`, `Satya Nadella` vs `Satanella`, etc) across 167 tech and finance videos ([methodology](https://arcmira.com/docs/transcript-name-comparison)). Check transcription pricing on any video with `arcmira transcripts quote <youtube-url>`.

- **Free (`$0`)** 300 credits/mo with no card, captions (`4cr/15min`) or Premium (`60cr/15min`) on any public YouTube link, search past the newest 30 days, and YouTube monitoring on up to 2 proper nouns via email or Slack ([get an API key](https://arcmira.com/docs/authentication)).
- **Pro & Pro+ (`$20` or `$60/mo`)** Newest 30 days of indexed shows, `20,000` or `60,000` credits/mo, and webhooks; Pro+ adds recurring sponsor rows and organic vs paid splits ([pricing](https://arcmira.com/pricing)).
- **Ultra (`$200/mo`, `400,000 credits/mo`) & Enterprise** High-volume pipelines, custom channel catalogs, and higher indexing limits. Skip the sales call. Start on Ultra and run `arcmira feedback "..."`. Have your agent talk to ours and we will get in touch ([request coverage](https://arcmira.com/docs/feedback#help-shape-the-index)).

## Tasks

```mermaid
flowchart LR
  Caller["Agent · CLI · SDK"] --> Read["Read (search, resolve, mentions, sponsors)"]
  Caller --> Transcribe["Transcribe (captions or Premium)"]
  Caller --> Monitors["Write (monitors and trackers)"]
  Caller --> Feedback["Feedback (coverage and data requests)"]
  Read --> Proof["Timestamped quotes, speakers, and Watch links"]
  Transcribe --> Proof
  Monitors --> Alerts["Email, Slack, or webhook alerts"]
  Feedback --> Team["Index and team review"]
  Proof -. "arcmira clip (on-device)" .-> Local["Local MP4 (never touches Arcmira servers)"]
```

*How Arcmira routes agent, CLI, and SDK calls into timestamped proof, alerts, team review, and optional on-device clips.*

| Task | SDK call | CLI command |
| --- | --- | --- |
| Search YouTube and podcast quotes | `transcripts.search({ q, after, before })` | `arcmira search "GPU demand"` |
| Pull any public YouTube video's transcript | `transcripts.get({ video_id, quality: "premium" })` | `arcmira transcripts get <id-or-url> --quality premium` |
| Check transcription pricing for a video | `transcripts.quote({ video_id })` | `arcmira transcripts quote <id-or-url>` |
| Find a company, person, or show id | `entities.resolve({ q, context })` | `arcmira resolve "Linear"` |
| Read mentions of an entity | `mentions.list({ entity_id })` | `arcmira mentions <entity_id>` |
| Find a channel's recurring sponsors | `channels.sponsors.list({ channel_id })` | `arcmira sponsors <channel_id>` |
| Separate organic mentions from ad reads | `recommendations.list({ entity_id, class: "organic" })` | `arcmira recommendations <entity_id> --kind organic` |
| Read alerts from a monitor | `monitors.alerts.list({ id: monitor_id })` | `arcmira api GET /v1/monitors/<monitor_id>/alerts` |
| Send coverage or enterprise requests | `feedback.submit({ type: "experience", category: "missing", notes })` | `arcmira feedback "..."` |

- **Entity IDs** Filters take IDs, not names. Call `resolve` first; explain a `suggested` match and ask the user on `ask`.
- **Date windows** `after` is inclusive and `before` is exclusive (UTC).
- **Pagination** Paginated SDK iterators fetch more rows as you loop, so break once you have enough.

## Search transcripts for quotes

Find what people are saying about a company, product, person, or idea across YouTube videos and podcasts. Query phrases like `GPU demand`, `GPU financing`, or `inference costs`, and narrow by speaker, company, channel, or date. This example searches the last 60 days:

```ts
import { ArcmiraClient } from "arcmira";

const client = new ArcmiraClient({ apiKey: process.env.ARCMIRA_API_KEY });
const query = "GPU demand";

// Search the last 60 days.
const now = Date.now();
const day = 86_400_000;
const after = new Date(now - 60 * day).toISOString();
const before = new Date(now).toISOString();

const hits = await client.transcripts.search({
  q: query, after, before, limit: 20,
});
console.log(`\n${query} (${hits.chunks.length} passages)`);
console.log(
  `${hits.window.after?.slice(0, 10) ?? "unknown"} - ` +
  `${hits.window.before?.slice(0, 10) ?? "unknown"}\n`,
);
for (const [i, hit] of hits.chunks.entries()) {
  console.log(`${String(i + 1).padStart(2, "0")}\n${hit.text}\n`);
  console.log(`Video:      ${hit.video_title ?? hit.video_id}`);
  console.log(`Channel:    ${hit.channel_name ?? "Unknown"}`);
  console.log(`Published:  ${hit.published_at?.slice(0, 10) ?? "Unknown"}`);
  console.log(`Transcript: ${hit.source_label ?? "Unknown"}`);
  const watch = new URL(hit.watch_url, "https://arcmira.com").href;
  console.log(`Watch:      ${watch}\n--\n`);
}
```

**Sample output** (excerpt from result 13 of an October 16, 2026 run; read `hits.chunks` in code):

```text
GPU demand (20 passages)
2026-08-17 - 2026-10-16

...

13
...
John Coogan: What is the next couple months even look like for CPU demand in the
data center?
Cristiano Amon: Okay, let me separate that conversation into- I think one, one
topic is there's so much more demand for compute than availability right now and
across the board.
Cristiano Amon: So I think what we're seeing this right now and by the way, as a
semiconductor company, I'll tell you, this supply chain, it's operating at 100%
capacity, everything Everything is short because there's so much more demand

Video:      Jensen vs NYT, New Model Reactions, Saudi EVs, You Can See
            Everything
Channel:    TBPN
Published:  2026-09-23
Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=wDWgNOpna90&t=2428
--

...
```

**Find evidence that could change your mind.** Start with demand, then test customer commitments, margins, financing, and conflicting claims in a timestamped research brief ([research workflow guide](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#investigate-a-research-question-with-youtube-video-and-podcast-transcript-search)).

Not ready for a paid plan? [What would make it worth it?](https://arcmira.com/docs/feedback#not-ready-for-a-paid-plan)

## Transcribe any YouTube video

Pull a timestamped transcript for any public YouTube video (11-character `video_id` in the SDK; ID or URL in the CLI). Captions and Premium draw from the same monthly credit balance. Use `quality: "premium"` so misheard company and product names do not send downstream agents to the wrong entity (the `21:1` benchmark measures disputed names, not overall word accuracy).

```ts
import { ArcmiraClient } from "arcmira";

const client = new ArcmiraClient({ apiKey: process.env.ARCMIRA_API_KEY });
const transcript = await client.transcripts.get({ video_id: "dQw4w9WgXcQ", quality: "premium" });
if (transcript.state === "ready") {
  for (const line of transcript.lines ?? []) console.log(line.start, line.text);
}
```

Premium draws from your plan balance, then your on-demand budget. If a job returns `pending`, poll after `job.next_poll_seconds` ([Premium states, polling, and retries](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#premium-transcripts)).

## Monitor YouTube mentions (companies, products, people, and topics)

Track 2 names on Free (25 credits once per occurrence across all recipients, up to 12 alerts/mo from your 300-credit pool) by email or [Slack](https://arcmira.com/docs/monitors#delivery), or add a [webhook](https://arcmira.com/docs/monitors#verify-webhooks) on a paid plan. Alerts fire as new episodes are analyzed; external email recipients must confirm before delivery.

```ts
import { ArcmiraClient } from "arcmira";

const client = new ArcmiraClient({ apiKey: process.env.ARCMIRA_API_KEY });
const { monitor } = await client.monitors.create({
  name: "Company watch",
  notify_frequency: "realtime",
  notify_emails: ["you@example.com"],
});
const { results } = await client.monitors.entities.add({
  id: monitor.id,
  names: [{ name: "PlanetScale", type: "organization" }],
});
for (const result of results) {
  console.log(result.attached ? result.tracker_id : result.reason);
}
```

Check each `attached` result. Alerts cover newly analyzed episodes published within the last 14 days. For write retries, reuse the same `Idempotency-Key`.

## Use Arcmira with an AI agent

`arcmira setup` lets you choose which AI agents to install to, including Claude Code, Codex, Grok Build (Cursor), Antigravity, OpenCode, Hermes Agent, T3 Code, VS Code, and Gemini CLI (plus manual connector steps for Claude Desktop). It connects the [Arcmira MCP server](https://github.com/arcmira/mcp) (`https://mcp.arcmira.com/mcp`) and installs 12 task skills with updates on (`arcmira skills sync` to refresh, `arcmira skills list` to inspect).

- **12 skills** `arcmira`, `find-quotes`, `what-did-they-say`, `person-research`, `company-watch`, `brand-mention-monitoring`, `compare-shows`, `sponsor-research`, `youtube-transcript-search`, `podcast-transcript-search`, `youtube-clip-finder`, `youtube-clipper`.
- **Read and write boundaries** `resolve` and `quote` are free read-only lookups; `search`, `mentions`, `sponsors`, and `recommendations` are metered read-only calls; `transcripts get --quality premium` bills credits for the video; `monitors`, `trackers`, and `feedback` write to your account.
- **Citation discipline** Keep timestamped Watch links and distinguish captions from Premium in every answer ([llms.txt](https://arcmira.com/llms.txt)).

## Command line

```sh
arcmira status
arcmira search "TSMC" --limit 5 --json
arcmira docs "recurring sponsors"
arcmira feedback "Need the full catalogue of 200 specific fintech channels please email me!" --category missing
```

Exit codes: `0` ok, `1` API or network error, `2` bad input or a name where an ID belongs, `4` Premium still transcribing. Pass `--json` for raw JSON on stdout and structured JSON errors on stderr. See [CLI commands and options](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#command-line).

## Local clips and telemetry

For optional local MP4 clipping up to 1080p on your own computer with open-source software (Apache-2.0), confirm you have the rights to the video first. Clip Studio saves only the timestamps to [My Clips](https://arcmira.com/dashboard/clips), and video never passes through Arcmira's servers.

**CLI sends no telemetry.** Outbound network calls are strictly limited to:

- API requests you run and docs lookups on `arcmira docs <query>`.
- Daily npm update checks (disabled with `ARCMIRA_NO_UPDATE_CHECK=1` or `CI=1`).
- Verified skill fetches during `arcmira setup` or `arcmira skills sync` (disabled with `--offline` or `ARCMIRA_OFFLINE=1`).
- Local clip reads executed on your machine during `arcmira clip`.

## Reference

- [SDK guide](https://github.com/arcmira/arcmira/blob/master/GUIDE.md): typed errors, pagination, Premium polling, client options, and the CLI.
- [Method reference](https://github.com/arcmira/arcmira/blob/master/reference.md): request and response types for every method.
- [Python SDK](https://github.com/arcmira/python).
- [Release notes](https://github.com/arcmira/arcmira/blob/master/CHANGELOG.md).

- **Runtime and keys** Node.js 18+ (ESM and CommonJS) and [Deno](https://jsr.io/@arcmira/sdk). Pass `ARCMIRA_API_KEY` from a server-side env or Workers binding; keep API keys off browsers.
- **Errors and billing gates** Failed calls throw typed errors with `err.body.error` (`code`, `gate`, `unlock.url`). Plan or budget blocks (`402`/`403`) never charge credits.

Apache-2.0. [Source](https://github.com/arcmira/arcmira) · [Issues](https://github.com/arcmira/arcmira/issues) · [License](https://github.com/arcmira/arcmira/blob/master/LICENSE).
