#ifndef TITAN_ABI3_VALUES_H
#define TITAN_ABI3_VALUES_H
#include "titan.h"
#ifndef TITAN_BUILD_ABI3
#error "ABI 3 value services require the ABI 3 runtime"
#endif

/* All stack coordinates crossing a relocating call are savestack byte offsets.
 * A pointer from titan_value_slot is valid only until the next moving call. */
TITAN_RUNTIME_FUNC ptrdiff_t titan_values_open(lua_State *L, int count);
TITAN_RUNTIME_FUNC int titan_scope_reserve(void);
TITAN_RUNTIME_FUNC void titan_long_double_add(void *out, const void *a, const void *b);
TITAN_RUNTIME_FUNC void titan_long_double_sub(void *out, const void *a, const void *b);
TITAN_RUNTIME_FUNC void titan_long_double_mul(void *out, const void *a, const void *b);
TITAN_RUNTIME_FUNC void titan_long_double_div(void *out, const void *a, const void *b);
TITAN_RUNTIME_FUNC void titan_long_double_neg(void *out, const void *a);
TITAN_RUNTIME_FUNC int titan_long_double_truth(const void *a);
TITAN_RUNTIME_FUNC int titan_long_double_for(const void *first, const void *last, const void *step);
TITAN_RUNTIME_FUNC int titan_raw_float_for(double first, double last, double step);
TITAN_RUNTIME_FUNC void titan_values_close(lua_State *L, ptrdiff_t base);
TITAN_RUNTIME_FUNC lua_Unsigned titan_run_distance(lua_Integer first, lua_Integer last);
TITAN_RUNTIME_FUNC lua_Integer titan_dots_index(lua_State *L, lua_Integer index, lua_Integer start,
    lua_Integer count, const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_run_absent(lua_State *L, lua_Integer index, lua_Unsigned count,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_tail_budget(int want, lua_Integer used, int prefix);
TITAN_RUNTIME_FUNC lua_Integer titan_tail_extent(lua_State *L, lua_Unsigned count, lua_Integer skip,
    lua_Integer used, int want, int sink, const char *file, int line, int column);
TITAN_RUNTIME_FUNC lua_Integer titan_argument_count(lua_State *L, int fixed);
TITAN_RUNTIME_FUNC int titan_flex_want(lua_State *L, int fixed, const char *name);
TITAN_RUNTIME_FUNC lua_Integer titan_open_results(lua_State *L, ptrdiff_t base, int prefix, int want);
TITAN_RUNTIME_FUNC void titan_stack_argument(lua_State *L, int index, int expected, int strict, TValue *out);
TITAN_RUNTIME_FUNC void titan_cell_new(lua_State *L, ptrdiff_t root, const TValue *initial);
TITAN_RUNTIME_FUNC Udata *titan_checked_cell(lua_State *L, const TValue *value);
TITAN_RUNTIME_FUNC void *titan_raw_cell_new(lua_State *L, ptrdiff_t root, const void *initial, size_t size);
TITAN_RUNTIME_FUNC void *titan_raw_cell_push(lua_State *L, size_t size);
TITAN_RUNTIME_FUNC void *titan_checked_raw_cell(lua_State *L, const TValue *value, size_t size);
TITAN_RUNTIME_FUNC void titan_capture_pointer(TValue *out, void *pointer);
TITAN_RUNTIME_FUNC void *titan_read_pointer(lua_State *L, const TValue *value);
TITAN_RUNTIME_FUNC void *titan_checked_pointer(lua_State *L, const TValue *value);
TITAN_RUNTIME_FUNC Udata *titan_checked_udata(lua_State *L, const TValue *value);
TITAN_RUNTIME_FUNC Udata *titan_raw_udata(const TValue *value);
TITAN_RUNTIME_FUNC void *titan_function_identity(lua_State *L, const TValue *value, const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_value_is_collectable(const TValue *value);
TITAN_RUNTIME_FUNC Udata *titan_array_proxy(Table *array);
TITAN_RUNTIME_FUNC void titan_value_udata_pointer(lua_State *L, TValue *out, Udata *value);
TITAN_RUNTIME_FUNC double titan_capture_long_double(lua_State *L, const void *input);
TITAN_RUNTIME_FUNC void titan_capture_unsigned(lua_State *L, lua_Unsigned value);
TITAN_RUNTIME_FUNC void titan_lambda_new(lua_State *L, Udata *module, lua_CFunction lua,
    const TitanStringConst *key, void *native, lua_CFunction strict, int count, const TValue *captures, ptrdiff_t root);
TITAN_RUNTIME_FUNC void titan_lambda_check(lua_State *L, CClosure *fn, void *native, int count);
TITAN_RUNTIME_FUNC void titan_lambda_project(lua_State *L, CClosure *fn, void *native,
    int count, const unsigned char *cells);
TITAN_RUNTIME_FUNC int titan_lambda_arguments(lua_State *L, int first, int count);
TITAN_RUNTIME_FUNC void titan_lambda_restore(lua_State *L, Udata *module, int first,
    lua_CFunction lua, const TitanStringConst *key, void *native, lua_CFunction strict, int count,
    const unsigned char *cells);
TITAN_RUNTIME_FUNC void titan_recovery_keys(lua_State *L, ptrdiff_t first);
TITAN_RUNTIME_FUNC void titan_recovery_raise(lua_State *L, const TValue *error, TString *trace);
TITAN_RUNTIME_FUNC void titan_recovery_report(lua_State *L, int status);
TITAN_RUNTIME_FUNC void titan_bind_raw_checked(lua_State *L, Udata *owner, const char *name,
    const char *key_name, const TitanStringConst *expected, void **cell);
TITAN_RUNTIME_FUNC void *titan_raw_address(void **cell);
TITAN_RUNTIME_FUNC void titan_c_conversion_error(lua_State *L, const char *file, int line, int column,
    const char *message);
TITAN_RUNTIME_FUNC lua_Integer titan_float_to_integer(lua_State *L, lua_Number number,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_float_is_integer(lua_Number number);
TITAN_RUNTIME_FUNC int titan_c_fits_double(const void *input);
TITAN_RUNTIME_FUNC int titan_c_fits_float(double number);
TITAN_RUNTIME_FUNC int titan_c_fits_int(double number, int bits, int is_signed);
TITAN_RUNTIME_FUNC int titan_c_bool(double number);
TITAN_RUNTIME_FUNC int titan_test_c_bool(const TValue *value, int dynamic);
TITAN_RUNTIME_FUNC int titan_checked_c_bool(lua_State *L, const TValue *value, int dynamic,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_c_i128_fits_float(const void *input, int is_signed);
TITAN_RUNTIME_FUNC double titan_c_i128_to_double(const void *input, int is_signed);
TITAN_RUNTIME_FUNC uint32_t titan_c_i128_to_float_bits(const void *input, int is_signed);
TITAN_RUNTIME_FUNC void titan_c_i128_to_long_double(void *out, const void *input, int is_signed);
TITAN_RUNTIME_FUNC int titan_c_i128_fits_int(const void *input, int is_signed, int dest_bits, int dest_signed);
TITAN_RUNTIME_FUNC uint64_t titan_c_i128_low(const void *input);
TITAN_RUNTIME_FUNC void titan_c_int_to_i128(void *out, uint64_t input, int is_signed);
TITAN_RUNTIME_FUNC int titan_c_i128_truth(const void *input);
TITAN_RUNTIME_FUNC void titan_c_i128_unary(void *out, const void *input, int kind);
TITAN_RUNTIME_FUNC void titan_c_i128_binary(void *out, const void *a, const void *b, int op, int is_signed);
TITAN_RUNTIME_FUNC int titan_c_i128_compare(const void *a, const void *b, int relation, int is_unsigned);
TITAN_RUNTIME_FUNC int titan_c_i128_for(const void *cursor, const void *limit, const void *step, int is_signed);
TITAN_RUNTIME_FUNC double titan_c_long_double_cast(const void *value);
TITAN_RUNTIME_FUNC void titan_c_integer_to_long_double(void *result, uint64_t input, int is_signed);
TITAN_RUNTIME_FUNC uint64_t titan_c_read_bits(const void *source, size_t offset, int width, int is_signed);
TITAN_RUNTIME_FUNC void titan_c_write_bits(void *destination, size_t offset, int width, uint64_t value);
TITAN_RUNTIME_FUNC void titan_c_to_long_double(void *result, double number);
TITAN_RUNTIME_FUNC double titan_c_from_long_double(lua_State *L, const void *value,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC TValue *titan_value_slot(lua_State *L, ptrdiff_t offset);
TITAN_RUNTIME_FUNC void *titan_value_payload(Udata *object);
TITAN_RUNTIME_FUNC const char *titan_string_bytes(TString *text);
TITAN_RUNTIME_FUNC int titan_byte_test(const void *base, lua_Integer length, lua_Integer capacity, int counted);
TITAN_RUNTIME_FUNC TString *titan_byte_copy(lua_State *L, const void *base, lua_Integer length,
    lua_Integer capacity, int counted, const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_c_index_check(lua_State *L, const void *base, lua_Integer index,
    lua_Integer length, const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_nominal_tail(lua_State *L, size_t *cursor, size_t total, int nuv,
    lua_Integer count, size_t minimum, size_t prefix, size_t stride, size_t alignment,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_owned_install(lua_State *L, Udata *module, int slot,
    const char *builtin, const char *name, const TitanStringConst *key, lua_Integer stride);
TITAN_RUNTIME_FUNC Udata *titan_owned_new(lua_State *L, Table *mt, lua_Integer count,
    lua_Integer minimum, lua_Integer prefix, lua_Integer stride, ptrdiff_t root, const char *file, int line, int column);
TITAN_RUNTIME_FUNC Udata *titan_owned_match(const TValue *value, const Table *mt,
    lua_Integer minimum, lua_Integer prefix, lua_Integer stride);
TITAN_RUNTIME_FUNC lua_Integer titan_owned_count(const Udata *owner);
TITAN_RUNTIME_FUNC void titan_value_copy(lua_State *L, TValue *out, const TValue *input);
TITAN_RUNTIME_FUNC void titan_value_push(lua_State *L, const TValue *input);
TITAN_RUNTIME_FUNC void titan_value_nil(TValue *out);
TITAN_RUNTIME_FUNC void titan_value_boolean(TValue *out, int value);
TITAN_RUNTIME_FUNC void titan_value_integer(TValue *out, lua_Integer value);
TITAN_RUNTIME_FUNC void titan_value_float(TValue *out, lua_Number value);
TITAN_RUNTIME_FUNC void titan_value_string(lua_State *L, TValue *out, TString *value);
TITAN_RUNTIME_FUNC void titan_value_map(lua_State *L, TValue *out, Table *value);
TITAN_RUNTIME_FUNC void titan_value_userdata(lua_State *L, TValue *out, Udata *value);
TITAN_RUNTIME_FUNC void titan_value_array(lua_State *L, TValue *out, Table *value);
TITAN_RUNTIME_FUNC int titan_value_kind(const TValue *value);
TITAN_RUNTIME_FUNC int titan_dynamic_scalar(const TValue *input, int expected, TValue *out);
TITAN_RUNTIME_FUNC int titan_value_truth(const TValue *value);
TITAN_RUNTIME_FUNC void titan_value_barrier(lua_State *L, Udata *object, const TValue *value);
TITAN_RUNTIME_FUNC void titan_value_failure(lua_State *L, const TValue *value, const char *expected,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_value_error(lua_State *L, const char *message);
TITAN_RUNTIME_FUNC void titan_bind_record(lua_State *L, Udata *consumer, int slot, Udata *owner,
    const TitanRuntimeMember *member);
TITAN_RUNTIME_FUNC Table *titan_map_new(lua_State *L, ptrdiff_t slot);
TITAN_RUNTIME_FUNC lua_Integer titan_string_length(TString *value);
TITAN_RUNTIME_FUNC TString *titan_integer_text(lua_State *L, lua_Integer value);
TITAN_RUNTIME_FUNC TString *titan_float_text(lua_State *L, lua_Number value);
TITAN_RUNTIME_FUNC TString *titan_string_concat(lua_State *L, TString *const *parts, size_t count);
TITAN_RUNTIME_FUNC void titan_map_store(lua_State *L, Table *table, const TValue *key,
    const TValue *value, int raw);
TITAN_RUNTIME_FUNC lua_Integer titan_map_length(lua_State *L, Table *table, ptrdiff_t base,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_map_equal(lua_State *L, const TValue *left, const TValue *right);
TITAN_RUNTIME_FUNC int titan_value_equal(const TValue *left, const TValue *right);
TITAN_RUNTIME_FUNC int titan_string_order(lua_State *L, const TValue *left, const TValue *right, int relation);
TITAN_RUNTIME_FUNC int titan_int_float(lua_Integer x, lua_Number y, int relation);
TITAN_RUNTIME_FUNC int titan_c_long_double_compare(const void *a, const void *b, int relation);
TITAN_RUNTIME_FUNC int titan_float_int(lua_Number x, lua_Integer y, int relation);
TITAN_RUNTIME_FUNC lua_Integer titan_integer_division(lua_State *L, lua_Integer x, lua_Integer y,
    int modulo, int line);
TITAN_RUNTIME_FUNC lua_Number titan_numeric_pow(lua_Number x, lua_Number y);
TITAN_RUNTIME_FUNC int titan_integer_for(lua_State *L, lua_Integer first, lua_Integer limit,
    lua_Integer step, lua_Unsigned *remaining, const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_float_for(lua_State *L, lua_Number first, lua_Number limit,
    lua_Number step, const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_float_in_range(lua_Number first, lua_Number limit, lua_Number step);
TITAN_RUNTIME_FUNC Table *titan_vector_new(lua_State *L, Udata *owner, int slot, lua_Integer capacity, ptrdiff_t base);
TITAN_RUNTIME_FUNC Table *titan_vector_copy(lua_State *L, Table *source, TValue *out);
TITAN_RUNTIME_FUNC Table *titan_vector_backing(lua_State *L, const TValue *boxed, int qualifier);
TITAN_RUNTIME_FUNC lua_Integer titan_array_count(Table *array);
TITAN_RUNTIME_FUNC void titan_array_push_backing(lua_State *L, Table *array);
TITAN_RUNTIME_FUNC void titan_vector_writer(lua_State *L, Udata *owner, int slot, lua_CFunction writer);
TITAN_RUNTIME_FUNC Udata *titan_vector_owner(lua_State *L, TitanModuleSymbols resolver);
TITAN_RUNTIME_FUNC void titan_vector_init(lua_State *L, Table *array, int index, const TValue *input);
TITAN_RUNTIME_FUNC void titan_vector_read(lua_State *L, Table *array, lua_Integer index, TValue *result);
TITAN_RUNTIME_FUNC void titan_vector_write(lua_State *L, Table *array, lua_Integer index, const TValue *input);
TITAN_RUNTIME_FUNC void titan_value_record(lua_State *L, Udata *module, const TitanRuntimeSchema *schema,
    int metatable, int statics, int constructor, int visible);
TITAN_RUNTIME_FUNC Udata *titan_source_import(lua_State *L, const TitanRuntimeImport *edge,
    const TitanRuntimeModule *owner, const TitanRuntimeMember **bindings);
TITAN_RUNTIME_FUNC const TitanRuntimeMember *titan_source_member(lua_State *L, Udata *owner,
    const char *symbol, const TitanRuntimeMember *want);
TITAN_RUNTIME_FUNC Udata *titan_global_owner(lua_State *L, const char *name, size_t length);
TITAN_RUNTIME_FUNC void titan_lua_argument(lua_State *L, int index, int expected, TValue *out);
TITAN_RUNTIME_FUNC int titan_matches_nominal(const TValue *value, Table *expected);
TITAN_RUNTIME_FUNC Udata *titan_wrapped_nominal(const Udata *object, Table *expected);
TITAN_RUNTIME_FUNC Udata *titan_interface_receiver(const TValue *value, Table *interface_mt, Table *concrete_mt);
TITAN_RUNTIME_FUNC int titan_callable_mode(lua_State *L, const TValue *value, const TitanStringConst *key);
TITAN_RUNTIME_FUNC void titan_adjust_callable(lua_State *L, Udata *module, const TValue *input,
    const TitanStringConst *source_key, void (*restore)(lua_State *, Udata *, int), TValue *out);
TITAN_RUNTIME_FUNC void titan_relay_callable(lua_State *L, Udata *module, const TValue *input,
    const TitanStringConst *source_key, const TitanStringConst *target_key,
    void (*restore)(lua_State *, Udata *, int), TValue *out);
TITAN_RUNTIME_FUNC CClosure *titan_adapter_source(lua_State *L, CClosure *adapter,
    const TitanStringConst *source_key);
TITAN_RUNTIME_FUNC ptrdiff_t titan_lua_call(lua_State *L, const TValue *value, const TValue *inputs,
    int nargs, int wanted, int mode);
TITAN_RUNTIME_FUNC void titan_lua_result(lua_State *L, ptrdiff_t offset, int expected, int mode, TValue *out);
TITAN_RUNTIME_FUNC void titan_bind_method(lua_State *L, Udata *module, Udata *self,
    const char *symbol, TValue *out);
TITAN_RUNTIME_FUNC void titan_value_interface(lua_State *L, Udata *module, const char *name,
    int slot, const char *const *fields, int count);
TITAN_RUNTIME_FUNC void titan_bind_metatable(lua_State *L, Udata *consumer, int slot,
    Udata *owner, const char *symbol, int brand);
TITAN_RUNTIME_FUNC Udata *titan_interface_argument(lua_State *L, const TValue *input, Table *expected);
TITAN_RUNTIME_FUNC void titan_value_union(lua_State *L, Udata *module, const char *name,
    int metatable, int statics, int visible);
TITAN_RUNTIME_FUNC void titan_value_member(lua_State *L, Udata *module, int metatable,
    const char *name, int closure, int method);
TITAN_RUNTIME_FUNC void titan_bind_union(lua_State *L, Udata *consumer, int slot, Udata *owner,
    const TitanRuntimeMember *member);
TITAN_RUNTIME_FUNC Table *titan_projection_array(lua_State *L, lua_Unsigned count);
TITAN_RUNTIME_FUNC void titan_projection_append(lua_State *L, Table *array, lua_Integer index, const TValue *item);
TITAN_RUNTIME_FUNC void titan_projection_result(lua_State *L, TValue *out);
TITAN_RUNTIME_FUNC lua_Integer titan_projection_integer(lua_State *L, const TValue *value, int bits, int sign, int width);
TITAN_RUNTIME_FUNC double titan_projection_float(lua_State *L, const TValue *value, int single);
TITAN_RUNTIME_FUNC void *titan_projection_pointer(lua_State *L, const TValue *value);
TITAN_RUNTIME_FUNC void titan_projection_format(lua_State *L, const void *input, TValue *out);
TITAN_RUNTIME_FUNC void titan_projection_parse(lua_State *L, const TValue *value, void *out);
TITAN_RUNTIME_FUNC Table *titan_projection_input(lua_State *L, const TValue *source, int arity);
TITAN_RUNTIME_FUNC void titan_projection_item(Table *items, int index, TValue *out);
/* Compile-time field policy only. All GC-bearing state and metatables are
 * resolved from the declaring state on each invocation. */
typedef struct TitanWireField {
    const char *owner;
    const char *nominal;
    int variant, index;
    int kind, optional;
    int detail, qualifier;
    int slot;
    size_t count;
    TitanCodecCProfile profile;
} TitanWireField;
TITAN_RUNTIME_FUNC void titan_wire_enter(lua_State *L, TitanCodecState *state, Udata *object,
    const TitanCodecPath *parent, int depth, TitanCodecPath *path);
TITAN_RUNTIME_FUNC void titan_wire_leave(lua_State *L);
TITAN_RUNTIME_FUNC int64_t titan_wire_begin(lua_State *L, TitanCodecState *state, int number);
TITAN_RUNTIME_FUNC void titan_wire_end(lua_State *L, TitanCodecState *state, int64_t mark);
TITAN_RUNTIME_FUNC void titan_wire_depth(lua_State *L, int depth);
TITAN_RUNTIME_FUNC void titan_wire_put(lua_State *L, TitanCodecState *state, const TitanWireField *plan,
    const TValue *item, const TitanCodecPath *path, int depth, const void *array);
TITAN_RUNTIME_FUNC int titan_wire_select(lua_State *L, TitanCodecState *state, const char *name,
    const uint8_t *data, size_t length, int depth, int count, TitanCodecField *arm);
TITAN_RUNTIME_FUNC void titan_wire_parse(lua_State *L, const uint8_t *data, size_t length, TitanCodecField *fields,
    int count, int depth);
TITAN_RUNTIME_FUNC int titan_wire_get(lua_State *L, TitanCodecState *state, const TitanWireField *plan,
    Udata *module, const uint8_t *data, size_t length, const TitanCodecField *fields,
    int depth, ptrdiff_t scratch, void *array);
TITAN_RUNTIME_FUNC void titan_trace_function(lua_State *L, const char *symbol, const char *name,
    lua_CFunction coercive, lua_CFunction strict);
#endif
