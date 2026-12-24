/* Narrow operations over the pinned Lua 5.5.1 macros. Layout, representation
 * selection, conversions and the order of effects are chosen by the emitter. */
#include "abi3_values.h"
#include "lapi.h"
#include "ldo.h"
#include "lfunc.h"
#include "lauxlib.h"
#include "lvm.h"
#include <errno.h>
#include <float.h>
#include <math.h>

/* The compiler opens these representations in line (llvm/tagged.titan). It
 * takes offsets and structure sizes from target.tpk, but spells the tags and
 * the widths of these fields itself. */
#define FIELD_SIZE(type, field) sizeof(((type *)0)->field)
_Static_assert(FIELD_SIZE(TValue, tt_) == 1 && FIELD_SIZE(TString, tt) == 1, "tags are bytes");
_Static_assert(FIELD_SIZE(Udata, nuvalue) == 2 && offsetof(Udata, nuvalue) == offsetof(Udata0, nuvalue),
               "both userdata headers count user values alike");
_Static_assert(FIELD_SIZE(CClosure, nupvalues) == 1, "a closure counts its upvalues in a byte");
_Static_assert(FIELD_SIZE(Udata, len) == sizeof(void *) && sizeof(TitanInterfaceMethod) == sizeof(void *),
               "an Interface payload is a vector of pointers");
_Static_assert(offsetof(StackValue, val) == 0 && sizeof(ptrdiff_t) == sizeof(void *), "stack slots are values");
_Static_assert(LUA_VNIL == 0 && novariant(0xFF) == 0x0F, "nil is any tag whose basic type is zero");
_Static_assert(LUA_VFALSE == 0x01 && LUA_VTRUE == (LUA_VFALSE | 1 << 4), "boolean tags");
_Static_assert(LUA_VNUMINT == 0x03 && LUA_VNUMFLT == 0x13, "number tags");
_Static_assert(LUA_TSTRING == 4 && BIT_ISCOLLECTABLE == 0x40, "a string's tag is its object variant, marked collectable");
_Static_assert(ctb(LUA_VTABLE) == 0x45 && ctb(LUA_VUSERDATA) == 0x47 && ctb(LUA_VCCL) == 0x66,
               "table, userdata and C closure tags");
_Static_assert(LUA_VLIGHTUSERDATA == 0x02, "light userdata tag");
_Static_assert(udatamemoffset(0) == offsetof(Udata0, bindata) &&
               udatamemoffset(2) == offsetof(Udata, uv) + 2 * sizeof(UValue), "userdata payload offsets");
/* A Map read finds a short string in its node, and #s reads a TString. */
#define ALIGN_UP(n, type) (((n) + _Alignof(type) - 1) / _Alignof(type) * _Alignof(type))
#define NODE_NEXT ALIGN_UP(offsetof(TValue, tt_) + 2, int)
_Static_assert(offsetof(Node, u.key_tt) == offsetof(Node, u) + offsetof(TValue, tt_) + 1 &&
               offsetof(Node, u.next) == offsetof(Node, u) + NODE_NEXT &&
               offsetof(Node, u.key_val) == offsetof(Node, u) + ALIGN_UP(NODE_NEXT + sizeof(int), Value),
               "the fields of NodeKey follow those of a TValue");
_Static_assert(FIELD_SIZE(Node, u.key_tt) == 1 && FIELD_SIZE(Node, i_val) == sizeof(TValue) &&
               offsetof(Value, gc) == 0, "a node holds a key and a TValue");
_Static_assert(ctb(LUA_VSHRSTR) == 0x44, "short string tag");
_Static_assert(FIELD_SIZE(Table, lsizenode) == 1 && FIELD_SIZE(Table, asize) == 4 &&
               FIELD_SIZE(TString, hash) == 4, "table sizes and string hashes");
_Static_assert(FIELD_SIZE(TString, shrlen) == 1 && (ls_byte)-1 < 0 && LUAI_MAXSHORTLEN <= 127 &&
               LSTRREG < 0 && LSTRFIX < 0 && LSTRMEM < 0, "only a long string has a negative short length");
_Static_assert(offsetof(TString, u) == offsetof(TString, u.lnglen) &&
               FIELD_SIZE(TString, u.lnglen) == sizeof(void *), "a long string's length");
#undef NODE_NEXT
#undef ALIGN_UP
#undef FIELD_SIZE
_Static_assert(FLT_RADIX == 2 && FLT_MANT_DIG == 24 && FLT_MAX_EXP == 128, "llvm/casts.titan spells FLT_MAX");

/* Mutable cells carry their current value in a traced slot. They are shared
 * by live siblings but never cross a transfer boundary as an object. Compiled
 * code reads and writes its own cells in line (llvm/captures.titan spells the
 * raw payload's offset). Only a transfer checks the cookies. */
static const char cell_cookie;
static const char raw_cell_cookie;
#define TITAN_RAW_CELL_OFFSET 16u
_Static_assert(TITAN_RAW_CELL_OFFSET == 16, "llvm/captures.titan spells this offset");

static Udata *cell_at(lua_State *L, ptrdiff_t root, const TValue *initial) {
    Udata *cell = luaS_newudata(L, sizeof(void *), 1);
    setuvalue(L, s2v(restorestack(L, root)), cell);
    *(const void **)getudatamem(cell) = &cell_cookie;
    if (initial) setobj2n(L, &cell->uv[0].uv, initial);
    return cell;
}

void titan_cell_new(lua_State *L, ptrdiff_t root, const TValue *initial) {
    cell_at(L, root, initial);
    luaC_checkGC(L);
}

Udata *titan_checked_cell(lua_State *L, const TValue *value) {
    Udata *cell = ttisfulluserdata(value) ? uvalue(value) : NULL;
    if (!cell || cell->nuvalue != 1 || cell->len != sizeof(void *) ||
        *(const void **)getudatamem(cell) != &cell_cookie) luaL_error(L, "invalid Titan capture cell");
    return cell;
}

void *titan_raw_cell_new(lua_State *L, ptrdiff_t root, const void *initial, size_t size) {
    if (size > MAX_SIZE - TITAN_RAW_CELL_OFFSET) luaL_error(L, "capture cell exceeds size limit");
    Udata *cell = luaS_newudata(L, TITAN_RAW_CELL_OFFSET + size, 0);
    setuvalue(L, s2v(restorestack(L, root)), cell);
    *(const void **)getudatamem(cell) = &raw_cell_cookie;
    void *payload = (char *)getudatamem(cell) + TITAN_RAW_CELL_OFFSET;
    if (initial) memcpy(payload, initial, size);
    else memset(payload, 0, size);
    luaC_checkGC(L);
    return payload;
}

void *titan_raw_cell_push(lua_State *L, size_t size) {
    if (size > MAX_SIZE - TITAN_RAW_CELL_OFFSET) luaL_error(L, "capture cell exceeds size limit");
    luaL_checkstack(L, 1, "restoring raw capture cell");
    Udata *cell = luaS_newudata(L, TITAN_RAW_CELL_OFFSET + size, 0);
    *(const void **)getudatamem(cell) = &raw_cell_cookie;
    void *payload = (char *)getudatamem(cell) + TITAN_RAW_CELL_OFFSET;
    memset(payload, 0, size);
    setuvalue(L, s2v(L->top.p), cell);
    L->top.p++;
    luaC_checkGC(L);
    return payload;
}

void *titan_checked_raw_cell(lua_State *L, const TValue *value, size_t size) {
    Udata *cell = ttisfulluserdata(value) ? uvalue(value) : NULL;
    if (!cell || cell->nuvalue != 0 || cell->len != TITAN_RAW_CELL_OFFSET + size ||
        *(const void **)getudatamem(cell) != &raw_cell_cookie)
        luaL_error(L, "invalid Titan raw capture cell");
    return (char *)getudatamem(cell) + TITAN_RAW_CELL_OFFSET;
}

void titan_capture_pointer(TValue *out, void *pointer) { setpvalue(out, pointer); }
void *titan_read_pointer(lua_State *L, const TValue *value) {
    if (!ttislightuserdata(value)) luaL_error(L, "invalid C pointer capture");
    return pvalue(value);
}

void *titan_checked_pointer(lua_State *L, const TValue *value) {
    if (ttisnil(value)) return NULL;
    if (!ttislightuserdata(value)) luaL_error(L, "type error, expected C pointer");
    return pvalue(value);
}

Udata *titan_raw_udata(const TValue *value) {
    return ttisnil(value) ? NULL : uvalue(value);
}

Udata *titan_checked_udata(lua_State *L, const TValue *value) {
    if (!ttisnil(value) && !ttisfulluserdata(value)) luaL_error(L, "type error, expected C userdata pointer");
    return titan_raw_udata(value);
}

void *titan_function_identity(lua_State *L, const TValue *value, const char *file, int line, int column) {
    if (!iscollectable(value)) titan_c_conversion_error(L, file, line, column, "type error, function value has no GC identity");
    return gcvalue(value);
}

int titan_value_is_collectable(const TValue *value) {
    return iscollectable(value) ? 1 : 0;
}

Udata *titan_array_proxy(Table *array) { return titan_array_require_proxy(array); }

void titan_value_udata_pointer(lua_State *L, TValue *out, Udata *value) {
    (void)L;
    if (value) { setuvalue(L, out, value); }
    else setnilvalue(out);
}

double titan_capture_long_double(lua_State *L, const void *input) {
    long double value;
    memcpy(&value, input, sizeof(value));
    if (value < -DBL_MAX || value > DBL_MAX)
        luaL_error(L, "type error, C scalar is outside its Titan carrier range");
    return (double)value;
}

void titan_capture_unsigned(lua_State *L, lua_Unsigned value) {
    if (value > LUA_MAXINTEGER) luaL_error(L, "type error, C scalar is outside its Titan carrier range");
}

