#include "format.h"

#include <math.h>

#include "num.h"
#include "parse.h"

enum { EXIT_PENDING = 4, CREDITS_PER_ROW = 4 };

#define EACH(item, list) \
    for (const json *item = (list) ? (list)->child : nullptr; item; item = item->next)

static COLD_NOINLINE sv text(const json *v, const char *path) { return json_text(json_get(v, path)); }

// a ?? b ?? fallback
static COLD_NOINLINE sv either(const json *a, const json *b, sv fallback) {
    return !json_nullish(a) ? json_text(a) : !json_nullish(b) ? json_text(b) : fallback;
}

static COLD_NOINLINE sv text_or(const json *v, const char *path, const char *fallback) {
    return either(json_get(v, path), nullptr, sv_c(fallback));
}

static COLD_NOINLINE sv when_s(bool yes, const char *s) { return yes ? sv_c(s) : SV(""); }

// `prefix` and the value when it is truthy, else nothing.
static COLD_NOINLINE sv prefixed(const json *v, const char *prefix) {
    return json_truthy(v) ? FMT("%%", sv_c(prefix), json_text(v)) : SV("");
}

static COLD_NOINLINE sv prefixed_at(const json *v, const char *path, const char *prefix) {
    return prefixed(json_get(v, path), prefix);
}

static COLD_NOINLINE sv day_of(sv iso) { return iso.n ? sv_head(iso, 10) : SV("-"); }
static COLD_NOINLINE sv day(const json *v) { return json_truthy(v) ? day_of(json_text(v)) : SV("-"); }
static COLD_NOINLINE sv day_at(const json *v, const char *path) { return day(json_get(v, path)); }

static COLD_NOINLINE const json *need_rows(printer *p, const json *r, const char *field, const char *empty_msg) {
    const json *rows = json_get(r, field);
    if (json_nullish(rows)) {
        fault(p, rows, "length");
        return nullptr;
    }
    if (!rows->len && empty_msg) {
        put_s(&p->out, empty_msg);
        put_c(&p->out, '\n');
    }
    return rows;
}

static COLD_NOINLINE sv pad(sv s, size_t width, bool at_start) {
    size_t n = js_length(s);
    if (n >= width) return s;
    sv fill = {"            ", width - n}; // no column is wider than 12
    return at_start ? FMT("%%", fill, s) : FMT("%%", s, fill);
}

static COLD_NOINLINE sv two_digits(uint64_t n) { return FMT(n < 10 ? "0%" : "%", num_text(n)); }

static COLD_NOINLINE sv clock_of(const json *v) {
    double s = json_num(v);
    uint64_t total = s > 0 && s < 0x1p53 ? (uint64_t)s : 0;
    uint64_t h = total / 3600, m = total % 3600 / 60;
    sv sec = two_digits(total % 60);
    return h ? FMT("%:%:%", num_text(h), two_digits(m), sec) : FMT("%:%", num_text(m), sec);
}

int put_error(buf *err, bool json, sv message) {
    if (json) {
        PUT(err, "{\"error\":{\"type\":\"network_error\",\"code\":\"request_failed\",\"message\":");
        put_json_string(err, message);
        PUT(err, "}}\n");
    } else {
        TPL(err, "error: %\n", message);
    }
    return 1;
}

int put_err_s(buf *err, bool json, const char *message) { return put_error(err, json, sv_c(message)); }

int fault(printer *p, const json *value, const char *property) {
    return put_error(&p->err, p->json, FMT("Cannot read properties of % (reading '%')", json_text(value), sv_c(property)));
}

static COLD_NOINLINE void note(printer *p, sv s) { TPL(&p->err, "%\n", s); }

static COLD_NOINLINE void note_window(printer *p, const json *r) {
    const json *before = json_get(r, "window.before");
    int64_t stop = 0, sent = 0;
    if (json_nullish(before)) return;
    bool cut = !p->sent_before.p;
    if (!cut) cut = parse_date(json_text(before), &stop) && parse_date(p->sent_before, &sent) && stop < sent;
    if (cut) note(p, FMT("Results stop at media published before %, where your plan's window ends.", day(before)));
}

static bool drops(sv arg) { return sv_is(arg, "--cursor") || sv_is(arg, "--key"); }

