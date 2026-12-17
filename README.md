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
  Search, transcribe, and monitor YouTube, podcasts included, with exact quotes, speaker attribution, dates, and a link to the clip. Built for AI agents and your terminal.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/arcmira"><img src="https://img.shields.io/npm/v/arcmira.svg?style=flat" alt="npm package version" /></a>
  <a href="https://arcmira.com/pricing"><img src="https://img.shields.io/badge/Free-300_credits%2Fmo-1f883d?style=flat" alt="Free tier 300 credits per month" /></a>
  <a href="https://arcmira.com/docs/transcript-name-comparison"><img src="https://img.shields.io/badge/Name_accuracy-21%3A1_vs_auto--captions-0969da?style=flat" alt="21:1 name accuracy in 167-video review" /></a>
  <a href="https://github.com/arcmira/arcmira/blob/master/LICENSE"><img src="https://img.shields.io/badge/Zero_deps-Apache--2.0-555555?style=flat" alt="Zero runtime dependencies, Apache-2.0 license" /></a>
</p>

<p align="center">
  <a href="https://arcmira.com">Website</a> ·
  <a href="https://arcmira.com/docs/authentication">API key</a> ·
  <a href="https://arcmira.com/docs">Docs</a> ·
  <a href="https://arcmira.com/pricing">Pricing</a> ·
  <a href="https://github.com/arcmira/mcp">MCP Server</a> ·
  <a href="https://github.com/arcmira/arcmira/blob/master/GUIDE.md">SDK Guide</a>
</p>

## Install

```sh
npm i -g arcmira && arcmira setup
```

Or paste this into your agent: *"Install Arcmira with `npm i -g arcmira && arcmira setup` so you can search, transcribe, and monitor YouTube for me."*

