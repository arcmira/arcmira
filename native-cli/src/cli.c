#include "cli.h"

#include <math.h>
#include <stdlib.h>

#include "json.h"
#include "num.h"
#include "parse.h"
#include "request.h"
#include "text.h"

static const option GLOBALS[] = {
    {.name = "json", .flags = OPT_BOOL},
    {.name = "key"},
    {.name = "base-url"},
    {.name = "help", .letter = 'h', .flags = OPT_BOOL},
    {.name = "version", .letter = 'v', .flags = OPT_BOOL},
    {.name = "dry-run", .flags = OPT_BOOL | OPT_RESERVED},
    {.name = "force", .flags = OPT_BOOL | OPT_RESERVED},
    {.name = "yes", .letter = 'y', .flags = OPT_BOOL | OPT_RESERVED},
    {.name = "profile", .flags = OPT_RESERVED},
    {.name = "jq", .flags = OPT_RESERVED},
    {},
};

// Group, its subcommands in help order, and the alias of one of them.
static const struct {
    const char *name, *subcommands, *alias;
} GROUPS[] = {
    {"auth", "login, logout, status, token", nullptr},
    {"transcripts", "get, quote", "transcript is arcmira transcripts get"},
    {"trackers", "list, create", "follow is arcmira trackers create"},
    {"monitors", "list, create, update, trackers, add, attach", nullptr},
    {"integrations", "slack", nullptr},
    {},
};

static const char TOP_NAMES[] =
    "search, resolve, mentions, momentum, sponsors, recommendations, episodes, occurrences, status, login, logout, "
    "whoami, setup, skills, clip, feedback, examples, api, schema, docs, auth, transcripts, trackers, monitors, "
    "integrations, transcript, follow, keys";

bool next_item(sv *list, sv *item) {
    if (!list->n) return false;
    *item = sv_head(*list, sv_find(*list, ','));
    *list = sv_from(*list, item->n);
    if (list->n) *list = sv_from(*list, 2);
    return true;
}

static COLD_NOINLINE bool in_list(sv word, const char *list) {
    sv rest = sv_c(list), item;
    while (next_item(&rest, &item))
        if (sv_eq(word, item)) return true;
    return false;
}

static size_t edit_distance(sv a, sv b) {
    size_t *row = arena_alloc((b.n + 1) * sizeof *row);
    for (size_t j = 0; j <= b.n; j++) row[j] = j;
    for (size_t i = 1; i <= a.n; i++) {
        size_t diagonal = row[0];
        row[0] = i;
        for (size_t j = 1; j <= b.n; j++) {
            size_t best = diagonal + (a.p[i - 1] != b.p[j - 1]);
            diagonal = row[j];
            if (row[j] + 1 < best) best = row[j] + 1;
            if (row[j - 1] + 1 < best) best = row[j - 1] + 1;
            row[j] = best;
        }
    }
    return row[b.n];
}

sv cli_closest(sv input, sv candidates) {
    size_t length = js_length(input), limit = length / 3 > 2 ? length / 3 : 2;
    size_t best = SIZE_MAX;
    sv found = {}, item;
    if (input.n > 1000) return found; // nothing is close, and the search is quadratic
    while (next_item(&candidates, &item)) {
        size_t d = edit_distance(input, item);
        if (d < best) best = d, found = item;
    }
    return best <= limit ? found : (sv){};
}

const given *cli_last(const cli *c, const char *name) {
    for (size_t i = c->option_count; i-- > 0;)
        if (strcmp(c->options[i].spec->name, name) == 0) return &c->options[i];
    return nullptr;
}

sv cli_value(const cli *c, const char *name) {
    const given *g = cli_last(c, name);
    return g ? g->value : (sv){};
}

size_t cli_count(const cli *c, const char *name) {
    size_t n = 0;
    for (size_t i = 0; i < c->option_count; i++) n += strcmp(c->options[i].spec->name, name) == 0;
    return n;
}

sv cli_words(const cli *c) {
    buf b = {};
    for (size_t i = 0; i < c->word_count; i++) {
        if (i) put_c(&b, ' ');
        put(&b, c->words[i]);
    }
    return buf_sv(&b);
}

static COLD_NOINLINE void put_usage_json(cli *c, const char *code, sv message, sv hint) {
    TPL(&c->err, "{\"error\":{\"type\":\"usage_error\",\"code\":\"%\",\"message\":", sv_c(code));
    put_json_string(&c->err, message);
    if (hint.p) {
        PUT(&c->err, ",\"hint\":");
        put_json_string(&c->err, hint);
    }
    PUT(&c->err, "}}\n");
}

