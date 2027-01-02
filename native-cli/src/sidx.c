#include "sidx.h"

#include "num.h"

typedef unsigned __int128 u128;

enum : uint64_t { MAX_SAFE = 9'007'199'254'740'991ull };

typedef struct {
    u128 ticks;
    uint64_t offset;
    double time; // seconds
    uint32_t size, duration;
    bool sap;
} segment;

typedef struct {
    sv type;
    uint64_t start, body, end;
} box;

typedef struct {
    u128 offset, ticks;
    const unsigned char *at;
    uint32_t left, timescale;
} walker;

static inline uint32_t be32(const unsigned char *p) {
    uint32_t v;
    memcpy(&v, p, 4);
    return __builtin_bswap32(v);
}
static inline uint64_t be64(const unsigned char *p) {
    uint64_t v;
    memcpy(&v, p, 8);
    return __builtin_bswap64(v);
}
static const unsigned char *bytes(sv data, uint64_t at) { return (const unsigned char *)data.p + at; }

static sv latin1(sv s) { // String.fromCharCode of each byte
    buf b = {};
    for (size_t i = 0; i < s.n; i++) {
        unsigned char c = (unsigned char)s.p[i];
        if (c >= 0x80) put_c(&b, (char)(0xc0 | c >> 6));
        put_c(&b, (char)(c >= 0x80 ? 0x80 | (c & 0x3f) : c));
    }
    return buf_sv(&b);
}

// The box at `at`. A box that does not fit its header leaves `type` empty.
static const char *read_box(sv data, uint64_t at, box *out) {
    *out = (box){.start = at};
    if (data.n - at < 8) return nullptr;
    uint32_t size = be32(bytes(data, at));
    sv type = {data.p + at + 4, 4};
    out->body = at + 8;
    out->end = at + size;
    if (size == 0) {
        out->end = data.n;
    } else if (size == 1) {
        if (data.n - at < 16) return nullptr;
        uint64_t large = be64(bytes(data, at + 8));
        if (large < 16) return sv_z(FMT("malformed extended ISO box \"%\"", latin1(type)));
        if (large > MAX_SAFE - at) return "sidx box end exceeds safe integer range";
        out->body = at + 16;
        out->end = at + large;
    } else if (size < 8) {
        return sv_z(FMT("malformed ISO box \"%\" size %", latin1(type), num_text(size)));
    }
    out->type = type;
    return nullptr;
}

// Walk the top-level boxes up to the sidx, noting where the init boxes end.
static COLD_NOINLINE const char *find_sidx(sv data, box *found, uint64_t *init_end) {
    *init_end = 0;
    for (uint64_t at = 0; at + 8 <= data.n;) {
        const char *error = read_box(data, at, found);
        if (error) return error;
        if (!found->type.n) break;
        if (sv_is(found->type, "sidx")) return nullptr;
        if ((sv_is(found->type, "ftyp") || sv_is(found->type, "moov")) && found->end > *init_end)
            *init_end = found->end;
        if (found->end <= at || found->end > data.n) break;
        at = found->end;
    }
    return "sidx box not found";
}

static COLD_NOINLINE const char *open_sidx(sv data, const box *b, walker *w) {
    if (b->end > data.n) return "sidx box truncated";
    if (b->body + 12 > b->end) return "sidx header truncated";
    const unsigned char *p = bytes(data, b->body);
    unsigned version = p[0];
    if (version > 1) return sv_z(FMT("unsupported sidx version %", num_text(version)));
    w->timescale = be32(p + 8);
    if (!w->timescale) return "sidx timescale cannot be zero";
    size_t field = version ? 8 : 4;
    uint64_t entries = b->body + 12 + field * 2 + 4;
    if (entries > b->end) return "sidx timing fields truncated";
    p += 12;
    w->ticks = version ? be64(p) : be32(p);
    w->offset = (u128)b->end + (version ? be64(p + field) : be32(p + field));
    p += field * 2;
    w->left = (uint32_t)p[2] << 8 | p[3];
    w->at = p + 4;
    if (entries + (uint64_t)w->left * 12 > b->end) return "sidx entries truncated";
    return nullptr;
}

// The next media segment, skipping references to other index boxes. False at the end or on error.
static COLD_NOINLINE bool next_segment(walker *w, segment *out, const char **error) {
    while (w->left) {
        uint32_t ref = be32(w->at), duration = be32(w->at + 4), sap = be32(w->at + 8);
        w->at += 12;
        w->left--;
        u128 offset = w->offset, ticks = w->ticks;
        w->offset += ref & 0x7fffffff;
        w->ticks += duration;
        if (ref >> 31) continue;
        if (!ref) return *error = "sidx segment is empty", false;
        if (offset > MAX_SAFE) return *error = "sidx offset exceeds safe integer range", false;
        if (offset + ref - 1 > MAX_SAFE) return *error = "sidx segment end exceeds safe integer range", false;
        *out = (segment){.offset = (uint64_t)offset, .size = ref & 0x7fffffff, .duration = duration, .ticks = ticks,
                         .sap = sap >> 31};
        return true;
    }
    return false;
}

#ifdef __OPTIMIZE_SIZE__
static COLD_NOINLINE char *fmt_ratio_oz(char *dst, u128 ticks, uint32_t ts) {
    if (ticks <= MAX_SAFE) {
        uint64_t t = (uint64_t)ticks, q = t / ts, rem = t - q * ts;
        if (!rem) return fmt_u64(dst, q);
        if (q < 100'000'000ull) {
            uint64_t scaled = rem * 1'000'000ull, frac = scaled / ts;
            if (frac * ts == scaled) {
                dst = fmt_u64(dst, q);
                *dst++ = '.';
                uint32_t f = (uint32_t)frac;
                for (int i = 5; i >= 0; i--, f /= 10u) dst[i] = (char)('0' + f % 10u);
                char *end = dst + 6;
                while (end[-1] == '0') end--;
                return end;
            }
        }
    }
    return dst + num_format(dst, (double)ticks / ts);
}

static COLD_NOINLINE void put_segment(buf *b, const segment *s, uint32_t timescale) {
    buf_need(b, 160);
    char *dst = b->p + b->n;
    memcpy(dst, "{\"offset\":", 10);
    dst = fmt_u64(dst + 10, s->offset);
    memcpy(dst, ",\"size\":", 8);
    dst = fmt_u64(dst + 8, s->size);
    memcpy(dst, ",\"duration\":", 12);
    dst = fmt_ratio_oz(dst + 12, s->duration, timescale);
    memcpy(dst, ",\"time\":", 8);
    dst = fmt_ratio_oz(dst + 8, s->ticks, timescale);
    const char *tail = s->sap ? ",\"startsWithSap\":true}" : ",\"startsWithSap\":false}";
    size_t tn = s->sap ? 22 : 23;
    memcpy(dst, tail, tn);
    b->n = (size_t)(dst + tn - b->p);
}
#else
static inline uint32_t gcd_u32(uint32_t a, uint32_t b) {
    while (b) {
        uint32_t t = a % b;
        a = b;
        b = t;
    }
    return a;
}

static inline char *fmt_u32_4s(char *dst, uint32_t v) {
    uint32_t h = v / 100u, l = v - h * 100u;
    memcpy(dst, DIGITS2 + h * 2u, 2);
    memcpy(dst + 2, DIGITS2 + l * 2u, 2);
    return dst + 4;
}

// Compact inline decimal formatter for uint32_t < 10^8 (zero memory loads for 1-digit numbers).
static inline char *fmt_u32_lt1e8(char *dst, uint32_t x) {
    if (x < 10000u) {
        if (x < 10u) { *dst++ = (char)('0' + x); return dst; }
        if (x < 100u) { memcpy(dst, DIGITS2 + x * 2u, 2); return dst + 2; }
        uint32_t hi = x / 100u, lo = x - hi * 100u;
        if (hi < 10u) *dst++ = (char)('0' + hi);
        else { memcpy(dst, DIGITS2 + hi * 2u, 2); dst += 2; }
        memcpy(dst, DIGITS2 + lo * 2u, 2);
        return dst + 2;
    }
    uint32_t hi = x / 10000u, lo = x - hi * 10000u;
    if (hi < 10u) { *dst++ = (char)('0' + hi); }
    else if (hi < 100u) { memcpy(dst, DIGITS2 + hi * 2u, 2); dst += 2; }
    else {
        uint32_t h1 = hi / 100u, h2 = hi - h1 * 100u;
        if (h1 < 10u) *dst++ = (char)('0' + h1);
        else { memcpy(dst, DIGITS2 + h1 * 2u, 2); dst += 2; }
        memcpy(dst, DIGITS2 + h2 * 2u, 2);
        dst += 2;
    }
    return fmt_u32_4s(dst, lo);
}

static inline char *fmt_u32_fast(char *dst, uint32_t x) {
    if (x < 100000000u) return fmt_u32_lt1e8(dst, x);
    uint32_t hi = x / 100000000u; // 1..42
    uint32_t lo = x - hi * 100000000u;
    if (hi < 10u) *dst++ = (char)('0' + hi);
    else { memcpy(dst, DIGITS2 + hi * 2u, 2); dst += 2; }
    uint32_t a = lo / 10000u;
    return fmt_u32_4s(fmt_u32_4s(dst, a), lo - a * 10000u);
}

static inline char *fmt_u64_fast(char *dst, uint64_t v) {
    if (v <= 0xffffffffull) return fmt_u32_fast(dst, (uint32_t)v);
    return fmt_u64(dst, v);
}

// Packed 4-byte lookup for optional '.' + 2-digit fractional prefix (0..99):
// bytes [0..2] = {'.', '0'+i/10, '0'+i%10}, byte [3] = trimmed length (0 for 0, 2 for 10..90, 3 otherwise).
#define F2P(i) ((uint32_t)'.' | ((uint32_t)('0' + (i) / 10) << 8) | ((uint32_t)('0' + (i) % 10) << 16) | \
                ((uint32_t)((i) == 0 ? 0 : (i) % 10 == 0 ? 2 : 3) << 24))