`arcmira setup` lets you choose which AI agents get the [Arcmira MCP server](https://github.com/arcmira/mcp) (browser OAuth sign-in) and 12 skills, including Claude Code, Codex, Grok Build (Cursor), OpenCode, or any [SKILL.md-compatible](https://agentskills.io) agent (plus manual connector steps for Claude Desktop). Zero runtime dependencies.

## What Arcmira does

- **Quote search with speaker filtering.** Find exact spoken quotes across YouTube and podcasts, filter by who said them, and jump straight to the clip.
- **On-demand transcription for any public YouTube video.** Captions (`4cr/15min`) or speaker-labeled **Premium** (`60cr/15min`), beating YouTube auto-captions **21:1** on disputed names (`Palantir` vs `Palunteer`, `Satya Nadella` vs `Satanella`, etc) across 167 tech and finance videos ([methodology](https://arcmira.com/docs/transcript-name-comparison)).
- **YouTube monitoring.** Watch companies, products, people, and topics as new episodes land, with alerts via email, Slack, or webhook.
- **Sponsor and paid-split radar.** Pull a channel's recurring sponsors and separate organic recommendations from paid ad reads.
- **Optional local MP4 clipping up to 1080p on-device (Apache-2.0).** Confirm you have the rights to the video first; Clip Studio saves only timestamps to [My Clips](https://arcmira.com/dashboard/clips), and video never passes through Arcmira's servers.

## Ask the spoken web

Add `"use arcmira"` to any question to send it to Arcmira first:

```text
use arcmira: what are founders and investors saying about AI agents in the last 60 days?
```

```text
use arcmira: what new dev tools has Theo Browne talked about in the last month?   (Pro)
```

Excerpt from a speaker-filtered search for Theo Browne (matching him as a guest on another show):

```text
Theo Browne: That's why I built, it was a huge part of why I built Lakebed, 'cause I wanted to have an end-to-end full-stack development environment that could run in a single worker isolate in V8.
Theo Browne: You'd be able to run like hundreds upon hundreds of agents doing real dev work on a single machine with not that much RAM.

Channel:    Nerd Snipe · Published: 2026-12-12 · Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=FKKO0O7DjZA&t=3059
```

## Persistent agents

One monitor can alert your team in Slack and send the same signed alert to your agent's webhook at the same time, filtered to negative mentions (Pro, connect Slack once; alerts fire as new episodes are analyzed, 25 credits each regardless of destinations):

```text
use arcmira: when YouTube or a podcast mentions Acme negatively, post it to #brand in Slack and send the same alert to my agent's webhook
```

## Plans

- **Free (`$0`)** 300 credits/mo with no card, captions (`4cr/15min`) or Premium (`60cr/15min`) on any public YouTube link, search past the newest 30 days, and YouTube monitoring on up to 2 proper nouns via email or Slack ([get an API key](https://arcmira.com/docs/authentication)).
- **Pro & Pro+ (`$20` or `$60/mo`)** Newest 30 days of indexed shows, `20,000` or `60,000` credits/mo, mention filters, and webhooks; Pro+ adds recurring sponsor rows and organic vs paid splits ([pricing](https://arcmira.com/pricing)).
- **Ultra (`$200/mo`, `400,000 credits/mo`) & Enterprise** High-volume pipelines, custom channel catalogs, and higher indexing limits. Skip the sales call. Start on Ultra and run `arcmira feedback "..."`. Have your agent talk to ours and we will get in touch ([request coverage](https://arcmira.com/docs/feedback#help-shape-the-index)).

Not ready for a paid plan? [What would make it worth it?](https://arcmira.com/docs/feedback#not-ready-for-a-paid-plan)

<details>
<summary>Read the code</summary>

```sh
# Agents from `arcmira setup` sign in through the browser; direct CLI uses an API key
arcmira login --key arc_sk_...

# What new dev tools has Theo Browne talked about in the last month? (Pro)
arcmira resolve "Theo Browne" --type person
arcmira search "dev tools" --by ent_290934 --after 2026-11-17 --limit 5

# Search one channel for a topic (e.g. Monitor The Situation on AGI)
arcmira search "AGI" --channel UClWkDGXEzsh77GAhs90wpXw --limit 5

# Check transcription pricing on any video, then pull speaker-labeled Premium
arcmira transcripts quote https://www.youtube.com/watch?v=dQw4w9WgXcQ
arcmira transcripts get dQw4w9WgXcQ --quality premium

# Mentions, recurring sponsors, and organic vs sponsored splits
arcmira mentions ent_14
arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg
arcmira recommendations ent_14 --kind organic

# Dual Slack + webhook monitor with a negative-mention filter (Pro)
arcmira integrations slack
arcmira monitors create "Acme negative watch" --frequency realtime \
  --slack-integration slk_123 --slack-channel C01234567 \
  --webhook-url https://your-agent.example/hook
echo '{"filter":{"v":1,"subject":{"names":["ent_14"]},"rows":[{"field":"tone","op":"in","value":["negative"]}]}}' \
  | arcmira api POST /v1/monitors/mon_123/filters --body -

# Local MP4 clip or Clip Studio (on-device; confirm rights first)
arcmira clip FKKO0O7DjZA --start 3059 --end 3095 -o lakebed.mp4
arcmira clip FKKO0O7DjZA --start 3059 --end 3095 --studio

# Request channels, catalogs, or features
arcmira feedback "Need the full catalogue of 200 specific fintech channels please email me!" --category missing
```

Every command supports `--help`, `--json`, `arcmira schema <command>`, `arcmira examples`, and `arcmira docs "<query>"` (exit `4` means a Premium transcript is still running; rerun later and it never charges twice).

CLI sends no telemetry. For the full [CLI command reference](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#command-line), TypeScript (Node.js 18+ ESM/CJS), Deno, and Python SDK examples, typed errors, and pagination, see [GUIDE.md](https://github.com/arcmira/arcmira/blob/master/GUIDE.md), [reference.md](https://github.com/arcmira/arcmira/blob/master/reference.md), [Deno (JSR)](https://jsr.io/@arcmira/sdk), [Python SDK](https://github.com/arcmira/python), [llms.txt](https://arcmira.com/llms.txt), and [CHANGELOG.md](https://github.com/arcmira/arcmira/blob/master/CHANGELOG.md).

</details>

---

Apache-2.0. [Source](https://github.com/arcmira/arcmira) · [Issues](https://github.com/arcmira/arcmira/issues) · [License](https://github.com/arcmira/arcmira/blob/master/LICENSE).
