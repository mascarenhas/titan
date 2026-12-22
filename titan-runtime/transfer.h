#ifndef TITAN_TRANSFER_H
#define TITAN_TRANSFER_H

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <stdio.h>

#if defined(__wasm__)
#include <lua.h>
#include <lobject.h>
#include <lstring.h>
#include <ltable.h>
#else
#include "lua.h"
#include "lobject.h"
#include "lstring.h"
#include "ltable.h"
#endif
#include "titan/ffi.h"

/* Immutable code addresses and compile-time metadata only. Titan's private
 * foreign helpers reserve callback stack space; generated code uses the
 * calling state's rooted module and immediate captures. */
#define TITAN_TRANSFER_MANIFEST_SYMBOL "__titan_transfer_manifest"

typedef struct TitanTransferEntry {
    void *native;
    lua_CFunction strict;
    unsigned capture_count;
    void (*project)(lua_State *, CClosure *);
    void (*restore)(lua_State *, Udata *, int);
#ifdef TITAN_BUILD_ABI3
    /* Adapters inherit the immediate source's Lua entry and use NULL here.
     * The closure's UV1 must name this exact descriptor before comparison
     * with an independently compiled client's counted key. */
    lua_CFunction coercive;
    const TitanStringConst *callable_key;
#endif
} TitanTransferEntry;

typedef struct TitanTransferModule {
    const char *name;
    unsigned entry_count;
    const TitanTransferEntry *entries;
} TitanTransferModule;

#ifdef TITAN_BUILD_ABI3
/* An authenticated nonmatch selects a strict relay. Malformed Titan claims
 * raise before dereferencing any closure-supplied key or entry pointer. */
TITAN_RUNTIME_FUNC int titan_callable_matches(
    lua_State *L, CClosure *fn, const TitanStringConst *expected);

/* Snapshot and reconstruction require published module state. Incoming
 * tokens are compared with elected entry addresses, never read first. */
TITAN_RUNTIME_FUNC const TitanTransferModule *titan_transfer_manifest(
    lua_State *L, Udata *module);
TITAN_RUNTIME_FUNC const TitanTransferEntry *titan_transfer_entry(
    lua_State *L, CClosure *fn);
TITAN_RUNTIME_FUNC const TitanTransferEntry *titan_transfer_resolve(
    lua_State *L, Udata *module, const void *token);
#endif

/* ------------------------------------------------------------------------
 * Protocol Buffers wire buffer. titan.protobuf owns the wire format; this SDK
 * header carries the writer primitives because compiler-generated nominal
 * codecs in every module append through them.
 * ------------------------------------------------------------------------ */

typedef struct titan_protobuf_buffer titan_protobuf_buffer;

typedef int (*titan_protobuf_grow_fn)(
    titan_protobuf_buffer *buf, size_t min_capacity);

struct titan_protobuf_buffer {
  uint8_t *data;
  size_t length;
  size_t capacity;
  void *context;
  titan_protobuf_grow_fn grow;
};

static inline int titan_protobuf_heap_grow(
    titan_protobuf_buffer *buf, size_t min_capacity) {
  uint8_t *next = (uint8_t *)realloc(buf->data, min_capacity);
  if (next == NULL) {
    return 0;
  }
  buf->data = next;
  buf->capacity = min_capacity;
  return 1;
}

static inline int titan_protobuf_buf_reserve(
    titan_protobuf_buffer *buf, size_t extra) {
  if (extra <= buf->capacity - buf->length) {
    return 1;
  }
  if (extra > SIZE_MAX - buf->length) {
    return 0;
  }
  size_t needed = buf->length + extra;
  size_t new_cap = buf->capacity;
  if (new_cap < 64) {
    new_cap = 64;
  }
  if (new_cap <= SIZE_MAX / 4 && extra > new_cap * 4) {
    /* A single bulk write should not retain the next power-of-two block.
     * Leave max(256, needed / 8) bytes for later fields, packet metadata and
     * attachments. If that slack would overflow, request exactly what the
     * caller needs. */
    size_t slack = needed / 8;
    if (slack < 256) {
      slack = 256;
    }
    if (needed <= SIZE_MAX - slack) {
      new_cap = needed + slack;
    } else {
      new_cap = needed;
    }
  } else {
    /* Rejoin the power-of-two sequence after an off-sequence bulk growth. */
    while ((new_cap & (new_cap - 1)) != 0) {
      new_cap &= new_cap - 1;
    }
    while (new_cap < needed) {
      if (new_cap > SIZE_MAX / 2) {
        new_cap = needed;
        break;
      }
      new_cap *= 2;
    }
  }
  if (buf->grow == NULL) {
    return 0;
  }
  return buf->grow(buf, new_cap);
}

static inline void titan_protobuf_buf_init(
    titan_protobuf_buffer *buf,
    uint8_t *data,
    size_t length,
    size_t capacity,
    void *context,
    titan_protobuf_grow_fn grow) {
  buf->data = data;
  buf->length = length;
  buf->capacity = capacity;
  buf->context = context;
  buf->grow = grow;
}

static inline int titan_protobuf_buf_init_heap(
    titan_protobuf_buffer *buf, size_t prefix_size) {
  titan_protobuf_buf_init(buf, NULL, 0, 0, NULL, titan_protobuf_heap_grow);
  if (prefix_size > 0) {
    if (!titan_protobuf_buf_reserve(buf, prefix_size)) {
      return 0;
    }
    memset(buf->data, 0, prefix_size);
    buf->length = prefix_size;
  }
  return 1;
}
static inline void titan_protobuf_buf_free_heap(titan_protobuf_buffer *buf) {
  if (buf->data != NULL) {
    free(buf->data);
    buf->data = NULL;
  }
  buf->length = 0;
  buf->capacity = 0;
}

static inline uint8_t *titan_protobuf_buf_take_data(titan_protobuf_buffer *buf) {
  uint8_t *data = buf->data;
  buf->data = NULL;
  buf->length = 0;
  buf->capacity = 0;
  return data;
}

static inline int titan_protobuf_buf_write_varint(
    titan_protobuf_buffer *buf, int64_t bits) {
  if (!titan_protobuf_buf_reserve(buf, 10)) {
    return 0;
  }
  uint64_t remaining = (uint64_t)bits;
  uint8_t *out = buf->data + buf->length;
  while (remaining >= 128) {
    *out++ = (uint8_t)((remaining & 127) | 128);
    remaining >>= 7;
  }
  *out++ = (uint8_t)remaining;
  buf->length = (size_t)(out - buf->data);
  return 1;
}

static inline int titan_protobuf_buf_write_raw(
    titan_protobuf_buffer *buf, const char *bytes, size_t len) {
  if (len == 0) {
    return 1;
  }
  if (!titan_protobuf_buf_reserve(buf, len)) {
    return 0;
  }
  memcpy(buf->data + buf->length, bytes, len);
  buf->length += len;
  return 1;
}

static inline int titan_protobuf_buf_write_bytes(
    titan_protobuf_buffer *buf, int64_t key_bits, const char *bytes, size_t len) {
  if (!titan_protobuf_buf_write_varint(buf, key_bits)) {
    return 0;
  }
  if (!titan_protobuf_buf_write_varint(buf, (int64_t)len)) {
    return 0;
  }
  return titan_protobuf_buf_write_raw(buf, bytes, len);
}

static inline int titan_protobuf_buf_write_fixed64(
    titan_protobuf_buffer *buf, int64_t key_bits, int64_t value_bits) {
  if (!titan_protobuf_buf_write_varint(buf, key_bits)) {
    return 0;
  }
  if (!titan_protobuf_buf_reserve(buf, 8)) {
    return 0;
  }
  uint64_t u = (uint64_t)value_bits;
  uint8_t *out = buf->data + buf->length;
  out[0] = (uint8_t)(u);
  out[1] = (uint8_t)(u >> 8);
  out[2] = (uint8_t)(u >> 16);
  out[3] = (uint8_t)(u >> 24);
  out[4] = (uint8_t)(u >> 32);
  out[5] = (uint8_t)(u >> 40);
  out[6] = (uint8_t)(u >> 48);
  out[7] = (uint8_t)(u >> 56);
  buf->length += 8;
  return 1;
}

static inline int titan_protobuf_buf_write_double(
    titan_protobuf_buffer *buf, int64_t key_bits, double value) {
  int64_t bits;
  memcpy(&bits, &value, sizeof(bits));
  return titan_protobuf_buf_write_fixed64(buf, key_bits, bits);
}

/* titan.protobuf is the only caller. The narrowing stays in C so that NaN and
 * infinities encode: Titan's conversion to a C float is range-checked. */
static inline int titan_protobuf_buf_write_float32(
    titan_protobuf_buffer *buf, int64_t key_bits, double value) {
  if (!titan_protobuf_buf_write_varint(buf, key_bits)) {
    return 0;
  }
  if (!titan_protobuf_buf_reserve(buf, 4)) {
    return 0;
  }
  float f = (float)value;
  uint32_t u;
  memcpy(&u, &f, sizeof(u));
  uint8_t *out = buf->data + buf->length;
  out[0] = (uint8_t)(u);
  out[1] = (uint8_t)(u >> 8);
  out[2] = (uint8_t)(u >> 16);
  out[3] = (uint8_t)(u >> 24);
  buf->length += 4;
  return 1;
}

static inline int64_t titan_protobuf_buf_begin_nested(
    titan_protobuf_buffer *buf, int64_t key_bits) {
  if (!titan_protobuf_buf_write_varint(buf, key_bits)) {
    return -1;
  }
  if (!titan_protobuf_buf_reserve(buf, 1)) {
    return -1;
  }
  size_t mark = buf->length;
  buf->data[mark] = 0;
  buf->length = mark + 1;
  return (int64_t)mark;
}

static inline int titan_protobuf_buf_end_nested(
    titan_protobuf_buffer *buf, int64_t mark_idx) {
  size_t mark = (size_t)mark_idx;
  size_t payload_len = buf->length - (mark + 1);
  if (payload_len > 2147483647ULL) {
    return -1;
  }
  if (payload_len < 128) {
    buf->data[mark] = (uint8_t)payload_len;
    return 1;
  }
  size_t vlen = 1;
  size_t temp = payload_len;
  while (temp >= 128) {
    vlen++;
    temp >>= 7;
  }
  size_t extra = vlen - 1;
  if (!titan_protobuf_buf_reserve(buf, extra)) {
    return 0;
  }
  memmove(buf->data + mark + vlen, buf->data + mark + 1, payload_len);
  temp = payload_len;
  uint8_t *out = buf->data + mark;
  while (temp >= 128) {
    *out++ = (uint8_t)((temp & 127) | 128);
    temp >>= 7;
  }
  *out = (uint8_t)temp;
  buf->length += extra;
  return 1;
}

static inline int64_t titan_protobuf_read_fixed64(
    const uint8_t *base, size_t offset) {
  const uint8_t *p = base + offset;
  uint64_t u = ((uint64_t)p[0]) |
               ((uint64_t)p[1] << 8) |
               ((uint64_t)p[2] << 16) |
               ((uint64_t)p[3] << 24) |
               ((uint64_t)p[4] << 32) |
               ((uint64_t)p[5] << 40) |
               ((uint64_t)p[6] << 48) |
               ((uint64_t)p[7] << 56);
  int64_t result;
  memcpy(&result, &u, sizeof(result));
  return result;
}

static inline double titan_protobuf_read_double(
    const uint8_t *base, size_t offset) {
  int64_t bits = titan_protobuf_read_fixed64(base, offset);
  double result;
  memcpy(&result, &bits, sizeof(result));
  return result;
}

/* ------------------------------------------------------------------------
 * Compiler-generated nominal codecs.
 *
 * A generated codec is titan.protobuf's reflective record/union codec
 * specialized to one nominal's storage plan. It writes and accepts exactly the
 * reflective wire and raises the exact reflective error string at the exact
 * reflective point; it never declines or reruns. A field it does not encode
 * natively (Arrays, foreign values, hooked or private nominals, registered
 * resource capabilities, merged or otherwise unusual wire) is handed to
 * titan.protobuf's reflective field codec through one fixed Titan entry, and
 * the reflective codec calls back into the generated codec of any nominal
 * that has one. Both sides share the root's buffer, cycle path, depth, packet
 * context, and one reflective Encoder per root.
 * ------------------------------------------------------------------------ */

#ifndef TITAN_CODEC_DEPTH_LIMIT
#define TITAN_CODEC_DEPTH_LIMIT 128
#endif

/* Reflective handoff operations (TitanCodecHandoff.op). */
#define TITAN_CODEC_ENCODE_FIELD 1
#define TITAN_CODEC_ENCODE_RESOURCE 2
#define TITAN_CODEC_DECODE_FIELD 3
#define TITAN_CODEC_DECODE_RESOURCE 4
#define TITAN_CODEC_DECODE_NOMINAL 5

/* The open generated records and unions of the current root, one automatic
 * link per frame. Reflective frames keep their own active Map instead. */
