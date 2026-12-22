typedef int ffi_int;
typedef int *ffi_int_pointer;
typedef void ffi_void;
typedef int ffi_callback(void);

typedef struct ffi_point {
    int x;
    int y;
} ffi_point;

typedef union ffi_cell {
    int count;
    double number;
} ffi_cell;

struct ffi_tag_point {
    int number;
};

union ffi_tag_cell {
    int integer_value;
    double number;
};

struct ffi_opaque;
typedef struct ffi_opaque *ffi_opaque_pointer;

typedef int ffi_row[2];
typedef int ffi_vector[3];
typedef int ffi_unsized[];

typedef struct ffi_flexible {
    int length;
    unsigned char bytes[];
} ffi_flexible;

static ffi_vector ffi_global_vector;
        typedef struct ffi_other_point {
        int x;
        int y;
    } ffi_other_point;

    static void ffi_fill_point(ffi_point *point) {
        point->x = 1;
    }
    static void ffi_fill_other_point(ffi_other_point *point) {
        point->x = 3;
    }
    static void ffi_fill_vector(int *values) {
        values[0] = 2;
    }
    static void ffi_read_point(const ffi_point *point) {
        (void)point;
    }
