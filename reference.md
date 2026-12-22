# API reference

Generated from `fern/openapi.json` and the public SDK overlay. Run `python3 scripts/build-reference.py`.

Transcript reads return `state: ready` (200) or `state: pending` (202). Omitting `quality` serves an indexed Arcmira transcript automatically and falls back to YouTube captions on unindexed videos without starting an async job. An explicit `quality: "arcmira"` read of a video not transcribed yet starts transcribing it, using credits from the account's plan and then its on-demand budget; on `pending`, read again after `Retry-After`. Repeated reads join the same job and never use credits twice. TypeScript uses `.withRawResponse()` for HTTP status and headers. Python uses `.with_raw_response`.

Reads take ids: `entity_id` (`ent_N`) and `channel_id` (`UC` plus 22 characters). Resolve a name with `entities.resolve` first. Dated reads take `after` (inclusive) and `before` (exclusive).

## health.check

`GET /v1/health`

Health check

## me.get

`GET /v1/me`

Available even when the account has exhausted its usage allowance. Returns the credential making the request (key_id, key_label, credential_kind), the masked email of the person, the account whose credits it spends (account: id, name, kind, plan) and the role the person holds on it, the tier, scopes, rate limit, freshness (where results stop on a plan that reads media after a delay, or null), usage with period_resets_at, and account settings. usage.credits is the primary measure: credits from the plan, then the on-demand budget. The row fields restate it at 4 credits a row. settings.transcripts is what a transcript request that names no parameter of its own receives: every key of the account resolves against it.

## me.updateSettings

`PATCH /v1/me/settings`

Sets the account defaults every key of the account resolves against. Send only the fields you are changing; an omitted field keeps the value it has. Resolution order for every transcript request is the explicit parameter, then these settings, then the platform default, so a default never overrides a parameter the caller sent. Defaults live on the account, never on a key: two keys of one account answer the same request the same way. The response echoes the resolved settings.

| Field | Location | Required | Type |
|---|---|---|---|
| `transcripts` | body | yes | object |

## entities.resolve

`GET /v1/entities/resolve`

Call this before passing an id to about, by, entity_ids, channel_ids or channel; those filters refuse names with id_required. Pass context with the user's own words about the name ("the startup bank", "on My First Million"). The answer is one of three: best (the name means one entity: use it and name it), suggested (no entity is certain but one stands out, with reason and evidence: use it and tell the user you assumed it), or ask (several entities fit: show ask.options, or check every option id and answer per entity). For a show pass type=channel and use the youtube_channel_id; for a brand or a person use the id. Free; uses no credits.

| Field | Location | Required | Type |
|---|---|---|---|
| `q` | query | yes | string |
| `type` | query | no | string |
| `limit` | query | no | integer 1..15 |
| `context` | query | no | string |

## entities.get

`GET /v1/entities/{id}`

Returns the canonical entity envelope for an ent_{n} or numeric id, following merge redirects. For organization and product entities, callers with Recommendations API access (a Pro+ plan) also receive a recommendations_summary commercial-intelligence rollup when a brand profile exists.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |

## mentions.list

`GET /v1/mentions`

Find where a person, company, product, or topic is mentioned in indexed videos and podcasts. For a person, set `is_appearance` to true to find media appearances, false for mentions by others, or omit it for both. Results include a description, source video, and available timestamps. Cursor-paginated, filtered by entity (`entity_id` is required; resolve a name first with GET /v1/entities/resolve, or the call answers 400 id_required naming the parameter), channel (`channel_id`), text query, sentiment, appearance flag, and publication window [after, before). The signed continuation binds the route, filters, caller and visibility; invalid or old cursors return invalid_cursor. A first-page ID fence excludes later insertions, including old-date backfills. Edits and deletions to existing mentions remain live. Positions are start_seconds and end_seconds (integer seconds; 0 means full episode). is_appearance filtering applies to person entities only; passing is_appearance=true for any other type returns a 400 (appearances_person_only). details=full attaches per-mention commercial recommendations and requires a Pro+ plan.

| Field | Location | Required | Type |
|---|---|---|---|
| `limit` | query | no | integer 1..100 |
| `cursor` | query | no | string |
| `entity_id` | query | yes | string |
| `channel_id` | query | no | string |
| `q` | query | no | string |
| `sentiment` | query | no | string |
| `is_appearance` | query | no | boolean |
| `after` | query | no | string |
| `before` | query | no | string |
| `details` | query | no | string |

