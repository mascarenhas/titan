/* Native C acceleration for titan-compiler/browsertrace.lua.
** Included only in compiler support binaries:
**   - titan-runtime/ltitanlib.c under #if !defined(TITAN_TARGET_BROWSER)
**     (native titan.so / titan.dll used by titanc), and
**   - titan-runtime/playground/titanc.c (the playground compiler Wasm).
** Excluded from browser user applications (libtitan.a under
** TITAN_TARGET_BROWSER) so user Wasm images carry zero compiler-only code.
**
** Uses public Lua C API headers (lua.h, lauxlib.h) and standard C99 only. */

#ifndef TITAN_BROWSERTRACE_H
#define TITAN_BROWSERTRACE_H

#include "lua.h"
#include "lauxlib.h"

#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TITAN_BT_GUARD_TYPE "titan.browsertrace.guard"
#define TITAN_BT_U32_MAX UINT32_C(0xffffffff)
#define TITAN_BT_TABLE_BASES 32767u

/* -------------------------------------------------------------------------- */
/* Checked integer math, dynamic byte buffer, and bounded output writer       */
/* -------------------------------------------------------------------------- */

static int bt_add_size(size_t a, size_t b, size_t *out) {
  if (b > SIZE_MAX - a) return 0;
  *out = a + b;
  return 1;
}

static int bt_mul_size(size_t a, size_t b, size_t *out) {
  if (a != 0 && b > SIZE_MAX / a) return 0;
  *out = a * b;
  return 1;
}

static int bt_u64_to_size(uint64_t v, size_t *out) {
  if (v > (uint64_t)SIZE_MAX) return 0;
  *out = (size_t)v;
  return 1;
}

static int bt_i64_to_u32(lua_Integer v, uint32_t *out) {
  if (v < 0 || (uint64_t)v > (uint64_t)TITAN_BT_U32_MAX) return 0;
  *out = (uint32_t)v;
  return 1;
}

static size_t bt_uleb32_len(uint32_t v) {
  size_t n = 1;
  while (v >= 0x80u) {
    v >>= 7;
    n++;
  }
  return n;
}

typedef struct {
  unsigned char *data;
  size_t len;
  size_t cap;
} bt_buf;

static void bt_buf_free(bt_buf *b) {
  free(b->data);
  b->data = NULL;
  b->len = 0;
  b->cap = 0;
}

static int bt_buf_reserve(bt_buf *b, size_t extra) {
  size_t need, new_cap;
  unsigned char *grown;
  if (!bt_add_size(b->len, extra, &need)) return 0;
  if (need <= b->cap) return 1;
  new_cap = b->cap > 0 ? b->cap : 64u;
  while (new_cap < need) {
    if (new_cap > SIZE_MAX / 2u) {
      new_cap = need;
      break;
    }
    new_cap *= 2u;
  }
  grown = (unsigned char *)realloc(b->data, new_cap);
  if (grown == NULL) return 0;
  b->data = grown;
  b->cap = new_cap;
  return 1;
}

static int bt_buf_putc(bt_buf *b, unsigned char c) {
  if (!bt_buf_reserve(b, 1u)) return 0;
  b->data[b->len++] = c;
  return 1;
}

static int bt_buf_append(bt_buf *b, const void *src, size_t n) {
  if (n == 0) return 1;
  if (!bt_buf_reserve(b, n)) return 0;
  memcpy(b->data + b->len, src, n);
  b->len += n;
  return 1;
}

/* Strict-aliasing-safe array growth helper (C99 6.5p7): takes the existing
** pointer by value and returns the grown block (or NULL on overflow/OOM,
** leaving the caller's pointer untouched for cleanup). Requires extra > 0 so a
** successful return is always non-NULL. */
static void *bt_vec_grow_raw(void *ptr, size_t *cap, size_t len, size_t extra,
                             size_t elem_size) {
  size_t need, new_cap, bytes;
  void *grown;
  if (extra == 0u || !bt_add_size(len, extra, &need)) return NULL;
  if (need <= *cap) return ptr;
  new_cap = *cap > 0 ? *cap : 16u;
  while (new_cap < need) {
    if (new_cap > SIZE_MAX / 2u) {
      new_cap = need;
      break;
    }
    new_cap *= 2u;
  }
  if (!bt_mul_size(new_cap, elem_size, &bytes)) return NULL;
  grown = realloc(ptr, bytes);
  if (grown == NULL) return NULL;
  *cap = new_cap;
  return grown;
}

typedef struct {
  unsigned char *data;
  size_t pos;
  size_t cap;
} bt_writer;

static int bt_w_bytes(bt_writer *w, const void *src, size_t n) {
  if (n > w->cap - w->pos) return 0;
  if (n > 0) memcpy(w->data + w->pos, src, n);
  w->pos += n;
  return 1;
}

static int bt_w_u8(bt_writer *w, unsigned char v) {
  if (1u > w->cap - w->pos) return 0;
  w->data[w->pos++] = v;
  return 1;
}

static int bt_w_u32_le(bt_writer *w, uint32_t v) {
  unsigned char b[4];
  b[0] = (unsigned char)(v & 0xffu);
  b[1] = (unsigned char)((v >> 8) & 0xffu);
  b[2] = (unsigned char)((v >> 16) & 0xffu);
  b[3] = (unsigned char)((v >> 24) & 0xffu);
  return bt_w_bytes(w, b, 4u);
}

static int bt_w_i16_le(bt_writer *w, int16_t v) {
  uint16_t u = (uint16_t)v;
  unsigned char b[2];
  b[0] = (unsigned char)(u & 0xffu);
  b[1] = (unsigned char)((u >> 8) & 0xffu);
  return bt_w_bytes(w, b, 2u);
}

static int bt_w_uleb32(bt_writer *w, uint32_t v) {
  unsigned char tmp[5];
  size_t n = 0;
  do {
    unsigned char d = (unsigned char)(v & 0x7fu);
    v >>= 7;
    if (v != 0) d |= 0x80u;
    tmp[n++] = d;
  } while (v != 0);
  return bt_w_bytes(w, tmp, n);
}

/* -------------------------------------------------------------------------- */
/* GC-anchored guard userdata (zero-initialized before attaching metatable)   */
/* -------------------------------------------------------------------------- */

typedef struct bt_guard_head {
  void (*cleanup)(struct bt_guard_head *head);
} bt_guard_head;

static int bt_guard_gc(lua_State *L) {
  bt_guard_head *head = (bt_guard_head *)luaL_checkudata(L, 1, TITAN_BT_GUARD_TYPE);
  if (head != NULL && head->cleanup != NULL) {
    head->cleanup(head);
  }
  return 0;
}

static void *bt_alloc_guard(lua_State *L, size_t size,
                            void (*cleanup)(bt_guard_head *)) {
  void *ud = lua_newuserdatauv(L, size, 0);
  memset(ud, 0, size);
  ((bt_guard_head *)ud)->cleanup = cleanup;
  luaL_setmetatable(L, TITAN_BT_GUARD_TYPE);
  return ud;
}

/* -------------------------------------------------------------------------- */
/* Binary-safe FNV-1a string interner over a contiguous arena                 */
/* -------------------------------------------------------------------------- */

typedef struct {
  size_t off;
  size_t len;
} bt_slice;

typedef struct {
  bt_buf arena;
  bt_slice *items;
  size_t count;
  size_t cap;
  uint32_t *slots; /* 0 = empty, index + 1 otherwise */
  size_t slot_cap; /* power of 2 */
} bt_intern;

static uint64_t bt_fnv1a(const unsigned char *p, size_t n) {
  uint64_t h = UINT64_C(14695981039346656037);
  size_t i;
  for (i = 0; i < n; i++) {
    h ^= (uint64_t)p[i];
    h *= UINT64_C(1099511628211);
  }
  return h;
}

static void bt_intern_free(bt_intern *t) {
  bt_buf_free(&t->arena);
  free(t->items);
  free(t->slots);
  t->items = NULL;
  t->slots = NULL;
  t->count = 0;
  t->cap = 0;
  t->slot_cap = 0;
}

static const unsigned char *bt_slice_ptr(const bt_buf *b, bt_slice s) {
  return s.len > 0 ? b->data + s.off : NULL;
}

static int bt_intern_rehash(bt_intern *t, size_t new_cap) {
  size_t bytes, i, mask;
  uint32_t *new_slots;
  if (!bt_mul_size(new_cap, sizeof(uint32_t), &bytes)) return 0;
  new_slots = (uint32_t *)calloc(new_cap, sizeof(uint32_t));
  if (new_slots == NULL) return 0;
  mask = new_cap - 1u;
  for (i = 0; i < t->count; i++) {
    bt_slice s = t->items[i];
    uint64_t h = bt_fnv1a(bt_slice_ptr(&t->arena, s), s.len);
    size_t pos = (size_t)(h & mask);
    while (new_slots[pos] != 0) pos = (pos + 1u) & mask;
    new_slots[pos] = (uint32_t)(i + 1u);
  }
  free(t->slots);
  t->slots = new_slots;
  t->slot_cap = new_cap;
  return 1;
}