static COLD_NOINLINE void note_next_page(printer *p, const json *r) {
    const json *cursor = json_get(r, "next_cursor");
    if (!json_truthy(json_get(r, "has_more")) || !json_truthy(cursor)) return;
    PUT(&p->err, "more rows: arcmira");
    bool drop_next = false;
    for (char **a = p->argv; *a; a++) {
        sv arg = sv_c(*a);
        bool drop = drop_next || drops(arg) || sv_starts(arg, "--cursor=") || sv_starts(arg, "--key=");
        drop_next = drops(arg);
        if (drop) continue;
        put_c(&p->err, ' ');
        js_has_space(arg) ? put_json_string(&p->err, arg) : put(&p->err, arg);
    }
    TPL(&p->err, " --cursor %\n", json_text(cursor));
}

int print_search(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "chunks", "No hits in the index.");
    if (!rows) return 1;
    EACH(c, rows) {
        const json *sponsored = json_get(c, "sponsored");
        bool tag = p->only_sponsored || (sponsored && sponsored->type == J_TRUE);
        TPL(&p->out, "%  %%  %  %\n  %\n", num_fixed3(json_num(json_get(c, "score"))), when_s(tag, "[SPONSORED]  "),
            either(json_get(c, "channel_name"), json_get(c, "channel_id"), SV("-")), day_at(c, "published_at"),
            text(c, "watch_url"), text(c, "text"));
    }
    note_window(p, r);
    if (json_truthy(json_get(r, "access"))) note(p, text(r, "access.message"));
    const json *missing = json_get(r, "search_index.missing_before");
    if (sv_is(text(r, "search_index.state"), "catching_up") && json_truthy(missing))
        note(p, FMT("Transcripts published before % are still being added to search.", json_text(missing)));
    return 0;
}

static COLD_NOINLINE sv entity_line(const json *row) {
    return FMT("%  %  %%", text(row, "id"), text(row, "type"), text(row, "name"),
               prefixed_at(row, "youtube_channel_id", "  "));
}

int print_resolve(printer *p, const json *r) {
    const json *best = json_get(r, "best"), *suggested = json_get(r, "suggested"), *ask = json_get(r, "ask");
    if (json_truthy(best)) {
        TPL(&p->out, "%%\n", entity_line(best), prefixed_at(best, "page", "  "));
    } else if (json_truthy(suggested)) {
        TPL(&p->out,
            "%%\nAssumed: % (%), because %. Say so when you use it, or pass --context to be sure.\n",
            entity_line(suggested), prefixed_at(suggested, "page", "  "), text(suggested, "name"),
            text(suggested, "type"), text(suggested, "evidence"));
    } else if (json_truthy(ask)) {
        TPL(&p->out, "%\n", text(ask, "question"));
        EACH(o, json_get(ask, "options")) TPL(&p->out, "  %  %\n", text(o, "id"), text(o, "label"));
        PUT(&p->out, "Pick one id, or pass --context with what you mean.\n");
        return 0;
    } else {
        PUT(&p->out, "No entity matches.\n");
        return 0;
    }
    if (json_truthy(ask)) return 0;
    const json *picked = json_get(best, "id");
    if (json_nullish(picked)) picked = json_get(suggested, "id");
    bool any = false;
    EACH(c, json_get(r, "candidates")) {
        if (c->type == J_NULL || json_same(json_get(c, "id"), picked)) continue;
        if (!any) PUT(&p->err, "Other matches:\n");
        any = true;
        TPL(&p->err, "  %\n", entity_line(c));
    }
    return 0;
}

static bool any_sponsored(const json *items) {
    EACH(i, items) {
        if (sv_is(text(i, "class"), "sponsored")) return true;
    }
    return false;
}

static COLD_NOINLINE sv media_channel(const json *media) {
    return either(json_get(media, "source_channel.name"), json_get(media, "channel_id"), SV("-"));
}
static COLD_NOINLINE sv media_title(const json *media) {
    return either(json_get(media, "title"), nullptr, text(media, "video_id"));
}

