// One HTTP(S) request at a time.
//
// Default build: http:// uses POSIX sockets; https:// runs /usr/bin/curl, so TLS always comes from
// the platform and never from this code. With ARCMIRA_USE_LIBCURL both go through libcurl.
// No build follows redirects.
#pragma once
#include "base.h"
#include "parse.h"

enum : size_t { HTTP_MAX_BODY = 32u * 1024 * 1024 };

typedef struct {
    sv name, value;
} http_header;

typedef struct {
    sv method;
    url_parts origin;   // scheme, host and port are used
    sv target;          // path and query, already escaped
    http_header headers[24];
    size_t header_count;
    sv body;
    bool has_body;
} http_request;

typedef struct {
    int status;
    sv reason, request_id, retry_after, rate_limit_reset;
    sv body;
} http_response;

typedef enum {
    HTTP_OK,
    HTTP_INVALID,   // refused before anything was sent
    HTTP_FAILED,    // no response
    HTTP_CUT_SHORT, // the connection ended inside the body
    HTTP_TIMED_OUT,
    HTTP_TOO_BIG,
} http_result;

// Header names compare case-insensitively; a second value replaces the first.
void http_set_header(http_request *req, sv name, sv value) COLD_NOINLINE;
void http_hdr(http_request *req, const char *name, sv value) NOINLINE;
void http_hdr_s(http_request *req, const char *name, const char *value) NOINLINE;

// On anything but HTTP_OK, *detail says why: for HTTP_FAILED it is a code such as ECONNREFUSED.
http_result http_send(const http_request *req, http_response *res, sv *detail);