#define F2P10(b) F2P(b), F2P((b)+1), F2P((b)+2), F2P((b)+3), F2P((b)+4), \
                 F2P((b)+5), F2P((b)+6), F2P((b)+7), F2P((b)+8), F2P((b)+9)

static const uint32_t FRAC2_PACK[100] = {
    F2P10(0),  F2P10(10), F2P10(20), F2P10(30), F2P10(40),
    F2P10(50), F2P10(60), F2P10(70), F2P10(80), F2P10(90),
};
#undef F2P10
#undef F2P

// Single-load, single-store branchless append of optional '.' + frac*10^-6 (0 <= frac <= 999999).
static inline char *fmt_frac6_opt(char *dst, uint32_t frac) {
    uint32_t hi2 = frac / 10000u;
    uint32_t r4 = frac - hi2 * 10000u;
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    uint32_t w = FRAC2_PACK[hi2];
    memcpy(dst, &w, 4);
    if (!r4) return dst + (w >> 24);
    uint32_t mid2 = r4 / 100u;
    uint32_t lo2 = r4 - mid2 * 100u;
    memcpy(dst + 3, DIGITS2 + mid2 * 2u, 2);
    if (!lo2) return dst + 2u + (FRAC2_PACK[mid2] >> 24);
    memcpy(dst + 5, DIGITS2 + lo2 * 2u, 2);
    return dst + 4u + (FRAC2_PACK[lo2] >> 24);
#else
    dst[0] = '.';
    memcpy(dst + 1, DIGITS2 + hi2 * 2u, 2);
    if (!r4) return dst + (FRAC2_PACK[hi2] >> 24);
    uint32_t mid2 = r4 / 100u;
    uint32_t lo2 = r4 - mid2 * 100u;
    memcpy(dst + 3, DIGITS2 + mid2 * 2u, 2);
    if (!lo2) return dst + 2u + (FRAC2_PACK[mid2] >> 24);
    memcpy(dst + 5, DIGITS2 + lo2 * 2u, 2);
    return dst + 4u + (FRAC2_PACK[lo2] >> 24);
#endif
}

