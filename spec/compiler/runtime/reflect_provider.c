/* An ABI 3 file provider and its ordinary target-native reflection constants.
** Compile the same provider without the reflection claim for the closed link. */
#include "titan.h"

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define S(x) {sizeof(x) - 1, x}
#define NONE TITAN_REFLECT_NONE
#define MODULE "fixture.reflect"
#define EMPTY {0, 0}
#define ONE(first) {first, 1}
#define NATIVE(f) titan_cast_func(void *, f)

__attribute__((section(".titan.meta"), aligned(1)))
const char fixture_record[] = "TTMD-COMPILER-ONLY-b7189d28";
int fixture_reflect_types(lua_State *L) {
  lua_pushlstring(L, fixture_record, sizeof(fixture_record) - 1);
  return 1;
}
int fixture_reflect_layouts(lua_State *L) { return fixture_reflect_types(L); }
const char *fixture_reflect_abi_value(void) { return "3"; }
int fixture_reflect_abi(lua_State *L) { lua_pushliteral(L, "3"); return 1; }

/* Module slots and local declaration indexes are not interchangeable. */
enum { DATA_MT = 0, READ_MT, CHOICE_MT, LABEL_MT, OWNED_MT, POINTER_MT,
       DATA_GET, NEW_LABEL, MAKE_CHOICE, READ_Z, READ_A, GENERIC_FN, WIRE_MT, SLOT_COUNT };
enum { GET, NEW, SOME, ZREAD, AREAD, GENERIC, ADAPTER };

static Udata *allocate(lua_State *L, Udata *module, unsigned slot, int count, int tag) {
  luaL_checkstack(L, 3, "anchoring a reflected nominal");
  ptrdiff_t base = savestack(L, L->top.p);
  lua_pushnil(L);
  return titan_new_nominal_udata(L, tag < 0 ? 0 : sizeof(unsigned), count,
                                hvalue(&module->uv[slot].uv), base, 0, tag);
}
static void store(lua_State *L, Udata *object, unsigned slot, const TValue *item) {
  setobj(L, &object->uv[slot].uv, item);
  luaC_barrierback(L, obj2gco(object), item);
}
static void access_id(lua_State *L, Udata *module, Udata *object, TValue *out, int write) {
  if (write || object->nuvalue != 2 || object->metatable != hvalue(&module->uv[DATA_MT].uv))
    luaL_error(L, "invalid id access");
  setobj(L, out, &object->uv[0].uv);
}
static void access_value(lua_State *L, Udata *module, Udata *object, TValue *out, int write) {
  if (object->nuvalue != 2 || object->metatable != hvalue(&module->uv[DATA_MT].uv))
    luaL_error(L, "invalid data access");
  if (write) store(L, object, 1, out);
  else setobj(L, out, &object->uv[1].uv);
}
static void access_snapshot(lua_State *L, Udata *module, Udata *object, TValue *out, int write) {
  if (write || object->nuvalue != 3 || object->metatable != hvalue(&module->uv[READ_MT].uv))
    luaL_error(L, "invalid snapshot access");
  setobj(L, out, &object->uv[2].uv);
}
static void access_label(lua_State *L, Udata *module, Udata *object, TValue *out, int write) {
  if (write || object->nuvalue != 1 || object->metatable != hvalue(&module->uv[LABEL_MT].uv))
    luaL_error(L, "invalid label access");
  setobj(L, out, &object->uv[0].uv);
}
static void access_wire(lua_State *L, Udata *module, Udata *object, TValue *out, int write) {
  if (write || object->nuvalue != 1 || object->metatable != hvalue(&module->uv[WIRE_MT].uv))
    luaL_error(L, "invalid wire access");
  setobj(L, out, &object->uv[0].uv);
}
static void project(lua_State *L, Udata *object, lua_Integer index, TValue *out) {
  if (index != 1 && index != 3) luaL_error(L, "projection skipped the private field gap");
  luaL_checkstack(L, 5000, "moving during projection");
  lua_gc(L, LUA_GCCOLLECT);
  setobj(L, out, &object->uv[index == 1 ? 0 : 1].uv);
}
static void payload(lua_State *L, Udata *object, lua_Integer selector, TValue *out) {
  unsigned tag;
  if (object->len != sizeof(tag)) luaL_error(L, "invalid union");
  memcpy(&tag, getudatamem(object), sizeof(tag));
  if (selector == 0) { setivalue(out, tag); }
  else if (selector == -1) { setivalue(out, tag == 0 ? 1 : 2); }
  else if (selector == 1) { setobj(L, out, &object->uv[0].uv); }
  else { setnilvalue(out); }  /* private arm has a second, always-nil part */
}
static void construct(lua_State *L, Udata *module, lua_Integer tag, TValue *fields,
                      TValue *out, unsigned slot) {
  Table *array = titan_reflect_projection_input(L, fields, 1);
  TValue item;
  if (tag != 0 || tagisempty(titan_array_get(array, 1, &item)) || !ttisinteger(&item))
    luaL_error(L, "expected one projected integer");
  Udata *u = allocate(L, module, slot, 1, slot == CHOICE_MT ? 0 : -1);
  store(L, u, 0, &item);
  lua_gc(L, LUA_GCCOLLECT);
  setuvalue(L, out, u);
}
static void construct_choice(lua_State *L, Udata *m, lua_Integer tag, TValue *fields, TValue *out) {
  construct(L, m, tag, fields, out, CHOICE_MT);
}
static void construct_label(lua_State *L, Udata *m, lua_Integer tag, TValue *fields, TValue *out) {
  construct(L, m, tag, fields, out, LABEL_MT);
}
static void construct_wire(lua_State *L, Udata *m, lua_Integer tag, TValue *fields, TValue *out) {
  construct(L, m, tag, fields, out, WIRE_MT);
}

