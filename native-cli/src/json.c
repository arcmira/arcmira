#include "json.h"

#include <math.h>

#include "num.h"

enum { MAX_DEPTH = 1000 };

typedef struct {
    const char *p, *end;
#ifndef __OPTIMIZE_SIZE__
    json *pool;
    size_t pool_left;
#endif
} reader;

#ifdef __OPTIMIZE_SIZE__
static inline json *alloc_json(reader *r) {
    (void)r;
    return NEW(json);
}

static COLD_NOINLINE void skip_space(reader *r) {
    if (r->p >= r->end || (unsigned char)*r->p > ' ') return;
    while (r->p < r->end && (*r->p == ' ' || *r->p == '\n' || *r->p == '\r' || *r->p == '\t')) r->p++;
}
#else
static NOINLINE json *refill_json(reader *r) {
    enum { JSON_SLAB = 64 };
    json *slab = arena_zero(JSON_SLAB * sizeof(json));
    r->pool = slab + 1;
    r->pool_left = JSON_SLAB - 1;
    return slab;
}

static inline json *alloc_json(reader *r) {
    if (r->pool_left) {
        r->pool_left--;
        return r->pool++;
    }
    return refill_json(r);
}

static NOINLINE const char *skip_ws_slow(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t')) p++;
    return p;
}

static inline const char *skip_ws(const char *p, const char *end) {
    return p < end && (unsigned char)*p <= ' ' ? skip_ws_slow(p, end) : p;
}

static inline void skip_space(reader *r) { r->p = skip_ws(r->p, r->end); }
#endif

// The first byte that is a quote, a backslash or a control character.
static const char *plain_end(const char *p, const char *end) {
    const uint64_t ones = 0x0101010101010101u, high = 0x8080808080808080u;
    for (uint64_t w; end - p >= 8; p += 8) {
        memcpy(&w, p, 8);
        uint64_t quote = w ^ ones * '"', slash = w ^ ones * '\\';
        uint64_t m = ((w - ones * 0x20) | (quote - ones) | (slash - ones)) & ~w & high;
        if (m) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
            return p + ((unsigned)__builtin_ctzll(m) >> 3);
#else
            break;
#endif
        }
    }
    while (p < end && *p != '"' && *p != '\\' && (unsigned char)*p >= 0x20) p++;
    return p;
}

static COLD_NOINLINE bool read_hex4(reader *r, unsigned *out) {
    if (r->end - r->p < 4) return false;
    *out = 0;
    for (int i = 0; i < 4; i++) {
        int d = hex_digit(*r->p++);
        if (d < 0) return false;
        *out = *out << 4 | (unsigned)d;
    }
    return true;
}

// A lone surrogate keeps its three-byte form, so that it can be written back as \udXXX.
static void put_code(buf *b, unsigned c) {
    int tail = c < 0x80 ? 0 : c < 0x800 ? 1 : c < 0x10000 ? 2 : 3;
    static const unsigned char lead[] = {0, 0xc0, 0xe0, 0xf0};
    put_c(b, (char)(lead[tail] | c >> 6 * tail));
    while (tail--) put_c(b, (char)(0x80 | (c >> 6 * tail & 0x3f)));
}

static bool read_escape(reader *r, buf *b) {
    if (r->p == r->end) return false;
    char c = *r->p++;
    switch (c) {
    case '"': case '\\': case '/': break;
    case 'b': c = '\b'; break;
    case 'f': c = '\f'; break;
    case 'n': c = '\n'; break;
    case 'r': c = '\r'; break;
    case 't': c = '\t'; break;
    case 'u': {
        unsigned code, low;
        if (!read_hex4(r, &code)) return false;
        reader ahead = {.p = r->p + 2, .end = r->end};
        if (code >> 10 == 0x36 && r->end - r->p >= 6 && r->p[0] == '\\' && r->p[1] == 'u' && read_hex4(&ahead, &low) &&
            low >> 10 == 0x37) {
            code = 0x10000 + ((code & 0x3ff) << 10) + (low & 0x3ff);
            r->p = ahead.p;
        }
        put_code(b, code);
        return true;
    }
    default: return false;
    }
    put_c(b, c);
    return true;
}