typedef struct TitanCodecPath {
    const void *object;
    const struct TitanCodecPath *parent;
} TitanCodecPath;

/* Root-scoped collaboration state on the C stack. Its TValues copy values
 * that the calling Titan frames keep rooted for the whole operation:
 * titan.protobuf's resource-codec table and handoff entry, the packet
 * context, the enclosing reflective Encoder's active Map (or nil), and the
 * string owning the decoded bytes (or nil). An encode state also owns one
 * Lua stack slot (`encoder`, a savestack offset; -1 when decoding) holding
 * the reflective Encoder that every field handoff of this state reuses: the
 * enclosing Encoder when a reflective frame entered the generated codec, or
 * nil until the first handoff of a generated root creates one. */
typedef struct TitanCodecState {
    TValue resources;
    TValue context;
    TValue active;
    TValue handoff;
    TValue holder;
    ptrdiff_t encoder;
    int lazy_context;
    titan_protobuf_buffer *buf;
} TitanCodecState;

/* Encode appends one record or union message body at `depth`. Decode parses
 * `data`, leaves exactly one fresh nominal on the stack, and raises the exact
 * reflective error for malformed or ineligible input. */
typedef void (*TitanCodecEncode)(lua_State *L, TitanCodecState *state,
    Udata *object, const TitanCodecPath *path, int depth);
typedef void (*TitanCodecDecode)(lua_State *L, TitanCodecState *state,
    Udata *module, const uint8_t *data, size_t length, int depth);

/* One immutable entry per eligible record or union. */
typedef struct TitanTransferCodec {
    const char *name;
    int is_union;
    TitanCodecEncode encode;
    TitanCodecDecode decode;
} TitanTransferCodec;

#ifdef TITAN_BUILD_ABI3
/* An optional resolver capability, parallel to the owning arena's nominal
 * table. NULL at an ordinal selects the reflective path. No metatable value
 * supplies a code address. */
#define TITAN_CODECS_SYMBOL "__titan_codecs"
typedef struct TitanCodecModule {
    const TitanReflectionModule *arena;
    size_t count;
    const TitanTransferCodec *const *entries;
} TitanCodecModule;

TITAN_RUNTIME_FUNC const TitanTransferCodec *titan_generated_codec(
    lua_State *L, Table *metatable);
#endif

/* The latest occurrence of one declared field and its occurrence count. */
typedef struct TitanCodecField {
    uint32_t count;
    uint32_t wire;
    uint64_t bits;
    size_t offset;
    size_t length;
} TitanCodecField;

/* One reflective field operation. `owner` names the nominal whose hydrated
 * descriptor supplies field `index` of `variant` (0 for a record), or the
 * expected resource/decoded nominal. `data`/`length` are the message holding
 * the field (decode) or the payload slice (resource decode). A field decode
 * also carries the field's directory entry (`field_*`, with the reflective
 * reader's signed bits): at most one occurrence decodes from that entry
 * alone, and only a repeated field reparses `data`. `keep` is the savestack
 * offset of the Lua stack slot holding the reusable reflective object (the
 * state's Encoder, or the decoding frame's one-field Message), or -1. */
typedef struct TitanCodecHandoff {
    int op;
    int lazy_context;
    const char *owner;
    int variant;
    int index;
    int number;
    int depth;
    titan_protobuf_buffer *buf;
    const TitanCodecPath *path;
    const uint8_t *data;
    size_t length;
    uint32_t field_count;
    uint32_t field_wire;
    int64_t field_bits;
    size_t field_offset;
    size_t field_length;
    ptrdiff_t keep;
} TitanCodecHandoff;

/* The exact value of Titan `raise "..."`: the string itself, no location. */
static inline void titan_codec_raise(lua_State *L, const char *message) {
  lua_checkstack(L, 1);
  lua_pushstring(L, message);
  lua_error(L);
}

static inline void titan_codec_depth(lua_State *L, int depth) {
  if (depth > TITAN_CODEC_DEPTH_LIMIT) {
    lua_checkstack(L, 1);
    lua_pushfstring(L, "protobuf: nesting exceeds %d levels", (int)TITAN_CODEC_DEPTH_LIMIT);
    lua_error(L);
  }
}

static inline void titan_codec_reserve(lua_State *L, int slots) {
  if (!lua_checkstack(L, slots)) {
    titan_codec_raise(L, "protobuf: cannot reserve Lua stack");
  }
}

/* Registered resource capabilities precede every structural encoding. */
static inline int titan_codec_has_resource(
    lua_State *L, const TValue *resources, Table *metatable) {
  TValue key;
  TValue slot;
  if (metatable == NULL || !ttistable(resources)) {
    return 0;
  }
  sethvalue(L, &key, metatable);
  return !tagisempty(luaH_get(hvalue(resources), &key, &slot));
}

/* A resource capability takes precedence over any structural codec. Raw,
 * stack-neutral reads; a corrupt ABI 3 binding is an error, not a miss. */
static inline const TitanTransferCodec *titan_codec_for_metatable(
    lua_State *L, const TValue *resources, Table *metatable) {
  if (!metatable || titan_codec_has_resource(L, resources, metatable)) return NULL;
#ifdef TITAN_BUILD_ABI3
  return titan_generated_codec(L, metatable);
#else
  TValue key, slot;
  setpvalue(&key, TITAN_MT_CODEC);
  if (tagisempty(luaH_get(metatable, &key, &slot)) || !ttislightuserdata(&slot)) {
    return NULL;
  }
  return (const TitanTransferCodec *)pvalue(&slot);
#endif
}

/* A codec entry is the nominal's identity tag: the declaring module defines
 * exactly one entry per nominal, and the canonical metatable of every state
 * binds that entry, so callers compare entry addresses, never names. */
static inline const TitanTransferCodec *titan_codec_find(lua_State *L,
    TValue resources, TValue candidate) {
  if (!ttisfulluserdata(&candidate)) {
    return NULL;
  }
  return titan_codec_for_metatable(L, &resources, uvalue(&candidate)->metatable);
}

/* A registry name's metatable binds that nominal's entry; `kind` (0 record,
 * 1 union) still rejects a descriptor that names a nominal of the other kind. */
static inline const TitanTransferCodec *titan_codec_find_metatable(lua_State *L,
    TValue resources, TValue metatable, int kind) {
  if (!ttistable(&metatable)) {
    return NULL;
  }
  const TitanTransferCodec *codec =
      titan_codec_for_metatable(L, &resources, hvalue(&metatable));
  return codec != NULL && codec->is_union == kind ? codec : NULL;
}

/* The declaring module of a canonical nominal metatable, which generated
 * decoders need for their own metatable and nested nominal slots. */
static inline Udata *titan_codec_module(Table *metatable) {
  TValue key;
  TValue slot;
  if (metatable == NULL) {
    return NULL;
  }
  setpvalue(&key, TITAN_MT_MOD);
  if (tagisempty(luaH_get(metatable, &key, &slot)) || !ttisfulluserdata(&slot)) {
    return NULL;
  }
  return uvalue(&slot);
}

static inline int titan_codec_on_path(
    const TitanCodecPath *path, const void *object) {
  for (; path != NULL; path = path->parent) {
    if (path->object == object) {
      return 1;
    }
  }
  return 0;
}

/* Reflective Encoder:enter consults the generated frames of its root too. */
static inline int titan_codec_path_has(
    const TitanCodecPath *path, TValue candidate) {
  if (!iscollectable(&candidate)) {
    return 0;
  }
  return titan_codec_on_path(path, gcvalue(&candidate));
}

/* Encoder:enter for a generated frame: generated and reflective ancestors. */
static inline void titan_codec_enter(lua_State *L, const TitanCodecState *state,
    const TitanCodecPath *path, Udata *object) {
  if (titan_codec_on_path(path, obj2gco(object))) {
    titan_codec_raise(L, "protobuf: cyclic object graph");
  }
  if (ttistable(&state->active)) {
    TValue key;
    TValue slot;
    setuvalue(L, &key, object);
    if (!tagisempty(luaH_get(hvalue(&state->active), &key, &slot)) &&
        !l_isfalse(&slot)) {
      titan_codec_raise(L, "protobuf: cyclic object graph");
    }
  }
}

static inline int64_t titan_codec_zigzag(lua_Integer number) {
  uint64_t bits = (uint64_t)number;
  return (int64_t)((bits << 1) ^ (number < 0 ? UINT64_MAX : 0));
}

static inline lua_Integer titan_codec_unzigzag(uint64_t bits) {
  return (lua_Integer)((bits >> 1) ^ (0 - (bits & 1)));
}

static inline void titan_codec_put_varint(lua_State *L,
    titan_protobuf_buffer *buf, int64_t key, int64_t bits) {
  if (!titan_protobuf_buf_write_varint(buf, key) ||
      !titan_protobuf_buf_write_varint(buf, bits)) {
    titan_codec_raise(L, "protobuf: out of memory");
  }
}

static inline void titan_codec_put_double(lua_State *L,
    titan_protobuf_buffer *buf, int64_t key, lua_Number number) {
  if (!titan_protobuf_buf_write_double(buf, key, number)) {
    titan_codec_raise(L, "protobuf: out of memory");
  }
}

static inline void titan_codec_put_string(lua_State *L,
    titan_protobuf_buffer *buf, int64_t key, const TValue *field) {
  TString *text = tsvalue(field);
  size_t length = tsslen(text);
  if (length > 2147483647u) {
    titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
  }
  if (!titan_protobuf_buf_write_bytes(buf, key, getstr(text), length)) {
    titan_codec_raise(L, "protobuf: out of memory");
  }
}

static inline int64_t titan_codec_begin(lua_State *L, TitanCodecState *state,
    int64_t key) {
  int64_t mark = titan_protobuf_buf_begin_nested(state->buf, key);
  if (mark < 0) {
    titan_codec_raise(L, "protobuf: out of memory");
  }
  return mark;
}

static inline void titan_codec_end(lua_State *L, TitanCodecState *state,
    int64_t mark) {
  int rc = titan_protobuf_buf_end_nested(state->buf, mark);
  if (rc == 0) {
    titan_codec_raise(L, "protobuf: out of memory");
  }
  if (rc < 0) {
    titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
  }
}

/* titan.protobuf's handoff entry is an ordinary Titan function of exactly
 * this type; titan_codec_call invokes its native entry directly, as a
 * first-class Titan call does, without a Lua call frame. titan.protobuf's
 * initializer, the sole producer of every TitanCodecState.handoff, checks
 * once per Lua state that the function-type tag in the closure's upvalue 1
 * spells TITAN_CODEC_HANDOFF_TYPE (titan_codec_handoff_valid), so a handoff
 * whose Titan signature no longer matches TitanCodecHandoffEntry fails
 * module initialization instead of calling through a mismatched pointer.
 * ABI 3 also authenticates the owner and binding before each indirect call.
 * spec/coder/nominal_codec_spec.lua pins both spellings to the compiler's own
 * function-type identity and native-entry signature. */
#ifndef TITAN_BUILD_ABI3
#define TITAN_CODEC_HANDOFF_TYPE \
    "Function({Value(),Value(),Value(),Value()},{Value()},false,nil,nil)"
typedef TValue (*TitanCodecHandoffEntry)(lua_State *L, Udata *_mod,
    CClosure *_fn, TValue, TValue, TValue, TValue);
#else
/* abi.callable_key: one interned value row, no receiver, four value inputs,
 * no variadic input, one value result and no flexible tail. */
#define TITAN_CODEC_HANDOFF_TYPE \
    "TAK\1F" "\1\0\0\0" "\1\0\0\0v" "\0\0\0\0" \
    "\4\0\0\0" "\1\0\0\0" "\1\0\0\0" "\1\0\0\0" "\1\0\0\0" "\0\0\0\0" \
    "\1\0\0\0" "\1\0\0\0" "\0\0\0\0"
typedef void (*TitanCodecHandoffEntry)(lua_State *L, Udata *_mod, CClosure *_fn,
    const TValue *, const TValue *, const TValue *, const TValue *, TValue *);
#endif

#ifndef TITAN_BUILD_ABI3
/* The closure of a branded first-class Titan function value, or NULL. */
static inline CClosure *titan_codec_handoff_closure(const TValue *handoff) {
  CClosure *closure = ttisCclosure(handoff) ? clCvalue(handoff) : NULL;
  if (closure == NULL || closure->nupvalues < 5 ||
      !ttisfulluserdata(&closure->upvalue[0]) ||
      !ttislightuserdata(&closure->upvalue[1]) ||
      !ttislightuserdata(&closure->upvalue[2]) ||
      !ttislightuserdata(&closure->upvalue[3]) ||
      pvalue(&closure->upvalue[3]) != TITAN_BRAND) {
    return NULL;
  }
  return closure;
}