int cli_usage(cli *c, const char *code, sv message, sv hint) {
    sv more = c->cmd ? FMT("run: arcmira % --help", sv_c(c->cmd->name)) : SV("run: arcmira --help");
    if (hint.n) hint = FMT(sv_starts(hint, "arcmira") ? "try: %" : "did you mean %?", hint);
    if (c->json) put_usage_json(c, code, message, hint.n ? hint : more);
    else TPL(&c->err, "error: %\n%%%\n", message, hint, hint.n ? SV("\n") : SV(""), more);
    return 2;
}

int cli_err(cli *c, const char *code, const char *message) {
    return cli_usage(c, code, sv_c(message), (sv){});
}

static COLD_NOINLINE int one_line(cli *c, const char *code, sv message) {
    if (c->json) put_usage_json(c, code, message, (sv){});
    else TPL(&c->err, "%\n", message);
    return 2;
}

// ---- argv, with the rules of Node's util.parseArgs

static COLD_NOINLINE const option *option_named(const cli *c, sv name) {
    if (c->cmd)
        for (const option *o = c->cmd->options; o && o->name; o++)
            if (sv_is(name, o->name)) return o;
    for (const option *o = GLOBALS; o->name; o++)
        if (sv_is(name, o->name)) return o;
    return nullptr;
}

static COLD_NOINLINE const option *option_lettered(const cli *c, char letter) {
    for (const option *o = GLOBALS; o->name; o++)
        if (o->letter == letter) return o;
    if (c->cmd)
        for (const option *o = c->cmd->options; o && o->name; o++)
            if (o->letter == letter) return o;
    return nullptr;
}

static sv option_names(const cli *c) {
    buf b = {};
    for (const option *o = GLOBALS; o->name; o++) TPL(&b, "%%", b.n ? SV(", ") : SV(""), sv_c(o->name));
    if (c->cmd)
        for (const option *o = c->cmd->options; o && o->name; o++) TPL(&b, ", %", sv_c(o->name));
    return buf_sv(&b);
}

static COLD_NOINLINE sv option_label(const option *o) {
    return FMT("%--%", o->letter ? FMT("-%, ", ((sv){&o->letter, 1})) : SV(""), sv_c(o->name));
}

static COLD_NOINLINE int unknown_option(cli *c, sv raw) {
    sv bare = raw;
    while (bare.n && bare.p[0] == '-') bare = sv_from(bare, 1);
    sv close = cli_closest(bare, option_names(c));
    return cli_usage(c, "unknown_option", FMT("Unknown option '%'", raw), close.n ? FMT("--%", close) : (sv){});
}

static COLD_NOINLINE void add_option(cli *c, const option *o, sv value) { c->options[c->option_count++] = (given){o, value}; }

// A string option's value is the rest of its own argument or the next one.
static COLD_NOINLINE int take_value(cli *c, const option *o, sv raw, sv attached, char ***argv) {
    if (attached.p) return add_option(c, o, attached), 0;
    if (!**argv) return cli_usage(c, "invalid_option", FMT("Option '% <value>' argument missing", option_label(o)), (sv){});
    sv value = sv_c(*(*argv)++);
    if (value.n > 1 && value.p[0] == '-')
        return cli_usage(c, "invalid_option", FMT("Option '%' argument is ambiguous.", raw), (sv){});
    return add_option(c, o, value), 0;
}

// An id such as -9LFj6YOK2U looks like a group of short options. Returns the argument that is one.
static char **leading_dash_video(const cli *c) {
    if (!c->cmd || !sv_starts(sv_c(c->cmd->name), "transcripts ")) return nullptr;
    for (char **a = c->argv; *a; a++) {
        sv arg = sv_c(*a);
        if (sv_is(arg, "--")) return nullptr;
        if (sv_starts(arg, "--")) {
            sv body = sv_from(arg, 2), name = sv_head(body, sv_find(body, '='));
            const option *o = option_named(c, name);
            if (o) {
                if (name.n == body.n && !(o->flags & OPT_BOOL) && !*++a) return nullptr;
                continue;
            }
        }
        if (arg.n && arg.p[0] == '-' && is_video_id(arg)) return a;
        if (arg.n == 2 && arg.p[0] == '-') {
            const option *o = option_lettered(c, arg.p[1]);
            if (o && !(o->flags & OPT_BOOL) && !*++a) return nullptr;
        }
    }
    return nullptr;
}