/* Returns 1 on success with *out_id set, 0 on OOM/overflow. */
static int bt_intern_put(bt_intern *t, const unsigned char *p, size_t len,
                         int32_t *out_id) {
  uint64_t h;
  size_t mask, pos, off;
  if (t->count >= (size_t)INT32_MAX) return 0;
  if (t->slot_cap == 0 || (t->count + 1u) * 2u > t->slot_cap) {
    size_t next_cap = t->slot_cap > 0 ? t->slot_cap * 2u : 64u;
    if (next_cap <= t->slot_cap || !bt_intern_rehash(t, next_cap)) return 0;
  }
  h = bt_fnv1a(p, len);
  mask = t->slot_cap - 1u;
  pos = (size_t)(h & mask);
  while (t->slots[pos] != 0) {
    uint32_t idx = t->slots[pos] - 1u;
    bt_slice s = t->items[idx];
    if (s.len == len && (len == 0 || memcmp(t->arena.data + s.off, p, len) == 0)) {
      *out_id = (int32_t)idx;
      return 1;
    }
    pos = (pos + 1u) & mask;
  }
  {
    bt_slice *grown = (bt_slice *)bt_vec_grow_raw(
        t->items, &t->cap, t->count, 1u, sizeof(bt_slice));
    if (grown == NULL) return 0;
    t->items = grown;
  }
  off = t->arena.len;
  if (!bt_buf_append(&t->arena, p, len)) return 0;
  t->items[t->count].off = off;
  t->items[t->count].len = len;
  t->slots[pos] = (uint32_t)(t->count + 1u);
  *out_id = (int32_t)t->count;
  t->count++;
  return 1;
}

/* -------------------------------------------------------------------------- */
/* Base64 VLQ tables & JSON string quoting                                    */
/* -------------------------------------------------------------------------- */

static const char BT_BASE64_ENC[65] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static const signed char BT_BASE64_DEC[256] = {
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,-1,-1,63,
  52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-1,-1,-1,
  -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
  15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,-1,
  -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
  41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
  -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1
};

/* Matches browsertrace.lua encode_vlq() bit-for-bit without signed shift UB. */
static int bt_encode_vlq(bt_buf *out, int64_t val) {
  uint64_t v;
  unsigned char tmp[16];
  size_t n = 0;
  if (val < 0) {
    uint64_t mag = (uint64_t)0 - (uint64_t)val;
    v = (mag << 1) | UINT64_C(1);
  } else {
    v = ((uint64_t)val) << 1;
  }
  do {
    unsigned digit = (unsigned)(v & 31u);
    v >>= 5;
    if (v != 0) digit |= 32u;
    tmp[n++] = (unsigned char)BT_BASE64_ENC[digit];
  } while (v != 0);
  return bt_buf_append(out, tmp, n);
}

/* Matches browsertrace.lua quote(): escapes 0x00..0x1f, '\\', and '"' as \u00xx. */
static int bt_json_quote(bt_buf *out, const unsigned char *p, size_t len) {
  static const char HEX[17] = "0123456789abcdef";
  size_t i = 0, run = 0;
  if (!bt_buf_putc(out, '"')) return 0;
  while (i < len) {
    unsigned char c = p[i];
    if (c < 0x20u || c == '\\' || c == '"') {
      char esc[6];
      if (i > run && !bt_buf_append(out, p + run, i - run)) return 0;
      esc[0] = '\\';
      esc[1] = 'u';
      esc[2] = '0';
      esc[3] = '0';
      esc[4] = HEX[(c >> 4) & 0xfu];
      esc[5] = HEX[c & 0xfu];
      if (!bt_buf_append(out, esc, 6u)) return 0;
      run = i + 1u;
    }
    i++;
  }
  if (len > run && !bt_buf_append(out, p + run, len - run)) return 0;
  return bt_buf_putc(out, '"');
}

/* -------------------------------------------------------------------------- */
/* 1. titan._browsertrace_scan_json_string(bytes, pos)                        */
/* -------------------------------------------------------------------------- */

static int titan_browsertrace_scan_json_string(lua_State *L) {
  size_t len = 0, i;
  const char *bytes;
  lua_Integer pos;
  uint64_t off64;
  if (lua_type(L, 1) != LUA_TSTRING) return luaL_argerror(L, 1, "string expected");
  if (!lua_isinteger(L, 2)) return luaL_argerror(L, 2, "integer expected");
  bytes = lua_tolstring(L, 1, &len);
  pos = lua_tointeger(L, 2);
  if (pos < 1) pos = 1;
  /* Wide-domain check BEFORE narrowing to 32-bit size_t on wasm32. */
  off64 = (uint64_t)(pos - 1);
  if (off64 >= (uint64_t)len) {
    lua_pushinteger(L, (lua_Integer)len + 1);
    lua_pushboolean(L, 0);
    return 2;
  }
  i = (size_t)off64;
  while (i < len) {
    unsigned char c = (unsigned char)bytes[i];
    if (c < 0x20u || c >= 0x80u || c == '"' || c == '\\') break;
    i++;
  }
  lua_pushinteger(L, (lua_Integer)(i + 1u));
  lua_pushboolean(L, i < len && bytes[i] == '"');
  return 2;
}

/* -------------------------------------------------------------------------- */
/* 2. titan._browsertrace_dwarf_map(wasm, map_name)                           */
/* -------------------------------------------------------------------------- */

typedef struct {
  size_t start;
  size_t len;
} bt_span;

typedef struct {
  uint32_t start;
  uint32_t end;
} bt_body;

typedef struct {
  int64_t addr;
  int32_t path_id; /* -1 = unmapped (line <= 0) */
  int64_t line;
  int64_t col;
} bt_row;

typedef struct {
  size_t row_off;
  size_t row_count;
  int64_t start_addr;
  int64_t end_addr;
  size_t seq_index;
} bt_seq;

typedef struct {
  size_t seq_at;
  size_t body_idx;
} bt_owner_pair;

typedef struct {
  bt_guard_head head;
  bt_span *kept_spans;
  size_t kept_spans_len;
  size_t kept_spans_cap;
  bt_body *bodies;
  size_t bodies_len;
  bt_intern paths;
  bt_slice *cu_dirs;
  size_t cu_dirs_len;
  size_t cu_dirs_cap;
  int32_t *cu_files;
  size_t cu_files_len;
  size_t cu_files_cap;
  bt_buf join_tmp;
  bt_row *all_rows;
  size_t all_rows_len;
  size_t all_rows_cap;
  bt_seq *seqs;
  size_t seqs_len;
  size_t seqs_cap;
  bt_seq *kept_seqs;
  size_t kept_seqs_len;
  uint32_t *body_stamp;
  uint32_t *body_count;
  bt_owner_pair *cluster_owners;
  size_t cluster_owners_cap;
  int32_t *emitted_idx;
  bt_buf sources_buf;
  bt_buf mappings_buf;
  const char *err;
  char err_buf[128];
} bt_dwarf_ctx;

static void bt_dwarf_cleanup(bt_guard_head *head) {
  bt_dwarf_ctx *c = (bt_dwarf_ctx *)head;
  free(c->kept_spans);     c->kept_spans = NULL;     c->kept_spans_len = c->kept_spans_cap = 0;
  free(c->bodies);         c->bodies = NULL;         c->bodies_len = 0;
  bt_intern_free(&c->paths);
  free(c->cu_dirs);        c->cu_dirs = NULL;        c->cu_dirs_len = c->cu_dirs_cap = 0;
  free(c->cu_files);       c->cu_files = NULL;       c->cu_files_len = c->cu_files_cap = 0;
  bt_buf_free(&c->join_tmp);
  free(c->all_rows);       c->all_rows = NULL;       c->all_rows_len = c->all_rows_cap = 0;
  free(c->seqs);           c->seqs = NULL;           c->seqs_len = c->seqs_cap = 0;
  free(c->kept_seqs);      c->kept_seqs = NULL;      c->kept_seqs_len = 0;
  free(c->body_stamp);     c->body_stamp = NULL;
  free(c->body_count);     c->body_count = NULL;
  free(c->cluster_owners); c->cluster_owners = NULL; c->cluster_owners_cap = 0;
  free(c->emitted_idx);    c->emitted_idx = NULL;
  bt_buf_free(&c->sources_buf);
  bt_buf_free(&c->mappings_buf);
}

/* Status codes: 1 = ok, 0 = format error (c->err set), -1 = OOM. */
static int bt_dwarf_fail(bt_dwarf_ctx *c, const char *msg) {
  c->err = msg;
  return 0;
}

static int bt_wasm_u32(const unsigned char *bytes, size_t pos, size_t limit,
                       uint32_t *out_val, size_t *out_pos, const char **err) {
  uint32_t value = 0;
  unsigned shift = 0;
  int count = 0;
  if (pos < limit) {
    unsigned char d = bytes[pos];
    if (d < 0x80u) {
      *out_val = (uint32_t)d;
      *out_pos = pos + 1u;
      return 1;
    }
  }
  for (;;) {
    unsigned char d;
    if (pos >= limit) {
      *err = "truncated LEB128 value";
      return 0;
    }
    d = bytes[pos++];
    count++;
    if (count == 5) {
      if (d >= 0x80u) {
        if (pos >= limit) {
          *err = "truncated LEB128 value";
          return 0;
        }
        *err = "LEB128 value is too long";
        return 0;
      }
      if (d > 0x0fu) {
        *err = "Wasm u32 LEB128 overflows";
        return 0;
      }
    }
    value |= ((uint32_t)(d & 0x7fu)) << shift;
    if (d < 0x80u) {
      *out_val = value;
      *out_pos = pos;
      return 1;
    }
    shift += 7u;
  }
}

static int bt_dwarf_leb(const unsigned char *bytes, size_t pos, size_t limit,
                        int is_signed, int64_t *out_val, size_t *out_pos,
                        const char **err) {
  uint64_t value = 0;
  unsigned shift = 0;
  unsigned char d = 0;
  if (pos < limit) {
    d = bytes[pos];
    if (d < 0x80u) {
      if (is_signed && (d & 0x40u) != 0) {
        *out_val = (int64_t)((uint64_t)d | ((~UINT64_C(0)) << 7));
      } else {
        *out_val = (int64_t)d;
      }
      *out_pos = pos + 1u;
      return 1;
    }
  }
  do {
    if (pos >= limit) {
      *err = "truncated LEB128 value";
      return 0;
    }
    if (shift >= 64u) {
      *err = "LEB128 value is too long";
      return 0;
    }
    d = bytes[pos++];
    value |= ((uint64_t)(d & 0x7fu)) << shift;
    shift += 7u;
  } while (d >= 0x80u);
  if (is_signed && shift < 64u && (d & 0x40u) != 0) {
    value |= (~UINT64_C(0)) << shift;
  }
  *out_val = (int64_t)value;
  *out_pos = pos;
  return 1;
}