// Exact shortest decimal fallback for non-terminating or large (>= 10^8) ratios.
static NOINLINE char *fmt_ratio_slow(char *dst, uint64_t ticks, uint32_t ts) {
    return dst + num_format(dst, (double)ticks / (double)ts);
}

static inline char *fmt_ratio_fast(char *dst, uint64_t q, uint64_t rem, uint64_t ticks, uint32_t ts) {
    if (!rem) return fmt_u64_fast(dst, q);
    if (q < 100'000'000ull) {
        uint64_t scaled = rem * 1'000'000ull;
        uint64_t frac = scaled / ts;
        if (frac * ts == scaled) return fmt_frac6_opt(fmt_u32_lt1e8(dst, (uint32_t)q), (uint32_t)frac);
    }
    return fmt_ratio_slow(dst, ticks, ts);
}

static const char SAP_FULL[2][24] = {
    ",\"startsWithSap\":false}",
    ",\"startsWithSap\":true} ",
};

typedef struct {
    const unsigned char *at;
    char *dst;
    uint64_t offset, time_q;
    uint32_t time_frac;
} sidx_leaf_state;

// Pure-leaf (zero function calls) hot loop for exact-decimal segments with ts >= 43, <4GB offset, <10^8s time.
// Tracks only (offset, time_q, time_frac); caller reconstructs time_rem & ticks algebraically on exit.
static NOINLINE void sidx_refs_leaf(sidx_leaf_state *st, const unsigned char *at_end, uint32_t ts, uint32_t den,
                                    uint32_t num) {
    const unsigned char *at = st->at;
    char *dst = st->dst;
    uint64_t offset = st->offset;
    uint32_t time_q = (uint32_t)st->time_q;
    uint32_t time_frac = st->time_frac;
    while (at < at_end) {
        if (offset > 0xffffffffull || time_q >= 100'000'000u) break;
        uint32_t ref = be32(at);
        uint32_t dur = be32(at + 4);
        uint32_t dq = dur / ts;
        uint32_t dr = dur - dq * ts;
        uint32_t dk = dr / den;
        if (!ref || dk * den != dr) break;
        uint32_t dur_frac = dk * num;
        uint32_t sz = ref & 0x7fffffffu;
        if (!(ref >> 31)) {
            memcpy(dst, ",{\"offset\": ", 12);
            dst = fmt_u32_fast(dst + 11, (uint32_t)offset);
            memcpy(dst, ",\"size\":", 8);
            dst = fmt_u32_fast(dst + 8, sz);
            memcpy(dst, ",\"duration\":", 12);
            dst = fmt_frac6_opt(fmt_u32_lt1e8(dst + 12, dq), dur_frac);
            memcpy(dst, ",\"time\":", 8);
            dst = fmt_frac6_opt(fmt_u32_lt1e8(dst + 8, time_q), time_frac);
            uint32_t is_sap = (uint32_t)at[8] >> 7;
            memcpy(dst, SAP_FULL[is_sap], 24);
            dst += 23u - is_sap;
        }
        offset += sz;
        uint32_t nf = time_frac + dur_frac;
        uint32_t wrap = (uint32_t)(nf >= 1'000'000u);
        time_q += dq + wrap;
        time_frac = nf >= 1'000'000u ? nf - 1'000'000u : nf;
        at += 12;
    }
    st->at = at;
    st->dst = dst;
    st->offset = offset;
    st->time_q = time_q;
    st->time_frac = time_frac;
}