/* These entry points are also usable with no reflection data linked. */
static lua_Integer get(lua_State *L, Udata *module, CClosure *fn, Udata *u) {
  TValue id;
  access_id(L, module, u, &id, 0);
  return ivalue(&id);
}
static Udata *new_label(lua_State *L, Udata *m, CClosure *fn, lua_Integer item) {
  Udata *u = allocate(L, m, LABEL_MT, 1, -1);
  setivalue(&u->uv[0].uv, item + 1000); /* user override, not projection construction */
  return u;
}
static Udata *some(lua_State *L, Udata *m, CClosure *fn, lua_Integer item) {
  Udata *u = allocate(L, m, CHOICE_MT, 1, 0);
  setivalue(&u->uv[0].uv, item);
  return u;
}
static lua_Integer zread(lua_State *L, Udata *m, CClosure *fn, Udata *u) {
  TValue value;
  access_snapshot(L, m, u, &value, 0);
  return ivalue(&value);
}
static lua_Integer aread(lua_State *L, Udata *m, CClosure *fn, Udata *u) {
  return zread(L, m, fn, u) + 1;
}
static void generic(lua_State *L, Udata *m, CClosure *fn, const TValue *arg,
                    TitanVargInteger *rest, int start, TValue *out, TitanVargValue *tail, int want) {
  setobj(L, out, arg);
  int count = rest->n_args - start;
  if (want >= 0 && count > want) count = want;
  for (int i = 0; i < count; ++i) { setivalue(&tail->args[i], rest->args[start + i]); }
  tail->n_args = (lu_byte)count;
}
static lua_Number adjusted(lua_State *L, Udata *m, CClosure *fn, Udata *object) {
  return (lua_Number)get(L, m, fn, object);
}

