<p align="center">
  <a href="https://arcmira.com">
    <img src="https://mcp.arcmira.com/icon.png" width="80" height="80" alt="Arcmira logo" />
  </a>
</p>

<h1 align="center">Arcmira for Deno and TypeScript</h1>

<p align="center">
  <strong>The search engine for the spoken web.</strong>
</p>

<p align="center">
  Search and monitor what YouTube and podcasts say, with exact quotes, speaker attribution, dates, and a link to the clip. Transcribe any public YouTube video on demand with speaker labels. Zero runtime dependencies for data pipelines, Deno, and Node.js.
</p>

<p align="center">
  <a href="https://jsr.io/@arcmira/sdk"><img src="https://jsr.io/badges/@arcmira/sdk" alt="JSR @arcmira/sdk" /></a>
  <a href="https://arcmira.com/pricing"><img src="https://img.shields.io/badge/Free_tier-600_credits%2Fmo-1f883d?style=flat" alt="Free tier 600 credits per month" /></a>
  <a href="https://arcmira.com/docs/transcript-name-comparison"><img src="https://img.shields.io/badge/Name_accuracy-22%3A1_vs_auto--captions-0969da?style=flat" alt="22:1 proper-noun accuracy in 200-video review" /></a>
  <a href="https://github.com/arcmira/arcmira/blob/master/LICENSE"><img src="https://img.shields.io/badge/Zero_deps-Apache--2.0-555555?style=flat" alt="Zero runtime dependencies, Apache-2.0 license" /></a>
</p>

<p align="center">
  <a href="https://arcmira.com">Website</a> ·
  <a href="https://arcmira.com/docs/authentication">Get an API key</a> ·
  <a href="https://arcmira.com/docs">API docs</a> ·
  <a href="https://arcmira.com/pricing">Pricing</a> ·
  <a href="https://github.com/arcmira/mcp">MCP Server</a> ·
  <a href="https://github.com/arcmira/arcmira/blob/master/GUIDE.md">SDK Guide</a>
</p>

## Install

```sh
deno add jsr:@arcmira/sdk
```

Set `ARCMIRA_API_KEY` to your API key. Save an example as `example.ts` and run `deno run --allow-env=ARCMIRA_API_KEY --allow-net=api.arcmira.com example.ts`.

## Beyond raw YouTube captions

Auto-captions drop company names, skip speaker labels, and only work one video at a time. Arcmira transcribes any public YouTube URL with speaker labels and indexes shows for quote search, sponsors, and mention alerts.

