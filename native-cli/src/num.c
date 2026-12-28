#include "num.h"

#include <float.h>
#include <math.h>

#include "parse.h"

typedef unsigned __int128 u128;

enum : uint64_t { HIDDEN_BIT = 1ull << 52 };

typedef struct {
    uint64_t m; // the value is m * 2^e, with m < 2^53
    int e;
    bool neg;
} parts;

static parts split(double v) {
    uint64_t bits;
    memcpy(&bits, &v, sizeof bits);
    int biased = (int)(bits >> 52 & 0x7ff);
    uint64_t frac = bits & (HIDDEN_BIT - 1);
    return (parts){
        .m = biased ? frac | HIDDEN_BIT : frac,
        .e = (biased ? biased : 1) - 1075,
        .neg = bits >> 63,
    };
}

// ---- Big integers, for the few values the 64/128-bit paths cannot hold.

enum { BIG_WORDS = 128 };
typedef struct {
    uint32_t w[BIG_WORDS]; // little endian; no leading zero word
    int n;
} big;

static NOINLINE void big_mul_add(big *b, uint32_t mul, uint32_t add) {
    uint64_t carry = add;
    for (int i = 0; i < b->n; i++) {
        carry += (uint64_t)b->w[i] * mul;
        b->w[i] = (uint32_t)carry;
        carry >>= 32;
    }
    if (carry) b->w[b->n++] = (uint32_t)carry;
}