static void put_segment(buf *b, const segment *s, uint32_t timescale) {
    buf_need(b, 168);
    char *dst = b->p + b->n;
    memcpy(dst, "{\"offset\":", 10);
    dst = fmt_u64_fast(dst + 10, s->offset);
    memcpy(dst, ",\"size\":", 8);
    dst = fmt_u64_fast(dst + 8, s->size);
    memcpy(dst, ",\"duration\":", 12);
    uint32_t dq = s->duration / timescale;
    dst = fmt_ratio_fast(dst + 12, dq, s->duration - dq * timescale, s->duration, timescale);
    memcpy(dst, ",\"time\":", 8);
    dst += 8;
    if (s->ticks <= MAX_SAFE) {
        uint64_t t = (uint64_t)s->ticks;
        uint64_t tq = t / timescale;
        dst = fmt_ratio_fast(dst, tq, t - tq * timescale, t, timescale);
    } else {
        dst += num_format(dst, (double)s->ticks / timescale);
    }
    uint32_t is_sap = (uint32_t)s->sap;
    memcpy(dst, SAP_FULL[is_sap], 24);
    b->n = (size_t)(dst + 23u - is_sap - b->p);
}
#endif

const char *sidx_put_refs(buf *out, sv data) {
    box b;
    uint64_t init_end;
    walker w = {};
    const char *error = find_sidx(data, &b, &init_end);
    if (!error) error = open_sidx(data, &b, &w);
    if (error) return error;
    size_t start = out->n;
#ifndef __OPTIMIZE_SIZE__
    uint64_t max_off_add = (uint64_t)w.left * 0x7fffffffull;
    uint64_t max_tick_add = (uint64_t)w.left * 0xffffffffull;
    if (w.offset <= MAX_SAFE - max_off_add && w.ticks <= MAX_SAFE - max_tick_add) {
        // Worst-case segment JSON is 137 bytes; pre-reserve once so the hot loop needs zero buf_need calls.
        buf_need(out, (size_t)w.left * 144 + 16);
        char *dst = out->p + out->n;
        char *start_ptr = dst;
        const unsigned char *at = w.at;
        const unsigned char *at_end = at + (size_t)w.left * 12;
        uint32_t ts = w.timescale;
        uint32_t g = gcd_u32(1'000'000u, ts);
        uint32_t den = ts / g;
        uint32_t num = 1'000'000u / g;
        uint64_t offset = (uint64_t)w.offset;
        uint64_t ticks = (uint64_t)w.ticks;
        uint64_t time_q = ticks / ts;
        uint32_t time_rem = (uint32_t)(ticks - time_q * ts);
        uint32_t tk0 = time_rem / den;
        bool time_exact = (tk0 * den == time_rem);
        uint32_t time_frac = time_exact ? tk0 * num : 0u;
        if (time_exact && ts >= 43u && time_q < 100'000'000ull && offset <= 0xffffffffull) {
            sidx_leaf_state st = {at, dst, offset, time_q, time_frac};
            sidx_refs_leaf(&st, at_end, ts, den, num);
            at = st.at;
            dst = st.dst;
            offset = st.offset;
            time_q = st.time_q;
            time_frac = st.time_frac;
            time_rem = (time_frac / num) * den;
            ticks = time_q * ts + time_rem;
        }
        for (; at < at_end; at += 12) {
            uint32_t ref = be32(at);
            uint32_t dur = be32(at + 4);
            uint32_t sz = ref & 0x7fffffffu;
            uint32_t dq = dur / ts;
            uint32_t dr = dur - dq * ts;
            uint32_t dk = dr / den;
            if (!ref) return "sidx segment is empty";
            bool dur_exact = (dk * den == dr);
            uint32_t dur_frac = dur_exact ? dk * num : 0u;
            if (!(ref >> 31)) {
                memcpy(dst, ",{\"offset\":", 11);
                dst = fmt_u64_fast(dst + 11, offset);
                memcpy(dst, ",\"size\":", 8);
                dst = fmt_u32_fast(dst + 8, sz);
                memcpy(dst, ",\"duration\":", 12);
                dst += 12;
                if (dur_exact && dq < 100'000'000u) {
                    dst = fmt_frac6_opt(fmt_u32_lt1e8(dst, dq), dur_frac);
                } else {
                    dst = fmt_ratio_slow(dst, dur, ts);
                }
                memcpy(dst, ",\"time\":", 8);
                dst += 8;
                if (time_exact && time_q < 100'000'000ull) {
                    dst = fmt_frac6_opt(fmt_u32_lt1e8(dst, (uint32_t)time_q), time_frac);
                } else {
                    dst = fmt_ratio_slow(dst, ticks, ts);
                }
                uint32_t is_sap = (uint32_t)at[8] >> 7;
                memcpy(dst, SAP_FULL[is_sap], 24);
                dst += 23u - is_sap;
            }
            offset += sz;
            ticks += dur;
            uint64_t nr = (uint64_t)time_rem + dr;
            uint64_t wrap = (uint64_t)(nr >= ts);
            time_q += dq + wrap;
            time_rem = (uint32_t)(nr - wrap * ts);
            if (time_exact && dur_exact) {
                uint32_t nf = time_frac + dur_frac;
                time_frac = nf >= 1'000'000u ? nf - 1'000'000u : nf;
            } else {
                uint32_t nk = time_rem / den;
                time_exact = (nk * den == time_rem);
                time_frac = time_exact ? nk * num : 0u;
            }
        }
        if (dst == start_ptr) *dst++ = '[';
        else *start_ptr = '[';
        *dst++ = ']';
        *dst++ = '\n';
        out->n = (size_t)(dst - out->p);
        return nullptr;
    }
#endif
    buf_need(out, (size_t)w.left * 104 + 4);
    segment s;
    put_c(out, '[');
    while (next_segment(&w, &s, &error)) {
        if (out->n > start + 1) put_c(out, ',');
        put_segment(out, &s, w.timescale);
    }
    PUT(out, "]\n");
    if (error) out->n = start;
    return error;
}

