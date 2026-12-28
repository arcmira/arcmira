// The commands: their options, the request each one makes, and the printer for its answer.
#include <time.h>

#include "cli.h"
#include "format.h"
#include "json.h"
#include "num.h"
#include "parse.h"
#include "request.h"
#include "sidx.h"

// ---- query strings

static COLD_NOINLINE void add_param(buf *query, const char *key, sv value) {
    buf raw = {};
    put_component(&raw, value);
    TPL(query, "%%=", query->n ? SV("&") : SV("?"), sv_c(key));
    put_escaped(query, buf_sv(&raw), "'");
}

// Add every option that is simply a parameter. A repeatable one becomes a comma-separated list.
static COLD_NOINLINE void add_options(const cli *c, buf *query) {
    for (const option *o = c->cmd->options; o && o->name; o++) {
        const given *last = o->param ? cli_last(c, o->name) : nullptr;
        if (!last) continue;
        if (o->flags & OPT_BOOL) { // the parameter spells out its value
            sv param = sv_c(o->param);
            TPL(query, "%%", query->n ? SV("&") : SV("?"), param);
        } else if (o->flags & OPT_MULTI) {
            buf list = {};
            for (size_t i = 0, n = 0; i < c->option_count; i++) {
                if (c->options[i].spec != o) continue;
                if (n++) put_c(&list, ',');
                put(&list, c->options[i].value);
            }
            if (list.n) add_param(query, o->param, buf_sv(&list));
        } else {
            bool number = o->hi || (o->flags & OPT_SECONDS);
            add_param(query, o->param, number ? num_sv(num_from_js(last->value)) : cli_canonical(o, last->value));
        }
    }
}

static COLD_NOINLINE sv escaped(sv s) {
    buf b = {};
    put_component(&b, s);
    return buf_sv(&b);
}

// ---- requests through the SDK's rules

// The parsed body, as the SDK hands it over; null for an empty one.
static COLD_NOINLINE json *sdk_body(const http_response *res) {
    sv body = utf8_clean(res->body);
    if (!body.n) return nullptr;
    json *doc = json_parse(body);
    if (doc) return doc;
    doc = json_new(J_OBJ);
    json *error = json_new(J_OBJ);
    json_set_c(doc, "ok", json_new(J_FALSE));
    json_set_c(doc, "error", error);
    json_set_c(error, "reason", json_str_c("non-json"));
    json_set_c(error, "statusCode", json_number(res->status));
    json_set_c(error, "rawBody", json_str(body));
    return doc;
}

static COLD_NOINLINE int show(cli *c, const json *doc, print_fn *print, print_fn *exit_code) {
    const given *kind = cli_last(c, "kind");
    printer p = {
        .out = c->out,
        .err = c->err,
        .sent_before = cli_value(c, "before"),
        .only_sponsored = kind && cli_count(c, "kind") == 1 && sv_is(kind->value, "sponsored"),
        .key_source = c->key_source,
        .argv = c->argv,
        .json = c->json,
    };
    int code = 0;
    if (!c->json) code = print(&p, doc);
    else if (doc) print_json_result(&p, doc);
    else PUT(&p.out, "undefined\n");
    if (!code && exit_code) code = exit_code(&p, doc);
    c->out = p.out;
    c->err = p.err;
    return code;
}

static COLD_NOINLINE int get(cli *c, sv route, print_fn *print, print_fn *exit_code) {
    call *k = NEW(call);
    k->sdk = true;
    int code = call_init(c, k, SV("GET"), route);
    if (!code) code = call_send(c, k);
    return code ? code : show(c, sdk_body(&k->res), print, exit_code);
}

static COLD_NOINLINE int mutate(cli *c, sv method, sv route, const json *body, print_fn *print, print_fn *exit_code) {
    call *k = NEW(call);
    k->sdk = true;
    int code = call_init(c, k, method, route);
    if (code) return code;
    buf out = {};
    put_json(&out, body);
    k->http.body = buf_sv(&out);
    k->http.has_body = true;
    http_hdr_s(&k->http, "content-type", "application/json");
    http_hdr(&k->http, "idempotency-key", new_idempotency_key());
    code = call_send(c, k);
    return code ? code : show(c, sdk_body(&k->res), print, exit_code);
}

// ---- reading

static int run_search(cli *c) {
    buf q = {};
    sv text = js_trim(cli_words(c));
    if (text.n) add_param(&q, "q", text);
    add_options(c, &q);
    return get(c, FMT("v1/search%", buf_sv(&q)), print_search, nullptr);
}

static int run_resolve(cli *c) {
    buf q = {};
    add_param(&q, "q", cli_words(c));
    add_options(c, &q);
    return get(c, FMT("v1/entities/resolve%", buf_sv(&q)), print_resolve, nullptr);
}

static int run_mentions(cli *c) {
    sv word = c->word_count ? c->words[0] : (sv){}, flag = cli_value(c, "entity");
    if (word.n && flag.n && !sv_eq(word, flag)) {
        return cli_usage(c, "invalid_option",
                         FMT("mentions got two different entities (\"%\" and \"%\")", word, flag), (sv){});
    }
    sv entity = word.p ? word : flag, appearance = cli_value(c, "appearance");
    if (!entity.n) {
        return cli_usage(c, "missing_entity", SV("mentions needs an ent_ id: arcmira mentions ent_14"),
                         SV("arcmira resolve <name>"));
    }
    bool own = cli_last(c, "is-appearance");
    if (appearance.n && own) return cli_err(c, "invalid_option", "use either --appearance or --is-appearance, not both");
    buf q = {};
    add_param(&q, "entity_id", entity);
    if (own || sv_is(appearance, "appearances")) add_param(&q, "is_appearance", SV("true"));
    else if (sv_is(appearance, "mentions")) add_param(&q, "is_appearance", SV("false"));
    if (sv_is(cli_value(c, "details"), "full")) add_param(&q, "details", SV("full"));
    add_options(c, &q);
    return get(c, FMT("v1/mentions%", buf_sv(&q)), print_mentions, nullptr);
}

