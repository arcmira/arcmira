/* Audited transport boundary for arcmira-blood-cli.
 * This is the only native C code in the port. TLS certificate & hostname
 * verification stays strictly inside the platform libcurl backend.
 *
 * Security & correctness invariants:
 * - Dynamic growable response buffer up to BLOOD_CURL_MAX_BODY (32 MiB);
 *   responses exceeding the cap fail explicitly with -2 (never silently truncated).
 * - Rejects CR ('\r'), LF ('\n'), and NUL ('\0') inside url, method, auth, and
 *   individual extra header lines to prevent HTTP header injection.
 * - Single CURLOPT_HTTPHEADER slist assembly (no duplicate header lists).
 * - Enforces CURLOPT_SSL_VERIFYPEER=1L, CURLOPT_SSL_VERIFYHOST=2L,
 *   CURLOPT_FOLLOWLOCATION=0L, and http/https protocols only.
 */
#include <curl/curl.h>
#include <ctype.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define BLOOD_CURL_MAX_BODY (32u * 1024u * 1024u)
#define BLOOD_CURL_MAX_SLOTS 16
#define BLOOD_CURL_REQ_ID_CAP 256
#define BLOOD_CURL_ERR_CAP 256

typedef struct {
    int in_use;
    long status;
    unsigned char *body;
    size_t body_len;
    size_t body_cap;
    int overflow;
    char req_id[BLOOD_CURL_REQ_ID_CAP];
    size_t req_id_len;
} blood_curl_slot;

static blood_curl_slot g_slots[BLOOD_CURL_MAX_SLOTS];
static CURL *g_easy_handle = NULL;
static char g_last_err[BLOOD_CURL_ERR_CAP];
static size_t g_last_err_len = 0;

static void set_last_err(const char *msg) {
    if (!msg) {
        g_last_err_len = 0;
        g_last_err[0] = '\0';
        return;
    }
    size_t n = strlen(msg);
    if (n >= BLOOD_CURL_ERR_CAP) n = BLOOD_CURL_ERR_CAP - 1;
    memcpy(g_last_err, msg, n);
    g_last_err[n] = '\0';
    g_last_err_len = n;
}

static int has_ctl_or_nul(const unsigned char *p, size_t len) {
    for (size_t i = 0; i < len; i++) {
        unsigned char c = p[i];
        if (c == '\r' || c == '\n' || c == '\0') return 1;
    }
    return 0;
}

static int valid_method(const unsigned char *p, size_t len) {
    if (len == 0 || len > 16) return 0;
    for (size_t i = 0; i < len; i++) {
        if (p[i] < 'A' || p[i] > 'Z') return 0;
    }
    return 1;
}

static size_t blood_write_body(char *ptr, size_t size, size_t count, void *opaque) {
    blood_curl_slot *slot = (blood_curl_slot *)opaque;
    if (size != 0 && count > SIZE_MAX / size) {
        slot->overflow = 1;
        return 0;
    }
    size_t n = size * count;
    if (n == 0) return 0;
    if (n > BLOOD_CURL_MAX_BODY || slot->body_len > BLOOD_CURL_MAX_BODY - n) {
        slot->overflow = 1;
        return 0;
    }
    size_t needed = slot->body_len + n;
    if (needed > slot->body_cap) {
        size_t new_cap = slot->body_cap ? slot->body_cap : 4096u;
        while (new_cap < needed) {
            if (new_cap >= BLOOD_CURL_MAX_BODY / 2u) {
                new_cap = BLOOD_CURL_MAX_BODY;
                break;
            }
            new_cap *= 2u;
        }
        unsigned char *next = (unsigned char *)realloc(slot->body, new_cap);
        if (!next) {
            slot->overflow = 1;
            return 0;
        }
        slot->body = next;
        slot->body_cap = new_cap;
    }
    memcpy(slot->body + slot->body_len, ptr, n);
    slot->body_len += n;
    return n;
}

static size_t blood_write_header(char *ptr, size_t size, size_t count, void *opaque) {
    blood_curl_slot *slot = (blood_curl_slot *)opaque;
    if (size != 0 && count > SIZE_MAX / size) return 0;
    size_t n = size * count;
    static const char prefix[] = "x-request-id:";
    const size_t plen = sizeof(prefix) - 1;
    if (n >= plen) {
        int match = 1;
        for (size_t i = 0; i < plen; i++) {
            if (tolower((unsigned char)ptr[i]) != (unsigned char)prefix[i]) {
                match = 0;
                break;
            }
        }
        if (match) {
            size_t start = plen;
            while (start < n && (ptr[start] == ' ' || ptr[start] == '\t')) start++;
            size_t end = n;
            while (end > start && (ptr[end - 1] == '\r' || ptr[end - 1] == '\n' || ptr[end - 1] == ' ' || ptr[end - 1] == '\t')) {
                end--;
            }
            size_t vlen = end - start;
            if (vlen >= BLOOD_CURL_REQ_ID_CAP) vlen = BLOOD_CURL_REQ_ID_CAP - 1;
            memcpy(slot->req_id, ptr + start, vlen);
            slot->req_id[vlen] = '\0';
            slot->req_id_len = vlen;
        }
    }
    return n;
}

