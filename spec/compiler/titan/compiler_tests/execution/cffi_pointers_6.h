typedef struct ffi_handle { void *data; } ffi_handle;
typedef struct ffi_tcp {
    void *data;
    int tcp_state;
} ffi_tcp;
typedef struct ffi_stream { void *data; } ffi_stream;
typedef struct ffi_pipe {
    void *data;
    int pipe_state;
} ffi_pipe;
typedef struct ffi_request { void *data; } ffi_request;
typedef struct ffi_fs {
    void *data;
    int fs_state;
} ffi_fs;

typedef void (*ffi_close_cb)(ffi_handle *);
static void ffi_close(ffi_handle *handle, ffi_close_cb callback) {
    (void)handle;
    (void)callback;
}
static int ffi_cancel(ffi_request *request) {
    (void)request;
    return 0;
}