static int run_momentum(cli *c) {
    if (c->word_count > 4) return cli_err(c, "too_many_entities", "momentum takes one to four entities");
    buf q = {};
    add_options(c, &q);
    json *all = json_new(J_OBJ), *list = json_new(J_ARR);
    json_set_c(all, "momentum", list);
    for (size_t i = 0; i < c->word_count; i++) {
        call *k = NEW(call);
        k->sdk = true;
        int code = call_init(c, k, SV("GET"), FMT("v1/entities/%/momentum%", c->words[i], buf_sv(&q)));
        if (!code) code = call_send(c, k);
        if (code) return code;
        json *one = sdk_body(&k->res);
        json_push(list, one ? one : json_new(J_NULL));
    }
    return show(c, all, print_momentum, nullptr);
}

static int run_channel(cli *c, const char *leaf, print_fn *print) {
    buf q = {};
    add_options(c, &q);
    return get(c, FMT("v1/channels/%/%%", c->words[0], sv_c(leaf), buf_sv(&q)), print, nullptr);
}
static int run_sponsors(cli *c) { return run_channel(c, "sponsors", print_sponsors); }
static int run_episodes(cli *c) { return run_channel(c, "videos", print_episodes); }

static int run_recommendations(cli *c) {
    buf q = {};
    add_param(&q, "entity_id", c->words[0]);
    sv kind = cli_value(c, "kind");
    if (kind.n && !sv_is(kind, "all")) add_param(&q, "class", kind);
    add_options(c, &q);
    return get(c, FMT("v1/recommendations%", buf_sv(&q)), print_recommendations, nullptr);
}

static COLD_NOINLINE int bad_video(cli *c, const char *fmt, sv given) { return cli_usage(c, "invalid_video", FMT(fmt, given), (sv){}); }

static int run_transcript(cli *c) {
    sv id;
    if (!video_id_from(c->words[0], &id)) return bad_video(c, "\"%\" is not a YouTube video id or URL", c->words[0]);
    buf q = {};
    add_options(c, &q);
    return get(c, FMT("v1/transcripts/%%", id, buf_sv(&q)), print_transcript, exit_transcript);
}

static int run_quote(cli *c) {
    sv id;
    if (!video_id_from(c->words[0], &id)) return bad_video(c, "\"%\" is not a YouTube video id or URL", c->words[0]);
    return get(c, FMT("v1/transcripts/%/quote", id), print_json_result, nullptr);
}

static int run_occurrences(cli *c) {
    if (!cli_last(c, "channel") && !cli_last(c, "entity") && !cli_last(c, "video"))
        return cli_err(c, "missing_scope", "occurrences needs at least one --channel, --entity or --video");
    for (size_t i = 0; i < c->option_count; i++) {
        const given *g = &c->options[i];
        if (strcmp(g->spec->name, "video") == 0 && !is_video_id(g->value))
            return bad_video(c, "\"%\" is not an 11-character YouTube video id", g->value);
    }
    buf q = {};
    add_options(c, &q);
    return get(c, FMT("v1/mentions/counts%", buf_sv(&q)), print_occurrences, nullptr);
}

static int run_status(cli *c) {
    bool channel = c->word_count && c->words[0].n;
    return get(c, channel ? FMT("v1/channels/%/coverage", c->words[0]) : SV("v1/me"), print_status, nullptr);
}

static COLD_NOINLINE sv mask_key(sv key) {
    if (js_length(key) < 16) return SV("****");
    size_t i = 0, p = 0;
    while (i < key.n && ((key.p[i] >= 'a' && key.p[i] <= 'z') || (key.p[i] >= 'A' && key.p[i] <= 'Z'))) i++;
    if (i > 0 && i < key.n && key.p[i] == '_') {
        size_t j = ++i;
        while (j < key.n && ((key.p[j] >= 'a' && key.p[j] <= 'z') || (key.p[j] >= 'A' && key.p[j] <= 'Z'))) j++;
        if (j > i && j < key.n && key.p[j] == '_') p = j + 1;
    }
    sv tail = key.n >= 4 ? sv_from(key, key.n - 4) : key;
    return FMT("%...%", sv_head(key, p), tail);
}

static int run_auth_token(cli *c) {
    bool reveal = cli_last(c, "reveal") != nullptr;
    sv shown = reveal ? c->key : mask_key(c->key);
    if (c->json) {
        json *doc = json_new(J_OBJ);
        json_set_c(doc, "key", json_str(shown));
        json_set_c(doc, "source", json_str(c->key_source));
        put_json_pretty(&c->out, doc);
        put_c(&c->out, '\n');
    } else if (reveal) {
        TPL(&c->out, "%\n", shown);
    } else {
        TPL(&c->out, "%  from %\n", shown, c->key_source);
    }
    return 0;
}

