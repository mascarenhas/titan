/* An independently compiled reader. No luaL_openlibs, compiler or standard
** library provider; the host installs only the actual fixture owner. */
#include "titan.h"

#define CHECK(expr) do { if (!(expr)) { \
  fprintf(stderr, "reflect:%d: %s\n", __LINE__, #expr); abort(); \
} } while (0)
#define NAME "fixture.reflect."
#define NONE TITAN_REFLECT_NONE
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define TEXT(s) (s), (sizeof(s) - 1)

extern Udata *fixture_initialize(lua_State *);
extern Udata *fixture_start(lua_State *, void (*)(lua_State *, Udata *));
extern Udata *fixture_instance(lua_State *, Udata *, int);
extern const TitanCodecModule fixture_codecs;

int __wrap_luaL_loadbufferx(lua_State *L, const char *data, size_t size,
                            const char *name, const char *mode) {
  fputs("reflection attempted to evaluate a Lua chunk\n", stderr);
  abort();
}

static int probe(lua_State *L) {
  int top = lua_gettop(L);
  Udata *module = fixture_initialize(L);
  CHECK(lua_gettop(L) == top && module == fixture_initialize(L));
  /* An ordinary callable must work even with the whole reflection arena
  ** discarded by the program link. */
  lua_pushtvalue(L, module->uv[11].uv);
  lua_pushlstring(L, TEXT("ok\0!"));
  lua_pushinteger(L, 10);
  lua_pushinteger(L, 32);
  lua_call(L, 3, LUA_MULTRET);
  CHECK(lua_gettop(L) == top + 3 && lua_rawlen(L, -3) == 4 && lua_tointeger(L, -2) == 10 &&
        lua_tointeger(L, -1) == 32);
  lua_settop(L, top);
  return 0;
}

