/* C enums whose compiler-selected carrier does or does not fit lua_Integer. */
#ifndef CHECKER_WIDE_H
#define CHECKER_WIDE_H
typedef enum { FFI_SAFE_ZERO = 0, FFI_SAFE_HIGH = 0xffffffffU } ffi_safe_enum;
typedef enum { FFI_WIDE_ZERO = 0, FFI_WIDE_HIGH = 0x8000000000000000ULL } ffi_wide_enum;
enum ffi_named_wide_enum { FFI_NAMED_WIDE_ZERO = 0, FFI_NAMED_WIDE_HIGH = 0x8000000000000000ULL };
static enum { FFI_OBJECT_ZERO = 0, FFI_OBJECT_ONE = 1 } ffi_enum_object;
static ffi_safe_enum ffi_safe_take(ffi_safe_enum value) { return value; }
static ffi_wide_enum ffi_wide_take(ffi_wide_enum value) { return value; }
typedef ffi_wide_enum (*ffi_wide_callback)(void);
static ffi_wide_enum ffi_wide_result(void) { return FFI_WIDE_HIGH; }
static ffi_wide_callback ffi_wide_pointer(void) { return ffi_wide_result; }
typedef enum { FFI_PTR_ZERO = 0, FFI_PTR_WIDE = 0x8000000000000000ULL } ffi_pointer_wide_enum;
typedef ffi_wide_enum ffi_wide_pair[2];
typedef struct { ffi_wide_enum field; ffi_wide_pair items; int ok; } ffi_wide_box;
static ffi_wide_box ffi_wide_global_box;
static ffi_wide_box *ffi_wide_global_box_pointer = &ffi_wide_global_box;
static ffi_wide_pair ffi_wide_global_items;
static ffi_wide_enum *ffi_wide_global_pointer = ffi_wide_global_items;
static int ffi_wide_count(const ffi_wide_enum *items) { return items != 0; }
#endif