static int bt_read_fixed_u64(const unsigned char *bytes, size_t pos, size_t size,
                             size_t limit, uint64_t *out_val, size_t *out_pos,
                             const char **err) {
  uint64_t v = 0;
  size_t i;
  if (size > limit - pos) {
    *err = "truncated .debug_line value";
    return 0;
  }
  for (i = 0; i < size; i++) {
    v |= ((uint64_t)bytes[pos + i]) << (i * 8u);
  }
  *out_val = v;
  *out_pos = pos + size;
  return 1;
}

static int bt_read_cstr(const unsigned char *bytes, size_t pos, size_t limit,
                        size_t *out_off, size_t *out_len, size_t *out_pos,
                        const char **err) {
  const unsigned char *nul;
  if (pos >= limit) {
    *err = "unterminated .debug_line string";
    return 0;
  }
  nul = (const unsigned char *)memchr(bytes + pos, 0, limit - pos);
  if (nul == NULL) {
    *err = "unterminated .debug_line string";
    return 0;
  }
  *out_off = pos;
  *out_len = (size_t)(nul - (bytes + pos));
  *out_pos = (size_t)(nul - bytes) + 1u;
  return 1;
}

static int bt_register_file_entry(bt_dwarf_ctx *c, const unsigned char *bytes,
                                  size_t name_off, size_t name_len,
                                  size_t at, size_t finish, size_t *out_at) {
  int64_t dir_idx_i = 0, dummy = 0;
  size_t dir_idx = 0;
  bt_slice dir;
  const unsigned char *name = bytes + name_off;
  int is_abs = 0;
  int32_t path_id = 0;

  if (!bt_dwarf_leb(bytes, at, finish, 0, &dir_idx_i, &at, &c->err)) return 0;
  if (dir_idx_i < 0 || !bt_u64_to_size((uint64_t)dir_idx_i, &dir_idx) ||
      dir_idx >= c->cu_dirs_len) {
    return bt_dwarf_fail(c, "invalid .debug_line directory index");
  }
  if (!bt_dwarf_leb(bytes, at, finish, 0, &dummy, &at, &c->err)) return 0;
  if (!bt_dwarf_leb(bytes, at, finish, 0, &dummy, &at, &c->err)) return 0;

  dir = c->cu_dirs[dir_idx];
  if (name_len >= 1u && (name[0] == '/' || name[0] == '\\')) {
    is_abs = 1;
  } else if (name_len >= 3u &&
             ((name[0] >= 'A' && name[0] <= 'Z') ||
              (name[0] >= 'a' && name[0] <= 'z')) &&
             name[1] == ':' && (name[2] == '/' || name[2] == '\\')) {
    is_abs = 1;
  }

  if (dir.len > 0 && !is_abs) {
    size_t joined_len;
    if (!bt_add_size(dir.len, 1u, &joined_len) ||
        !bt_add_size(joined_len, name_len, &joined_len)) {
      return -1;
    }
    c->join_tmp.len = 0;
    if (!bt_buf_reserve(&c->join_tmp, joined_len) ||
        !bt_buf_append(&c->join_tmp, bytes + dir.off, dir.len) ||
        !bt_buf_putc(&c->join_tmp, '/') ||
        !bt_buf_append(&c->join_tmp, name, name_len)) {
      return -1;
    }
    if (!bt_intern_put(&c->paths, c->join_tmp.data, c->join_tmp.len, &path_id))
      return -1;
  } else {
    if (!bt_intern_put(&c->paths, name, name_len, &path_id)) return -1;
  }

  {
    int32_t *grown = (int32_t *)bt_vec_grow_raw(
        c->cu_files, &c->cu_files_cap, c->cu_files_len, 1u, sizeof(int32_t));
    if (grown == NULL) return -1;
    c->cu_files = grown;
  }
  c->cu_files[c->cu_files_len++] = path_id;
  *out_at = at;
  return 1;
}

static int bt_emit_dwarf_row(bt_dwarf_ctx *c, int64_t addr, int64_t file,
                             int64_t line, int64_t col, size_t *cur_nr,
                             int64_t *seq_first_addr, int64_t *prev_addr,
                             int *backwards) {
  int32_t path_id = -1;
  bt_row *r;
  if (line > 0) {
    size_t fidx = 0;
    if (file < 1 || !bt_u64_to_size((uint64_t)(file - 1), &fidx) ||
        fidx >= c->cu_files_len) {
      return bt_dwarf_fail(c, "a .debug_line row names an undefined file");
    }
    path_id = c->cu_files[fidx];
  }
  if (*cur_nr > 0 && addr < *prev_addr) *backwards = 1;
  if (*cur_nr == 0) *seq_first_addr = addr;
  {
    bt_row *grown = (bt_row *)bt_vec_grow_raw(
        c->all_rows, &c->all_rows_cap, c->all_rows_len, 1u, sizeof(bt_row));
    if (grown == NULL) return -1;
    c->all_rows = grown;
  }
  r = &c->all_rows[c->all_rows_len++];
  r->addr = addr;
  r->path_id = path_id;
  r->line = line;
  r->col = col;
  *prev_addr = addr;
  (*cur_nr)++;
  return 1;
}