static const TitanStringConst keys[] = {
  S("TAK\1F\0Data\0i"), S("TAK\1F\0i\0Label"), S("TAK\1F\0i\0Choice"),
  S("TAK\1F\0Read\0i"), S("TAK\1F\0Read\0i"), S("TAK\1F\0v...i\0v...v"), S("TAK\1F\0Data\0f"),
};
static const TitanTransferModule manifest;
static int invoke(lua_State *L) {
  CClosure *fn = clCvalue(s2v(L->ci->func.p));
  const TitanTransferEntry *entry = titan_transfer_entry(L, fn);
  unsigned id = (unsigned)(entry - manifest.entries);
  Udata *m = uvalue(&fn->upvalue[0]);
  if (id == NEW || id == SOME) {
    lua_Integer arg = luaL_checkinteger(L, 1);
    if (id == NEW) new_label(L, m, fn, arg); else some(L, m, fn, arg);
    return 1;
  }
  if (id == GENERIC) {
    int n = lua_gettop(L) - 1;
    if (n < 0 || n > TITAN_VARARG_MAX) return luaL_error(L, "invalid count");
    lua_Integer input[TITAN_VARARG_MAX];
    TValue result, arg = lua_totvalue(L, 1), output[TITAN_VARARG_MAX];
    for (int i = 0; i < n; ++i) input[i] = luaL_checkinteger(L, i + 2);
    TitanVargInteger rest = {(lu_byte)n, input};
    TitanVargValue tail = {0, output};
    generic(L, m, fn, &arg, &rest, 0, &result, &tail, LUA_MULTRET);
    luaL_checkstack(L, n + 1, "returning variadic results");
    lua_pushtvalue(L, result);
    for (int i = 0; i < tail.n_args; ++i) lua_pushtvalue(L, output[i]);
    return n + 1;
  }
  TValue arg = lua_totvalue(L, 1);
  if (!ttisfulluserdata(&arg)) return luaL_error(L, "expected a nominal");
  Udata *u = uvalue(&arg);
  if (id == ADAPTER) lua_pushnumber(L, adjusted(L, m, fn, u));
  else if (id == GET) lua_pushinteger(L, get(L, m, fn, u));
  else if (id == ZREAD) lua_pushinteger(L, zread(L, m, fn, u));
  else lua_pushinteger(L, aread(L, m, fn, u));
  return 1;
}
static int strict(lua_State *L) { lua_remove(L, 1); return invoke(L); }
static void empty(lua_State *L, CClosure *fn) { titan_transfer_project_empty(L, fn, invoke); }
#define RESTORE(i, name) static void restore_##name(lua_State *L, Udata *m, int base) { \
  titan_transfer_restore_empty(L, m, invoke, &keys[i], NATIVE(name), strict); \
}
RESTORE(GET, get)
RESTORE(NEW, new_label)
RESTORE(SOME, some)
RESTORE(ZREAD, zread)
RESTORE(AREAD, aread)
RESTORE(GENERIC, generic)
static void restore_adjust(lua_State *L, Udata *m, int base) {
  titan_transfer_restore_adapter(L, m, base, &keys[GET], &keys[ADAPTER], NATIVE(adjusted), strict);
}
#define ENTRY(i, name) {NATIVE(name), strict, 0, empty, restore_##name, invoke, &keys[i]}
static const TitanTransferEntry functions[] = {
  ENTRY(GET, get), ENTRY(NEW, new_label), ENTRY(SOME, some), ENTRY(ZREAD, zread),
  ENTRY(AREAD, aread), ENTRY(GENERIC, generic),
  {NATIVE(adjusted), strict, 1, titan_transfer_project_adapter, restore_adjust, NULL, &keys[ADAPTER]},
};
static const TitanTransferModule manifest = {MODULE, COUNT(functions), functions};

