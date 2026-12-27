// The command table, and the parsing and checks every command shares.
#pragma once
#include "base.h"

enum {
    OPT_BOOL = 1,
    OPT_MULTI = 2,
    OPT_DATE = 4,
    OPT_SECONDS = 8,
    OPT_RESERVED = 16,
};

typedef struct {
    const char *name;
    const char *param;  // the query parameter it becomes, or null when the command handles it
    const char *one_of; // "a, b, c"
    const char *alias;  // "other=canonical, ..."
    uint32_t lo, hi;    // whole-number range when hi is set
    char letter;
    uint8_t flags;
} option;

typedef struct {
    const option *spec;
    sv value; // .p is null for a boolean
} given;

typedef enum : uint8_t { TAKES_NONE, TAKES_ONE, TAKES_OPTIONAL, TAKES_TEXT, TAKES_MANY, TAKES_ANY } shape;

typedef enum : uint8_t {
    KEY_FIRST,    // no key is an error, reported before anything the command checks
    KEY_LATE,     // the command calls need_key after its own checks
    KEY_OPTIONAL, // sent when there is one
    KEY_UNUSED,
} key_rule;

typedef struct cli cli;

typedef struct {
    const char *name, *usage;
    const option *options; // ends with a null name
    int (*run)(cli *c);
    shape takes;
    key_rule key;
    const char *also; // statuses the SDK names besides the common ones, like "402, 503"
} command;

struct cli {
    buf out, err;
    const command *cmd;
    given *options;
    sv *words; // positional arguments after the command name
    size_t option_count, word_count;
    char **argv; // without the program name; null-terminated
    bool json;
    sv base_url, key, key_source;
};

extern const command COMMANDS[]; // ends with a null name

// Parse argv, answer what needs no command (help, version, mistakes), or run the command.
int cli_main(cli *c, int argc, char **argv);

const given *cli_last(const cli *c, const char *name) COLD_NOINLINE; // the last use of an option, or null
sv cli_value(const cli *c, const char *name) COLD_NOINLINE;          // its value; .p is null when absent
size_t cli_count(const cli *c, const char *name) COLD_NOINLINE;
sv cli_canonical(const option *o, sv value) COLD_NOINLINE; // the value an alias stands for
sv cli_words(const cli *c) COLD_NOINLINE; // the positional arguments joined by spaces

// Report a mistake and return exit code 2. A hint is a command to try, an option or a word.
int cli_usage(cli *c, const char *code, sv message, sv hint) NOINLINE;
int cli_err(cli *c, const char *code, const char *message) NOINLINE;
sv cli_closest(sv input, sv candidates) COLD_NOINLINE; // from "a, b, c"; empty when nothing is close

// The next item of "a, b, c"; false at the end.
bool next_item(sv *list, sv *item) COLD_NOINLINE;