static int bt_parse_debug_line(bt_dwarf_ctx *c, const unsigned char *bytes,
                               size_t pos, size_t limit,
                               int64_t live_start, int64_t live_end) {
  while (pos < limit) {
    uint64_t length64 = 0, version64 = 0, header_len64 = 0;
    size_t length = 0, stop, header_len = 0, program;
    unsigned char min_length, max_ops, line_range, opcode_base;
    int8_t line_base;
    const unsigned char *op_lengths;
    int64_t address, file, line, column;
    size_t cur_seq_start, cur_nr;
    int64_t seq_first_addr = 0, prev_addr = 0;
    int backwards;

    if (!bt_read_fixed_u64(bytes, pos, 4u, limit, &length64, &pos, &c->err))
      return 0;
    if (length64 >= UINT64_C(0xfffffff0))
      return bt_dwarf_fail(c, "64-bit DWARF .debug_line is unsupported");
    if (!bt_u64_to_size(length64, &length) || length > limit - pos)
      return bt_dwarf_fail(c, "truncated .debug_line unit");
    stop = pos + length;

    if (!bt_read_fixed_u64(bytes, pos, 2u, stop, &version64, &pos, &c->err))
      return 0;
    if (version64 != 4u) {
      snprintf(c->err_buf, sizeof c->err_buf,
               "expected DWARF v4 .debug_line, found version %u",
               (unsigned)version64);
      return bt_dwarf_fail(c, c->err_buf);
    }

    if (!bt_read_fixed_u64(bytes, pos, 4u, stop, &header_len64, &pos, &c->err))
      return 0;
    if (!bt_u64_to_size(header_len64, &header_len) ||
        header_len > stop - pos || header_len < 6u) {
      return bt_dwarf_fail(c, "truncated .debug_line header");
    }
    program = pos + header_len;

    min_length = bytes[pos];
    max_ops = bytes[pos + 1u];
    /* bytes[pos + 2u] is default_is_stmt */
    line_base = (int8_t)bytes[pos + 3u];
    line_range = bytes[pos + 4u];
    opcode_base = bytes[pos + 5u];
    if (max_ops != 1u || line_range == 0u || opcode_base == 0u ||
        (size_t)(5u + (unsigned)opcode_base) > header_len) {
      return bt_dwarf_fail(c, "unsupported .debug_line header");
    }
    op_lengths = bytes + pos + 6u;
    pos += 5u + (size_t)opcode_base;

    /* Directory table: index 0 is always "". */
    c->cu_dirs_len = 0;
    {
      bt_slice *grown = (bt_slice *)bt_vec_grow_raw(
          c->cu_dirs, &c->cu_dirs_cap, 0, 1u, sizeof(bt_slice));
      if (grown == NULL) return -1;
      c->cu_dirs = grown;
    }
    c->cu_dirs[0].off = 0;
    c->cu_dirs[0].len = 0;
    c->cu_dirs_len = 1u;
    for (;;) {
      size_t d_off = 0, d_len = 0;
      if (!bt_read_cstr(bytes, pos, program, &d_off, &d_len, &pos, &c->err))
        return 0;
      if (d_len == 0) break;
      {
        bt_slice *grown = (bt_slice *)bt_vec_grow_raw(
            c->cu_dirs, &c->cu_dirs_cap, c->cu_dirs_len, 1u, sizeof(bt_slice));
        if (grown == NULL) return -1;
        c->cu_dirs = grown;
      }
      c->cu_dirs[c->cu_dirs_len].off = d_off;
      c->cu_dirs[c->cu_dirs_len].len = d_len;
      c->cu_dirs_len++;
    }

    /* File table. */
    c->cu_files_len = 0;
    for (;;) {
      size_t n_off = 0, n_len = 0;
      int rc;
      if (!bt_read_cstr(bytes, pos, program, &n_off, &n_len, &pos, &c->err))
        return 0;
      if (n_len == 0) break;
      rc = bt_register_file_entry(c, bytes, n_off, n_len, pos, program, &pos);
      if (rc <= 0) return rc;
    }

    pos = program;
    address = 0;
    file = 1;
    line = 1;
    column = 0;
    cur_seq_start = c->all_rows_len;
    cur_nr = 0;
    backwards = 0;

    while (pos < stop) {
      unsigned char op = bytes[pos++];
      if (op >= opcode_base) {
        unsigned adjusted = (unsigned)(op - opcode_base);
        uint64_t addr_inc = (uint64_t)(adjusted / (unsigned)line_range) *
                            (uint64_t)min_length;
        int64_t line_inc = (int64_t)line_base +
                           (int64_t)(adjusted % (unsigned)line_range);
        int rc;
        address = (int64_t)((uint64_t)address + addr_inc);
        line = (int64_t)((uint64_t)line + (uint64_t)line_inc);
        rc = bt_emit_dwarf_row(c, address, file, line, column, &cur_nr,
                               &seq_first_addr, &prev_addr, &backwards);
        if (rc <= 0) return rc;
      } else if (op == 0u) {
        uint32_t ext_size = 0;
        size_t finish;
        unsigned char sub;
        if (!bt_wasm_u32(bytes, pos, stop, &ext_size, &pos, &c->err)) return 0;
        if (ext_size == 0u || (size_t)ext_size > stop - pos)
          return bt_dwarf_fail(c, "truncated .debug_line extended opcode");
        finish = pos + (size_t)ext_size;
        sub = bytes[pos];
        if (sub == 1u) {
          /* DW_LNE_end_sequence */
          if (cur_nr > 0 && seq_first_addr >= live_start && address <= live_end) {
            int rc;
            line = 0;
            rc = bt_emit_dwarf_row(c, address, file, line, column, &cur_nr,
                                   &seq_first_addr, &prev_addr, &backwards);
            if (rc <= 0) return rc;
            if (!backwards) {
              bt_seq *s;
              {
                bt_seq *grown = (bt_seq *)bt_vec_grow_raw(
                    c->seqs, &c->seqs_cap, c->seqs_len, 1u, sizeof(bt_seq));
                if (grown == NULL) return -1;
                c->seqs = grown;
              }
              s = &c->seqs[c->seqs_len];
              s->row_off = cur_seq_start;
              s->row_count = cur_nr;
              s->start_addr = seq_first_addr;
              s->end_addr = address;
              s->seq_index = c->seqs_len;
              c->seqs_len++;
            } else {
              c->all_rows_len = cur_seq_start;
            }
          } else {
            c->all_rows_len = cur_seq_start;
          }
          address = 0;
          file = 1;
          line = 1;
          column = 0;
          cur_seq_start = c->all_rows_len;
          cur_nr = 0;
          backwards = 0;
        } else if (sub == 2u) {
          /* DW_LNE_set_address (normalized: size must be 2..9 for 1..8 bytes) */
          uint64_t a64 = 0;
          size_t dummy_pos = 0;
          if (ext_size < 2u || ext_size > 9u)
            return bt_dwarf_fail(c, "invalid .debug_line address size");
          if (!bt_read_fixed_u64(bytes, pos + 1u, (size_t)(ext_size - 1u),
                                 finish, &a64, &dummy_pos, &c->err)) {
            return 0;
          }
          address = (int64_t)a64;
        } else if (sub == 3u) {
          /* DW_LNE_define_file */
          size_t n_off = 0, n_len = 0, at = 0;
          int rc;
          if (!bt_read_cstr(bytes, pos + 1u, finish, &n_off, &n_len, &at,
                            &c->err)) {
            return 0;
          }
          rc = bt_register_file_entry(c, bytes, n_off, n_len, at, finish, &at);
          if (rc <= 0) return rc;
        }
        pos = finish;
      } else if (op == 1u) {
        int rc = bt_emit_dwarf_row(c, address, file, line, column, &cur_nr,
                                   &seq_first_addr, &prev_addr, &backwards);
        if (rc <= 0) return rc;
      } else if (op == 2u) {
        int64_t delta = 0;
        if (!bt_dwarf_leb(bytes, pos, stop, 0, &delta, &pos, &c->err)) return 0;
        address = (int64_t)((uint64_t)address +
                            (uint64_t)delta * (uint64_t)min_length);
      } else if (op == 3u) {
        int64_t delta = 0;
        if (!bt_dwarf_leb(bytes, pos, stop, 1, &delta, &pos, &c->err)) return 0;
        line = (int64_t)((uint64_t)line + (uint64_t)delta);
      } else if (op == 4u) {
        if (!bt_dwarf_leb(bytes, pos, stop, 0, &file, &pos, &c->err)) return 0;
      } else if (op == 5u) {
        if (!bt_dwarf_leb(bytes, pos, stop, 0, &column, &pos, &c->err)) return 0;
      } else if (op == 8u) {
        uint64_t inc = (uint64_t)((255u - (unsigned)opcode_base) /
                                  (unsigned)line_range) * (uint64_t)min_length;
        address = (int64_t)((uint64_t)address + inc);
      } else if (op == 9u) {
        uint64_t delta = 0;
        if (!bt_read_fixed_u64(bytes, pos, 2u, stop, &delta, &pos, &c->err))
          return 0;
        address = (int64_t)((uint64_t)address + delta);
      } else {
        unsigned char k, nops = op_lengths[(size_t)(op - 1u)];
        for (k = 0; k < nops; k++) {
          int64_t dummy = 0;
          if (!bt_dwarf_leb(bytes, pos, stop, 0, &dummy, &pos, &c->err))
            return 0;
        }
      }
    }

    if (cur_nr != 0)
      return bt_dwarf_fail(c, "unterminated .debug_line sequence");
  }
  return 1;
}

static int bt_seq_cmp(const void *a, const void *b) {
  const bt_seq *l = (const bt_seq *)a;
  const bt_seq *r = (const bt_seq *)b;
  if (l->start_addr != r->start_addr) return l->start_addr < r->start_addr ? -1 : 1;
  if (l->end_addr != r->end_addr) return l->end_addr < r->end_addr ? -1 : 1;
  if (l->seq_index != r->seq_index) return l->seq_index < r->seq_index ? -1 : 1;
  return 0;
}

static int bt_find_owned_body(const bt_body *bodies, size_t nbodies,
                              int64_t start_addr, int64_t end_addr,
                              size_t *out_idx) {
  size_t first = 0, last;
  if (nbodies == 0 || start_addr < 0 || end_addr < 0 ||
      (uint64_t)start_addr > (uint64_t)TITAN_BT_U32_MAX ||
      (uint64_t)end_addr > (uint64_t)TITAN_BT_U32_MAX) {
    return 0;
  }
  last = nbodies;
  while (first < last) {
    size_t mid = first + (last - first) / 2u;
    if ((uint32_t)start_addr < bodies[mid].start) {
      last = mid;
    } else if ((uint32_t)start_addr >= bodies[mid].end) {
      first = mid + 1u;
    } else {
      if ((uint32_t)end_addr == bodies[mid].end) {
        *out_idx = mid;
        return 1;
      }
      return 0;
    }
  }
  return 0;
}

static int bt_filter_disjoint(bt_dwarf_ctx *c) {
  size_t index = 0;
  uint32_t stamp = 0;
  if (c->seqs_len == 0) {
    c->kept_seqs_len = 0;
    return 1;
  }
  qsort(c->seqs, c->seqs_len, sizeof(bt_seq), bt_seq_cmp);
  c->kept_seqs = (bt_seq *)malloc(c->seqs_len * sizeof(bt_seq));
  if (c->kept_seqs == NULL) return -1;
  c->kept_seqs_len = 0;
  if (c->bodies_len > 0) {
    c->body_stamp = (uint32_t *)calloc(c->bodies_len, sizeof(uint32_t));
    c->body_count = (uint32_t *)calloc(c->bodies_len, sizeof(uint32_t));
    if (c->body_stamp == NULL || c->body_count == NULL) return -1;
  }
  while (index < c->seqs_len) {
    size_t stop = index;
    int64_t reach = c->seqs[index].end_addr;
    while (stop + 1u < c->seqs_len && c->seqs[stop + 1u].start_addr < reach) {
      stop++;
      if (c->seqs[stop].end_addr > reach) reach = c->seqs[stop].end_addr;
    }
    if (stop == index) {
      c->kept_seqs[c->kept_seqs_len++] = c->seqs[index];
    } else {
      size_t owners_len = 0, at, j;
      stamp++;
      if (stamp == 0) {
        if (c->bodies_len > 0)
          memset(c->body_stamp, 0, c->bodies_len * sizeof(uint32_t));
        stamp = 1u;
      }
      for (at = index; at <= stop; at++) {
        size_t bidx = 0;
        if (bt_find_owned_body(c->bodies, c->bodies_len,
                               c->seqs[at].start_addr, c->seqs[at].end_addr,
                               &bidx)) {
          {
            bt_owner_pair *grown = (bt_owner_pair *)bt_vec_grow_raw(
                c->cluster_owners, &c->cluster_owners_cap, owners_len, 1u,
                sizeof(bt_owner_pair));
            if (grown == NULL) return -1;
            c->cluster_owners = grown;
          }
          c->cluster_owners[owners_len].seq_at = at;
          c->cluster_owners[owners_len].body_idx = bidx;
          owners_len++;
          if (c->body_stamp[bidx] != stamp) {
            c->body_stamp[bidx] = stamp;
            c->body_count[bidx] = 1u;
          } else {
            c->body_count[bidx]++;
          }
        }
      }
      for (j = 0; j < owners_len; j++) {
        if (c->body_count[c->cluster_owners[j].body_idx] == 1u) {
          c->kept_seqs[c->kept_seqs_len++] = c->seqs[c->cluster_owners[j].seq_at];
        }
      }
    }
    index = stop + 1u;
  }
  return 1;
}