#ifndef CLOSED
static int refusals;
static void refuse(lua_State *L, lua_CFunction fn, int nargs, const char *message) {
  int top = lua_gettop(L) - nargs;
  lua_pushcfunction(L, fn);
  lua_insert(L, top + 1);
  int status = lua_pcall(L, nargs, 0, 0);
  if (status != LUA_ERRRUN || !strstr(lua_tostring(L, -1), message)) {
    fprintf(stderr, "expected '%s', got %d: %s\n", message, status,
            status ? lua_tostring(L, -1) : "accepted");
    abort();
  }
  lua_pop(L, 1);
  CHECK(lua_gettop(L) == top);
  ++refusals;
}
static int same(const TitanStringConst *s, const char *text) {
  return s->len == strlen(text) && !memcmp(s->data, text, s->len);
}
static TitanReflectView named(lua_State *L, const char *name) {
  int top = lua_gettop(L);
  TitanReflectView view;
  CHECK(titan_reflect_named(L, name, strlen(name), &view));
  const TitanReflectNominal *decl = &view.arena->nominals[view.index];
  CHECK(same(&view.arena->strings[decl->name], name));
  TitanReflectView other;
  Table *mt = hvalue(&view.module->uv[decl->mt_slot].uv);
  CHECK(titan_reflect_metatable(L, mt, &other));
  CHECK(other.arena == view.arena && other.index == view.index && other.module == view.module);
  CHECK(lua_gettop(L) == top);
  return view;
}
static void member(lua_State *L, const TitanReflectView *view, uint32_t kind, int ordinal, const char *name) {
  TValue boxed;
  TitanReflectView result;
  titan_reflect_member(L, view, kind, ordinal, &boxed);
  CHECK(ttisCclosure(&boxed) && titan_reflect_callable(L, clCvalue(&boxed), &result));
  CHECK(result.arena == view->arena && result.module == view->module);
  const TitanReflectCallable *row = &result.arena->callables[result.index];
  CHECK(same(&result.arena->strings[row->name], name));
  CHECK(clCvalue(&result.module->uv[row->slot].uv) == clCvalue(&boxed));
  lua_pushtvalue(L, boxed);
}
static int bad_field(lua_State *L) {
  TValue value = lua_totvalue(L, 1);
  titan_reflect_field(L, uvalue(&value), lua_tointeger(L, 2), &value, lua_toboolean(L, 3));
  return 0;
}
static int forbidden_construction(lua_State *L) {
  TitanReflectView *decl = lua_touserdata(L, 1);
  TValue fields = {0}, result;
  titan_reflect_construct(L, decl, lua_tointeger(L, 2), &fields, &result);
  return 0;
}
static void forbid(lua_State *L, TitanReflectView *view, int tag) {
  lua_pushlightuserdata(L, view);
  lua_pushinteger(L, tag);
  refuse(L, forbidden_construction, 2, "invalid reflected construction");
}
static int forged_key(lua_State *L) {
  TitanReflectView result;
  TValue value = lua_totvalue(L, 1);
  titan_reflect_callable(L, clCvalue(&value), &result);
  return 0;
}
static TitanReflectView escaped;
static void inspect_provisional(lua_State *L, Udata *owner) {
  TitanReflectView view;
  CHECK(!titan_reflect_named(L, TEXT(NAME "Data"), &view));
  CHECK(titan_reflect_metatable(L, hvalue(&owner->uv[0].uv), &escaped));
  CHECK(escaped.module == owner);
  CHECK(titan_generated_codec(L, hvalue(&owner->uv[12].uv)) == fixture_codecs.entries[4]);
  member(L, &escaped, TITAN_REFLECT_METHOD, 1, "get");
  lua_setfield(L, LUA_REGISTRYINDEX, "escaped");
  luaL_error(L, "failed initializer");
}
static int fail_initializer(lua_State *L) {
  fixture_start(L, inspect_provisional);
  return 0;
}
static int stale_member(lua_State *L) {
  TValue out;
  titan_reflect_member(L, &escaped, TITAN_REFLECT_METHOD, 1, &out);
  return 0;
}
static int find_codec(lua_State *L) {
  TValue mt = lua_totvalue(L, 1);
  titan_generated_codec(L, hvalue(&mt));
  return 0;
}
static void revoked(lua_State *L) {
  TitanReflectView view;
  refuse(L, fail_initializer, 0, "failed initializer");
  CHECK(!titan_reflect_named(L, TEXT(NAME "Data"), &view));
  CHECK(!titan_reflect_metatable(L, hvalue(&escaped.module->uv[0].uv), &view));
  lua_pushtvalue(L, escaped.module->uv[12].uv);
  refuse(L, find_codec, 1, "invalid Titan codec owner");
  lua_gc(L, LUA_GCCOLLECT);
  lua_getfield(L, LUA_REGISTRYINDEX, "escaped");
  refuse(L, forged_key, 1, "noncanonical Titan callable owner");
  refuse(L, stale_member, 0, "invalid Titan reflection view");
  lua_pushnil(L);
  lua_setfield(L, LUA_REGISTRYINDEX, "escaped");
  escaped = (TitanReflectView){0};
}