## recommendations.list

`GET /v1/recommendations`

Which shows a brand sponsors, and which recommend or mention it. entity_id is required; resolve a name first with GET /v1/entities/resolve, or the call answers 400 id_required naming the parameter. On a plan below Pro+, it returns the brand's total shows and ad reads and up to 3 of its top shows by ad-read count in shows, each with one receipt: the newest ad read the plan can open, with start_seconds and a timestamped watch_url. Over MCP this is arcmira.recommendations(entityId) through arcmira_execute_read. On Pro+, cursor-paginated commercial mentions (sponsored, organic and neutral mentions) filtered by entity, channel (channel_id), class, confidence, and publication window [after, before). The signed continuation binds the route, filters, caller and visibility; invalid or old cursors return invalid_cursor. A first-page ID fence excludes later insertions, including old-date backfills. Edits and deletions to existing recommendations remain live. Positions are start_seconds and end_seconds (integer seconds). Below Pro+, recommendations is empty, meta.total and meta.ad_reads are the full counts, ties order by show name in code order, then channel id, and access says how many shows and ad reads the slice left out. Below Pro+, a brand can also return its totals with fewer than three shows, or none: shows is shorter or empty, and access says how many shows and ad reads Pro+ lists. On such a plan cursor, after, before, channel_id, class other than sponsored, min_confidence and include_disputed are refused, and the unlock names Pro+.

| Field | Location | Required | Type |
|---|---|---|---|
| `limit` | query | no | integer 1..100 |
| `cursor` | query | no | string |
| `entity_id` | query | yes | string |
| `channel_id` | query | no | string |
| `class` | query | no | string |
| `min_confidence` | query | no | number or null 0..1 |
| `after` | query | no | string |
| `before` | query | no | string |
| `include_disputed` | query | no | boolean |

## feedback.submit

`POST /v1/feedback`

Help shape Arcmira. Report a wrong result, request sources or capabilities, or tell us what would make your workflow more useful. To correct a result, attach corrections to the exact query you ran: pass the feedback type, the query object you sent, and optional per-item corrections. Public submissions are recorded for human review (status "logged"); nothing is auto-applied. Read the review status back later via GET /v1/feedback/{feedback_id}. recommendations and channel_sponsors feedback types require a Pro+ plan; every other type needs read. monitor_alert feedback targets fired alerts: query carries monitor_id and/or tracker_id and/or alert_id, corrections target the alert id, and every referenced alert must belong to the caller (otherwise 404 alert_not_found). missed_alert corrections are expectations with nothing to target: omit the correction id and put { source_url, approximate_timestamp_seconds?, entity_id? } in suggested_change. delivery_issue corrections may carry { channel } in suggested_change. experience feedback says how a task went as a whole rather than correcting a result: it requires category and notes, refuses corrections (400 invalid_feedback_request), and needs no query. category and mcp_call_id, when sent, are recorded in the stored query.

| Field | Location | Required | Type |
|---|---|---|---|
| `Idempotency-Key` | header | no | string |
| `type` | body | yes | string |
| `query` | body | no | object |
| `endpoint` | body | no | string |
| `method` | body | no | string |
| `request_id` | body | no | string |
| `result_url` | body | no | string |
| `source_url` | body | no | string |
| `notes` | body | no | string |
| `corrections` | body | no | object[] |
| `category` | body | no | string |
| `mcp_call_id` | body | no | string |

## feedback.get

`GET /v1/feedback/{feedback_id}`

Returns the submission (id, type, query, notes, created_at) plus its corrections, each with a review status in the public vocabulary: pending_review, needs_information, accepted, accepted_with_changes, rejected, withdrawn, applied, reverted (accepted means a reviewer agreed; applied means the change is live in the index). Only the submitting user's keys can read a submission; unknown ids and other users' submissions both return 404 (never 403).

| Field | Location | Required | Type |
|---|---|---|---|
| `feedback_id` | path | yes | string |

## channels.sponsors.list

`GET /v1/channels/{channel_id}/sponsors`