static int titan_browsertrace_dwarf_map(lua_State *L) {
  static const unsigned char WASM_HEADER[8] = { 0, 'a', 's', 'm', 1, 0, 0, 0 };
  static const char URL_NAME[] = "sourceMappingURL";
  static const char JSON_PREFIX[] = "{\"version\":3,\"sources\":[";
  static const char JSON_MID[]    = "],\"names\":[],\"mappings\":\"";
  static const char JSON_SUFFIX[] = "\"}";

  const unsigned char *wasm;
  size_t wasm_len = 0, pos = 8u, removed = 0;
  int has_code = 0, has_debug_line = 0;
  size_t code_offset = 0, line_start = 0, line_limit = 0;
  int64_t live_start = 0, live_end = 0;
  bt_dwarf_ctx *c;
  int rc;
  size_t i, s_idx;
  int64_t gen = 0, src = 0, line = 0, col = 0;
  int32_t emitted_count = 0;
  int first_seg = 1;

  const char *map_name;
  size_t map_name_len = 0;
  uint64_t url_payload64, url_sec64, kept_sum64 = 8u, img_len64;
  size_t url_payload_len = 0, url_sec_len = 0, img_len = 0, map_len = 0;
  luaL_Buffer img_buf, map_buf;
  bt_writer w;

  if (lua_type(L, 1) != LUA_TSTRING) {
    lua_pushnil(L);
    lua_pushliteral(L, "invalid Wasm header");
    return 2;
  }
  wasm = (const unsigned char *)lua_tolstring(L, 1, &wasm_len);
  if (wasm_len < 8u || memcmp(wasm, WASM_HEADER, 8u) != 0) {
    lua_pushnil(L);
    lua_pushliteral(L, "invalid Wasm header");
    return 2;
  }
  if ((uint64_t)wasm_len > (uint64_t)TITAN_BT_U32_MAX) {
    lua_pushnil(L);
    lua_pushliteral(L, "Wasm image exceeds u32 offsets");
    return 2;
  }

  c = (bt_dwarf_ctx *)bt_alloc_guard(L, sizeof(*c), bt_dwarf_cleanup);

  /* Step 1: Bounded Wasm section walk. */
  while (pos < wasm_len) {
    unsigned char id = wasm[pos];
    uint32_t size = 0;
    size_t start = 0, finish;
    if (!bt_wasm_u32(wasm, pos + 1u, wasm_len, &size, &start, &c->err)) {
      goto format_error;
    }
    if ((size_t)size > wasm_len - start) {
      c->err = "truncated Wasm section";
      goto format_error;
    }
    finish = start + (size_t)size;
    if (id == 0u) {
      uint32_t nlen = 0;
      size_t payload = 0;
      const unsigned char *name;
      if (!bt_wasm_u32(wasm, start, finish, &nlen, &payload, &c->err)) {
        goto format_error;
      }
      if ((size_t)nlen > finish - payload) {
        c->err = "truncated Wasm custom section name";
        goto format_error;
      }
      name = wasm + payload;
      payload += (size_t)nlen;
      if ((nlen >= 7u && memcmp(name, ".debug_", 7u) == 0) ||
          (nlen == 16u && memcmp(name, URL_NAME, 16u) == 0)) {
        if (nlen == 11u && memcmp(name, ".debug_line", 11u) == 0) {
          if (has_debug_line) {
            c->err = "duplicate .debug_line section";
            goto format_error;
          }
          has_debug_line = 1;
          line_start = payload;
          line_limit = finish;
        }
        removed += finish - pos;
        pos = finish;
        continue;
      }
    } else if (id == 10u) {
      uint32_t count = 0, idx;
      size_t at = 0;
      free(c->bodies);
      c->bodies = NULL;
      c->bodies_len = 0;
      has_code = 1;
      code_offset = start - removed;
      if (!bt_wasm_u32(wasm, start, finish, &count, &at, &c->err)) {
        goto format_error;
      }
      if ((size_t)count > finish - at) {
        c->err = "invalid Wasm function body count";
        goto format_error;
      }
      if (count > 0u) {
        size_t bytes_needed = 0;
        if (!bt_mul_size((size_t)count, sizeof(bt_body), &bytes_needed))
          goto oom_error;
        c->bodies = (bt_body *)malloc(bytes_needed);
        if (c->bodies == NULL) goto oom_error;
        c->bodies_len = (size_t)count;
      }
      for (idx = 0; idx < count; idx++) {
        uint32_t blen = 0;
        if (!bt_wasm_u32(wasm, at, finish, &blen, &at, &c->err))
          goto format_error;
        if ((size_t)blen > finish - at) {
          c->err = "truncated Wasm function body";
          goto format_error;
        }
        c->bodies[idx].start = (uint32_t)(at - start);
        c->bodies[idx].end = (uint32_t)((at - start) + (size_t)blen);
        at += (size_t)blen;
      }
      live_start = (count > 0u) ? (int64_t)c->bodies[0].start : (int64_t)size;
      live_end = (int64_t)size;
    }

    {
      bt_span *grown = (bt_span *)bt_vec_grow_raw(
          c->kept_spans, &c->kept_spans_cap, c->kept_spans_len, 1u,
          sizeof(bt_span));
      if (grown == NULL) goto oom_error;
      c->kept_spans = grown;
    }
    c->kept_spans[c->kept_spans_len].start = pos;
    c->kept_spans[c->kept_spans_len].len = finish - pos;
    c->kept_spans_len++;
    kept_sum64 += (uint64_t)(finish - pos);
    pos = finish;
  }

  if (!has_code) {
    c->err = "Wasm image has no code section";
    goto format_error;
  }
  if (!has_debug_line) {
    c->err = "Wasm image has no .debug_line section";
    goto format_error;
  }

  /* Step 2: DWARF v4 .debug_line VM. */
  rc = bt_parse_debug_line(c, wasm, line_start, line_limit, live_start, live_end);
  if (rc == 0) goto format_error;
  if (rc < 0) goto oom_error;

  /* Step 3: Deterministic disjoint sequence filtering. */
  rc = bt_filter_disjoint(c);
  if (rc < 0) goto oom_error;

  /* Step 4a: Encode JSON sources[] and VLQ mappings into guard-owned buffers. */
  if (c->paths.count > 0) {
    size_t ebytes = 0;
    if (!bt_mul_size(c->paths.count, sizeof(int32_t), &ebytes)) goto oom_error;
    c->emitted_idx = (int32_t *)malloc(ebytes);
    if (c->emitted_idx == NULL) goto oom_error;
    for (i = 0; i < c->paths.count; i++) c->emitted_idx[i] = -1;
  }

  for (s_idx = 0; s_idx < c->kept_seqs_len; s_idx++) {
    bt_seq seq = c->kept_seqs[s_idx];
    size_t r;
    for (r = 0; r < seq.row_count; r++) {
      const bt_row *row = &c->all_rows[seq.row_off + r];
      int64_t next_gen = (int64_t)((uint64_t)code_offset + (uint64_t)row->addr);
      if (!first_seg) {
        if (!bt_buf_putc(&c->mappings_buf, ',')) goto oom_error;
      }
      first_seg = 0;
      if (!bt_encode_vlq(&c->mappings_buf,
                         (int64_t)((uint64_t)next_gen - (uint64_t)gen))) {
        goto oom_error;
      }
      if (row->path_id >= 0) {
        int32_t next_src = c->emitted_idx[row->path_id];
        int64_t next_line = (int64_t)((uint64_t)row->line - UINT64_C(1));
        int64_t next_col = row->col > 1 ? (int64_t)((uint64_t)row->col - UINT64_C(1)) : 0;
        if (next_src < 0) {
          bt_slice ps = c->paths.items[row->path_id];
          next_src = emitted_count++;
          c->emitted_idx[row->path_id] = next_src;
          if (next_src > 0 && !bt_buf_putc(&c->sources_buf, ',')) goto oom_error;
          if (!bt_json_quote(&c->sources_buf, bt_slice_ptr(&c->paths.arena, ps), ps.len))
            goto oom_error;
        }
        if (!bt_encode_vlq(&c->mappings_buf,
                           (int64_t)((uint64_t)(int64_t)next_src - (uint64_t)src)) ||
            !bt_encode_vlq(&c->mappings_buf,
                           (int64_t)((uint64_t)next_line - (uint64_t)line)) ||
            !bt_encode_vlq(&c->mappings_buf,
                           (int64_t)((uint64_t)next_col - (uint64_t)col))) {
          goto oom_error;
        }
        src = (int64_t)next_src;
        line = next_line;
        col = next_col;
      }
      gen = next_gen;
    }
  }

  /* Step 4b: Late map_name validation & Wasm u32 output sizing (matches Lua). */
  if (lua_type(L, 2) != LUA_TSTRING) {
    c->err = "invalid source-map URL";
    goto format_error;
  }
  map_name = lua_tolstring(L, 2, &map_name_len);
  if ((uint64_t)map_name_len > (uint64_t)TITAN_BT_U32_MAX) {
    c->err = "source-map URL exceeds u32 offsets";
    goto format_error;
  }
  url_payload64 = (uint64_t)bt_uleb32_len(16u) + 16u +
                  (uint64_t)bt_uleb32_len((uint32_t)map_name_len) +
                  (uint64_t)map_name_len;
  if (url_payload64 > (uint64_t)TITAN_BT_U32_MAX) {
    c->err = "source-map URL exceeds u32 offsets";
    goto format_error;
  }
  url_sec64 = 1u + (uint64_t)bt_uleb32_len((uint32_t)url_payload64) + url_payload64;
  if (url_sec64 > (uint64_t)TITAN_BT_U32_MAX) {
    c->err = "source-map URL exceeds u32 offsets";
    goto format_error;
  }
  img_len64 = kept_sum64 + url_sec64;
  if (img_len64 > (uint64_t)TITAN_BT_U32_MAX) {
    c->err = "Wasm image exceeds u32 offsets";
    goto format_error;
  }
  if (!bt_u64_to_size(url_payload64, &url_payload_len) ||
      !bt_u64_to_size(url_sec64, &url_sec_len) ||
      !bt_u64_to_size(img_len64, &img_len)) {
    goto oom_error;
  }

  /* Checked JSON map sizing via sizeof(literal) - 1. */
  map_len = sizeof(JSON_PREFIX) - 1u;
  if (!bt_add_size(map_len, c->sources_buf.len, &map_len) ||
      !bt_add_size(map_len, sizeof(JSON_MID) - 1u, &map_len) ||
      !bt_add_size(map_len, c->mappings_buf.len, &map_len) ||
      !bt_add_size(map_len, sizeof(JSON_SUFFIX) - 1u, &map_len)) {
    goto oom_error;
  }

  /* Step 4c: Bounded publication into Lua strings (guard protects on OOM). */
  w.data = (unsigned char *)luaL_buffinitsize(L, &img_buf, img_len);
  w.pos = 0;
  w.cap = img_len;
  if (!bt_w_bytes(&w, WASM_HEADER, 8u)) goto internal_bounds_error;
  for (i = 0; i < c->kept_spans_len; i++) {
    if (!bt_w_bytes(&w, wasm + c->kept_spans[i].start, c->kept_spans[i].len))
      goto internal_bounds_error;
  }
  if (!bt_w_u8(&w, 0u) ||
      !bt_w_uleb32(&w, (uint32_t)url_payload_len) ||
      !bt_w_uleb32(&w, 16u) ||
      !bt_w_bytes(&w, URL_NAME, 16u) ||
      !bt_w_uleb32(&w, (uint32_t)map_name_len) ||
      !bt_w_bytes(&w, map_name, map_name_len) ||
      w.pos != w.cap) {
    goto internal_bounds_error;
  }
  luaL_pushresultsize(&img_buf, w.cap);

  w.data = (unsigned char *)luaL_buffinitsize(L, &map_buf, map_len);
  w.pos = 0;
  w.cap = map_len;
  if (!bt_w_bytes(&w, JSON_PREFIX, sizeof(JSON_PREFIX) - 1u) ||
      !bt_w_bytes(&w, c->sources_buf.data, c->sources_buf.len) ||
      !bt_w_bytes(&w, JSON_MID, sizeof(JSON_MID) - 1u) ||
      !bt_w_bytes(&w, c->mappings_buf.data, c->mappings_buf.len) ||
      !bt_w_bytes(&w, JSON_SUFFIX, sizeof(JSON_SUFFIX) - 1u) ||
      w.pos != w.cap) {
    goto internal_bounds_error;
  }
  luaL_pushresultsize(&map_buf, w.cap);

  bt_dwarf_cleanup(&c->head);
  return 2;

format_error: {
    const char *msg = c->err != NULL ? c->err : "browser trace error";
    lua_pushnil(L);
    lua_pushstring(L, msg);
    bt_dwarf_cleanup(&c->head);
    return 2;
  }

internal_bounds_error:
  bt_dwarf_cleanup(&c->head);
  return luaL_error(L, "internal browsertrace buffer size mismatch");

oom_error:
  bt_dwarf_cleanup(&c->head);
  return luaL_error(L, "not enough memory");
}