static inline int titan_codec_handoff_valid(TValue handoff) {
  CClosure *closure = titan_codec_handoff_closure(&handoff);
  return closure != NULL && strcmp((const char *)pvalue(&closure->upvalue[1]),
                                   TITAN_CODEC_HANDOFF_TYPE) == 0;
}
#else
static inline int titan_codec_handoff_valid(lua_State *L, TValue handoff) {
  static const TitanStringConst expected = {
    sizeof(TITAN_CODEC_HANDOFF_TYPE) - 1, TITAN_CODEC_HANDOFF_TYPE
  };
  return ttisCclosure(&handoff) && titan_callable_matches(L, clCvalue(&handoff), &expected);
}
#endif

/* The reusable object of a request, or nil. */
static inline TValue titan_codec_kept(lua_State *L,
    const TitanCodecHandoff *request) {
  TValue kept = {0};
  setnilvalue(&kept);
  if (request->keep >= 0) {
    setobj(L, &kept, s2v(restorestack(L, request->keep)));
  }
  return kept;
}

/* titan.protobuf stores the reusable object it created for this request. */
static inline void titan_codec_keep(lua_State *L, TitanCodecHandoff *request,
    TValue kept) {
  if (request->keep >= 0) {
    setobj2s(L, restorestack(L, request->keep), &kept);
  }
}

static inline TValue titan_codec_call(lua_State *L, TitanCodecState *state,
    TitanCodecHandoff *request, const TValue *item) {
  TValue handle;
#ifdef TITAN_BUILD_ABI3
  if (!titan_codec_handoff_valid(L, state->handoff))
    titan_codec_raise(L, "protobuf: invalid codec handoff");
  CClosure *closure = clCvalue(&state->handoff);
#else
  CClosure *closure = titan_codec_handoff_closure(&state->handoff);
  if (closure == NULL) titan_codec_raise(L, "protobuf: invalid codec handoff");
#endif
  request->lazy_context = state->lazy_context;
  setpvalue(&handle, request);
  TitanCodecHandoffEntry entry = titan_cast_func(
      TitanCodecHandoffEntry, pvalue(&closure->upvalue[2]));
#ifndef TITAN_BUILD_ABI3
  return entry(L, uvalue(&closure->upvalue[0]), closure, handle, *item,
      state->context, titan_codec_kept(L, request));
#else
  /* A borrowed item can be on the movable Lua stack. Snapshot all four
   * inputs before the native call; their traced owners retain the values. */
  TValue input = *item, context = state->context;
  TValue kept = titan_codec_kept(L, request), result;
  entry(L, uvalue(&closure->upvalue[0]), closure,
        &handle, &input, &context, &kept, &result);
  return result;
#endif
}

/* `item` is the field value (rooted by its owner or on the stack). */
static inline void titan_codec_encode_handoff(lua_State *L,
    TitanCodecState *state, int op, const char *owner, int variant, int index,
    int number, const TitanCodecPath *path, int depth, const TValue *item) {
  TitanCodecHandoff request;
  memset(&request, 0, sizeof(request));
  request.op = op;
  request.owner = owner;
  request.variant = variant;
  request.index = index;
  request.number = number;
  request.depth = depth;
  request.buf = state->buf;
  request.path = path;
  request.keep = op == TITAN_CODEC_ENCODE_FIELD ? state->encoder : -1;
  titan_protobuf_grow_fn saved_grow = state->buf->grow;
  (void)titan_codec_call(L, state, &request, item);
  if (state->buf->grow != saved_grow) {
    titan_codec_raise(L, "protobuf: buffer grow callback changed during encode");
  }
}

/* Encoder:field for a statically typed record or union field. A registered
 * resource capability, the generated codec bound to the field value's
 * canonical metatable, and otherwise the reflective field encoder, in the
 * reflective order. The static field type fixes that metatable, so the bound
 * entry is the field type's own and needs no comparison. */
static inline void titan_codec_put_nominal(lua_State *L, TitanCodecState *state,
    const TValue *field, const char *name, int is_union, int number,
    const TitanCodecPath *path, int depth, const char *owner, int variant,
    int index) {
  if (ttisfulluserdata(field)) {
    Table *metatable = uvalue(field)->metatable;
    if (!is_union && titan_codec_has_resource(L, &state->resources, metatable)) {
      titan_codec_encode_handoff(L, state, TITAN_CODEC_ENCODE_RESOURCE, name,
          0, 0, number, path, depth, field);
      return;
    }
    const TitanTransferCodec *codec =
        titan_codec_for_metatable(L, &state->resources, metatable);
    if (codec != NULL) {
      int64_t mark = titan_codec_begin(L, state, (int64_t)number * 8 + 2);
      codec->encode(L, state, uvalue(field), path, depth);
      titan_codec_end(L, state, mark);
      return;
    }
  }
  titan_codec_encode_handoff(L, state, TITAN_CODEC_ENCODE_FIELD, owner,
      variant, index, number, path, depth, field);
}

static inline void titan_codec_state(TitanCodecState *state, TValue resources,
    TValue context, TValue active, TValue handoff, TValue holder,
    int lazy_context, titan_protobuf_buffer *buf, ptrdiff_t encoder) {
  state->resources = resources;
  state->context = context;
  state->active = active;
  state->handoff = handoff;
  state->holder = holder;
  state->encoder = encoder;
  state->lazy_context = lazy_context;
  state->buf = buf;
}

/* Push the Encoder slot of an encode state (balanced by the caller). */
static inline ptrdiff_t titan_codec_encoder_slot(lua_State *L,
    const TValue *encoder) {
  titan_codec_reserve(L, 1);
  setobj2s(L, L->top.p, encoder);
  L->top.p++;
  return savestack(L, L->top.p - 1);
}

/* A protobuf or packet root. Without a carried context, a handoff resolves
 * the current execution's encode scope exactly as the reflective root does.
 * The Encoder slot stays rooted until the root returns or raises. */
static inline void titan_codec_encode_root(lua_State *L, TValue resources,
    TValue context, int lazy_context, TValue handoff,
    titan_protobuf_buffer *buf,
    const TitanTransferCodec *codec, TValue candidate) {
  TitanCodecState state;
  TValue none = {0};
  setnilvalue(&none);
  ptrdiff_t encoder = titan_codec_encoder_slot(L, &none);
  titan_codec_state(&state, resources, context, none, handoff, none,
      lazy_context, buf, encoder);
  codec->encode(L, &state, uvalue(&candidate), NULL, 1);
  L->top.p--;
}

/* The reflective Encoder's structural branch for a nominal with a codec:
 * every handoff below reuses that Encoder and consults its active Map. */
static inline void titan_codec_encode_field(lua_State *L, TValue resources,
    TValue context, TValue active, TValue encoder, TValue handoff,
    titan_protobuf_buffer *buf, const TitanCodecPath *path,
    const TitanTransferCodec *codec, TValue candidate, lua_Integer number,
    lua_Integer depth) {
  TitanCodecState state;
  TValue none = {0};
  setnilvalue(&none);
  ptrdiff_t slot = titan_codec_encoder_slot(L, &encoder);
  titan_codec_state(&state, resources, context, active, handoff, none, 0, buf,
      slot);
  int64_t mark = titan_codec_begin(L, &state, (int64_t)number * 8 + 2);
  codec->encode(L, &state, uvalue(&candidate), path, (int)depth);
  titan_codec_end(L, &state, mark);
  L->top.p--;
}

/* WireReader, with the exact reflective acceptance and error strings. */
static inline uint64_t titan_codec_varint(lua_State *L, const uint8_t *data,
    size_t limit, size_t *position) {
  uint64_t bits = 0;
  for (unsigned index = 0; index < 10; index++) {
    if (*position >= limit) {
      titan_codec_raise(L, "protobuf: truncated varint");
    }
    uint64_t byte = data[(*position)++];
    if (index == 9 && byte > 1) {
      titan_codec_raise(L, "protobuf: varint overflow");
    }
    bits |= (byte & 127) << (index * 7);
    if (byte < 128) {
      return bits;
    }
  }
  titan_codec_raise(L, "protobuf: varint overflow");
  return 0;
}

static inline size_t titan_codec_take(lua_State *L, size_t limit,
    size_t *position, uint64_t count) {
  if (count > (uint64_t)(limit - *position)) {
    titan_codec_raise(L, "protobuf: truncated field");
  }
  size_t offset = *position;
  *position += (size_t)count;
  return offset;
}

static inline void titan_codec_key(lua_State *L, const uint8_t *data,
    size_t limit, size_t *position, uint32_t *number, uint32_t *wire) {
  uint64_t key = titan_codec_varint(L, data, limit, position);
  if (key > 4294967295u) {
    titan_codec_raise(L, "protobuf: invalid field key");
  }
  *number = (uint32_t)(key >> 3);
  *wire = (uint32_t)(key & 7);
  if (*number == 0) {
    titan_codec_raise(L, "protobuf: field number zero");
  }
}

static inline void titan_codec_field(lua_State *L, const uint8_t *data, size_t limit,
    size_t *position, uint32_t number, uint32_t wire, int depth,
    TitanCodecField *field) {
  field->bits = 0;
  field->offset = 0;
  field->length = 0;
  switch (wire) {
    case 0:
      field->bits = titan_codec_varint(L, data, limit, position);
      return;
    case 1:
      field->offset = titan_codec_take(L, limit, position, 8);
      field->length = 8;
      return;
    case 2: {
      uint64_t count = titan_codec_varint(L, data, limit, position);
      if (count > 2147483647u) {
        titan_codec_raise(L, "protobuf: invalid byte length");
      }
      field->offset = titan_codec_take(L, limit, position, count);
      field->length = (size_t)count;
      return;
    }
    case 5:
      field->offset = titan_codec_take(L, limit, position, 4);
      field->length = 4;
      return;
    case 3: {
      TitanCodecField nested;
      titan_codec_depth(L, depth);
      while (*position < limit) {
        uint32_t nested_number;
        uint32_t nested_wire;
        titan_codec_key(L, data, limit, position, &nested_number, &nested_wire);
        if (nested_wire == 4) {
          if (nested_number != number) {
            titan_codec_raise(L, "protobuf: mismatched end group");
          }
          return;
        }
        titan_codec_field(L, data, limit, position, nested_number, nested_wire,
            depth + 1, &nested);
      }
      titan_codec_raise(L, "protobuf: unterminated group");
      return;
    }
    default:
      titan_codec_raise(L, "protobuf: invalid wire type");
      return;
  }
}

/* protobuf field_ordinal: numbering skips 19000..19999. */
static inline uint32_t titan_codec_ordinal(uint32_t number) {
  if (number >= 20000) {
    return number - 1000;
  }
  if (number >= 19000) {
    return 0;
  }
  return number;
}

/* read_message_slice: validate the complete message before any field is
 * decoded, recording the latest occurrence of each declared ordinal. */
static inline void titan_codec_parse(lua_State *L, const uint8_t *data,
    size_t length, TitanCodecField *fields, uint32_t count) {
  size_t position = 0;
  memset(fields, 0, (count > 0 ? count : 1) * sizeof(TitanCodecField));
  while (position < length) {
    uint32_t number;
    uint32_t wire;
    TitanCodecField entry;
    titan_codec_key(L, data, length, &position, &number, &wire);
    titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
    uint32_t ordinal = titan_codec_ordinal(number);
    if (ordinal >= 1 && ordinal <= count) {
      TitanCodecField *field = &fields[ordinal - 1];
      field->count++;
      field->wire = wire;
      field->bits = entry.bits;
      field->offset = entry.offset;
      field->length = entry.length;
    }
  }
}

/* Validate the complete union message while keeping only its one recognized
 * occurrence. Multiple, repeated, or non-message variants select reflection,
 * after all wire fields (including unknown ones) have been validated. */
static inline uint32_t titan_codec_select_union(lua_State *L,
    const uint8_t *data, size_t length, uint32_t count,
    TitanCodecField *selected_field) {
  size_t position = 0;
  uint32_t selected = 0;
  int multiple = 0;
  while (position < length) {
    uint32_t number;
    uint32_t wire;
    TitanCodecField entry;
    titan_codec_key(L, data, length, &position, &number, &wire);
    titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
    uint32_t ordinal = titan_codec_ordinal(number);
    if (ordinal >= 1 && ordinal <= count) {
      if (selected != 0 || wire != 2) {
        multiple = 1;
      }
      selected = ordinal;
      selected_field->offset = entry.offset;
      selected_field->length = entry.length;
    }
  }
  return multiple ? 0 : selected;
}

static inline void titan_codec_need(lua_State *L, const TitanCodecField *field,
    int number) {
  if (field->count == 0) {
    lua_checkstack(L, 1);
    lua_pushfstring(L, "protobuf: missing required field %I",
        (LUAI_UACINT)number);
    lua_error(L);
  }
}

static inline void titan_codec_wire(lua_State *L, const TitanCodecField *field,
    uint32_t wire) {
  if (field->wire != wire) {
    titan_codec_raise(L, "protobuf: unexpected wire type");
  }
}

static inline int titan_codec_get_boolean(lua_State *L,
    const TitanCodecField *field) {
  titan_codec_wire(L, field, 0);
  if (field->bits > 1) {
    titan_codec_raise(L, "protobuf: invalid boolean");
  }
  return (int)field->bits;
}

