/* Type names that a header also defines as function-like macros.
 *
 * `cui_box` follows CUI, where each widget's options typedef shares its name
 * with the variadic scope macro that opens the widget. `shadow_stat` follows
 * POSIX `stat`: a struct tag and a function-like macro with one spelling. The
 * preprocessor expands either name only where `(` follows it, so every
 * declaration here that needs a parenthesized declarator comes before the
 * macro definitions. */
#ifndef TITAN_SPEC_FFI_065_MACRO_SHADOWED_H
#define TITAN_SPEC_FFI_065_MACRO_SHADOWED_H

typedef struct cui_box {
    int width;
    int height;
} cui_box;

struct shadow_stat {
    int size;
};

typedef cui_box (*cui_box_maker)(int, int);
typedef struct cui_box_grid {
    cui_box (*rows)[2];
} cui_box_grid;

static inline int cui_box_begin(const cui_box *options) {
    return options->width * options->height;
}

static inline cui_box cui_box_make(int width, int height) {
    cui_box box = { width, height };
    return box;
}

static inline cui_box cui_box_double(int width, int height) {
    cui_box box = { width * 2, height * 2 };
    return box;
}

static inline cui_box cui_box_apply(cui_box_maker maker, int width, int height) {
    return maker(width, height);
}

static inline cui_box_maker cui_box_pick(int doubled) {
    return doubled ? cui_box_double : cui_box_make;
}

static inline cui_box_grid cui_box_grid_make(void) {
    static cui_box storage[2] = { { 1, 2 }, { 3, 4 } };
    cui_box_grid grid = { &storage };
    return grid;
}

static inline struct shadow_stat shadow_stat_make(int size) {
    struct shadow_stat result = { size };
    return result;
}

static inline int shadow_stat_read(const struct shadow_stat *status) {
    return status->size;
}

#define cui_box(...) cui_box_begin(&(cui_box){ __VA_ARGS__ })
#define shadow_stat(path, status) shadow_stat_read(status)

/* The header keeps using its own macros after defining them. */
static inline int cui_box_area(int width, int height) {
    return cui_box(.width = width, .height = height);
}

static inline int shadow_stat_size(int size) {
    struct shadow_stat status = shadow_stat_make(size);
    return shadow_stat("ignored", &status);
}

#endif
