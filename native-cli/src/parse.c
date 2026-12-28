#include "parse.h"

// Length of the JavaScript whitespace character at s[i], or 0.
static size_t space_at(sv s, size_t i) {
    unsigned char c = (unsigned char)s.p[i];
    if (c == ' ' || (c >= 9 && c <= 13)) return 1;
    if (c == 0xc2 && i + 1 < s.n && (unsigned char)s.p[i + 1] == 0xa0) return 2;
    if ((c != 0xe1 && c != 0xe2 && c != 0xe3 && c != 0xef) || i + 2 >= s.n) return 0;
    unsigned code = (c & 0xfu) << 12 | ((unsigned char)s.p[i + 1] & 0x3fu) << 6 | ((unsigned char)s.p[i + 2] & 0x3fu);
    bool space = code == 0x1680 || (code >= 0x2000 && code <= 0x200a) || code == 0x2028 || code == 0x2029 ||
                 code == 0x202f || code == 0x205f || code == 0x3000 || code == 0xfeff;
    return space ? 3 : 0;
}

sv js_trim(sv s) {
    for (size_t n; s.n && (n = space_at(s, 0));) s = sv_from(s, n);
    for (;;) {
        size_t n = 0;
        for (size_t back = 1; back <= 3 && back <= s.n && !n; back++)
            if (space_at(s, s.n - back) == back) n = back;
        if (!n) return s;
        s.n -= n;
    }
}

bool js_has_space(sv s) {
    for (size_t i = 0; i < s.n; i++)
        if (space_at(s, i)) return true;
    return false;
}

size_t js_length(sv s) {
    size_t n = 0;
    for (size_t i = 0; i < s.n; i++) {
        unsigned char c = (unsigned char)s.p[i];
        n += (c & 0xc0) != 0x80;
        n += c >= 0xf0;
    }
    return n;
}

// Bytes of the well-formed UTF-8 character at p, or minus the bytes one U+FFFD replaces.
static int utf8_step(const unsigned char *p, size_t n) {
    if (p[0] < 0x80) return 1;
    int want = p[0] >= 0xf0 ? 4 : p[0] >= 0xe0 ? 3 : 2;
    if (p[0] < 0xc2 || p[0] > 0xf4) return -1;
    unsigned lo = p[0] == 0xe0 ? 0xa0 : p[0] == 0xf0 ? 0x90 : 0x80;
    unsigned hi = p[0] == 0xed ? 0x9f : p[0] == 0xf4 ? 0x8f : 0xbf;
    for (int i = 1; i < want; i++) {
        if ((size_t)i >= n || p[i] < lo || p[i] > hi) return -i;
        lo = 0x80, hi = 0xbf;
    }
    return want;
}

sv utf8_clean(sv s) {
    const unsigned char *p = (const unsigned char *)s.p;
#ifndef __OPTIMIZE_SIZE__
    unsigned char max_b = 0;
    for (size_t k = 0; k < s.n; k++) {
        unsigned char c = p[k];
        if (c > max_b) max_b = c;
    }
    if (max_b < 0x80) return s;
#endif
    if (sv_starts(s, "\xef\xbb\xbf")) {
        s = sv_from(s, 3);
        p = (const unsigned char *)s.p;
    }
    buf out = {};
    size_t kept = 0, i = 0;
    while (i < s.n) {
        uint64_t word;
        if (s.n - i >= sizeof word) {
            memcpy(&word, p + i, sizeof word);
            if (!(word & 0x8080808080808080u)) {
                i += sizeof word;
                continue;
            }
        }
        int step = utf8_step(p + i, s.n - i);
        if (step > 0) {
            i += (size_t)step;
            continue;
        }
        put(&out, (sv){s.p + kept, i - kept});
        PUT(&out, "\xef\xbf\xbd");
        kept = i += (size_t)-step;
    }
    if (!kept) return s;
    put(&out, sv_from(s, kept));
    return buf_sv(&out);
}

bool has_line_break(sv s) {
    return sv_find(s, '\r') < s.n || sv_find(s, '\n') < s.n || sv_find(s, '\0') < s.n;
}

static bool is_id_char(char c) {
    char l = to_lower(c);
    return is_digit(c) || (l >= 'a' && l <= 'z') || c == '_' || c == '-';
}

static bool all_id_chars(sv s) {
    for (size_t i = 0; i < s.n; i++)
        if (!is_id_char(s.p[i])) return false;
    return true;
}

