typedef int ffi_int;
typedef char ffi_char;

typedef struct ffi_loop { int state; } ffi_loop;
typedef struct ffi_dns_request { int state; } ffi_dns_request;
typedef struct ffi_connect_request {
    int state;
} ffi_connect_request;
typedef struct ffi_tcp { int state; } ffi_tcp;

struct ffi_addrinfo {
    int family;
    int socket_type;
    int protocol;
    int flags;
};
struct ffi_sockaddr { int family; };
struct ffi_sockaddr_storage { long alignment; char bytes[32]; };

#define FFI_AF_UNSPEC 0
#define FFI_AF_INET 2
#define FFI_AF_INET6 10
#define FFI_SOCK_STREAM 1
#define FFI_IPPROTO_TCP 6
#define FFI_AI_NUMERICSERV 1024

typedef void (*ffi_dns_callback)(
    ffi_dns_request *, int, struct ffi_addrinfo *);
typedef void (*ffi_connect_callback)(
    ffi_connect_request *, int);

static int ffi_getaddrinfo(
    ffi_loop *loop,
    ffi_dns_request *request,
    ffi_dns_callback callback,
    const char *node,
    const char *service,
    const struct ffi_addrinfo *hints
) {
    (void)loop;
    (void)request;
    (void)callback;
    (void)node;
    (void)service;
    (void)hints;
    return 0;
}

static int ffi_tcp_connect(
    ffi_connect_request *request,
    ffi_tcp *tcp,
    const struct ffi_sockaddr *address,
    ffi_connect_callback callback
) {
    (void)request;
    (void)tcp;
    (void)address;
    (void)callback;
    return 0;
}