/* This is not a second encoding of the ABI keys. All local ids start at 0. */
/* Use a distinct read-only byte pool. Normal C literals can get coalesced
** with the live resolver strings in a single ELF SHF_MERGE section. */
#define REFLECT_STRINGS(X) \
  X(MOD, MODULE) X(DATA, MODULE ".Data") X(LABEL, MODULE ".Label") \
  X(CHOICE, MODULE ".Choice") X(READ, MODULE ".Read") X(WIRE, MODULE ".Wire") \
  X(BOX, "Data") X(READER, "Read") X(TYPE_T, "T") X(TYPE_U, "U") \
  X(PHANTOM, "ReflectionPhantomMarker_3ca47601") X(TYPE_X, "X") \
  X(ID, "id") X(ITEM, "item") X(GET_NAME, "get") X(NEW_NAME, "new") \
  X(SOME_NAME, "some") X(Z_NAME, "zread") X(A_NAME, "aread") X(INPUT, "input") \
  X(GENERIC_NAME, MODULE ".identity") X(NODE, "ListNode") X(TYPEDEF, "Word") \
  X(ORIGIN, MODULE ".ffi") X(NEXT, "next") X(BITS, "bits") X(TAIL, "tail") \
  X(UINT, "unsigned int") X(CONST, "const") X(ARRAY_NAME, "owned " MODULE ".ffi.Word[]") \
  X(UNION_NAME, "Payload") X(POINTER_NAME, "owned *ListNode") X(DOUBLE_NAME, "double") \
  X(BINARY_TEXT, "p\0q") X(CONSTRAINT, "ReadBound") X(ANONYMOUS, "") \
  X(STATUS, "Status") X(WIDE, "Wide") X(OPAQUE, "Opaque")
#define STRING_ID(id, text) id,
enum { REFLECT_STRINGS(STRING_ID) };
#define STRING_FIELD(id, text) char id[sizeof(text)];
#define STRING_DATA(id, text) text,
static const struct { REFLECT_STRINGS(STRING_FIELD) } pool = { REFLECT_STRINGS(STRING_DATA) };
#define STRING_SPAN(id, text) [id] = {sizeof(text) - 1, pool.id},
static const TitanStringConst strings[] = { REFLECT_STRINGS(STRING_SPAN) };

enum { I, V, F, S_DATA, S_LABEL, S_CHOICE, S_READ, READ_INT, T, U, X, OPTION_T, VIEW_VALUE, VIEW_T,
       MUTABLE, CONSTANT, MAP, FNC, C_UINT, C_WORD, OWNED_WORDS, C_NAMED, C_PTR, C_ARRAY, C_UNSIZED,
       C_NODE, OWNED_NODE, C_DOUBLE, C_UNION, C_VOID, C_CALLBACK, C_STATUS, C_WIDE, C_OPAQUE, C_STATUS_REF };
enum { R_INT, R_VALUE, R_FLOAT, R_LABEL, R_CHOICE, R_T, R_X, R_WORD, R_C_INT, R_C_NAMED,
       R_NODE, R_CONST, R_MAP, R_MAP_VALUE, R_GET, R_NEW, R_Z, R_A, R_VOID };