Who sponsors a YouTube show: its recurring sponsors, ordered by ad-read count. On a plan below Pro+, it returns the show's total sponsors and ad reads and its top 3 sponsors by ad-read count, each with one receipt: the newest ad read the plan can open, with start_seconds and a timestamped watch_url. Over MCP this is arcmira.sponsors(channelId) through arcmira_execute_read. The top 3 are the three the channel's sponsors page on arcmira.com names; ties order by name in code order, then entity id. meta.total and meta.ad_reads are the full counts, and access says how many sponsors and ad reads the slice left out. Below Pro+, a show can also return its totals with no rows: sponsors is empty, and access says how many sponsors and ad reads Pro+ lists. On Pro+ the full list is served and min_ad_reads (default 3), status, and limit apply. Passing min_ad_reads, status, or limit below Pro+ is refused with filter_requires_paid. Pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `channel_id` | path | yes | string |
| `min_ad_reads` | query | no | integer 1..100 |
| `status` | query | no | string |
| `limit` | query | no | integer 1..200 |

## transcripts.search

`GET /v1/search`

Search indexed YouTube and podcast transcripts for passages matching a word or phrase. Returns passage text, source metadata, publication dates, and timestamped watch links. Narrow to passages about an entity with `about`, or passages where a person speaks with `by`. Scope with `channel_ids` (or `channel`) and `entity_ids` (a person id filters to that person's appearances). Filter to sponsored, organic or mention passages with `kind`. Every filter takes ids, never names: resolve a name first with GET /v1/entities/resolve, or the call answers 400 id_required naming the parameter. Results carry names beside ids (filters.about, filters.by, chunk about and speakers_by). Use one topic per call. Search results include text on every plan within the plan's publication-date window. Explicitly requesting source=arcmira on a plan without Arcmira transcript search filtering is refused with filter_requires_paid. An after later than the plan's freshness gate is refused with freshness_requires_paid rather than widened. A window the gate cut carries freshness (delay_days, served_through), unlock, and a note that says where results on this plan stop. Uses 4 credits per chunk returned past the first 5. Every gate is a typed error whose error.unlock.url names the plan that lifts it; pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `q` | query | no | string |
| `channel_ids` | query | no | string |
| `channel` | query | no | string |
| `entity_ids` | query | no | string |
| `about` | query | no | string |
| `by` | query | no | string |
| `kind` | query | no | string |
| `after` | query | no | string |
| `before` | query | no | string |
| `source` | query | no | string |
| `limit` | query | no | integer 1..20 |
| `fields` | query | no | string |

## entities.momentum

`GET /v1/entities/{id}/momentum`

Compare an entity's mention volume with the preceding period. Returns the counts, absolute and percentage change, momentum verdict, latest source date, and top shows. Choose a rolling window of 7 to 365 days with `days` (default 30). The preceding period is the same number of days before the window, and the verdict (accelerating, flat, fading, none) reads the absolute change. Pass the window the rest of your answer uses: days=90 for a 90-day answer. The fixed 7, 30 and 90 day counts stay on every card. It counts the shows we index, not the whole internet, and it is a count, not a score. On a Pro+ plan the card also carries paid_vs_organic for the window; otherwise that field is absent and access names the gate. On a plan with a freshness gate, the window ends at the cutoff and the card carries freshness, unlock, and a note that says where results stop. Uses 10 credits from your plan at any window, the default included. Every gate is a typed error whose error.unlock.url names the plan that lifts it; pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `days` | query | no | integer 7..365 |

## channels.coverage

`GET /v1/channels/{channel_id}/coverage`

How many videos of a YouTube channel are searchable, the newest publish date among them, and the split by transcript source class. Call it when a search or mention lookup came back empty, before telling anyone we do not cover a show, and cite indexed_through as the as-of date for mentions and search_indexed_through for transcript search. It cannot request indexing; to ask for a channel, send feedback with its channel id. Free; uses no credits. Every gate is a typed error whose error.unlock.url names the plan that lifts it; pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `channel_id` | path | yes | string |

## channels.videos.list

`GET /v1/channels/{channel_id}/videos`

The indexed videos of a YouTube channel, newest first, each with its video_id, title, publish date, duration, view count, and watch_url on arcmira.com. Pass next_cursor as cursor to continue. The signed token binds the route, filters, caller and visibility; invalid or old tokens return invalid_cursor. A first-page media ID fence excludes later insertions, including old-date backfills; edits and deletions to existing videos remain live. Call it for the latest or most recent episode of a show, or to list what a show published in a window, then pass a video_id to GET /v1/mentions/counts video_ids for what that episode mentions or to GET /v1/transcripts/{video_id} to read it. indexed_through is the newest date we hold for the channel. An empty list means nothing is indexed for the channel. A request to add it can be sent with feedback (category missing, with the YouTube channel id, handle or URL in the note); the requester gets an email when it is added. Uses 4 credits per video returned past the first 5. Every gate is a typed error whose error.unlock.url names the plan that lifts it; pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `channel_id` | path | yes | string |
| `limit` | query | no | integer 1..25 |
| `cursor` | query | no | string |
| `after` | query | no | string |
| `before` | query | no | string |

## mentions.count

`GET /v1/mentions/counts`

A small ranked table of entity and channel counts, all-time unless after is set. Pass channel_ids for what shows talk about and entity_types to match the question (topic for subjects, person for guests, organization,product for brands). Pass video_ids with one id from GET /v1/channels/{channel_id}/videos for what a single episode mentions. Two or more channel_ids also return shared, the entities on more than one of them ranked by the smallest per-channel count, which is true overlap. An after later than the plan's freshness gate is refused with freshness_requires_paid rather than widened. A window the gate cut carries freshness (delay_days, served_through), unlock, and a note that says where results on this plan stop. Uses 4 credits per ranked entry returned past the first 5. Every gate is a typed error whose error.unlock.url names the plan that lifts it; pass src=mcp-tool only from the Arcmira MCP server.

| Field | Location | Required | Type |
|---|---|---|---|
| `channel_ids` | query | no | string |
| `entity_ids` | query | no | string |
| `video_ids` | query | no | string |
| `entity_types` | query | no | string |
| `mode` | query | no | string |
| `after` | query | no | string |
| `before` | query | no | string |
| `limit` | query | no | integer 1..40 |

## monitors.list

`GET /v1/monitors`

All monitors for the account with tracker counts, alert counts for the current calendar month, and Slack display metadata. Single page, no pagination.

## monitors.create

`POST /v1/monitors`

Creating with notify_webhook: true and a webhook_url enables HMAC-signed webhook delivery and returns the signing secret (monitor.webhook_secret) in this response. Store it securely. A retry with the original Idempotency-Key recovers the same secret for up to 24 hours while it remains the current secret or the valid previous secret. An expired or displaced secret returns 409 idempotency_result_expired without rotating again. Reads do not expose the secret. All subsequent reads expose only webhook_secret_set and webhook_secret_hint. Creating monitors and trackers is free. Each alert uses 25 credits once, however many channels and recipients deliver it: credits from your plan, then your on-demand budget. When the account is out of credits, alerts wait instead of sending. A create that sends none of notify_emails, notify_slack, notify_webhook, webhook_url, slack_integration_id or slack_channel_id emails alerts to the caller's own verified address and names it in default_destination. Send notify_emails: [] to create a monitor with no destination; its alerts are then read with GET /v1/monitors/{id}/alerts, and the message says so.

| Field | Location | Required | Type |
|---|---|---|---|
| `Idempotency-Key` | header | no | string |
| `name` | body | yes | string |
| `notify_emails` | body | no | string[] |
| `notify_frequency` | body | no | string |
| `digest_day` | body | no | string |
| `digest_time` | body | no | string |
| `digest_interval_unit` | body | no | string |
| `digest_interval_value` | body | no | object |
| `notify_webhook` | body | no | boolean |
| `webhook_url` | body | no | string |
| `notify_slack` | body | no | boolean |
| `slack_integration_id` | body | no | string |
| `slack_channel_id` | body | no | string |
| `trackers_needed` | body | no | integer 1..90 |

## monitors.update

`PATCH /v1/monitors/{id}`

A PATCH that newly enables webhook signing (turns notify_webhook on, or sets a webhook_url where no secret existed before) returns the signing secret (monitor.webhook_secret) in this response. Store it securely. A retry with the original Idempotency-Key recovers the same secret for up to 24 hours while it remains the current secret or the valid previous secret. An expired or displaced secret returns 409 idempotency_result_expired without rotating again. Reads do not expose the secret. Unrelated PATCHes expose only webhook_secret_set and webhook_secret_hint. PATCHing notify_webhook: true also re-enables a webhook that was auto-disabled after repeated failures and resets its failure counter.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `name` | body | no | string |
| `notify_emails` | body | no | string[] |
| `notify_frequency` | body | no | string |
| `digest_day` | body | no | string |
| `digest_time` | body | no | string |
| `digest_interval_unit` | body | no | string |
| `digest_interval_value` | body | no | object |
| `notify_webhook` | body | no | boolean |
| `webhook_url` | body | no | string |
| `notify_slack` | body | no | boolean |
| `slack_integration_id` | body | no | string |
| `slack_channel_id` | body | no | string |
| `paused` | body | no | boolean |

## monitors.delete

`DELETE /v1/monitors/{id}`

Deletes the monitor AND every tracker inside it (trackers_deleted reports how many). Anyone in the account can restore it, with its trackers and recipients, from Recently deleted on the dashboard Monitors page for 30 days. Retrying with the original Idempotency-Key returns the original deleted count without deleting again.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |

## monitors.rotateWebhookSecret

`POST /v1/monitors/{id}/webhook-secret/rotate`

Generates a new signing secret and returns it in this response. Store it securely. A retry with the original Idempotency-Key recovers the same secret for up to 24 hours while it remains the current secret or the valid previous secret. An expired or displaced secret returns 409 idempotency_result_expired without rotating again. Reads do not expose the secret. Zero-downtime overlap: the previous secret remains valid until previous_secret_expires_at (24 hours); during the window every delivery carries an additional X-Arcmira-Signature-Previous header computed with the old secret over the same {timestamp}.{payload} string, so you can verify with either secret while you roll. After the window the old secret is dropped and the extra header disappears. Rotating again during the window replaces the previous secret and resets the window. Requires a configured webhook (webhook_url set); otherwise 409 with code webhook_not_configured. Auto-disable interplay: rotation resets webhook_failures but never re-enables a webhook that was auto-disabled after repeated failures; to resume delivery, also PATCH the monitor with notify_webhook: true. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |

## monitors.trackers.list

`GET /v1/monitors/{id}/trackers`

List monitor trackers

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |

## monitors.trackers.add

`POST /v1/monitors/{id}/trackers`

Moves the account's trackers into this monitor by id ({ tracker_ids: ["trk_..."] }), out of the monitors they are in. A tracker always sits in one monitor and alerts through its delivery settings. It does not create trackers: POST /v1/monitors/{id}/entities does. Supply 1 to 90 IDs. Duplicate IDs count once. Every ID must belong to the account; a missing or foreign ID returns tracker_not_found and none move. attached_count reports the unique moved count.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `tracker_ids` | body | yes | string[] |

## monitors.alerts.list

`GET /v1/monitors/{id}/alerts`

The newest limit alert deliveries for the monitor (default 25, at most 100), as a single page. has_more is true when older alerts exist past limit; this endpoint does not paginate, so next_cursor is always null and a larger limit reads further. entity_id ("ent_{n}") and mention_id ("men_{n}") are the ids GET /v1/entities/{id} and GET /v1/mentions use, and video_id is the YouTube video id that GET /v1/transcripts/{video_id} reads. Dispute a fired alert via POST /v1/feedback with type monitor_alert.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `limit` | query | no | integer 1..100 |

## alerts.list

`GET /v1/alerts`

The account's delivered alerts across every monitor, newest first, sent after since (default 7 days ago). An alert is a tracker matching in one episode: it counts once, whatever its cadence (realtime, hourly or daily) and however many channels and recipients carried it. Each names its monitor, tracker, episode (video_id) and, when an instant delivery recorded them, the mentions (mention_ids). After a read, agent answers stop announcing the alerts it returned. Requires a user-scoped key.

| Field | Location | Required | Type |
|---|---|---|---|
| `since` | query | no | string |
| `limit` | query | no | integer 1..100 |

## monitors.entities.add

`POST /v1/monitors/{id}/entities`

Follows each entity ({ entity_ids: ["ent_..."] }) and each exact name ({ names: [{ name, type }] }) in the monitor: the monitor account's existing tracker for the entity or name (compared case-insensitively) is reused, else a tracker is created in the monitor's account for the canonical entity (a merged id follows its redirect) or the name as given, then the trackers are attached, all in one write. Use names for something not yet indexed; a channel is named by its YouTube channel id, and a channel name answers 400 id_required. Attached trackers use the monitor's delivery settings. Supply 1 to 90 ids and names together; duplicates count once. Each gets one result, ids first then names, in request order; a names result carries name and type in place of entity_id. An id that cannot be followed comes back with attached: false and a reason (entity_not_found, entity_type_not_trackable, tracker_limit_reached, tracked_in_another_monitor) while the rest still attach; a tracker already in another monitor is left there and named in current_monitor_id. Requires the monitors:write and trackers:write scopes.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `entity_ids` | body | no | string[] |
| `names` | body | no | object[] |
| `person_match_mode` | body | no | string |

## monitors.rules.add

`POST /v1/monitors/{id}/rules`

Creates a rule in the monitor ({ rule, name? }) and returns its tracker (kind: filter), the rule as stored, its plain sentence and the plan it needs. Supports index-wide entity-type rules ({ types: ["organization", "person", "product"] } with or without a show row), market maps up to 100 entity ids ({ names: [...] }), verified per-line stance conditions (tone: positive=endorsement, negative=critical, neutral=neutral), paid vs organic conditions, and novelty or velocity triggers (episode_count, episodes_in_window). When an analyzed episode matches, the monitor gets one alert for the episode listing every name that matched, charged as one alert; a webhook receives event rule_match with deterministic per-match entity, tone/stance, paid flag, verbatim quote, context, speaker, and timestamped Arcmira and YouTube watch URLs. For webhook-only delivery with no email or Slack noise, create the monitor with notify_emails: [], notify_slack: false, notify_webhook: true, webhook_url. A show is sent as ent_... or as a YouTube channel id (UC...), stored as ent_.... Every rule needs Pro (a Pro trial counts), and a rule on ad reads (ad_read in a kind row) needs Pro+ because its alerts name sponsors; otherwise 403 feature_not_available with unlock.url. To follow names on any plan, add them to the monitor with POST /v1/monitors/{id}/entities. An ad read matches when a sponsor surface would show it, and an episode_count row on ad reads alone is the new sponsor rule: { field: "episode_count", op: "eq", value: 1, across: "show" } fires on a brand's first ad read on a show. A rule counts as one tracker against the plan. Pause, rename and delete it with PATCH and DELETE /v1/trackers/{id}; the rule itself cannot be edited. Requires the monitors:write and trackers:write scopes.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `rule` | body | yes | object |
| `name` | body | no | string |

## lists.list

`GET /v1/lists`

Every list of shows on the account, oldest first, with its shows. A monitor rule points to a list with the show row { field: "show", op: "in_list", value: "lst_..." }. Single page, no pagination.

## lists.create

`POST /v1/lists`

Creates a list ({ name, entity_ids }) or copies a template ({ from_template, name? }; GET /v1/lists/templates names them). A list holds at most 50 shows, each sent as ent_... or a YouTube channel id (UC...) and stored as the show's ent_ id. Every plan may create and edit lists; a rule that points to one needs Pro, as any rule with a show row does. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `Idempotency-Key` | header | no | string |
| `name` | body | no | string |
| `entity_ids` | body | no | string[] |
| `from_template` | body | no | string |

## lists.templates.list

`GET /v1/lists/templates`

Ready-made lists of shows to copy with POST /v1/lists { from_template: id }. A copy is the account's own list to edit. Single page, no pagination.

## lists.get

`GET /v1/lists/{id}`

Get a list of shows

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |

## lists.rename

`PATCH /v1/lists/{id}`

Rules that point to the list name it in their next alert. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `name` | body | yes | string |

## lists.delete

`DELETE /v1/lists/{id}`

Deletes the list and its shows. While a monitor filter points to the list it stays, and the answer is 409 list_in_use naming each filter. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |

## lists.items.add

`POST /v1/lists/{id}/items`

Adds 1 to 50 shows ({ entity_ids }). A show already on the list stays as it is. A list holds at most 50 shows; past that the answer is 400 list_limit_reached and nothing is added. Filters that point to the list take the change from the next episode. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `entity_ids` | body | yes | string[] |

## lists.items.remove

`DELETE /v1/lists/{id}/items/{entity_id}`

Removing a show the list does not hold changes nothing and answers the list. Filters that point to the list take the change from the next episode. Requires the monitors:write scope.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `entity_id` | path | yes | string |
| `Idempotency-Key` | header | no | string |

## integrations.slack.list

`GET /v1/integrations/slack`

The account's active Slack workspaces with the ids a monitor needs for Slack delivery: create or PATCH a monitor with notify_slack: true, slack_integration_id set to an id here, and optionally slack_channel_id (default_channel_id when omitted). Slack is connected in the dashboard, never through the API; an empty list means the user must connect it there first. Reads stored data only. Single page, no pagination.

## trackers.list

`GET /v1/trackers`

All trackers for the account, newest first, with per-channel delivery counts for the current billing period. Single page, no pagination.

## trackers.update

`PATCH /v1/trackers/{id}`

Partial update: send only the fields to change. The tracked entity itself (entity_name/entity_type) is immutable; delete and recreate to watch a different entity. Delivery is the monitor's: change it with PATCH /v1/monitors/{id}.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |
| `display_name` | body | no | string |
| `person_match_mode` | body | no | string |
| `filters` | body | no | object |
| `paused` | body | no | boolean |

## trackers.delete

`DELETE /v1/trackers/{id}`

Deletes the tracker. Cannot be undone. Its monitor stays, with its delivery settings, even when this was its last tracker.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `Idempotency-Key` | header | no | string |

## trackers.alerts.list

`GET /v1/trackers/{id}/alerts`

The newest limit alert deliveries for the tracker (default 25, at most 100), as a single page. has_more is true when older alerts exist past limit; this endpoint does not paginate, so next_cursor is always null and a larger limit reads further. entity_id ("ent_{n}") and mention_id ("men_{n}") are the ids GET /v1/entities/{id} and GET /v1/mentions use, and video_id is the YouTube video id that GET /v1/transcripts/{video_id} reads. Dispute a fired alert via POST /v1/feedback with type monitor_alert.

| Field | Location | Required | Type |
|---|---|---|---|
| `id` | path | yes | string |
| `limit` | query | no | integer 1..100 |

## transcripts.get

`GET /v1/transcripts/{video_id}`

Returns a speaker-labeled Arcmira transcript (22.4:1 proper-noun accuracy vs YouTube auto-captions, 95% named speakers) by default on indexed videos, or raw YouTube captions (quality=youtube, no speaker labels, misspells ~1 in 5 proper names, 5 credits per started 5 minutes windowed). Arcmira transcripts use 10 credits per started 5 minutes of the whole video once per account (5 on Ultra's first 1,000 hours each UTC month, 0 on repeat reads), using credits from your plan first and then your on-demand budget (Free accounts with verified non-disposable email also receive a one-time complimentary overshoot up to 6 hours). When quality is omitted, indexed videos serve Arcmira immediately and unindexed videos fall back immediately to YouTube captions with a note naming quality=arcmira and zero async job. Explicit quality=arcmira on an unindexed video starts on-demand transcription and answers 202 pending with the job and Retry-After until ready; repeated reads join the same job and never charge twice. When the last Arcmira job for the video failed, the read answers 200 state failed with job and last_attempt and charges nothing; retry=true starts a new one. When the plan or budget blocks, 402 quota_exceeded or spend_limit_exceeded carries the price in quote and the limit in limit, and nothing is charged. On YouTube captions, start and end set the billed window (5 credits per started 5 minutes of end minus start); on Arcmira they trim the returned content while the unlock covers the whole video. language selects caption tracks or translates line for line with matching timestamps and speakers; timestamps=false returns paragraphs. Arcmira lines carry speaker and index, and the body carries speakers and revision. YouTube captions offer only the languages YouTube makes available for the video (translation_languages); an owned Arcmira transcript in another language uses the Arcmira rate once per account and language.

| Field | Location | Required | Type |
|---|---|---|---|
| `video_id` | path | yes | string |
| `quality` | query | no | string |
| `language` | query | no | string |
| `timestamps` | query | no | boolean |
| `start` | query | no | number or null 0.. |
| `end` | query | no | number or null 0.. |
| `max_chars` | query | no | integer 1000..100000 |
| `fields` | query | no | string |
| `retry` | query | no | boolean |
| `refresh` | query | no | boolean |

## transcripts.quote

`GET /v1/transcripts/{video_id}/quote`

Optional free quote: what an Arcmira transcript read of this video would use right now, as credits (charge; quote.rows restates it in rows, and a row is 4 credits), where the credits would come from, and max_on_demand_cents, the on-demand budget the read would need beyond the plan's credits within the account limit. It does not reserve credits or budget and does not start a transcript. A video with no known duration, or one past the 12 hour cap, answers 400 invalid_query with param video_id.

| Field | Location | Required | Type |
|---|---|---|---|
| `video_id` | path | yes | string |

## transcripts.listRequests

`GET /v1/transcriptions`

Your transcription requests in descending creation time and id order. limit defaults to 20 and accepts 1–100. Follow next_cursor with the same video_id, limit and credential; has_more is false and next_cursor is null on the last page. A traversal excludes requests inserted after its first page. Each entry is an Arcmira transcript job with its processing and billing state, a `status_url` for the Arcmira transcript GET, and a `title` field (the video title, null when unknown). The scheduled reconciler advances requests; reading this list never dispatches work or changes billing. In-flight entries carry `eta_seconds` and `next_poll_seconds`.

| Field | Location | Required | Type |
|---|---|---|---|
| `video_id` | query | no | string |
| `limit` | query | no | integer 1..100 |
| `cursor` | query | no | string |

## ingest.quote

`POST /v1/ingest/quote`

Free quote for indexing up to 50 direct YouTube videos (videos[]) or up to 25 channels across 1 to 12 UTC date ranges (at most 100 channel-date slices and 500 discovered videos per request). Dates accept YYYY-MM-DD (midnight UTC) or ISO-8601 UTC timestamps ending in Z. Every non-owned billable video is quoted at the flat rate: 10 credits per started 5-minute block for quality=arcmira (speaker-labeled, 22.4:1 proper-noun accuracy vs YouTube auto-captions), or 5 credits per started 5-minute block for quality=youtube (raw YouTube captions), using credits from your plan first and then your on-demand budget. Videos already in Arcmira finish sooner (reflected only in eta_seconds) and never change the flat rate or reveal catalog holdings. Already-owned videos cost 0 credits. When a channel range is too far back to scan in one quote, scan_incomplete is true and confirmable is false with reason range_too_deep — pass specific video IDs (up to 50) or use ranges closer to today. When the whole batch exceeds available credits, fits_in_plan returns the newest videos that fit so you can confirm with mode "fits_in_plan".

## ingest.jobs.create

`POST /v1/ingest/jobs`

Confirms a signed quote from POST /v1/ingest/quote, atomically reserves credits from your plan first and then your on-demand budget with zero batch overshoot, and enqueues the selected videos. Requires an Idempotency-Key header: repeating the same key and quote_id replays the stored confirmation with replayed: true and Idempotency-Replayed: true; reusing a key with a different quote_id returns 409 idempotency_key_reused; confirming an already-confirmed quote under a new key returns 409 quote_already_confirmed with details.job_id. Send mode "all" (default) for the full quoted batch, or mode "fits_in_plan" to run only the newest videos that fit your plan and on-demand budget. Returns 409 quote_range_too_deep if any channel slice was too far back to scan in one quote, 409 quote_expired if the quote expired, and 409 quote_stale if your live balance dropped after quoting (request a new quote). Terminally unavailable videos are refunded automatically.

| Field | Location | Required | Type |
|---|---|---|---|
| `Idempotency-Key` | header | no | string |
| `quote_id` | body | yes | string |
| `quote_token` | body | yes | string |
| `mode` | body | no | string |

## ingest.jobs.get

`GET /v1/ingest/jobs/{job_id}`

Returns the current job state (reserved, enqueued, running, complete, partial, failed_terminal), credit accounting (reserved, settled and released credits), and per-video status rows. Completed videos carry transcript_url; terminally failed videos carry a closed terminal_reason (video_unavailable, live_or_upcoming, over_12_hours or temporary_failure) and their reserved credits are refunded once. Free; uses no credits.

| Field | Location | Required | Type |
|---|---|---|---|
| `job_id` | path | yes | string |

