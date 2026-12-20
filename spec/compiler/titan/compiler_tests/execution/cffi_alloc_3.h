typedef struct ffi_packet { int tag; int items[]; } ffi_packet;
typedef union ffi_wide { char tag; long long big; } ffi_wide;
typedef struct ffi_holder {
    union { char tag; long long big; } cell;
    int tail;
} ffi_holder;
