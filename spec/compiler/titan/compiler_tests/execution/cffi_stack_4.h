typedef struct ffi_stream { int state; } ffi_stream;
typedef struct ffi_pipe { int state; } ffi_pipe;

typedef union ffi_stdio_data {
    ffi_stream *stream;
    int descriptor;
} ffi_stdio_data;

typedef struct ffi_stdio_container {
    unsigned int flags;
    ffi_stdio_data data;
} ffi_stdio_container;

typedef struct ffi_process_options {
    ffi_stdio_container *stdio;
    int stdio_count;
} ffi_process_options;

struct ffi_address {
    int flags;
    struct ffi_address *next;
};

static ffi_pipe *ffi_pipe_pointer;
static int ffi_stream_matches_pipe(
    ffi_stdio_container *stdio,
    ffi_pipe *pipe
) {
    return stdio[0].data.stream == (ffi_stream *)pipe;
}
