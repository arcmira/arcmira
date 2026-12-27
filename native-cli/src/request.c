#include "request.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdlib.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "format.h"
#include "text.h"

bool read_file(sv path, sv *out) {
    int fd = sv_is(path, "-") ? 0 : open(sv_z(path), O_RDONLY | O_CLOEXEC);
    struct stat st;
    if (fd < 0) return false;
    buf b = {};
    buf_need(&b, fstat(fd, &st) == 0 && st.st_size > 0 ? (size_t)st.st_size + 1 : 4096);
    ssize_t n;
    do {
        if (b.n == b.cap) buf_need(&b, b.cap);
        n = read(fd, b.p + b.n, b.cap - b.n);
        if (n > 0) b.n += (size_t)n;
    } while (n > 0 || (n < 0 && errno == EINTR));
    if (fd) close(fd);
    *out = buf_sv(&b);
    return n == 0;
}

static COLD_NOINLINE sv env(const char *name) { // empty when unset
    const char *v = getenv(name);
    return v ? sv_c(v) : (sv){};
}

static COLD_NOINLINE sv path_join(sv dir, const char *rest) {
    sv all = FMT("%/%", dir, sv_c(rest));
    buf b = {};
    for (size_t i = 0; i < all.n; i++)
        if (all.p[i] != '/' || !b.n || b.p[b.n - 1] != '/') put_c(&b, all.p[i]);
    return buf_sv(&b);
}

static COLD_NOINLINE sv home_path(const char *rest) {
    sv home = env("HOME");
    return home.n ? path_join(home, rest) : sv_c(rest);
}

static sv config_path(void) {
    sv xdg = env("XDG_CONFIG_HOME");
    return xdg.n ? path_join(xdg, "arcmira/config.json") : home_path(".config/arcmira/config.json");
}

static COLD_NOINLINE sv json_file_string(sv path, const char *field) {
    sv body;
    if (!read_file(path, &body)) return (sv){};
    const json *v = json_get(json_parse(body), field);
    return v && v->type == J_STR ? v->val : (sv){};
}

bool find_key(cli *c) {
    const given *flag = cli_last(c, "key");
    sv from_env = env("ARCMIRA_API_KEY"), config = {};
    c->key = flag ? flag->value : from_env;
    c->key_source = flag && flag->value.n ? SV("--key") : from_env.n ? SV("ARCMIRA_API_KEY") : (config = config_path());
    if (!flag && !from_env.n) c->key = json_file_string(config, "api_key");
    return c->key.n > 0;
}

int need_key(cli *c) {
    if (find_key(c)) return 0;
    return cli_err(c, "missing_key",
                   "no API key. Get one with `arcmira login you@example.com` (emails a code), or set ARCMIRA_API_KEY");
}

sv new_idempotency_key(void) { // a version 4 UUID
    unsigned char raw[16];
    if (getentropy(raw, sizeof raw) != 0) {
        struct timespec t;
        clock_gettime(CLOCK_REALTIME, &t);
        uint64_t seed[2] = {(uint64_t)t.tv_sec * 1'000'000'000u + (uint64_t)t.tv_nsec, (uint64_t)getpid()};
        seed[1] = seed[1] * 0x9e3779b97f4a7c15u ^ seed[0];
        memcpy(raw, seed, sizeof raw);
    }
    raw[6] = (raw[6] & 0x0f) | 0x40;
    raw[8] = (raw[8] & 0x3f) | 0x80;
    buf b = {};
    for (int i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) put_c(&b, '-');
        put_c(&b, "0123456789abcdef"[raw[i] >> 4]);
        put_c(&b, "0123456789abcdef"[raw[i] & 15]);
    }
    return buf_sv(&b);
}

int report_unreachable(cli *c, sv why) {
    sv message = FMT("could not reach %: %", c->base_url, why);
    if (c->json) return put_error(&c->err, true, message);
    TPL(&c->err, "error: %\ncheck the network, or --base-url / ARCMIRA_BASE_URL\n", message);
    return 1;
}

void call_set_route(call *k, sv route) {
    buf target = {};
    put_escaped(&target, k->http.origin.path, "\"<>`{}");
    if (!target.n || target.p[target.n - 1] != '/') put_c(&target, '/');
    put(&target, route);
    k->http.target = buf_sv(&target);
}

int call_init(cli *c, call *k, sv method, sv route) {
    http_request *req = &k->http;
    req->method = method;
    sv base = c->base_url;
    if (has_line_break(base) || has_line_break(route)) return put_err_s(&c->err, c->json, "invalid URL");
    if (!parse_url(base, &req->origin)) {
        if (!k->sdk) return put_err_s(&c->err, c->json, "Invalid URL");
        sv url = FMT("Failed to parse URL from %%%", base, base.n && base.p[base.n - 1] == '/' ? SV("") : SV("/"), route);
        size_t colon = sv_find(url, ':'); // the CLI drops everything up to the first colon
        return report_unreachable(c, colon < url.n ? js_trim(sv_from(url, colon + 1)) : url);
    }
    if (!sv_ieq(req->origin.scheme, "http") && !sv_ieq(req->origin.scheme, "https"))
        return report_unreachable(c, k->sdk ? SV("fetch failed") : SV("unknown scheme"));
    call_set_route(k, route);

    http_hdr_s(req, "accept", "application/json");
    http_hdr_s(req, "user-agent", "arcmira-cli/" VERSION " (native)");
    if (c->key.n) http_hdr(req, "authorization", FMT("Bearer %", c->key));
    sv agents = env("AGENTS_HOME");
    static const char lock[] = ".arcmira-skill-lock.json";
    sv rev = json_file_string(agents.n ? path_join(agents, lock) : home_path(".agents/.arcmira-skill-lock.json"), "manifestRev");
    if (rev.n && !has_line_break(rev)) http_hdr(req, "x-arcmira-skills-rev", rev);
    return 0;
}

