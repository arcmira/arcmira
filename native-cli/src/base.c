#include "base.h"

#if defined(__has_include) && __has_include(<stdckdint.h>)
#include <stdckdint.h>
#else
#define ckd_add(res, a, b) __builtin_add_overflow((a), (b), (res))
#define ckd_mul(res, a, b) __builtin_mul_overflow((a), (b), (res))
#endif
#include <stdlib.h>
#include <unistd.h>

#ifdef __OPTIMIZE_SIZE__
sv sv_c(const char *s) { return (sv){s, strlen(s)}; }
bool sv_eq(sv a, sv b) { return a.n == b.n && (a.n == 0 || memcmp(a.p, b.p, a.n) == 0); }
bool sv_is(sv a, const char *s) { return sv_eq(a, sv_c(s)); }
int hex_digit(char c) {
    if (is_digit(c)) return c - '0';
    c = to_lower(c);
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}
#endif

bool sv_starts(sv a, const char *prefix) {
    size_t n = strlen(prefix);
    return a.n >= n && memcmp(a.p, prefix, n) == 0;
}

bool sv_ieq(sv a, const char *lower) {
    if (a.n != strlen(lower)) return false;
    for (size_t i = 0; i < a.n; i++)
        if (to_lower(a.p[i]) != lower[i]) return false;
    return true;
}

size_t sv_find(sv a, char c) {
    const char *hit = a.n ? memchr(a.p, c, a.n) : nullptr;
    return hit ? (size_t)(hit - a.p) : a.n;
}

const char *cstr_find(const char *hay, const char *needle) {
    for (; *hay; hay++) {
        size_t i = 0;
        while (needle[i] && hay[i] == needle[i]) i++;
        if (!needle[i]) return hay;
    }
    return *needle ? nullptr : hay;
}

typedef struct block {
    struct block *prev;
    alignas(16) char data[];
} block;

enum : size_t { FIRST_BLOCK = 64 * 1024 };
alignas(16) static char first_block[FIRST_BLOCK];
static struct {
    char *at, *end;
    block *blocks;
    size_t next_size;
} arena = {first_block, first_block + FIRST_BLOCK, nullptr, FIRST_BLOCK * 4};

[[noreturn]] static void out_of_memory(void) {
    static const char msg[] = "error: out of memory\n";
    (void)!write(2, msg, sizeof msg - 1);
    _exit(1);
}

void *arena_alloc(size_t n) {
    size_t size;
    if (ckd_add(&size, n, (size_t)15)) out_of_memory();
    size &= ~(size_t)15;
    if (size > (size_t)(arena.end - arena.at)) {
        while (arena.next_size < size)
            if (ckd_mul(&arena.next_size, arena.next_size, (size_t)2)) out_of_memory();
        block *b = malloc(sizeof(block) + arena.next_size);
        if (!b) out_of_memory();
        b->prev = arena.blocks;
        arena.blocks = b;
        arena.at = b->data;
        arena.end = b->data + arena.next_size;
    }
    void *p = arena.at;
    arena.at += size;
    return p;
}

void *arena_zero(size_t n) {
    void *p = arena_alloc(n);
    return memset(p, 0, n);
}

void arena_free(void) {
    for (block *b = arena.blocks; b;) {
        block *prev = b->prev;
        free(b);
        b = prev;
    }
    arena.blocks = nullptr;
    arena.at = arena.end = first_block;
}

void buf_need(buf *b, size_t extra) {
    size_t need;
    if (ckd_add(&need, b->n, extra)) out_of_memory();
    if (need <= b->cap) return;
    size_t cap = b->cap ? b->cap : 64;
    while (cap < need)
        if (ckd_mul(&cap, cap, (size_t)2)) out_of_memory();
    // The newest allocation grows in place while its block has room.
    if (b->p && b->p + b->cap == arena.at && cap - b->cap <= (size_t)(arena.end - arena.at)) {
        arena.at += cap - b->cap;
    } else {
        char *p = arena_alloc(cap);
        if (b->n) memcpy(p, b->p, b->n);
        b->p = p;
    }
    b->cap = cap;
}

void put(buf *b, sv s) {
    if (!s.n) return;
    buf_need(b, s.n);
    memcpy(b->p + b->n, s.p, s.n);
    b->n += s.n;
}

void put_s(buf *b, const char *s) { put(b, sv_c(s)); }

void put_c(buf *b, char c) {
    buf_need(b, 1);
    b->p[b->n++] = c;
}