static void inspect_record(lua_State *L, Udata *owner) {
  int top = lua_gettop(L);
  TitanReflectView view = named(L, NAME "Data");
  const TitanReflectionModule *a = view.arena;
  const TitanReflectNominal *data = &a->nominals[view.index];
  CHECK(data->brand == TITAN_RECORD && data->declared_count == 3 && data->fields.count == 2);
  const TitanReflectBinder *binder = &a->binders[data->binder];
  CHECK(binder->kind == TITAN_BIND_NOMINAL && binder->parameters.count == 3);
  const TitanReflectParameter *p = &a->parameters[binder->parameters.first];
  CHECK(same(&a->strings[p[0].name], "T") && p[0].constraint == NONE);
  CHECK(same(&a->strings[p[1].name], "U") && a->strings[p[2].name].len == 32);
  const TitanReflectType *bound = &a->types[p[1].constraint];
  CHECK(bound->arguments.count == 1 && same(&a->strings[bound->name], NAME "Read"));
  CHECK(a->types[a->refs[bound->arguments.first]].kind == TITAN_TYPE_INTEGER);
  const TitanReflectType *erased = &a->types[bound->erased];
  CHECK(erased->name == bound->name && erased->arguments.count == 0);
  const TitanReflectField *field = &a->fields[data->fields.first + 1];
  CHECK(field->logical_index == 2 && same(&a->strings[field->name], "item"));
  const TitanReflectType *option = &a->types[field->type_id];
  CHECK(option->kind == TITAN_TYPE_OPTION && a->types[option->erased].kind == TITAN_TYPE_VALUE);
  CHECK(a->types[a->refs[option->arguments.first]].detail == binder->parameters.first);
  Udata *value = fixture_instance(L, owner, data->mt_slot);
  lua_gc(L, LUA_GCGEN);
  lua_gc(L, LUA_GCCOLLECT);
  lua_createtable(L, 0, 1);
  lua_pushinteger(L, 123);
  lua_setfield(L, -2, "fresh");
  TValue fresh = lua_totvalue(L, -1), out;
  titan_reflect_field(L, value, 2, &fresh, 1);
  lua_pop(L, 1);
  for (int i = 0; i < 4; ++i) lua_gc(L, LUA_GCSTEP, 1);
  titan_reflect_project(L, value, 2, &out);
  CHECK(ttistable(&out));
  lua_pushtvalue(L, out);
  CHECK(lua_getfield(L, -1, "fresh") == LUA_TNUMBER && lua_tointeger(L, -1) == 123);
  lua_pop(L, 2);
  titan_pushmodule(L, value); lua_pushinteger(L, 1); lua_pushboolean(L, 1);
  refuse(L, bad_field, 3, "read-only");
  titan_pushmodule(L, value); lua_pushinteger(L, 3); lua_pushboolean(L, 0);
  refuse(L, bad_field, 3, "out of bounds");
  forbid(L, &view, 0);
  member(L, &view, TITAN_REFLECT_METHOD, 1, "get");
  titan_pushmodule(L, value);
  lua_call(L, 1, 1);
  CHECK(lua_tointeger(L, -1) == 42);
  lua_pop(L, 1);
  member(L, &view, TITAN_REFLECT_METHOD, 1, "get");
  const TitanTransferEntry *adapter = &a->transfer->entries[a->callable_count - 1];
  adapter->restore(L, owner, -1);
  CClosure *adapted = clCvalue(s2v(L->top.p - 1));
  TitanReflectView reflected;
  CHECK(titan_reflect_callable(L, adapted, &reflected));
  const TitanReflectCallable *callable = &a->callables[reflected.index];
  CHECK(callable->name == NONE && callable->slot == NONE);
  const TitanReflectSignature *shape = &a->signatures[callable->erased];
  CHECK(a->types[a->refs[shape->results.first]].kind == TITAN_TYPE_FLOAT);
  titan_pushmodule(L, value); lua_call(L, 1, 1);
  CHECK(lua_isnumber(L, -1) && !lua_isinteger(L, -1) && lua_tonumber(L, -1) == 42.0);
  lua_pop(L, 1);
  CClosure *fn = clCvalue(s2v(L->top.p - 1));
  void *real = pvalue(&fn->upvalue[1]);
  setpvalue(&fn->upvalue[1], (void *)(uintptr_t)1);
  refuse(L, forged_key, 1, "manifest entry");
  setpvalue(&fn->upvalue[1], real);

  /* A captured Interface field is a snapshot, and its method order is the
  ** declaration order (zread precedes aread), not a sorted name map. */
  TitanReflectView iface = named(L, NAME "Read");
  Udata *wrapper = fixture_instance(L, owner, a->nominals[iface.index].mt_slot);
  titan_reflect_field(L, wrapper, 1, &out, 0);
  CHECK(ivalue(&out) == 45 && uvalue(&wrapper->uv[1].uv) == value);
  member(L, &iface, TITAN_REFLECT_METHOD, 1, "zread");
  titan_pushmodule(L, wrapper); lua_call(L, 1, 1);
  CHECK(lua_tointeger(L, -1) == 45);
  lua_pop(L, 1);
  member(L, &iface, TITAN_REFLECT_METHOD, 2, "aread");
  titan_pushmodule(L, wrapper); lua_call(L, 1, 1);
  CHECK(lua_tointeger(L, -1) == 46);
  lua_settop(L, top);
}