static int parse_args(cli *c) {
    char **video = leading_dash_video(c);
    for (char **argv = c->argv; *argv;) {
        bool is_video = argv == video;
        sv arg = sv_c(*argv++);
        if (is_video || arg.n < 2 || arg.p[0] != '-') {
            c->words[c->word_count++] = arg;
            continue;
        }
        if (sv_is(arg, "--")) {
            while (*argv) c->words[c->word_count++] = sv_c(*argv++);
            break;
        }
        if (arg.p[1] == '-') {
            size_t eq = arg.n > 3 ? 3 + sv_find(sv_from(arg, 3), '=') : arg.n;
            sv raw = sv_head(arg, eq), value = eq < arg.n ? sv_from(arg, eq + 1) : (sv){};
            const option *o = option_named(c, sv_from(raw, 2));
            if (!o) return unknown_option(c, raw);
            if (!(o->flags & OPT_BOOL)) {
                int code = take_value(c, o, raw, value, &argv);
                if (code) return code;
            } else if (value.p) {
                return cli_usage(c, "invalid_option",
                                 FMT("Option '%' does not take an argument", option_label(o)), (sv){});
            } else {
                add_option(c, o, (sv){});
            }
            continue;
        }
        for (size_t i = 1; i < arg.n; i++) { // -abc is -a -b -c until one takes a value
            const option *o = option_lettered(c, arg.p[i]);
            sv raw = FMT("-%", ((sv){arg.p + i, 1}));
            if (!o) return unknown_option(c, raw);
            if (o->flags & OPT_BOOL) {
                add_option(c, o, (sv){});
                continue;
            }
            int code = take_value(c, o, raw, i + 1 < arg.n ? sv_from(arg, i + 1) : (sv){}, &argv);
            if (code) return code;
            break;
        }
    }
    return 0;
}

// ---- checks shared by every command

static COLD_NOINLINE int check_id(cli *c, sv value, const char *flag, bool channel) {
    if (channel ? is_channel_id(value) : is_entity_id(value)) return 0;
    if (!channel) {
        return cli_usage(c, "id_required", FMT("% takes an entity id like ent_14, got \"%\"", sv_c(flag), value),
                         FMT("arcmira resolve \"%\"", value));
    }
    sv bare = sv_starts(value, "@") ? sv_from(value, 1) : value;
    return cli_usage(c, "id_required",
                     FMT("% takes a YouTube channel id (UC and 22 characters), got \"%\"", sv_c(flag), value),
                     FMT("arcmira resolve \"%\" --type channel", bare));
}

sv cli_canonical(const option *o, sv value) {
    sv rest = o->alias ? sv_c(o->alias) : (sv){}, item;
    while (next_item(&rest, &item)) {
        size_t eq = sv_find(item, '=');
        if (sv_eq(sv_head(item, eq), value)) return sv_from(item, eq + 1);
    }
    return value;
}

static int check_value(cli *c, const option *o, sv value) {
    sv name = sv_c(o->name);
    if (o->hi) {
        double n = num_from_js(value);
        if (!(n >= o->lo && n <= o->hi && n == floor(n))) {
            return cli_usage(c, "invalid_option",
                             FMT("--% must be a whole number from % to %, got \"%\"", name, num_text(o->lo),
                                 num_text(o->hi), value),
                             (sv){});
        }
    }
    if ((o->flags & OPT_SECONDS) && !(num_from_js(value) >= 0))
        return cli_usage(c, "invalid_option", FMT("--% must be a number of seconds, got \"%\"", name, value), (sv){});
    if (o->one_of && !in_list(cli_canonical(o, value), o->one_of)) {
        return cli_usage(c, "invalid_option", FMT("--% must be one of %, got \"%\"", name, sv_c(o->one_of), value),
                         cli_closest(value, sv_c(o->one_of)));
    }
    int64_t ms;
    if ((o->flags & OPT_DATE) && !parse_date(value, &ms))
        return cli_usage(c, "invalid_date", FMT("--% must be a date like 2026-09-01, got \"%\"", name, value), (sv){});
    return 0;
}