static NOINLINE void big_mul_pow10(big *b, int exp) {
    for (; exp >= 9; exp -= 9) big_mul_add(b, 1'000'000'000, 0);
    for (; exp > 0; exp--) big_mul_add(b, 10, 0);
}

static NOINLINE void big_shl(big *b, int bits) {
    int words = bits / 32;
    if (!b->n) return;
    memmove(b->w + words, b->w, (size_t)b->n * sizeof b->w[0]);
    memset(b->w, 0, (size_t)words * sizeof b->w[0]);
    b->n += words;
    if (bits % 32) big_mul_add(b, 1u << bits % 32, 0);
}

static NOINLINE void big_set(big *b, uint64_t v) {
    b->w[0] = (uint32_t)v;
    b->w[1] = (uint32_t)(v >> 32);
    b->n = v >> 32 ? 2 : v ? 1 : 0;
}

static NOINLINE int big_cmp(const big *a, const big *b) {
    if (a->n != b->n) return a->n < b->n ? -1 : 1;
    for (int i = a->n; i-- > 0;)
        if (a->w[i] != b->w[i]) return a->w[i] < b->w[i] ? -1 : 1;
    return 0;
}

static NOINLINE void big_add(big *a, const big *b) {
    uint64_t carry = 0;
    for (int i = 0; i < a->n || i < b->n || carry; i++) {
        if (i == a->n) a->w[a->n++] = 0;
        carry += (uint64_t)a->w[i] + (i < b->n ? b->w[i] : 0);
        a->w[i] = (uint32_t)carry;
        carry >>= 32;
    }
}

static NOINLINE void big_sub(big *a, const big *b) { // a >= b
    int64_t borrow = 0;
    for (int i = 0; i < a->n; i++) {
        borrow += (int64_t)a->w[i] - (i < b->n ? b->w[i] : 0);
        a->w[i] = (uint32_t)borrow;
        borrow >>= 32;
    }
    while (a->n && !a->w[a->n - 1]) a->n--;
}

static NOINLINE int big_bits(const big *a) { return a->n ? a->n * 32 - __builtin_clz(a->w[a->n - 1]) : 0; }

// ---- double -> shortest digits. The value is 0.DIGITS * 10^point.

typedef struct {
    char d[20];
    int n, point;
} digits;

#ifndef __OPTIMIZE_SIZE__
HOT_INLINE char *fmt_u32_4d(char *dst, uint32_t v) {
    uint32_t hi = v / 100u, lo = v - hi * 100u;
    memcpy(dst, DIGITS2 + hi * 2u, 2);
    memcpy(dst + 2, DIGITS2 + lo * 2u, 2);
    return dst + 4;
}
#endif

static void digits_from(digits *out, uint64_t q, int point) {
    if (q % 10ull == 0) {
        q /= 10ull;
        while (q % 100000000ull == 0) q /= 100000000ull;
        if (q % 10000ull == 0) q /= 10000ull;
        if (q % 100ull == 0) q /= 100ull;
        if (q % 10ull == 0) q /= 10ull;
    }
#ifdef __OPTIMIZE_SIZE__
    char *end = fmt_u64(out->d, q);
#else
    char *end;
    if (q >= 1'000'000'000'000ull) {
        uint32_t hi = (uint32_t)(q / 100'000'000ull);
        uint32_t lo = (uint32_t)(q - (uint64_t)hi * 100'000'000ull);
        uint32_t top = hi / 10000u, mid = hi - top * 10000u;
        char *p = out->d;
        if (top < 1000u) {
            if (top < 10u) *p++ = (char)('0' + top);
            else if (top < 100u) { memcpy(p, DIGITS2 + top * 2u, 2); p += 2; }
            else {
                uint32_t h = top / 100u, l = top - h * 100u;
                *p++ = (char)('0' + h);
                memcpy(p, DIGITS2 + l * 2u, 2);
                p += 2;
            }
        } else if (top < 10000u) {
            p = fmt_u32_4d(p, top);
        } else {
            uint32_t t = top / 10000u;
            *p++ = (char)('0' + t);
            p = fmt_u32_4d(p, top - t * 10000u);
        }
        uint32_t lo1 = lo / 10000u;
        end = fmt_u32_4d(fmt_u32_4d(fmt_u32_4d(p, mid), lo1), lo - lo1 * 10000u);
    } else {
        end = fmt_u64(out->d, q);
    }
#endif
    out->n = (int)(end - out->d);
    out->point = point;
}

// One less than, or equal to, the decimal point position of m * 2^e.
static int point_guess(parts x) {
    int log2 = x.e + 63 - __builtin_clzll(x.m);
    return ((log2 * 1262611) >> 22) + 1;
}

static const uint64_t POW5[28] = {
    1ull, 5ull, 25ull, 125ull, 625ull, 3125ull, 15625ull, 78125ull, 390625ull, 1953125ull,
    9765625ull, 48828125ull, 244140625ull, 1220703125ull, 6103515625ull, 30517578125ull,
    152587890625ull, 762939453125ull, 3814697265625ull, 19073486328125ull, 95367431640625ull,
    476837158203125ull, 2384185791015625ull, 11920928955078125ull, 59604644775390625ull,
    298023223876953125ull, 1490116119384765625ull, 7450580596923828125ull,
};

// Single-multiply 128-bit shortest decimal: computes exact 17-digit scaled value once, then checks
// 15-, 16-, and guaranteed 17-digit rounding using 64-bit remainder arithmetic (zero u128 shifts).
static bool shortest_fast(parts x, digits *out) {
    if (x.m == HIDDEN_BIT) return false; // asymmetric ULP at powers of two: exact slow path
    int point = point_guess(x);
    int scale = 17 - point;
    if (scale < 0 || scale > 27) return false;
    int shift = -(x.e + scale);
    if (shift < 0 || shift > 62) return false;
    u128 exact = (u128)x.m * POW5[scale]; // value * 10^scale * 2^shift
    uint64_t q = ((uint64_t)exact >> shift) | (((uint64_t)(exact >> 64) << 1) << (~(unsigned)shift & 63u));
    const uint64_t LIMIT17 = 100'000'000'000'000'000ull;
    if (q >= LIMIT17) { // point_guess was one too low
        point++;
        if (--scale < 0 || ++shift > 62) return false;
        exact = (u128)x.m * POW5[scale];
        q = ((uint64_t)exact >> shift) | (((uint64_t)(exact >> 64) << 1) << (~(unsigned)shift & 63u));
    }
    if (q < 10'000'000'000'000'000ull || q >= LIMIT17) return false;
    // Since 10^16 <= q < 10^17 and 2^52 < x.m < 2^53: 0.555 < 0.5*ulp/unit < 11.11.
    uint64_t unit = 1ull << shift;
    uint64_t r17 = (uint64_t)exact & (unit - 1);
    u128 ulp = POW5[scale];
    bool even = !(x.m & 1);

    // 15 significant digits: only reachable when q % 100 is within 12 of a multiple of 100.
    uint64_t q15 = q / 100ull;
    uint64_t r100 = q - q15 * 100ull;
    uint64_t out_q;
    if (r100 <= 11 || r100 >= 88) {
        u128 err = r100 <= 11 ? (u128)r100 * unit + r17 : (u128)(100 - r100) * unit - r17;
        u128 e2 = err + err;
        if (e2 < ulp || (e2 == ulp && even)) {
            q15 += r100 >= 88;
            out_q = q15;
            point += (q15 == 1'000'000'000'000'000ull);
            goto emit;
        }
    }

    // 16 significant digits (nearest-to-even), reusing r100 = q % 100 to avoid a second 64-bit divide.
    uint32_t d16 = ((uint32_t)r100 * 205u) >> 11;
    uint64_t r10 = r100 - d16 * 10u;
    uint64_t q16 = q15 * 10ull + d16;
    bool up16 = r10 > 5 || (r10 == 5 && (r17 || (q16 & 1)));
    u128 err16 = up16 ? (u128)(10 - r10) * unit - r17 : (u128)r10 * unit + r17;
    u128 e2 = err16 + err16;
    if (e2 < ulp || (e2 == ulp && even)) {
        q16 += up16;
        out_q = q16;
        point += (q16 == 10'000'000'000'000'000ull);
        goto emit;
    }

    // 17 significant digits: err <= 0.5*unit < 0.555*unit < 0.5*ulp is always within ULP.
    uint64_t half_u = unit >> 1;
    if (shift && (r17 > half_u || (r17 == half_u && (q & 1)))) q++;
    out_q = q;
    point += (q == LIMIT17);
emit:
    digits_from(out, out_q, point);
    return true;
}

// Steele & White / Dragon4 free-format printing: right for every finite double.
static NOINLINE void shortest_exact(parts x, digits *out) {
    bool even = !(x.m & 1);
    int extra = x.m == HIDDEN_BIT && x.e > -1074;
    big r, s, up, down;
    big_set(&r, x.m);
    big_set(&s, 1);
    big_set(&up, 1);
    big_set(&down, 1);
    int e_up = x.e > 0 ? x.e : 0, e_down = x.e < 0 ? -x.e : 0;
    big_shl(&r, e_up + 1 + extra);
    big_shl(&s, e_down + 1 + extra);
    big_shl(&up, e_up + extra);
    big_shl(&down, e_up);
    int point = point_guess(x);
    if (point >= 0) {
        big_mul_pow10(&s, point);
    } else {
        big_mul_pow10(&r, -point);
        big_mul_pow10(&up, -point);
        big_mul_pow10(&down, -point);
    }
    big high = r;
    big_add(&high, &up);
    int cmp = big_cmp(&high, &s);
    if (even ? cmp >= 0 : cmp > 0) {
        point++;
    } else {
        big_mul_add(&r, 10, 0);
        big_mul_add(&up, 10, 0);
        big_mul_add(&down, 10, 0);
    }
    out->n = 0;
    out->point = point;
    for (;;) {
        int d = 0;
        for (; big_cmp(&r, &s) >= 0; d++) big_sub(&r, &s);
        high = r;
        big_add(&high, &up);
        int low_cmp = big_cmp(&r, &down), high_cmp = big_cmp(&high, &s);
        bool low = even ? low_cmp <= 0 : low_cmp < 0;
        bool over = even ? high_cmp >= 0 : high_cmp > 0;
        if (low || over) {
            if (low && over) {
                big_shl(&r, 1);
                int mid = big_cmp(&r, &s);
                over = mid > 0 || (mid == 0 && (d & 1));
            }
            out->d[out->n++] = (char)('0' + d + over);
            return;
        }
        out->d[out->n++] = (char)('0' + d);
        big_mul_add(&r, 10, 0);
        big_mul_add(&up, 10, 0);
        big_mul_add(&down, 10, 0);
    }
}

size_t num_format(char out[static NUM_MAX], double v) {
    char *p = out;
    uint64_t bits;
    memcpy(&bits, &v, sizeof bits);
    uint64_t abs_bits = bits & ~(1ull << 63);
    if (abs_bits >= 0x7ff0'0000'0000'0000ull) {
        if (abs_bits > 0x7ff0'0000'0000'0000ull) {
            memcpy(p, "NaN", 3);
            return 3;
        }
        if (bits >> 63) *p++ = '-';
        memcpy(p, "Infinity", 8);
        return (size_t)(p + 8 - out);
    }
    if (!abs_bits) {
        *p = '0';
        return 1;
    }
    if (bits >> 63) *p++ = '-';
    double magnitude = v < 0 ? -v : v;
    if (magnitude < 0x1p53 && magnitude == (double)(uint64_t)magnitude) {
        p = fmt_u64(p, (uint64_t)magnitude);
        return (size_t)(p - out);
    }
    int biased = (int)(abs_bits >> 52);
    uint64_t frac = abs_bits & (HIDDEN_BIT - 1);
    parts x = {.m = biased ? frac | HIDDEN_BIT : frac, .e = (biased ? biased : 1) - 1075, .neg = false};
    digits d = {};
    if (!shortest_fast(x, &d)) shortest_exact(x, &d);
#ifdef __OPTIMIZE_SIZE__
    if (d.point > 21 || d.point <= -6) {
        *p++ = d.d[0];
        if (d.n > 1) {
            *p++ = '.';
            memcpy(p, d.d + 1, (size_t)(d.n - 1));
            p += d.n - 1;
        }
        int exp = d.point - 1;
        *p++ = 'e';
        *p++ = exp < 0 ? '-' : '+';
        p = fmt_u64(p, (uint64_t)(exp < 0 ? -exp : exp));
    } else if (d.point <= 0) {
        *p++ = '0';
        *p++ = '.';
        if (d.point < 0) {
            size_t zeros = (size_t)(-d.point);
            memset(p, '0', zeros);
            p += zeros;
        }
        memcpy(p, d.d, (size_t)d.n);
        p += d.n;
    } else if (d.point >= d.n) {
        memcpy(p, d.d, (size_t)d.n);
        p += d.n;
        if (d.point > d.n) {
            size_t zeros = (size_t)(d.point - d.n);
            memset(p, '0', zeros);
            p += zeros;
        }
    } else {
        memcpy(p, d.d, (size_t)d.point);
        p += d.point;
        *p++ = '.';
        size_t rest = (size_t)(d.n - d.point);
        memcpy(p, d.d + d.point, rest);
        p += rest;
    }
#else
    if (d.point > 0 && d.point < d.n) {
        // Common decimal case (1 <= d.point < d.n <= 17): fixed 16-byte copy avoids dynamic memcpy calls.
        memcpy(p + 1, d.d, 16);
        p[17] = d.d[16];
        for (int i = 0; i < d.point; i++) p[i] = d.d[i];
        p[d.point] = '.';
        p += d.n + 1;
    } else if (d.point > 21 || d.point <= -6) {
        *p++ = d.d[0];
        if (d.n > 1) {
            *p++ = '.';
            memcpy(p, d.d + 1, 16);
            p += d.n - 1;
        }
        int exp = d.point - 1;
        *p++ = 'e';
        *p++ = exp < 0 ? '-' : '+';
        p = fmt_u64(p, (uint64_t)(exp < 0 ? -exp : exp));
    } else if (d.point <= 0) {
        *p++ = '0';
        *p++ = '.';
        for (int i = d.point; i < 0; i++) *p++ = '0';
        memcpy(p, d.d, 16);
        p[16] = d.d[16];
        p += d.n;
    } else {
        memcpy(p, d.d, 16);
        p[16] = d.d[16];
        for (int i = d.n; i < d.point; i++) p[i] = '0';
        p += d.point;
    }
#endif
    return (size_t)(p - out);
}

sv num_sv(double v) {
    char *p = arena_alloc(NUM_MAX);
    return (sv){p, num_format(p, v)};
}

// ---- decimal -> double

// Round q * 2^e (top bit of q set; `sticky` when a remainder was dropped) to a double.
static double compose(uint64_t q, int e, bool sticky) {
    int exp = e + 63; // floor(log2)
    int drop = exp >= -1022 ? 11 : 11 + (-1022 - exp);
    if (drop > 64) return 0;
    uint64_t m = drop == 64 ? 0 : q >> drop;
    uint64_t rest = drop == 64 ? q : q << (64 - drop);
    const uint64_t half = 1ull << 63;
    if (rest > half || (rest == half && (sticky || (m & 1)))) m++;
    // Adding instead of or-ing carries a rounded-up mantissa into the exponent.
    uint64_t biased = exp >= -1022 ? (uint64_t)(exp + 1022) : 0;
    if (biased >= 2046) return INFINITY;
    uint64_t bits = (biased << 52) + m;
    double v;
    memcpy(&v, &bits, sizeof v);
    return v;
}

static NOINLINE double parse_exact(const char *d, int n, int exp10) { // d has no leading zero
    if (n + exp10 > 310) return INFINITY;
    if (n + exp10 < -330) return 0;
    big num, den;
    big_set(&num, 0);
    big_set(&den, 1);
    for (int i = 0; i < n; i++) big_mul_add(&num, 10, (uint32_t)d[i]);
    if (exp10 >= 0) big_mul_pow10(&num, exp10);
    else big_mul_pow10(&den, -exp10);
    int scale = big_bits(&num) - big_bits(&den);
    big_shl(scale > 0 ? &den : &num, scale > 0 ? scale : -scale);
    uint64_t q = 0;
    int exp = scale + 1;
    while (!(q >> 63)) { // num/den is in (1/2, 2), so this takes 64 or 65 steps
        q <<= 1;
        if (big_cmp(&num, &den) >= 0) {
            big_sub(&num, &den);
            q |= 1;
        }
        big_shl(&num, 1);
        exp--;
    }
    return compose(q, exp, num.n > 0);
}

double num_parse(sv s) {
    enum { MAX_DIGITS = 770 }; // enough to decide any halfway case; the rest is sticky
    static char d[MAX_DIGITS + 1];
    size_t i = 0;
    bool neg = s.n && s.p[0] == '-';
    if (s.n && (s.p[0] == '-' || s.p[0] == '+')) i++;
    int n = 0;
    int64_t exp10 = 0;
    uint64_t small = 0;
    bool point = false, dropped = false;
    for (; i < s.n; i++) {
        char c = s.p[i];
        if (c == '.') {
            point = true;
        } else if (is_digit(c)) {
            exp10 -= point;
            if (!n && c == '0') continue;
            if (n < MAX_DIGITS) {
                d[n++] = (char)(c - '0');
                if (n <= 19) small = small * 10 + (uint64_t)(c - '0');
            } else {
                exp10++;
                dropped |= c != '0';
            }
        } else {
            break;
        }
    }
    if (i < s.n) {
        bool exp_neg = s.p[++i] == '-';
        if (s.p[i] == '-' || s.p[i] == '+') i++;
        int64_t exp = 0;
        for (; i < s.n; i++)
            if (exp < 1'000'000'000) exp = exp * 10 + (s.p[i] - '0');
        exp10 += exp_neg ? -exp : exp;
    }
    double v;
    if (!n) {
        v = 0;
    } else if (n <= 19 && small <= 1ull << 53 && exp10 >= -22 && exp10 <= 22) {
        // Both operands are exact doubles, so one operation rounds correctly.
        uint64_t p10 = exp10 < 0 ? POW5[-exp10] : POW5[exp10];
        double scale = (double)p10 * (double)(1u << (exp10 < 0 ? -exp10 : exp10));
        v = exp10 < 0 ? (double)small / scale : (double)small * scale;
    } else {
        if (dropped) d[n++] = 1, exp10--;
        if (exp10 > 1'000'000) exp10 = 1'000'000;
        if (exp10 < -1'000'000) exp10 = -1'000'000;
        v = parse_exact(d, n, (int)exp10);
    }
    return neg ? -v : v;
}

double num_from_js(sv s) {
    s = js_trim(s);
    if (!s.n) return 0;
    if (s.n > 2 && s.p[0] == '0') {
        char kind = to_lower(s.p[1]);
        int radix = kind == 'x' ? 16 : kind == 'o' ? 8 : kind == 'b' ? 2 : 0;
        if (radix) {
            double v = 0;
            for (size_t i = 2; i < s.n; i++) {
                int digit = hex_digit(s.p[i]);
                if (digit < 0 || digit >= radix) return NAN;
                v = v * radix + digit;
            }
            return v;
        }
    }
    size_t i = s.p[0] == '-' || s.p[0] == '+';
    if (sv_is(sv_from(s, i), "Infinity")) return s.p[0] == '-' ? -INFINITY : INFINITY;
    size_t count = 0;
    while (i < s.n && is_digit(s.p[i])) i++, count++;
    if (i < s.n && s.p[i] == '.') i++;
    while (i < s.n && is_digit(s.p[i])) i++, count++;
    if (!count) return NAN;
    if (i < s.n && to_lower(s.p[i]) == 'e') {
        i++;
        if (i < s.n && (s.p[i] == '-' || s.p[i] == '+')) i++;
        size_t start = i;
        while (i < s.n && is_digit(s.p[i])) i++;
        if (i == start) return NAN;
    }
    return i == s.n ? num_parse(s) : NAN;
}

// ---- fixed and grouped output

// Thousandths of |v|, rounded half up on the exact binary value as toFixed does.
static uint64_t thousandths(double v) {
    parts x = split(v);
    if (x.e >= 0) return (x.m << x.e) * 1000;
    if (x.e < -63) return 0;
    return ((x.m * 1000) + (1ull << (-x.e - 1))) >> -x.e;
}

sv num_fixed3(double v) {
    if (!(v < 0x1p53 && v > -0x1p53)) return num_sv(v);
    uint64_t t = thousandths(v);
    buf b = {};
    if (v < 0) put_c(&b, '-');
    put_u64(&b, t / 1000);
    put_c(&b, '.');
    for (uint64_t unit = 100; unit; unit /= 10) put_c(&b, (char)('0' + t / unit % 10));
    return buf_sv(&b);
}

sv num_locale(double v) {
    sv fixed = num_fixed3(v);
    size_t dot = sv_find(fixed, '.');
    if (dot < fixed.n)
        while (fixed.p[fixed.n - 1] == '0') fixed.n--;
    if (fixed.p[fixed.n - 1] == '.') fixed.n--;
    buf b = {};
    size_t start = fixed.p[0] == '-';
    for (size_t i = 0; i < fixed.n; i++) {
        if (i > start && i < dot && (dot - i) % 3 == 0) put_c(&b, ',');
        put_c(&b, fixed.p[i]);
    }
    return buf_sv(&b);
}