static void inspect_construction(lua_State *L) {
  int top = lua_gettop(L);
  TitanReflectView label = named(L, NAME "Label"), choice = named(L, NAME "Choice");
  const TitanReflectNominal *local = &label.arena->nominals[label.index];
  CHECK(!(local->flags & TITAN_REFLECT_PUBLIC) && local->fields.count == local->declared_count);
  Table *fields = titan_reflect_projection_array(L, 1);
  lua_pushinteger(L, 23);
  titan_reflect_projection_put(L, fields, 1);
  TValue input = lua_totvalue(L, -1), direct, out;
  titan_reflect_construct(L, &label, 0, &input, &direct);
  lua_pushtvalue(L, direct);
  titan_reflect_field(L, uvalue(&direct), 1, &out, 0);
  CHECK(ivalue(&out) == 23);
  member(L, &label, TITAN_REFLECT_STATIC, 1, "new");
  lua_pushinteger(L, 23);
  lua_call(L, 1, 1);
  titan_reflect_field(L, uvalue(s2v(L->top.p - 1)), 1, &out, 0);
  CHECK(ivalue(&out) == 1023);  /* direct storage construction did not call new */
  const TitanReflectNominal *un = &choice.arena->nominals[choice.index];
  CHECK(un->brand == TITAN_UNION && un->declared_count == 2 && un->variants.count == 1);
  const TitanReflectVariant *arm = &choice.arena->variants[un->variants.first];
  CHECK(arm->tag == 0 && arm->parts.count == 1);
  CHECK(same(&choice.arena->strings[choice.arena->fields[arm->parts.first].name], "item"));
  member(L, &choice, TITAN_REFLECT_VARIANT, 1, "some");
  lua_pushinteger(L, 7);
  lua_call(L, 1, 1);
  lua_Integer tag, count;
  titan_reflect_union(L, uvalue(s2v(L->top.p - 1)), &tag, &count);
  CHECK(tag == 0 && count == 1);
  titan_reflect_construct(L, &choice, 0, &input, &direct);
  lua_pushtvalue(L, direct);
  titan_reflect_project(L, uvalue(&direct), 1, &out);
  CHECK(ivalue(&out) == 23);
  forbid(L, &choice, 1);
  Udata *hidden = fixture_instance(L, choice.module, un->mt_slot);
  titan_reflect_union(L, hidden, &tag, &count);
  CHECK(tag == 1 && count == 2 && hidden->nuvalue == 1);
  titan_reflect_field(L, hidden, 1, &out, 0);
  CHECK(ivalue(&out) == 42);
  titan_reflect_field(L, hidden, 2, &out, 0);
  CHECK(ttisnil(&out));
  lua_settop(L, top);
}

static void inspect_codec(lua_State *L, Udata *owner) {
  int top = lua_gettop(L);
  TitanReflectView view = named(L, NAME "Wire");
  const TitanReflectNominal *row = &view.arena->nominals[view.index];
  TValue mt = owner->uv[row->mt_slot].uv;
  Udata *object = fixture_instance(L, owner, row->mt_slot);
  TValue value = lua_totvalue(L, -1), none = {0};
  setnilvalue(&none);
  CHECK(uvalue(&value) == object && object->metatable == hvalue(&mt));
  const TitanTransferCodec *codec = titan_codec_find(L, none, value);
  CHECK(codec && codec == fixture_codecs.entries[view.index]);
  CHECK(codec == titan_codec_find_metatable(L, none, mt, 0));
  CHECK(!titan_codec_find_metatable(L, none, mt, 1));
  CHECK(!titan_generated_codec(L, hvalue(&owner->uv[0].uv))); /* Data has a private field. */
  CHECK(!titan_generated_codec(L, hvalue(&owner->uv[2].uv))); /* Choice has a private arm. */

  /* No value under a public metatable key is permission to dereference it. */
  lua_pushtvalue(L, mt);
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  lua_rawsetp(L, -2, TITAN_MT_CODEC);
  lua_pop(L, 1);
  CHECK(titan_codec_find(L, none, value) == codec);
  lua_newtable(L);
  TValue resources = lua_totvalue(L, -1);
  lua_pushtvalue(L, mt);
  lua_pushboolean(L, 1);
  lua_rawset(L, -3);
  CHECK(!titan_codec_find(L, resources, value));
  CHECK(!titan_codec_find_metatable(L, resources, mt, 0));
  lua_pop(L, 1);

  uint8_t bytes[12];
  titan_protobuf_buffer buf;
  titan_protobuf_buf_init(&buf, bytes, 0, sizeof(bytes), NULL, NULL);
  titan_codec_encode_root(L, none, none, 0, none, &buf, codec, value);
  CHECK(buf.length == 2 && bytes[0] == 8 && bytes[1] == 84); /* integer 42 */
  bytes[1] = 83; /* decode a distinct value, -42 */
  lua_gc(L, LUA_GCCOLLECT);
  titan_codec_decode_nominal(L, none, none, none, none, codec, mt, bytes, buf.length, 1);
  TValue result = lua_totvalue(L, -1), field;
  CHECK(ttisfulluserdata(&result) && uvalue(&result) != object &&
        uvalue(&result)->metatable == hvalue(&mt));
  titan_reflect_field(L, uvalue(&result), 1, &field, 0);
  CHECK(ttisinteger(&field) && ivalue(&field) == -42);
  CHECK(lua_gettop(L) == top + 2);
  lua_settop(L, top);
}