static CClosure *lambda_header(lua_State *L, Udata *module, lua_CFunction lua,
        const TitanStringConst *key, void *native, lua_CFunction strict, int count) {
    if (count < 0 || count > MAXUPVAL - 5) luaL_error(L, "invalid Titan capture count");
    CClosure *fn = luaF_newCclosure(L, 5 + count);
    fn->f = lua;
    setuvalue(L, &fn->upvalue[0], module);
    setpvalue(&fn->upvalue[1], (void *)key);
    setpvalue(&fn->upvalue[2], native);
    setpvalue(&fn->upvalue[3], TITAN_BRAND);
    setfvalue(&fn->upvalue[4 + count], strict);
    return fn;
}

void titan_lambda_new(lua_State *L, Udata *module, lua_CFunction lua, const TitanStringConst *key,
                       void *native, lua_CFunction strict, int count, const TValue *captures, ptrdiff_t root) {
    CClosure *fn = lambda_header(L, module, lua, key, native, strict, count);
    for (int i = 0; i < count; ++i) setobj2n(L, &fn->upvalue[4 + i], &captures[i]);
    setclCvalue(L, s2v(restorestack(L, root)), fn);
    luaC_checkGC(L);
}

void titan_lambda_check(lua_State *L, CClosure *fn, void *native, int count) {
    const TitanTransferEntry *entry = titan_transfer_entry(L, fn);
    if (!entry->coercive || entry->native != native || entry->capture_count != (unsigned)count)
        luaL_error(L, "wrong Titan closure projection");
    luaL_checkstack(L, count, "projecting captures");
}

void titan_lambda_project(lua_State *L, CClosure *fn, void *native, int count, const unsigned char *cells) {
    titan_lambda_check(L, fn, native, count);
    for (int i = 0; i < count; ++i) {
        const TValue *slot = &fn->upvalue[4 + i];
        if (cells[i]) slot = &titan_checked_cell(L, slot)->uv[0].uv;
        lua_pushtvalue(L, *slot);
    }
}

int titan_lambda_arguments(lua_State *L, int first, int count) {
    first = lua_absindex(L, first);
    if (count < 1 || count > MAXUPVAL - 5 || first < 1 || first > lua_gettop(L) - count + 1)
        luaL_error(L, "invalid Titan closure captures");
    luaL_checkstack(L, count, "restoring captures");
    return first;
}

/* The generated restore entry pushed count checked, normalized captures.
 * Replace only those temporary roots, never the caller's packet values. */
void titan_lambda_restore(lua_State *L, Udata *module, int first, lua_CFunction lua,
        const TitanStringConst *key, void *native, lua_CFunction strict, int count, const unsigned char *cells) {
    ptrdiff_t base = savestack(L, L->ci->func.p + first);
    for (int i = 0; i < count; ++i) {
        if (cells[i]) {
            StkId slot = restorestack(L, base) + i;
            TValue item = *s2v(slot);
            cell_at(L, savestack(L, slot), &item);
        }
    }
    CClosure *fn = lambda_header(L, module, lua, key, native, strict, count);
    StkId start = restorestack(L, base);
    for (int i = 0; i < count; ++i) setobj2n(L, &fn->upvalue[4 + i], s2v(start + i));
    setclCvalue(L, s2v(start), fn);
    L->top.p = start + 1;
    (void)titan_checked_callable(L, s2v(start), key);
    luaC_checkGC(L);
}

int titan_scope_reserve(void) { return LUA_MINSTACK; }

/* Long double format is target-specific. Inputs are aligned C snapshots,
 * never guessed host binary64 carriers. */
#define LONG_BIN(name, op) \
    void titan_long_double_##name(void *out, const void *a, const void *b) { \
        long double x, y; memcpy(&x, a, sizeof(x)); memcpy(&y, b, sizeof(y)); \
        x = x op y; memcpy(out, &x, sizeof(x)); \
    }
LONG_BIN(add, +)
LONG_BIN(sub, -)
LONG_BIN(mul, *)
LONG_BIN(div, /)
#undef LONG_BIN

void titan_long_double_neg(void *out, const void *a) {
    long double value; memcpy(&value, a, sizeof(value));
    value = -value; memcpy(out, &value, sizeof(value));
}

int titan_long_double_for(const void *first, const void *last, const void *step) {
    long double x, y, by;
    memcpy(&x, first, sizeof(x));
    memcpy(&y, last, sizeof(y));
    memcpy(&by, step, sizeof(by));
    return by >= 0 ? x <= y : x >= y;
}

int titan_raw_float_for(double first, double last, double step) {
    return step >= 0 ? first <= last : first >= last;
}

int titan_long_double_truth(const void *a) {
    long double value; memcpy(&value, a, sizeof(value));
    return value != 0;
}

void titan_bind_raw_checked(lua_State *L, Udata *owner, const char *name,
    const char *key_name, const TitanStringConst *expected, void **cell) {
    TitanModuleSymbols resolve = ((TitanModuleData *)getudatamem(owner))->symbols;
    const TitanStringConst *key = resolve(key_name);
    void *address = resolve(name);
    if (!address || !key || !titan_runtime_key_equal(key, expected))
        luaL_error(L, "invalid private C binding for '%s'", name);
    void *previous = NULL;
    if (!__atomic_compare_exchange_n(cell, &previous, address, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE) &&
        previous != address)
        luaL_error(L, "foreign function '%s' has a different native binding", name);
}

void *titan_raw_address(void **cell) { return __atomic_load_n(cell, __ATOMIC_ACQUIRE); }

void titan_c_conversion_error(lua_State *L, const char *file, int line, int column, const char *message) {
    luaL_error(L, "%s:%d:%d: %s", file, line, column, message);
}

lua_Integer titan_float_to_integer(lua_State *L, lua_Number number, const char *file, int line, int column) {
    lua_Integer n;
    if (!luaV_flttointeger(number, &n, F2Ieq))
        luaL_error(L, "%s:%d:%d: type error, number '%f' has no integer representation", file, line, column, number);
    return n;
}

int titan_float_is_integer(lua_Number number) {
    lua_Integer n;
    return luaV_flttointeger(number, &n, F2Ieq);
}

int titan_c_fits_float(double number) {
    return isfinite(number) && number >= -FLT_MAX && number <= FLT_MAX;
}

int titan_c_fits_int(double number, int bits, int is_signed) {
    double whole = trunc(number);
    double upper = ldexp(1.0, bits - is_signed);
    return isfinite(number) && whole >= (is_signed ? -upper : 0.0) && whole < upper;
}

int titan_c_bool(double number) { return number != 0; }

int titan_test_c_bool(const TValue *value, int dynamic) {
    if (ttisboolean(value)) return 1;
    if (ttisinteger(value)) {
        lua_Integer n = ivalue(value);
        return n == 0 || n == 1;
    }
    if (dynamic) {
        lua_Integer n;
        if (luaV_tointegerns(value, &n, F2Ieq)) return n == 0 || n == 1;
    }
    return 0;
}

int titan_checked_c_bool(lua_State *L, const TValue *value, int dynamic,
                         const char *file, int line, int column) {
    if (ttisboolean(value)) return !l_isfalse(value);
    if (ttisinteger(value)) {
        lua_Integer n = ivalue(value);
        if (n == 0 || n == 1) return (int)n;
    } else if (dynamic) {
        lua_Integer n;
        if (luaV_tointegerns(value, &n, F2Ieq) && (n == 0 || n == 1)) return (int)n;
    }
    if (file) titan_value_failure(L, value, "representable C-integer", file, line, column);
    luaL_error(L, "type error, expected representable C-integer but found %s",
               luaT_objtypename(L, value));
    return 0;
}

typedef __int128 titan_i128;
typedef unsigned __int128 titan_u128;

static titan_u128 read_u128(const void *input) {
    titan_u128 value;
    memcpy(&value, input, sizeof(value));
    return value;
}

static titan_i128 read_i128(const void *input) {
    titan_i128 value;
    memcpy(&value, input, sizeof(value));
    return value;
}

int titan_c_i128_fits_float(const void *input, int is_signed) {
    float f = is_signed ? (float)read_i128(input) : (float)read_u128(input);
    return isfinite(f) ? 1 : 0;
}

double titan_c_i128_to_double(const void *input, int is_signed) {
    return is_signed ? (double)read_i128(input) : (double)read_u128(input);
}

uint32_t titan_c_i128_to_float_bits(const void *input, int is_signed) {
    float f = is_signed ? (float)read_i128(input) : (float)read_u128(input);
    uint32_t bits = 0;
    memcpy(&bits, &f, sizeof(bits));
    return bits;
}

void titan_c_i128_to_long_double(void *out, const void *input, int is_signed) {
    long double result = is_signed ? (long double)read_i128(input) : (long double)read_u128(input);
    memcpy(out, &result, sizeof(result));
}

int titan_c_i128_fits_int(const void *input, int is_signed, int dest_bits, int dest_signed) {
    if (is_signed) {
        titan_i128 v = read_i128(input);
        if (v < 0) {
            if (!dest_signed) return 0;
            titan_i128 min_v = -((titan_i128)1 << (dest_bits - 1));
            return v >= min_v;
        }
        titan_u128 u = (titan_u128)v;
        titan_u128 max_u = (dest_bits >= 64 && !dest_signed)
            ? (titan_u128)UINT64_MAX
            : (((titan_u128)1 << (dest_bits - (dest_signed ? 1 : 0))) - 1u);
        return u <= max_u;
    }
    titan_u128 u = read_u128(input);
    titan_u128 max_u = (dest_bits >= 64 && !dest_signed)
        ? (titan_u128)UINT64_MAX
        : (((titan_u128)1 << (dest_bits - (dest_signed ? 1 : 0))) - 1u);
    return u <= max_u;
}

uint64_t titan_c_i128_low(const void *input) {
    return (uint64_t)read_u128(input);
}

void titan_c_int_to_i128(void *out, uint64_t input, int is_signed) {
    titan_u128 value = is_signed ? (titan_u128)(titan_i128)(int64_t)input : (titan_u128)input;
    memcpy(out, &value, sizeof(value));
}

int titan_c_i128_truth(const void *input) {
    return read_u128(input) != 0 ? 1 : 0;
}

