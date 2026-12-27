#include "http.h"

#include <errno.h>
#include <stdlib.h>

enum : size_t { MAX_HEAD = 256 * 1024 };

static bool header_is(sv a, sv b) {
    if (a.n != b.n) return false;
    for (size_t i = 0; i < a.n; i++)
        if (to_lower(a.p[i]) != to_lower(b.p[i])) return false;
    return true;
}

static const http_header *find_header(const http_request *req, sv name) {
    for (size_t i = 0; i < req->header_count; i++)
        if (header_is(req->headers[i].name, name)) return &req->headers[i];
    return nullptr;
}

void http_set_header(http_request *req, sv name, sv value) {
    http_header *old = (http_header *)find_header(req, name);
    if (old) old->value = value;
    else if (req->header_count < sizeof req->headers / sizeof req->headers[0])
        req->headers[req->header_count++] = (http_header){name, value};
    else req->header_count = SIZE_MAX; // http_send refuses the request
}

void http_hdr(http_request *req, const char *name, sv value) { http_set_header(req, sv_c(name), value); }
void http_hdr_s(http_request *req, const char *name, const char *value) { http_set_header(req, sv_c(name), sv_c(value)); }

static bool is_token(sv s) {
    for (size_t i = 0; i < s.n; i++) {
        char c = to_lower(s.p[i]);
        if (!(is_digit(c) || (c >= 'a' && c <= 'z') || (c && strchr("!#$%&'*+-.^_`|~", c)))) return false;
    }
    return s.n > 0;
}

// The message framing belongs to this file; a caller's copy of these could contradict it.
static bool is_framing(sv name) {
    static const char *const names[] = {"content-length", "transfer-encoding", "connection", "keep-alive", "upgrade",
                                        "expect"};
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++)
        if (sv_ieq(name, names[i])) return true;
    return false;
}

static const char *invalid_part(const http_request *req) {
    if (!is_token(req->method)) return "invalid HTTP method";
    if (has_line_break(req->origin.host) || has_line_break(req->origin.port) || has_line_break(req->target) ||
        !sv_starts(req->target, "/"))
        return "invalid URL";
    if (req->header_count == SIZE_MAX) return "too many headers";
    for (size_t i = 0; i < req->header_count; i++) {
        const http_header *h = &req->headers[i];
        if (!is_token(h->name) || is_framing(h->name) || has_line_break(h->value))
            return sv_ieq(h->name, "authorization") ? "invalid authorization header" : "invalid header";
    }
    return nullptr;
}

// ---- response head

typedef struct {
    size_t size; // 0 while incomplete
    bool chunked, has_length;
    uint64_t length;
} head_info;

static size_t find_blank_line(sv s) {
    for (size_t i = 0; i + 4 <= s.n; i++) {
        i += sv_find(sv_from(s, i), '\r');
        if (i + 4 <= s.n && memcmp(s.p + i, "\r\n\r\n", 4) == 0) return i + 4;
    }
    return 0;
}

static bool parse_length(sv s, uint64_t *out) {
    *out = 0;
    for (size_t i = 0; i < s.n; i++) {
        if (!is_digit(s.p[i]) || *out > UINT64_MAX / 20) return false;
        *out = *out * 10 + (uint64_t)(s.p[i] - '0');
    }
    return s.n > 0;
}

// Read one status line and its headers. False when they are not HTTP.
static COLD_NOINLINE bool parse_head(sv s, http_response *res, head_info *info) {
    *info = (head_info){};
    *res = (http_response){};
    if (!sv_starts(s, "HTTP/") && s.n >= 5) return false;
    size_t size = find_blank_line(s);
    if (!size) return s.n <= MAX_HEAD;
    sv lines = {s.p, size - 2};
    for (bool first = true; lines.n; first = false) {
        sv line = sv_head(lines, sv_find(lines, '\n'));
        lines = sv_from(lines, line.n + 1);
        if (line.n && line.p[line.n - 1] == '\r') line.n--;
        if (first) {
            size_t space = sv_find(line, ' ');
            if (space + 4 > line.n) return false;
            for (size_t i = space + 1; i < space + 4; i++) {
                if (!is_digit(line.p[i])) return false;
                res->status = res->status * 10 + (line.p[i] - '0');
            }
            if (space + 5 < line.n) res->reason = sv_from(line, space + 5);
            continue;
        }
        size_t colon = sv_find(line, ':');
        if (colon == line.n) continue;
        sv name = sv_head(line, colon), value = js_trim(sv_from(line, colon + 1));
        if (sv_ieq(name, "x-request-id")) res->request_id = value;
        else if (sv_ieq(name, "retry-after")) res->retry_after = value;
        else if (sv_ieq(name, "x-ratelimit-reset")) res->rate_limit_reset = value;
        else if (sv_ieq(name, "transfer-encoding")) info->chunked = sv_ieq(value, "chunked");
        else if (sv_ieq(name, "content-length")) {
            uint64_t earlier = info->length;
            if (!parse_length(value, &info->length) || (info->has_length && info->length != earlier)) return false;
            info->has_length = true;
        }
    }
    info->size = size;
    return true;
}

