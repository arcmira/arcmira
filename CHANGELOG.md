# Changelog

## 0.7.1

Accelerated the native C23 CLI JSON/number/UTF-8 kernels and expanded native fast-path coverage across `darwin-arm64`, `linux-x64`, and `linux-arm64`.

- Optimized `native-cli/src/{json.c,num.c,parse.c}`: 64-node JSON arena slabs and register-resident parser state (`-20%` to `-25%` JSON parse), streamlined `shortest_fast`/`num_format` double serialization (`-22%` on 44.1 kHz non-terminating `sidx` ratios), and an auto-vectorized ASCII fast path in `utf8_clean` (`4.1x`–`5.5x` faster response validation).
- Expanded the C23 fast path in `bin/arcmira` and `native-cli/src/commands.c` to serve `examples`, `auth token [--reveal]`, `auth status`, no-arg `docs`, `keys`, `help` / `help <group>`, reserved flags, and advanced `api` flags (`--paginate`, `-F`/`--field`, `--verbose`, `--body`) natively without Node startup (`4.1x`–`6.4x` faster end-to-end execution, verified across 84 differential CLI parity cases).

## 0.7.0

Promoted the native C23 CLI to the default `arcmira` fast-path across `darwin-arm64`, `linux-x64`, and `linux-arm64`.

- Shipped pure C23 native binaries compiled with Clang `-O3` and linked against system `libcurl`, bundled inside `bin/native/<platform>/arcmira-native` with `SHA256SUMS.txt`.
- Enabled the native fast-path by default via `bin/arcmira` (`ARCMIRA_NATIVE_DEFAULT=1`) for supported commands (`--version`, `--help`, `search`, `transcript`, `resolve`, `mentions`, `momentum`, `sponsors`, `recommendations`, `episodes`, `occurrences`, `status`, `monitors`, `trackers`, `whoami`, `feedback`, `api`, `clip sidx`), with instant rollback via `ARCMIRA_USE_NODE=1` (or `ARCMIRA_NATIVE=0`) and automatic transparent fallback to Node for interactive/local-state commands and unsupported platforms.

## 0.6.6

Added opt-in native Blood CLI binaries and cached local clip-window lookup.

- Bundled verified native binaries (`darwin-arm64`, `linux-x64`, `linux-arm64`) inside the `arcmira` package, linked against system `libcurl` and accessible via `arcmira-native` or `ARCMIRA_NATIVE=1` (with `arcmira` staying on Node by default and instant rollback via `ARCMIRA_USE_NODE=1`).
- Served cached local clip windows before probing `ffmpeg`.

## 0.6.5

Generated from the API document of 2026-12-21 and synced bundled agent skills from arcmira/mcp 0.10.29.

- Switched transcript quality to `arcmira` (default on indexed videos) vs `youtube` captions and search `source` to `arcmira`, with `arcmira transcript` and `client.transcripts.get()` omitting `quality` by default while keeping backward-compatible normalization.
- Updated `client.channels.episodes()` cursor pagination, `client.transcripts.get()` `max_chars`/`fields`, `client.transcripts.search()` optional-query browsing, `client.recommendations.list()` `mention`/`class`, and `weekly` monitors.
- Updated bundled skills, guides, and CLI help for current plan credits and 5-minute transcript rates.

## 0.6.4

