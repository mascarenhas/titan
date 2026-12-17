typedef struct ffi_crt_stream { int marker; } ffi_crt_stream;
static ffi_crt_stream ffi_crt_streams[3] = { { 0 }, { 17 }, { 29 } };
static ffi_crt_stream *ffi_crt_iob_func(unsigned index) {
    return &ffi_crt_streams[index];
}
static ffi_crt_stream *ffi_crt_iob(void) {
    return ffi_crt_streams;
}
#define ffi_crt_stdout (ffi_crt_iob_func(1))
#define ffi_crt_stderr (ffi_crt_iob_func(2))
#define ffi_crt_indexed (&ffi_crt_iob()[1])
#define ffi_crt_base (ffi_crt_iob())