static inline lua_Integer titan_codec_get_integer(lua_State *L,
    const TitanCodecField *field) {
  titan_codec_wire(L, field, 0);
  return titan_codec_unzigzag(field->bits);
}

static inline lua_Number titan_codec_get_float(lua_State *L,
    const TitanCodecField *field, const uint8_t *data) {
  titan_codec_wire(L, field, 1);
  return titan_protobuf_read_double(data, field->offset);
}

/* The caller publishes the returned string before polling the collector,
 * matching lua_pushlstring without an extra transient stack root. */
static inline TString *titan_codec_get_string(lua_State *L,
    const TitanCodecField *field, const uint8_t *data) {
  titan_codec_wire(L, field, 2);
  return luaS_newlstr(L, (const char *)data + field->offset, field->length);
}

/* Pushes the reflective result. The caller reserved its stack slot before
 * the call, so the returned value is rooted without another allocation. */
static inline void titan_codec_decode_handoff(lua_State *L,
    TitanCodecState *state, int op, const char *owner, int variant, int index,
    int number, const uint8_t *data, size_t length, int depth) {
  TitanCodecHandoff request;
  memset(&request, 0, sizeof(request));
  request.op = op;
  request.owner = owner;
  request.variant = variant;
  request.index = index;
  request.number = number;
  request.depth = depth;
  request.data = data;
  request.length = length;
  request.keep = -1;
  TValue result = titan_codec_call(L, state, &request, &state->holder);
  lua_pushtvalue(L, result);
}

/* decode_field for one field the generated decoder does not decode natively.
 * `field` is its directory entry in the message `data`/`length`; `scratch`
 * is the savestack offset of the frame's one-field Message slot. Pushes the
 * reflective result into a slot the caller reserved. */
static inline void titan_codec_decode_field(lua_State *L,
    TitanCodecState *state, const char *owner, int variant, int index,
    int number, const TitanCodecField *field, const uint8_t *data,
    size_t length, int depth, ptrdiff_t scratch) {
  TitanCodecHandoff request;
  memset(&request, 0, sizeof(request));
  request.op = TITAN_CODEC_DECODE_FIELD;
  request.owner = owner;
  request.variant = variant;
  request.index = index;
  request.number = number;
  request.depth = depth;
  request.data = data;
  request.length = length;
  request.field_count = field->count;
  request.field_wire = field->wire;
  memcpy(&request.field_bits, &field->bits, sizeof(request.field_bits));
  request.field_offset = field->offset;
  request.field_length = field->length;
  request.keep = scratch;
  TValue result = titan_codec_call(L, state, &request, &state->holder);
  lua_pushtvalue(L, result);
}

/* decode_field for a present record or union field after its missing check.
 * `metatable` is the declared type's canonical metatable in the decoding
 * module, so the entry bound to it is the declared type's own codec.
 * `data`/`length` are the message holding the field. */
static inline void titan_codec_get_nominal(lua_State *L, TitanCodecState *state,
    const TValue *metatable, const char *name, int is_union,
    const TitanCodecField *field, int number, const uint8_t *data,
    size_t length, int depth, const char *owner, int variant, int index,
    ptrdiff_t scratch) {
  Table *nominal = ttistable(metatable) ? hvalue(metatable) : NULL;
  if (!is_union && titan_codec_has_resource(L, &state->resources, nominal)) {
    titan_codec_wire(L, field, 2);
    titan_codec_decode_handoff(L, state, TITAN_CODEC_DECODE_RESOURCE, name, 0,
        0, number, data + field->offset, field->length, depth);
    return;
  }
  if (field->count == 1) {
    const TitanTransferCodec *codec =
        titan_codec_for_metatable(L, &state->resources, nominal);
    Udata *module = codec != NULL ? titan_codec_module(nominal) : NULL;
    if (module != NULL) {
      titan_codec_wire(L, field, 2);
      codec->decode(L, state, module, data + field->offset, field->length,
          depth);
      return;
    }
  }
  titan_codec_decode_field(L, state, owner, variant, index, number, field,
      data, length, depth, scratch);
}

/* The module name of a nominal value's declaring module, from its canonical
 * metatable and the module's manifest; NULL for anything else. Raw reads. */
#ifdef TITAN_BUILD_ABI3
static inline const char *titan_codec_nominal_module(lua_State *L, TValue candidate) {
  if (!ttisfulluserdata(&candidate)) return NULL;
  Udata *module = titan_codec_module(uvalue(&candidate)->metatable);
  return module ? titan_transfer_manifest(L, module)->name : NULL;
}
#else
static inline const char *titan_codec_nominal_module(TValue candidate) {
  if (!ttisfulluserdata(&candidate)) {
    return NULL;
  }
  Udata *module = titan_codec_module(uvalue(&candidate)->metatable);
  if (module == NULL || module->len < sizeof(TitanModuleData)) {
    return NULL;
  }
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
  if (data->symbols == NULL) {
    return NULL;
  }
  const TitanTransferModule *manifest = (const TitanTransferModule *)
      data->symbols(TITAN_TRANSFER_MANIFEST_SYMBOL);
  return manifest != NULL ? manifest->name : NULL;
}

#endif
/* Encoder:field for a `value` field: nil is absent; booleans, integers,
 * floats, and strings are the arms 1-4 of one nested TitanValue message.
 * Every other dynamic value uses the reflective field encoder. */
static inline void titan_codec_put_value(lua_State *L, TitanCodecState *state,
    const TValue *field, int number, const TitanCodecPath *path, int depth,
    const char *owner, int variant, int index) {
  int64_t key = (int64_t)number * 8 + 2;
  int64_t mark;
  if (ttisnil(field)) {
    return;
  }
  if (ttisboolean(field)) {
    mark = titan_codec_begin(L, state, key);
    titan_codec_put_varint(L, state->buf, 8, ttistrue(field) ? 1 : 0);
    titan_codec_end(L, state, mark);
    return;
  }
  if (ttisinteger(field)) {
    mark = titan_codec_begin(L, state, key);
    titan_codec_put_varint(L, state->buf, 16, titan_codec_zigzag(ivalue(field)));
    titan_codec_end(L, state, mark);
    return;
  }
  if (ttisfloat(field)) {
    mark = titan_codec_begin(L, state, key);
    titan_codec_put_double(L, state->buf, 25, fltvalue(field));
    titan_codec_end(L, state, mark);
    return;
  }
  if (ttisstring(field)) {
    mark = titan_codec_begin(L, state, key);
    titan_codec_put_string(L, state->buf, 34, field);
    titan_codec_end(L, state, mark);
    return;
  }
  titan_codec_encode_handoff(L, state, TITAN_CODEC_ENCODE_FIELD, owner,
      variant, index, number, path, depth, field);
}

/* decode_field for a `value` field: absent is nil; one length-delimited
 * TitanValue holding at most one scalar arm decodes natively, with the
 * reflective arm checks. Everything else uses the reflective field decoder
 * through the frame's one-field Message (`scratch`). */
static inline void titan_codec_get_value(lua_State *L, TitanCodecState *state,
    const TitanCodecField *field, int number, const uint8_t *data,
    size_t length, int depth, const char *owner, int variant, int index,
    ptrdiff_t scratch) {
  if (field->count == 0) {
    lua_pushnil(L);
    return;
  }
  if (field->count == 1 && field->wire == 2) {
    TitanCodecField arms[7];
    const uint8_t *slice = data + field->offset;
    uint32_t total = 0;
    uint32_t only = 0;
    titan_codec_parse(L, slice, field->length, arms, 7);
    for (uint32_t arm = 1; arm <= 7; arm++) {
      if (arms[arm - 1].count != 0) {
        total += arms[arm - 1].count;
        only = arm;
      }
    }
    if (total == 0) {
      lua_pushnil(L);
      return;
    }
    if (total == 1 && only <= 4) {
      const TitanCodecField *selected = &arms[only - 1];
      switch (only) {
        case 1:
          lua_pushboolean(L, titan_codec_get_boolean(L, selected));
          return;
        case 2:
          lua_pushinteger(L, titan_codec_get_integer(L, selected));
          return;
        case 3:
          lua_pushnumber(L, titan_codec_get_float(L, selected, slice));
          return;
        default: {
          TString *text = titan_codec_get_string(L, selected, slice);
          setsvalue2s(L, L->top.p, text);
          L->top.p++;
          luaC_checkGC(L);
          return;
        }
      }
    }
  }
  titan_codec_decode_field(L, state, owner, variant, index, number, field,
      data, length, depth, scratch);
}

/* A protobuf root, a transfer packet, or the reflective decoder's
 * structural branch for a nominal with a codec. Leaves one value pushed. */
static inline void titan_codec_decode_nominal(lua_State *L, TValue resources,
    TValue context, TValue handoff, TValue holder,
    const TitanTransferCodec *codec, TValue metatable, const void *data,
    size_t length, lua_Integer depth) {
  TitanCodecState state;
  TValue none = {0};
  setnilvalue(&none);
  titan_codec_state(&state, resources, context, none, handoff, holder, 0, NULL,
      -1);
  Udata *module = ttistable(&metatable)
      ? titan_codec_module(hvalue(&metatable)) : NULL;
  if (module == NULL) {
    titan_codec_raise(L, "protobuf: invalid codec handoff");
  }
  codec->decode(L, &state, module, (const uint8_t *)data, length, (int)depth);
}

/* ------------------------------------------------------------------------
 * Packed Titan Array, vetted builtin owned-C profile, and bulk C-array codecs.
 * Shared by compiler-generated nominal codecs and titan.protobuf.
 * ------------------------------------------------------------------------ */

#define TITAN_CODEC_ARRAY_DYNAMIC 0
#define TITAN_CODEC_ARRAY_BOOL 1
#define TITAN_CODEC_ARRAY_INT 2
#define TITAN_CODEC_ARRAY_FLOAT 3

#define TITAN_CODEC_CONST_MUTABLE 0
#define TITAN_CODEC_CONST_YES 1
#define TITAN_CODEC_CONST_MAYBE 2

#define TITAN_CODEC_WIRE_SINT64 1
#define TITAN_CODEC_WIRE_UINT64 2
#define TITAN_CODEC_WIRE_FLOAT32 3
#define TITAN_CODEC_WIRE_FLOAT64 4

#define TITAN_OWNED_MAX_HEADER 64u

TITAN_RUNTIME_FUNC void titan_array_metatables(lua_State *L, Table **mutable_out,
                                               Table **const_out);
TITAN_RUNTIME_FUNC void titan_array_cached_metatables(lua_State *L,
                                                      Table **mutable_out,
                                                      Table **const_out);
TITAN_RUNTIME_FUNC Table *titan_array_new_impl(lua_State *L, Table *metatable,
                                               lua_Unsigned capacity,
                                               const TValue *writer, int mutable,
                                               StkId result);

static inline size_t titan_codec_varint_size(uint64_t v) {
  if (v < (UINT64_C(1) << 7)) return 1;
  if (v < (UINT64_C(1) << 14)) return 2;
  if (v < (UINT64_C(1) << 21)) return 3;
  if (v < (UINT64_C(1) << 28)) return 4;
  if (v < (UINT64_C(1) << 35)) return 5;
  if (v < (UINT64_C(1) << 42)) return 6;
  if (v < (UINT64_C(1) << 49)) return 7;
  if (v < (UINT64_C(1) << 56)) return 8;
  if (v < (UINT64_C(1) << 63)) return 9;
  return 10;
}

static inline uint8_t *titan_codec_write_varint_unchecked(
    uint8_t *out, uint64_t remaining) {
  while (remaining >= 128u) {
    *out++ = (uint8_t)((remaining & 127u) | 128u);
    remaining >>= 7;
  }
  *out++ = (uint8_t)remaining;
  return out;
}

static inline void titan_codec_write_u32_le(uint8_t *out, uint32_t u) {
  out[0] = (uint8_t)(u);
  out[1] = (uint8_t)(u >> 8);
  out[2] = (uint8_t)(u >> 16);
  out[3] = (uint8_t)(u >> 24);
}

static inline void titan_codec_write_u64_le(uint8_t *out, uint64_t u) {
  out[0] = (uint8_t)(u);
  out[1] = (uint8_t)(u >> 8);
  out[2] = (uint8_t)(u >> 16);
  out[3] = (uint8_t)(u >> 24);
  out[4] = (uint8_t)(u >> 32);
  out[5] = (uint8_t)(u >> 40);
  out[6] = (uint8_t)(u >> 48);
  out[7] = (uint8_t)(u >> 56);
}