static COLD_NOINLINE http_result fail(sv *detail, const char *why) {
    *detail = sv_c(why);
    return HTTP_FAILED;
}

static sv request_url(const http_request *req) {
    return FMT("%://%%%%", req->origin.scheme, req->origin.host, req->origin.port.n ? SV(":") : SV(""),
               req->origin.port, req->target);
}

#ifdef ARCMIRA_USE_LIBCURL

#include <curl/curl.h>

typedef struct {
    buf data;
    size_t max;
    bool overflow;
} sink;

static size_t on_data(char *p, size_t size, size_t count, void *arg) {
    sink *s = arg;
    size_t n = size * count;
    if (s->data.n + n > s->max) return s->overflow = true, 0;
    put(&s->data, (sv){p, n});
    return n;
}

static const char *curl_code_name(CURLcode code) {
    switch (code) {
    case CURLE_COULDNT_RESOLVE_HOST: return "ENOTFOUND";
    case CURLE_COULDNT_CONNECT: return "ECONNREFUSED";
    case CURLE_GOT_NOTHING: return "UND_ERR_SOCKET";
    case CURLE_RECV_ERROR: case CURLE_SEND_ERROR: return "ECONNRESET";
    default: return nullptr;
    }
}

static http_result transfer(const http_request *req, http_response *res, sv *detail) {
    CURL *curl = curl_easy_init();
    if (!curl) return fail(detail, "curl_easy_init failed");
    struct curl_slist *list = nullptr;
    bool ok = true;
    for (size_t i = 0; i < req->header_count && ok; i++) {
        const http_header *h = &req->headers[i];
        struct curl_slist *next = curl_slist_append(list, sv_z(FMT(h->value.n ? "%: %" : "%;%", h->name, h->value)));
        ok = next != nullptr;
        if (ok) list = next;
    }
    struct curl_slist *next = ok ? curl_slist_append(list, "expect:") : nullptr;
    if (next) list = next;
    else ok = false;

    sink heads = {.max = MAX_HEAD}, body = {.max = HTTP_MAX_BODY};
    char error[CURL_ERROR_SIZE] = "";
    const char *url = sv_z(request_url(req)), *method = sv_z(req->method);
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, list);
    curl_easy_setopt(curl, CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, on_data);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &heads);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, on_data);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &body);
    curl_easy_setopt(curl, CURLOPT_ERRORBUFFER, error);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, 10'000L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 60'000L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_NOPROXY, "*");
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
    const char *ca = getenv("CURL_CA_BUNDLE"); // the curl command reads this itself; the library does not
    if (ca && *ca) curl_easy_setopt(curl, CURLOPT_CAINFO, ca);
#ifdef CURLOPT_PROTOCOLS_STR
    ok = ok && curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https") == CURLE_OK;
#else
    ok = ok && curl_easy_setopt(curl, CURLOPT_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS) == CURLE_OK;
#endif
    if (req->has_body) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req->body.n ? req->body.p : "");
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)req->body.n);
    }
    CURLcode code = ok ? curl_easy_perform(curl) : CURLE_OUT_OF_MEMORY;
    curl_off_t connected = 0;
    curl_easy_getinfo(curl, CURLINFO_PRETRANSFER_TIME_T, &connected);
    curl_slist_free_all(list);
    curl_easy_cleanup(curl);

    if (heads.overflow || body.overflow) return HTTP_TOO_BIG;
    if (code == CURLE_OPERATION_TIMEDOUT) return connected ? HTTP_TIMED_OUT : fail(detail, "UND_ERR_CONNECT_TIMEOUT");
    if (code == CURLE_PARTIAL_FILE) return HTTP_CUT_SHORT;
    if (code != CURLE_OK) {
        const char *name = curl_code_name(code);
        return fail(detail, name ? name : sv_z(sv_c(error[0] ? error : curl_easy_strerror(code))));
    }
    head_info info = {};
    sv rest = buf_sv(&heads.data); // any 1xx heads, the head, then any trailers
    do {
        rest = sv_from(rest, info.size);
        if (!parse_head(rest, res, &info) || !info.size) return fail(detail, "invalid HTTP response");
    } while (res->status < 200);
    res->body = buf_sv(&body.data);
    return HTTP_OK;
}