int print_mentions(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "mentions", "No mentions in the index.");
    if (!rows) return 1;
    EACH(m, rows) {
        const json *media = json_get(m, "media");
        TPL(&p->out, "%  %  %%  %\n", day_at(media, "published_at"),
            pad(clock_of(json_get(m, "start_seconds")), 7, true),
            when_s(any_sponsored(json_get(m, "recommendations.items")), "[SPONSORED]  "), media_channel(media),
            media_title(media));
    }
    note_window(p, r);
    note_next_page(p, r);
    return 0;
}

static COLD_NOINLINE sv percent_change(const json *v) {
    return json_nullish(v) ? SV("n/a") : FMT("%%%", when_s(json_num(v) > 0, "+"), json_text(v), SV("%"));
}
static COLD_NOINLINE sv absolute_change(const json *v) {
    return json_nullish(v) ? SV("") : FMT(" (%%)", when_s(json_num(v) > 0, "+"), json_text(v));
}

// Adds "name=value", two spaces after the previous part.
static COLD_NOINLINE void add_part(buf *b, const json *volume, const char *name) {
    const json *v = json_get(volume, name);
    if (json_nullish(v)) return;
    TPL(b, "%%=%", when_s(b->n > 0, "  "), sv_c(name), json_text(v));
}
static COLD_NOINLINE void add_delta(buf *b, const char *label, const json *pct, const json *absolute) {
    TPL(b, "%%=%%", when_s(b->n > 0, "  "), sv_c(label), percent_change(pct), absolute_change(absolute));
}

int print_momentum(printer *p, const json *r) {
    EACH(m, json_get(r, "momentum")) {
        const json *v = json_get(m, "volume");
        buf parts = {};
        if (json_num(json_get(m, "window.days")) != 30 && !json_nullish(json_get(v, "mentions_window"))) {
            add_part(&parts, v, "mentions_window");
            add_part(&parts, v, "mentions_prior_window");
            add_delta(&parts, "delta_window", json_get(v, "delta_window_pct"), json_get(v, "delta_window_absolute"));
            add_part(&parts, v, "mentions_7d");
        } else {
            const json *pct = json_get(v, "delta_30d_pct"), *absolute = json_get(v, "delta_30d_absolute");
            add_part(&parts, v, "mentions_30d");
            add_part(&parts, v, "mentions_prior_30d");
            if (pct || absolute) add_delta(&parts, "delta_30d", pct, absolute);
            add_part(&parts, v, "mentions_7d");
            add_part(&parts, v, "mentions_90d");
        }
        add_part(&parts, v, "total");
        TPL(&p->out, "% (%): %  % days to %  %\n", text(m, "entity.name"), text(m, "entity.id"), text(m, "verdict"),
            text(m, "window.days"), day_at(m, "window.before"), buf_sv(&parts));
        int shown = 0;
        EACH(s, json_get(m, "top_shows")) {
            if (++shown > 5) break;
            TPL(&p->out, "  %  %\n", pad(text(s, "mentions"), 5, true),
                either(json_get(s, "channel_name"), nullptr, text(s, "channel_id")));
        }
        const json *paid = json_get(m, "paid_vs_organic");
        if (json_truthy(paid)) {
            TPL(&p->out, "  paid vs organic: ad reads %, endorsements %, organic %\n", text(paid, "ad_reads"),
                text(paid, "endorsements"), text(paid, "organic"));
        }
        if (json_truthy(json_get(m, "note"))) TPL(&p->out, "  note: %\n", text(m, "note"));
    }
    return 0;
}

int print_sponsors(printer *p, const json *r) {
    const json *channel = json_get(r, "channel");
    if (json_nullish(channel)) return fault(p, channel, "name");
    TPL(&p->out, "%: % of % sponsors\n", either(json_get(channel, "name"), nullptr, text(channel, "youtube_channel_id")),
        text(r, "meta.count"), text(r, "meta.total"));
    EACH(s, json_get(r, "sponsors")) {
        TPL(&p->out, "% ad reads  %  %  % to %\n", pad(text(s, "ad_reads"), 5, true), text(s, "entity.name"),
            text_or(s, "sponsor_status.status", ""), day_at(s, "first_seen"), day_at(s, "last_seen"));
    }
    const json *access = json_get(r, "access");
    if (json_truthy(access)) TPL(&p->err, "%%\n", text(access, "message"), prefixed_at(access, "unlock.url", "  "));
    return 0;
}

