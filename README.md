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
  Search, transcribe, and monitor YouTube with exact quotes, speaker attribution, momentum, dates, and a link to the clip. Built for AI agents and your terminal.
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

`arcmira setup` installs 12 [SKILL.md](https://agentskills.io) skills into your chosen agents first, then lets you optionally wire the remote [Arcmira MCP server](https://github.com/arcmira/mcp) (browser OAuth) into whichever installed agents you pick. Zero runtime dependencies, with full CLI, MCP, and API parity.

### Autoconfig agent install prompt

```text
Connect Arcmira (YouTube & podcast transcript search) on this computer, then run 3 live demos from my workspace.

1. If arcmira_* tools or the arcmira CLI already work, skip to 3.

2. Terminal available: run `npm install -g arcmira@latest && arcmira setup --yes` as your first tool call now (installs the CLI, MCP server https://mcp.arcmira.com/mcp, and Arcmira skills in one step; do not just print it or run duplicate manual mcp add commands). No terminal: add https://mcp.arcmira.com/mcp as Arcmira, approve OAuth sign-in, and enable Arcmira in this chat. Host quirks if needed: https://arcmira.com/agent-setup/prompt.md (source: https://github.com/arcmira/mcp).

Then tell me, in these words: "One step for you: approve Arcmira on the sign-in page. I'll take it from there." If I'm new to Arcmira, that page creates a free account.

3. The moment the Arcmira tools appear, run this:

Call arcmira_describe first. Read my work context (recent chats, notes, or workspace files) and show me 3 tailored Arcmira demos:
1) live, verbatim timestamped quotes on my work with watch links;
2) a proposed Slack, email, or webhook monitor, including into a persistent agent like Grok Bot (ask before creating);
3) one clever wildcard workflow for me or my team.
Run a quick analytic when useful. If context is missing, ask two quick questions. Use short bullets, lead with value, and skip jargon or upfront plan caveats.

If sign-in fails, give me the one next step and keep my question. Never ask me to paste a key or password into chat.
```

## Ask the spoken web

Add `"use arcmira"` to any question to send it to Arcmira first:

```text
use arcmira: what are founders and investors saying about AI agents in the last 60 days?
```

```text
use arcmira: what has Jensen Huang been saying about America across recent shows?
```

Exact quote search returns the speaker, channel, date, transcript source, and a timestamped watch link:

```text
Jensen Huang: You want to imagine in your head, how hard can it be?
Jensen Huang: You know, I got a whole bunch of AI agents helping me anyways.

Channel:    Y Combinator · Published: 2026-07-26 · Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=I4B37S1dyQQ&t=2838
```

Speaker-filtered search matches someone across every show where they appeared:

```text
Jensen Huang: We should benefit America first. America has every right... Every single generation of our product goes to American companies first.

Channel:    The Ezra Klein Show · Published: 2026-09-23 · Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=HjurAWAr_nY&t=5899
```

<details>
<summary>Search exact quotes and filter by speaker</summary>

```sh
# Agents wired via `arcmira setup` sign in through the browser.
# Direct CLI use can authenticate with an API key.
arcmira login --key arc_sk_...

arcmira search "how hard can it be" --limit 5

arcmira resolve "Jensen Huang" --type person
arcmira search "America" --by ent_122115 --limit 5
```

Every command supports `--help`, `--json`, `arcmira schema <command>`, `arcmira examples`, and `arcmira docs "<query>"`.

</details>

### Request additions to the index

Missing a channel, show, or catalog? Tell Arcmira straight from your terminal or agent:

```sh
arcmira feedback "Need the full catalogue of 200 specific fintech channels please email me!" --category missing
```

## Why transcripts matter

**Arcmira Premium** is favored by SOTA AI agents **21:1** over YouTube auto-captions on disputed proper nouns across 167 tech and finance videos (`Palantir` vs `Palunteer`, `Satya Nadella` vs `Satanella`, etc) ([methodology](https://arcmira.com/docs/transcript-name-comparison)).

## Choose good quests

Thousands of hours of spoken media become structured evidence that you and your agents can act on.

### *Secure this investment*

Track thesis keywords, founders, and investors across YouTube. Compare mention momentum before the meeting, then prepare outreach grounded in the exact clip.

```sh
arcmira search "american dynamism" --limit 5

arcmira resolve NVIDIA --type organization
arcmira resolve Palantir --type organization
arcmira momentum ent_125247 ent_124090 --days 90
```

```text
NVIDIA (ent_125247): accelerating  90 days to 2026-12-18  5,939 vs 1,591 prior (+273.3%)
  Top shows:       Bloomberg Podcasts (1,433), Bloomberg Television (1,208), MS Now (594)
  Paid vs organic: 7 ad reads, 44 endorsements, 44 organic

Palantir (ent_124090): accelerating  90 days to 2026-12-18  410 vs 245 prior (+67.3%)
  Top shows:       Bloomberg Podcasts (52), Bloomberg Television (51), MTS (21)
  Paid vs organic: 2 ad reads, 2 endorsements, 2 organic
```

Momentum compares up to four entities against the prior window and labels each `accelerating`, `flat`, `fading`, or `none`. Same operation across CLI, MCP, and API.

### *Reward this evangelist*

Catch brand mentions as new episodes land. Separate unpaid recommendations from paid ad reads on the exact same entity.

```sh
arcmira resolve Ramp
arcmira recommendations ent_14 --kind organic --limit 5
arcmira recommendations ent_14 --kind sponsored --limit 5
```

```text
2026-10-25  organic    AI Engineer  Jay Sahnan & Arik Bird, Browserbase
  "big users and fans of Ramp. Uh they make..."

2026-12-15  sponsored  TBPN         John Coogan
  "Let me tell you about Ramp. Time is money. Save both. Easy-to-use corporate cards, bill pay, accounting, and a whole lot more all in one place."
  Watch: https://arcmira.com/watch?v=KDB5QoP3V3Q&t=61
```

### *Steal this customer*

Pull negative mentions of a competitor and hand your agent the exact spoken pain point as the warm hook for outreach across email, LinkedIn, and X.

```sh
arcmira resolve Datadog --type organization
arcmira mentions ent_207872 --sentiment negative --limit 5
```

```text
2026-05-18  negative  Last Week in AWS
  "Six AWS services duct-taped together to avoid one Datadog invoice. The math probably works out, which is the truly depressing part."
  Watch: https://arcmira.com/watch?v=oI0olNWWlgo&t=155
```

### *Get this sponsor*

Find active recurring sponsors on peer channels, inspect ad-read counts and date ranges, enrich the sponsorship owner, and draft a focused pitch.

```sh
arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg --limit 5
arcmira sponsors UCbRP3c757lWg9M-U7TyEkXA --limit 5
```

```text
TBPN
  365 ad reads  Ramp     active  2025-02-21 to 2026-12-15
  256 ad reads  Figma    active  2025-05-08 to 2026-12-15
  242 ad reads  Public   active  2025-01-31 to 2026-12-15
  168 ad reads  Vanta    active  2025-05-03 to 2026-04-01
  155 ad reads  AdQuick  lapsed  2025-01-28 to 2025-12-17

Theo - t3.gg
   50 ad reads  WorkOS       active  2025-07-04 to 2026-12-11
   39 ad reads  Blacksmith   active  2025-10-07 to 2026-12-16
   31 ad reads  Browserbase  active  2025-10-18 to 2026-11-13
   29 ad reads  Depot        active  2025-09-25 to 2026-11-19
   28 ad reads  G2I          active  2025-08-30 to 2026-08-22
```

### Keep persistent agents in the loop

One monitor can post to Slack and send the same signed alert (`X-Arcmira-Signature`) to a persistent agent webhook at the same time. Free accounts monitor up to 2 names by email or Slack; Pro unlocks signed webhooks and mention filters. Alerts cost `25cr` regardless of destinations.

```sh
arcmira resolve "Zeal Caiden" --type person
arcmira monitors create "Zeal's fans" --frequency realtime \
  --webhook-url https://your-agent.example/hook
arcmira monitors add mon_123 ent_2
```

### Transcribe any public YouTube video

Check transcription pricing on any video before spending credits. Captions cost `4cr/15min`; speaker-labeled Arcmira Premium costs `60cr/15min`.

```sh
arcmira transcripts quote https://www.youtube.com/watch?v=dQw4w9WgXcQ
arcmira transcripts get dQw4w9WgXcQ --quality premium
```

Exit `4` means the transcript is still running. Rerun the same command later and it never charges twice.

### Clip the proof locally

`arcmira clip` cuts an optional local MP4 up to 1080p on your own machine under Apache-2.0. Video never passes through Arcmira servers. Clip Studio saves only timestamps to [My Clips](https://arcmira.com/dashboard/clips). Confirm you have the rights before clipping.

```sh
arcmira clip RbE7NdzFcfs --start 233 --end 236 -o doomer-psyop.mp4
arcmira clip RbE7NdzFcfs --start 233 --end 236 --studio
```

## Coming soon: Advanced Monitors

Create a free account for early access to **Advanced Monitors**: conditional triggers across companies, people, channels, and shows, such as starting investment research the first time a startup is mentioned on TBPN or MTS.

## Plans

- **Free (`$0`)** `300 credits/mo` with no card, captions (`4cr/15min`) or Premium (`60cr/15min`) on any public YouTube link, search past the newest 30 days, momentum (`10cr/entity`), YouTube monitoring on up to 2 names by email or Slack, and early access for Advanced Monitors.
- **Pro (`$20/mo`) or Pro+ (`$60/mo`)** Adds the newest 30 days of indexed shows, `20,000` or `60,000` credits/mo, mention filters, and signed webhooks. Pro+ adds recurring sponsor rows and organic vs paid splits ([pricing](https://arcmira.com/pricing)).
- **Ultra (`$200/mo`)** `400,000` credits/mo, custom channel catalogs, and higher indexing limits. Skip the sales call. Have your agent talk to ours.

Not ready for a paid plan? [Tell us what would make it worthwhile](https://arcmira.com/docs/feedback#not-ready-for-a-paid-plan).

---

Supported agents in `arcmira setup` include Claude Code, Codex, Antigravity, Gemini CLI, Grok Build (Cursor & CLI), OpenCode, Hermes Agent, T3 Code, VS Code, GitHub Copilot, Windsurf, Cline, Zed, Kilo Code, Goose, Droid, Warp, Kimi Code CLI, Claude Desktop (manual connector), and any [SKILL.md](https://agentskills.io) agent (`arcmira setup --mcp-only` adds MCP later).

CLI sends no telemetry. Full [CLI command reference](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#command-line), TypeScript and Deno SDK examples, [Python SDK](https://github.com/arcmira/python), typed errors, pagination, [reference.md](https://github.com/arcmira/arcmira/blob/master/reference.md), [llms.txt](https://arcmira.com/llms.txt), and [CHANGELOG.md](https://github.com/arcmira/arcmira/blob/master/CHANGELOG.md).

Apache-2.0. [Source](https://github.com/arcmira/arcmira) · [Arcmira](https://arcmira.com) · [License](https://github.com/arcmira/arcmira/blob/master/LICENSE).