#else

#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { CONNECT_MS = 10'000, TOTAL_MS = 60'000 };

static COLD_NOINLINE int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1'000'000;
}

// ---- reading a response

// What Node calls these errors.
static COLD_NOINLINE const char *errno_name(int e) {
    switch (e) {
    case ECONNREFUSED: return "ECONNREFUSED";
    case ECONNRESET: return "ECONNRESET";
    case EPIPE: return "EPIPE";
    case EHOSTUNREACH: return "EHOSTUNREACH";
    case ENETUNREACH: return "ENETUNREACH";
    case EADDRNOTAVAIL: return "EADDRNOTAVAIL";
    case ETIMEDOUT: return "UND_ERR_CONNECT_TIMEOUT";
    default: return "socket error";
    }
}

// Wait for the socket; false when the deadline passes.
static COLD_NOINLINE bool wait_for(int fd, short events, int64_t deadline) {
    for (;;) {
        int64_t left = deadline - now_ms();
        if (left <= 0) return false;
        struct pollfd p = {.fd = fd, .events = events};
        int n = poll(&p, 1, (int)left);
        if (n > 0) return true;
        if (n < 0 && errno != EINTR) return true; // let the next call report it
    }
}

static COLD_NOINLINE void close_fd(int fd) { close(fd); }
static COLD_NOINLINE int fd_ctl(int fd, int cmd, int arg) { return fcntl(fd, cmd, arg); }

static COLD_NOINLINE int connect_addr(int family, int socktype, int protocol, const struct sockaddr *sa, socklen_t salen,
                        int64_t deadline) { // a descriptor, or -errno
    int fd = socket(family, socktype, protocol);
    if (fd < 0) return -errno;
    int flags = fd_ctl(fd, F_GETFL, 0), one = 1, error = 0;
    fd_ctl(fd, F_SETFL, flags | O_NONBLOCK);
    fd_ctl(fd, F_SETFD, FD_CLOEXEC);
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    if (connect(fd, sa, salen) != 0) {
        error = errno;
        if (error == EINPROGRESS || error == EINTR) {
            socklen_t len = sizeof error;
            if (!wait_for(fd, POLLOUT, deadline)) error = ETIMEDOUT;
            else if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &len) != 0) error = errno;
        }
    }
    if (!error) return fd;
    close_fd(fd);
    return -error;
}

static bool parse_port_u16(sv port, uint16_t *out) {
    uint64_t v = 0;
    if (!parse_length(port, &v) || v == 0 || v > 65535) return false;
    *out = (uint16_t)v;
    return true;
}

// Strict dotted-quad IPv4 literal parser (no leading zeros, 4 octets 0..255) to avoid resolver and inet_pton overhead.
static bool parse_ipv4(sv host, struct in_addr *out) {
    unsigned char oct[4];
    size_t i = 0;
    for (int k = 0; k < 4; k++) {
        if (k && (i >= host.n || host.p[i++] != '.')) return false;
        if (i >= host.n || !is_digit(host.p[i])) return false;
        if (host.p[i] == '0' && i + 1 < host.n && is_digit(host.p[i + 1])) return false;
        unsigned v = 0;
        while (i < host.n && is_digit(host.p[i])) {
            v = v * 10u + (unsigned)(host.p[i++] - '0');
            if (v > 255u) return false;
        }
        oct[k] = (unsigned char)v;
    }
    if (i != host.n) return false;
    memcpy(&out->s_addr, oct, 4);
    return true;
}

