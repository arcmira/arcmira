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
  <a href="https://arcmira.com/docs/transcript-name-comparison"><img src="https://img.shields.io/badge/Name_accuracy-21%3A1_vs_auto--captions-0969da?style=flat" alt="21:1 proper-noun accuracy in 167-video review" /></a>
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

### Fast path to usefulness (prompt)

```text
Set up Arcmira for me (both the CLI and the MCP server), then show me the demos below.

1. Run `npm install -g arcmira@latest && arcmira setup` right now (run with `--yes` if your terminal gets blocked; do not just print it).
2. Walk me through the exact one-step OAuth sign-in / MCP auth step for this agent, and tell me in these exact words: "One step for you: approve Arcmira on the sign-in page. I'll take it from there." If I'm new to Arcmira, that page creates a free account. Don't ask me to paste a key or password into chat.

The moment Arcmira is connected and ready, inspect my workspace (notes, code, configs, or briefs) and show me 3 tailored Arcmira demos:
1) live, verbatim timestamped quotes relevant to my work with watch links (label any paid ad read explicitly; never pass off a sponsor read as organic sentiment);
2) if ongoing tracking fits my work, a proposed Slack, email, or webhook monitor matching how I actually work, giving precedence to helping me gain useful asymmetric knowledge near real-time, that's actionable, and feeding that into a persistent agent via a webhook (with a strategic plan to put it into action immediately) is a HUGE plus (ask before creating);
3) one clever wildcard workflow for me or my team.
Run a quick analytic when useful. If context is missing, ask two quick questions. Use short bullets, lead with value, and skip jargon.

If sign-in fails, give me the one next step and keep my request ready.
```

## Ask the spoken web

Add `"use arcmira"` to any question to send it to Arcmira first:

```text
use arcmira: what are founders and investors saying about AI agents in the last 60 days?
```

Exact quote search returns the speaker, channel, date, transcript source, and a timestamped watch link:

```text
Jensen Huang: You want to imagine in your head, how hard can it be?
Jensen Huang: You know, I got a whole bunch of AI agents helping me anyways.

Channel:    Y Combinator · Published: 2026-07-26 · Transcript: Arcmira Premium
Watch:      https://arcmira.com/watch?v=I4B37S1dyQQ&t=2838
```

