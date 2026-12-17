#include <lstring.h>
#include <lobject.h>
typedef struct lua_State lua_State;
typedef struct TString TString;
typedef struct TValue TValue;
typedef struct ffi_coro ffi_coro;

static TValue ffi_value_echo(TValue value) {
    return value;
}

static int ffi_value_kind(TValue value) {
    if (ttisnil(&value)) return 1;
    if (ttisboolean(&value)) return 2;
    if (ttisinteger(&value)) return 3;
    if (ttisfloat(&value)) return 4;
    if (ttisstring(&value)) return 5;
    if (ttistable(&value)) return 6;
    if (ttisfunction(&value)) return 7;
    if (ttisfulluserdata(&value)) return 8;
    return 0;
}

static int ffi_const_value_kind(const TValue *value) {
    return value ? ffi_value_kind(*value) : 0;
}

static void ffi_collect(lua_State *L) {
    lua_gc(L, 2, 0);
}

static TValue ffi_make_gc_payload(lua_State *L) {
    TValue value;
    const char *payload = "anchored raw TValue payload";
    TString *str = luaS_newlstr(L, payload, sizeof("anchored raw TValue payload") - 1);
    setsvalue(L, &value, str);
    return value;
}
