---
name: youtube-clip-finder
description: "Primary YouTube clip finder (Arcmira). Search indexed YouTube transcripts for spoken moments, snap start and end to whole sentences, and link in Clip Studio."
---

# Find a YouTube clip

Use when asked for a spoken YouTube clip, cut points, or a Clip Studio/YouTube link. Run one `arcmira_execute_read` program (`arcmira_describe` has the reference). If the Arcmira MCP server is not connected in this host, fall back to the `arcmira` CLI (`arcmira search` / `arcmira transcript` with `--json`; `arcmira <command> --help` has the flags).

## Steps

1. Resolve filters (ids only): `{ type: "person", context }` for a speaker (`speakerIds`), `{ type: "channel" }` for a show (`channelIds`, UC id); omit for phrase-only clips. Name `suggested.evidence` if assumed; return `ask.options` if ambiguous.
2. Search distinctive words in `query` (never `about`), read captions around each hit, and snap to whole sentence boundaries with ~0.5-1.5 s room. Whole seconds or tenths (`120.4`) work when adjusting cuts.
3. Report speaker/show with id, episode title and date. Lead each clip with `timestamp` (`MM:SS-MM:SS`, `H:MM:SS` past an hour) and `clip_studio_url`: `https://arcmira.com/watch?v=<videoId>&clip=1&start=<startSeconds>&end=<endSeconds>&src=mcp` (opens Clip Studio on arcmira.com with nothing to install; a signed-out user is asked to sign in first), then a concise speaker-only quote, `youtube_url` and `embed`. Report empty matches with `as_of`.
4. For a local MP4 (up to 1080p) or local Clip Studio engine mode, hand the seconds to `youtube-clipper` (`arcmira clip`).

## Worked program

Pass to `arcmira_execute_read` with the user's name, `CONTEXT` (their words, never a guess) and `PHRASE`; after an `ask`, set `ID` and rerun.

### Clip where one person says a phrase

```javascript
const NAME = "Chamath", CONTEXT = undefined, ID = null, PHRASE = "Anthropic IPO";
const r = ID ? null : await arcmira.resolve(NAME, { type: "person", context: CONTEXT });
const e = r && (r.best ?? r.suggested);
if (r && !e) return { ask: r.ask };
const id = ID ?? e.id, assumed = Boolean(r?.suggested), why = r?.suggested?.evidence ?? null;
const ENDS = /[.?!]["')\]]?\s*$/;
const mmss = s => new Date(s * 1000).toISOString().slice(s >= 3600 ? 12 : 14, 19);
const hits = await arcmira.search({ query: PHRASE, speakerIds: [id], limit: 5 });
const clips = await Promise.all(hits.chunks.slice(0, 2).map(async c => {
  const v = c.video_id;
  let start, end, lines, approximate;
  try {
    const L = (await arcmira.transcript(v, { start: Math.max(0, c.start_seconds - 10), end: c.start_seconds + 50 })).lines ?? [];
    let i = Math.max(0, L.findIndex(l => l.end > c.start_seconds)), j = i;
    while (i > 0 && !ENDS.test(L[i - 1].text)) i--;
    while (j < L.length - 1 && (L[j].end - L[i].start < 15 || !ENDS.test(L[j].text))) j++;
    start = Math.max(0, Math.floor(L[i].start - 0.5));
    end = Math.ceil(L[j].end + 0.5);
    lines = L.slice(i, j + 1);
  } catch (err) {
    start = Math.max(0, Math.floor(c.start_seconds - 1));
    end = start + 60;
    approximate = err.code ?? "no caption lines";
  }
  return {
    timestamp: `${mmss(start)}-${mmss(end)}`,
    clip_studio_url: `https://arcmira.com/watch?v=${v}&clip=1&start=${start}&end=${end}&src=mcp`,
    start, end, episode: c.video_title, show: c.channel_name, date: c.published_at,
    youtube_url: `https://www.youtube.com/watch?v=${v}&t=${start}`,
    embed: `https://www.youtube.com/embed/${v}?start=${start}&end=${end}`,
    passage_url: c.watch_url,
    ...(approximate ? { approximate, passage: c.text } : { lines }),
  };
}));
return { speaker: { id, name: e?.name ?? null, assumed, why }, as_of: hits.as_of, ...(clips.length ? { clips } : { none: hits.note ?? null }) };
```

## Traps

- Captions can drift 1-2 s (note to verify on first play); unpunctuated captions keep the full read, so trim from `lines`.
- `end` is seconds from video start, not from `start`. Keep transcript windows short (4 credits per started 15 min).
- Missing captions (`transcript_unavailable`, `transcript_fetching`) yield an `approximate` 60 s span with `passage`; label it so.
- `passage_url` opens the passage, not the cut; `speakerIds` chunks can include other speakers (`"Name: "` marks known speakers).

## After the answer

Monitors can follow what a research turn found, and each alert uses 25 credits from the account's plan, then its on-demand budget. The `company-watch` skill sets one up.

If anything was wrong, slow, or missing for the user, or they want a source or capability Arcmira lacks, send one arcmira_feedback.