static int check_word_count(cli *c, bool scoped) {
    shape takes = c->cmd->takes;
    size_t n = c->word_count;
    sv name = sv_c(c->cmd->name), count = num_text(n), all = cli_words(c), text = js_trim(all);
    if (takes == TAKES_NONE && n)
        return cli_usage(c, "unexpected_argument", FMT("% takes no positional arguments, got \"%\"", name, all), (sv){});
    if ((takes == TAKES_ONE || takes == TAKES_TEXT || takes == TAKES_MANY) && !n && !scoped) {
        return cli_usage(c, "missing_argument",
                         FMT("% needs an argument: arcmira % %", name, name, sv_c(c->cmd->usage)), (sv){});
    }
    if ((takes == TAKES_ONE || takes == TAKES_OPTIONAL) && n > 1) {
        return cli_usage(c, "unexpected_argument",
                         FMT("% takes % argument, got %; quote a name with spaces", name,
                             takes == TAKES_ONE ? SV("one") : SV("at most one"), count),
                         (sv){});
    }
    if (takes == TAKES_TEXT && !(scoped && !text.n) && js_length(text) < 2)
        return cli_usage(c, "invalid_query", FMT("% needs a query of 2 or more characters", name), (sv){});
    return 0;
}

// Runs `check` on the uses of one option that count: every use of a repeatable one, or the last.
static COLD_NOINLINE bool counts(const cli *c, const given *g) {
    return (g->spec->flags & OPT_MULTI) || g == cli_last(c, g->spec->name);
}

static int check_args(cli *c) {
    for (const option *o = GLOBALS; o->name; o++) {
        if ((o->flags & OPT_RESERVED) && cli_last(c, o->name)) {
            return cli_usage(c, "reserved_option",
                             FMT("--% is reserved for a later version of arcmira and does nothing yet", sv_c(o->name)),
                             (sv){});
        }
    }
    bool scoped = strcmp(c->cmd->name, "search") == 0 &&
                  (cli_last(c, "channel") || cli_last(c, "entity") || cli_last(c, "about") || cli_last(c, "by"));
    int code = check_word_count(c, scoped);
    if (code) return code;
    for (const option *o = c->cmd->options; o && o->name; o++) {
        for (size_t i = 0; i < c->option_count; i++) {
            const given *g = &c->options[i];
            if (g->spec != o || !g->value.p || !counts(c, g)) continue;
            code = check_value(c, o, g->value);
            if (code) return code;
        }
    }
    static const char *const id_options[] = {"entity", "about", "by", "channel"};
    for (size_t k = 0; k < 4; k++) {
        for (size_t i = 0; i < c->option_count; i++) {
            const given *g = &c->options[i];
            if (strcmp(g->spec->name, id_options[k]) != 0 || !counts(c, g)) continue;
            code = check_id(c, g->value, (const char *[]){"--entity", "--about", "--by", "--channel"}[k], k == 3);
            if (code) return code;
        }
    }
    sv name = sv_c(c->cmd->name);
    if (in_list(name, "momentum, recommendations, mentions, sponsors, episodes, status")) {
        bool channel = in_list(name, "sponsors, episodes, status");
        for (size_t i = 0; i < c->word_count; i++) {
            if (!c->words[i].n && sv_is(name, "status")) break; // the same as no channel
            code = check_id(c, c->words[i], c->cmd->name, channel);
            if (code) return code;
        }
    }
    return 0;
}

// ---- choosing the command

static COLD_NOINLINE int group_help(cli *c, size_t group) {
    sv name = sv_c(GROUPS[group].name), rest = sv_c(GROUPS[group].subcommands), sub;
    TPL(&c->out, "arcmira % <", name);
    for (bool first = true; next_item(&rest, &sub); first = false) TPL(&c->out, "%%", first ? SV("") : SV("|"), sub);
    PUT(&c->out, "> [options]\n\nCommands:\n");
    rest = sv_c(GROUPS[group].subcommands);
    while (next_item(&rest, &sub)) {
        // The top-level help already has the line for each command that is its own.
        const char *line = cstr_find(HELP, sv_z(FMT("\n  % % ", name, sub)));
        if (line) {
            put(&c->out, sv_head(sv_c(line + 1), (size_t)(strchr(line + 1, '\n') - line)));
        } else {
            sv left = FMT("  % %                    ", name, sub);
            TPL(&c->out, "%Same as arcmira %.\n", sv_head(left, 22), sv_is(sub, "status") ? SV("whoami") : sub);
        }
    }
    if (GROUPS[group].alias) TPL(&c->out, "\nAlias: arcmira %.\n", sv_c(GROUPS[group].alias));
    TPL(&c->out, "\nEach command: arcmira % <command> --help\n", name);
    return 0;
}

static int retired(cli *c, sv sub) {
    return one_line(c, "command_retired",
                    FMT("arcmira transcripts % is gone since 0.4.0; %", sub,
                        sv_is(sub, "request")
                            ? SV("an Arcmira read now starts the transcription itself: arcmira transcripts get <video> "
                                 "--quality arcmira")
                            : SV("read the transcript again: arcmira transcripts get <video> --quality arcmira "
                                 "answers the job while it runs")));
}