static inline uint32_t titan_codec_read_u32_le(const uint8_t *p) {
  return ((uint32_t)p[0]) |
         ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static inline uint64_t titan_codec_read_u64_le(const uint8_t *p) {
  return ((uint64_t)p[0]) |
         ((uint64_t)p[1] << 8) |
         ((uint64_t)p[2] << 16) |
         ((uint64_t)p[3] << 24) |
         ((uint64_t)p[4] << 32) |
         ((uint64_t)p[5] << 40) |
         ((uint64_t)p[6] << 48) |
         ((uint64_t)p[7] << 56);
}

static inline int titan_protobuf_buf_write_float32_raw(
    titan_protobuf_buffer *buf, double value) {
  if (!titan_protobuf_buf_reserve(buf, 4)) return 0;
  float f = (float)value;
  uint32_t u;
  memcpy(&u, &f, sizeof(u));
  titan_codec_write_u32_le(buf->data + buf->length, u);
  buf->length += 4;
  return 1;
}

static inline int titan_protobuf_buf_write_double_raw(
    titan_protobuf_buffer *buf, double value) {
  if (!titan_protobuf_buf_reserve(buf, 8)) return 0;
  uint64_t u;
  memcpy(&u, &value, sizeof(u));
  titan_codec_write_u64_le(buf->data + buf->length, u);
  buf->length += 8;
  return 1;
}

static inline size_t titan_codec_array_max_capacity(void) {
  size_t lim1 = (size_t)1u << (l_numbits(int) - 1);
  size_t lim2 = (size_t)(MAX_SIZET / (sizeof(Value) + 1));
  return lim1 < lim2 ? lim1 : lim2;
}

/* Scan a dense Titan Array backing Table for packed scalar eligibility.
 * Returns 1 if eligible (empty or hole-free matching array_kind) with
 * `*out_field` (0 if empty, else 3/4/5) and `*out_payload_len`, else 0. */
static inline int titan_codec_scan_packed_array(
    Table *backing, int array_kind, int *out_field, int *out_elem_kind,
    size_t *out_payload_len) {
  size_t len = (size_t)(*lenhint(backing));
  if (len == 0) {
    *out_field = 0;
    *out_elem_kind = 0;
    *out_payload_len = 0;
    return 1;
  }
  if (len >= (size_t)backing->asize) {
    return 0;
  }
  int ek = array_kind;
  int fnum = 3;
  if (array_kind == TITAN_CODEC_ARRAY_DYNAMIC) {
    lu_byte t1 = *getArrTag(backing, 1u);
    if (t1 == LUA_VFALSE || t1 == LUA_VTRUE) {
      ek = TITAN_CODEC_ARRAY_BOOL;
      fnum = 3;
    } else if (t1 == LUA_VNUMINT) {
      ek = TITAN_CODEC_ARRAY_INT;
      fnum = 4;
    } else if (t1 == LUA_VNUMFLT) {
      ek = TITAN_CODEC_ARRAY_FLOAT;
      fnum = 5;
    } else {
      return 0;
    }
  }
  if (ek == TITAN_CODEC_ARRAY_BOOL) {
    for (size_t i = 1; i <= len; i++) {
      lu_byte tag = *getArrTag(backing, (unsigned)i);
      if (tag != LUA_VFALSE && tag != LUA_VTRUE) {
        return 0;
      }
    }
    *out_field = fnum;
    *out_elem_kind = ek;
    *out_payload_len = len;
    return 1;
  }
  if (ek == TITAN_CODEC_ARRAY_INT) {
    size_t total = 0;
    for (size_t i = 1; i <= len; i++) {
      lu_byte tag = *getArrTag(backing, (unsigned)i);
      if (tag != LUA_VNUMINT) {
        return 0;
      }
      uint64_t zz = (uint64_t)titan_codec_zigzag(getArrVal(backing, (unsigned)i)->i);
      size_t sz = titan_codec_varint_size(zz);
      if (total <= 2147483647u) {
        total += sz;
      }
    }
    *out_field = fnum;
    *out_elem_kind = ek;
    *out_payload_len = total;
    return 1;
  }
  if (ek == TITAN_CODEC_ARRAY_FLOAT) {
    int strict_float = (array_kind == TITAN_CODEC_ARRAY_DYNAMIC);
    for (size_t i = 1; i <= len; i++) {
      lu_byte tag = *getArrTag(backing, (unsigned)i);
      if (strict_float) {
        if (tag != LUA_VNUMFLT) {
          return 0;
        }
      } else {
        if (tag != LUA_VNUMFLT && tag != LUA_VNUMINT) {
          return 0;
        }
      }
    }
    *out_field = fnum;
    *out_elem_kind = ek;
    *out_payload_len = (len > 2147483647u / 8u) ? (size_t)2147483648ULL : (len * 8u);
    return 1;
  }
  return 0;
}

static inline uint8_t *titan_codec_write_packed_array_body_unchecked(
    uint8_t *out, Table *backing, int is_const, int field_num, int elem_kind,
    size_t payload_len) {
  size_t len = (size_t)(*lenhint(backing));
  if (len > 0) {
    *out++ = (uint8_t)((field_num << 3) | 2);
    out = titan_codec_write_varint_unchecked(out, (uint64_t)payload_len);
    if (elem_kind == TITAN_CODEC_ARRAY_BOOL) {
      for (size_t i = 1; i <= len; i++) {
        *out++ = (*getArrTag(backing, (unsigned)i) == LUA_VTRUE) ? 1u : 0u;
      }
    } else if (elem_kind == TITAN_CODEC_ARRAY_INT) {
      for (size_t i = 1; i <= len; i++) {
        uint64_t zz = (uint64_t)titan_codec_zigzag(
            getArrVal(backing, (unsigned)i)->i);
        out = titan_codec_write_varint_unchecked(out, zz);
      }
    } else {
      for (size_t i = 1; i <= len; i++) {
        lu_byte tag = *getArrTag(backing, (unsigned)i);
        double d = (tag == LUA_VNUMFLT)
            ? getArrVal(backing, (unsigned)i)->n
            : (double)getArrVal(backing, (unsigned)i)->i;
        uint64_t u;
        memcpy(&u, &d, sizeof(u));
        titan_codec_write_u64_le(out, u);
        out += 8;
      }
    }
  }
  *out++ = 16u;
  *out++ = is_const ? 1u : 0u;
  return out;
}

/* Emit packed array message body (without outer field key/len) from a proxy
 * TValue. Returns 1 if emitted, 0 if caller should run legacy slot loop. */
static inline int titan_codec_try_put_packed_array_value(
    lua_State *L, titan_protobuf_buffer *buf, TValue candidate,
    int array_kind, int depth, int trusted_buf) {
  if (!ttisfulluserdata(&candidate)) {
    return 0;
  }
  Udata *u = uvalue(&candidate);
  Table *mt = u->metatable;
  if (mt == NULL) {
    return 0;
  }
  TValue bkey, bval;
  setpvalue(&bkey, TITAN_BRAND);
  if (tagisempty(luaH_get(mt, &bkey, &bval)) || !ttisinteger(&bval)) {
    return 0;
  }
  lua_Integer brand = ivalue(&bval);
  int is_const;
  if (brand == TITAN_ARRAY) {
    is_const = 0;
  } else if (brand == TITAN_CONST_ARRAY) {
    is_const = 1;
  } else {
    return 0;
  }
  Table *backing = hvalue(&u->uv[0].uv);
  int field_num = 0, elem_kind = 0;
  size_t payload_len = 0;
  if (!titan_codec_scan_packed_array(backing, array_kind, &field_num,
                                     &elem_kind, &payload_len)) {
    return 0;
  }
  size_t len = (size_t)(*lenhint(backing));
  if (len > 0) {
    titan_codec_depth(L, depth + 1);
    if (payload_len > 2147483647u) {
      titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
    }
  }
  size_t body_len = (len > 0 ? (1u + titan_codec_varint_size(payload_len) + payload_len) : 0u) + 2u;
  if (body_len > 2147483647u) {
    titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
  }
  int custom_grow = !trusted_buf;
  int ran_custom_grow = 0;
  if (buf->capacity < buf->length || body_len > buf->capacity - buf->length) {
    if (custom_grow) {
      /* Keep the Array proxy (and its backing Table) rooted across any
       * arbitrary synchronous grow callback that may replace the field and
       * invoke GC. */
      titan_codec_reserve(L, 1);
      setuvalue(L, s2v(L->top.p), u);
      L->top.p++;
      ran_custom_grow = 1;
    }
    if (!titan_protobuf_buf_reserve(buf, body_len) ||
        buf->capacity < buf->length || body_len > buf->capacity - buf->length) {
      if (ran_custom_grow) L->top.p--;
      titan_codec_raise(L, "protobuf: out of memory");
    }
  }
  if (ran_custom_grow) {
    backing = hvalue(&u->uv[0].uv);
    /* A caller-supplied grow callback ran synchronously; re-scan before any
     * unchecked write, falling back to checked slot-1 if mutated past fit. */
    if (!titan_codec_scan_packed_array(backing, array_kind, &field_num,
                                       &elem_kind, &payload_len)) {
      L->top.p--;
      return 0;
    }
    len = (size_t)(*lenhint(backing));
    if (len > 0) {
      titan_codec_depth(L, depth + 1);
      if (payload_len > 2147483647u) {
        L->top.p--;
        titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
      }
    }
    body_len = (len > 0 ? (1u + titan_codec_varint_size(payload_len) + payload_len) : 0u) + 2u;
    if (body_len > 2147483647u) {
      L->top.p--;
      titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
    }
    if (body_len > buf->capacity - buf->length) {
      L->top.p--;
      return 0;
    }
  }
  uint8_t *out = titan_codec_write_packed_array_body_unchecked(
      buf->data + buf->length, backing, is_const, field_num, elem_kind,
      payload_len);
  buf->length = (size_t)(out - buf->data);
  if (ran_custom_grow) {
    L->top.p--;
  }
  return 1;
}

/* Emit a complete nested field for a generated-codec Type.Array field.
 * Leaves state->buf untouched and returns 0 when fallback to handoff is needed.
 * Generated codecs are entered only after titan.protobuf confirms a trusted
 * non-reentrant buffer (fixed grow == NULL or canonical heap grower). */
static inline int titan_codec_try_put_packed_array_field(
    lua_State *L, TitanCodecState *state, Table *backing, int is_const,
    int array_kind, int number, int depth) {
  titan_protobuf_buffer *buf = state->buf;
  int field_num = 0, elem_kind = 0;
  size_t payload_len = 0;
  if (!titan_codec_scan_packed_array(backing, array_kind, &field_num,
                                     &elem_kind, &payload_len)) {
    return 0;
  }
  int resolved_const = is_const;
  if (resolved_const < 0) {
    Table *mut_mt = NULL;
    Table *const_mt = NULL;
    titan_array_cached_metatables(L, &mut_mt, &const_mt);
    Udata *proxy = gco2u(getArrVal(backing, 0)->gc);
    resolved_const = (proxy->metatable == const_mt) ? 1 : 0;
  }
  size_t len = (size_t)(*lenhint(backing));
  if (len > 0) {
    titan_codec_depth(L, depth + 1);
    if (payload_len > 2147483647u) {
      titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
    }
  }
  size_t body_len = (len > 0 ? (1u + titan_codec_varint_size(payload_len) + payload_len) : 0u) + 2u;
  if (body_len > 2147483647u) {
    titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
  }
  uint64_t key_bits = (uint64_t)number * 8u + 2u;
  size_t total = titan_codec_varint_size(key_bits) +
                 titan_codec_varint_size(body_len) + body_len;
  if (buf->capacity < buf->length || total > buf->capacity - buf->length) {
    if (!titan_protobuf_buf_reserve(buf, total) ||
        buf->capacity < buf->length || total > buf->capacity - buf->length) {
      titan_codec_raise(L, "protobuf: out of memory");
    }
  }
  uint8_t *out = buf->data + buf->length;
  out = titan_codec_write_varint_unchecked(out, key_bits);
  out = titan_codec_write_varint_unchecked(out, (uint64_t)body_len);
  out = titan_codec_write_packed_array_body_unchecked(
      out, backing, resolved_const, field_num, elem_kind, payload_len);
  buf->length = (size_t)(out - buf->data);
  return 1;
}

/* Fast bulk decode of a packed or empty Titan Array message.
 * On success, leaves the backing Table anchored at L->top.p - 1 and returns it.
 * On fallback (field 1 items, multiple packed fields, unpacked wire), leaves
 * L->top.p unchanged and returns NULL. */
static inline Table *titan_codec_try_get_packed_array(
    lua_State *L, const uint8_t *data, size_t length, int array_kind,
    int constness, Table *mut_mt, Table *const_mt, const TValue *writer,
    int depth) {
  size_t position = 0;
  int packed_count = 0;
  uint32_t packed_num = 0;
  size_t packed_off = 0;
  size_t packed_len = 0;
  int is_const = 0;
  int bad_const_wire = 0;
  int bad_const_bool = 0;
  while (position < length) {
    uint32_t number;
    uint32_t wire;
    TitanCodecField entry;
    titan_codec_key(L, data, length, &position, &number, &wire);
    titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
    if (number == 1) {
      return NULL;
    } else if (number == 2) {
      if (wire != 0) {
        bad_const_wire = 1;
      } else if (entry.bits > 1) {
        bad_const_bool = 1;
      } else {
        is_const = (int)entry.bits;
      }
    } else if ((array_kind == TITAN_CODEC_ARRAY_DYNAMIC &&
                (number == 3 || number == 4 || number == 5)) ||
               (array_kind >= TITAN_CODEC_ARRAY_BOOL && number == 3)) {
      if (packed_count > 0 || wire != 2) {
        return NULL;
      }
      packed_count = 1;
      packed_num = number;
      packed_off = entry.offset;
      packed_len = entry.length;
    }
  }
  if (bad_const_wire || bad_const_bool) {
    return NULL;
  }
  size_t count = 0;
  int elem_kind = array_kind;
  int bool_fast = 1;
  const uint8_t *slice = data + packed_off;
  if (packed_count == 1 && packed_len > 0) {
    titan_codec_depth(L, depth + 1);
    if (array_kind == TITAN_CODEC_ARRAY_DYNAMIC) {
      elem_kind = (packed_num == 3) ? TITAN_CODEC_ARRAY_BOOL
                : (packed_num == 4) ? TITAN_CODEC_ARRAY_INT
                                    : TITAN_CODEC_ARRAY_FLOAT;
    }
    if (elem_kind == TITAN_CODEC_ARRAY_BOOL) {
      for (size_t i = 0; i < packed_len; i++) {
        if (slice[i] > 1u) {
          bool_fast = 0;
          break;
        }
      }
      if (bool_fast) {
        count = packed_len;
      } else {
        size_t pos = 0;
        while (pos < packed_len) {
          uint64_t b = titan_codec_varint(L, slice, packed_len, &pos);
          if (b > 1u) {
            return NULL;
          }
          count++;
        }
      }
    } else if (elem_kind == TITAN_CODEC_ARRAY_INT) {
      size_t pos = 0;
      while (pos < packed_len) {
        (void)titan_codec_varint(L, slice, packed_len, &pos);
        count++;
      }
    } else {
      if (packed_len % 8u != 0) {
        return NULL;
      }
      count = packed_len / 8u;
    }
  }
  if (count > titan_codec_array_max_capacity()) {
    titan_codec_raise(L, "protobuf: array exceeds capacity");
  }
  int want_const = (constness == TITAN_CODEC_CONST_YES) ||
                   (constness == TITAN_CODEC_CONST_MAYBE && is_const);
  titan_codec_reserve(L, 2);
  StkId anchor = L->top.p++;
  setnilvalue(s2v(anchor));
  Table *backing = titan_array_new_impl(
      L, want_const ? const_mt : mut_mt, (lua_Unsigned)count,
      want_const ? NULL : writer, want_const ? 0 : 1, anchor);
  if (count > 0) {
    if (elem_kind == TITAN_CODEC_ARRAY_BOOL) {
      if (bool_fast) {
        for (size_t i = 0; i < count; i++) {
          *getArrTag(backing, (unsigned)(i + 1u)) =
              slice[i] ? LUA_VTRUE : LUA_VFALSE;
        }
      } else {
        size_t pos = 0;
        for (size_t i = 0; i < count; i++) {
          uint64_t b = titan_codec_varint(L, slice, packed_len, &pos);
          *getArrTag(backing, (unsigned)(i + 1u)) =
              b ? LUA_VTRUE : LUA_VFALSE;
        }
      }
    } else if (elem_kind == TITAN_CODEC_ARRAY_INT) {
      size_t pos = 0;
      for (size_t i = 0; i < count; i++) {
        uint64_t b = titan_codec_varint(L, slice, packed_len, &pos);
        *getArrTag(backing, (unsigned)(i + 1u)) = LUA_VNUMINT;
        getArrVal(backing, (unsigned)(i + 1u))->i = titan_codec_unzigzag(b);
      }
    } else {
      for (size_t i = 0; i < count; i++) {
        *getArrTag(backing, (unsigned)(i + 1u)) = LUA_VNUMFLT;
        getArrVal(backing, (unsigned)(i + 1u))->n =
            titan_protobuf_read_double(slice, i * 8u);
      }
    }
    *lenhint(backing) = cast_uint(count);
  }
  return backing;
}

static inline int titan_codec_try_get_packed_array_value(
    lua_State *L, const uint8_t *data, size_t length, int array_kind,
    int constness, TValue writer_array, int depth, TValue *out) {
  Table *mut_mt = NULL;
  Table *const_mt = NULL;
  titan_array_metatables(L, &mut_mt, &const_mt);
  const TValue *writer = NULL;
  if (constness != TITAN_CODEC_CONST_YES) {
    if (!ttisfulluserdata(&writer_array)) {
      return 0;
    }
    writer = &uvalue(&writer_array)->uv[1].uv;
  }
  Table *backing = titan_codec_try_get_packed_array(
      L, data, length, array_kind, constness, mut_mt, const_mt, writer, depth);
  if (backing == NULL) {
    return 0;
  }
  Udata *proxy = gco2u(getArrVal(backing, 0)->gc);
  setuvalue(L, out, proxy);
  L->top.p--;
  return 1;
}

static inline lua_Integer titan_codec_validate_packed_bools(
    lua_State *L, const uint8_t *data, size_t length) {
  size_t pos = 0;
  lua_Integer count = 0;
  while (pos < length) {
    uint64_t b = titan_codec_varint(L, data, length, &pos);
    if (b > 1u) {
      titan_codec_raise(L, "protobuf: invalid boolean");
    }
    count++;
  }
  return count;
}

static inline lua_Integer titan_codec_validate_packed_varints(
    lua_State *L, const uint8_t *data, size_t length) {
  size_t pos = 0;
  lua_Integer count = 0;
  while (pos < length) {
    (void)titan_codec_varint(L, data, length, &pos);
    count++;
  }
  return count;
}

/* ------------------------------------------------------------------------
 * Closed 14-entry vetted builtin owned-C profile & non-inserting registry probe.
 * ------------------------------------------------------------------------ */

typedef struct TitanOwnedBuiltin {
  const char *surface;
  const char *spelling;
  const char *registry_key;
  size_t elem_size;
  int is_float;
  int is_bool;
  int is_signed;
  int rank;
  int wire_family;
} TitanOwnedBuiltin;

static inline const TitanOwnedBuiltin *titan_owned_find_builtin(
    const char *name, size_t len) {
  static const TitanOwnedBuiltin builtins[14] = {
    { "bool", "_Bool", "Titan owned C owned bool[] metatable",
      sizeof(_Bool), 0, 1, 0, 0, TITAN_CODEC_WIRE_UINT64 },
    { "char", "char", "Titan owned C owned char[] metatable",
      sizeof(char), 0, 0, ((char)-1 < 0) ? 1 : 0, 1, TITAN_CODEC_WIRE_SINT64 },
    { "signed char", "signed char", "Titan owned C owned signed char[] metatable",
      sizeof(signed char), 0, 0, 1, 1, TITAN_CODEC_WIRE_SINT64 },
    { "unsigned char", "unsigned char", "Titan owned C owned unsigned char[] metatable",
      sizeof(unsigned char), 0, 0, 0, 1, TITAN_CODEC_WIRE_UINT64 },
    { "short", "short", "Titan owned C owned short[] metatable",
      sizeof(short), 0, 0, 1, 2, TITAN_CODEC_WIRE_SINT64 },
    { "unsigned short", "unsigned short", "Titan owned C owned unsigned short[] metatable",
      sizeof(unsigned short), 0, 0, 0, 2, TITAN_CODEC_WIRE_UINT64 },
    { "int", "int", "Titan owned C owned int[] metatable",
      sizeof(int), 0, 0, 1, 3, TITAN_CODEC_WIRE_SINT64 },
    { "unsigned int", "unsigned int", "Titan owned C owned unsigned int[] metatable",
      sizeof(unsigned int), 0, 0, 0, 3, TITAN_CODEC_WIRE_UINT64 },
    { "long", "long", "Titan owned C owned long[] metatable",
      sizeof(long), 0, 0, 1, 4, TITAN_CODEC_WIRE_SINT64 },
    { "unsigned long", "unsigned long", "Titan owned C owned unsigned long[] metatable",
      sizeof(unsigned long), 0, 0, 0, 4, TITAN_CODEC_WIRE_UINT64 },
    { "long long", "long long", "Titan owned C owned long long[] metatable",
      sizeof(long long), 0, 0, 1, 5, TITAN_CODEC_WIRE_SINT64 },
    { "unsigned long long", "unsigned long long", "Titan owned C owned unsigned long long[] metatable",
      sizeof(unsigned long long), 0, 0, 0, 5, TITAN_CODEC_WIRE_UINT64 },
    { "float", "float", "Titan owned C owned float[] metatable",
      sizeof(float), 1, 0, 1, 0, TITAN_CODEC_WIRE_FLOAT32 },
    { "double", "double", "Titan owned C owned double[] metatable",
      sizeof(double), 1, 0, 1, 0, TITAN_CODEC_WIRE_FLOAT64 }
  };
  if (name == NULL || len == 0 || len > 20) {
    return NULL;
  }
  for (size_t i = 0; i < 14u; i++) {
    if (strlen(builtins[i].surface) == len &&
        memcmp(builtins[i].surface, name, len) == 0) {
      return &builtins[i];
    }
  }
  return NULL;
}

/* Pure non-inserting lookup in LUA_REGISTRYINDEX. Never mutates the registry. */
static inline Table *titan_registry_lookup_owned_mt(
    lua_State *L, const char *key, size_t key_len) {
  if (key == NULL || key_len == 0 || !ttistable(&G(L)->l_registry)) {
    return NULL;
  }
  TString *ts = luaS_newlstr(L, key, key_len);
  TValue slot;
  lu_byte tag = luaH_getstr(hvalue(&G(L)->l_registry), ts, &slot);
  if (tagisempty(tag) || !ttistable(&slot)) {
    return NULL;
  }
  Table *mt = hvalue(&slot);
  TValue bkey, bval;
  setpvalue(&bkey, TITAN_BRAND);
  if (tagisempty(luaH_get(mt, &bkey, &bval)) ||
      !ttisinteger(&bval) || ivalue(&bval) != TITAN_OWNED) {
    return NULL;
  }
  return mt;
}

/* Resolve a vetted builtin owned C array metatable with one contract:
 * - Always verify any existing registry entry (non-table, wrong brand,
 *   disagreeing TITAN_MT_TYPE, or missing/wrong TITAN_MT_PAYLOAD raises).
 * - When absent: return NULL with zero registry insertions if
 *   !create_if_missing; otherwise publish and return the metatable. */
static inline Table *titan_owned_builtin_metatable(
    lua_State *L, const TitanOwnedBuiltin *b, int create_if_missing) {
#ifdef TITAN_BUILD_ABI3
  /* Closed names from titan_owned_find_builtin are the portable data, not
   * Lua expressions or image-dependent pointers into a header's copy. */
  const char *tag_buf = b->surface;
  size_t tag_len = strlen(tag_buf);
#else
  char tag_buf[96];
  int n;
  if (b->is_float) {
    n = snprintf(tag_buf, sizeof(tag_buf), "COwned(CFloat(\"%s\"),true)",
                 b->spelling);
  } else {
    unsigned bits = (unsigned)(b->elem_size * (size_t)CHAR_BIT);
    n = snprintf(tag_buf, sizeof(tag_buf),
                 "COwned(CInteger(\"%s\",%s,%d,%u),true)",
                 b->spelling, b->is_signed ? "true" : "false", b->rank, bits);
  }
  if (n <= 0 || (size_t)n >= sizeof(tag_buf)) {
    titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
  }
  size_t tag_len = (size_t)n;
#endif
  size_t key_len = strlen(b->registry_key);
  if (!ttistable(&G(L)->l_registry)) {
    titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
  }
  TString *ts = luaS_newlstr(L, b->registry_key, key_len);
  TValue slot;
  lu_byte tag = luaH_getstr(hvalue(&G(L)->l_registry), ts, &slot);
  if (!tagisempty(tag)) {
    if (!ttistable(&slot)) {
      titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
    }
    Table *mt = hvalue(&slot);
    TValue k, v;
    setpvalue(&k, TITAN_BRAND);
    if (tagisempty(luaH_get(mt, &k, &v)) || !ttisinteger(&v) ||
        ivalue(&v) != TITAN_OWNED) {
      titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
    }
    setpvalue(&k, TITAN_MT_TYPE);
    if (tagisempty(luaH_get(mt, &k, &v)) || !ttisstring(&v) ||
        tsslen(tsvalue(&v)) != tag_len ||
        memcmp(getstr(tsvalue(&v)), tag_buf, tag_len) != 0) {
      titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
    }
    setpvalue(&k, TITAN_MT_PAYLOAD);
    if (tagisempty(luaH_get(mt, &k, &v)) || !ttisinteger(&v) ||
        ivalue(&v) != (lua_Integer)b->elem_size) {
      titan_codec_raise(L, "invalid Titan owned C metatable registry entry");
    }
    return mt;
  }
  if (!create_if_missing) {
    return NULL;
  }
  titan_codec_reserve(L, 4);
  lua_newtable(L);
  lua_pushinteger(L, TITAN_OWNED);
  lua_rawsetp(L, -2, TITAN_BRAND);
  lua_pushlstring(L, b->registry_key, key_len);
  lua_setfield(L, -2, "__name");
  lua_pushlstring(L, tag_buf, tag_len);
  lua_rawsetp(L, -2, TITAN_MT_TYPE);
  lua_pushinteger(L, (lua_Integer)b->elem_size);
  lua_rawsetp(L, -2, TITAN_MT_PAYLOAD);
  lua_pushliteral(L, "__metatable");
  lua_pushlstring(L, b->registry_key, key_len);
  lua_settable(L, -3);
  Table *mt = hvalue(s2v(L->top.p - 1));
  lua_setfield(L, LUA_REGISTRYINDEX, b->registry_key);
  return mt;
}

static inline Table *titan_owned_udata_metatable(TValue candidate) {
  if (!ttisfulluserdata(&candidate)) {
    return NULL;
  }
  Table *mt = uvalue(&candidate)->metatable;
  if (mt == NULL) {
    return NULL;
  }
  TValue k, v;
  setpvalue(&k, TITAN_BRAND);
  if (tagisempty(luaH_get(mt, &k, &v)) || !ttisinteger(&v) ||
      ivalue(&v) != TITAN_OWNED) {
    return NULL;
  }
  return mt;
}

#ifdef TITAN_BUILD_ABI3
static inline const char *titan_owned_mt_module_name(lua_State *L, Table *mt) {
  TitanReflectView view;
  return titan_reflect_owned(L, mt, &view) && view.module ?
    titan_transfer_manifest(L, view.module)->name : NULL;
}
#else
static inline const char *titan_owned_mt_module_name(Table *mt) {
  Udata *module = titan_codec_module(mt);
  if (module == NULL || module->len < sizeof(TitanModuleData)) {
    return NULL;
  }
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
  if (data->symbols == NULL) {
    return NULL;
  }
  const TitanTransferModule *manifest = (const TitanTransferModule *)
      data->symbols(TITAN_TRANSFER_MANIFEST_SYMBOL);
  return manifest != NULL ? manifest->name : NULL;
}

#endif
static inline lua_Integer titan_owned_mt_elem_size(Table *mt) {
  if (mt == NULL) return 0;
  TValue k, v;
  setpvalue(&k, TITAN_MT_PAYLOAD);
  if (tagisempty(luaH_get(mt, &k, &v)) || !ttisinteger(&v)) {
    return 0;
  }
  lua_Integer sz = ivalue(&v);
  return sz > 0 ? sz : 0;
}

static inline int titan_owned_udata_info(
    TValue candidate, const uint8_t **out_data, size_t *out_count,
    size_t *out_byte_len) {
  if (!ttisfulluserdata(&candidate)) {
    return 0;
  }
  Udata *u = uvalue(&candidate);
  if (u->nuvalue < 1 || !ttisinteger(&u->uv[0].uv)) {
    return 0;
  }
  lua_Integer cnt = ivalue(&u->uv[0].uv);
  if (cnt < 0) {
    return 0;
  }
#ifdef TITAN_BUILD_ABI3
  lua_Integer width = titan_owned_mt_elem_size(titan_owned_udata_metatable(candidate));
  if (u->nuvalue != 1 || width <= 0 || (uint64_t)width > SIZE_MAX ||
      (uint64_t)cnt > u->len / (size_t)width || (size_t)cnt * (size_t)width != u->len)
    return 0;
#endif
  *out_data = (const uint8_t *)getudatamem(u);
  *out_count = (size_t)cnt;
  *out_byte_len = u->len;
  return 1;
}

/* Verified C scalar layout profile binding wire category and element extent
 * as one unit at the C boundary (checked before every C storage read/write). */
typedef struct TitanCodecCProfile {
  int wire_family;
  int is_signed;
  int is_bool;
  int bits;
  size_t elem_size;
} TitanCodecCProfile;

static inline void titan_codec_check_c_profile(
    lua_State *L, const TitanCodecCProfile *p) {
  if (p == NULL) {
    titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
  }
  if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32) {
    if (p->is_bool || p->elem_size != 4u || p->bits != 32) {
      titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
    }
    return;
  }
  if (p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
    if (p->is_bool || p->elem_size != 8u || p->bits != 64) {
      titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
    }
    return;
  }
  if (p->wire_family != TITAN_CODEC_WIRE_SINT64 &&
      p->wire_family != TITAN_CODEC_WIRE_UINT64) {
    titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
  }
  if (p->is_bool) {
    if (p->elem_size != sizeof(_Bool) ||
        (p->bits != 1 && p->bits != (int)(sizeof(_Bool) * (size_t)CHAR_BIT))) {
      titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
    }
    return;
  }
  if ((p->elem_size != 1u && p->elem_size != 2u &&
       p->elem_size != 4u && p->elem_size != 8u) ||
      p->bits < 1 || p->bits > 64 ||
      (size_t)p->bits != p->elem_size * (size_t)CHAR_BIT) {
    titan_codec_raise(L, "protobuf: incompatible owned foreign array type");
  }
}