static NOINLINE bool read_string_escaped(reader *r, const char *start, sv *out) {
    buf b = {};
    for (;;) {
        put(&b, (sv){start, (size_t)(r->p - start)});
        if (r->p == r->end || (unsigned char)*r->p < 0x20) return false;
        if (*r->p++ == '"') break;
        if (!read_escape(r, &b)) return false;
        start = r->p;
        r->p = plain_end(r->p, r->end);
    }
    *out = buf_sv(&b);
    return true;
}

#ifndef __OPTIMIZE_SIZE__
static NOINLINE const char *read_str_escaped(const char *p, const char *end, const char *start, sv *out) {
    reader tmp = {.p = p, .end = end};
    return read_string_escaped(&tmp, start, out) ? tmp.p : nullptr;
}
#endif

static NOINLINE bool read_string(reader *r, sv *out, bool *plain) { // r->p is past the opening quote
    const char *start = r->p;
    const char *end = plain_end(start, r->end);
    if (end < r->end && *end == '"') {
        r->p = end + 1;
        *plain = true;
        *out = (sv){start, (size_t)(end - start)};
        return true;
    }
    r->p = end;
    *plain = false;
    return read_string_escaped(r, start, out);
}

static NOINLINE sv canonicalize_number(sv raw) {
    return num_sv(num_parse(raw));
}

HOT_INLINE const char *read_num_fast(const char *p, const char *end, sv *out) {
    const char *start = p;
    if (*p == '-') p++;
    const char *whole = p;
    while (p < end && is_digit(*p)) p++;
    ptrdiff_t whole_digits = p - whole;
    if (!whole_digits || (whole_digits > 1 && *whole == '0')) return nullptr;
    bool zero_whole = *whole == '0';
    ptrdiff_t fraction_digits = 0, leading_zeros = 0;
    if (p < end && *p == '.') {
        const char *fraction = ++p;
        while (p < end && is_digit(*p)) p++;
        fraction_digits = p - fraction;
        if (!fraction_digits) return nullptr;
        while (leading_zeros < fraction_digits && fraction[leading_zeros] == '0') leading_zeros++;
    }
    // Up to 15 significant digits with no exponent and no spare zero is already how JavaScript
    // spells the number, because such a decimal survives the trip through a double.
    bool canonical = whole_digits + fraction_digits <= 15;
    if (fraction_digits) canonical = canonical && p[-1] != '0' && !(zero_whole && leading_zeros > 5);
    else canonical = canonical && !(zero_whole && *start == '-');
    if (p < end && (*p == 'e' || *p == 'E')) {
        canonical = false;
        p++;
        if (p < end && (*p == '-' || *p == '+')) p++;
        const char *digits = p;
        while (p < end && is_digit(*p)) p++;
        if (p == digits) return nullptr;
    }
    *out = (sv){start, (size_t)(p - start)};
    if (!canonical) *out = canonicalize_number(*out);
    return p;
}

static bool read_number(reader *r, sv *out) {
    const char *next = read_num_fast(r->p, r->end, out);
    if (!next) return false;
    r->p = next;
    return true;
}

// Array-index keys ("0", "17") sort before all others in a JavaScript object.
static bool index_key(sv key, uint64_t *out) {
    if (!key.n || key.n > 10 || (key.n > 1 && key.p[0] == '0')) return false;
    *out = 0;
    for (size_t i = 0; i < key.n; i++) {
        if (!is_digit(key.p[i])) return false;
        *out = *out * 10 + (uint64_t)(key.p[i] - '0');
    }
    return *out < UINT32_MAX;
}

static COLD_NOINLINE void link_member(json *object, json *item, json **tail) {
    uint64_t index, other;
    if (index_key(item->key, &index)) {
        json **at = &object->child;
        while (*at && index_key((*at)->key, &other) && other < index) at = &(*at)->next;
        item->next = *at;
        *at = item;
    } else {
        *tail = item;
    }
    object->len++;
}

static json **last_link(json *v) {
    json **tail = &v->child;
    while (*tail) tail = &(*tail)->next;
    return tail;
}

static NOINLINE json *find_member(const json *object, sv key) {
    for (json *m = object->child; m; m = m->next)
        if (sv_eq(m->key, key)) return m;
    return nullptr;
}

static void take_value(json *into, const json *from) {
    into->type = from->type;
    into->child = from->child;
    into->val = from->val;
    into->len = from->len;
    into->val_plain = from->val_plain;
}