int print_recommendations(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "recommendations", "No recommendations in the index.");
    if (!rows) return 1;
    EACH(x, rows) {
        const json *media = json_get(x, "media"), *quote = json_get(x, "verbatim_quote");
        TPL(&p->out, "%  %  %  %%\n", day_at(media, "published_at"), pad(text(x, "class"), 9, false),
            media_channel(media), media_title(media), prefixed_at(x, "promo_code", "  code "));
        if (json_truthy(quote)) TPL(&p->out, "  \"%\"\n", json_text(quote));
    }
    note_window(p, r);
    note_next_page(p, r);
    return 0;
}

int print_episodes(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "episodes", "Nothing indexed for this channel.");
    if (!rows) return 1;
    if (!rows->len) return 0;
    const json *age = json_get(r, "index_age_days");
    EACH(e, rows) {
        TPL(&p->out, "%  %  %  %\n", day_at(e, "published_at"), text(e, "video_id"),
            pad(clock_of(json_get(e, "duration_seconds")), 7, true), text_or(e, "title", ""));
    }
    TPL(&p->err, "indexed through %%\n", day_at(r, "indexed_through"),
        json_nullish(age) ? SV("") : FMT(" (% days ago)", json_text(age)));
    note_next_page(p, r);
    return 0;
}

static bool is_ready(const json *r) { return sv_is(text(r, "state"), "ready"); }

static COLD_NOINLINE sv speaker_label(const json *speakers, const json *id) {
    if (json_nullish(id)) return SV("");
    const json *name = nullptr;
    EACH(s, speakers) {
        if (json_same(json_get(s, "id"), id)) name = json_get(s, "name");
    }
    return FMT("%: ", either(name, nullptr, FMT("Speaker %", json_text(id))));
}

int print_transcript(printer *p, const json *r) {
    if (!is_ready(r)) return 0;
    const json *speakers = json_get(r, "speakers"), *title = json_get(r, "video.title");
    EACH(line, json_get(r, "lines")) {
        TPL(&p->out, "[%] %%\n", clock_of(json_get(line, "start")), speaker_label(speakers, json_get(line, "speaker")),
            text(line, "text"));
    }
    EACH(para, json_get(r, "paragraphs")) {
        TPL(&p->out, "%%\n\n", speaker_label(speakers, json_get(para, "speaker")), text(para, "text"));
    }
    TPL(&p->err, "%  %  %  % credits\n", json_truthy(title) ? json_text(title) : text(r, "video.id"),
        text(r, "quality"), text(r, "language"), num_locale(json_num(json_get(r, "rows_billed")) * CREDITS_PER_ROW));
    return 0;
}

int exit_transcript(printer *p, const json *r) {
    if (is_ready(r)) return 0;
    if (sv_is(text(r, "state"), "failed")) {
        sv status = text(r, "last_attempt.status"), error = text(r, "last_attempt.error");
        if (error.n && error.p[error.n - 1] == '.') error.n--;
        note(p, FMT("The last Arcmira transcription of % % (%). %", text(r, "video_id"),
                    sv_is(status, "failed") ? SV("failed") : SV("was refunded"), error,
                    sv_is(status, "refund_pending")
                        ? SV("Its refund is still settling; try again later.")
                        : SV("Run it again with --retry to transcribe it again, which uses credits again.")));
        return 1;
    }
    const json *job = json_get(r, "job"), *eta = json_get(job, "eta_seconds");
    if (json_nullish(job)) return fault(p, job, "eta_seconds");
    sv left = SV("");
    if (!json_nullish(eta)) {
        double minutes = floor(json_num(eta) / 60 + 0.5);
        left = FMT(", about % min left", num_sv(minutes > 1 ? minutes : 1));
    }
    note(p, FMT("Arcmira transcript for % is still %%. Run the same command again later; it reads this job and never "
                "uses credits twice.",
                text(r, "video_id"), text(job, "status"), left));
    return EXIT_PENDING;
}

int print_json_result(printer *p, const json *r) {
    put_json_pretty(&p->out, r);
    put_c(&p->out, '\n');
    return 0;
}

