typedef struct ffi_packet {
    int len;
    char data[];
} ffi_packet;
extern ffi_packet ffi_pkt;
