// A JSON document in the arena. Strings and numbers point into the parsed text where they can.
#pragma once
#include "base.h"

typedef enum : uint8_t { J_NULL, J_FALSE, J_TRUE, J_NUM, J_STR, J_ARR, J_OBJ } json_type;

typedef struct json {
    struct json *next;  // sibling
    struct json *child; // first element or member
    sv key;             // member name, decoded
    sv val;             // J_STR: decoded text. J_NUM: its JavaScript spelling
    uint32_t len;       // number of children
    json_type type;
    bool key_plain, val_plain; // true when no character needs escaping
} json;

json *json_parse(sv text) COLD_NOINLINE; // null when the text is not JSON; `text` must outlive the result

// Lookups follow a dotted path and return null when any step is missing.
const json *json_get(const json *v, const char *path) COLD_NOINLINE;
static inline bool json_nullish(const json *v) { return !v || v->type == J_NULL; }
bool json_truthy(const json *v) COLD_NOINLINE;
double json_num(const json *v) COLD_NOINLINE; // NaN unless it is a number
sv json_text(const json *v) COLD_NOINLINE;    // what `${v}` prints; a missing value is "undefined"
bool json_same(const json *a, const json *b) COLD_NOINLINE; // === for primitives

// Building
json *json_new(json_type type) COLD_NOINLINE;
json *json_str(sv s) COLD_NOINLINE;
json *json_str_c(const char *s) COLD_NOINLINE;
json *json_number(double v) COLD_NOINLINE;
void json_push(json *array, json *item) COLD_NOINLINE;
void json_set(json *object, sv key, json *item) COLD_NOINLINE; // keeps the position of a key that exists
void json_set_c(json *object, const char *key, json *item) COLD_NOINLINE;
void json_drop(json *object, sv key) COLD_NOINLINE;

void put_json_string(buf *b, sv s) COLD_NOINLINE;
void put_json(buf *b, const json *v) COLD_NOINLINE;        // JSON.stringify(v)
void put_json_pretty(buf *b, const json *v) COLD_NOINLINE; // JSON.stringify(v, null, 2)