static const uint32_t refs[] = {
  I, V, F, S_LABEL, S_CHOICE, T, X, C_WORD, C_UINT, C_NAMED,
  C_NODE, CONST, I, V, GET, NEW, ZREAD, AREAD, C_VOID,
};
static const TitanReflectType types[] = {
  [I] = {TITAN_TYPE_INTEGER, 0, NONE, EMPTY, NONE, NONE},
  [V] = {TITAN_TYPE_VALUE, 0, NONE, EMPTY, NONE, NONE},
  [F] = {TITAN_TYPE_FLOAT, 0, NONE, EMPTY, NONE, NONE},
  [S_DATA] = {TITAN_TYPE_NOMINAL, 0, DATA, EMPTY, NONE, NONE},
  [S_LABEL] = {TITAN_TYPE_NOMINAL, 0, LABEL, EMPTY, NONE, NONE},
  [S_CHOICE] = {TITAN_TYPE_NOMINAL, 0, CHOICE, EMPTY, NONE, NONE},
  [S_READ] = {TITAN_TYPE_NOMINAL, 0, READ, EMPTY, NONE, NONE},
  [READ_INT] = {TITAN_TYPE_NOMINAL, 0, READ, ONE(R_INT), NONE, S_READ},
  [T] = {TITAN_TYPE_PARAMETER, 0, NONE, EMPTY, 0, V},
  [U] = {TITAN_TYPE_PARAMETER, 0, NONE, EMPTY, 1, S_READ},
  [X] = {TITAN_TYPE_PARAMETER, 0, NONE, EMPTY, 3, V},
  [OPTION_T] = {TITAN_TYPE_OPTION, 0, NONE, ONE(R_T), NONE, V},
  [VIEW_VALUE] = {TITAN_TYPE_ARRAY, TITAN_REFLECT_VIEW, NONE, ONE(R_VALUE), NONE, NONE},
  [VIEW_T] = {TITAN_TYPE_ARRAY, TITAN_REFLECT_VIEW, NONE, ONE(R_T), NONE, VIEW_VALUE},
  [MUTABLE] = {TITAN_TYPE_ARRAY, TITAN_REFLECT_MUTABLE, NONE, ONE(R_INT), NONE, NONE},
  [CONSTANT] = {TITAN_TYPE_ARRAY, TITAN_REFLECT_CONST, NONE, ONE(R_INT), NONE, NONE},
  [MAP] = {TITAN_TYPE_MAP, 0, NONE, {R_MAP, 2}, NONE, NONE},
  [FNC] = {TITAN_TYPE_FUNCTION, 0, NONE, EMPTY, 1, NONE},
  [C_UINT] = {TITAN_TYPE_C_INTEGER, 0, NONE, EMPTY, 0, NONE},
  [C_WORD] = {TITAN_TYPE_C_TYPEDEF, 0, NONE, ONE(R_C_INT), 1, NONE},
  [OWNED_WORDS] = {TITAN_TYPE_OWNED_ARRAY, 0, NONE, ONE(R_WORD), NONE, NONE},
  [C_NAMED] = {TITAN_TYPE_C_NAMED, 0, NONE, EMPTY, 2, NONE},
  [C_PTR] = {TITAN_TYPE_C_POINTER, 0, NONE, ONE(R_C_NAMED), 3, NONE},
  [C_ARRAY] = {TITAN_TYPE_C_ARRAY, 0, NONE, ONE(R_C_INT), 4, NONE},
  [C_UNSIZED] = {TITAN_TYPE_C_ARRAY, 0, NONE, ONE(R_C_INT), 5, NONE},
  [C_NODE] = {TITAN_TYPE_C_STRUCT, 0, NONE, EMPTY, 6, NONE},
  [OWNED_NODE] = {TITAN_TYPE_OWNED_POINTER, 0, NONE, ONE(R_NODE), NONE, NONE},
  [C_DOUBLE] = {TITAN_TYPE_C_FLOAT, 0, NONE, EMPTY, 7, NONE},
  [C_UNION] = {TITAN_TYPE_C_UNION, 0, NONE, EMPTY, 8, NONE},
  [C_VOID] = {TITAN_TYPE_C_VOID, 0, NONE, EMPTY, 9, NONE},
  [C_CALLBACK] = {TITAN_TYPE_C_FUNCTION, 0, NONE, EMPTY, 10, NONE},
  [C_STATUS] = {TITAN_TYPE_C_ENUM, 0, NONE, EMPTY, 10, NONE},
  [C_WIDE] = {TITAN_TYPE_C_ENUM, 0, NONE, EMPTY, 11, NONE},
  [C_OPAQUE] = {TITAN_TYPE_C_ENUM, 0, NONE, EMPTY, 12, NONE},
  [C_STATUS_REF] = {TITAN_TYPE_C_NAMED, 0, NONE, EMPTY, 13, NONE},
};
static const TitanReflectBinder binders[] = {
  {MOD, BOX, TITAN_BIND_NOMINAL, BOX, {0, 3}},
  {MOD, NONE, TITAN_BIND_FUNC, GENERIC_NAME, ONE(3)},
  {MOD, READER, TITAN_BIND_NOMINAL, READER, ONE(4)},
};
static const TitanReflectParameter parameters[] = {
  {TYPE_T, NONE}, {TYPE_U, READ_INT}, {PHANTOM, NONE}, {TYPE_X, NONE}, {CONSTRAINT, NONE},
};
static const TitanReflectFormal formals[] = {
  {INPUT, X, TITAN_FORMAL_NIL}, {INPUT, V, TITAN_FORMAL_NIL}, {ITEM, I, 0},
  {NONE, C_PTR, TITAN_FORMAL_NULL}, {NONE, V, TITAN_FORMAL_NIL},
};
static const TitanReflectSignature signatures[] = {
  {NONE, ONE(0), I, ONE(R_X), X, 0}, {NONE, ONE(1), I, ONE(R_VALUE), V, 0},
  {S_DATA, EMPTY, NONE, ONE(R_INT), NONE, 0}, {NONE, ONE(2), NONE, ONE(R_LABEL), NONE, 0},
  {NONE, ONE(2), NONE, ONE(R_CHOICE), NONE, 0}, {S_READ, EMPTY, NONE, ONE(R_INT), NONE, 0},
  {NONE, ONE(4), NONE, EMPTY, NONE, 0}, {S_DATA, EMPTY, NONE, ONE(R_FLOAT), NONE, 0},
  {NONE, EMPTY, NONE, EMPTY, NONE, 0}, {NONE, EMPTY, NONE, ONE(R_INT), NONE, 0},
  {NONE, ONE(3), NONE, ONE(R_VOID), NONE, TITAN_SIGNATURE_C_VARARG},
};
static const TitanReflectField fields[] = {
  {ID, I, 0, TITAN_REFLECT_FIELD_CONST, access_id},
  {ITEM, OPTION_T, 2, 0, access_value},
  {ITEM, I, 0, TITAN_REFLECT_FIELD_CONST, access_label},
  {ID, I, 0, TITAN_REFLECT_FIELD_CONST, access_snapshot},
  {ITEM, I, 0, 0, NULL},
  {ITEM, I, 0, TITAN_REFLECT_FIELD_CONST, access_wire},
};
static const TitanReflectVariant variants[] = {{SOME_NAME, 0, ONE(4), SOME}};
static const TitanReflectCallable callables[] = {
  [GET] = {GET_NAME, NONE, 2, 2, DATA_GET}, [NEW] = {NEW_NAME, NONE, 3, 3, NEW_LABEL},
  [SOME] = {SOME_NAME, NONE, 4, 4, MAKE_CHOICE}, [ZREAD] = {Z_NAME, NONE, 5, 5, READ_Z},
  [AREAD] = {A_NAME, NONE, 5, 5, READ_A}, [GENERIC] = {GENERIC_NAME, 1, 0, 1, GENERIC_FN},
  [ADAPTER] = {NONE, NONE, 7, 7, NONE},
};
static const TitanReflectNominal nominals[] = {
  {CHOICE, TITAN_UNION, TITAN_REFLECT_PUBLIC, CHOICE_MT, NONE, 2, EMPTY, ONE(0), EMPTY, EMPTY,
   payload, payload, construct_choice},
  {DATA, TITAN_RECORD, TITAN_REFLECT_PUBLIC, DATA_MT, 0, 3, {0, 2}, EMPTY, ONE(R_GET), EMPTY,
   NULL, project, NULL},
  {LABEL, TITAN_RECORD, 0, LABEL_MT, NONE, 1, ONE(2), EMPTY, EMPTY, ONE(R_NEW),
   NULL, project, construct_label},
  {READ, TITAN_INTERFACE, TITAN_REFLECT_PUBLIC, READ_MT, 2, 1, ONE(3), EMPTY, {R_Z, 2}, EMPTY,
   NULL, NULL, NULL},
  {WIRE, TITAN_RECORD, TITAN_REFLECT_PUBLIC, WIRE_MT, NONE, 1, ONE(5), EMPTY, EMPTY, EMPTY,
   NULL, project, construct_wire},
};
static const TitanReflectForeign foreign[] = {
  {UINT, NONE, NONE, NONE, 0, 3, 32, EMPTY, EMPTY, -1, NONE},
  {TYPEDEF, NONE, TYPEDEF, ORIGIN, 0, 0, 0, EMPTY, EMPTY, -1, NONE},
  {NODE, NODE, NONE, ORIGIN, 0, 0, 0, EMPTY, EMPTY, -1, C_NODE},
  {NONE, NONE, NONE, NONE, 0, 0, 0, ONE(R_CONST), EMPTY, -1, NONE},
  {NONE, NONE, NONE, NONE, 0, 0, 0, EMPTY, EMPTY, 3, NONE},
  {NONE, NONE, NONE, NONE, 0, 0, 0, EMPTY, EMPTY, -1, NONE},
  {NODE, NODE, NONE, ORIGIN, TITAN_FOREIGN_COMPLETE | TITAN_FOREIGN_FAM, 0, 0, EMPTY, {0, 3}, -1, NONE},
  {DOUBLE_NAME, NONE, NONE, NONE, 0, 0, 64, EMPTY, EMPTY, -1, NONE},
  {UNION_NAME, UNION_NAME, NONE, ORIGIN, TITAN_FOREIGN_COMPLETE, 0, 0, EMPTY, ONE(3), -1, NONE},
  {NONE, NONE, NONE, NONE, 0, 0, 0, EMPTY, EMPTY, -1, NONE},
  {STATUS, STATUS, NONE, ORIGIN, TITAN_FOREIGN_COMPLETE | TITAN_FOREIGN_SIGNED, 1, 8, EMPTY, EMPTY, -1, NONE},
  {WIDE, WIDE, NONE, ORIGIN, TITAN_FOREIGN_COMPLETE, 4, sizeof(long) * 8, EMPTY, EMPTY, -1, NONE},
  {OPAQUE, OPAQUE, NONE, ORIGIN, 0, 0, 0, EMPTY, EMPTY, -1, NONE},
  {STATUS, NONE, NONE, ORIGIN, 0, 0, 0, EMPTY, EMPTY, -1, C_STATUS},
};
static const TitanReflectCField c_fields[] = {
  {NEXT, C_PTR, 0, NONE}, {BITS, C_UINT, 0, 3}, {TAIL, C_UNSIZED, TITAN_CFIELD_FLEXIBLE, NONE},
  {ITEM, C_DOUBLE, 0, NONE},
};
typedef struct ListNode { const struct ListNode *next; unsigned bits:3; unsigned tail[]; } ListNode;
static const TitanReflectOwned owned[] = {
  {OWNED_MT, OWNED_WORDS, ARRAY_NAME, sizeof(unsigned)},
  {POINTER_MT, OWNED_NODE, POINTER_NAME, sizeof(ListNode)},
};
#define TABLE(a) COUNT(a), a
const TitanReflectionModule fixture_arena = {
  &manifest, TABLE(strings), TABLE(refs), TABLE(types), TABLE(binders), TABLE(parameters),
  TABLE(signatures), TABLE(formals), TABLE(fields), TABLE(variants), TABLE(callables),
  TABLE(nominals), TABLE(foreign), TABLE(c_fields), TABLE(owned),
};