bool is_video_id(sv s) { return s.n == 11 && all_id_chars(s); }
bool is_channel_id(sv s) { return s.n == 24 && sv_starts(s, "UC") && all_id_chars(s); }
bool is_tracker_id(sv s) { return s.n > 4 && sv_starts(s, "trk_") && !js_has_space(s); }

bool is_entity_id(sv s) {
    if (s.n < 5 || !sv_starts(s, "ent_")) return false;
    for (size_t i = 4; i < s.n; i++)
        if (!is_digit(s.p[i])) return false;
    return true;
}

bool is_mcp_call_id(sv s) {
    if (s.n != 37 || !sv_starts(s, "mcpc_")) return false;
    for (size_t i = 5; i < s.n; i++)
        if (hex_digit(s.p[i]) < 0 || (s.p[i] >= 'A' && s.p[i] <= 'F')) return false;
    return true;
}

// Take exactly `n` digits off the front.
static COLD_NOINLINE bool take_digits(sv *s, size_t n, int64_t *out) {
    if (s->n < n) return false;
    *out = 0;
    for (size_t i = 0; i < n; i++) {
        if (!is_digit(s->p[i])) return false;
        *out = *out * 10 + (s->p[i] - '0');
    }
    *s = sv_from(*s, n);
    return true;
}

static COLD_NOINLINE bool take_char(sv *s, char c) {
    if (!s->n || s->p[0] != c) return false;
    *s = sv_from(*s, 1);
    return true;
}

// Take optional leading `sep` (if non-zero) then exactly `n` digits off the front.
static COLD_NOINLINE bool take_part(sv *s, char sep, size_t n, int64_t *out) {
    if (sep && !take_char(s, sep)) return false;
    return take_digits(s, n, out);
}

bool parse_date(sv s, int64_t *ms) {
    int64_t year, month, day, hour = 0, minute = 0, second = 0, milli = 0, offset = 0;
    if (!take_part(&s, 0, 4, &year) || !take_part(&s, '-', 2, &month) || !take_part(&s, '-', 2, &day)) return false;
    static const char month_days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (month < 1 || month > 12) return false;
    bool leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    if (day < 1 || day > month_days[month - 1] + (month == 2 && leap)) return false;
    if (s.n) {
        if (!take_part(&s, 'T', 2, &hour) || !take_part(&s, ':', 2, &minute)) return false;
        if (take_char(&s, ':')) {
            if (!take_digits(&s, 2, &second)) return false;
            if (take_char(&s, '.')) {
                int64_t digit, unit = 100;
                if (!take_digits(&s, 1, &digit)) return false;
                do milli += digit * unit, unit /= 10;
                while (take_digits(&s, 1, &digit));
            }
        }
        if (hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute || second || milli))) return false;
        bool east = s.n && s.p[0] == '+';
        if (east || (s.n && s.p[0] == '-')) {
            int64_t off_hour, off_minute;
            s = sv_from(s, 1);
            if (!take_digits(&s, 2, &off_hour)) return false;
            take_char(&s, ':');
            if (!take_digits(&s, 2, &off_minute) || off_hour > 23 || off_minute > 59) return false;
            offset = (off_hour * 60 + off_minute) * (east ? 1 : -1);
        } else {
            take_char(&s, 'Z');
        }
        if (s.n) return false;
    }
    // Days from the civil date, counting years from March.
    int64_t y = year - (month <= 2) + 400;
    int64_t days = y * 365 + y / 4 - y / 100 + y / 400 + (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1;
    days -= 719468 + 146097;
    *ms = (((days * 24 + hour) * 60 + minute - offset) * 60 + second) * 1000 + milli;
    return true;
}

static bool scheme_of(sv s, sv *scheme) {
    size_t colon = sv_find(s, ':');
    char first = s.n ? to_lower(s.p[0]) : 0;
    if (colon == s.n || first < 'a' || first > 'z') return false;
    for (size_t i = 1; i < colon; i++) {
        char c = to_lower(s.p[i]);
        if (!(is_digit(c) || (c >= 'a' && c <= 'z') || c == '+' || c == '-' || c == '.')) return false;
    }
    *scheme = sv_head(s, colon);
    return true;
}