static void inspect_types(lua_State *L, Udata *owner) {
  TitanReflectView view;
  CClosure *fn = clCvalue(&owner->uv[11].uv);
  CHECK(titan_reflect_callable(L, fn, &view));
  const TitanReflectionModule *a = view.arena;
  const TitanReflectCallable *entry = &a->callables[view.index];
  const TitanReflectSignature *declared = &a->signatures[entry->declared];
  const TitanReflectSignature *erased = &a->signatures[entry->erased];
  CHECK(same(&a->strings[entry->name], NAME "identity") && a->binders[entry->binder].kind == TITAN_BIND_FUNC);
  CHECK(declared->inputs.count == 1 && declared->results.count == 1);
  const TitanReflectFormal *formal = &a->formals[declared->inputs.first];
  CHECK(same(&a->strings[formal->name], "input") && formal->flags == TITAN_FORMAL_NIL);
  CHECK(a->types[formal->type_id].kind == TITAN_TYPE_PARAMETER);
  CHECK(a->types[declared->vararg].kind == TITAN_TYPE_INTEGER && erased->vararg == declared->vararg);
  CHECK(a->types[declared->flex].kind == TITAN_TYPE_PARAMETER && a->types[erased->flex].kind == TITAN_TYPE_VALUE);
  CHECK(a->types[a->refs[erased->results.first]].kind == TITAN_TYPE_VALUE);
  unsigned qualifiers = 0, counted = 0, aggregate = 0, constraint = 0, enums = 0;
  for (size_t i = 0; i < a->string_count; ++i) {
    const TitanStringConst *s = &a->strings[i];
    if (s->len == 3 && !memcmp(s->data, "p\0q", 3)) ++counted;
  }
  for (size_t i = 0; i < a->type_count; ++i) {
    const TitanReflectType *type = &a->types[i];
    if (type->kind == TITAN_TYPE_ARRAY) qualifiers |= 1u << type->qualifier;
    if (type->kind == TITAN_TYPE_PARAMETER && a->types[type->erased].kind == TITAN_TYPE_NOMINAL)
      ++constraint;
    if (type->kind == TITAN_TYPE_C_ENUM) {
      const TitanReflectForeign *e = &a->foreign_types[type->detail];
      CHECK(same(&a->strings[e->origin], NAME "ffi"));
      if (same(&a->strings[e->tag], "Status")) {
        CHECK(e->flags == (TITAN_FOREIGN_COMPLETE | TITAN_FOREIGN_SIGNED) && e->rank == 1 && e->bits == 8);
        enums |= 1;
      } else if (same(&a->strings[e->tag], "Wide")) {
        CHECK(e->flags == TITAN_FOREIGN_COMPLETE && e->rank == 4 && e->bits == sizeof(long) * 8);
        enums |= 2;
      } else {
        CHECK(same(&a->strings[e->tag], "Opaque") && !e->flags && !e->rank && !e->bits);
        enums |= 4;
      }
    }
    if (type->kind == TITAN_TYPE_C_NAMED) {
      const TitanReflectForeign *f = &a->foreign_types[type->detail];
      if (same(&a->strings[f->spelling], "Status")) {
        CHECK(a->types[f->reference].kind == TITAN_TYPE_C_ENUM);
        enums |= 8;
      }
    }
    if (type->kind == TITAN_TYPE_C_STRUCT) {
      const TitanReflectForeign *node = &a->foreign_types[type->detail];
      CHECK(same(&a->strings[node->tag], "ListNode") && same(&a->strings[node->origin], NAME "ffi"));
      CHECK(node->fields.count == 3 && (node->flags & TITAN_FOREIGN_FAM));
      const TitanReflectCField *fields = a->c_fields + node->fields.first;
      const TitanReflectType *ptr = &a->types[fields[0].type_id];
      const TitanReflectType *back = &a->types[a->refs[ptr->arguments.first]];
      CHECK(ptr->kind == TITAN_TYPE_C_POINTER && back->kind == TITAN_TYPE_C_NAMED);
      CHECK(a->foreign_types[back->detail].reference == i);
      CHECK(fields[1].bit_width == 3 && fields[2].flags == TITAN_CFIELD_FLEXIBLE);
      CHECK(a->foreign_types[a->types[fields[2].type_id].detail].extent == -1);
      CHECK(same(&a->strings[a->refs[a->foreign_types[ptr->detail].qualifiers.first]], "const"));
      ++aggregate;
    }
    if (type->kind == TITAN_TYPE_C_UNION) {
      const TitanReflectForeign *un = &a->foreign_types[type->detail];
      CHECK(un->fields.count == 1 && a->types[a->c_fields[un->fields.first].type_id].kind == TITAN_TYPE_C_FLOAT);
      ++aggregate;
    }
    if (type->kind == TITAN_TYPE_C_ARRAY && a->foreign_types[type->detail].extent == 3) ++aggregate;
    if (type->kind == TITAN_TYPE_C_FUNCTION) {
      const TitanReflectSignature *sig = &a->signatures[type->detail];
      CHECK(sig->flags == TITAN_SIGNATURE_C_VARARG && sig->inputs.count == 1);
      CHECK(a->formals[sig->inputs.first].flags == TITAN_FORMAL_NULL);
      CHECK(a->types[a->refs[sig->results.first]].kind == TITAN_TYPE_C_VOID);
      ++aggregate;
    }
  }
  CHECK(qualifiers == 7 && counted == 1 && aggregate == 4 && constraint == 1);
  CHECK(enums == 15);
  CHECK(a->owned_count == 2);
  for (size_t i = 0; i < a->owned_count; ++i) {
    const TitanReflectOwned *row = &a->owned[i];
    Table *mt = hvalue(&owner->uv[row->mt_slot].uv);
    TitanReflectView owned;
    CHECK(titan_reflect_owned(L, mt, &owned) && owned.module == owner && !owned.builtin && owned.index == i);
    if (a->types[row->type_id].kind == TITAN_TYPE_OWNED_ARRAY) {
      CHECK(row->element_size == sizeof(unsigned));
      const TitanReflectType *alias = &a->types[a->refs[a->types[row->type_id].arguments.first]];
      const TitanReflectForeign *t = &a->foreign_types[alias->detail];
      CHECK(same(&a->strings[t->alias], "Word") && same(&a->strings[t->origin], NAME "ffi"));
      CHECK(same(&a->strings[row->surface], "owned " NAME "ffi.Word[]"));
    }
  }
  const TitanOwnedBuiltin *b = titan_owned_find_builtin(TEXT("unsigned char"));
  CHECK(!titan_owned_builtin_metatable(L, b, 0));
  Table *mt = titan_owned_builtin_metatable(L, b, 1);
  CHECK(titan_reflect_owned(L, mt, &view) && !view.module && !view.arena && view.builtin);
  CHECK(view.builtin->elem_size == 1 && !strcmp(view.builtin->surface, "unsigned char"));
}

