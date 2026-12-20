typedef int ffi_int;
typedef struct ffi_packet {
    int tag;
    int items[];
} ffi_packet;