static const struct {
    const char *task;
    const char *steps[3];
} WORKED_EXAMPLES[] = {
    {"Has a show mentioned a company? Resolve both names, check the rows, then filter by the ids.",
     {"arcmira resolve Ramp                      # ent_14  organization  Ramp",
      "arcmira resolve TBPN --type channel        # UC-DRzaGnL_vtBUpCFH5M0tg",
      "arcmira mentions --entity ent_14 --channel UC-DRzaGnL_vtBUpCFH5M0tg --after 2026-09-01"}},
    {"Who talks about a topic, on which shows, and when.",
     {"arcmira search \"agent payments\" --after 2026-09-01 --limit 5",
      "arcmira search \"stablecoins\" --channel UC-DRzaGnL_vtBUpCFH5M0tg --json | jq -r '.chunks[].watch_url'",
      nullptr}},
    {"Who sponsors a show, and who recommends a product for free.",
     {"arcmira sponsors UC-DRzaGnL_vtBUpCFH5M0tg --status active",
      "arcmira recommendations ent_14 --kind organic --limit 20", nullptr}},
    {"Is a company getting more airtime than a rival.",
     {"arcmira resolve Brex                      # ent_258320  organization  brex",
      "arcmira momentum ent_14 ent_258320", nullptr}},
    {"Get alerts when a name comes up, before or after it is indexed.",
     {"arcmira monitors create \"Fintech\" --frequency daily",
      "arcmira follow Ramp --type org --monitor <monitor-id>", "arcmira monitors add <monitor-id> ent_258320"}},
    {"Read one video.",
     {"arcmira transcript https://www.youtube.com/watch?v=CusJwCsDHHM --start 0 --end 300",
      "arcmira transcript CusJwCsDHHM --json | jq -r '.lines[].text'", nullptr}},
    {"Check coverage before you cite a channel.",
     {"arcmira status UC-DRzaGnL_vtBUpCFH5M0tg", "arcmira episodes UC-DRzaGnL_vtBUpCFH5M0tg --limit 5", nullptr}},
    {"Any endpoint the commands do not cover.",
     {"arcmira schema monitors", "arcmira api GET /v1/monitors/<monitor-id>/alerts -F limit=50", nullptr}},
};

static int run_examples(cli *c) {
    size_t count = sizeof WORKED_EXAMPLES / sizeof WORKED_EXAMPLES[0];
    if (c->json) {
        json *doc = json_new(J_OBJ), *list = json_new(J_ARR);
        for (size_t i = 0; i < count; i++) {
            json *item = json_new(J_OBJ), *steps = json_new(J_ARR);
            json_set_c(item, "task", json_str_c(WORKED_EXAMPLES[i].task));
            for (size_t j = 0; j < 3 && WORKED_EXAMPLES[i].steps[j]; j++)
                json_push(steps, json_str_c(WORKED_EXAMPLES[i].steps[j]));
            json_set_c(item, "steps", steps);
            json_push(list, item);
        }
        json_set_c(doc, "examples", list);
        put_json_pretty(&c->out, doc);
        put_c(&c->out, '\n');
        return 0;
    }
    for (size_t i = 0; i < count; i++) {
        TPL(&c->out, "# %\n", sv_c(WORKED_EXAMPLES[i].task));
        for (size_t j = 0; j < 3 && WORKED_EXAMPLES[i].steps[j]; j++)
            TPL(&c->out, "%\n", sv_c(WORKED_EXAMPLES[i].steps[j]));
        put_c(&c->out, '\n');
    }
    PUT(&c->err, "Docs: https://arcmira.com/docs   Each command: arcmira <command> --help\n");
    return 0;
}

static int run_docs(cli *c) {
    if (c->word_count) {
        sv msg = SV("arcmira docs is not in the native build; run it with ARCMIRA_USE_NODE=1");
        if (c->json) {
            PUT(&c->err, "{\"error\":{\"type\":\"usage_error\",\"code\":\"not_in_native_build\",\"message\":");
            put_json_string(&c->err, msg);
            PUT(&c->err, "}}\n");
        } else {
            TPL(&c->err, "%\n", msg);
        }
        return 2;
    }
    if (c->json) {
        PUT(&c->out, "{\n  \"url\": \"https://arcmira.com/docs\"\n}\n");
    } else {
        PUT(&c->out, "https://arcmira.com/docs\nEvery page is also served as markdown: append .md to its address. "
                     "Search: arcmira docs <query>\n");
    }
    return 0;
}

static int run_whoami(cli *c) { return get(c, SV("v1/me"), print_whoami, nullptr); }
static int run_monitors_list(cli *c) { return get(c, SV("v1/monitors"), print_monitors, nullptr); }
static int run_trackers_list(cli *c) { return get(c, SV("v1/trackers"), print_trackers, nullptr); }
static int run_slack(cli *c) { return get(c, SV("v1/integrations/slack"), print_slack, nullptr); }
static int run_monitor_trackers(cli *c) {
    return get(c, FMT("v1/monitors/%/trackers", escaped(c->words[0])), print_monitor_trackers, nullptr);
}

// ---- changing the account

static COLD_NOINLINE void set_text(json *object, const char *key, sv value) {
    if (value.p) json_set(object, sv_c(key), json_str(value));
}

static COLD_NOINLINE void set_monitor_fields(const cli *c, json *body) {
    set_text(body, "notify_frequency", cli_value(c, "frequency"));
    json *emails = json_new(J_ARR);
    for (size_t i = 0; i < c->option_count; i++)
        if (strcmp(c->options[i].spec->name, "email") == 0) json_push(emails, json_str(c->options[i].value));
    if (emails->len) json_set_c(body, "notify_emails", emails);
    sv webhook = cli_value(c, "webhook-url"), slack = cli_value(c, "slack-channel");
    if (webhook.n) {
        json_set_c(body, "notify_webhook", json_new(J_TRUE));
        set_text(body, "webhook_url", webhook);
    }
    if (slack.n) {
        json_set_c(body, "notify_slack", json_new(J_TRUE));
        set_text(body, "slack_channel_id", slack);
        set_text(body, "slack_integration_id", cli_value(c, "slack-integration"));
    }
}

static int run_monitor_create(cli *c) {
    if (!cli_value(c, "frequency").n)
        return cli_err(c, "missing_frequency",
                       "monitors create needs --frequency: realtime (as it happens), hourly, daily or weekly (a digest)");
    json *body = json_new(J_OBJ);
    set_text(body, "name", cli_words(c));
    set_monitor_fields(c, body);
    return mutate(c, SV("POST"), SV("v1/monitors"), body, print_monitor, nullptr);
}

