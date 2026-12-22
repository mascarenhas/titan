#include <string.h>

typedef int ffi_int;

typedef struct ffi_point {
    int x;
    int y;
} ffi_point;

typedef struct ffi_other_point {
    int x;
    int y;
} ffi_other_point;

typedef union ffi_cell {
    int count;
    double number;
} ffi_cell;

struct ffi_tag_point {
    int count;
};

union ffi_tag_cell {
    int count;
    double number;
};

typedef struct ffi_anonymous_holder {
    union {
        int count;
        double number;
    } cell;
    struct {
        int number;
    } items[2];
} ffi_anonymous_holder;

typedef ffi_int ffi_row[2];

static int ffi_all_zero(
    ffi_point *point,
    ffi_cell *cell,
    ffi_int *values,
    ffi_row *matrix,
    struct ffi_tag_point *tag_point,
    union ffi_tag_cell *tag_cell
) {
    return point->x == 0 && point->y == 0
        && cell->count == 0
        && values[0] == 0 && values[1] == 0 && values[2] == 0
        && matrix[0][0] == 0 && matrix[0][1] == 0
        && matrix[1][0] == 0 && matrix[1][1] == 0
        && tag_point->count == 0 && tag_cell->count == 0;
}

static void ffi_fill_point(ffi_point *point) {
    point->x = 17;
    point->y = 23;
}

static void ffi_fill_values(ffi_int *values) {
    values[0] = 31;
    values[1] = 37;
    values[2] = 41;
}

static void ffi_fill_other_point(ffi_other_point *point) {
    const int fields[2] = {67, 71};
    memcpy(point, fields, sizeof(fields));
}

static ffi_point ffi_make_point(int x, int y) {
    ffi_point point = { x, y };
    return point;
}

static int ffi_read_anonymous(ffi_anonymous_holder *holder) {
    return holder->cell.count + holder->items[1].number;
}
        #include <stdarg.h>

    typedef void (*ffi_variadic_fill_fn)(int tag, ...);

    static void ffi_variadic_fill(int tag, ...) {
        va_list args;
        ffi_point *point;
        va_start(args, tag);
        point = va_arg(args, ffi_point *);
        va_end(args);
        point->x = tag * 10 + 1;
        point->y = tag * 10 + 2;
    }

    static ffi_variadic_fill_fn ffi_get_variadic_fill(void) {
        return ffi_variadic_fill;
    }