int print_occurrences(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "rows", "No rows.");
    if (!rows) return 1;
    if (!rows->len) return 0;
    const json *shared = json_get(r, "shared");
    EACH(row, rows) {
        TPL(&p->out, "% episodes  % times  %  %%\n", pad(text(row, "count"), 5, true),
            pad(text(row, "occurrences"), 6, true), pad(text(row, "type"), 12, false), text(row, "name"),
            prefixed_at(row, "channel_name", "  on "));
    }
    if (shared && shared->len) PUT(&p->out, "shared across channels:\n");
    EACH(s, shared) {
        TPL(&p->out, "  % channels  %  %\n", text(s, "channel_count"), pad(text(s, "type"), 12, false), text(s, "name"));
    }
    return 0;
}

static COLD_NOINLINE sv account_line(const json *r) {
    const json *account = json_get(r, "account");
    return FMT("account % (%, %)", either(json_get(account, "name"), nullptr, text(account, "id")),
               text(account, "kind"), text(r, "role"));
}

static COLD_NOINLINE sv grouped(const json *v, const char *path) { return num_locale(json_num(json_get(v, path))); }

static COLD_NOINLINE sv usage_line(const json *r) {
    const json *credits = json_get(r, "usage.credits"), *resets = json_get(r, "period_resets_at");
    if (!json_truthy(credits)) {
        return FMT("rows used % of %%", text(r, "usage.rows_used"), text(r, "usage.monthly_rows"),
                   json_truthy(resets) ? FMT(", resets %", day(resets)) : SV(""));
    }
    const json *total = json_get(credits, "plan.credits"), *cap = json_get(credits, "on_demand.cap_credits");
    bool has_total = !json_nullish(total);
    buf b = {};
    put(&b, grouped(credits, "plan.used"));
    if (has_total) TPL(&b, " of %", num_locale(json_num(total)));
    PUT(&b, " plan credits used, on-demand ");
    if (json_truthy(json_get(credits, "on_demand.enabled"))) {
        put(&b, grouped(credits, "on_demand.used"));
        if (!json_nullish(cap)) TPL(&b, " of %", num_locale(json_num(cap)));
    } else {
        PUT(&b, "off");
    }
    if (!json_nullish(json_get(credits, "available"))) {
        TPL(&b, ", % available", grouped(credits, "available"));
        if (has_total && json_truthy(json_get(credits, "granted"))) {
            double left = json_num(total) - json_num(json_get(credits, "plan.used"));
            TPL(&b, " (% plan, % granted)", num_locale(left > 0 ? left : 0), grouped(credits, "granted"));
        }
    }
    TPL(&b, ", resets %", day_at(credits, "plan.resets_at"));
    return buf_sv(&b);
}

int print_status(printer *p, const json *r) {
    const json *channel = json_get(r, "channel");
    if (json_truthy(channel)) {
        TPL(&p->out, "%: % searchable videos, indexed through %\n", text(channel, "youtube_channel_id"),
            text(channel, "searchable_videos"), day_at(channel, "indexed_through"));
        note(p, text(r, "note"));
        return 0;
    }
    if (json_nullish(json_get(r, "account"))) return fault(p, json_get(r, "account"), "name");
    TPL(&p->out, "%  plan %  %  scopes %  key from %\n", account_line(r), text(r, "tier"), usage_line(r),
        text(r, "scopes"), p->key_source);
    return 0;
}

int print_whoami(printer *p, const json *r) {
    if (json_nullish(json_get(r, "account"))) return fault(p, json_get(r, "account"), "name");
    const json *label = json_get(r, "key_label");
    TPL(&p->out, "%  plan %  scopes %  rate limit % a minute\n%\n", account_line(r), text(r, "tier"), text(r, "scopes"),
        text(r, "rate_limit"), usage_line(r));
    TPL(&p->out, "%%%%  from %\n", sv_is(text(r, "credential_kind"), "oauth") ? SV("oauth token") : SV("key"),
        json_truthy(label) ? FMT(" \"%\"", json_text(label)) : SV(""), prefixed_at(r, "key_id", " "),
        prefixed_at(r, "email_masked", "  as "), p->key_source);
    return 0;
}

static COLD_NOINLINE sv paused(const json *v) { return when_s(json_truthy(json_get(v, "paused")), "  paused"); }