void titan_c_i128_unary(void *out, const void *input, int kind) {
    titan_u128 v = read_u128(input);
    titan_u128 result = kind == 1 ? ~v : (titan_u128)0 - v;
    memcpy(out, &result, sizeof(result));
}

void titan_c_i128_binary(void *out, const void *a, const void *b, int op, int is_signed) {
    titan_u128 x = read_u128(a), y = read_u128(b), result = 0;
    switch (op) {
        case 0: result = x + y; break;
        case 1: result = x - y; break;
        case 2: result = x * y; break;
        case 3: result = is_signed ? (titan_u128)((titan_i128)x / (titan_i128)y) : (x / y); break;
        case 4: result = is_signed ? (titan_u128)((titan_i128)x % (titan_i128)y) : (x % y); break;
        case 5: result = x & y; break;
        case 6: result = x | y; break;
        case 7: result = x ^ y; break;
        case 8: result = x << (unsigned)y; break;
        case 9: result = is_signed ? (titan_u128)((titan_i128)x >> (unsigned)y) : (x >> (unsigned)y); break;
        default: break;
    }
    memcpy(out, &result, sizeof(result));
}

int titan_c_i128_compare(const void *a, const void *b, int relation, int is_unsigned) {
    if (is_unsigned) {
        titan_u128 x = read_u128(a), y = read_u128(b);
        return relation == 0 ? (x == y) : (relation == 1 ? (x < y) : (x <= y));
    }
    titan_i128 x = read_i128(a), y = read_i128(b);
    return relation == 0 ? (x == y) : (relation == 1 ? (x < y) : (x <= y));
}

int titan_c_i128_for(const void *cursor, const void *limit, const void *step, int is_signed) {
    if (!is_signed) return read_u128(cursor) <= read_u128(limit);
    titan_i128 c = read_i128(cursor), l = read_i128(limit), s = read_i128(step);
    return s < 0 ? (l <= c) : (c <= l);
}

double titan_c_long_double_cast(const void *input) {
    long double value;
    memcpy(&value, input, sizeof(value));
    return (double)value;
}

void titan_c_integer_to_long_double(void *result, uint64_t input, int is_signed) {
    long double value = is_signed ? (long double)(int64_t)input : (long double)input;
    memcpy(result, &value, sizeof(value));
}

/* The supported targets number bit fields from the low bit of the first
 * byte. Touch only the containing bytes, including for packed final fields. */
uint64_t titan_c_read_bits(const void *source, size_t offset, int width, int is_signed) {
    const unsigned char *bytes = source;
    uint64_t value = 0;
    for (int i = 0; i < width; ++i)
        value |= (uint64_t)((bytes[(offset + i) >> 3] >> ((offset + i) & 7)) & 1u) << i;
    if (is_signed && width < 64 && (value & (UINT64_C(1) << (width - 1))))
        value |= UINT64_MAX << width;
    return value;
}

void titan_c_write_bits(void *destination, size_t offset, int width, uint64_t value) {
    unsigned char *bytes = destination;
    for (int i = 0; i < width; ++i) {
        unsigned char *byte = &bytes[(offset + i) >> 3];
        unsigned bit = (offset + i) & 7;
        *byte = (unsigned char)((*byte & ~(1u << bit)) | (((value >> i) & 1u) << bit));
    }
}

void titan_c_to_long_double(void *result, double number) {
    long double value = number;
    memcpy(result, &value, sizeof(value));
}

int titan_c_fits_double(const void *input) {
    long double value;
    memcpy(&value, input, sizeof(value));
    return isfinite(value) && value >= -DBL_MAX && value <= DBL_MAX;
}

double titan_c_from_long_double(lua_State *L, const void *input, const char *file, int line, int column) {
    if (!titan_c_fits_double(input))
        titan_c_conversion_error(L, file, line, column, "type error, numeric value is outside the range of float");
    return titan_c_long_double_cast(input);
}

ptrdiff_t titan_values_open(lua_State *L, int count) {
    if (count < 0 || count > INT_MAX - 4) luaL_error(L, "too many protected values");
    luaD_checkstack(L, count + 4);
    if (L->ci->top.p < L->top.p + count + 4) L->ci->top.p = L->top.p + count + 4;
    ptrdiff_t base = savestack(L, L->top.p);
    for (int i = 0; i < count; i++) setnilvalue(s2v(L->top.p + i));
    L->top.p += count;
    return base;
}
void titan_values_close(lua_State *L, ptrdiff_t base) { L->top.p = restorestack(L, base); }
TValue *titan_value_slot(lua_State *L, ptrdiff_t offset) { return s2v(restorestack(L, offset)); }
void *titan_value_payload(Udata *object) { return getudatamem(object); }
const char *titan_string_bytes(TString *text) { return getstr(text); }

int titan_byte_test(const void *base, lua_Integer length, lua_Integer capacity, int counted) {
    if (!counted) return base != NULL;
    return length >= 0 && l_castS2U(length) < MAX_SIZE - sizeof(TString)
        && (capacity < 0 || length <= capacity) && (!length || base);
}

TString *titan_byte_copy(lua_State *L, const void *base, lua_Integer length, lua_Integer capacity,
                         int counted, const char *file, int line, int column) {
    if (!counted) {
        if (!base) luaL_error(L, "%s:%d:%d: foreign string pointer was NULL", file, line, column);
        return luaS_new(L, (const char *)base);
    }
    if (length < 0 || l_castS2U(length) > SIZE_MAX)
        luaL_error(L, "%s:%d:%d: type error, numeric value is outside the range of size_t", file, line, column);
    if (l_castS2U(length) >= MAX_SIZE - sizeof(TString))
        luaL_error(L, "foreign counted string length is too large");
    if (length && !base) luaL_error(L, "foreign counted string pointer was NULL");
    if (capacity >= 0 && length > capacity) luaL_error(L, "foreign counted string exceeds owned storage");
    return luaS_newlstr(L, length ? (const char *)base : "", (size_t)length);
}

void titan_c_index_check(lua_State *L, const void *base, lua_Integer index, lua_Integer length,
                         const char *file, int line, int column) {
    if (!base) luaL_error(L, "%s:%d:%d: cannot index a NULL C pointer", file, line, column);
    if (length >= 0 && l_castS2U(index) >= l_castS2U(length))
        luaL_error(L, "%s:%d:%d: C index %I out of range [0, %I)", file, line, column, index, length);
}

/* A builtin has a shared, authenticated metatable. A nominal C type must
 * retain the declaring module, not a display spelling or a host address. */
void titan_owned_install(lua_State *L, Udata *module, int slot, const char *builtin,
                         const char *name, const TitanStringConst *key, lua_Integer stride) {
    Table *mt;
    if (builtin) {
        const TitanOwnedBuiltin *type = titan_owned_find_builtin(builtin, strlen(builtin));
        if (!type || type->elem_size != l_castS2U(stride)) luaL_error(L, "invalid builtin storage type");
        mt = titan_owned_builtin_metatable(L, type, 1);
    } else {
        luaL_checkstack(L, 4, "installing owned C storage");
        lua_pushlstring(L, key->data, key->len);
        if (lua_rawget(L, LUA_REGISTRYINDEX) == LUA_TNIL) {
            lua_pop(L, 1);
            lua_newtable(L);
            lua_pushinteger(L, TITAN_OWNED);
            lua_rawsetp(L, -2, TITAN_BRAND);
            lua_pushstring(L, name);
            lua_setfield(L, -2, "__name");
            lua_pushstring(L, name);
            lua_setfield(L, -2, "__metatable");
            lua_pushinteger(L, stride);
            lua_rawsetp(L, -2, TITAN_MT_PAYLOAD);
            setuvalue(L, s2v(L->top.p), module); L->top.p++;
            lua_rawsetp(L, -2, TITAN_MT_MOD);
            lua_pushlstring(L, key->data, key->len);
            lua_rawsetp(L, -2, TITAN_MT_TYPE);
            lua_pushlstring(L, key->data, key->len);
            lua_pushvalue(L, -2);
            lua_rawset(L, LUA_REGISTRYINDEX);
        } else {
            if (!lua_istable(L, -1) || lua_rawgetp(L, -1, TITAN_BRAND) != LUA_TNUMBER ||
                !lua_isinteger(L, -1) || lua_tointeger(L, -1) != TITAN_OWNED)
                luaL_error(L, "invalid Titan owned C metatable registry entry");
            lua_pop(L, 1);
            if (lua_rawgetp(L, -1, TITAN_MT_TYPE) != LUA_TSTRING ||
                lua_rawlen(L, -1) != key->len || memcmp(lua_tostring(L, -1), key->data, key->len))
                luaL_error(L, "invalid Titan owned C type identity");
            lua_pop(L, 1);
            if (lua_rawgetp(L, -1, TITAN_MT_PAYLOAD) != LUA_TNUMBER ||
                !lua_isinteger(L, -1) || lua_tointeger(L, -1) != stride)
                luaL_error(L, "invalid Titan owned C element size");
            lua_pop(L, 1);
        }
        mt = hvalue(s2v(L->top.p - 1));
        if (stride > 0) {
            lua_pushstring(L, name);
            if (lua_rawget(L, LUA_REGISTRYINDEX) == LUA_TNIL) {
                lua_pop(L, 1);
                lua_pushstring(L, name);
                lua_pushvalue(L, -2);
                lua_rawset(L, LUA_REGISTRYINDEX);
            } else {
                if (!lua_rawequal(L, -1, -2)) luaL_error(L, "conflicting owned C array registry name '%s'", name);
                lua_pop(L, 1);
            }
        }
        lua_pop(L, 1);
    }
    sethvalue(L, &module->uv[slot].uv, mt);
    luaC_barrierback(L, obj2gco(module), &module->uv[slot].uv);
}

/* Each written tail advances a checked cursor before any later argument
 * executes. The final userdata owns both the prefix and all aligned tails. */