static int run_monitor_update(cli *c) {
    bool pause = cli_last(c, "pause"), resume = cli_last(c, "resume");
    if (pause && resume) return cli_err(c, "invalid_option", "pass --pause or --resume, not both");
    json *body = json_new(J_OBJ);
    set_text(body, "name", cli_value(c, "name"));
    set_monitor_fields(c, body);
    if (pause || resume) json_set_c(body, "paused", json_new(pause ? J_TRUE : J_FALSE));
    if (!body->len) return cli_err(c, "missing_field", "monitors update needs a field to change, like --pause");
    return mutate(c, SV("PATCH"), FMT("v1/monitors/%", escaped(c->words[0])), body, print_monitor, nullptr);
}

static int run_follow(cli *c) {
    sv type = cli_value(c, "type"), monitor = cli_value(c, "monitor"), name = cli_words(c);
    if (!type.n)
        return cli_err(c, "missing_type",
                       "trackers create needs --type: person, organization (or org), product, topic or channel");
    if (sv_is(type, "channel") && !is_channel_id(name)) {
        sv bare = sv_starts(name, "@") ? sv_from(name, 1) : name;
        return cli_usage(c, "id_required",
                         FMT("a channel follow takes a YouTube channel id (UC and 22 characters), got \"%\"", name),
                         FMT("arcmira resolve \"%\" --type channel", bare));
    }
    if (!monitor.n) {
        return cli_usage(c, "missing_monitor",
                         SV("trackers create needs --monitor: every tracker lives in a monitor, which sets how it alerts"),
                         SV("arcmira monitors list"));
    }
    int code = need_key(c);
    if (code) return code;
    json *body = json_new(J_OBJ), *names = json_new(J_ARR), *entry = json_new(J_OBJ);
    set_text(entry, "name", name);
    set_text(entry, "type", sv_is(type, "org") ? SV("organization") : type);
    json_push(names, entry);
    json_set_c(body, "names", names);
    set_text(body, "person_match_mode", cli_value(c, "person-match-mode"));
    return mutate(c, SV("POST"), FMT("v1/monitors/%/entities", escaped(monitor)), body, print_followed, exit_followed);
}

// `monitors add` and `monitors attach`: a monitor id, then 1 to 90 ids.
static int run_monitor_ids(cli *c, bool trackers) {
    sv name = sv_c(c->cmd->name);
    if (c->word_count < 2 || c->word_count > 91) {
        return cli_usage(c, "missing_argument",
                         FMT("% takes a monitor id and 1 to 90 % ids", name, trackers ? SV("tracker") : SV("entity")),
                         (sv){});
    }
    json *body = json_new(J_OBJ), *ids = json_new(J_ARR);
    for (size_t i = 1; i < c->word_count; i++) {
        sv id = c->words[i];
        if (trackers ? !is_tracker_id(id) : !is_entity_id(id)) {
            if (trackers) {
                return cli_usage(c, "id_required",
                                 FMT("monitors attach takes tracker ids like trk_..., got \"%\"", id),
                                 SV("arcmira trackers list"));
            }
            return cli_usage(c, "id_required", FMT("% takes an entity id like ent_14, got \"%\"", name, id),
                             FMT("arcmira resolve \"%\"", id));
        }
        bool repeated = false;
        for (size_t j = 1; j < i; j++) repeated |= sv_eq(c->words[j], id);
        if (!repeated) json_push(ids, json_str(id));
    }
    int code = need_key(c);
    if (code) return code;
    json_set(body, trackers ? SV("tracker_ids") : SV("entity_ids"), ids);
    if (!trackers) set_text(body, "person_match_mode", cli_value(c, "person-match-mode"));
    sv route = FMT("v1/monitors/%/%", escaped(c->words[0]), trackers ? SV("trackers") : SV("entities"));
    return mutate(c, SV("POST"), route, body, trackers ? print_attached : print_followed, nullptr);
}
static int run_monitor_add(cli *c) { return run_monitor_ids(c, false); }
static int run_monitor_attach(cli *c) { return run_monitor_ids(c, true); }

static int run_feedback(cli *c) {
    sv notes = js_trim(cli_words(c)), category = cli_value(c, "category"), call_id = cli_value(c, "mcp-call-id");
    if (js_length(notes) > 4000)
        return cli_err(c, "invalid_option", "feedback notes must be 4,000 characters or fewer");
    if (call_id.n && !is_mcp_call_id(call_id)) {
        return cli_usage(c, "invalid_option",
                         FMT("--mcp-call-id must be mcpc_ followed by 32 lowercase hex digits, got \"%\"", call_id),
                         (sv){});
    }
    int code = need_key(c);
    if (code) return code;
    json *body = json_new(J_OBJ);
    set_text(body, "type", SV("experience"));
    set_text(body, "category", category.p ? category : SV("other"));
    set_text(body, "notes", notes);
    set_text(body, "source_url", cli_value(c, "source-url"));
    set_text(body, "request_id", cli_value(c, "request-id"));
    set_text(body, "mcp_call_id", call_id);
    return mutate(c, SV("POST"), SV("v1/feedback"), body, print_feedback, nullptr);
}

// ---- arcmira api

static COLD_NOINLINE int unreadable(cli *c, const char *flag, sv path) {
    return cli_usage(c, "unreadable_file", FMT("%: cannot read %", sv_c(flag), path), (sv){});
}

// "-" and "@-" are standard input, "@path" is a file, anything else is itself.
static COLD_NOINLINE bool read_source(sv source, sv *out, sv *path) {
    *out = source;
    if (!sv_is(source, "-") && !sv_starts(source, "@")) return true;
    *path = source.p[0] == '@' ? sv_from(source, 1) : source;
    return read_file(*path, out);
}