#ifdef __OPTIMIZE_SIZE__
char *fmt_u64(char *dst, uint64_t v) {
    char tmp[20];
    size_t at = sizeof tmp;
    do tmp[--at] = (char)('0' + v % 10);
    while (v /= 10);
    size_t n = sizeof tmp - at;
    memcpy(dst, tmp + at, n);
    return dst + n;
}
#else
const char DIGITS2[201] =
    "0001020304050607080910111213141516171819202122232425262728293031323334353637383940414243444546474849"
    "5051525354555657585960616263646566676869707172737475767778798081828384858687888990919293949596979899";

static inline char *fmt_u32_4(char *dst, uint32_t v) {
    uint32_t hi = v / 100u;
    uint32_t lo = v - hi * 100u;
    memcpy(dst, DIGITS2 + hi * 2u, 2);
    memcpy(dst + 2, DIGITS2 + lo * 2u, 2);
    return dst + 4;
}

static inline char *fmt_u32_small(char *dst, uint32_t v) {
    if (v < 10u) {
        *dst++ = (char)('0' + v);
        return dst;
    }
    if (v < 100u) {
        memcpy(dst, DIGITS2 + v * 2u, 2);
        return dst + 2;
    }
    if (v < 1000u) {
        uint32_t hi = v / 100u;
        uint32_t lo = v - hi * 100u;
        *dst++ = (char)('0' + hi);
        memcpy(dst, DIGITS2 + lo * 2u, 2);
        return dst + 2;
    }
    return fmt_u32_4(dst, v);
}

static NOINLINE char *fmt_u64_hi(char *dst, uint64_t hi) {
    if (hi < 10000ull) return fmt_u32_small(dst, (uint32_t)hi);
    if (hi < 100000000ull) {
        uint32_t x = (uint32_t)hi;
        uint32_t h2 = x / 10000u;
        return fmt_u32_4(fmt_u32_small(dst, h2), x - h2 * 10000u);
    }
    uint64_t top = hi / 100000000ull;
    uint32_t mid = (uint32_t)(hi - top * 100000000ull);
    uint32_t m1 = mid / 10000u;
    dst = fmt_u32_small(dst, (uint32_t)top);
    dst = fmt_u32_4(dst, m1);
    return fmt_u32_4(dst, mid - m1 * 10000u);
}

char *fmt_u64(char *dst, uint64_t v) {
    if (v < 10000ull) return fmt_u32_small(dst, (uint32_t)v);
    if (v < 100000000ull) {
        uint32_t x = (uint32_t)v;
        uint32_t hi = x / 10000u;
        return fmt_u32_4(fmt_u32_small(dst, hi), x - hi * 10000u);
    }
    uint64_t hi = v / 100000000ull;
    uint32_t lo = (uint32_t)(v - hi * 100000000ull);
    dst = hi < 10000ull ? fmt_u32_small(dst, (uint32_t)hi) : fmt_u64_hi(dst, hi);
    uint32_t lo1 = lo / 10000u;
    return fmt_u32_4(fmt_u32_4(dst, lo1), lo - lo1 * 10000u);
}
#endif

void put_u64(buf *b, uint64_t v) {
    buf_need(b, 20);
    b->n = (size_t)(fmt_u64(b->p + b->n, v) - b->p);
}

sv num_text(uint64_t v) {
    buf b = {};
    put_u64(&b, v);
    return buf_sv(&b);
}

const char *sv_z(sv s) {
    buf b = {};
    put(&b, s);
    put_c(&b, '\0');
    return b.p;
}

void tpl(buf *b, const char *fmt, const sv *args) {
    for (;;) {
        const char *hole = strchr(fmt, '%');
        put(b, hole ? (sv){fmt, (size_t)(hole - fmt)} : sv_c(fmt));
        if (!hole) return;
        put(b, *args++);
        fmt = hole + 1;
    }
}

sv tpl_sv(const char *fmt, const sv *args) {
    buf b = {};
    tpl(&b, fmt, args);
    return buf_sv(&b);
}

void tpl1(buf *b, const char *fmt, sv a) { tpl(b, fmt, (const sv[]){a}); }
void tpl2(buf *b, const char *fmt, sv a, sv b1) { tpl(b, fmt, (const sv[]){a, b1}); }
void tpl3(buf *b, const char *fmt, sv a, sv b1, sv c) { tpl(b, fmt, (const sv[]){a, b1, c}); }
sv fmt1(const char *fmt, sv a) { return tpl_sv(fmt, (const sv[]){a}); }
sv fmt2(const char *fmt, sv a, sv b1) { return tpl_sv(fmt, (const sv[]){a, b1}); }
sv fmt3(const char *fmt, sv a, sv b1, sv c) { return tpl_sv(fmt, (const sv[]){a, b1, c}); }