void titan_nominal_tail(lua_State *L, size_t *cursor, size_t total, int nuv, lua_Integer count,
                        size_t minimum, size_t prefix, size_t stride, size_t alignment,
                        const char *file, int line, int column) {
    if (count < 0) luaL_error(L, "%s:%d:%d: C allocation count cannot be negative", file, line, column);
    const size_t limit = MAX_SIZE - udatamemoffset(nuv);
    const size_t pad = (0 - total) & (alignment - 1);
    if (total > limit - pad || l_castS2U(count) > (SIZE_MAX - prefix) / stride)
        goto overflow;
    const size_t start = total + pad;
    size_t bytes = prefix + (size_t)count * stride;
    if (bytes < minimum) bytes = minimum;
    if (bytes > limit - start) goto overflow;
    cursor[0] = start + bytes;
    cursor[1] = start;
    return;
overflow:
    luaL_error(L, "%s:%d:%d: C nominal allocation size overflow", file, line, column);
}

static int owned_bytes(lua_Integer count, lua_Integer minimum, lua_Integer prefix,
                       lua_Integer stride, size_t *size) {
    if (prefix < 0) {
        *size = (size_t)minimum;
        return 1;
    }
    if (count < 0 || l_castS2U(count) > (SIZE_MAX - (size_t)prefix) / (size_t)stride) return 0;
    size_t extent = (size_t)prefix + (size_t)count * (size_t)stride;
    *size = extent < (size_t)minimum ? (size_t)minimum : extent;
    return 1;
}

Udata *titan_owned_new(lua_State *L, Table *mt, lua_Integer count, lua_Integer minimum, lua_Integer prefix,
                       lua_Integer stride, ptrdiff_t root, const char *file, int line, int column) {
    size_t bytes;
    if (count < 0) luaL_error(L, "%s:%d:%d: C allocation count cannot be negative", file, line, column);
    if (!owned_bytes(count, minimum, prefix, stride, &bytes))
        luaL_error(L, "%s:%d:%d: %s", file, line, column,
                   minimum ? "C flexible-array allocation size overflow" : "C allocation size overflow");
    Udata *owner = luaS_newudata(L, bytes, prefix >= 0);
    setuvalue(L, s2v(restorestack(L, root)), owner);
    owner->metatable = mt;
    if (prefix >= 0) setivalue(&owner->uv[0].uv, count);
    memset(getudatamem(owner), 0, bytes);
    luaC_checkGC(L);
    return owner;
}

Udata *titan_owned_match(const TValue *value, const Table *mt, lua_Integer minimum,
                        lua_Integer prefix, lua_Integer stride) {
    if (!ttisfulluserdata(value)) return NULL;
    Udata *owner = uvalue(value);
    if (owner->metatable != mt || owner->nuvalue != (prefix >= 0)) return NULL;
    lua_Integer count = 1;
    if (prefix >= 0) {
        if (!ttisinteger(&owner->uv[0].uv)) return NULL;
        count = ivalue(&owner->uv[0].uv);
    }
    size_t bytes;
    return owned_bytes(count, minimum, prefix, stride, &bytes) && bytes == owner->len ? owner : NULL;
}

lua_Integer titan_owned_count(const Udata *owner) { return ivalue(&owner->uv[0].uv); }
void titan_value_copy(lua_State *L, TValue *out, const TValue *input) {
    (void)L;
    setobj(L, out, input);
}
void titan_value_push(lua_State *L, const TValue *input) {
    setobj2s(L, L->top.p, input);
    L->top.p++;
}
/* The caller reserved three distinct slots. Intern before installing a
 * boundary, so even OOM recovery can clear the trace without allocating. */
void titan_recovery_keys(lua_State *L, ptrdiff_t first) {
    TString *key = luaS_newliteral(L, TITAN_BACKTRACE_KEY);
    setsvalue2s(L, restorestack(L, first), key);
    key = luaS_newliteral(L, TITAN_TRACE_PINNED);
    setsvalue2s(L, restorestack(L, first) + 1, key);
    key = luaS_newliteral(L, "");
    setsvalue2s(L, restorestack(L, first) + 2, key);
}

static void pin_trace(lua_State *L, void *trace) {
    lua_pushliteral(L, TITAN_BACKTRACE_KEY);
    setsvalue2s(L, L->top.p, (TString *)trace);
    L->top.p++;
    lua_rawset(L, LUA_REGISTRYINDEX);
    lua_pushliteral(L, TITAN_TRACE_PINNED);
    lua_pushboolean(L, 1);
    lua_rawset(L, LUA_REGISTRYINDEX);
}

/* Preserve the throw PC in generated code: this helper only sets up Lua's
 * single error operand and optional original trace, never calls lua_error. */
void titan_recovery_raise(lua_State *L, const TValue *error, TString *trace) {
    TValue saved = *error;
    if (trace) {
        int status = titan_uncollected(L, pin_trace, trace);
        if (status != LUA_OK) luaD_throw(L, (TStatus)status);
    }
    titan_value_push(L, &saved);
}

void titan_recovery_report(lua_State *L, int status) {
    titan_unwind_report(L, (TStatus)status);
}

void titan_value_nil(TValue *out) { setnilvalue(out); }
void titan_value_boolean(TValue *out, int value) {
    if (value) setbtvalue(out); else setbfvalue(out);
}
void titan_value_integer(TValue *out, lua_Integer value) { setivalue(out, value); }
void titan_value_float(TValue *out, lua_Number value) { setfltvalue(out, value); }
void titan_value_string(lua_State *L, TValue *out, TString *value) { (void)L; setsvalue(L, out, value); }
void titan_value_map(lua_State *L, TValue *out, Table *value) { (void)L; sethvalue(L, out, value); }
void titan_value_userdata(lua_State *L, TValue *out, Udata *value) { (void)L; setuvalue(L, out, value); }
void titan_value_array(lua_State *L, TValue *out, Table *value) {
    (void)L;
    setuvalue(L, out, titan_array_require_proxy(value));
}
int titan_value_kind(const TValue *value) {
    if (ttisnil(value)) return TITAN_TYPE_NIL;
    if (ttisboolean(value)) return TITAN_TYPE_BOOLEAN;
    if (ttisinteger(value)) return TITAN_TYPE_INTEGER;
    if (ttisfloat(value)) return TITAN_TYPE_FLOAT;
    if (ttisstring(value)) return TITAN_TYPE_STRING;
    if (ttistable(value)) return TITAN_TYPE_MAP;
    if (ttisfulluserdata(value)) return TITAN_TYPE_NOMINAL;
    if (ttislightuserdata(value)) return TITAN_TYPE_C_POINTER;
    return 0;
}
int titan_value_truth(const TValue *value) { return !l_isfalse(value); }
void titan_value_barrier(lua_State *L, Udata *object, const TValue *value) {
    luaC_barrierback(L, obj2gco(object), value);
}
void titan_value_failure(lua_State *L, const TValue *value, const char *expected,
                         const char *file, int line, int column) {
    luaL_error(L, "%s:%d:%d: type error, expected %s but found %s", file, line, column,
               expected, titan_found_type_name(L, value));
}
void titan_value_error(lua_State *L, const char *message) { luaL_error(L, "%s", message); }

lua_Integer titan_map_length(lua_State *L, Table *table, ptrdiff_t base,
                              const char *file, int line, int column) {
    if (checknoTM(table->metatable, TM_LEN)) return l_castU2S(luaH_getn(L, table));
    TValue map;
    sethvalue(L, &map, table);
    luaV_objlen(L, restorestack(L, base), &map);
    TValue *value = s2v(restorestack(L, base));
    if (!ttisinteger(value)) titan_value_failure(L, value, "integer tag", file, line, column);
    return ivalue(value);
}

int titan_map_equal(lua_State *L, const TValue *left, const TValue *right) {
    if (luaV_rawequalobj(left, right)) return 1;
    return ttistable(left) && ttistable(right) && luaV_equalobj(L, left, right);
}

int titan_value_equal(const TValue *left, const TValue *right) {
    return luaV_rawequalobj(left, right);
}

int titan_string_order(lua_State *L, const TValue *left, const TValue *right, int relation) {
    return relation == 1 ? luaV_lessthan(L, left, right) : luaV_lessequal(L, left, right);
}

int titan_c_long_double_compare(const void *a, const void *b, int relation) {
    long double x, y;
    memcpy(&x, a, sizeof x);
    memcpy(&y, b, sizeof y);
    if (!relation) return x == y;
    return relation == 1 ? x < y : x <= y;
}

int titan_int_float(lua_Integer x, lua_Number y, int relation) {
    if (!relation) return titan_eq_intfloat(x, y);
    return relation == 1 ? titan_lt_intfloat(x, y) : titan_le_intfloat(x, y);
}

int titan_float_int(lua_Number x, lua_Integer y, int relation) {
    if (!relation) return titan_eq_intfloat(y, x);
    return relation == 1 ? titan_lt_floatint(x, y) : titan_le_floatint(x, y);
}

lua_Integer titan_integer_division(lua_State *L, lua_Integer x, lua_Integer y, int modulo, int line) {
    if (!y) luaL_error(L, modulo ? "error at line %d, %% by zero" : "error at line %d, divide by zero", line);
    return modulo ? luaV_mod(L, x, y) : luaV_idiv(L, x, y);
}

lua_Number titan_numeric_pow(lua_Number x, lua_Number y) { return luai_numpow(NULL, x, y); }

int titan_integer_for(lua_State *L, lua_Integer first, lua_Integer limit, lua_Integer step,
                      lua_Unsigned *remaining, const char *file, int line, int column) {
    if (!step) luaL_error(L, "%s:%d:%d: 'for' step is zero", file, line, column);
    lua_Unsigned start = l_castS2U(first), finish = l_castS2U(limit), stride = l_castS2U(step);
    if (step > 0) {
        *remaining = (finish - start) / stride;
        return first <= limit;
    }
    *remaining = (start - finish) / (0u - stride);
    return first >= limit;
}

int titan_float_in_range(lua_Number first, lua_Number limit, lua_Number step) {
    return step > 0 ? first <= limit : first >= limit;
}