// Split key=value. With `typed`, the value may be JSON's true, false, null or a number, or a file.
static int read_field(cli *c, sv field, bool typed, sv *key, json **value) {
    size_t eq = sv_find(field, '=');
    if (eq == field.n || eq == 0)
        return cli_usage(c, "invalid_field", FMT("% takes key=value, got \"%\"", typed ? SV("-F") : SV("-f"), field), (sv){});
    *key = sv_head(field, eq);
    sv raw = sv_from(field, eq + 1), path;
    *value = json_str(raw);
    if (!typed) return 0;
    if (sv_starts(raw, "@") && !read_source(raw, &(*value)->val, &path)) return unreadable(c, "-F", path);
    if (sv_is(raw, "true")) *value = json_new(J_TRUE);
    if (sv_is(raw, "false")) *value = json_new(J_FALSE);
    if (sv_is(raw, "null")) *value = json_new(J_NULL);
    size_t i = sv_starts(raw, "-"), whole = i;
    while (i < raw.n && is_digit(raw.p[i])) i++;
    bool number = i > whole;
    if (number && i + 1 < raw.n && raw.p[i] == '.' && is_digit(raw.p[i + 1]))
        for (i++; i < raw.n && is_digit(raw.p[i]);) i++;
    if (number && i == raw.n) *value = json_number(num_from_js(raw));
    return 0;
}

static bool is_list_key(sv key) { return key.n >= 2 && memcmp(key.p + key.n - 2, "[]", 2) == 0; }
static sv without_brackets(sv key) { return is_list_key(key) ? sv_head(key, key.n - 2) : key; }

static COLD_NOINLINE void add_form(buf *query, sv key, sv value) {
    if (query->n) put_c(query, '&');
    put_form(query, key);
    put_c(query, '=');
    put_form(query, value);
}

// Rewrite a query as URLSearchParams would, leaving out the parameter `except`.
static COLD_NOINLINE sv form_query(sv query, const char *except) {
    buf b = {};
    while (query.n) {
        sv pair = sv_head(query, sv_find(query, '&'));
        query = sv_from(query, pair.n + (pair.n < query.n));
        size_t eq = sv_find(pair, '=');
        sv key = percent_decode(sv_head(pair, eq), true);
        if (pair.n && !(except && sv_is(key, except)))
            add_form(&b, key, eq < pair.n ? percent_decode(sv_from(pair, eq + 1), true) : SV(""));
    }
    return buf_sv(&b);
}

typedef struct {
    call k;
    sv path, query; // escaped; the query has no question mark
} api_call;

// Send once. The answer is the parsed body, or a string when it is not JSON.
static COLD_NOINLINE int api_send(cli *c, api_call *a, json **answer) {
    call *k = &a->k;
    call_set_route(k, a->query.n ? FMT("%?%", a->path, a->query) : a->path);
    bool verbose = cli_last(c, "verbose");
    struct timespec start = {}, end = {};
    if (verbose) {
        TPL(&c->err, "> % %://%%%%\n", k->http.method, k->http.origin.scheme, k->http.origin.host,
            k->http.origin.port.n ? SV(":") : SV(""), k->http.origin.port, k->http.target);
        for (size_t i = 0; i < k->http.header_count; i++)
            if (sv_is(k->http.headers[i].name, "idempotency-key"))
                TPL(&c->err, "> idempotency-key: %\n", k->http.headers[i].value);
    }
    if (verbose) clock_gettime(CLOCK_MONOTONIC, &start);
    int code = call_send(c, k);
    if (code) return code;
    if (verbose) {
        clock_gettime(CLOCK_MONOTONIC, &end);
        int64_t ms = (end.tv_sec - start.tv_sec) * 1000 + (end.tv_nsec - start.tv_nsec) / 1'000'000;
        TPL(&c->err, "< %  request_id %  % ms\n", num_text((uint64_t)k->res.status),
            k->res.request_id.n ? k->res.request_id : SV("-"), num_text((uint64_t)ms));
    }
    sv body = utf8_clean(k->res.body);
    *answer = json_parse(body);
    if (!*answer) *answer = json_str(body);
    return 0;
}

static json *page_rows(json *page) {
    static const char *const keys[] = {"mentions", "recommendations", "alerts", "episodes", "requests"};
    json *found = nullptr;
    for (size_t i = 0; i < 5; i++) {
        json *rows = (json *)json_get(page, keys[i]);
        if (!rows || rows->type != J_ARR) continue;
        if (found) return nullptr;
        found = rows;
    }
    return found;
}

static COLD_NOINLINE int check_page(cli *c, json *page, json **rows) {
    if (page->type < J_ARR) return cli_err(c, "invalid_page", "Pagination requires a JSON object");
    *rows = page_rows(page);
    if (!*rows) return cli_err(c, "invalid_page", "Unknown or ambiguous pagination collection");
    const json *cursor = json_get(page, "next_cursor");
    if (!cursor || (cursor->type != J_NULL && cursor->type != J_STR))
        return cli_err(c, "invalid_page", "Pagination requires next_cursor");
    return 0;
}

static int follow_pages(cli *c, api_call *a, json *first) {
    json *rows, *seen = json_new(J_OBJ);
    int code = check_page(c, first, &rows);
    const json *cursor = json_get(first, "next_cursor");
    while (!code && cursor->type == J_STR) {
        size_t count = seen->len;
        json_set(seen, FMT("c%", cursor->val), json_new(J_NULL));
        if (seen->len == count) return cli_err(c, "invalid_page", "Pagination repeated a cursor");
        buf query = {};
        put(&query, form_query(a->query, "cursor"));
        add_form(&query, SV("cursor"), cursor->val);
        a->query = buf_sv(&query);
        json *page, *more;
        code = api_send(c, a, &page);
        if (!code) code = check_page(c, page, &more);
        if (code) return code;
        if (!sv_eq(more->key, rows->key))
            return cli_err(c, "invalid_page", "Pagination changed its collection");
        for (json *item = more->child, *next; item; item = next) {
            next = item->next;
            item->next = nullptr;
            json_push(rows, item);
        }
        cursor = json_get(page, "next_cursor");
    }
    if (code) return code;
    json_set_c(first, "has_more", json_new(J_FALSE));
    json_set_c(first, "next_cursor", json_new(J_NULL));
    return 0;
}