/* Malformed target records are refused lazily. Lookup of a different valid
** owner remains possible after a failed hydration. */
static const TitanTransferModule no_entries = {"probe.empty", 0, NULL};
static const TitanRuntimeModule empty = {.name = "probe.empty", .transfer = &no_entries};
static const TitanReflectionModule *candidate;
static const TitanCodecModule *candidate_codecs;
static void *resolve(const char *name) {
  if (!strcmp(name, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)&no_entries;
  if (!strcmp(name, TITAN_REFLECTION_SYMBOL)) return (void *)candidate;
  if (!strcmp(name, TITAN_CODECS_SYMBOL)) return (void *)candidate_codecs;
  return NULL;
}
static int read_empty(lua_State *L) {
  TitanReflectView view;
  CHECK(titan_reflect_named(L, TEXT("probe.empty.Empty"), &view));
  CHECK(view.module->nuvalue == 1 && view.index == 0);
  CHECK(!titan_generated_codec(L, hvalue(&view.module->uv[0].uv)));
  return 0;
}
static int install_empty(lua_State *L) {
  int fresh;
  Udata *m = titan_runtime_begin(L, &empty, resolve, sizeof(TitanModuleData), 1, &fresh);
  CHECK(fresh);
  lua_newtable(L);
  lua_pushinteger(L, TITAN_RECORD);
  lua_rawsetp(L, -2, TITAN_BRAND);
  titan_pushmodule(L, m);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_setiuservalue(L, -2, 1);
  CHECK(titan_runtime_publish(L, &empty, m) == m && lua_gettop(L) == 0);
  return 0;
}
static void invalid_rows(void) {
  static const TitanStringConst strings[] = {{17, "probe.empty.Empty"}, {1, "X"}};
  static const TitanReflectNominal valid = {
    .name = 0, .brand = TITAN_RECORD, .flags = TITAN_REFLECT_PUBLIC, .binder = NONE,
  };
  static const uint32_t refs[] = {0};
  const TitanReflectType alias[] = {
    {TITAN_TYPE_C_NAMED, 0, NONE, {0,0}, 0, NONE},
    {TITAN_TYPE_C_TYPEDEF, 0, NONE, {0,1}, 1, NONE},
  };
  const TitanReflectForeign shapes[] = {
    {1, NONE, NONE, NONE, 0, 0, 0, {0,0}, {0,0}, -1, 1},
    {1, NONE, NONE, NONE, 0, 0, 0, {0,0}, {0,0}, -1, NONE},
  };
  const TitanReflectParameter parameter = {1, NONE};
  const TitanReflectBinder binder = {0, 1, TITAN_BIND_NOMINAL, 1, {0, 1}};
  const TitanReflectType wrong_carrier[] = {
    {TITAN_TYPE_INTEGER, 0, NONE, {0,0}, NONE, NONE},
    {TITAN_TYPE_PARAMETER, 0, NONE, {0,0}, 0, 0},
  };
  const TitanReflectType enum_type = {TITAN_TYPE_C_ENUM, 0, NONE, {0, 0}, 0, NONE};
  for (int test = 0; test < 17; ++test) {
    lua_State *L = luaL_newstate();
    TitanReflectForeign enumeration = {1, 1, NONE, 0, TITAN_FOREIGN_COMPLETE, 3, 32,
                                       {0, 0}, {0, 0}, -1, NONE};
    TitanReflectNominal nominal = valid;
    TitanReflectionModule arena = {.transfer = &no_entries, .strings = strings, .string_count = 2,
                                   .nominals = &nominal, .nominal_count = 1};
    switch (test) {
      case 0: break;
      case 1: nominal.mt_slot = 1; break;
      case 2: nominal.methods = (TitanReflectSpan){UINT32_MAX, 2}; break;
      case 3: nominal.binder = 0; break;
      case 4: arena.string_count = 0; break;
      case 5: arena.transfer = NULL; break;
      case 6: arena.callable_count = 1; break;
      case 7: arena.types = alias; arena.type_count = 2; arena.refs = refs; arena.ref_count = 1;
              arena.foreign_types = shapes; arena.foreign_count = 2; break;
      case 8: arena.types = alias + 1; arena.type_count = 1; arena.refs = refs; arena.ref_count = 1;
              arena.foreign_types = shapes; arena.foreign_count = 2; break;
      case 9: arena.types = wrong_carrier; arena.type_count = 2;
              arena.parameters = &parameter; arena.parameter_count = 1;
              arena.binders = &binder; arena.binder_count = 1; break;
      case 10: nominal.declared_count = 1; nominal.fields.count = 1; break;
      default:
        arena.types = &enum_type; arena.type_count = 1;
        arena.foreign_types = &enumeration; arena.foreign_count = 1;
        if (test == 11) enumeration.bits = 0;
        if (test == 12) enumeration.rank = 7;
        if (test == 13) enumeration.flags = 0;
        if (test == 14) enumeration.origin = NONE;
        if (test == 15) enumeration.tag = NONE;
        if (test == 16) {
          enumeration.flags |= TITAN_FOREIGN_SIGNED;
          enumeration.rank = 0;
          enumeration.bits = 8;
        }
        break;
    }
    candidate = &arena;
    if (test == 5) refuse(L, install_empty, 0, "reflection owner");
    else {
      lua_pushcfunction(L, install_empty); lua_call(L, 0, 0);
      if (test) refuse(L, read_empty, 0, "reflection arena");
      else CHECK(read_empty(L) == 0);
    }
    CHECK(lua_gettop(L) == 0);
    lua_close(L);
  }
  for (int test = 0; test < 8; ++test) {
    lua_State *L = luaL_newstate();
    TitanReflectNominal nominal = valid;
    TitanReflectionModule arena = {.transfer = &no_entries, .strings = strings, .string_count = 2,
                                   .nominals = &nominal, .nominal_count = 1};
    TitanTransferCodec codec = *fixture_codecs.entries[4];
    codec.name = "probe.empty.Empty";
    const TitanTransferCodec *row = &codec;
    TitanCodecModule codecs = {&arena, 1, &row};
    candidate = &arena;
    candidate_codecs = &codecs;
    const char *message = "invalid Titan generated codec";
    switch (test) {
      case 0: codecs.arena = fixture_codecs.arena; message = "codec inventory"; break;
      case 1: codecs.count = 0; message = "codec inventory"; break;
      case 2: codecs.entries = NULL; message = "codec inventory"; break;
      case 3: codec.name = "probe.empty.Other"; message = "codec name"; break;
      case 4: codec.is_union = 1; break;
      case 5: codec.encode = NULL; break;
      case 6: nominal.declared_count = 1; break;
      case 7: nominal.flags = 0; break;
    }
    refuse(L, install_empty, 0, message);
    CHECK(!titan_path_push_canonical_module(L, TEXT("probe.empty")));
    lua_close(L);
  }
  candidate_codecs = NULL;
  candidate = NULL;
}
#endif

static int run(void) {
  lua_State *L = luaL_newstate();
  CHECK(L && LUA_VERSION_RELEASE_NUM == 50501);
#ifndef CLOSED
  TitanReflectView miss;
  CHECK(!titan_reflect_named(L, TEXT(NAME "Data"), &miss));
  revoked(L);
#endif
  probe(L);
#ifndef CLOSED
  Udata *owner = fixture_initialize(L);
  CHECK(!titan_reflect_named(L, TEXT(NAME "Data\0suffix"), &miss));
  CHECK(!titan_reflect_named(L, TEXT(NAME "Missing"), &miss));
  CHECK(!titan_path_push_canonical_module(L, TEXT("titan.protobuf")));
  CHECK(!titan_path_push_canonical_module(L, TEXT("titan.reflect")));
  lua_newtable(L);
  titan_pushmodule(L, owner);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_pushinteger(L, TITAN_RECORD);
  lua_rawsetp(L, -2, TITAN_BRAND);
  CHECK(!titan_reflect_metatable(L, hvalue(s2v(L->top.p - 1)), &miss));
  lua_pushconstlightuserdata(L, fixture_codecs.entries[4]);
  lua_rawsetp(L, -2, TITAN_MT_CODEC);
  refuse(L, find_codec, 1, "invalid Titan codec metatable");
  inspect_codec(L, owner);
  inspect_types(L, owner);
  inspect_record(L, owner);
  inspect_construction(L);
  invalid_rows();
  lua_State *T = luaL_newstate();
  CHECK(fixture_initialize(T) != owner);
  CHECK(named(T, NAME "Read").arena == named(L, NAME "Read").arena);
  lua_close(L);
  inspect_record(T, fixture_initialize(T));
  inspect_codec(T, fixture_initialize(T));
  L = T;
  CHECK(!titan_path_push_canonical_module(L, TEXT("titan.protobuf")) && lua_gettop(L) == 0);
  printf("ABI 3 reflection: two states, generic erasure, callbacks, C recursion, %d refusals\n", refusals);
#else
  puts("ABI 3: unreflected ordinary callable passed");
#endif
  fflush(stdout);
  lua_close(L);
  return 0;
}
#ifdef TITAN_TARGET_BROWSER
__attribute__((export_name("titan_browser_trace_identity")))
const char *titan_browser_trace_identity(void) {
  return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
}
__attribute__((export_name("titan_browser_entry")))
int titan_browser_entry(uint64_t operation) { return operation == 1 ? run() : 1; }
#else
int main(void) { return run(); }
#endif