int titan_float_for(lua_State *L, lua_Number first, lua_Number limit, lua_Number step,
                    const char *file, int line, int column) {
    if (step == 0) luaL_error(L, "%s:%d:%d: 'for' step is zero", file, line, column);
    return titan_float_in_range(first, limit, step);
}

Table *titan_vector_new(lua_State *L, Udata *owner, int slot, lua_Integer capacity, ptrdiff_t base) {
    Table *mutable_mt, *const_mt;
    titan_array_metatables(L, &mutable_mt, &const_mt);
    if (l_castS2U(capacity) > TITAN_ARRAY_MAX_CAPACITY) luaL_error(L, "array index too large");
    if (slot < 0) return titan_const_array_new(L, const_mt, l_castS2U(capacity), restorestack(L, base));
    return titan_array_new(L, mutable_mt, l_castS2U(capacity), &owner->uv[slot].uv, restorestack(L, base));
}

Table *titan_vector_backing(lua_State *L, const TValue *boxed, int qualifier) {
    /* Before the first Array, even interning the private registry key can
     * allocate. Only an Array brand warrants probing the canonical pair. */
    if (!ttisfulluserdata(boxed) || !uvalue(boxed)->metatable) return NULL;
    TValue key, brand;
    setpvalue(&key, TITAN_BRAND);
    if (tagisempty(luaH_get(uvalue(boxed)->metatable, &key, &brand)) || !ttisinteger(&brand) ||
        (ivalue(&brand) != TITAN_ARRAY && ivalue(&brand) != TITAN_CONST_ARRAY)) return NULL;
    Table *mutable_mt, *const_mt;
    titan_array_cached_metatables(L, &mutable_mt, &const_mt);
    if (qualifier == 0) return titan_array_try_backing(boxed, mutable_mt);
    if (qualifier == 1) return titan_array_try_backing(boxed, const_mt);
    return titan_array_try_backing_either(boxed, mutable_mt, const_mt);
}

Table *titan_vector_copy(lua_State *L, Table *source, TValue *out) {
    Table *mutable_mt, *const_mt;
    titan_array_cached_metatables(L, &mutable_mt, &const_mt);
    luaL_checkstack(L, 1, "copying an Array");
    ptrdiff_t saved = savestack(L, L->top.p);
    setnilvalue(s2v(L->top.p)); L->top.p++;
    Table *array = titan_array_shallow_copy(L, source, mutable_mt, const_mt, restorestack(L, saved));
    titan_value_array(L, out, array);
    L->top.p = restorestack(L, saved);
    return array;
}

lua_Integer titan_array_count(Table *array) { return l_castU2S(titan_array_length(array)); }

void titan_array_push_backing(lua_State *L, Table *array) {
    sethvalue2s(L, L->top.p, array);
    L->top.p++;
}

void titan_vector_writer(lua_State *L, Udata *owner, int slot, lua_CFunction writer) {
    luaL_checkstack(L, 1, "installing an Array writer");
    setuvalue(L, s2v(L->top.p), owner);
    L->top.p++;
    lua_pushcclosure(L, writer, 1);
    setobj(L, &owner->uv[slot].uv, s2v(L->top.p - 1));
    luaC_barrierback(L, obj2gco(owner), &owner->uv[slot].uv);
    lua_pop(L, 1);
}

Udata *titan_vector_owner(lua_State *L, TitanModuleSymbols resolver) {
    TValue value = lua_totvalue(L, lua_upvalueindex(1));
    if (!ttisfulluserdata(&value) || uvalue(&value)->len < sizeof(TitanModuleData) ||
        ((TitanModuleData *)getudatamem(uvalue(&value)))->symbols != resolver)
        luaL_error(L, "invalid Titan Array writer owner");
    return uvalue(&value);
}

void titan_vector_init(lua_State *L, Table *array, int index, const TValue *input) {
    lua_assert(index >= 1 && (unsigned)index < array->asize);
    obj2arr(array, (unsigned)index, input);
    luaC_barrierback(L, obj2gco(array), input);
    if (!ttisnil(input)) titan_array_set_length(array, (lua_Unsigned)index);
}

void titan_vector_read(lua_State *L, Table *array, lua_Integer index, TValue *result) {
    titan_array_get(array, index, result);
    if (ttistable(result)) {
        Table *mutable_mt, *const_mt;
        titan_array_cached_metatables(L, &mutable_mt, &const_mt);
        Udata *proxy = titan_array_try_proxy_either(hvalue(result), mutable_mt, const_mt);
        if (proxy) setuvalue(L, result, proxy);
    }
}

void titan_vector_write(lua_State *L, Table *array, lua_Integer index, const TValue *input) {
    luaL_checkstack(L, 1, "writing an Array");
    titan_value_push(L, input);
    titan_array_set_stack(L, array, index, -1);
    lua_pop(L, 1);
}
lua_Integer titan_string_length(TString *value) { return (lua_Integer)tsslen(value); }
TString *titan_integer_text(lua_State *L, lua_Integer value) { return _integer2str(L, value); }
TString *titan_float_text(lua_State *L, lua_Number value) { return _float2str(L, value); }
TString *titan_string_concat(lua_State *L, TString *const *parts, size_t count) {
    size_t total = 0;
    for (size_t i = 0; i < count; i++) {
        size_t length = tsslen(parts[i]);
        if (length >= MAX_SIZE - sizeof(TString) - total) luaL_error(L, "string length overflow");
        total += length;
    }
    char short_bytes[LUAI_MAXSHORTLEN];
    TString *long_string = total > LUAI_MAXSHORTLEN ? luaS_createlngstrobj(L, total) : NULL;
    char *destination = long_string ? getlngstr(long_string) : short_bytes;
    for (size_t i = 0; i < count; i++) {
        size_t length = tsslen(parts[i]);
        memcpy(destination, getstr(parts[i]), length);
        destination += length;
    }
    return long_string ? long_string : luaS_newlstr(L, short_bytes, total);
}

Table *titan_map_new(lua_State *L, ptrdiff_t slot) {
    Table *table = luaH_new(L);
    sethvalue(L, s2v(restorestack(L, slot)), table);
    return table;
}

void titan_map_store(lua_State *L, Table *table, const TValue *key, const TValue *value, int raw) {
    /* The caller reserved three API slots and keeps both snapshots rooted. An
     * ordinary write is lua_settable, but it uses the stack only if it cannot
     * finish in the Table. luaV_finishset may allocate or call `__newindex`. */
    TValue item;
    setobj(L, &item, value);
    int found = raw ? HNOTFOUND : luaH_pset(table, key, &item);
    if (found == HOK) {
        luaC_barrierback(L, obj2gco(table), &item);
        return;
    }
    sethvalue(L, s2v(L->top.p), table);
    L->top.p++;
    titan_value_push(L, key);
    titan_value_push(L, value);
    if (raw) {
        lua_rawset(L, -3);
        lua_pop(L, 1);
    } else {
        luaV_finishset(L, s2v(L->top.p - 3), s2v(L->top.p - 2), s2v(L->top.p - 1), found);
        lua_pop(L, 3);
    }
}

/* Each descriptor has a generated, typed accessor. This lookup only finds
 * it and roots the Lua arguments for the duration of the call. */
static int access_member(lua_State *L) {
    int write = lua_gettop(L) == 3;
    size_t length;
    const char *name = luaL_checklstring(L, 2, &length);
    const TitanRuntimeSchema *schema = lua_touserdata(L, lua_upvalueindex(1));
    TValue owner = lua_totvalue(L, lua_upvalueindex(2));
    TValue receiver = lua_totvalue(L, 1);
    if (!ttisfulluserdata(&receiver) || !lua_getmetatable(L, 1) || !lua_rawequal(L, -1, lua_upvalueindex(3)))
        return luaL_error(L, "invalid receiver for '%s'", schema->name);
    lua_pop(L, 1);
    if (!write) {
        lua_rawgetp(L, lua_upvalueindex(3), TITAN_MT_MEMBERMAP);
        lua_pushvalue(L, 2);
        if (lua_rawget(L, -2) == LUA_TFUNCTION) return 1;
        lua_pop(L, 2);
    }
    for (size_t i = 0; i < schema->field_count; i++) {
        const TitanRuntimeField *field = &schema->fields[i];
        if (strlen(field->name) != length || memcmp(name, field->name, length)) continue;
        if (write && (field->flags & TITAN_RUNTIME_CONST))
            return luaL_error(L, "cannot assign to const field '%s'", field->name);
        TValue item;
        if (write) item = lua_totvalue(L, 3); else setnilvalue(&item);
        field->access(L, uvalue(&owner), uvalue(&receiver), &item, write);
        if (write) return 0;
        titan_value_push(L, &item);
        return 1;
    }
    return luaL_error(L, "field '%s' does not exist in '%s'", name, schema->name);
}

static int constructor_return(lua_State *L, int status, lua_KContext ctx) {
    (void)status;
    (void)ctx;
    return lua_gettop(L);
}

static int construct_record(lua_State *L) {
    int n = lua_gettop(L);
    lua_getfield(L, 1, "new");
    lua_replace(L, 1);
    lua_callk(L, n - 1, LUA_MULTRET, 0, constructor_return);
    return lua_gettop(L);
}

/* Store methods on the instance metatable and static members directly on the
 * namespace table. Its protected metatable carries TITAN_MT_STATICS so
 * titan_bind_record/union remain tamper-proof while Lua can replace public
 * static members (such as `Rec.new`) matching 0.6.7 record-constructor rules. */
static void finish_nominal(lua_State *L, Udata *module, int metatable, int statics, int constructor) {
    (void)module;
    int mt = lua_gettop(L);
    int owner = mt - 1;
    lua_newtable(L);
    lua_rawsetp(L, mt, TITAN_MT_MEMBERMAP);
    lua_newtable(L);
    int ns = lua_gettop(L);
    lua_newtable(L);
    lua_pushliteral(L, "Titan static namespace");
    lua_setfield(L, -2, "__metatable");
    lua_pushvalue(L, mt);
    lua_rawsetp(L, -2, TITAN_MT_STATICS);
    if (constructor >= 0) {
        lua_pushcfunction(L, construct_record);
        lua_setfield(L, -2, "__call");
    }
    lua_setmetatable(L, ns);
    lua_pushvalue(L, ns);
    lua_rawsetp(L, mt, TITAN_MT_STATICS);
    lua_setiuservalue(L, owner, statics + 1);
    lua_setiuservalue(L, owner, metatable + 1);
}

