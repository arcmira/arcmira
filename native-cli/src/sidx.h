// The ISO-BMFF segment index box: byte ranges and times of a video's segments, as JSON.
#pragma once
#include "base.h"

// Each appends one line of JSON and returns null, or appends nothing and returns the reason.
const char *sidx_put_refs(buf *out, sv data);
const char *sidx_put_bounds(buf *out, sv data);
const char *sidx_put_window(buf *out, sv data, double start, double end);