static int connect_to(const url_parts *origin, int64_t deadline, sv *detail) { // a descriptor, or -1
    sv host = origin->host;
    if (host.p[0] == '[') host = (sv){host.p + 1, host.n - 2};
    sv port_sv = origin->port.n ? origin->port : SV("80");

    // Fast-path IPv4 numeric literals directly to avoid getaddrinfo DNS resolver overhead.
    uint16_t port_num = 80;
    struct sockaddr_in sa4 = {.sin_family = AF_INET};
    if (parse_port_u16(port_sv, &port_num) && parse_ipv4(host, &sa4.sin_addr)) {
        sa4.sin_port = htons(port_num);
        int fd = connect_addr(AF_INET, SOCK_STREAM, IPPROTO_TCP, (const struct sockaddr *)&sa4, sizeof sa4, deadline);
        if (fd >= 0) return fd;
        return fail(detail, errno_name(-fd)), -1;
    }

    const char *name = sv_z(host), *port = sv_z(port_sv);
    struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM}, *list = nullptr;
    int gai = getaddrinfo(name, port, &hints, &list);
    if (gai != 0) return fail(detail, gai == EAI_AGAIN ? "EAI_AGAIN" : "ENOTFOUND"), -1;
    int fd = -ECONNREFUSED;
    for (const struct addrinfo *a = list; a && fd < 0; a = a->ai_next)
        fd = connect_addr(a->ai_family, a->ai_socktype, a->ai_protocol, a->ai_addr, a->ai_addrlen, deadline);
    freeaddrinfo(list);
    if (fd >= 0) return fd;
    fail(detail, errno_name(-fd));
    return -1;
}

static bool send_all(int fd, sv data, int64_t deadline) {
    while (data.n) {
        ssize_t n = send(fd, data.p, data.n, 0);
        if (n > 0) data = sv_from(data, (size_t)n);
        else if (n < 0 && errno == EINTR) continue;
        else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (!wait_for(fd, POLLOUT, deadline)) return false;
        } else return true; // the server may have answered early; reading will tell
    }
    return true;
}

// Bytes added to `b`: 0 at the end of the stream, -1 on an error, -2 at the deadline.
static COLD_NOINLINE ssize_t receive(int fd, buf *b, int64_t deadline) {
    if (b->cap - b->n < 4096) buf_need(b, b->cap ? 64 * 1024 : 16 * 1024);
    for (;;) {
        ssize_t n = read(fd, b->p + b->n, b->cap - b->n);
        if (n >= 0) return b->n += (size_t)n, n;
        if (errno == EINTR) continue;
        if (errno != EAGAIN && errno != EWOULDBLOCK) return -1;
        if (!wait_for(fd, POLLIN, deadline)) return -2;
    }
}

// Decodes a chunked body in place, however the bytes arrive.
typedef struct {
    uint64_t left;
    enum { SIZE, EXTENSION, DATA, DATA_END, TRAILER, TRAILER_LINE, DONE } state;
    int digits;
} chunk_reader;

static bool dechunk(chunk_reader *c, buf *b, size_t from) { // false on malformed input
    size_t out = from, i = from;
    while (i < b->n && c->state != DONE) {
        if (c->state == DATA) {
            size_t n = b->n - i < c->left ? b->n - i : (size_t)c->left;
            memmove(b->p + out, b->p + i, n);
            out += n, i += n, c->left -= n;
            if (!c->left) c->state = DATA_END;
            continue;
        }
        char ch = b->p[i++];
        switch (c->state) {
        case SIZE: {
            int d = hex_digit(ch);
            if (d >= 0) {
                if (++c->digits > 15) return false;
                c->left = c->left << 4 | (uint64_t)d;
                break;
            }
            if (!c->digits || !strchr("\r\n; \t", ch)) return false;
            c->state = EXTENSION;
            [[fallthrough]];
        }
        case EXTENSION:
            if (ch == '\n') c->state = c->left ? DATA : TRAILER, c->digits = 0;
            break;
        case DATA_END:
            if (ch == '\n') c->state = SIZE;
            else if (ch != '\r') return false;
            break;
        case TRAILER:
            if (ch == '\n') c->state = DONE;
            else if (ch != '\r') c->state = TRAILER_LINE;
            break;
        case TRAILER_LINE:
            if (ch == '\n') c->state = TRAILER;
            break;
        case DATA: case DONE: break;
        }
    }
    b->n = out;
    return true;
}