Udata *titan_source_import(lua_State *L, const TitanRuntimeImport *edge,
                           const TitanRuntimeModule *owner, const TitanRuntimeMember **bindings) {
    TitanRuntimeImport direct = *edge;
    direct.direct = owner;
    return titan_runtime_import_at(L, &direct, (const void *)edge, bindings);
}

const TitanRuntimeMember *titan_source_member(lua_State *L, Udata *owner, const char *symbol,
                                              const TitanRuntimeMember *want) {
    TitanModuleSymbols resolve = ((TitanModuleData *)getudatamem(owner))->symbols;
    const TitanRuntimeMember *row = resolve(symbol);
    if (!row || strcmp(row->name, want->name) || row->kind != want->kind ||
        row->flags != want->flags || !titan_runtime_key_equal(&row->key, &want->key) ||
        row->slot >= owner->nuvalue)
        luaL_error(L, "source import has no compatible private member '%s'", want->name);
    if (want->kind == TITAN_RUNTIME_FUNCTION) {
        if (!row->native || !row->callable_key || !want->callable_key ||
            !titan_runtime_key_equal(row->callable_key, want->callable_key))
            luaL_error(L, "incompatible private callable '%s'", want->name);
        CClosure *closure = titan_checked_callable(L, &owner->uv[row->slot].uv, row->callable_key);
        if (uvalue(&closure->upvalue[0]) != owner || pvalue(&closure->upvalue[2]) != row->native)
            luaL_error(L, "wrong source-private callable owner for '%s'", want->name);
    }
    return row;
}

Udata *titan_global_owner(lua_State *L, const char *name, size_t length) {
    if (!titan_path_push_canonical_module(L, name, length) || !lua_rawequal(L, 1, -1))
        luaL_error(L, "invalid module receiver for '%s'", name);
    Udata *owner = uvalue(s2v(L->top.p - 1));
    lua_pop(L, 1);
    return owner;
}

int titan_matches_nominal(const TValue *value, Table *expected) {
    return ttisfulluserdata(value) && uvalue(value)->metatable == expected;
}

/* The record or union inside an Interface wrapper, if `expected` is its
 * metatable. Any Interface will do: generic code bounded by one stores its
 * wrappers where the caller's type is the concrete one. The caller has already
 * found that the object's own metatable is not `expected`. */
Udata *titan_wrapped_nominal(const Udata *object, Table *expected) {
    TValue key, brand;
    if (!object->metatable || object->nuvalue < 2) return NULL;
    setpvalue(&key, TITAN_BRAND);
    if (tagisempty(luaH_get(object->metatable, &key, &brand)) || !ttisinteger(&brand) ||
        ivalue(&brand) != TITAN_INTERFACE || !ttisfulluserdata(&object->uv[0].uv) ||
        !titan_matches_nominal(&object->uv[1].uv, expected)) return NULL;
    return uvalue(&object->uv[1].uv);
}

Udata *titan_interface_receiver(const TValue *value, Table *interface_mt, Table *concrete_mt) {
    if (!titan_matches_nominal(value, interface_mt)) return NULL;
    const Udata *wrapper = uvalue(value);
    if (wrapper->nuvalue < 2 || !titan_matches_nominal(&wrapper->uv[1].uv, concrete_mt))
        return NULL;
    return uvalue(&wrapper->uv[1].uv);
}

/* How to call a value: 0 through Lua, 1 through its native entry, because it is
 * a Titan closure with this key, or 2 through its strict entry. Compiled code
 * recognizes a closure that has the key's own address without this call. */
int titan_callable_mode(lua_State *L, const TValue *value, const TitanStringConst *key) {
    /* Unbranded values retain Lua's dispatch, including __call and its
     * ordinary invocation-time failure for a non-callable value. */
    if (!ttisCclosure(value)) return 0;
    CClosure *fn = clCvalue(value);
    if (fn->nupvalues < 5 || !ttislightuserdata(&fn->upvalue[3]) ||
        pvalue(&fn->upvalue[3]) != TITAN_BRAND) return 0;
    return titan_callable_matches(L, fn, key) ? 1 : 2;
}

static void wrap_callable(lua_State *L, Udata *module, const TValue *input,
                          void (*restore)(lua_State *, Udata *, int), TValue *out) {
    luaL_checkstack(L, 2, "adjusting a callable");
    ptrdiff_t top = savestack(L, L->top.p);
    titan_value_push(L, input);
    restore(L, module, -1);
    setobj(L, out, s2v(L->top.p - 1));
    L->top.p = restorestack(L, top);
}

void titan_adjust_callable(lua_State *L, Udata *module, const TValue *input,
                           const TitanStringConst *source_key,
                           void (*restore)(lua_State *, Udata *, int), TValue *out) {
    if (titan_callable_mode(L, input, source_key) != 1 ||
        clCvalue(input)->nupvalues >= MAXUPVAL) {
        setobj(L, out, input);
        return;
    }
    wrap_callable(L, module, input, restore, out);
}

/* Adjust a callable across a type parameter's constraint. The closure can still
 * have the signature of generic code that it passed through before. Letting it
 * through unchanged would call it with the wrong carriers, so `restore` here
 * accepts any Titan closure. */
void titan_relay_callable(lua_State *L, Udata *module, const TValue *input,
                          const TitanStringConst *source_key, const TitanStringConst *target_key,
                          void (*restore)(lua_State *, Udata *, int), TValue *out) {
    int mode = titan_callable_mode(L, input, source_key);
    if (!mode) {
        setobj(L, out, input);
        return;
    }
    CClosure *fn = clCvalue(input);
    CClosure *origin = titan_adapter_origin(L, fn);
    int crossed = origin && titan_callable_matches(L, origin, target_key);
    if (mode == 1 && crossed) {
        /* No checked adjustment converts across a constraint, so an adapter that
         * turns the target signature into the source's is this relay's inverse. */
        setclCvalue(L, out, origin);
        return;
    }
    if (crossed || titan_callable_matches(L, fn, target_key)) {
        /* It already takes the target's carriers. Another kind of adapter must
         * stay, because its conversions and checks would be lost. */
        setobj(L, out, input);
        return;
    }
    if (fn->nupvalues >= MAXUPVAL)
        luaL_error(L, "a callable has too many captures to cross a type constraint");
    wrap_callable(L, module, input, restore, out);
}

CClosure *titan_adapter_source(lua_State *L, CClosure *adapter, const TitanStringConst *source_key) {
    if (adapter->nupvalues < 6) luaL_error(L, "invalid adjusted closure");
    const TValue *source = &adapter->upvalue[adapter->nupvalues - 2];
    if (!source_key) return clCvalue(source); /* the caller checks its key */
    return titan_checked_callable(L, source, source_key);
}

/* Only a descriptor or collection sink may narrow a selected range. In
 * particular [MININTEGER, MAXINTEGER] must not wrap to the empty range. */
lua_Unsigned titan_run_distance(lua_Integer first, lua_Integer last) {
    if (last < first) return 0;
    lua_Unsigned count = l_castS2U(last) - l_castS2U(first) + 1;
    return count ? count : LUA_MAXUNSIGNED;
}

void titan_run_absent(lua_State *L, lua_Integer index, lua_Unsigned count,
                      const char *file, int line, int column) {
    luaL_error(L, "%s:%d:%d: variadic index %I out of range (count %I)",
               file, line, column, index, l_castU2S(count));
}

lua_Integer titan_dots_index(lua_State *L, lua_Integer index, lua_Integer start, lua_Integer count,
                             const char *file, int line, int column) {
    if (index < 1 || index > count - start)
        titan_run_absent(L, index, l_castS2U(count - start), file, line, column);
    return start + index - 1;
}

int titan_tail_budget(int want, lua_Integer used, int prefix) {
    if (want < 0) return LUA_MULTRET;
    int budget = prefix + (want > used ? want - (int)used : 0);
    if (budget < 0) return 0;
    return budget > TITAN_VARARG_MAX ? TITAN_VARARG_MAX : budget;
}

/* sink = 0: variadic input, 1: flexible output, 2: collection. A finite
 * request can discard a very large range without reading its surplus. */
lua_Integer titan_tail_extent(lua_State *L, lua_Unsigned count, lua_Integer skip,
                              lua_Integer used, int want, int sink, const char *file, int line, int column) {
    lua_Unsigned rest = count > l_castS2U(skip) ? count - l_castS2U(skip) : 0;
    if (sink == 1 && want >= 0) {
        if (used >= want) return 0;
        if (rest > l_castS2U(want - used)) rest = l_castS2U(want - used);
    }
    lua_Unsigned limit = sink >= 2 ? TITAN_ARRAY_MAX_CAPACITY : TITAN_VARARG_MAX;
    if (l_castS2U(used) > limit || rest > limit - l_castS2U(used)) {
        if (sink == 2) luaL_error(L, "%s:%d:%d: array spread is too large", file, line, column);
        if (sink == 3) luaL_error(L, "%s:%d:%d: positional map spread is too large", file, line, column);
        const char *message = sink == 1 ? "too many flexible return values" : "too many variadic arguments";
        luaL_error(L, "%s:%d:%d: %s (max %I)", file, line, column, message, l_castU2S(limit));
    }
    return l_castU2S(rest);
}

lua_Integer titan_argument_count(lua_State *L, int fixed) {
    int n = lua_gettop(L) - fixed;
    if (n > TITAN_VARARG_MAX) luaL_error(L, "too many variadic arguments (%d, max %d)", n, TITAN_VARARG_MAX);
    return n > 0 ? n : 0;
}

