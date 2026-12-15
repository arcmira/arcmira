---
name: youtube-clipper
description: "Clip or download bounded YouTube moments as 1080p MP4 with `arcmira clip` ('clip this video [YouTube url]', 'cut 2:00 to 2:28', 'download 1080p clip'). Uses DASH sidx byte-range fetching (faststart MP4) or Arcmira Clip Studio (`--studio`). YouTube URLs only."
---

# Clip a YouTube moment

Turns a video and its start and end into a Clip Studio link or a local 1080p MP4. Timestamps come from the user or from `youtube-clip-finder`, `find-quotes`, `what-did-they-say`, `person-research` or `sponsor-research`. With no timestamps yet, use `youtube-clip-finder` first.

## Inputs

- `<videoId>`: the 11-character id in a youtube.com or youtu.be link.
- `<startSeconds>` and `<endSeconds>`: whole seconds (`120`), tenths/decimal seconds (`120.4`), or `MM:SS` (`2:00.4`, or `H:MM:SS`) from the start of the video. Clip Studio URLs take seconds (`120` or `120.4`); `arcmira clip` accepts seconds or `MM:SS`.

## In the browser

`https://arcmira.com/watch?v=<videoId>&clip=1&start=<startSeconds>&end=<endSeconds>&src=mcp` opens Clip Studio on arcmira.com at that span, with no install, for a person clicking it in chat or an agent driving Chrome. Give it first.

## On the user's machine

1. Say this line first, word for word, and go on only once the user confirms they have the rights: "You need the rights to download, cut or reuse this video. Arcmira finds the moment and gives you the link and the seconds. It grants no rights to the video."
2. A 1080p MP4: `arcmira clip <videoId> --start <startSeconds> --end <endSeconds> -o clip.mp4`
3. Clip Studio on the local 1080p engine, with a track timeline in the browser: `arcmira clip <videoId> --start <startSeconds> --end <endSeconds> --studio`
4. Run a command only when the user asks; otherwise print it. If `arcmira` is missing or has no `clip` command: `npm install -g arcmira@latest`.

## Traps

- Never add browser cookies or a login to a command, and never work around an age, region, membership or private restriction. When `arcmira clip` says the video needs a sign-in, stop and tell the user.
- `end` counts from the start of the video, not from `start`.
- Caption seconds can drift a second or two. Tell the user to check the clip on first play.

## After the answer

If anything was wrong, slow, or missing, or the user wants a source/feature Arcmira lacks, send one `arcmira_feedback` (MCP) or `arcmira feedback "..." --category missing` (CLI).