/* -------------------------------------------------------------------------- */
/* 3. titan._browsertrace_build_trace(...)                                    */
/* -------------------------------------------------------------------------- */

typedef struct {
  size_t off;
  size_t len;
  int16_t cached_base_idx; /* -2 = unresolved .titan, -1 = non-.titan, >= 0 = base index */
} bt_source_entry;

typedef struct {
  bt_guard_head head;
  bt_buf src_arena;
  bt_source_entry *sources;
  size_t num_sources;
  uint32_t *range_starts;
  uint32_t *range_ends;
  size_t nranges;
  int16_t *first;
  /* Lazy .titan basename table (indexes into src_arena). */
  bt_slice *bases;
  size_t nbases;
  size_t bases_cap;
  uint32_t *base_slots;
  size_t base_slot_cap;
  /* Emitted TTRC rows. */
  uint32_t *pc_deltas;
  size_t pc_cap;
  uint32_t *line_deltas;
  size_t line_cap;
  int16_t *row_sources;
  size_t row_src_cap;
  size_t nrows;
  /* Immutable snapshot of fn_names[1..fn_count] taken before final output allocation. */
  bt_buf fn_arena;
  bt_slice *fn_slices;
  size_t fn_count;
  const char *err;
} bt_trace_ctx;

static void bt_trace_cleanup(bt_guard_head *head) {
  bt_trace_ctx *c = (bt_trace_ctx *)head;
  bt_buf_free(&c->src_arena);
  free(c->sources);      c->sources = NULL;      c->num_sources = 0;
  free(c->range_starts); c->range_starts = NULL;
  free(c->range_ends);   c->range_ends = NULL;   c->nranges = 0;
  free(c->first);        c->first = NULL;
  free(c->bases);        c->bases = NULL;        c->nbases = c->bases_cap = 0;
  free(c->base_slots);   c->base_slots = NULL;   c->base_slot_cap = 0;
  free(c->pc_deltas);    c->pc_deltas = NULL;    c->pc_cap = 0;
  free(c->line_deltas);  c->line_deltas = NULL;  c->line_cap = 0;
  free(c->row_sources);  c->row_sources = NULL;  c->row_src_cap = 0;
  c->nrows = 0;
  bt_buf_free(&c->fn_arena);
  free(c->fn_slices);    c->fn_slices = NULL;    c->fn_count = 0;
}

static int bt_trace_base_rehash(bt_trace_ctx *c, size_t new_cap) {
  size_t i, mask;
  uint32_t *new_slots = (uint32_t *)calloc(new_cap, sizeof(uint32_t));
  if (new_slots == NULL) return 0;
  mask = new_cap - 1u;
  for (i = 0; i < c->nbases; i++) {
    bt_slice s = c->bases[i];
    uint64_t h = bt_fnv1a(bt_slice_ptr(&c->src_arena, s), s.len);
    size_t pos = (size_t)(h & mask);
    while (new_slots[pos] != 0) pos = (pos + 1u) & mask;
    new_slots[pos] = (uint32_t)(i + 1u);
  }
  free(c->base_slots);
  c->base_slots = new_slots;
  c->base_slot_cap = new_cap;
  return 1;
}

/* Returns 1 on success (*out_base in [-1, 32766]), 0 on limit error, -1 on OOM. */
static int bt_trace_base_of(bt_trace_ctx *c, int64_t src_idx, int16_t *out_base) {
  bt_source_entry *ent;
  uint64_t h;
  size_t mask, pos;
  const unsigned char *p;
  size_t len;

  if (src_idx < 0) {
    *out_base = -1;
    return 1;
  }
  ent = &c->sources[(size_t)src_idx];
  if (ent->cached_base_idx >= -1) {
    *out_base = ent->cached_base_idx;
    return 1;
  }
  if (c->base_slot_cap == 0 || (c->nbases + 1u) * 2u > c->base_slot_cap) {
    size_t next_cap = c->base_slot_cap > 0 ? c->base_slot_cap * 2u : 64u;
    if (next_cap <= c->base_slot_cap || !bt_trace_base_rehash(c, next_cap))
      return -1;
  }
  len = ent->len;
  p = len > 0 ? c->src_arena.data + ent->off : NULL;
  h = bt_fnv1a(p, len);
  mask = c->base_slot_cap - 1u;
  pos = (size_t)(h & mask);
  while (c->base_slots[pos] != 0) {
    uint32_t idx = c->base_slots[pos] - 1u;
    bt_slice s = c->bases[idx];
    if (s.len == len && (len == 0 || memcmp(c->src_arena.data + s.off, p, len) == 0)) {
      ent->cached_base_idx = (int16_t)idx;
      *out_base = (int16_t)idx;
      return 1;
    }
    pos = (pos + 1u) & mask;
  }
  if (c->nbases >= TITAN_BT_TABLE_BASES) {
    c->err = "too many Titan source names for the trace table";
    return 0;
  }
  {
    bt_slice *grown = (bt_slice *)bt_vec_grow_raw(
        c->bases, &c->bases_cap, c->nbases, 1u, sizeof(bt_slice));
    if (grown == NULL) return -1;
    c->bases = grown;
  }
  c->bases[c->nbases].off = ent->off;
  c->bases[c->nbases].len = len;
  c->base_slots[pos] = (uint32_t)(c->nbases + 1u);
  ent->cached_base_idx = (int16_t)c->nbases;
  *out_base = (int16_t)c->nbases;
  c->nbases++;
  return 1;
}

static int bt_decode_vlq(const unsigned char *bytes, size_t *io_pos, size_t len,
                         int64_t *out_val, const char **err) {
  size_t pos = *io_pos;
  signed char d;
  uint64_t result, scale;
  int step;
  if (pos >= len) {
    *err = "invalid source-map VLQ";
    return 0;
  }
  d = BT_BASE64_DEC[bytes[pos]];
  if (d < 0) {
    *err = "invalid source-map VLQ";
    return 0;
  }
  pos++;
  if (d < 32) {
    *io_pos = pos;
    *out_val = (d & 1) == 0 ? (int64_t)(d >> 1) : -(int64_t)(d >> 1);
    return 1;
  }
  result = (uint64_t)(d & 31);
  scale = 32u;
  for (step = 2; step <= 7; step++) {
    if (pos >= len) {
      *err = "invalid source-map VLQ";
      return 0;
    }
    d = BT_BASE64_DEC[bytes[pos]];
    if (d < 0) {
      *err = "invalid source-map VLQ";
      return 0;
    }
    pos++;
    result += (uint64_t)(d & 31) * scale;
    if (result > UINT64_C(2) * (uint64_t)TITAN_BT_U32_MAX + UINT64_C(1)) {
      *err = "source-map VLQ overflows";
      return 0;
    }
    if (d < 32) {
      int64_t mag = (int64_t)(result >> 1);
      *io_pos = pos;
      *out_val = (result & UINT64_C(1)) == 0 ? mag : -mag;
      return 1;
    }
    scale <<= 5;
  }
  *err = "source-map VLQ is too long";
  return 0;
}

typedef struct {
  size_t body;
  uint32_t last_pc;
  uint32_t last_line;
  int16_t state_source;
  uint32_t state_line;
  int has_pending;
  uint32_t pending_pc;
  int64_t pending_source;
  uint32_t pending_line;
} bt_visit_state;