#ifdef __OPTIMIZE_SIZE__
static COLD_NOINLINE bool read_literal(reader *r, json *v, json_type type, const char *word) {
    size_t n = strlen(word);
    v->type = type;
    if ((size_t)(r->end - r->p) < n || memcmp(r->p, word, n) != 0) return false;
    r->p += n;
    return true;
}

static bool read_value(reader *r, json *v, int depth);
#else
static inline bool read_lit_n(reader *r, json *v, json_type type, const char *word, size_t n) {
    v->type = type;
    if ((size_t)(r->end - r->p) < n || memcmp(r->p, word, n) != 0) return false;
    r->p += n;
    return true;
}
#endif

static bool read_members(reader *r, json *v, int depth) {
    bool object = v->type == J_OBJ;
    char close = object ? '}' : ']';
    json **tail = &v->child;
    uint64_t seen = 0; // a filter on key hashes, so that few keys need the duplicate search
#ifdef __OPTIMIZE_SIZE__
    skip_space(r);
    if (r->p < r->end && *r->p == close) return r->p++, true;
    for (;;) {
        json *item = alloc_json(r);
        if (object) {
            skip_space(r);
            if (r->p == r->end || *r->p++ != '"' || !read_string(r, &item->key, &item->key_plain)) return false;
            skip_space(r);
            if (r->p == r->end || *r->p++ != ':') return false;
        }
        if (!read_value(r, item, depth + 1)) return false;
        if (object) {
            uint64_t hash = item->key.n;
            for (size_t i = 0; i < item->key.n; i++) hash = hash * 31 + (unsigned char)item->key.p[i];
            uint64_t bit = 1ull << (hash * 0x9e3779b97f4a7c15u >> 58);
            json *old = seen & bit ? find_member(v, item->key) : nullptr;
            seen |= bit;
            if (old) {
                take_value(old, item);
            } else {
                link_member(v, item, tail);
                while (*tail) tail = &(*tail)->next;
            }
        } else {
            *tail = item;
            tail = &item->next;
            v->len++;
        }
        skip_space(r);
        if (r->p == r->end) return false;
        char c = *r->p++;
        if (c == close) return true;
        if (c != ',') return false;
    }
#else
    const char *p = r->p, *end = r->end;
    p = skip_ws(p, end);
    if (p < end && *p == close) {
        r->p = p + 1;
        return true;
    }
    if (depth >= MAX_DEPTH) return false;
    for (;;) {
        json *item = alloc_json(r);
        if (object) {
            p = skip_ws(p, end);
            if (p == end || *p++ != '"') return false;
            const char *q = plain_end(p, end);
            if (q < end && *q == '"') {
                item->key = (sv){p, (size_t)(q - p)};
                item->key_plain = true;
                p = q + 1;
            } else {
                item->key_plain = false;
                p = read_str_escaped(q, end, p, &item->key);
                if (!p) return false;
            }
            p = skip_ws(p, end);
            if (p == end || *p++ != ':') return false;
        }
        p = skip_ws(p, end);
        if (p == end) return false;
        char vc = *p;
        if (vc == '{' || vc == '[') {
            item->type = vc == '{' ? J_OBJ : J_ARR;
            r->p = p + 1;
            if (!read_members(r, item, depth + 1)) return false;
            p = r->p;
        } else if (vc == '"') {
            p++;
            item->type = J_STR;
            const char *q = plain_end(p, end);
            if (q < end && *q == '"') {
                item->val = (sv){p, (size_t)(q - p)};
                item->val_plain = true;
                p = q + 1;
            } else {
                item->val_plain = false;
                p = read_str_escaped(q, end, p, &item->val);
                if (!p) return false;
            }
        } else if (vc == 't') {
            if ((size_t)(end - p) < 4 || memcmp(p, "true", 4) != 0) return false;
            item->type = J_TRUE;
            p += 4;
        } else if (vc == 'f') {
            if ((size_t)(end - p) < 5 || memcmp(p, "false", 5) != 0) return false;
            item->type = J_FALSE;
            p += 5;
        } else if (vc == 'n') {
            if ((size_t)(end - p) < 4 || memcmp(p, "null", 4) != 0) return false;
            item->type = J_NULL;
            p += 4;
        } else {
            item->type = J_NUM;
            p = read_num_fast(p, end, &item->val);
            if (!p) return false;
        }
        if (object) {
            uint64_t h = item->key.n;
            if (h >= 4) {
                uint32_t a, b;
                memcpy(&a, item->key.p, 4);
                memcpy(&b, item->key.p + h - 4, 4);
                h ^= (uint64_t)a | ((uint64_t)b << 32);
            } else if (h) {
                h ^= (uint64_t)(unsigned char)item->key.p[0] | ((uint64_t)(unsigned char)item->key.p[h - 1] << 8);
            }
            uint64_t bit = 1ull << (h * 0x9e3779b97f4a7c15u >> 58);
            json *old = seen & bit ? find_member(v, item->key) : nullptr;
            seen |= bit;
            if (old) {
                take_value(old, item);
            } else if (item->key.n && is_digit(item->key.p[0])) {
                link_member(v, item, tail);
                while (*tail) tail = &(*tail)->next;
            } else {
                *tail = item;
                tail = &item->next;
                v->len++;
            }
        } else {
            *tail = item;
            tail = &item->next;
            v->len++;
        }
        p = skip_ws(p, end);
        if (p == end) return false;
        char c = *p++;
        if (c == close) {
            r->p = p;
            return true;
        }
        if (c != ',') return false;
    }
#endif
}