static int run_api(cli *c) {
    if (!c->word_count || c->word_count > 2)
        return cli_err(c, "missing_argument", "api takes a method and a path, like: arcmira api GET /v1/me");
    static const char methods[] = "GET, POST, PUT, PATCH, DELETE";
    sv given_method = c->word_count == 2 ? c->words[0] : SV("GET"), path = c->words[c->word_count - 1];
    buf upper = {};
    for (size_t i = 0; i < given_method.n; i++) {
        char ch = given_method.p[i];
        put_c(&upper, ch >= 'a' && ch <= 'z' ? (char)(ch - 32) : ch);
    }
    sv method = buf_sv(&upper), rest = SV(methods), item;
    bool known = false;
    while (next_item(&rest, &item)) known |= sv_eq(item, method);
    if (!known) {
        return cli_usage(c, "invalid_method", FMT("\"%\" is not a method; use %", given_method, SV(methods)),
                         cli_closest(method, SV(methods)));
    }
    size_t letters = 0;
    while (letters < path.n && to_lower(path.p[letters]) >= 'a' && to_lower(path.p[letters]) <= 'z') letters++;
    if (letters && letters < path.n && path.p[letters] == ':')
        return cli_err(c, "invalid_path", "pass a path like /v1/me, not a URL; the origin comes from --base-url");
    bool is_get = sv_is(method, "GET"), paginate = cli_last(c, "paginate");
    if (paginate && !is_get) return cli_err(c, "invalid_option", "--paginate works with GET only");

    const given *body_option = cli_last(c, "body");
    bool to_query = is_get || sv_is(method, "DELETE") || body_option;
    json *fields = json_new(J_OBJ);
    buf added = {};
    for (int typed = 0; typed < 2; typed++) {
        for (size_t i = 0; i < c->option_count; i++) {
            if (strcmp(c->options[i].spec->name, typed ? "field" : "raw-field") != 0) continue;
            sv key;
            json *value;
            int code = read_field(c, c->options[i].value, typed, &key, &value);
            if (code) return code;
            if (to_query) {
                add_form(&added, without_brackets(key), value->type == J_NULL ? SV("") : json_text(value));
            } else if (is_list_key(key)) {
                key = without_brackets(key);
                bool exists = false;
                for (json *m = fields->child; m && !exists; m = m->next)
                    if (sv_eq(m->key, key) && m->type == J_ARR) json_push(m, value), exists = true;
                if (exists) continue;
                json *list = json_new(J_ARR);
                json_push(list, value);
                json_set(fields, key, list);
            } else {
                json_set(fields, key, value);
            }
        }
    }

    api_call *a = NEW(api_call);
    http_request *req = &a->k.http;
    http_header *extra = arena_alloc(24 * sizeof *extra);
    size_t extra_count = 0;
    for (size_t i = 0; i < c->option_count; i++) {
        if (strcmp(c->options[i].spec->name, "header") != 0) continue;
        sv header = c->options[i].value;
        size_t colon = sv_find(header, ':');
        if (colon == header.n || colon == 0)
            return cli_usage(c, "invalid_header", FMT("-H takes \"Name: value\", got \"%\"", header), (sv){});
        if (extra_count == 24) return put_err_s(&c->err, c->json, "too many headers");
        extra[extra_count++] = (http_header){js_trim(sv_head(header, colon)), js_trim(sv_from(header, colon + 1))};
    }
    if (body_option) {
        sv from;
        if (!read_source(body_option->value, &req->body, &from)) return unreadable(c, "--body", from);
        req->has_body = true;
    } else if (!to_query && fields->len) {
        buf body = {};
        put_json(&body, fields);
        req->body = buf_sv(&body);
        req->has_body = true;
    }

    // Escaping the path would hide a line break from the transport's check, so refuse it here.
    if (has_line_break(path)) return put_err_s(&c->err, c->json, "invalid URL");
    while (path.n && path.p[0] == '/') path = sv_from(path, 1);
    path.n = sv_find(path, '#');
    sv route = sv_head(path, sv_find(path, '?'));
    sv query = route.n < path.n ? sv_from(path, route.n + 1) : (sv){};
    buf p = {}, q = {};
    if (!sv_is(route, "v1") && !sv_starts(route, "v1/")) PUT(&p, "v1/");
    put_escaped(&p, route, "\"<>`{}");
    if (added.n) {
        put(&q, form_query(query, nullptr));
        if (q.n) put_c(&q, '&');
        put(&q, buf_sv(&added));
    } else {
        put_escaped(&q, query, "\"<>'");
    }
    a->path = buf_sv(&p);
    a->query = buf_sv(&q);

    int code = call_init(c, &a->k, method, a->path);
    if (code) return code;
    if (is_get && req->has_body) return report_unreachable(c, SV("Request with GET/HEAD method cannot have body."));
    if (req->has_body) http_hdr_s(req, "content-type", "application/json");
    if (sv_is(method, "POST")) http_hdr(req, "idempotency-key", new_idempotency_key());
    for (size_t i = 0; i < extra_count; i++) http_set_header(req, extra[i].name, extra[i].value);

    json *answer;
    code = api_send(c, a, &answer);
    if (!code && paginate) code = follow_pages(c, a, answer);
    if (code) return code;
    if (c->json || answer->type != J_STR) {
        put_json_pretty(&c->out, answer);
        put_c(&c->out, '\n');
    } else if (answer->val.n) {
        TPL(&c->out, "%\n", json_text(answer));
    }
    return 0;
}