static int report_transport(cli *c, const call *k, http_result result, sv detail) {
    switch (result) {
    case HTTP_OK: return 0;
    case HTTP_INVALID: case HTTP_TOO_BIG: return put_error(&c->err, c->json, detail);
    case HTTP_FAILED: return report_unreachable(c, k->sdk ? SV("fetch failed") : detail);
    case HTTP_CUT_SHORT:
        return k->sdk ? report_unreachable(c, SV("terminated")) : put_error(&c->err, c->json, SV("terminated"));
    case HTTP_TIMED_OUT: break;
    }
    return report_unreachable(c, k->sdk ? SV("\"timeout\"") : SV("The operation was aborted due to timeout"));
}

// The first line of the SDK's error message for a status whose body has no error object.
static COLD_NOINLINE sv sdk_error_name(const cli *c, int status) {
    sv code = num_text((uint64_t)status), list = SV("400, 401, 403, 404, 429, 500"), item;
    static const char names[] = "400 BadRequestError, 401 UnauthorizedError, 402 PaymentRequiredError, "
                                "403 ForbiddenError, 404 NotFoundError, 409 ConflictError, 429 TooManyRequestsError, "
                                "500 InternalServerError, 503 ServiceUnavailableError";
    if (c->cmd->also) list = FMT("%, %", list, sv_c(c->cmd->also));
    while (next_item(&list, &item)) {
        if (!sv_eq(item, code)) continue;
        const char *name = cstr_find(names, sv_z(code)) + 4;
        return sv_head(sv_c(name), sv_find(sv_c(name), ','));
    }
    return FMT("Status code: %", code);
}

static int report_status(cli *c, const call *k) {
    const http_response *res = &k->res;
    json *body = json_parse(utf8_clean(res->body));
    json *error = (json *)json_get(body, "error");
    if (error && error->type < J_ARR) error = nullptr;
    const json *own_id = json_get(error, "request_id");
    json *id = json_truthy(own_id) ? (json *)own_id : res->request_id.n ? json_str(res->request_id) : nullptr;
    sv status = num_text((uint64_t)res->status);
    if (c->json) {
        if (!error) {
            sv message = k->sdk ? sdk_error_name(c, res->status) : utf8_clean(res->reason);
            body = json_new(J_OBJ);
            error = json_new(J_OBJ);
            json_set_c(body, "error", error);
            json_set_c(error, "type", json_str_c("api_error"));
            json_set_c(error, "code", json_str(FMT("http_%", status)));
            json_set_c(error, "message", json_str(message));
        }
        if (!id) json_drop(error, SV("request_id"));
        else if (id != own_id) json_set_c(error, "request_id", id);
        put_json(&c->err, body);
        put_c(&c->err, '\n');
        return 1;
    }
    sv code = json_text(json_get(error, "code"));
    if (error) {
        TPL(&c->err, "error % % %: %\n", status, json_text(json_get(error, "type")), code,
            json_text(json_get(error, "message")));
    } else {
        TPL(&c->err, "error %: %\n", status, k->sdk ? sdk_error_name(c, res->status) : utf8_clean(res->reason));
        code = SV("");
    }
    const json *quote = json_get(error, "details.quote"), *charge = json_get(quote, "charge");
    if (json_truthy(quote)) {
        TPL(&c->err, "quote: % rows", json_text(json_get(quote, "rows")));
        if (json_truthy(charge)) {
            TPL(&c->err, ", % % from %", json_text(json_get(charge, "amount")), json_text(json_get(charge, "unit")),
                json_text(json_get(charge, "from")));
        }
        put_c(&c->err, '\n');
    }
    const json *unlock = json_get(error, "unlock.url"), *docs = json_get(error, "doc_url");
    if (json_truthy(unlock)) TPL(&c->err, "unlock: %\n", json_text(unlock));
    else if (json_truthy(docs)) TPL(&c->err, "docs: %\n", json_text(docs));
    if (id) TPL(&c->err, "request_id: %\n", json_text(id));
    const char *word = sv_z(code);
    if (res->status == 401) PUT(&c->err, "try: arcmira login\n");
    else if (cstr_find(word, "entity") || cstr_find(word, "channel") || cstr_find(word, "id_required"))
        PUT(&c->err, "try: arcmira resolve \"<name>\" and pass the id it prints\n");
    return 1;
}

static int64_t leading_int(sv s) {
    int64_t n = 0;
    for (size_t i = 0; i < s.n && is_digit(s.p[i]) && n < 1'000'000'000'000; i++) n = n * 10 + (s.p[i] - '0');
    return n;
}

static int retry_delay_ms(const http_response *res) {
    int64_t ms = leading_int(res->retry_after) * 1000;
    if (ms <= 0) ms = (leading_int(res->rate_limit_reset) - (int64_t)time(nullptr)) * 1000;
    if (ms <= 0) ms = 1000;
    return ms < 60'000 ? (int)ms : 60'000;
}

int call_send(cli *c, call *k) {
    sv detail = {};
    http_result result = http_send(&k->http, &k->res, &detail);
    int status = k->res.status;
    if (result == HTTP_OK && k->sdk && (status == 408 || status == 429 || status >= 500)) {
        poll(nullptr, 0, retry_delay_ms(&k->res));
        result = http_send(&k->http, &k->res, &detail);
    }
    if (result != HTTP_OK) return report_transport(c, k, result, detail);
    return k->res.status >= 200 && k->res.status < 300 ? 0 : report_status(c, k);
}