static int alloc_slot(void) {
    for (int i = 0; i < BLOOD_CURL_MAX_SLOTS; i++) {
        if (!g_slots[i].in_use) {
            memset(&g_slots[i], 0, sizeof(g_slots[i]));
            g_slots[i].in_use = 1;
            return i + 1;
        }
    }
    return -1;
}

static blood_curl_slot *get_slot(int64_t handle) {
    if (handle < 1 || handle > BLOOD_CURL_MAX_SLOTS) return NULL;
    blood_curl_slot *s = &g_slots[handle - 1];
    return s->in_use ? s : NULL;
}

/* Perform an HTTP(S) request.
 * extra_headers uses 0x1F (ASCII Unit Separator) between individual "Name: Value" lines.
 * Returns:
 *   >= 1 : valid response handle (must be released with blood_curl_free)
 *   -1   : network / transport error (detail in blood_curl_last_error)
 *   -2   : response body exceeded 32 MiB cap (never silently truncated)
 *   -3   : rejected invalid input (header injection / CR / LF / NUL / invalid method)
 */
int64_t blood_curl_perform(const unsigned char *url, size_t url_len,
                           const unsigned char *method, size_t method_len,
                           const unsigned char *body, size_t body_len,
                           const unsigned char *auth, size_t auth_len,
                           const unsigned char *extra_headers, size_t extra_headers_len) {
    if (!url || url_len == 0 || has_ctl_or_nul(url, url_len)) {
        set_last_err("invalid url");
        return -3;
    }
    if (!method || !valid_method(method, method_len)) {
        set_last_err("invalid HTTP method");
        return -3;
    }
    if (auth_len > 0 && (!auth || has_ctl_or_nul(auth, auth_len))) {
        set_last_err("invalid authorization header");
        return -3;
    }
    if (extra_headers_len > 0 && (!extra_headers || has_ctl_or_nul(extra_headers, extra_headers_len))) {
        set_last_err("invalid extra header");
        return -3;
    }

    int handle = alloc_slot();
    if (handle < 0) {
        set_last_err("too many active HTTP responses");
        return -1;
    }
    blood_curl_slot *slot = &g_slots[handle - 1];

    if (!g_easy_handle) {
        g_easy_handle = curl_easy_init();
        if (!g_easy_handle) {
            slot->in_use = 0;
            set_last_err("curl_easy_init failed");
            return -1;
        }
    } else {
        curl_easy_reset(g_easy_handle);
    }
    CURL *curl = g_easy_handle;

    char *url_copy = (char *)malloc(url_len + 1);
    char method_copy[20];
    if (!url_copy) {
        slot->in_use = 0;
        set_last_err("out of memory");
        return -1;
    }
    memcpy(url_copy, url, url_len);
    url_copy[url_len] = '\0';
    memcpy(method_copy, method, method_len);
    method_copy[method_len] = '\0';

    struct curl_slist *headers = NULL;
    struct curl_slist *next_hdr = NULL;
    int hdr_ok = 1;
    int has_content_type = 0;
    int has_accept = 0;
    int has_user_agent = 0;

    /* Parse optional \x1f-separated extra headers first so callers can override defaults cleanly. */
    if (extra_headers_len > 0) {
        size_t pos = 0;
        while (pos < extra_headers_len) {
            size_t end = pos;
            while (end < extra_headers_len && extra_headers[end] != 0x1f) end++;
            size_t hlen = end - pos;
            if (hlen > 0) {
                if (hlen >= 13 && strncasecmp((const char *)(extra_headers + pos), "content-type:", 13) == 0) has_content_type = 1;
                if (hlen >= 7 && strncasecmp((const char *)(extra_headers + pos), "accept:", 7) == 0) has_accept = 1;
                if (hlen >= 11 && strncasecmp((const char *)(extra_headers + pos), "user-agent:", 11) == 0) has_user_agent = 1;
                char *line = (char *)malloc(hlen + 1);
                if (!line) { hdr_ok = 0; break; }
                memcpy(line, extra_headers + pos, hlen);
                line[hlen] = '\0';
                next_hdr = curl_slist_append(headers, line);
                free(line);
                if (!next_hdr) { hdr_ok = 0; break; }
                headers = next_hdr;
            }
            pos = end + 1;
        }
    }

    if (hdr_ok && !has_accept) {
        next_hdr = curl_slist_append(headers, "accept: application/json");
        if (!next_hdr) hdr_ok = 0; else headers = next_hdr;
    }
    if (hdr_ok && !has_user_agent) {
        next_hdr = curl_slist_append(headers, "user-agent: arcmira-cli/0.6.6 (native)");
        if (!next_hdr) hdr_ok = 0; else headers = next_hdr;
    }
    if (hdr_ok && auth_len > 0) {
        const char *prefix = "authorization: Bearer ";
        const size_t plen = 22;
        char *line = (char *)malloc(plen + auth_len + 1);
        if (!line) {
            hdr_ok = 0;
        } else {
            memcpy(line, prefix, plen);
            memcpy(line + plen, auth, auth_len);
            line[plen + auth_len] = '\0';
            next_hdr = curl_slist_append(headers, line);
            free(line);
            if (!next_hdr) hdr_ok = 0; else headers = next_hdr;
        }
    }

    int is_write = (strcmp(method_copy, "POST") == 0 ||
                    strcmp(method_copy, "PUT") == 0 ||
                    strcmp(method_copy, "PATCH") == 0);
    if (hdr_ok && body_len > 0 && is_write && !has_content_type) {
        next_hdr = curl_slist_append(headers, "content-type: application/json");
        if (!next_hdr) hdr_ok = 0; else headers = next_hdr;
    }

    if (!hdr_ok) {
        curl_slist_free_all(headers);
        free(url_copy);
        slot->in_use = 0;
        set_last_err("out of memory building headers");
        return -1;
    }

    char errbuf[CURL_ERROR_SIZE];
    errbuf[0] = '\0';

    curl_easy_setopt(curl, CURLOPT_URL, url_copy);
    curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method_copy);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, blood_write_body);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, slot);
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, blood_write_header);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, slot);
    curl_easy_setopt(curl, CURLOPT_ERRORBUFFER, errbuf);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, 10000L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 60000L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