static bool read_value(reader *r, json *v, int depth) {
    skip_space(r);
    if (r->p == r->end || depth > MAX_DEPTH) return false;
    switch (*r->p) {
    case '"':
        r->p++;
        v->type = J_STR;
        return read_string(r, &v->val, &v->val_plain);
    case '{':
    case '[':
        v->type = *r->p++ == '{' ? J_OBJ : J_ARR;
        return read_members(r, v, depth);
#ifdef __OPTIMIZE_SIZE__
    case 't': return read_literal(r, v, J_TRUE, "true");
    case 'f': return read_literal(r, v, J_FALSE, "false");
    case 'n': return read_literal(r, v, J_NULL, "null");
#else
    case 't': return read_lit_n(r, v, J_TRUE, "true", 4);
    case 'f': return read_lit_n(r, v, J_FALSE, "false", 5);
    case 'n': return read_lit_n(r, v, J_NULL, "null", 4);
#endif
    default: v->type = J_NUM; return read_number(r, &v->val);
    }
}

json *json_parse(sv text) {
    reader r = {.p = text.p, .end = text.p + text.n};
    json *v = alloc_json(&r);
    if (!read_value(&r, v, 0)) return nullptr;
    skip_space(&r);
    return r.p == r.end ? v : nullptr;
}

const json *json_get(const json *v, const char *path) {
    while (v) {
        const char *dot = strchr(path, '.');
        sv key = dot ? (sv){path, (size_t)(dot - path)} : sv_c(path);
        v = v->type == J_OBJ ? find_member(v, key) : nullptr;
        if (!dot) break;
        path = dot + 1;
    }
    return v;
}

double json_num(const json *v) {
    return v && v->type == J_NUM ? num_from_js(v->val) : NAN;
}

bool json_truthy(const json *v) {
    if (json_nullish(v) || v->type == J_FALSE) return false;
    if (v->type == J_STR) return v->val.n > 0;
    if (v->type != J_NUM) return true;
    return !sv_is(v->val, "0");
}

bool json_same(const json *a, const json *b) {
    if (!a || !b) return a == b;
    return a->type == b->type && a->type < J_ARR && sv_eq(a->val, b->val);
}

sv json_text(const json *v) {
    if (!v) return SV("undefined");
    switch (v->type) {
    case J_NULL: return SV("null");
    case J_FALSE: return SV("false");
    case J_TRUE: return SV("true");
    case J_NUM: return v->val;
    case J_OBJ: return SV("[object Object]");
    case J_ARR: {
        buf b = {};
        for (const json *i = v->child; i; i = i->next) {
            if (i != v->child) put_c(&b, ',');
            if (!json_nullish(i)) put(&b, json_text(i));
        }
        return buf_sv(&b);
    }
    case J_STR: break;
    }
    if (v->val_plain) return v->val;
    // A lone surrogate prints as U+FFFD.
    buf b = {};
    for (size_t i = 0; i < v->val.n; i++) {
        bool lone = v->val.p[i] == '\xed' && (unsigned char)v->val.p[i + 1] >= 0xa0;
        if (lone) PUT(&b, "\xef\xbf\xbd"), i += 2;
        else put_c(&b, v->val.p[i]);
    }
    return buf_sv(&b);
}

