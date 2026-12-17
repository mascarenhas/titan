typedef struct public_native_point {
    int x;
    int samples[2 + 3];
    struct public_native_point *next;
} public_native_point;