// ---- clip sidx: the segment index reader on its own, for tests and benchmarks

static int run_sidx(cli *c) {
    sv data, hex = cli_value(c, "hex"), file = cli_value(c, "file");
    if (file.p) {
        if (!read_file(file, &data)) return put_error(&c->err, false, FMT("cannot read sidx file: %", file));
    } else if (hex.p) {
        buf b = {};
        for (size_t i = 0; i + 1 < hex.n; i += 2) { // stops at the first bad pair, like Buffer.from
            int hi = hex_digit(hex.p[i]), lo = hex_digit(hex.p[i + 1]);
            if (hi < 0 || lo < 0) break;
            put_c(&b, (char)(hi << 4 | lo));
        }
        data = buf_sv(&b);
    } else {
        PUT(&c->err, "clip sidx needs --file <path> or --hex <bytes>\n");
        return 2;
    }
    sv start = cli_value(c, "start"), end = cli_value(c, "end");
    const char *error;
    if (cli_last(c, "bounds")) error = sidx_put_bounds(&c->out, data);
    else if (start.p && end.p) error = sidx_put_window(&c->out, data, num_from_js(start), num_from_js(end));
    else error = sidx_put_refs(&c->out, data);
    if (error) TPL(&c->err, "%\n", sv_c(error));
    return error ? 1 : 0;
}

// ---- the table

#define AFTER {.name = "after", .param = "after", .flags = OPT_DATE}
#define BEFORE {.name = "before", .param = "before", .flags = OPT_DATE}
#define LIMIT(max) {.name = "limit", .param = "limit", .letter = 'n', .lo = 1, .hi = (max)}
#define CURSOR {.name = "cursor", .param = "cursor"}
#define CHANNEL {.name = "channel", .param = "channel_id", .letter = 'c'}
#define CHANNELS {.name = "channel", .param = "channel_ids", .letter = 'c', .flags = OPT_MULTI}
#define ENTITIES {.name = "entity", .param = "entity_ids", .letter = 'e', .flags = OPT_MULTI}
#define FIELDS {.name = "fields", .param = "fields", .one_of = "full, compact"}
#define MATCH_MODE {.name = "person-match-mode", .one_of = "mentions, appearances, both"}
#define MONITOR_OPTIONS                                                                     \
    {.name = "frequency", .letter = 'f', .one_of = "realtime, hourly, daily, weekly"},      \
    {.name = "email", .flags = OPT_MULTI}, {.name = "webhook-url"}, {.name = "slack-integration"}, \
    {.name = "slack-channel"}
#define OPTIONS(...) ((const option[]){__VA_ARGS__, {}})