Added local YouTube clipping, multi-agent setup, and terminal feedback. Clip Studio saves only the timestamps to [My Clips](https://arcmira.com/dashboard/clips), and video never passes through Arcmira's servers.

- **Clip** `arcmira clip` cuts a YouTube moment to an MP4 up to 1080p on your computer with optional open-source software (Apache-2.0), pairs with Clip Studio, and checks local dependencies. Confirm you have the rights to the video first.
- **Setup** `arcmira setup` connects the MCP server and shared agent configuration across 20 coding agents in one command.
- **Feedback** `arcmira feedback` reports a missing source, wrong result, or broken workflow from the terminal.

## 0.6.3

Generated from the API document of 2026-11-09.

- Transcript responses expose `base_language` and `translation_languages`.
- Search passages expose `match` (`phrase`, `all_words`, or `partial`) and nullable `line_start_seconds`. Watch links target the matching line when available.
- Refresh reference descriptions for search filters, transcript windows, alert delivery, and temporary service errors.
- Update package descriptions and README introductions for transcript search and monitoring.
- Sync bundled agent skills from arcmira/mcp 0.10.14.

## 0.6.2

- Lead the README with tested examples for transcript reads, quotes with source links, and company monitoring. Keep detailed usage in the SDK guide.
- Document every JSR entry point and publish npm and JSR packages from the same release tag.
- Verify the JSR package in Node.js as well as Deno.

## 0.6.1

Generated from the API document of 2026-10-15.

- Error and access details expose the optional `url` field for Terms of Service responses.
- The API document includes the current Terms error codes and clarifies that the remaining rate limit is an estimate.
- Published from the current public source history with a matching release tag.

## 0.6.0

Generated from the API document of 2026-10-12, after the clear-language release (arcmira/mcp 0.10.7). One field set is removed, so it is a minor bump while the package is 0.x.

- `client.entities.momentum({ id, days })` takes a lookback window from 7 to 365 days (default 30). The response adds `window` (`after`, `before`, `days`) and `volume.mentions_window`, `mentions_prior_window`, `delta_window_absolute` and `delta_window_pct`; the verdict and top shows cover that window. Each call uses 10 credits at any window. The CLI takes `arcmira momentum <ent_...> --days N`.
- `MeResponse.freshness` (`delay_days`, `served_through`) says where results stop on a plan with a delay. Mentions, counts and episode lists carry `freshness` and `unlock` when the plan's delay cut the window.
- Errors carry `details.limit` (`kind`, `amount`, `used`, `unit`, `resets_at`): the limit a refusal met, such as plan credits, the on-demand budget, a member's on-demand limit or Premium hours.
- Breaking: `TranscriptSearchResponse.partial` and `failed_batches` are removed. The API no longer sends them.
- The README states usage as fact: the on-demand budget is set in the dashboard and Arcmira enforces it, so no call takes a spending amount.
- The skills `arcmira setup` installs are synced from arcmira/mcp 0.10.7: usage stated as facts, no scripted refusal replies, and date windows default to the last 90 days.

## 0.5.1

Generated from the API document of 2026-10-08, after the on-demand pause. No type or method changed.

- The API's `402 on_demand_paused` arrives as `PaymentRequiredError` with `error.type` `quota_exceeded` and no `error.unlock`. The account's included credits are used and on-demand usage is paused after a declined payment. An admin of the account updates the card at https://arcmira.com/dashboard/billing, and on-demand usage resumes once the invoice is paid.
- The `arcmira` skill that `arcmira setup` installs names the refusal, synced from arcmira/mcp 0.10.6.

## 0.5.0

Generated from the API document of 2026-10-08, after the team account changes. This release removes types and a method, so it is a minor bump while the package is 0.x.

Breaking changes from 0.4.

- `client.trackers.create` is removed, with `CreateTrackersRequest`. `POST /v1/trackers` answers `410 tracker_create_retired`. Follow ids or exact names in a monitor with `client.monitors.entities.add({ id, entity_ids?, names?: [{ name, type }] })`, which reports the plan limit per entity as `reason: "tracker_limit_reached"`.
- `Tracker` no longer has `notify_email`, `notify_webhook`, `notify_slack`, `webhook_url`, `slack_channel_id` or `slack_integration_id`, and `trackers.update` no longer takes them. A tracker alerts through its monitor's delivery; set it with `monitors.update`. `Tracker.monitor_id` is always set.
- `monitors.create` no longer takes `team_id`. `Monitor` no longer has `team` or `muted`, and a recipient status is never `muted`.
- `MeResponse.usage.credits.purchased` is removed.

Added.

- `MeResponse.account` (`id`, `name`, `kind` `personal` or `team`, `plan`) and `MeResponse.role` (`owner`, `admin` or `member`) say whose credits the key spends. `email_masked` is the person calling.
- The API's `402 member_limit` and `402 fair_use_cap` arrive as `PaymentRequiredError` with `error.type` `quota_exceeded` and no `error.unlock`.

CLI.

- `arcmira whoami` and `arcmira status` print the account name, its kind and your role, as `account Acme (team, admin)`. whoami labels the masked email as the person calling (`as z***@example.com`), not the account.
- `arcmira follow` (`trackers create`) needs `--monitor` and follows the name through the monitor's entities route. It prints one result line and exits 1 when the name was not added, for example `tracked_in_another_monitor`. `--display-name` is gone.
- Available credits no longer list top-ups.

## 0.4.3

Generated from the API document of 2026-10-04, evening, whose descriptions lead with credits. `MeResponse.period_resets_at` is a string on every plan.

- `arcmira transcripts get` reports the credits a read used.
- `arcmira whoami` and `arcmira status` split available credits into plan, granted and top-up.
- `sponsors` help says Pro+. Root help notes that `setup` has its own `--dry-run` and `--yes`. `keys` links /dashboard/api.

## 0.4.2

Generated from the v1 document of 2026-10-04, which prices every read in credits.

- `arcmira whoami` and `arcmira status` show plan credits used, the on-demand budget, credits available and the reset day.
- `PremiumQuote` replaces the `TranscriptPurchaseQuote` type.

## 0.4.1

Paid reads use credits from your plan, then your on-demand budget.

## 0.4.0

Generated from the v1 document of 2026-10-02. The document dropped from 88 operations to 36. Routes that left it still serve over HTTP, but the SDK no longer has methods for them.

Added.

- `client.monitors.entities.add({ id, entity_ids?, names?, person_match_mode? })` follows entities in a monitor by id, or by exact name and type for a name not yet indexed. Each id or name gets one result; one that cannot be followed comes back with `attached: false` and a `reason`.
- `trackers.create` and `names[]` accept `org` for `organization`, and the duplicate check ignores case.
- `client.integrations.slack.list()` lists connected Slack workspaces with the `slack_integration_id` and `slack_channel_id` values a monitor needs.
- `monitors.create` takes `team_id`. `Monitor` carries `access`, `muted` and `team`.
- `feedback.submit` takes `category` and `mcp_call_id`, and `type: "experience"` reports how a task went as a whole.
- Dated list bodies (mentions, recommendations, search, counts, channel videos) echo the applied window as `window: { after, before }`.
- CLI: `arcmira trackers create <name> --type T` (alias `arcmira follow`), `trackers list`, `monitors list|create|update|trackers|add|attach` and `integrations slack`. `monitors` and `trackers` are no longer reserved.

Breaking changes from 0.3.

- Premium is one read. `transcripts.get({ video_id, quality: "premium" })` answers `ready` (200) when the account owns the transcript. Otherwise it starts transcribing the whole video, using credits from the plan and then the account's on-demand budget, and answers `pending` (202) with the `job` and a `Retry-After` header. Read again after `Retry-After`; repeated reads join the same job and never use credits twice. When the last transcription of the video failed or was refunded, the read answers `failed` (200) with the `job` and `last_attempt` and uses no credits; pass `retry: true` to transcribe it again, which uses credits again. `TranscriptResult` is `TranscriptResult.Ready | TranscriptResult.Pending | TranscriptResult.Failed`; `preparation_required` is gone. Priced refusals carry one `RefusedQuote` type.
- `transcripts.prepareAndWait` is removed, with `PreparationError`, `PreparationFailedError`, `PreparationTimeoutError`, `PremiumUnavailableError` and `PrepareAndWaitRequest`. Loop on `transcripts.get` until `state === "ready"`; the README has the loop.
- `transcripts.request` and `transcripts.status` are removed, with `TranscriptRequestSubmitResponse`. `transcripts.listRequests` still lists past Premium transcriptions.
- A Premium refusal throws from the read itself. `PaymentRequiredError` (402) carries `quota_exceeded` or `spend_limit_exceeded`, and `ForbiddenError` (403) carries `paid_plan_required`. Nothing is charged.
- Error extras moved under `error.details`. `body.quote` is `body.error.details.quote`, `body.existing_request_id` is `body.error.details.existing_request_id`, and `body.existingId` (409 `tracker_already_exists`) is `body.error.details.existing_id`.
- Reads take ids. `mentions.list` and `recommendations.list` require `entity_id` (`ent_N`), and `channel_id` takes a YouTube channel id (`UC` plus 22 characters). `entity_name`, `entity_type` and `channel_name` are gone. A name where an id belongs throws `BadRequestError` with code `id_required` naming the parameter. Resolve names first with `entities.resolve`.
- Dates are `after` and `before`, half-open `[after, before)`, on every dated read. `mentions.list` and `recommendations.list` replace `date_from` and `date_to`; `date_to` was an inclusive day, so `date_to: "2026-09-01"` becomes `before: "2026-09-02"`. `transcripts.search`, `mentions.count` and `channels.videos.list` replace `published_after` and `published_before`.
- `recommendations.list` takes `class` (`sponsored`, `organic` or `mention`; omit it for all) in place of `mention_class` (`ad_read`, `endorsement`, `mention` or `all`). `Recommendation`, `RecommendationEnrichmentItem` and the feedback `WrongClassificationChange` carry `class` in place of `mention_class`.
- `transcripts.search` calls `GET /v1/search`. Its `kind` takes `sponsored`, `organic` or `mention` in place of `mention`, `recommendation_sponsored` and `recommendation_organic`. The response renames `requestedK` to `limit`, `returnedN` to `returned` and `failedBatches` to `failed_batches`; `filters.publishedAfter` and `filters.publishedBefore` move to `window`, and the other `filters` keys are snake_case. Chunk fields are snake_case: `video_id`, `video_title`, `channel_id`, `channel_name`, `channel_page`, `published_at`, `start_seconds`, `watch_url`, `source_label`, `cite_line`.
- List bodies name their collection. `MentionListResponse.data` is `mentions`, `RecommendationListResponse.data` is `recommendations`, and `AlertListResponse.data` is `alerts`. Iterating a `Page` is unchanged.
- Integer ids and `MM:SS` strings are gone. `Mention` drops `appearance_id`, `start_timestamp` and `end_timestamp`, and its `media` drops `id`. `Recommendation` drops `recommendation_id`, `start_timestamp` and `end_timestamp`. Use `start_seconds`, `end_seconds` and `media.video_id`. `Alert` replaces `media_id` and `appearance_id` with `video_id`. `Entity.numeric_id` is gone. Premium `speakers[].entity_id` is an `ent_N` string. Feedback ids are `fbk_N`.
- Monitor and tracker bodies are snake_case, request and response: `notifyFrequency` is `notify_frequency`, `notifyEmails` is `notify_emails`, `webhookUrl` is `webhook_url`, `entityName` is `entity_name`, `trackerIds` is `tracker_ids`, `trackerCount` is `tracker_count`, and so on. `isPaused` is `paused`; `isCollapsed` and `sortOrder` are gone. The keys inside a tracker's `filters` object are stored as you wrote them and stay unchanged.
- `me.usage.hits` is gone. Monitor alerts cost credits now and count in `usage.credits`.
- `MentionCountsResponse` replaces `publishedAfter`, `publishedBefore`, `channelIds` and `videoIds` with `window`, `channel_ids` and `video_ids`.
- `feedback.submit` no longer requires `query`. `type` stays required.
- `trackers.create` follows a channel by its YouTube channel id in `entity_name`. A channel name throws `id_required`.
- `package.json` subpath exports follow the resources: `./people`, `./topics`, `./organizations`, `./products`, `./team`, `./corrections`, `./channels/related`, `./channels/guests`, `./entities/mentions`, `./entities/recommendations`, `./transcripts/edits`, `./transcripts/speakers`, `./transcripts/merges` and their nested paths are gone; `./integrations`, `./integrations/slack` and `./monitors/entities` are new.

Removed methods and their replacements.

| 0.3 | 0.4 |
|---|---|
| `entities.search`, `entities.lookup`, `entities.cards` | `entities.resolve`, then `entities.get` |
| `entities.mentions.list({ id })` | `mentions.list({ entity_id })` |
| `entities.recommendations.list({ id })` | `recommendations.list({ entity_id })` |
| `people.get`, `topics.get`, `organizations.get`, `products.get`, `channels.get` | `entities.resolve`, then `entities.get`. For a channel, `channels.coverage` and `channels.videos.list` |
| `people.appearances.list` | `mentions.list({ entity_id, is_appearance: true })` |
| `channels.related.*` | `mentions.count({ channel_ids, entity_types })` |
| `channels.guests.list` | `mentions.count({ channel_ids, entity_types: "person", mode: "appearances" })` |
| `people.related.*`, `topics.related.*`, `organizations.related.*`, `products.related.*` | No direct replacement. `mentions.list({ entity_id })` gives the episodes, and `mentions.count({ video_ids })` counts what else they mention |
| `transcripts.captions` | `transcripts.get({ video_id })`. `languages` lists every caption track and `language` selects one |
| `transcripts.request`, `transcripts.status`, `transcripts.prepareAndWait` | `transcripts.get({ video_id, quality: "premium" })`, read again on 202 |
| `corrections.*`, `transcripts.edits.*`, `transcripts.speakers.*`, `transcripts.merges.*` | No SDK method. Report a wrong row with `feedback.submit` |
| `team.members`, `team.spend`, `team.usageEvents.list` | None. The routes are deleted |

CLI changes from 0.3.

- Reads take ids. `--entity`, `--about`, `--by` and entity positionals take an `ent_` id, and `--channel` and channel positionals take a `UC` id. A name or `@handle` exits 2 before any request and prints the `arcmira resolve` command that finds the id. 0.3 resolved names silently with an extra call.
- `--after` is inclusive and `--before` exclusive on every dated command (`mentions`, `recommendations`, `search`, `occurrences`, `episodes`). In 0.3, `--before` was inclusive on `mentions` and `recommendations`.
- `transcripts get --quality premium` is one read, which uses credits from your plan when the video is not transcribed yet. It exits 4 while the transcript is transcribing; run it again later. `--wait`, `--timeout` and exit code 3 are gone. A refused read exits 1 and prints the quote.
- `transcripts request` and `transcripts status` are retired. They exit 2 with one line naming the replacement.
- `recommendations --kind` takes `sponsored`, `organic`, `mention` or `all`, sent as `class`. `search --kind` takes `sponsored`, `organic` or `mention`.
- `momentum --json` prints `{ momentum: [...] }` in place of `{ data: [...] }`.
- `episodes` takes `--cursor`.
- `arcmira api --paginate` combines `mentions`, `recommendations`, `episodes` or `requests`; `data` and `items` are gone with the bodies that used them.

## 0.3.0

Added.

- `client.transcripts.prepareAndWait({ video_id, maxOnDemandCents?, timeoutSeconds? })` returns the ready Premium transcript, preparing it from included credits first when needed. It throws `PreparationTimeoutError` or `PreparationFailedError` (both carry the `TranscriptJob`) and `PremiumUnavailableError` when the plan served captions.
- `arcmira transcripts get <video> --quality premium --wait` prepares and waits. A read that needs preparing exits 3 and a job still pending exits 4.

Breaking changes from 0.2.

- `transcripts.get` returns a union discriminated on `state`. `TranscriptResult` is `TranscriptResult.Ready | TranscriptResult.PreparationRequired | TranscriptResult.Pending`, where 0.2 returned a `TranscriptResponse`. Narrow on `state` before reading transcript lines. `preparation_required` carries the `quote` in credits and the one `action` that prepares it (`POST /v1/transcriptions` with `{ video_id }`). `pending` carries the open `job`; poll `job.status_url` after `Retry-After`.
- `transcripts.request` takes `{ video_id, max_rows?, max_on_demand_cents?, "Idempotency-Key"? }`. With `max_on_demand_cents` at its default of 0, `{ video_id }` alone prepares from included credits, moves no money, and joins the open or finished job for the video (`existing: true`). A positive `max_on_demand_cents` requires both `Idempotency-Key` and `max_rows`. The `videoId` alias is gone from SDK input.
- `transcripts.request` answers `{ job, existing }`, where 0.2 answered `{ request, existing? }`. `transcripts.status` returns the same `TranscriptJob`, and so does every `transcripts.listRequests` row. `TranscriptRequest` is renamed `TranscriptJob` and its fields are snake_case: `video_id`, `eta_seconds`, `next_poll_seconds`, `created_at`, `completed_at`, `status_url` and `charge` in credits.
- `transcripts.listRequests` and `channels.videos.list` return a `Page`. Iterate them with `for await`, or read `page.response` for the list body.
- `feedback.submit` requires `type` and `query`. Both were optional in 0.2.
- `CreateMonitorsRequest` no longer accepts `isPaused`, `isCollapsed` or `sortOrder`, and the `[key: string]: any` index signature is gone. Unknown fields are now a type error.
- `arcmira transcripts request` no longer requires `--max-rows` and `--idempotency-key` unless `--max-on-demand-cents` is above 0.