static inline uint64_t titan_codec_read_uint(const uint8_t *src, size_t sz) {
  if (sz == 1u) { uint8_t x; memcpy(&x, src, 1); return x; }
  if (sz == 2u) { uint16_t x; memcpy(&x, src, 2); return x; }
  if (sz == 4u) { uint32_t x; memcpy(&x, src, 4); return x; }
  uint64_t x; memcpy(&x, src, 8); return x;
}

static inline int64_t titan_codec_read_sint(const uint8_t *src, size_t sz) {
  if (sz == 1u) { int8_t x; memcpy(&x, src, 1); return x; }
  if (sz == 2u) { int16_t x; memcpy(&x, src, 2); return x; }
  if (sz == 4u) { int32_t x; memcpy(&x, src, 4); return x; }
  int64_t x; memcpy(&x, src, 8); return x;
}

static inline void titan_codec_store_sint(uint8_t *dst, int64_t val, size_t sz) {
  if (sz == 1u) { int8_t x = (int8_t)val; memcpy(dst, &x, 1); }
  else if (sz == 2u) { int16_t x = (int16_t)val; memcpy(dst, &x, 2); }
  else if (sz == 4u) { int32_t x = (int32_t)val; memcpy(dst, &x, 4); }
  else { memcpy(dst, &val, 8); }
}