static int bt_trace_flush(bt_trace_ctx *c, bt_visit_state *v) {
  int16_t base = -1;
  uint32_t line;
  int rc;
  if (!v->has_pending) return 1;
  rc = bt_trace_base_of(c, v->pending_source, &base);
  if (rc <= 0) return rc;
  line = (base >= 0) ? (v->pending_line + 1u) : 0u;
  if (base >= 0 && c->first[v->body] < 0) c->first[v->body] = base;
  if (base != v->state_source || (base >= 0 && line != v->state_line)) {
    uint32_t row_line = (base >= 0) ? line : v->last_line;
    if ((uint64_t)c->nrows >= (uint64_t)TITAN_BT_U32_MAX) {
      c->err = "trace table row count exceeds u32";
      return 0;
    }
    {
      uint32_t *grown_pc = (uint32_t *)bt_vec_grow_raw(
          c->pc_deltas, &c->pc_cap, c->nrows, 1u, sizeof(uint32_t));
      uint32_t *grown_line;
      int16_t *grown_src;
      if (grown_pc == NULL) return -1;
      c->pc_deltas = grown_pc;
      grown_line = (uint32_t *)bt_vec_grow_raw(
          c->line_deltas, &c->line_cap, c->nrows, 1u, sizeof(uint32_t));
      if (grown_line == NULL) return -1;
      c->line_deltas = grown_line;
      grown_src = (int16_t *)bt_vec_grow_raw(
          c->row_sources, &c->row_src_cap, c->nrows, 1u, sizeof(int16_t));
      if (grown_src == NULL) return -1;
      c->row_sources = grown_src;
    }
    c->pc_deltas[c->nrows] = v->pending_pc - v->last_pc;
    c->line_deltas[c->nrows] = row_line - v->last_line;
    c->row_sources[c->nrows] = base;
    c->nrows++;
    v->last_pc = v->pending_pc;
    v->last_line = row_line;
    v->state_source = base;
    v->state_line = line;
  }
  v->has_pending = 0;
  return 1;
}