static COLD_NOINLINE size_t find_any(sv s, const char *set) {
    for (size_t i = 0; i < s.n; i++)
        if (s.p[i] && strchr(set, s.p[i])) return i;
    return s.n;
}

bool parse_url(sv s, url_parts *out) {
    *out = (url_parts){};
    if (!scheme_of(s, &out->scheme)) return false;
    s = sv_from(s, out->scheme.n + 1);
    if (!sv_starts(s, "//")) return false;
    s = sv_from(s, 2);
    sv authority = sv_head(s, find_any(s, "/?#"));
    s = sv_from(s, authority.n);
    s.n = sv_find(s, '#');
    out->path = sv_head(s, sv_find(s, '?'));
    out->query = out->path.n < s.n ? sv_from(s, out->path.n + 1) : (sv){};

    size_t host_end = authority.n && authority.p[0] == '[' ? sv_find(authority, ']') + 1 : sv_find(authority, ':');
    if (host_end > authority.n) return false;
    out->host = sv_head(authority, host_end);
    sv rest = sv_from(authority, host_end);
    if (rest.n) {
        if (rest.p[0] != ':' || rest.n > 6) return false;
        out->port = sv_from(rest, 1);
        unsigned port = 0;
        for (size_t i = 0; i < out->port.n; i++) {
            if (!is_digit(out->port.p[i])) return false;
            port = port * 10 + (unsigned)(out->port.p[i] - '0');
        }
        if (port > 65535) return false;
    }
    if (!out->host.n) return false;
    if (out->host.p[0] == '[') return find_any(out->host, " %@\\/<>^|") == out->host.n;
    for (size_t i = 0; i < out->host.n; i++)
        if ((unsigned char)out->host.p[i] <= ' ') return false;
    return find_any(out->host, "%@[]\\<>^|\x7f") == out->host.n;
}

bool video_id_from(sv input, sv *id) {
    *id = input;
    if (is_video_id(input)) return true;
    url_parts url;
    if (!parse_url(js_trim(input), &url)) return false;
    for (sv q = url.query; q.n;) {
        sv pair = sv_head(q, sv_find(q, '&'));
        q = sv_from(q, pair.n + (pair.n < q.n));
        if (!sv_starts(pair, "v=")) continue;
        *id = percent_decode(sv_from(pair, 2), true);
        if (is_video_id(*id)) return true;
        break; // searchParams.get reads the first one only
    }
    sv path = url.path;
    while (path.n && path.p[path.n - 1] == '/') path.n--;
    size_t start = path.n;
    while (start && path.p[start - 1] != '/') start--;
    *id = sv_from(path, start);
    return is_video_id(*id);
}

bool is_unreserved(char c) { return is_id_char(c) || (c && strchr(".!~*'()", c)); }

static COLD_NOINLINE void put_percent(buf *b, char c) {
    static const char hex[] = "0123456789ABCDEF";
    char out[3] = {'%', hex[(unsigned char)c >> 4], hex[c & 15]};
    put(b, (sv){out, 3});
}

void put_component(buf *b, sv s) {
    for (size_t i = 0; i < s.n; i++) is_unreserved(s.p[i]) ? put_c(b, s.p[i]) : put_percent(b, s.p[i]);
}

void put_form(buf *b, sv s) {
    for (size_t i = 0; i < s.n; i++) {
        char c = s.p[i];
        if (is_id_char(c) || c == '.' || c == '*') put_c(b, c);
        else if (c == ' ') put_c(b, '+');
        else put_percent(b, c);
    }
}

void put_escaped(buf *b, sv s, const char *extra) {
    for (size_t i = 0; i < s.n; i++) {
        unsigned char c = (unsigned char)s.p[i];
        if (c <= ' ' || c >= 0x7f || strchr(extra, c)) put_percent(b, s.p[i]);
        else put_c(b, s.p[i]);
    }
}

sv percent_decode(sv s, bool plus_is_space) {
    buf b = {};
    for (size_t i = 0; i < s.n; i++) {
        int hi, lo;
        if (s.p[i] == '%' && i + 2 < s.n && (hi = hex_digit(s.p[i + 1])) >= 0 && (lo = hex_digit(s.p[i + 2])) >= 0) {
            put_c(&b, (char)(hi << 4 | lo));
            i += 2;
        } else {
            put_c(&b, plus_is_space && s.p[i] == '+' ? ' ' : s.p[i]);
        }
    }
    return buf_sv(&b);
}