int titan_flex_want(lua_State *L, int fixed, const char *name) {
    int n = get_nresults(L->ci->callstatus);
    if (n == LUA_MULTRET) return n;
    n -= fixed;
    if (n > TITAN_VARARG_MAX) {
        luaL_error(L, "too many flexible results requested from Titan function %s (%d, max %d)",
                   name, n, TITAN_VARARG_MAX);
    }
    return n > 0 ? n : 0;
}

lua_Integer titan_open_results(lua_State *L, ptrdiff_t base, int prefix, int want) {
    ptrdiff_t n = L->top.p - restorestack(L, base);
    if (n < prefix) {
        luaL_checkstack(L, prefix - (int)n, "padding Lua results");
        while (n++ < prefix) lua_pushnil(L);
        return 0;
    }
    n -= prefix;
    if (want >= 0 && n > want) n = want;
    if (n > TITAN_VARARG_MAX) luaL_error(L, "too many flexible return values (%d, max %d)", (int)n, TITAN_VARARG_MAX);
    return n;
}

ptrdiff_t titan_lua_call(lua_State *L, const TValue *value, const TValue *inputs,
                         int nargs, int wanted, int mode) {
    luaL_checkstack(L, nargs + (wanted > 0 ? wanted : 0) + 2, "calling a Lua function");
    ptrdiff_t base = savestack(L, L->top.p);
    if (mode == 2) {
        CClosure *fn = clCvalue(value);
        titan_value_push(L, &fn->upvalue[fn->nupvalues - 1]);
    }
    titan_value_push(L, value);
    for (int i = 0; i < nargs; ++i) titan_value_push(L, &inputs[i]);
    luaD_callnoyield(L, restorestack(L, base), wanted);
    if (L->ci->top.p < L->top.p) L->ci->top.p = L->top.p;
    return base;
}

/* The same operation implements dynamic scalar tests (out == NULL), casts
 * and genuine Lua boundaries. A miss leaves the original tag for diagnostics. */
int titan_dynamic_scalar(const TValue *input, int expected, TValue *out) {
    if (expected == TITAN_TYPE_BOOLEAN || (expected == -(int)TITAN_TYPE_BOOLEAN && !ttisnil(input))) {
        if (out) titan_value_boolean(out, !l_isfalse(input));
        return 1;
    }
    if (expected == TITAN_TYPE_FLOAT && ttisnumber(input)) {
        if (out) setfltvalue(out, nvalue(input));
        return 1;
    }
    if (expected == TITAN_TYPE_INTEGER) {
        lua_Integer n;
        if (luaV_tointegerns(input, &n, F2Ieq)) {
            if (out) setivalue(out, n);
            return 1;
        }
    }
    return 0;
}

static void convert_lua_argument(lua_State *L, const TValue *input, int expected, int mode, TValue *out) {
    if (mode == 0 && titan_dynamic_scalar(input, expected, out)) return;
    setobj(L, out, input);
}

void titan_lua_result(lua_State *L, ptrdiff_t offset, int expected, int mode, TValue *out) {
    convert_lua_argument(L, s2v(restorestack(L, offset)), expected, mode, out);
}

void titan_stack_argument(lua_State *L, int index, int expected, int strict, TValue *out) {
    TValue value = lua_totvalue(L, index);
    convert_lua_argument(L, &value, expected, strict, out);
}

void titan_lua_argument(lua_State *L, int index, int expected, TValue *out) {
    TValue value = lua_totvalue(L, index);
    convert_lua_argument(L, &value, expected, 0, out);
}

/* The capture belongs to the actual declaring module, even when a different
 * image performed the extraction. The owning resolver supplies the same
 * restore callback recorded in that image's immutable transfer manifest. */
void titan_bind_method(lua_State *L, Udata *module, Udata *self, const char *symbol, TValue *out) {
    typedef void (*Restore)(lua_State *, Udata *, int);
    TitanModuleSymbols resolve = ((TitanModuleData *)getudatamem(module))->symbols;
    Restore restore = titan_cast_func(Restore, resolve(symbol));
    if (!restore) luaL_error(L, "missing bound method '%s'", symbol);
    luaL_checkstack(L, 2, "binding a Titan method");
    ptrdiff_t top = savestack(L, L->top.p);
    setuvalue(L, s2v(L->top.p), self);
    L->top.p++;
    restore(L, module, -1);
    setobj(L, out, s2v(L->top.p - 1));
    L->top.p = restorestack(L, top);
}

void titan_value_member(lua_State *L, Udata *module, int metatable, const char *name,
                        int closure, int method) {
    int top = lua_gettop(L);
    luaL_checkstack(L, 4, "installing a Titan member");
    titan_value_push(L, &module->uv[metatable].uv);
    lua_rawgetp(L, -1, method ? TITAN_MT_MEMBERMAP : TITAN_MT_STATICS);
    titan_value_push(L, &module->uv[closure].uv);
    lua_setfield(L, -2, name);
    lua_settop(L, top);
}

void titan_value_record(lua_State *L, Udata *module, const TitanRuntimeSchema *schema,
                        int metatable, int statics, int constructor, int visible) {
    luaL_checkstack(L, 8, "installing a Titan record");
    int owner = lua_gettop(L);
    lua_newtable(L);
    int mt = lua_gettop(L);
    lua_pushvalue(L, owner);
    lua_rawsetp(L, mt, TITAN_MT_MOD);
    lua_pushinteger(L, TITAN_RECORD);
    lua_rawsetp(L, mt, TITAN_BRAND);
    lua_pushconstlightuserdata(L, schema);
    lua_rawsetp(L, mt, TITAN_MT_TYPE);
    lua_pushboolean(L, visible);
    lua_rawsetp(L, mt, TITAN_MT_PUBLIC);
    lua_pushlightuserdata(L, titan_cast_func(void *, schema->project));
    lua_rawsetp(L, mt, TITAN_MT_PROJECT);
    if (schema->construct) {
        lua_pushlightuserdata(L, titan_cast_func(void *, schema->construct));
        lua_rawsetp(L, mt, TITAN_MT_CONSTRUCT);
    }
    lua_pushfstring(L, "Titan record %s", schema->name);
    lua_setfield(L, mt, "__metatable");
    lua_pushconstlightuserdata(L, schema);
    lua_pushvalue(L, owner);
    lua_pushvalue(L, mt);
    lua_pushcclosure(L, access_member, 3);
    lua_pushvalue(L, -1);
    lua_setfield(L, mt, "__index");
    lua_setfield(L, mt, "__newindex");
    TValue table = lua_totvalue(L, mt);
    lua_pushstring(L, schema->name);
    lua_rawsetp(L, LUA_REGISTRYINDEX, hvalue(&table));
    finish_nominal(L, module, metatable, statics, constructor);
}

static int union_member(lua_State *L) {
    const char *type = lua_tostring(L, lua_upvalueindex(2));
    if (lua_type(L, 1) != LUA_TUSERDATA || !lua_getmetatable(L, 1) ||
        !lua_rawequal(L, -1, lua_upvalueindex(1)))
        return luaL_error(L, "invalid receiver for '%s'", type);
    lua_pop(L, 1);
    if (lua_gettop(L) == 3)
        return luaL_error(L, "cannot assign member '%s' in union '%s'", luaL_checkstring(L, 2), type);
    lua_rawgetp(L, lua_upvalueindex(1), TITAN_MT_MEMBERMAP);
    lua_pushvalue(L, 2);
    if (lua_rawget(L, -2) == LUA_TFUNCTION) return 1;
    return luaL_error(L, "member '%s' not found in union '%s'", luaL_checkstring(L, 2), type);
}

static int interface_member(lua_State *L) {
    const char *type = lua_tostring(L, lua_upvalueindex(2));
    if (lua_type(L, 1) != LUA_TUSERDATA || !lua_getmetatable(L, 1) ||
        !lua_rawequal(L, -1, lua_upvalueindex(1)))
        return luaL_error(L, "invalid receiver for '%s'", type);
    lua_pop(L, 1);
    if (lua_gettop(L) == 3) return luaL_error(L, "cannot assign a member of '%s'", type);
    lua_rawgetp(L, lua_upvalueindex(1), TITAN_MT_MEMBERMAP);
    lua_pushvalue(L, 2);
    if (lua_rawget(L, -2) == LUA_TFUNCTION) return 1;
    if (lua_isinteger(L, -1)) {
        int slot = (int)lua_tointeger(L, -1);
        if (lua_getiuservalue(L, 1, slot) == LUA_TNONE) return luaL_error(L, "invalid Interface wrapper");
        return 1;
    }
    return luaL_error(L, "member '%s' not found in interface '%s'", luaL_checkstring(L, 2), type);
}

void titan_value_interface(lua_State *L, Udata *module, const char *name, int slot,
                           const char *const *fields, int count) {
    luaL_checkstack(L, 7, "installing a Titan Interface");
    int owner = lua_gettop(L);
    lua_newtable(L);
    int mt = lua_gettop(L);
    titan_pushmodule(L, module);
    lua_rawsetp(L, mt, TITAN_MT_MOD);
    lua_pushinteger(L, TITAN_INTERFACE);
    lua_rawsetp(L, mt, TITAN_BRAND);
    lua_pushstring(L, name);
    lua_rawsetp(L, mt, TITAN_MT_TYPE);
    lua_pushfstring(L, "Titan interface %s", name);
    lua_setfield(L, mt, "__metatable");
    lua_createtable(L, 0, count);
    for (int i = 0; i < count; ++i) {
        lua_pushinteger(L, i + 3);
        lua_setfield(L, -2, fields[i]);
    }
    lua_rawsetp(L, mt, TITAN_MT_MEMBERMAP);
    lua_pushvalue(L, mt);
    lua_pushstring(L, name);
    lua_pushcclosure(L, interface_member, 2);
    lua_pushvalue(L, -1);
    lua_setfield(L, mt, "__index");
    lua_setfield(L, mt, "__newindex");
    lua_pushstring(L, name);
    lua_rawsetp(L, LUA_REGISTRYINDEX, lua_topointer(L, mt));
    lua_setiuservalue(L, owner, slot + 1);
}

/* A checked owner resolver supplies only the local ordinal. Neither the
 * ordinal nor the stateful metatable is part of its public interface. */