static int titan_browsertrace_build_trace(lua_State *L) {
  static const unsigned char TABLE_MAGIC[4] = { 'T', 'T', 'R', 'C' };
  const unsigned char *mdata;
  size_t mlen = 0, id_len = 0, i;
  lua_Integer num_names_i, imports_i, fn_count_i;
  uint32_t imports = 0, fn_count = 0;
  char identity[64];
  lua_Unsigned raw_sources, raw_ranges;
  size_t num_sources = 0, nranges = 0;
  uint32_t prev_end = 0;
  bt_trace_ctx *c;
  bt_visit_state vst;
  size_t pos = 0;
  int64_t source = 0, line = 0, column = 0, name = 0, generated = 0;
  int rc;
  uint64_t str_bytes64 = 0, offset_count64 = 0;
  size_t offset_count = 0, str_bytes = 0, total_size = 0, tmp_sz = 0;
  uint32_t prev_gap = 0, cur_off = 0;
  luaL_Buffer out_buf;
  bt_writer w;

  /* Strict no-coercion argument type checks. */
  if (lua_type(L, 1) != LUA_TSTRING) return luaL_argerror(L, 1, "string expected");
  if (lua_type(L, 2) != LUA_TTABLE) return luaL_argerror(L, 2, "table expected");
  if (!lua_isinteger(L, 3)) return luaL_argerror(L, 3, "integer expected");
  if (lua_type(L, 4) != LUA_TTABLE) return luaL_argerror(L, 4, "table expected");
  if (lua_type(L, 5) != LUA_TSTRING) return luaL_argerror(L, 5, "string expected");
  if (!lua_isinteger(L, 6)) return luaL_argerror(L, 6, "integer expected");
  if (lua_type(L, 7) != LUA_TTABLE) return luaL_argerror(L, 7, "table expected");
  if (!lua_isinteger(L, 8)) return luaL_argerror(L, 8, "integer expected");

  mdata = (const unsigned char *)lua_tolstring(L, 1, &mlen);
  num_names_i = lua_tointeger(L, 3);
  if (num_names_i < 0) return luaL_argerror(L, 3, "nonnegative integer expected");
  {
    const char *id_ptr = lua_tolstring(L, 5, &id_len);
    int id_ok = (id_len == 64u);
    for (i = 0; id_ok && i < 64u; i++) {
      unsigned char ch = (unsigned char)id_ptr[i];
      if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) id_ok = 0;
    }
    if (!id_ok) {
      lua_pushnil(L);
      lua_pushliteral(L, "invalid browser trace image identity");
      return 2;
    }
    memcpy(identity, id_ptr, 64u);
  }
  imports_i = lua_tointeger(L, 6);
  if (!bt_i64_to_u32(imports_i, &imports)) {
    lua_pushnil(L);
    lua_pushliteral(L, "invalid x_titan_function_imports");
    return 2;
  }
  fn_count_i = lua_tointeger(L, 8);

  raw_sources = lua_rawlen(L, 2);
  raw_ranges = lua_rawlen(L, 4);
  if ((uint64_t)raw_sources > (uint64_t)TITAN_BT_U32_MAX ||
      !bt_u64_to_size((uint64_t)raw_sources, &num_sources) ||
      (uint64_t)raw_ranges > (uint64_t)TITAN_BT_U32_MAX ||
      !bt_u64_to_size((uint64_t)raw_ranges, &nranges)) {
    return luaL_error(L, "not enough memory");
  }

  c = (bt_trace_ctx *)bt_alloc_guard(L, sizeof(*c), bt_trace_cleanup);

  /* Snapshot sources[] basenames into guard-owned src_arena up front. */
  if (num_sources > 0) {
    size_t sbytes = 0;
    if (!bt_mul_size(num_sources, sizeof(bt_source_entry), &sbytes))
      goto oom_error;
    c->sources = (bt_source_entry *)malloc(sbytes);
    if (c->sources == NULL) goto oom_error;
    c->num_sources = num_sources;
    for (i = 0; i < num_sources; i++) {
      const unsigned char *sp;
      size_t slen = 0;
      lua_rawgeti(L, 2, (lua_Integer)(i + 1u));
      if (lua_type(L, -1) != LUA_TSTRING) {
        lua_pop(L, 1);
        c->err = "invalid source-map sources entry";
        goto format_error;
      }
      sp = (const unsigned char *)lua_tolstring(L, -1, &slen);
      if (slen >= 6u && memcmp(sp + slen - 6u, ".titan", 6u) == 0) {
        size_t bstart = slen;
        while (bstart > 0 && sp[bstart - 1u] != '/' && sp[bstart - 1u] != '\\') {
          bstart--;
        }
        c->sources[i].off = c->src_arena.len;
        c->sources[i].len = slen - bstart;
        c->sources[i].cached_base_idx = -2;
        if (!bt_buf_append(&c->src_arena, sp + bstart, slen - bstart)) {
          lua_pop(L, 1);
          goto oom_error;
        }
      } else {
        c->sources[i].off = 0;
        c->sources[i].len = 0;
        c->sources[i].cached_base_idx = -1;
      }
      lua_pop(L, 1);
    }
  }

  /* Snapshot ranges[] into guard-owned C arrays up front. */
  if (nranges > 0) {
    size_t rbytes = 0, fbytes = 0;
    if (!bt_mul_size(nranges, sizeof(uint32_t), &rbytes) ||
        !bt_mul_size(nranges, sizeof(int16_t), &fbytes)) {
      goto oom_error;
    }
    c->range_starts = (uint32_t *)malloc(rbytes);
    c->range_ends = (uint32_t *)malloc(rbytes);
    c->first = (int16_t *)malloc(fbytes);
    if (c->range_starts == NULL || c->range_ends == NULL || c->first == NULL)
      goto oom_error;
    c->nranges = nranges;
    for (i = 0; i < nranges; i++) {
      lua_Integer s_i, e_i;
      uint32_t s_u = 0, e_u = 0;
      int s_ok, e_ok;
      lua_rawgeti(L, 4, (lua_Integer)(i + 1u));
      if (lua_type(L, -1) != LUA_TTABLE) {
        lua_pop(L, 1);
        c->err = "invalid x_titan_function_ranges entry";
        goto format_error;
      }
      lua_rawgeti(L, -1, 1);
      s_ok = lua_isinteger(L, -1);
      s_i = s_ok ? lua_tointeger(L, -1) : -1;
      lua_pop(L, 1);
      lua_rawgeti(L, -1, 2);
      e_ok = lua_isinteger(L, -1);
      e_i = e_ok ? lua_tointeger(L, -1) : -1;
      lua_pop(L, 2);
      if (!s_ok || !e_ok || !bt_i64_to_u32(s_i, &s_u) ||
          !bt_i64_to_u32(e_i, &e_u) || s_u < prev_end || s_u >= e_u) {
        c->err = "invalid x_titan_function_ranges entry";
        goto format_error;
      }
      c->range_starts[i] = s_u;
      c->range_ends[i] = e_u;
      c->first[i] = -1;
      prev_end = e_u;
    }
  }

  /* Step 2: Walk mappings VLQ stream + inline trace_table visit/flush. */
  memset(&vst, 0, sizeof(vst));
  vst.state_source = -1;
  while (pos < mlen) {
    if (mdata[pos] == ';') {
      size_t k;
      for (k = pos; k < mlen; k++) {
        if (mdata[k] != ';') {
          c->err = "invalid generated source-map line";
          goto format_error;
        }
      }
      break;
    } else {
      int64_t delta = 0, ds = 0, dl = 0, dc = 0, dn = 0;
      int count = 0;
      if (!bt_decode_vlq(mdata, &pos, mlen, &delta, &c->err)) goto format_error;
      if (delta < 0 || generated > (int64_t)TITAN_BT_U32_MAX - delta) {
        c->err = "nonmonotonic or overflowing generated offset";
        goto format_error;
      }
      generated += delta;
      while (pos < mlen && mdata[pos] != ',' && mdata[pos] != ';') {
        int64_t field = 0;
        count++;
        if (!bt_decode_vlq(mdata, &pos, mlen, &field, &c->err))
          goto format_error;
        if (count == 1) ds = field;
        else if (count == 2) dl = field;
        else if (count == 3) dc = field;
        else if (count == 4) dn = field;
        else {
          c->err = "invalid source-map segment arity";
          goto format_error;
        }
      }
      if (count != 0 && count != 3 && count != 4) {
        c->err = "invalid source-map segment arity";
        goto format_error;
      }
      if (count > 0) {
        source += ds;
        line += dl;
        column += dc;
        if (source < 0 || (uint64_t)source >= (uint64_t)num_sources) {
          c->err = "source-map source index is out of range";
          goto format_error;
        }
        if (line < 0 || line >= (int64_t)TITAN_BT_U32_MAX ||
            column < 0 || column > (int64_t)TITAN_BT_U32_MAX) {
          c->err = "source-map original location is out of range";
          goto format_error;
        }
        if (count == 4) {
          name += dn;
          if (name < 0 || name >= num_names_i) {
            c->err = "source-map name index is out of range";
            goto format_error;
          }
        }
      }

      /* Inline visit(generated, count > 0 ? source : -1, line). */
      if (vst.has_pending && (uint32_t)generated != vst.pending_pc) {
        rc = bt_trace_flush(c, &vst);
        if (rc == 0) goto format_error;
        if (rc < 0) goto oom_error;
      }
      while (vst.body < c->nranges && (uint32_t)generated >= c->range_ends[vst.body]) {
        vst.body++;
        vst.state_source = -1;
        vst.state_line = 0;
      }
      if (vst.body < c->nranges && (uint32_t)generated >= c->range_starts[vst.body]) {
        vst.has_pending = 1;
        vst.pending_pc = (uint32_t)generated;
        vst.pending_source = count > 0 ? source : -1;
        vst.pending_line = (uint32_t)line;
      }

      if (pos < mlen && mdata[pos] == ',') {
        pos++;
        if (pos >= mlen || mdata[pos] == ',' || mdata[pos] == ';') {
          c->err = "empty source-map segment";
          goto format_error;
        }
      }
    }
  }

  rc = bt_trace_flush(c, &vst);
  if (rc == 0) goto format_error;
  if (rc < 0) goto oom_error;

  /* Step 3: Post-mappings count check (exact precedence match to browsertrace.lua). */
  if (!bt_i64_to_u32(fn_count_i, &fn_count) ||
      (uint64_t)fn_count != (uint64_t)imports + (uint64_t)c->nranges) {
    c->err = "trace names do not match the image's functions";
    goto format_error;
  }

  /* Step 4: Snapshot fn_names[1..fn_count] into guard-owned fn_arena BEFORE
  ** any allocating Lua publication call (luaL_buffinitsize). */
  for (i = 0; i < c->nbases; i++) {
    str_bytes64 += (uint64_t)c->bases[i].len;
    if (str_bytes64 > (uint64_t)TITAN_BT_U32_MAX) {
      c->err = "trace table string pool exceeds u32";
      goto format_error;
    }
  }
  if (fn_count > 0u) {
    size_t fn_count_sz = 0, fsbytes = 0;
    if (!bt_u64_to_size((uint64_t)fn_count, &fn_count_sz) ||
        !bt_mul_size(fn_count_sz, sizeof(bt_slice), &fsbytes)) {
      goto oom_error;
    }
    c->fn_slices = (bt_slice *)malloc(fsbytes);
    if (c->fn_slices == NULL) goto oom_error;
    c->fn_count = fn_count_sz;
    for (i = 0; i < fn_count_sz; i++) {
      lua_rawgeti(L, 7, (lua_Integer)(i + 1u));
      if (lua_type(L, -1) == LUA_TSTRING) {
        size_t flen = 0;
        const char *fp = lua_tolstring(L, -1, &flen);
        str_bytes64 += (uint64_t)flen;
        if (str_bytes64 > (uint64_t)TITAN_BT_U32_MAX) {
          lua_pop(L, 1);
          c->err = "trace table string pool exceeds u32";
          goto format_error;
        }
        c->fn_slices[i].off = c->fn_arena.len;
        c->fn_slices[i].len = flen;
        if (!bt_buf_append(&c->fn_arena, fp, flen)) {
          lua_pop(L, 1);
          goto oom_error;
        }
      } else {
        c->fn_slices[i].off = 0;
        c->fn_slices[i].len = 0;
      }
      lua_pop(L, 1);
    }
  }

  /* Checked TTRC output sizing. */
  offset_count64 = (uint64_t)c->nbases + (uint64_t)fn_count + UINT64_C(1);
  if (!bt_u64_to_size(offset_count64, &offset_count) ||
      !bt_u64_to_size(str_bytes64, &str_bytes)) {
    goto oom_error;
  }
  total_size = 4u + 4u + 64u + 20u; /* magic + version + identity + 5 header u32s */
  if (!bt_mul_size(c->nranges, 10u, &tmp_sz) || /* gaps(4)+lengths(4)+first(2) */
      !bt_add_size(total_size, tmp_sz, &total_size) ||
      !bt_mul_size(c->nrows, 10u, &tmp_sz) ||   /* pc(4)+line(4)+sources(2) */
      !bt_add_size(total_size, tmp_sz, &total_size) ||
      !bt_mul_size(offset_count, 4u, &tmp_sz) ||
      !bt_add_size(total_size, tmp_sz, &total_size) ||
      !bt_add_size(total_size, str_bytes, &total_size)) {
    goto oom_error;
  }

  /* Bounded TTRC publication from guard-owned snapshots only (zero Lua reads). */
  w.data = (unsigned char *)luaL_buffinitsize(L, &out_buf, total_size);
  w.pos = 0;
  w.cap = total_size;
  if (!bt_w_bytes(&w, TABLE_MAGIC, 4u) ||
      !bt_w_u32_le(&w, 1u) ||
      !bt_w_bytes(&w, identity, 64u) ||
      !bt_w_u32_le(&w, imports) ||
      !bt_w_u32_le(&w, (uint32_t)c->nranges) ||
      !bt_w_u32_le(&w, (uint32_t)c->nrows) ||
      !bt_w_u32_le(&w, (uint32_t)c->nbases) ||
      !bt_w_u32_le(&w, (uint32_t)str_bytes)) {
    goto internal_bounds_error;
  }
  for (i = 0; i < c->nranges; i++) {
    if (!bt_w_u32_le(&w, c->range_starts[i] - prev_gap))
      goto internal_bounds_error;
    prev_gap = c->range_ends[i];
  }
  for (i = 0; i < c->nranges; i++) {
    if (!bt_w_u32_le(&w, c->range_ends[i] - c->range_starts[i]))
      goto internal_bounds_error;
  }
  for (i = 0; i < c->nrows; i++) {
    if (!bt_w_u32_le(&w, c->pc_deltas[i])) goto internal_bounds_error;
  }
  for (i = 0; i < c->nrows; i++) {
    if (!bt_w_u32_le(&w, c->line_deltas[i])) goto internal_bounds_error;
  }
  for (i = 0; i < c->nbases; i++) {
    if (!bt_w_u32_le(&w, cur_off)) goto internal_bounds_error;
    cur_off += (uint32_t)c->bases[i].len;
  }
  for (i = 0; i < c->fn_count; i++) {
    if (!bt_w_u32_le(&w, cur_off)) goto internal_bounds_error;
    cur_off += (uint32_t)c->fn_slices[i].len;
  }
  if (!bt_w_u32_le(&w, cur_off)) goto internal_bounds_error;
  for (i = 0; i < c->nrows; i++) {
    if (!bt_w_i16_le(&w, c->row_sources[i])) goto internal_bounds_error;
  }
  for (i = 0; i < c->nranges; i++) {
    if (!bt_w_i16_le(&w, c->first[i])) goto internal_bounds_error;
  }
  for (i = 0; i < c->nbases; i++) {
    if (!bt_w_bytes(&w, bt_slice_ptr(&c->src_arena, c->bases[i]), c->bases[i].len))
      goto internal_bounds_error;
  }
  for (i = 0; i < c->fn_count; i++) {
    if (!bt_w_bytes(&w, bt_slice_ptr(&c->fn_arena, c->fn_slices[i]), c->fn_slices[i].len))
      goto internal_bounds_error;
  }
  if (w.pos != w.cap) goto internal_bounds_error;

  luaL_pushresultsize(&out_buf, w.cap);
  bt_trace_cleanup(&c->head);
  return 1;

format_error: {
    const char *msg = c->err != NULL ? c->err : "browser trace error";
    lua_pushnil(L);
    lua_pushstring(L, msg);
    bt_trace_cleanup(&c->head);
    return 2;
  }

internal_bounds_error:
  bt_trace_cleanup(&c->head);
  return luaL_error(L, "internal browsertrace buffer size mismatch");

oom_error:
  bt_trace_cleanup(&c->head);
  return luaL_error(L, "not enough memory");
}

/* Registers the GC guard metatable and attaches the three internal helpers
** onto the `titan` module table at stack top (-1). */
static void titan_browsertrace_register(lua_State *L) {
  if (luaL_newmetatable(L, TITAN_BT_GUARD_TYPE)) {
    lua_pushcfunction(L, bt_guard_gc);
    lua_setfield(L, -2, "__gc");
  }
  lua_pop(L, 1);
  lua_pushcfunction(L, titan_browsertrace_dwarf_map);
  lua_setfield(L, -2, "_browsertrace_dwarf_map");
  lua_pushcfunction(L, titan_browsertrace_build_trace);
  lua_setfield(L, -2, "_browsertrace_build_trace");
  lua_pushcfunction(L, titan_browsertrace_scan_json_string);
  lua_setfield(L, -2, "_browsertrace_scan_json_string");
}

#endif /* TITAN_BROWSERTRACE_H */