json *json_new(json_type type) {
    json *v = NEW(json);
    v->type = type;
    return v;
}

json *json_str(sv s) {
    json *v = json_new(J_STR);
    v->val = s;
    return v;
}

json *json_str_c(const char *s) { return json_str(sv_c(s)); }

json *json_number(double n) {
    json *v = json_new(J_NUM);
    v->val = num_sv(n);
    return v;
}

void json_push(json *array, json *item) {
    *last_link(array) = item;
    array->len++;
}

void json_set(json *object, sv key, json *item) {
    json *old = find_member(object, key);
    if (old) {
        take_value(old, item);
        return;
    }
    item->key = key;
    link_member(object, item, last_link(object));
}

void json_set_c(json *object, const char *key, json *item) { json_set(object, sv_c(key), item); }

void json_drop(json *object, sv key) {
    for (json **at = &object->child; *at; at = &(*at)->next) {
        if (!sv_eq((*at)->key, key)) continue;
        *at = (*at)->next;
        object->len--;
        return;
    }
}

static void put_u_escape(buf *b, unsigned code) {
    static const char hex[] = "0123456789abcdef";
    char out[6] = {'\\', 'u', hex[code >> 12], hex[code >> 8 & 15], hex[code >> 4 & 15], hex[code & 15]};
    put(b, (sv){out, 6});
}

void put_json_string(buf *b, sv s) {
    put_c(b, '"');
    size_t i = 0;
    while (i < s.n) {
        size_t run_start = i;
#ifndef __OPTIMIZE_SIZE__
        const uint64_t ones = 0x0101010101010101u, high = 0x8080808080808080u;
        for (uint64_t w; s.n - i >= 8; i += 8) {
            memcpy(&w, s.p + i, 8);
            uint64_t quote = w ^ ones * '"', slash = w ^ ones * '\\';
            if (((((w - ones * 0x20) | (quote - ones) | (slash - ones)) & ~w) | w) & high) break;
        }
#endif
        while (i < s.n) {
            unsigned char c = (unsigned char)s.p[i];
            if (c < 0x20 || c >= 0x80 || c == '"' || c == '\\') break;
            i++;
        }
        if (i > run_start) put(b, (sv){s.p + run_start, i - run_start});
        if (i >= s.n) break;
        unsigned char c = (unsigned char)s.p[i++];
        const char *at = c < 0x20 ? strchr("\bb\tt\nn\ff\rr", c) : nullptr;
        if (c == '"' || c == '\\' || (at && c)) {
            put_c(b, '\\');
            put_c(b, at ? at[1] : (char)c);
        } else if (c < 0x20) {
            put_u_escape(b, c);
        } else if (c == 0xed && i + 1 < s.n && (unsigned char)s.p[i] >= 0xa0) {
            put_u_escape(b, 0xd000u | ((unsigned char)s.p[i] & 0x3fu) << 6 | ((unsigned char)s.p[i + 1] & 0x3fu));
            i += 2;
        } else {
            put_c(b, (char)c);
        }
    }
    put_c(b, '"');
}

#ifdef __OPTIMIZE_SIZE__
static COLD_NOINLINE void put_text(buf *b, sv s, bool plain) {
    if (!plain) {
        put_json_string(b, s);
        return;
    }
    buf_need(b, s.n + 2);
    b->p[b->n++] = '"';
    if (s.n) memcpy(b->p + b->n, s.p, s.n);
    b->n += s.n;
    b->p[b->n++] = '"';
}

static COLD_NOINLINE void put_break(buf *b, size_t indent) {
    buf_need(b, indent + 1);
    b->p[b->n++] = '\n';
    memset(b->p + b->n, ' ', indent);
    b->n += indent;
}

