// Exact decimal <-> double conversion with ECMAScript's Number::toString output, without libc's
// strtod/printf (which would double the size of a static binary).
#pragma once
#include "base.h"

enum : size_t { NUM_MAX = 32 };

size_t num_format(char out[static NUM_MAX], double v) COLD_NOINLINE; // String(v)
sv num_sv(double v) COLD_NOINLINE;
double num_parse(sv s) COLD_NOINLINE;    // s matches [+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?; correctly rounded
double num_from_js(sv s) COLD_NOINLINE;  // Number(s): NaN when s is not a number
sv num_fixed3(double v) COLD_NOINLINE;   // v.toFixed(3) for |v| < 2^53
sv num_locale(double v) COLD_NOINLINE;   // v.toLocaleString("en-US")