```text
use arcmira: what has Jensen Huang been saying about America across recent shows?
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

YouTube auto-captions misspell roughly 1 in 4 spoken company, person, and technical names and include zero speaker names.

- **167-video name comparison:** Across 167 tech and finance videos (~400 tracked names), deterministic canonical-spelling alignment records **1,687 wins for Arcmira Premium vs 81 for YouTube auto-captions (~21:1)** ([methodology](https://arcmira.com/docs/transcript-name-comparison)).
- **24-clip held-out audio benchmark:** Across 24 pre-registered clips from 24 distinct channels (16.0 min, 3,139 words, deterministic timestamps, 3 private/captionless videos excluded, adjudicated by blind direct-audio listening + disagreement re-listen):

| Metric (24 held-out clips, 24 channels) | YouTube auto-captions (`asr-en`) | Arcmira Premium | Delta |
| --- | --- | --- | --- |
| Proper-noun & acronym recall (76 entities) | 73.7% (56/76) | **94.7% (72/76)** | **16-0** head-to-head (-80% misses) |
| Wrong-word substitution rate (3,139 words) | 1.98% (62 words) | **0.99% (31 words)** | **-50%** (95% CI +0.35 to +1.84 pp) |
| Clean-read WER (stutters normalized, 3,033 words) | 5.41% | **3.96%** | **-27%** (verbatim WER: 6.28% vs 6.18%*) |
| Named speaker attribution (24 clips) | 0.0% (0/24) | **91.7% (22/24)** | +91.7 pp |
| Multi-speaker turn recall (35 floor turns, 12 clips) | 22.9% (8/35) | **85.7% (30/35)** | **3.7x** (69.4% vs 18.4% incl. backchannels) |

*\*Premium intentionally smooths stutters and verbal tics (such as repeated "the, the" or "you know") into clean-read prose, which adds deletions in strict verbatim scoring while cutting wrong-word substitutions in half.*

Real diffs from the held-out clips (click any timestamp to verify by ear):

| Clip | YouTube auto-captions (`asr-en`) | Arcmira Premium |
| --- | --- | --- |
| [Lenny's Podcast (5:00)](https://arcmira.com/watch?v=PoJ1vTdHpks&t=300) | `work OS s., Verscell, Replet ... skim, arbback ... B2B SAS` *(no speakers)* | `Lenny Rachitsky:` **`WorkOS`, `Vercel`, `Replit` ... `SCIM`, `RBAC` ... `B2B SaaS`** |
| [a16z (5:00)](https://arcmira.com/watch?v=dhyhR4Bzc0I&t=300) | `Amadeas ... Glengary, Glenn Ross ... Gold mine ... Tom Seville started Sevil Systems` | `Alex Rampell:` **`Amadeus` ... `Glengarry Glen Ross` ... `Goldmine` ... `Tom Siebel started Siebel Systems`** |
| [All-In Podcast (5:00)](https://arcmira.com/watch?v=2OzpWVlt5Ok&t=300) | `jamaath ... potato chips fresh and also on bis ... those B are too like Brey` *(0 breaks across 3 speakers)* | `Jason Calacanis:` **`Chamath` ... `creme fraiche`** -> `David Sacks:` **`those blinis are too like bready`** |

**Limits and failure modes:** Both evaluations are vendor-run on English tech, business, and podcast channels (not non-English or heavily accented speech) and use deterministic/audio-adjudicated references rather than a human gold set. Premium still misses some rare names, homophones, and rapid crosstalk (`RIVA 128` -> `Reva 128`, `Codex` -> `Code X`, `Groq`/`Grok`, `Cloud Code`/`Claude Code`, overlapping 1-word backchannels, loud background music, and anonymous `Speaker N` fallbacks when a voice is unidentifiable), so click the linked timestamp to verify high-stakes quotes.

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

Works on any public YouTube URL, whether or not the channel is in the search index, including on the Free plan (`300 credits/mo`). Check exact pricing before spending credits: captions cost `4cr/15min` and speaker-labeled Arcmira Premium costs `60cr/15min`.

```sh
arcmira transcripts quote https://www.youtube.com/watch?v=dQw4w9WgXcQ
arcmira transcripts get dQw4w9WgXcQ --quality premium
```

Exit `4` means the transcript is still running. Rerun the same command later and it never charges twice.

### Clip the proof locally

`arcmira clip` cuts an optional local MP4 up to 1080p on your own machine under Apache-2.0. Your selected video never passes through Arcmira servers. Clip Studio saves only timestamps to [My Clips](https://arcmira.com/dashboard/clips). Confirm you have the rights before clipping.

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

Not ready for a paid plan? [What more would you like to see?](https://arcmira.com/docs/feedback#not-ready-for-a-paid-plan)

---

Supported agents in `arcmira setup` include Claude Code, Codex, Antigravity, Gemini CLI, Grok Build (Cursor & CLI), OpenCode, Hermes Agent, T3 Code, VS Code, GitHub Copilot, Windsurf, Cline, Zed, Kilo Code, Goose, Droid, Warp, Kimi Code CLI, Claude Desktop (manual connector), and any [SKILL.md](https://agentskills.io) agent (`arcmira setup --mcp-only` adds MCP later).

CLI sends no telemetry. Full [CLI command reference](https://github.com/arcmira/arcmira/blob/master/GUIDE.md#command-line), TypeScript and Deno SDK examples, [Python SDK](https://github.com/arcmira/python), typed errors, pagination, [reference.md](https://github.com/arcmira/arcmira/blob/master/reference.md), [llms.txt](https://arcmira.com/llms.txt), and [CHANGELOG.md](https://github.com/arcmira/arcmira/blob/master/CHANGELOG.md).

Apache-2.0. [Source](https://github.com/arcmira/arcmira) · [Arcmira](https://arcmira.com) · [License](https://github.com/arcmira/arcmira/blob/master/LICENSE).