const command COMMANDS[] = {
    {"search", "[query] [--channel UC...] [--about ent_...] [--by ent_...] [--entity ent_...] [--kind "
               "sponsored|organic|mention] [--source S] [--fields full|compact] [--after DATE] [--before DATE] [--limit N]",
     OPTIONS(CHANNELS, ENTITIES, {.name = "about", .param = "about", .flags = OPT_MULTI},
             {.name = "by", .param = "by", .flags = OPT_MULTI},
             {.name = "kind", .param = "kind", .one_of = "sponsored, organic, mention", .flags = OPT_MULTI},
             {.name = "source", .param = "source", .one_of = "arcmira, creator_captions, third_party_quick",
              .alias = "arcmira_premium=arcmira"},
             FIELDS, AFTER, BEFORE, LIMIT(20)),
     run_search, .takes = TAKES_TEXT, .also = "402, 503"},
    {"resolve", "<name> [--type person|organization|product|topic|channel] [--context TEXT] [--limit N]",
     OPTIONS({.name = "type", .param = "type", .letter = 't', .one_of = "person, organization, product, topic, channel"},
             {.name = "context", .param = "context"}, LIMIT(15)),
     run_resolve, .takes = TAKES_TEXT},
    {"mentions", nullptr,
     OPTIONS({.name = "entity", .letter = 'e'}, CHANNEL, {.name = "q", .param = "q"},
             {.name = "sentiment", .param = "sentiment", .one_of = "positive, neutral, negative"},
             {.name = "appearance", .one_of = "mentions, appearances, both"},
             {.name = "is-appearance", .flags = OPT_BOOL}, {.name = "details", .one_of = "brief, full"}, AFTER, BEFORE,
             LIMIT(100), CURSOR),
     run_mentions, .takes = TAKES_OPTIONAL, .also = "402"},
    {"momentum", "<ent_...> [ent_... up to 4] [--days N]",
     OPTIONS({.name = "days", .param = "days", .lo = 7, .hi = 365}), run_momentum, .takes = TAKES_MANY, .also = "402"},
    {"sponsors", "<UC...> [--min-ad-reads N] [--status active|lapsed|ended|uncertain] [--limit N]",
     OPTIONS({.name = "min-ad-reads", .param = "min_ad_reads", .lo = 1, .hi = 100},
             {.name = "status", .param = "status", .one_of = "active, lapsed, ended, uncertain"}, LIMIT(200)),
     run_sponsors, .takes = TAKES_ONE, .also = "402"},
    {"recommendations", "<ent_...> [--kind sponsored|organic|mention|all] [--channel UC...] [--after DATE] [--before DATE] "
                        "[--limit N] [--cursor C]",
     OPTIONS({.name = "kind", .letter = 'k', .one_of = "sponsored, organic, mention, all"}, CHANNEL, AFTER, BEFORE,
             LIMIT(100), CURSOR),
     run_recommendations, .takes = TAKES_ONE, .also = "402"},
    {"episodes", "<UC...> [--after DATE] [--before DATE] [--limit N] [--cursor C]",
     OPTIONS(AFTER, BEFORE, LIMIT(25), CURSOR), run_episodes, .takes = TAKES_ONE},
    {"transcripts get", "<video-url-or-id> [--quality arcmira|youtube] [--retry] [--language de,en] [--paragraphs] "
                        "[--start S --end S] [--max-chars N] [--fields full|compact]",
     OPTIONS({.name = "quality", .param = "quality", .one_of = "arcmira, youtube",
              .alias = "premium=arcmira, captions=youtube"},
             {.name = "language", .param = "language", .letter = 'l'},
             {.name = "paragraphs", .param = "timestamps=false", .flags = OPT_BOOL},
             {.name = "start", .param = "start", .flags = OPT_SECONDS},
             {.name = "end", .param = "end", .flags = OPT_SECONDS},
             {.name = "max-chars", .param = "max_chars", .lo = 1000, .hi = 100'000}, FIELDS,
             {.name = "retry", .param = "retry=true", .flags = OPT_BOOL}),
     run_transcript, .takes = TAKES_ONE, .also = "402, 503"},
    {"transcripts quote", "<video-url-or-id>", nullptr, run_quote, .takes = TAKES_ONE},
    {"occurrences", nullptr,
     OPTIONS(CHANNELS, ENTITIES, {.name = "video", .param = "video_ids", .flags = OPT_MULTI},
             {.name = "type", .param = "entity_types", .letter = 't',
              .one_of = "person, organization, product, topic, channel", .flags = OPT_MULTI},
             {.name = "mode", .param = "mode", .one_of = "mentions, appearances, both"}, AFTER, BEFORE, LIMIT(40)),
     run_occurrences, .takes = TAKES_NONE, .also = "402"},
    {"status", nullptr, nullptr, run_status, .takes = TAKES_OPTIONAL},
    {"trackers create", "<exact name|UC...> --type person|organization|org|product|topic|channel --monitor ID "
                        "[--person-match-mode mentions|appearances|both]",
     OPTIONS({.name = "type", .letter = 't', .one_of = "person, organization, org, product, topic, channel"},
             {.name = "monitor", .letter = 'm'}, MATCH_MODE),
     run_follow, .takes = TAKES_TEXT, .key = KEY_LATE, .also = "409"},
    {"trackers list", nullptr, nullptr, run_trackers_list, .takes = TAKES_NONE},
    {"monitors list", nullptr, nullptr, run_monitors_list, .takes = TAKES_NONE},
    {"monitors create", "<name> --frequency realtime|hourly|daily|weekly [--email ADDRESS ...] [--webhook-url URL] "
                        "[--slack-integration ID --slack-channel ID]",
     OPTIONS(MONITOR_OPTIONS), run_monitor_create, .takes = TAKES_TEXT, .also = "409"},
    {"monitors update", "<monitor-id> [--name TEXT] [--frequency F] [--email ADDRESS ...] [--webhook-url URL] "
                        "[--slack-integration ID --slack-channel ID] [--pause|--resume]",
     OPTIONS({.name = "name"}, MONITOR_OPTIONS, {.name = "pause", .flags = OPT_BOOL},
             {.name = "resume", .flags = OPT_BOOL}),
     run_monitor_update, .takes = TAKES_ONE, .also = "409"},
    {"monitors trackers", "<monitor-id>", nullptr, run_monitor_trackers, .takes = TAKES_ONE},
    {"monitors add", "<monitor-id> <ent_...> [ent_... up to 90] [--person-match-mode mentions|appearances|both]",
     OPTIONS(MATCH_MODE), run_monitor_add, .takes = TAKES_MANY, .key = KEY_LATE, .also = "409"},
    {"monitors attach", "<monitor-id> <trk_...> [trk_... up to 90]", nullptr, run_monitor_attach, .takes = TAKES_MANY,
     .key = KEY_LATE, .also = "409"},
    {"integrations slack", nullptr, nullptr, run_slack, .takes = TAKES_NONE},
    {"whoami", nullptr, nullptr, run_whoami, .takes = TAKES_NONE},
    {"auth token", nullptr, OPTIONS({.name = "reveal", .flags = OPT_BOOL}), run_auth_token, .takes = TAKES_NONE},
    {"examples", nullptr, nullptr, run_examples, .takes = TAKES_NONE, .key = KEY_UNUSED},
    {"docs", nullptr, nullptr, run_docs, .takes = TAKES_ANY, .key = KEY_UNUSED},
    {"feedback", "<notes> [--category missing|wrong_entity|bad_data|slow|confusing|other] [--source-url URL] "
                 "[--request-id ID] [--mcp-call-id ID]",
     OPTIONS({.name = "category", .letter = 'c', .one_of = "wrong_entity, bad_data, missing, slow, confusing, other"},
             {.name = "source-url"}, {.name = "request-id"}, {.name = "mcp-call-id"}),
     run_feedback, .takes = TAKES_TEXT, .key = KEY_LATE, .also = "409"},
    {"api", nullptr,
     OPTIONS({.name = "raw-field", .letter = 'f', .flags = OPT_MULTI}, {.name = "field", .letter = 'F', .flags = OPT_MULTI},
             {.name = "header", .letter = 'H', .flags = OPT_MULTI}, {.name = "body"},
             {.name = "paginate", .flags = OPT_BOOL}, {.name = "verbose", .flags = OPT_BOOL}),
     run_api, .takes = TAKES_ANY, .key = KEY_OPTIONAL},
    {"clip sidx", nullptr,
     OPTIONS({.name = "file"}, {.name = "hex"}, {.name = "start"}, {.name = "end"}, {.name = "bounds", .flags = OPT_BOOL}),
     run_sidx, .takes = TAKES_ANY, .key = KEY_UNUSED},
    {},
};