int print_monitors(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "monitors",
                                 "No monitors. Create one: arcmira monitors create \"Fintech\" --frequency daily");
    if (!rows) return 1;
    EACH(m, rows) {
        TPL(&p->out, "%  %  %  % trackers  % alerts this month%\n", text(m, "id"), text(m, "name"),
            text_or(m, "notify_frequency", "-"), text(m, "tracker_count"), text(m, "alerts_this_month"), paused(m));
    }
    return 0;
}

int print_monitor(printer *p, const json *r) {
    const json *m = json_get(r, "monitor"), *secret = json_get(m, "webhook_secret");
    if (json_nullish(m)) return fault(p, m, "id");
    TPL(&p->out, "%  %  %  % trackers%\n", text(m, "id"), text(m, "name"), text_or(m, "notify_frequency", "-"),
        text(m, "tracker_count"), paused(m));
    if (json_truthy(secret)) TPL(&p->out, "webhook secret (shown once): %\n", json_text(secret));
    note(p, text(r, "message"));
    return 0;
}

static COLD_NOINLINE int tracker_rows(printer *p, const json *r, const char *when_empty) {
    const json *rows = need_rows(p, r, "trackers", when_empty);
    if (!rows) return 1;
    EACH(t, rows) {
        TPL(&p->out, "%  %  %%%\n", text(t, "id"), pad(text(t, "entity_type"), 12, false), text(t, "entity_name"),
            prefixed_at(t, "monitor_id", "  monitor "), paused(t));
    }
    return 0;
}

int print_trackers(printer *p, const json *r) {
    return tracker_rows(p, r, "No trackers. Follow a name in a monitor: arcmira follow Ramp --type org --monitor <monitor-id>");
}
int print_monitor_trackers(printer *p, const json *r) {
    return tracker_rows(p, r, "This monitor follows nothing yet. Add entities: arcmira monitors add <monitor-id> ent_14");
}

int print_followed(printer *p, const json *r) {
    const json *rows = json_get(r, "results");
    if (!rows || rows->type != J_ARR) return put_err_s(&p->err, p->json, "r.results is not iterable");
    EACH(x, rows) {
        const json *other = json_get(x, "current_monitor_id");
        TPL(&p->out, "%  %  ", either(json_get(x, "entity_id"), nullptr, text(x, "name")),
            text_or(x, "tracker_id", "-"));
        if (json_truthy(json_get(x, "attached"))) {
            put_s(&p->out, json_truthy(json_get(x, "created")) ? "followed" : "attached");
        } else {
            TPL(&p->out, "not added: %%", text_or(x, "reason", "unknown"),
                json_truthy(other) ? FMT(" (monitor %)", json_text(other)) : SV(""));
        }
        put_c(&p->out, '\n');
    }
    return 0;
}

int exit_followed(printer *p, const json *r) {
    const json *rows = json_get(r, "results");
    if (json_nullish(rows)) return fault(p, rows, "every");
    EACH(x, rows) {
        if (!json_truthy(json_get(x, "attached"))) return 1;
    }
    return 0;
}

int print_attached(printer *p, const json *r) {
    TPL(&p->out, "% attached to %. %\n", text(r, "attached_count"), text(r, "monitor_id"), text(r, "message"));
    return 0;
}

int print_slack(printer *p, const json *r) {
    const json *rows = need_rows(p, r, "integrations",
                                 "No Slack workspace connected. Connect one at https://arcmira.com/dashboard");
    if (!rows) return 1;
    EACH(i, rows) {
        TPL(&p->out, "%  %\n", text(i, "id"), text(i, "team_name"));
        EACH(c, json_get(i, "channels")) {
            bool is_default = json_same(json_get(c, "id"), json_get(i, "default_channel_id"));
            TPL(&p->out, "  %  %%\n", text(c, "id"), text_or(c, "name", ""), when_s(is_default, "  (default)"));
        }
    }
    return 0;
}

int print_feedback(printer *p, const json *r) {
    const json *category = json_get(r, "query.category");
    bool named = category && category->type == J_STR;
    sv id = text(r, "feedback_id");
    TPL(&p->out, "Logged %%. Read status: arcmira api GET /v1/feedback/%\n", id,
        named ? FMT(" (%)", json_text(category)) : SV(""), id);
    return 0;
}