static COLD_NOINLINE http_result read_response(int fd, http_response *res, int64_t deadline, sv *detail) {
    buf b = {};
    size_t start = 0;
    head_info info = {};
    for (;;) { // heads: skip any 1xx
        if (!parse_head(sv_from(buf_sv(&b), start), res, &info)) return fail(detail, "invalid HTTP response");
        if (info.size) {
            start += info.size;
            if (res->status >= 200) break;
            continue;
        }
        ssize_t n = receive(fd, &b, deadline);
        if (n == -2) return HTTP_TIMED_OUT;
        if (n < 0) return fail(detail, errno_name(errno));
        if (n == 0) return fail(detail, "UND_ERR_SOCKET");
    }
    size_t head_at = start - info.size;
    const char *head_base = b.p;
    bool empty = res->status == 204 || res->status == 304;
    if (info.chunked) info.has_length = false;
    if (info.has_length && info.length > HTTP_MAX_BODY) return HTTP_TOO_BIG;
    chunk_reader chunks = {};
    size_t decoded = start;
    ssize_t n = 1;
    while (!empty) {
        if (info.chunked) {
            if (!dechunk(&chunks, &b, decoded)) return HTTP_CUT_SHORT;
            decoded = b.n;
            if (chunks.state == DONE) break;
        }
        if (b.n - start > HTTP_MAX_BODY && !info.has_length) return HTTP_TOO_BIG;
        if (info.has_length) {
            if (b.n - start >= info.length) break;
            buf_need(&b, (size_t)info.length - (b.n - start));
        }
        if (n == 0) {
            if (info.chunked || info.has_length) return HTTP_CUT_SHORT;
            break;
        }
        n = receive(fd, &b, deadline);
        if (n == -2) return HTTP_TIMED_OUT;
        if (n < 0) return HTTP_CUT_SHORT;
    }
    if (b.p != head_base) parse_head(sv_from(buf_sv(&b), head_at), res, &(head_info){}); // only if the buffer moved
    res->body = sv_from(buf_sv(&b), start);
    if (empty) res->body.n = 0;
    else if (info.has_length) res->body.n = (size_t)info.length;
    return HTTP_OK;
}

static http_result over_socket(const http_request *req, http_response *res, sv *detail) {
    int64_t start = now_ms();
    buf out = {};
    TPL(&out, "% % HTTP/1.1\r\n", req->method, req->target);
    if (!find_header(req, SV("host"))) {
        TPL(&out, "host: %%%\r\n", req->origin.host, req->origin.port.n ? SV(":") : SV(""), req->origin.port);
    }
    PUT(&out, "connection: close\r\n");
    for (size_t i = 0; i < req->header_count; i++) TPL(&out, "%: %\r\n", req->headers[i].name, req->headers[i].value);
    if (req->has_body || !(sv_is(req->method, "GET") || sv_is(req->method, "DELETE"))) {
        PUT(&out, "content-length: ");
        put_u64(&out, req->body.n);
        PUT(&out, "\r\n");
    }
    PUT(&out, "\r\n");
    put(&out, req->body);

    int fd = connect_to(&req->origin, start + CONNECT_MS, detail);
    if (fd < 0) return HTTP_FAILED;
    http_result result =
        send_all(fd, buf_sv(&out), start + TOTAL_MS) ? read_response(fd, res, start + TOTAL_MS, detail) : HTTP_TIMED_OUT;
    close_fd(fd);
    return result;
}

// ---- https:// through the system curl

extern char **environ;

// A pipe whose ends are close-on-exec and clear of the descriptors the child is given.
static bool open_pipe(int ends[2]) {
    int raw[2];
    if (pipe(raw) != 0) return false;
    for (int i = 0; i < 2; i++) {
        ends[i] = fd_ctl(raw[i], F_DUPFD_CLOEXEC, 10);
        close_fd(raw[i]);
    }
    return ends[0] >= 0 && ends[1] >= 0;
}

static COLD_NOINLINE void write_and_close(int fd, sv data) {
    while (data.n) {
        ssize_t n = write(fd, data.p, data.n);
        if (n > 0) data = sv_from(data, (size_t)n);
        else if (errno != EINTR) break; // curl went away; its exit status says why
    }
    close_fd(fd);
}

static COLD_NOINLINE sv read_to_end(int fd) {
    buf b = {};
    ssize_t n;
    do {
        if (b.n > MAX_HEAD) b.n = 0; // keep draining, but not keeping
        buf_need(&b, 4096);
        n = read(fd, b.p + b.n, b.cap - b.n);
        if (n > 0) b.n += (size_t)n;
    } while (n > 0 || (n < 0 && errno == EINTR));
    close_fd(fd);
    return buf_sv(&b);
}

static http_result curl_exit(int code, int64_t elapsed, sv message, sv *detail) {
    switch (code) {
    case 6: return fail(detail, "ENOTFOUND");
    case 7: return fail(detail, "ECONNREFUSED");
    case 18: return HTTP_CUT_SHORT;
    case 28: return elapsed < TOTAL_MS - 1000 ? fail(detail, "UND_ERR_CONNECT_TIMEOUT") : HTTP_TIMED_OUT;
    case 52: return fail(detail, "UND_ERR_SOCKET");
    case 56: return fail(detail, "ECONNRESET");
    default:
        message = js_trim(message);
        *detail = message.n ? message : FMT("curl exited with status %", num_text((uint64_t)code));
        return HTTP_FAILED;
    }
}