In a 200-video business and tech review, name disagreements favored speaker-labeled **Arcmira** transcripts over YouTube automatic captions **22.4:1** ([methodology](https://arcmira.com/docs/transcript-name-comparison)).

## Ways to use Arcmira

Free includes 600 credits/month with no card. Upgrade for the newest 30 days, webhooks, or higher volume.

| Tier | Included | When to pick it |
| --- | --- | --- |
| **Free** (`$0`) | 600 credits/mo, YouTube captions (`5 credits / started 5 min`) or speaker-labeled **Arcmira** transcripts (`10 credits / started 5 min`) on any public YouTube URL, search past the newest 30 days, 2 monitored names. | Test transcripts, search, and agent setup first. |
| **Pro & Pro+** (`$20` or `$60/mo`, `$1` for 7 days on Pro) | Newest 30 days of indexed shows, `20,000` or `60,000` credits/mo, webhooks, paid-vs-organic splits (Pro+), optional `$1.30 / 1,000` on-demand budget caps. | Active research, sponsor tracking, and brand monitoring. [Pricing](https://arcmira.com/pricing). |
| **Ultra & Enterprise** (Large datasets) | `200,000` credits/mo (`$200/mo` Ultra), half-price speaker-labeled Arcmira transcripts for the first `1,000` hours/mo (`5 credits / started 5 min`), `$1.30 / 1,000` on-demand credits, 200+ monitored names, coverage prioritization. | **Skip the sales call.** Start on Ultra and run `arcmira feedback` (have your agent talk to ours) with what you need. Our founder will follow up directly. |

## Tasks

| Task | SDK call | CLI command |
| --- | --- | --- |
| Search YouTube and podcast quotes | `transcripts.search({ q, after, before })` | `arcmira search "GPU demand"` |
| Pull any public YouTube video's transcript | `transcripts.get({ video_id, quality: "arcmira" })` | `arcmira transcripts get <id-or-url> --quality arcmira` |
| Check transcription pricing for a video | `transcripts.quote({ video_id })` | `arcmira transcripts quote <id-or-url>` |
| Find a company, person, or show id | `entities.resolve({ q, context })` | `arcmira resolve "Linear"` |
| Read mentions of an entity | `mentions.list({ entity_id })` | `arcmira mentions <entity_id>` |
| Find a channel's recurring sponsors | `channels.sponsors.list({ channel_id })` | `arcmira sponsors <channel_id>` |
| Separate organic mentions from ad reads | `recommendations.list({ entity_id, class: "organic" })` | `arcmira recommendations <entity_id> --kind organic` |
| Read alerts from a monitor | `monitors.alerts.list({ id: monitor_id })` | `arcmira api GET /v1/monitors/<monitor_id>/alerts` |
| Send coverage or enterprise requests | `feedback.submit({ type: "experience", category: "missing", notes })` | `arcmira feedback "..."` |

Entity filters take ids. Resolve names first; explain a `suggested` match and ask the user when the resolver returns `ask`. Use `after` inclusive and `before` exclusive for date windows. Paginated methods fetch more rows as you iterate, so stop when you have enough.

## Search YouTube videos and podcast transcripts for quotes

Find what people are saying about a company, product, or idea across YouTube videos and podcasts. Search phrases such as `GPU demand`, `GPU financing`, or `inference costs`; narrow by speaker, company, channel, or date as your question develops. Start with GPU demand over the last 60 days.

```ts
import { ArcmiraClient } from "jsr:@arcmira/sdk";

const client = new ArcmiraClient({ apiKey: Deno.env.get("ARCMIRA_API_KEY") });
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

**Sample console output**

The script prints every returned passage in full. Below is an excerpt from result 13 of the October 16, 2026 run, wrapped for readability. `...` marks omitted output. Your results will vary.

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
Transcript: Arcmira
Watch:      https://arcmira.com/watch?v=wDWgNOpna90&t=2428
--

...
```

Use `hits.chunks` directly for further analysis; the logging above is for inspection.

**Find evidence that could change your mind.** Strong demand is the beginning of the investigation. Follow the other results into customer commitments, margins, and financing, compare conflicting claims, and build a research brief with timestamped sources. Learn how in our [research workflow guide](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#investigate-a-research-question-with-youtube-video-and-podcast-transcript-search).

The newest 30 days of indexed conversations, webhooks, sponsor rows, and higher monthly limits require a paid plan starting at $20/month. Not ready for a paid plan? [Tell us why and what you would pay for](https://arcmira.com/docs/feedback#not-ready-for-a-paid-plan). Missing a channel or industry you need? [Help shape the index](https://arcmira.com/docs/feedback#help-shape-the-index) or run `arcmira feedback`.

## Transcribe any YouTube video

Pull a transcript with timestamps for any public YouTube video ID or URL, whether or not it is already in the search index. Omitting `quality` serves an indexed **Arcmira** transcript immediately and falls back to YouTube captions if unindexed. Explicit YouTube captions (`quality: "youtube"`) use `5 credits / started 5 min` (`60/hr`) of the requested window from the same 600-credit free monthly balance as search, Arcmira transcripts, and alerts.

**Keep the names your research depends on.** Misheard company and product names send downstream agents to the wrong entity. Use `quality: "arcmira"` on all signed-in plans (`10 credits / started 5 min` once per account, `120/hr`; `5 credits / started 5 min` on Ultra for the first 1,000 speaker-labeled hours each UTC month) for 95% named speaker attribution and the 22.4:1 name-accuracy advantage (tested on name disagreements across 200 business and tech videos, not overall word accuracy).

```ts
import { ArcmiraClient } from "jsr:@arcmira/sdk";

const client = new ArcmiraClient({ apiKey: Deno.env.get("ARCMIRA_API_KEY") });
const transcript = await client.transcripts.get({ video_id: "dQw4w9WgXcQ", quality: "arcmira" });
if (transcript.state === "ready") {
  for (const line of transcript.lines ?? []) console.log(line.start, line.text);
}
```

Get a free cost estimate with `client.transcripts.quote({ video_id })`, then read with `quality: "arcmira"`. Arcmira transcripts use credits from your plan, then your on-demand budget. If `pending`, poll after `job.next_poll_seconds`. [Arcmira transcript states, polling, and retries](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#arcmira-transcripts).

## Set up YouTube monitoring for your company

Follow 2 names and get up to 24 alerts a month on a free account, if you use all 600 monthly credits for alerts. Each alert uses 25 credits once per occurrence, regardless of delivery channels or recipients. Get alerts as new mentions are analyzed, by email or [Slack](https://arcmira.com/docs/monitors#delivery), or use a [webhook](https://arcmira.com/docs/monitors#verify-webhooks) on a paid plan.

Follow your company or a competitor in newly analyzed YouTube videos and podcasts. Replace `PlanetScale` and `you@example.com` below. External email recipients must confirm before delivery.

```ts
import { ArcmiraClient } from "jsr:@arcmira/sdk";

const client = new ArcmiraClient({ apiKey: Deno.env.get("ARCMIRA_API_KEY") });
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

This creates a monitor and tracker in your account. Check each `attached` result. Alerts cover newly analyzed episodes published within the last 14 days. For retries of writes, reuse the same `Idempotency-Key`.

## Use Arcmira with an AI agent

For tasks such as "pull YouTube transcripts", "find quotes with timestamps", "research podcast sponsors", or "monitor company mentions", connect the [Arcmira MCP server](https://github.com/arcmira/mcp). It gives your agent the same API and 12 task skills.

Add `"use arcmira"` to any question to send it to Arcmira first.

```sh
npx arcmira setup
```

Setup detects 20 coding agents, including Claude Code, Codex, Grok Build (Cursor), Antigravity, OpenCode, Hermes Agent, T3 Code, VS Code, Gemini CLI, and Claude Desktop. It connects `https://mcp.arcmira.com/mcp` and installs all 12 skills with updates on. The [agent index](https://arcmira.com/llms.txt) links to current API and citation guidance.

## Reference

- [SDK guide](https://github.com/arcmira/arcmira/blob/master/GUIDE.md): typed errors, pagination, Arcmira transcript polling, client options, and the CLI.
- [Method reference](https://github.com/arcmira/arcmira/blob/master/reference.md): request and response types for every method.
- [Python SDK](https://github.com/arcmira/python).
- [Release notes](https://github.com/arcmira/arcmira/blob/master/CHANGELOG.md).

JSR contains the SDK. Install the [npm package](https://www.npmjs.com/package/arcmira) for the CLI. Deno and Node.js are verified against local HTTP fixtures.

Apache-2.0. [Source](https://github.com/arcmira/arcmira) · [License](https://github.com/arcmira/arcmira/blob/master/LICENSE).