static void write_json(buf *b, const json *v, size_t step, size_t indent) {
    if (v->type < J_ARR) {
        bool infinite = v->type == J_NUM && v->val.p[v->val.n - 1] == 'y';
        if (v->type == J_STR) put_text(b, v->val, v->val_plain);
        else put(b, infinite ? SV("null") : json_text(v));
        return;
    }
    bool object = v->type == J_OBJ;
    put_c(b, object ? '{' : '[');
    for (const json *i = v->child; i; i = i->next) {
        if (i != v->child) put_c(b, ',');
        if (step) put_break(b, indent + step);
        if (object) {
            put_text(b, i->key, i->key_plain);
            put_c(b, ':');
            if (step) put_c(b, ' ');
        }
        write_json(b, i, step, indent + step);
    }
    if (step && v->child) put_break(b, indent);
    put_c(b, object ? '}' : ']');
}
#else
static inline void ensure_room(buf *b, size_t extra) {
    if (b->cap - b->n < extra) buf_need(b, extra);
}

static inline void put_c_fast(buf *b, char c) {
    if (b->n == b->cap) buf_need(b, 64);
    b->p[b->n++] = c;
}

static inline void put_text_fast(buf *b, sv s, bool plain) {
    if (!plain) {
        put_json_string(b, s);
        return;
    }
    ensure_room(b, s.n + 4);
    char *dst = b->p + b->n;
    *dst++ = '"';
    if (s.n) memcpy(dst, s.p, s.n);
    dst[s.n] = '"';
    b->n += s.n + 2;
}

static NOINLINE void put_break_slow(buf *b, size_t indent) {
    buf_need(b, indent + 4);
    b->p[b->n] = '\n';
    memset(b->p + b->n + 1, ' ', indent);
    b->n += indent + 1;
}

static inline void put_break_fast(buf *b, size_t indent) {
    static const char NL_SPACES[66] = "\n                                                                ";
    if (indent <= 64 && b->cap - b->n >= indent + 4) {
        memcpy(b->p + b->n, NL_SPACES, indent + 1);
        b->n += indent + 1;
        return;
    }
    put_break_slow(b, indent);
}

static void write_json(buf *b, const json *v, size_t step, size_t indent) {
    switch (v->type) {
    case J_STR: put_text_fast(b, v->val, v->val_plain); return;
    case J_NUM: {
        sv s = v->val.p[v->val.n - 1] == 'y' ? SV("null") : v->val;
        ensure_room(b, s.n + 2);
        memcpy(b->p + b->n, s.p, s.n);
        b->n += s.n;
        return;
    }
    case J_TRUE: ensure_room(b, 6); memcpy(b->p + b->n, "true", 4); b->n += 4; return;
    case J_FALSE: ensure_room(b, 6); memcpy(b->p + b->n, "false", 5); b->n += 5; return;
    case J_NULL: ensure_room(b, 6); memcpy(b->p + b->n, "null", 4); b->n += 4; return;
    case J_OBJ: {
        put_c_fast(b, '{');
        size_t inner = indent + step;
        for (const json *i = v->child; i; i = i->next) {
            if (i != v->child) put_c_fast(b, ',');
            if (step) put_break_fast(b, inner);
            if (i->key_plain) {
                ensure_room(b, i->key.n + 6);
                char *dst = b->p + b->n;
                *dst++ = '"';
                if (i->key.n) memcpy(dst, i->key.p, i->key.n);
                dst += i->key.n;
                *dst++ = '"';
                *dst++ = ':';
                if (step) *dst++ = ' ';
                b->n = (size_t)(dst - b->p);
            } else {
                put_json_string(b, i->key);
                ensure_room(b, 4);
                b->p[b->n++] = ':';
                if (step) b->p[b->n++] = ' ';
            }
            write_json(b, i, step, inner);
        }
        if (step && v->child) put_break_fast(b, indent);
        put_c_fast(b, '}');
        return;
    }
    case J_ARR: {
        put_c_fast(b, '[');
        size_t inner = indent + step;
        for (const json *i = v->child; i; i = i->next) {
            if (i != v->child) put_c_fast(b, ',');
            if (step) put_break_fast(b, inner);
            write_json(b, i, step, inner);
        }
        if (step && v->child) put_break_fast(b, indent);
        put_c_fast(b, ']');
        return;
    }
    }
}
#endif

void put_json(buf *b, const json *v) { write_json(b, v, 0, 0); }
void put_json_pretty(buf *b, const json *v) { write_json(b, v, 2, 0); }
