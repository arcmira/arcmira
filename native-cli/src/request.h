// Sending a request to the API with the key in use, and turning what goes wrong into messages.
#pragma once
#include "cli.h"
#include "http.h"
#include "json.h"

typedef struct {
    http_request http;
    http_response res;
    bool sdk; // retry once and word errors the way the SDK does; `arcmira api` does neither
} call;

// Work out the key and where it came from. False when there is none.
bool find_key(cli *c) COLD_NOINLINE;
int need_key(cli *c) COLD_NOINLINE; // 0, or the exit code after reporting that there is none

// Read a file whole; "-" is standard input. False when it cannot be read.
bool read_file(sv path, sv *out) COLD_NOINLINE;

// Set up the origin, target and the headers every request has. `route` starts with v1/ and is
// already escaped. Returns 0, or the exit code after reporting a bad --base-url.
int call_init(cli *c, call *k, sv method, sv route) COLD_NOINLINE;
void call_set_route(call *k, sv route) COLD_NOINLINE;

// Send it. Returns 0 when the API answered with success, or the exit code after reporting.
int call_send(cli *c, call *k) COLD_NOINLINE;

// Report that the API could not be reached. Returns 1.
int report_unreachable(cli *c, sv why) COLD_NOINLINE;

sv new_idempotency_key(void) COLD_NOINLINE;
