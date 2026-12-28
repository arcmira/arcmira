// String views, one process-wide arena, and growable buffers that live in it.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

typedef struct {
    const char *p;
    size_t n;
} sv;

#define SV(lit) ((sv){(lit), sizeof(lit) - 1})

#define NOINLINE __attribute__((noinline))
#ifdef __OPTIMIZE_SIZE__
#define COLD_NOINLINE __attribute__((noinline))
#define HOT_INLINE static NOINLINE
#else
#define COLD_NOINLINE
#define HOT_INLINE static inline __attribute__((always_inline))
#endif

#ifdef __OPTIMIZE_SIZE__
sv sv_c(const char *s) NOINLINE;
bool sv_eq(sv a, sv b) NOINLINE;
bool sv_is(sv a, const char *s) NOINLINE;
#else
static inline sv sv_c(const char *s) { return (sv){s, strlen(s)}; }
static inline bool sv_eq(sv a, sv b) { return a.n == b.n && (a.n == 0 || memcmp(a.p, b.p, a.n) == 0); }
static inline bool sv_is(sv a, const char *s) { return sv_eq(a, sv_c(s)); }
#endif
static inline sv sv_from(sv a, size_t at) { return (sv){a.p + at, a.n - at}; }
static inline sv sv_head(sv a, size_t n) { return (sv){a.p, n < a.n ? n : a.n}; }
bool sv_starts(sv a, const char *prefix) COLD_NOINLINE;
bool sv_ieq(sv a, const char *lower) COLD_NOINLINE; // ASCII case-insensitive; `lower` must be lower case
size_t sv_find(sv a, char c) COLD_NOINLINE;         // index of c, or a.n
const char *cstr_find(const char *hay, const char *needle) COLD_NOINLINE;

static inline bool is_digit(char c) { return (unsigned char)(c - '0') < 10u; }
static inline char to_lower(char c) { return (unsigned char)(c - 'A') < 26u ? (char)(c + 32) : c; }
#ifdef __OPTIMIZE_SIZE__
int hex_digit(char c) NOINLINE;
#else
static inline int hex_digit(char c) {
    if (is_digit(c)) return c - '0';
    c = to_lower(c);
    return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}
#endif

// The first block is static, so an ordinary command never calls malloc. Memory is zeroed only
// by the caller. Running out of memory ends the process: these functions never return null.
void *arena_alloc(size_t n) COLD_NOINLINE;
void *arena_zero(size_t n) COLD_NOINLINE;
void arena_free(void) COLD_NOINLINE;
#define NEW(T) ((T *)arena_zero(sizeof(T)))

typedef struct {
    char *p;
    size_t n, cap;
} buf;

void buf_need(buf *b, size_t extra) COLD_NOINLINE; // room for `extra` more bytes
void put(buf *b, sv s) COLD_NOINLINE;
void put_s(buf *b, const char *s) COLD_NOINLINE;
void put_c(buf *b, char c) COLD_NOINLINE;
void put_u64(buf *b, uint64_t v) COLD_NOINLINE;
#ifndef __OPTIMIZE_SIZE__
extern const char DIGITS2[201];
#endif
char *fmt_u64(char *dst, uint64_t v) COLD_NOINLINE;
sv num_text(uint64_t v) NOINLINE;
const char *sv_z(sv s) NOINLINE; // a NUL-terminated copy
static inline sv buf_sv(const buf *b) { return (sv){b->p, b->n}; }
#ifdef __OPTIMIZE_SIZE__
#define PUT(b, lit) put_s((b), (lit))
#else
#define PUT(b, lit) put((b), SV(lit))
#endif

// TPL(&out, "% has %\n", a, b): each % takes the next string view. FMT returns the result.
void tpl(buf *b, const char *fmt, const sv *args) NOINLINE;
sv tpl_sv(const char *fmt, const sv *args) NOINLINE;
void tpl1(buf *b, const char *fmt, sv a) NOINLINE;
void tpl2(buf *b, const char *fmt, sv a, sv b1) NOINLINE;
void tpl3(buf *b, const char *fmt, sv a, sv b1, sv c) NOINLINE;
sv fmt1(const char *fmt, sv a) NOINLINE;
sv fmt2(const char *fmt, sv a, sv b1) NOINLINE;
sv fmt3(const char *fmt, sv a, sv b1, sv c) NOINLINE;
#define _TPL_N(_1, _2, _3, _4, _5, _6, _7, _8, NAME, ...) NAME
#define _TPL_N_MANY(b, fmt, ...) tpl((b), (fmt), (const sv[]){__VA_ARGS__})
#define _FMT_N_MANY(fmt, ...) tpl_sv((fmt), (const sv[]){__VA_ARGS__})
#define TPL(b, fmt, ...) \
    _TPL_N(__VA_ARGS__, _TPL_N_MANY, _TPL_N_MANY, _TPL_N_MANY, _TPL_N_MANY, _TPL_N_MANY, tpl3, tpl2, tpl1)( \
        (b), (fmt), __VA_ARGS__)
#define FMT(fmt, ...) \
    _TPL_N(__VA_ARGS__, _FMT_N_MANY, _FMT_N_MANY, _FMT_N_MANY, _FMT_N_MANY, _FMT_N_MANY, fmt3, fmt2, fmt1)( \
        (fmt), __VA_ARGS__)