void titan_bind_metatable(lua_State *L, Udata *consumer, int slot, Udata *owner,
                          const char *symbol, int brand) {
    TitanModuleSymbols resolve = ((TitanModuleData *)getudatamem(owner))->symbols;
    const uint32_t *where = resolve(symbol);
    if (!where || *where >= owner->nuvalue || !ttistable(&owner->uv[*where].uv))
        luaL_error(L, "missing nominal capability '%s'", symbol);
    TValue *table = &owner->uv[*where].uv;
    Table *mt = hvalue(table);
    TValue key, result;
    setpvalue(&key, TITAN_BRAND);
    if (tagisempty(luaH_get(mt, &key, &result)) || !ttisinteger(&result) || ivalue(&result) != brand)
        luaL_error(L, "wrong nominal kind for '%s'", symbol);
    setpvalue(&key, TITAN_MT_MOD);
    if (tagisempty(luaH_get(mt, &key, &result)) || !ttisfulluserdata(&result) || uvalue(&result) != owner)
        luaL_error(L, "wrong nominal owner for '%s'", symbol);
    setobj(L, &consumer->uv[slot].uv, table);
    luaC_barrierback(L, obj2gco(consumer), table);
}

Udata *titan_interface_argument(lua_State *L, const TValue *input, Table *expected) {
    TValue out;
    luaL_checkstack(L, 1, "anchoring an Interface argument");
    if (!titan_interface_coerce(L, input, expected, 0, &out))
        luaL_error(L, "expected a compatible Interface receiver");
    titan_value_push(L, &out);
    return uvalue(&out);
}

void titan_value_union(lua_State *L, Udata *module, const char *name, int metatable, int statics, int visible) {
    luaL_checkstack(L, 8, "installing a Titan union");
    int owner = lua_gettop(L);
    lua_newtable(L);
    int mt = lua_gettop(L);
    lua_pushvalue(L, owner);
    lua_rawsetp(L, mt, TITAN_MT_MOD);
    lua_pushinteger(L, TITAN_UNION);
    lua_rawsetp(L, mt, TITAN_BRAND);
    lua_pushstring(L, name);
    lua_rawsetp(L, mt, TITAN_MT_TYPE);
    lua_pushboolean(L, visible);
    lua_rawsetp(L, mt, TITAN_MT_PUBLIC);
    lua_pushfstring(L, "Titan union %s", name);
    lua_setfield(L, mt, "__metatable");
    lua_pushvalue(L, mt);
    lua_pushstring(L, name);
    lua_pushcclosure(L, union_member, 2);
    lua_pushvalue(L, -1);
    lua_setfield(L, mt, "__index");
    lua_setfield(L, mt, "__newindex");
    lua_pushstring(L, name);
    lua_rawsetp(L, LUA_REGISTRYINDEX, lua_topointer(L, mt));
    finish_nominal(L, module, metatable, statics, -1);
}

/* Called only for operations needing the metatable, after the runtime has
 * re-elected and checked the provider. Read-only field access needs no slot. */
void titan_bind_record(lua_State *L, Udata *consumer, int slot, Udata *owner,
                       const TitanRuntimeMember *member) {
    TValue key, result, id;
    if (member->slot >= owner->nuvalue || member->schema == NULL)
        luaL_error(L, "missing record capability for '%s'", member->name);
    const TValue *statics = &owner->uv[member->slot].uv;
    Table *mt = ttistable(statics) ? hvalue(statics)->metatable : NULL;
    setpvalue(&key, TITAN_MT_STATICS);
    if (!mt || tagisempty(luaH_get(mt, &key, &result)) || !ttistable(&result))
        luaL_error(L, "missing record metatable for '%s'", member->name);
    setpvalue(&key, TITAN_MT_TYPE);
    if (tagisempty(luaH_get(hvalue(&result), &key, &id)) ||
        !ttislightuserdata(&id) || pvalue(&id) != member->schema)
        luaL_error(L, "invalid record metatable for '%s'", member->name);
    setobj(L, &consumer->uv[slot].uv, &result);
    luaC_barrierback(L, obj2gco(consumer), &result);
}

void titan_bind_union(lua_State *L, Udata *consumer, int slot, Udata *owner, const TitanRuntimeMember *member) {
    if (member->kind != TITAN_RUNTIME_UNION || member->slot >= owner->nuvalue)
        luaL_error(L, "missing union capability for '%s'", member->name);
    const TValue *statics = &owner->uv[member->slot].uv;
    Table *mt = ttistable(statics) ? hvalue(statics)->metatable : NULL;
    TValue key, result, type;
    setpvalue(&key, TITAN_MT_STATICS);
    if (!mt || tagisempty(luaH_get(mt, &key, &result)) || !ttistable(&result))
        luaL_error(L, "missing union metatable for '%s'", member->name);
    setpvalue(&key, TITAN_BRAND);
    if (tagisempty(luaH_get(hvalue(&result), &key, &type)) || !ttisinteger(&type) || ivalue(&type) != TITAN_UNION)
        luaL_error(L, "invalid union metatable for '%s'", member->name);
    setpvalue(&key, TITAN_MT_MOD);
    if (tagisempty(luaH_get(hvalue(&result), &key, &type)) || !ttisfulluserdata(&type) || uvalue(&type) != owner)
        luaL_error(L, "wrong union owner for '%s'", member->name);
    setobj(L, &consumer->uv[slot].uv, &result);
    luaC_barrierback(L, obj2gco(consumer), &result);
}

Table *titan_projection_array(lua_State *L, lua_Unsigned count) {
    return titan_reflect_projection_array(L, count);
}

void titan_projection_append(lua_State *L, Table *array, lua_Integer index, const TValue *item) {
    titan_value_push(L, item);
    titan_reflect_projection_put(L, array, index);
}

void titan_projection_result(lua_State *L, TValue *out) {
    setobj(L, out, s2v(L->top.p - 1));
    lua_pop(L, 1);
}

static int fits_projection(lua_Integer value, int bits, int sign) {
    if (bits == 64) return 1; /* the complete bit pattern, including uint64_t */
    if (!sign) return l_castS2U(value) <= (UINT64_MAX >> (64 - bits));
    lua_Integer limit = INT64_MAX >> (64 - bits);
    return value >= -limit - 1 && value <= limit;
}

lua_Integer titan_projection_integer(lua_State *L, const TValue *value, int bits, int sign, int width) {
    if (!ttisinteger(value)) luaL_error(L, "native integer projection requires integer bits");
    lua_Integer n = ivalue(value);
    if (!fits_projection(n, bits, sign))
        luaL_error(L, bits == 1 ? "native boolean projection out of range" : "native integer projection out of range");
    if (width && !fits_projection(n, width, sign)) luaL_error(L, "native bitfield projection out of range");
    return n;
}

double titan_projection_float(lua_State *L, const TValue *value, int single) {
    if (!ttisfloat(value)) luaL_error(L, "native float projection requires float");
    double n = fltvalue(value);
    if (single && isfinite(n) && !titan_c_fits_float(n)) luaL_error(L, "native float projection out of range");
    return n;
}

void *titan_projection_pointer(lua_State *L, const TValue *value) {
    if (!ttislightuserdata(value)) luaL_error(L, "native pointer projection requires a raw pointer");
    return pvalue(value);
}

void titan_projection_format(lua_State *L, const void *input, TValue *out) {
    long double value;
    char text[128];
    memcpy(&value, input, sizeof(value));
    int count = titan_reflect_format_long_double(text, sizeof(text), value);
    if (count < 0 || (size_t)count >= sizeof(text))
        luaL_error(L, "long double projection exceeds its text buffer");
    TString *result = luaS_newlstr(L, text, (size_t)count);
    setsvalue(L, out, result);
}

void titan_projection_parse(lua_State *L, const TValue *value, void *out) {
    if (!ttisstring(value)) luaL_error(L, "long double projection requires hexadecimal text");
    const char *text = getstr(tsvalue(value));
    char *end;
    errno = 0;
    long double number = titan_reflect_parse_long_double(text, &end);
    if (end == text || (size_t)(end - text) != tsslen(tsvalue(value)) ||
        (errno == ERANGE && (number == 0 || isinf(number))))
        luaL_error(L, "invalid or out-of-range long double projection");
    memcpy(out, &number, sizeof(number));
}

Table *titan_projection_input(lua_State *L, const TValue *source, int arity) {
    Table *items = titan_vector_backing(L, source, 2);
    if (!items) luaL_error(L, "reflected construction requires an Array projection");
    if (titan_array_length(items) > (lua_Unsigned)arity) luaL_error(L, "reflected construction has too many values");
    return items;
}

void titan_projection_item(Table *items, int index, TValue *out) {
    if (tagisempty(titan_array_get(items, index, out))) setnilvalue(out);
}

static void trace_table(lua_State *L, const char *key) {
    if (lua_getfield(L, LUA_REGISTRYINDEX, key) != LUA_TTABLE) {
        lua_pop(L, 1);
        lua_newtable(L);
        lua_pushvalue(L, -1);
        lua_setfield(L, LUA_REGISTRYINDEX, key);
    }
}
void titan_trace_function(lua_State *L, const char *symbol, const char *name,
                           lua_CFunction coercive, lua_CFunction strict) {
    luaL_checkstack(L, 3, "registering Titan trace names");
    if (symbol && name) {
        trace_table(L, TITAN_NAMES_KEY);
        lua_pushstring(L, name);
        lua_setfield(L, -2, symbol);
        lua_pop(L, 1);
    }
#ifdef TITAN_TARGET_BROWSER
    if (coercive || strict) {
        trace_table(L, TITAN_ENTRIES_KEY);
        if (coercive) { lua_pushcfunction(L, coercive); lua_pushboolean(L, 1); lua_rawset(L, -3); }
        if (strict) { lua_pushcfunction(L, strict); lua_pushboolean(L, 1); lua_rawset(L, -3); }
        lua_pop(L, 1);
    }
#else
    (void)coercive;
    (void)strict;
#endif
}