// Commands that only the Node build has: they edit local files, prompt, or need bundled data.
static int node_only(cli *c, sv name) {
    return one_line(c, "not_in_native_build",
                    FMT("arcmira % is not in the native build; run it with ARCMIRA_USE_NODE=1", name));
}

static const command *command_named(sv name) {
    for (const command *k = COMMANDS; k->name; k++)
        if (sv_is(name, k->name)) return k;
    return nullptr;
}

static COLD_NOINLINE int help(cli *c) {
    put(&c->out, sv_c(HELP));
    return 0;
}

// Finds the command the words name. Sets c->cmd, or returns an exit code for anything else.
static int choose(cli *c, sv first, sv second, bool *done) {
    *done = true;
    if (sv_is(first, "help")) {
        for (size_t g = 0; GROUPS[g].name; g++)
            if (sv_is(second, GROUPS[g].name)) return group_help(c, g);
        return help(c);
    }
    if (sv_is(first, "keys")) {
        return one_line(c, "not_available",
                        SV("arcmira keys is not available yet; manage keys at https://arcmira.com/dashboard/api"));
    }
    size_t depth = 1;
    sv name = first;
    if (sv_is(first, "transcript")) name = SV("transcripts get");
    if (sv_is(first, "follow")) name = SV("trackers create");
    for (size_t g = 0; GROUPS[g].name; g++) {
        if (!sv_is(first, GROUPS[g].name)) continue;
        if (!second.n || second.p[0] == '-') return group_help(c, g);
        if (g == 1 && in_list(second, "request, status")) return retired(c, second);
        if (!in_list(second, GROUPS[g].subcommands)) {
            return cli_usage(c, "unknown_command", FMT("unknown command \"% %\"", first, second),
                             cli_closest(second, sv_c(GROUPS[g].subcommands)));
        }
        name = g == 0 && sv_is(second, "status") ? SV("whoami") : FMT("% %", first, second);
        depth = 2;
    }
    if (sv_is(first, "clip") && sv_is(second, "sidx")) name = SV("clip sidx"), depth = 2;
    const command *k = command_named(name);
    if (!k) {
        if (depth == 2 || in_list(first, TOP_NAMES)) return node_only(c, name);
        return cli_usage(c, "unknown_command", FMT("unknown command \"%\"", first), cli_closest(first, SV(TOP_NAMES)));
    }
    *done = false;
    c->cmd = k;
    return (int)depth;
}

int cli_main(cli *c, int argc, char **argv) {
    c->argv = argv;
    size_t letters = 0; // a group like -hv is one argument and several options
    for (int i = 0; i < argc; i++) letters += strlen(argv[i]) + 1;
    c->options = arena_alloc(letters * sizeof *c->options);
    c->words = arena_alloc((size_t)argc * sizeof *c->words);
    size_t at = 0;
    bool found = false;
    for (int i = 0; i < argc; i++) {
        c->json |= strcmp(argv[i], "--json") == 0;
        bool is_value = i && in_list(sv_c(argv[i - 1]), "--key, --base-url, --profile, --jq");
        if (!found && argv[i][0] != '-' && !is_value) at = (size_t)i, found = true;
    }
    size_t depth = 0;
    if (found && argv[at][0]) {
        bool done;
        int code = choose(c, sv_c(argv[at]), argv[at + 1] ? sv_c(argv[at + 1]) : (sv){}, &done);
        if (done) return code;
        depth = (size_t)code;
    }
    int code = parse_args(c);
    if (code) return code;
    c->json = cli_last(c, "json") != nullptr;
    if (cli_last(c, "version")) {
        PUT(&c->out, VERSION "\n");
        return 0;
    }
    if (!c->cmd || cli_last(c, "help")) return help(c);
    if (depth > c->word_count) depth = c->word_count;
    c->words += depth;
    c->word_count -= depth;
    const char *base = getenv("ARCMIRA_BASE_URL");
    const given *base_option = cli_last(c, "base-url");
    c->base_url = base_option ? base_option->value : sv_c(base ? base : "https://api.arcmira.com");
    code = check_args(c);
    if (!code && c->cmd->key == KEY_FIRST) code = need_key(c);
    if (!code && c->cmd->key == KEY_OPTIONAL) find_key(c);
    return code ? code : c->cmd->run(c);
}