static http_result over_curl(const http_request *req, http_response *res, sv *detail) {
    // Headers and body go through pipes: argv is visible to every process on the machine.
    buf headers = {};
    for (size_t i = 0; i < req->header_count; i++) {
        const http_header *h = &req->headers[i];
        TPL(&headers, h->value.n ? "%: %\n" : "%;%\n", h->name, h->value);
    }
    PUT(&headers, "expect:\n"); // no 100-continue round trip
    if (!req->has_body && !sv_is(req->method, "GET") && !sv_is(req->method, "DELETE"))
        PUT(&headers, "content-length: 0\n");

    // --disable must come first: it keeps ~/.curlrc from weakening TLS or adding options.
    static const char *const CURL_BASE[] = {
        "/usr/bin/curl", "--disable", "--silent", "--show-error", "--include", "--raw", "--http1.1", "--globoff",
        "--proto", "=https", "--noproxy", "*", "--connect-timeout", "10", "--max-time", "60", "--no-location",
        "--header", "@/dev/fd/3", "--request",
    };
    const char *argv[32];
    size_t argc = sizeof CURL_BASE / sizeof CURL_BASE[0];
    memcpy(argv, CURL_BASE, sizeof CURL_BASE);
    argv[argc++] = sv_z(req->method);
    argv[argc++] = "--url";
    argv[argc++] = sv_z(request_url(req));
    if (req->has_body) {
        argv[argc++] = "--data-binary";
        argv[argc++] = "@-";
    }
    argv[argc] = nullptr;

    // Child descriptors 0 to 3: body, response, errors, headers.
    int pipes[4][2] = {{-1, -1}, {-1, -1}, {-1, -1}, {-1, -1}};
    bool ok = true;
    for (int i = 0; i < 4; i++) ok = ok && open_pipe(pipes[i]);
    posix_spawn_file_actions_t actions;
    pid_t pid = -1;
    int64_t start = now_ms();
    int error = ok ? posix_spawn_file_actions_init(&actions) : errno;
    if (!error) {
        for (int i = 0; i < 4 && !error; i++) {
            bool child_writes = i == 1 || i == 2;
            error = posix_spawn_file_actions_adddup2(&actions, pipes[i][child_writes], i);
        }
        if (!error) error = posix_spawn(&pid, argv[0], &actions, nullptr, (char *const *)argv, environ);
        posix_spawn_file_actions_destroy(&actions);
    }
    for (int i = 0; i < 4; i++) {
        bool child_writes = i == 1 || i == 2;
        if (pipes[i][child_writes] >= 0) close_fd(pipes[i][child_writes]);
        if (error && pipes[i][!child_writes] >= 0) close_fd(pipes[i][!child_writes]);
    }
    if (error) return *detail = SV("cannot run /usr/bin/curl, which https needs"), HTTP_INVALID;

    // curl reads all of its headers, then all of its body, before it writes anything.
    write_and_close(pipes[3][1], buf_sv(&headers));
    write_and_close(pipes[0][1], req->body);
    // --include --raw passes the response through as it came, so the socket's reader handles it.
    http_result result = read_response(pipes[1][0], res, start + TOTAL_MS, detail);
    if (result == HTTP_TOO_BIG) kill(pid, SIGKILL);
    read_to_end(pipes[1][0]);
    sv errors = read_to_end(pipes[2][0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    if (result == HTTP_TOO_BIG) return result;
    if (!WIFEXITED(status)) return fail(detail, "curl was killed");
    if (WEXITSTATUS(status)) return curl_exit(WEXITSTATUS(status), now_ms() - start, errors, detail);
    return result;
}

static http_result transfer(const http_request *req, http_response *res, sv *detail) {
    signal(SIGPIPE, SIG_IGN); // a closed connection is an error return, not a dead process
    return sv_ieq(req->origin.scheme, "https") ? over_curl(req, res, detail) : over_socket(req, res, detail);
}

#endif

http_result http_send(const http_request *req, http_response *res, sv *detail) {
    *res = (http_response){};
    const char *invalid = invalid_part(req);
    if (invalid) return *detail = sv_c(invalid), HTTP_INVALID;
    http_result result = transfer(req, res, detail);
    if (result == HTTP_TOO_BIG) *detail = SV("response body exceeds the 32 MiB limit");
    return result;
}