#ifdef CURLOPT_PROTOCOLS_STR
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https");
#endif
    if (body_len > 0 && is_write) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body);
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)body_len);
    }

    CURLcode code = curl_easy_perform(curl);
    long status = 0;
    if (code == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
    }

    curl_slist_free_all(headers);
    free(url_copy);

    if (slot->overflow) {
        free(slot->body);
        memset(slot, 0, sizeof(*slot));
        set_last_err("response body exceeded 32 MiB limit");
        return -2;
    }
    if (code != CURLE_OK) {
        free(slot->body);
        memset(slot, 0, sizeof(*slot));
        set_last_err(errbuf[0] ? errbuf : curl_easy_strerror(code));
        return -1;
    }

    slot->status = status;
    return (int64_t)handle;
}

int64_t blood_curl_status(int64_t handle) {
    blood_curl_slot *slot = get_slot(handle);
    return slot ? (int64_t)slot->status : -1;
}

int64_t blood_curl_body_len(int64_t handle) {
    blood_curl_slot *slot = get_slot(handle);
    return slot ? (int64_t)slot->body_len : -1;
}

int64_t blood_curl_copy_body(int64_t handle, unsigned char *out, size_t out_len) {
    blood_curl_slot *slot = get_slot(handle);
    if (!slot) return -1;
    size_t n = slot->body_len < out_len ? slot->body_len : out_len;
    if (n > 0 && out && slot->body) {
        memcpy(out, slot->body, n);
    }
    return (int64_t)n;
}

int64_t blood_curl_req_id_len(int64_t handle) {
    blood_curl_slot *slot = get_slot(handle);
    return slot ? (int64_t)slot->req_id_len : 0;
}

int64_t blood_curl_copy_req_id(int64_t handle, unsigned char *out, size_t out_len) {
    blood_curl_slot *slot = get_slot(handle);
    if (!slot) return 0;
    size_t n = slot->req_id_len < out_len ? slot->req_id_len : out_len;
    if (n > 0 && out) {
        memcpy(out, slot->req_id, n);
    }
    return (int64_t)n;
}

int64_t blood_curl_last_error(unsigned char *out, size_t out_len) {
    size_t n = g_last_err_len < out_len ? g_last_err_len : out_len;
    if (n > 0 && out) {
        memcpy(out, g_last_err, n);
    }
    return (int64_t)n;
}

int64_t blood_curl_free(int64_t handle) {
    blood_curl_slot *slot = get_slot(handle);
    if (!slot) return 0;
    free(slot->body);
    memset(slot, 0, sizeof(*slot));
    return 1;
}