const char *sidx_put_bounds(buf *out, sv data) {
    box b;
    uint64_t init_end;
    const char *error = find_sidx(data, &b, &init_end);
    if (error) return error;
    uint64_t first = b.end;
    bool complete = false;
    if (b.end <= data.n) {
        walker w = {};
        segment s;
        error = open_sidx(data, &b, &w);
        if (error) return error;
        if (next_segment(&w, &s, &error)) first = s.offset;
        while (next_segment(&w, &s, &error)) {} // a bad offset later on is still an error
        if (error) return error;
        complete = first <= data.n;
    }
    TPL(out, "{\"initEnd\":%,\"sidxStart\":%,\"sidxEnd\":%,\"firstSegmentOffset\":%,\"complete\":%}\n",
        num_text(init_end), num_text(b.start), num_text(b.end), num_text(first), complete ? SV("true") : SV("false"));
    return nullptr;
}

static COLD_NOINLINE double end_of(const segment *s, uint32_t timescale) { return s->time + (double)s->duration / timescale; }

const char *sidx_put_window(buf *out, sv data, double start, double end) {
    box b;
    uint64_t init_end;
    walker w = {};
    const char *error = find_sidx(data, &b, &init_end);
    if (!error) error = open_sidx(data, &b, &w);
    if (error) return error;
    segment *all = arena_alloc((w.left + 1) * sizeof *all);
    size_t n = 0;
    while (next_segment(&w, &all[n], &error)) {
        all[n].time = (double)all[n].ticks / w.timescale;
        n++;
    }
    if (error) return error;
    if (!n) return "sidx has no references";
    size_t first = 0;
    while (first < n && !(end_of(&all[first], w.timescale) > start)) first++;
    if (first == n) first = n - 1;
    if (first > 0 && !all[first].sap) first--;
    size_t last = first;
    while (last + 1 < n && end_of(&all[last], w.timescale) < end) last++;
    uint64_t byte_end = all[last].offset + (uint64_t)all[last].size - 1;
    TPL(out, "{\"actualStart\":%,\"actualEnd\":%,\"byteStart\":%,\"byteEnd\":%,\"refs\":[", num_sv(all[first].time),
        num_sv(end_of(&all[last], w.timescale)), num_text(all[first].offset), num_text(byte_end));
    for (size_t i = first; i <= last; i++) {
        if (i > first) put_c(out, ',');
        put_segment(out, &all[i], w.timescale);
    }
    PUT(out, "]}\n");
    return nullptr;
}