static inline void titan_codec_store_uint(uint8_t *dst, uint64_t val, size_t sz) {
  if (sz == 1u) { uint8_t x = (uint8_t)val; memcpy(dst, &x, 1); }
  else if (sz == 2u) { uint16_t x = (uint16_t)val; memcpy(dst, &x, 2); }
  else if (sz == 4u) { uint32_t x = (uint32_t)val; memcpy(dst, &x, 4); }
  else { memcpy(dst, &val, 8); }
}

/* Read one C integer from unaligned memory, returning its raw bits as either
 * ZigZag-encoded sint64 (wire_family == 1) or unsigned uint64 (wire_family == 2). */
static inline uint64_t titan_codec_load_c_int_wire(
    lua_State *L, const uint8_t *src, const TitanCodecCProfile *p) {
  if (p->is_bool) {
    uint64_t bv = titan_codec_read_uint(src, p->elem_size);
    if (bv > 1u) {
      titan_codec_raise(L, "protobuf: foreign boolean out of range");
    }
    return p->wire_family == TITAN_CODEC_WIRE_SINT64
        ? (uint64_t)titan_codec_zigzag((lua_Integer)bv) : bv;
  }
  if (p->is_signed) {
    int64_t sv = titan_codec_read_sint(src, p->elem_size);
    if (p->wire_family == TITAN_CODEC_WIRE_SINT64) {
      return (uint64_t)titan_codec_zigzag((lua_Integer)sv);
    }
    if (sv < 0) {
      titan_codec_raise(L, "protobuf: unsigned integer out of range");
    }
    return (uint64_t)sv;
  }
  uint64_t uv = titan_codec_read_uint(src, p->elem_size);
  if (p->wire_family == TITAN_CODEC_WIRE_SINT64) {
    if (uv > (uint64_t)INT64_MAX) {
      titan_codec_raise(L, "protobuf: signed integer out of range");
    }
    return (uint64_t)titan_codec_zigzag((lua_Integer)(int64_t)uv);
  }
  return uv;
}

/* Mathematical signedness range check (including 64-bit cross-signedness and
 * _Bool) and strict-aliasing-safe store into destination C storage. */
static inline void titan_codec_check_and_store_c_int(
    lua_State *L, uint8_t *dst, uint64_t raw_bits, const TitanCodecCProfile *p) {
  if (p->wire_family == TITAN_CODEC_WIRE_SINT64) {
    int64_t val = (int64_t)titan_codec_unzigzag(raw_bits);
    if (p->is_bool) {
      if (val != 0 && val != 1) {
        titan_codec_raise(L, "protobuf: foreign boolean out of range");
      }
      if (dst != NULL) { _Bool b = (val != 0); memcpy(dst, &b, sizeof(_Bool)); }
      return;
    }
    if (p->is_signed) {
      if (p->bits < 64) {
        int64_t max_v = (INT64_C(1) << (p->bits - 1)) - 1;
        if (val < -max_v - 1 || val > max_v) {
          titan_codec_raise(L, "protobuf: signed integer out of range");
        }
      }
      if (dst != NULL) titan_codec_store_sint(dst, val, p->elem_size);
    } else {
      if (val < 0 || (p->bits < 64 && (uint64_t)val > (UINT64_C(1) << p->bits) - 1u)) {
        titan_codec_raise(L, "protobuf: unsigned integer out of range");
      }
      if (dst != NULL) titan_codec_store_uint(dst, (uint64_t)val, p->elem_size);
    }
  } else {
    uint64_t uval = raw_bits;
    if (p->is_bool) {
      if (uval > 1u) {
        titan_codec_raise(L, "protobuf: foreign boolean out of range");
      }
      if (dst != NULL) { _Bool b = (uval != 0); memcpy(dst, &b, sizeof(_Bool)); }
      return;
    }
    if (p->is_signed) {
      uint64_t max_s = (p->bits == 64)
          ? (uint64_t)INT64_MAX
          : ((UINT64_C(1) << (p->bits - 1)) - 1u);
      if (uval > max_s) {
        titan_codec_raise(L, "protobuf: signed integer out of range");
      }
      if (dst != NULL) titan_codec_store_sint(dst, (int64_t)uval, p->elem_size);
    } else {
      if (p->bits < 64 && uval > (UINT64_C(1) << p->bits) - 1u) {
        titan_codec_raise(L, "protobuf: unsigned integer out of range");
      }
      if (dst != NULL) titan_codec_store_uint(dst, uval, p->elem_size);
    }
  }
}

static inline lua_Integer titan_codec_validate_packed_c_ints(
    lua_State *L, const uint8_t *data, size_t length,
    const TitanCodecCProfile *p) {
  titan_codec_check_c_profile(L, p);
  size_t pos = 0;
  lua_Integer count = 0;
  while (pos < length) {
    uint64_t bits = titan_codec_varint(L, data, length, &pos);
    titan_codec_check_and_store_c_int(L, NULL, bits, p);
    count++;
  }
  return count;
}

/* Append packed C primitive array elements under `field_number` (1 for owned T[],
 * 3 for fixed foreign T[N]). Checks profile, depth + 1 iff count >= 1, and
 * protects against caller-supplied synchronous `buf->grow` mutations. */