/* The canonical table contains no entry pointer, even on an image with a
** generated codec. Only this owner's immutable ordinal vector selects it. */
static void write_wire(lua_State *L, TitanCodecState *state, Udata *object,
                       const TitanCodecPath *path, int depth) {
  titan_codec_depth(L, depth);
  titan_codec_put_varint(L, state->buf, 8, titan_codec_zigzag(ivalue(&object->uv[0].uv)));
}
static void read_wire(lua_State *L, TitanCodecState *state, Udata *m,
                      const uint8_t *bytes, size_t length, int depth) {
  TitanCodecField field;
  titan_codec_depth(L, depth);
  titan_codec_parse(L, bytes, length, &field, 1);
  if (!field.count) titan_codec_raise(L, "protobuf: missing required field 1");
  lua_Integer value = titan_codec_get_integer(L, &field);
  Udata *u = allocate(L, m, WIRE_MT, 1, -1);
  setivalue(&u->uv[0].uv, value);
}
static const TitanTransferCodec wire = {pool.WIRE, 0, write_wire, read_wire};
static const TitanTransferCodec *const codecs[] = {NULL, NULL, NULL, NULL, &wire};
const TitanCodecModule fixture_codecs = {&fixture_arena, COUNT(codecs), codecs};

static void *symbols(const char *name) {
  if (!strcmp(name, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)&manifest;
#ifndef CLOSED
  if (!strcmp(name, TITAN_REFLECTION_SYMBOL)) return (void *)&fixture_arena;
  if (!strcmp(name, TITAN_CODECS_SYMBOL)) return (void *)&fixture_codecs;
#endif
  return NULL;
}
static const TitanRuntimeModule view = {
  .name = MODULE, .abi_key = S("12345678901234567890123456789012"), .transfer = &manifest,
};
typedef void (*Initializer)(lua_State *, Udata *);
Udata *fixture_start(lua_State *L, Initializer inspect) {
  int fresh;
  Udata *m = titan_runtime_begin(L, &view, symbols, sizeof(TitanModuleData), SLOT_COUNT, &fresh);
  if (!fresh) return m;
  const unsigned brands[] = {TITAN_RECORD, TITAN_INTERFACE, TITAN_UNION, TITAN_RECORD, TITAN_OWNED, TITAN_OWNED};
  for (unsigned i = 0; i < COUNT(brands); ++i) {
    lua_newtable(L);
    titan_pushmodule(L, m);
    lua_rawsetp(L, -2, TITAN_MT_MOD);
    lua_pushinteger(L, brands[i]);
    lua_rawsetp(L, -2, TITAN_BRAND);
    if (i == OWNED_MT) {
      lua_pushinteger(L, sizeof(unsigned));
      lua_rawsetp(L, -2, TITAN_MT_PAYLOAD);
    }
    /* Deliberately unusable as a pointer or string. Only an authenticated
    ** owner slot may establish descriptor identity. */
    lua_pushlightuserdata(L, (void *)(uintptr_t)1);
    lua_rawsetp(L, -2, TITAN_MT_TYPE);
    lua_setiuservalue(L, -2, (int)i + 1);
  }
  lua_newtable(L);
  titan_pushmodule(L, m);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_pushinteger(L, TITAN_RECORD);
  lua_rawsetp(L, -2, TITAN_BRAND);
  lua_setiuservalue(L, -2, WIRE_MT + 1);
  for (int i = 0; i < ADAPTER; ++i) {
    functions[i].restore(L, m, 0);
    lua_setiuservalue(L, -2, DATA_GET + i + 1);
  }
  if (inspect) inspect(L, m);
  return titan_runtime_publish(L, &view, m);
}
Udata *fixture_initialize(lua_State *L) { return fixture_start(L, NULL); }

/* Host values have actual slots and tags, not serialized stand-ins. */
Udata *fixture_instance(lua_State *L, Udata *m, int kind) {
  Udata *u = allocate(L, m, (unsigned)kind,
                      kind == READ_MT ? 3 : (kind == CHOICE_MT || kind == WIRE_MT ? 1 : 2),
                      kind == CHOICE_MT ? 1 : -1);
  if (kind == READ_MT) {
    setuvalue(L, &u->uv[0].uv, m);
    setobj2n(L, &u->uv[1].uv, s2v(L->top.p - 2));
    setivalue(&u->uv[2].uv, 45);
  } else { setivalue(&u->uv[0].uv, 42); }
  return u;
}
