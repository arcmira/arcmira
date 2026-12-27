// What each command prints for people. Every printer writes data to `out` and notes to `err`, and
// returns the exit code.
#pragma once
#include "json.h"

typedef struct {
    buf out, err;
    sv sent_before;      // --before as given; .p is null when absent
    sv key_source;       // where the API key came from
    char **argv;         // the command line, for the "more rows" note
    bool only_sponsored; // search ran with --kind sponsored alone
    bool json;           // errors go out as JSON
} printer;

typedef int print_fn(printer *p, const json *r);

print_fn print_search, print_resolve, print_mentions, print_momentum, print_sponsors, print_recommendations,
    print_episodes, print_transcript, print_json_result, print_occurrences, print_status, print_whoami,
    print_monitors, print_monitor, print_trackers, print_monitor_trackers, print_followed, print_attached,
    print_slack, print_feedback;

// Exit codes that depend on the response, reported after either form of output.
print_fn exit_transcript, exit_followed;

// Report an error that has no usage hint. Returns 1.
int put_error(buf *err, bool json, sv message) COLD_NOINLINE;
int put_err_s(buf *err, bool json, const char *message) NOINLINE;
// The error JavaScript raises for reading `property` of a missing value. Returns 1.
int fault(printer *p, const json *value, const char *property) COLD_NOINLINE;
