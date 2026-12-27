#include <errno.h>
#include <unistd.h>

#include "cli.h"
#include "text.h"

static COLD_NOINLINE bool write_all(int fd, sv s) {
    while (s.n) {
        ssize_t n = write(fd, s.p, s.n);
        if (n > 0) s = sv_from(s, (size_t)n);
        else if (errno != EINTR) return false;
    }
    return true;
}

int main(int argc, char **argv) {
    sv only = argc == 2 ? sv_c(argv[1]) : (sv){};
    if (argc <= 1 || sv_is(only, "--help") || sv_is(only, "-h")) return !write_all(1, sv_c(HELP));
    if (sv_is(only, "--version") || sv_is(only, "-v")) return !write_all(1, SV(VERSION "\n"));
    cli c = {};
    int code = cli_main(&c, argc - 1, argv + 1);
    bool written = write_all(1, buf_sv(&c.out));
    write_all(2, buf_sv(&c.err));
    arena_free();
    return written || code ? code : 1;
}