static inline void titan_codec_put_owned_c_data(
    lua_State *L, titan_protobuf_buffer *buf, const uint8_t *src, size_t count,
    const TitanCodecCProfile *p, int field_number, int depth, int trusted_buf) {
  titan_codec_check_c_profile(L, p);
  if (count == 0) {
    return;
  }
  titan_codec_depth(L, depth + 1);
  uint64_t key = (uint64_t)field_number * 8u + 2u;
  if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32 ||
      p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
    size_t step = p->elem_size;
    if (count > 2147483647u / step) {
      titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
    }
    size_t payload = count * step;
    size_t total = titan_codec_varint_size(key) +
                   titan_codec_varint_size(payload) + payload;
    if (buf->capacity < buf->length || total > buf->capacity - buf->length) {
      if (!titan_protobuf_buf_reserve(buf, total) ||
          buf->capacity < buf->length || total > buf->capacity - buf->length) {
        titan_codec_raise(L, "protobuf: out of memory");
      }
    }
    uint8_t *out = buf->data + buf->length;
    out = titan_codec_write_varint_unchecked(out, key);
    out = titan_codec_write_varint_unchecked(out, (uint64_t)payload);
    if (step == 4u) {
      for (size_t i = 0; i < count; i++) {
        float f; uint32_t u;
        memcpy(&f, src + i * 4u, 4); memcpy(&u, &f, 4);
        titan_codec_write_u32_le(out, u);
        out += 4;
      }
    } else {
      for (size_t i = 0; i < count; i++) {
        double d; uint64_t u;
        memcpy(&d, src + i * 8u, 8); memcpy(&u, &d, 8);
        titan_codec_write_u64_le(out, u);
        out += 8;
      }
    }
    buf->length = (size_t)(out - buf->data);
    return;
  }
  size_t payload = 0;
  for (size_t i = 0; i < count; i++) {
    uint64_t w = titan_codec_load_c_int_wire(L, src + i * p->elem_size, p);
    size_t sz = titan_codec_varint_size(w);
    if (payload > 2147483647u - sz) {
      titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
    }
    payload += sz;
  }
  size_t total = titan_codec_varint_size(key) +
                 titan_codec_varint_size(payload) + payload;
  int ran_custom_grow = 0;
  if (buf->capacity < buf->length || total > buf->capacity - buf->length) {
    ran_custom_grow = !trusted_buf;
    if (!titan_protobuf_buf_reserve(buf, total) ||
        buf->capacity < buf->length || total > buf->capacity - buf->length) {
      titan_codec_raise(L, "protobuf: out of memory");
    }
  }
  if (ran_custom_grow) {
    /* Re-measure after caller-supplied grow callback; fall back to checked
     * nested varint appends if callback grew varint lengths beyond fit. */
    payload = 0;
    for (size_t i = 0; i < count; i++) {
      uint64_t w = titan_codec_load_c_int_wire(L, src + i * p->elem_size, p);
      size_t sz = titan_codec_varint_size(w);
      if (payload > 2147483647u - sz) {
        titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
      }
      payload += sz;
    }
    total = titan_codec_varint_size(key) +
            titan_codec_varint_size(payload) + payload;
    if (total > buf->capacity - buf->length) {
      int64_t mark = titan_protobuf_buf_begin_nested(buf, (int64_t)key);
      if (mark < 0) titan_codec_raise(L, "protobuf: out of memory");
      for (size_t i = 0; i < count; i++) {
        uint64_t w = titan_codec_load_c_int_wire(L, src + i * p->elem_size, p);
        if (!titan_protobuf_buf_write_varint(buf, (int64_t)w)) {
          titan_codec_raise(L, "protobuf: out of memory");
        }
      }
      int status = titan_protobuf_buf_end_nested(buf, mark);
      if (status == -1) titan_codec_raise(L, "protobuf: message exceeds 2 GiB");
      if (status == 0) titan_codec_raise(L, "protobuf: out of memory");
      return;
    }
  }
  uint8_t *out = buf->data + buf->length;
  out = titan_codec_write_varint_unchecked(out, key);
  out = titan_codec_write_varint_unchecked(out, (uint64_t)payload);
  for (size_t i = 0; i < count; i++) {
    uint64_t w = titan_codec_load_c_int_wire(L, src + i * p->elem_size, p);
    out = titan_codec_write_varint_unchecked(out, w);
  }
  buf->length = (size_t)(out - buf->data);
}

static inline void titan_codec_put_owned_c_field(
    lua_State *L, TitanCodecState *state, Udata *u, int number,
    const TitanCodecCProfile *p, int depth) {
  titan_codec_check_c_profile(L, p);
  lua_Integer raw_count = (u->nuvalue >= 1 && ttisinteger(&u->uv[0].uv))
      ? ivalue(&u->uv[0].uv) : -1;
#ifdef TITAN_BUILD_ABI3
  if (u->nuvalue != 1 || raw_count < 0 || (uint64_t)raw_count > u->len / p->elem_size ||
      (size_t)raw_count * p->elem_size != u->len) {
#else
  if (raw_count < 0 || (size_t)raw_count > u->len / p->elem_size) {
#endif
    titan_codec_raise(L, "protobuf: invalid owned foreign array");
  }
  int64_t mark = titan_codec_begin(L, state, (int64_t)number * 8 + 2);
  titan_codec_put_owned_c_data(L, state->buf, (const uint8_t *)getudatamem(u),
      (size_t)raw_count, p, 1, depth, 1);
  titan_codec_end(L, state, mark);
}

static inline void titan_codec_put_c_array_field(
    lua_State *L, TitanCodecState *state, const void *src, size_t count,
    int number, const TitanCodecCProfile *p, int depth) {
  titan_codec_check_c_profile(L, p);
  int64_t mark = titan_codec_begin(L, state, (int64_t)number * 8 + 2);
  titan_codec_put_owned_c_data(L, state->buf, (const uint8_t *)src, count,
      p, 3, depth, 1);
  titan_codec_end(L, state, mark);
}

/* Validate OwnedCArrayData (field 1 packed and/or unpacked occurrences)
 * against a verified destination C profile: framing, ranges, depth+1 on
 * non-empty elements, and memory extent. Allocates nothing. */
static inline size_t titan_codec_scan_owned_c_data(
    lua_State *L, const uint8_t *data, size_t length,
    const TitanCodecCProfile *p, int depth) {
  titan_codec_check_c_profile(L, p);
  uint32_t scalar_wire = (p->wire_family == TITAN_CODEC_WIRE_FLOAT32) ? 5u
                       : (p->wire_family == TITAN_CODEC_WIRE_FLOAT64) ? 1u : 0u;
  size_t position = 0;
  size_t total_count = 0;
  while (position < length) {
    uint32_t number, wire;
    TitanCodecField entry;
    titan_codec_key(L, data, length, &position, &number, &wire);
    titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
    if (number != 1) {
      continue;
    }
    if (wire == 2) {
      if (entry.length > 0) {
        const uint8_t *slice = data + entry.offset;
        if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32 ||
            p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
          if (entry.length % p->elem_size != 0) {
            titan_codec_raise(L, "protobuf: truncated field");
          }
          total_count += entry.length / p->elem_size;
        } else {
          size_t pos = 0;
          while (pos < entry.length) {
            uint64_t bits = titan_codec_varint(L, slice, entry.length, &pos);
            titan_codec_check_and_store_c_int(L, NULL, bits, p);
            total_count++;
          }
          if (pos != entry.length) {
            titan_codec_raise(L, "protobuf: truncated field");
          }
        }
      }
    } else if (wire == scalar_wire) {
      if (scalar_wire == 0u) {
        titan_codec_check_and_store_c_int(L, NULL, entry.bits, p);
      }
      total_count++;
    } else {
      titan_codec_raise(L, "protobuf: unexpected wire type");
    }
  }
  if (total_count > 0) {
    titan_codec_depth(L, depth + 1);
  }
  size_t max_bytes = ((size_t)PTRDIFF_MAX > TITAN_OWNED_MAX_HEADER)
      ? ((size_t)PTRDIFF_MAX - TITAN_OWNED_MAX_HEADER) : 0u;
  if (total_count > max_bytes / p->elem_size ||
      (uint64_t)total_count > (uint64_t)LUA_MAXINTEGER) {
    titan_codec_raise(L, "protobuf: owned foreign array exceeds memory limit");
  }
  return total_count;
}

static inline void titan_codec_validate_owned_c_data(
    lua_State *L, const uint8_t *data, size_t length,
    const TitanCodecCProfile *p, int depth) {
  (void)titan_codec_scan_owned_c_data(L, data, length, p, depth);
}

/* Decode OwnedCArrayData (field 1 packed and/or unpacked occurrences) into a
 * freshly allocated Udata rooted at L->top.p - 1. */
static inline Udata *titan_codec_decode_owned_c_data(
    lua_State *L, const uint8_t *data, size_t length, Table *mt,
    const TitanCodecCProfile *p, int depth) {
  size_t total_count = titan_codec_scan_owned_c_data(L, data, length, p, depth);
  size_t byte_len = total_count * p->elem_size;
  titan_codec_reserve(L, 2);
  Udata *u = luaS_newudata(L, byte_len, 1);
  setuvalue(L, s2v(L->top.p), u);
  L->top.p++;
  u->metatable = mt;
  luaC_objbarrier(L, u, mt);
  setivalue(&u->uv[0].uv, (lua_Integer)total_count);
  if (total_count > 0) {
    uint8_t *dst = (uint8_t *)getudatamem(u);
    size_t written = 0;
    size_t position = 0;
    while (position < length) {
      uint32_t number, wire;
      TitanCodecField entry;
      titan_codec_key(L, data, length, &position, &number, &wire);
      titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
      if (number != 1) {
        continue;
      }
      if (wire == 2) {
        const uint8_t *slice = data + entry.offset;
        if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32) {
          for (size_t off = 0; off < entry.length; off += 4u) {
            uint32_t bits = titan_codec_read_u32_le(slice + off);
            float f; memcpy(&f, &bits, 4); memcpy(dst + written, &f, 4);
            written += 4u;
          }
        } else if (p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
          for (size_t off = 0; off < entry.length; off += 8u) {
            uint64_t bits = titan_codec_read_u64_le(slice + off);
            double d; memcpy(&d, &bits, 8); memcpy(dst + written, &d, 8);
            written += 8u;
          }
        } else {
          size_t pos = 0;
          while (pos < entry.length) {
            uint64_t bits = titan_codec_varint(L, slice, entry.length, &pos);
            titan_codec_check_and_store_c_int(L, dst + written, bits, p);
            written += p->elem_size;
          }
          if (pos != entry.length) {
            titan_codec_raise(L, "protobuf: truncated field");
          }
        }
      } else {
        if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32) {
          uint32_t bits = titan_codec_read_u32_le(data + entry.offset);
          float f; memcpy(&f, &bits, 4); memcpy(dst + written, &f, 4);
          written += 4u;
        } else if (p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
          uint64_t bits = titan_codec_read_u64_le(data + entry.offset);
          double d; memcpy(&d, &bits, 8); memcpy(dst + written, &d, 8);
          written += 8u;
        } else {
          titan_codec_check_and_store_c_int(L, dst + written, entry.bits, p);
          written += p->elem_size;
        }
      }
    }
    if (written != byte_len) {
      titan_codec_raise(L, "protobuf: truncated field");
    }
  }
  luaC_checkGC(L);
  return u;
}

static inline void titan_codec_push_owned_decode_result(
    lua_State *L, const uint8_t *data, size_t length, Table *mt,
    const TitanCodecCProfile *p, int depth, TValue *out) {
  Udata *u = titan_codec_decode_owned_c_data(L, data, length, mt, p, depth);
  setuvalue(L, out, u);
  L->top.p--;
}

/* Fast bulk decode for a generated-codec fixed foreign T[N] field.
 * Takes fast path iff no field 1 items, at most one packed field 3 (wire == 2),
 * and exact element count == expected_count. Validates all N elements before
 * mutating dst. Returns 1 on fast path, 0 for reflective handoff. */
static inline int titan_codec_try_get_packed_c_array(
    lua_State *L, const uint8_t *data, size_t length, void *dst,
    size_t expected_count, const TitanCodecCProfile *p, int depth) {
  titan_codec_check_c_profile(L, p);
  size_t position = 0;
  int packed_count = 0;
  size_t packed_off = 0;
  size_t packed_len = 0;
  while (position < length) {
    uint32_t number, wire;
    TitanCodecField entry;
    titan_codec_key(L, data, length, &position, &number, &wire);
    titan_codec_field(L, data, length, &position, number, wire, 1, &entry);
    if (number == 1) {
      return 0;
    }
    if (number == 3) {
      if (packed_count > 0 || wire != 2) {
        return 0;
      }
      packed_count = 1;
      packed_off = entry.offset;
      packed_len = entry.length;
    }
  }
  if (packed_count == 0 || packed_len == 0) {
    return expected_count == 0 ? 1 : 0;
  }
  titan_codec_depth(L, depth + 1);
  const uint8_t *slice = data + packed_off;
  if (p->wire_family == TITAN_CODEC_WIRE_FLOAT32 ||
      p->wire_family == TITAN_CODEC_WIRE_FLOAT64) {
    if (packed_len % p->elem_size != 0) {
      titan_codec_raise(L, "protobuf: truncated field");
    }
    if (packed_len / p->elem_size != expected_count) {
      return 0;
    }
    uint8_t *out = (uint8_t *)dst;
    if (p->elem_size == 4u) {
      for (size_t i = 0; i < expected_count; i++) {
        uint32_t bits = titan_codec_read_u32_le(slice + i * 4u);
        float f; memcpy(&f, &bits, 4); memcpy(out + i * 4u, &f, 4);
      }
    } else {
      for (size_t i = 0; i < expected_count; i++) {
        uint64_t bits = titan_codec_read_u64_le(slice + i * 8u);
        double d; memcpy(&d, &bits, 8); memcpy(out + i * 8u, &d, 8);
      }
    }
    return 1;
  }
  size_t pos = 0;
  size_t count = 0;
  while (pos < packed_len) {
    uint64_t bits = titan_codec_varint(L, slice, packed_len, &pos);
    titan_codec_check_and_store_c_int(L, NULL, bits, p);
    count++;
  }
  if (count != expected_count) {
    return 0;
  }
  uint8_t *out = (uint8_t *)dst;
  pos = 0;
  for (size_t i = 0; i < expected_count; i++) {
    uint64_t bits = titan_codec_varint(L, slice, packed_len, &pos);
    titan_codec_check_and_store_c_int(L, out + i * p->elem_size, bits, p);
  }
  return 1;
}

#endif
