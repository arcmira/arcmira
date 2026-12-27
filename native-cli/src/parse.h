// Checks and conversions for the text the CLI takes: ids, dates, URLs, and JavaScript's idea of
// whitespace and string length.
#pragma once
#include "base.h"

sv js_trim(sv s) COLD_NOINLINE;            // String.prototype.trim
bool js_has_space(sv s) COLD_NOINLINE;     // /\s/
size_t js_length(sv s) COLD_NOINLINE;      // UTF-16 code units
sv utf8_clean(sv s) COLD_NOINLINE;         // each invalid sequence becomes U+FFFD, as TextDecoder does
bool has_line_break(sv s) COLD_NOINLINE;   // CR, LF or NUL: never allowed in a request line or header

bool is_video_id(sv s) COLD_NOINLINE;      // [A-Za-z0-9_-]{11}
bool is_channel_id(sv s) COLD_NOINLINE;    // UC + 22 of the same
bool is_entity_id(sv s) COLD_NOINLINE;     // ent_ + digits
bool is_tracker_id(sv s) COLD_NOINLINE;    // trk_ + non-space
bool is_mcp_call_id(sv s) COLD_NOINLINE;   // mcpc_ + 32 lower-case hex digits

// Milliseconds since 1970 of YYYY-MM-DD[THH:MM[:SS[.fff]][Z|+HH:MM]]; false when it is not one.
// A time without an offset is read as UTC.
bool parse_date(sv s, int64_t *ms) COLD_NOINLINE;

typedef struct {
    sv scheme, host, port, path, query; // scheme and host as typed; path may be empty
} url_parts;
bool parse_url(sv s, url_parts *out) COLD_NOINLINE; // absolute URLs with a host
bool video_id_from(sv input, sv *id) COLD_NOINLINE; // an id, or a URL carrying ?v=ID or ending in /ID

bool is_unreserved(char c) COLD_NOINLINE; // what encodeURIComponent leaves alone
void put_component(buf *b, sv s) COLD_NOINLINE;                  // encodeURIComponent
void put_form(buf *b, sv s) COLD_NOINLINE;                       // application/x-www-form-urlencoded
void put_escaped(buf *b, sv s, const char *extra) COLD_NOINLINE; // URL parser escaping: controls, space, 8-bit, `extra`
sv percent_decode(sv s, bool plus_is_space) COLD_NOINLINE;
