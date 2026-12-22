/* Wire primitives for LLVM-emitted nominal callbacks. The generated caller
 * selects the active arm and typed field addresses, owns the directory and
 * orders every decode before construction. Nothing here looks up a layout. */
#include "abi3_values.h"

void titan_wire_enter(lua_State *L, TitanCodecState *state, Udata *object,
                      const TitanCodecPath *parent, int depth, TitanCodecPath *path) {
    titan_codec_depth(L, depth);
    titan_codec_enter(L, state, parent, object);
    path->object = obj2gco(object);
    path->parent = parent;
    titan_codec_reserve(L, 2);
    setuvalue(L, s2v(L->top.p), object);
    L->top.p++;
}

void titan_wire_leave(lua_State *L) { lua_pop(L, 1); }

int64_t titan_wire_begin(lua_State *L, TitanCodecState *state, int number) {
    return titan_codec_begin(L, state, (int64_t)number * 8 + 2);
}

void titan_wire_end(lua_State *L, TitanCodecState *state, int64_t mark) {
    titan_codec_end(L, state, mark);
}

void titan_wire_depth(lua_State *L, int depth) { titan_codec_depth(L, depth); }

/* Directory width limits every record/variant to fewer than 19000 fields,
 * so the field ordinal equals the protobuf field number. Only union selectors
 * can reach the reserved number interval; the generated caller skips it. */
void titan_wire_put(lua_State *L, TitanCodecState *state, const TitanWireField *plan,
                    const TValue *item, const TitanCodecPath *path, int depth, const void *array) {
    const int index = plan->index;
    const int64_t key = (int64_t)index * 8;
    if (plan->kind == TITAN_TYPE_C_ARRAY) {
        titan_codec_put_c_array_field(L, state, array, plan->count, index, &plan->profile, depth);
        return;
    }
    if (ttisnil(item)) return;
    switch (plan->kind) {
    case TITAN_TYPE_BOOLEAN:
        titan_codec_put_varint(L, state->buf, key, ttistrue(item));
        return;
    case TITAN_TYPE_INTEGER:
        titan_codec_put_varint(L, state->buf, key, titan_codec_zigzag(ivalue(item)));
        return;
    case TITAN_TYPE_FLOAT:
        titan_codec_put_double(L, state->buf, key + 1, fltvalue(item));
        return;
    case TITAN_TYPE_STRING:
        titan_codec_put_string(L, state->buf, key + 2, item);
        return;
    case TITAN_TYPE_VALUE:
        titan_codec_put_value(L, state, item, index, path, depth, plan->owner, plan->variant, index);
        return;
    case TITAN_TYPE_NOMINAL:
        titan_codec_put_nominal(L, state, item, plan->nominal, plan->detail, index, path,
                                depth, plan->owner, plan->variant, index);
        return;
    case TITAN_TYPE_ARRAY: {
        const int mode = plan->qualifier == TITAN_CODEC_CONST_MAYBE ? -1 : plan->qualifier;
        if (titan_codec_try_put_packed_array_field(L, state, titan_array_require_backing(item),
                                                   mode, plan->detail, index, depth)) return;
        break;
    }
    case TITAN_TYPE_OWNED_ARRAY:
        titan_codec_put_owned_c_field(L, state, uvalue(item), index, &plan->profile, depth);
        return;
    }
    /* A freshly projected aggregate is not necessarily a child of `object`.
     * Pin it before the handoff, which can enter Titan and move the stack. */
    titan_value_push(L, item);
    titan_codec_encode_handoff(L, state, TITAN_CODEC_ENCODE_FIELD, plan->owner,
                              plan->variant, index, index, path, depth, item);
    lua_pop(L, 1);
}

int titan_wire_select(lua_State *L, TitanCodecState *state, const char *name,
                      const uint8_t *data, size_t length, int depth, int count, TitanCodecField *arm) {
    uint32_t selected = titan_codec_select_union(L, data, length, count, arm);
    if (selected) titan_codec_depth(L, depth);
    else {
        /* Repeated or replaced arms need reflective merge semantics. */
        titan_codec_reserve(L, 1);
        titan_codec_decode_handoff(L, state, TITAN_CODEC_DECODE_NOMINAL, name, 0, 0, 0, data, length, depth);
    }
    return (int)selected;
}

void titan_wire_parse(lua_State *L, const uint8_t *data, size_t length, TitanCodecField *fields,
                      int count, int depth) {
    titan_codec_parse(L, data, length, fields, count);
    titan_codec_depth(L, depth);
    if (count) titan_codec_depth(L, depth + 1);
}

/* Leave one protected projection on the Lua stack. A positive result means
 * that a fixed C member was decoded directly into its final destination. */
int titan_wire_get(lua_State *L, TitanCodecState *state, const TitanWireField *plan,
                   Udata *module, const uint8_t *data, size_t length, const TitanCodecField *fields,
                   int depth, ptrdiff_t scratch, void *array) {
    int index = plan->index;
    const TitanCodecField *field = fields + index - 1;
    titan_codec_reserve(L, 1);
    if (!field->count && (plan->optional || plan->kind == TITAN_TYPE_NIL)) {
        lua_pushnil(L);
        return 0;
    }
    if (plan->kind && plan->kind != TITAN_TYPE_VALUE) titan_codec_need(L, field, index);
    switch (plan->kind) {
    case TITAN_TYPE_BOOLEAN: lua_pushboolean(L, titan_codec_get_boolean(L, field)); return 0;
    case TITAN_TYPE_INTEGER: lua_pushinteger(L, titan_codec_get_integer(L, field)); return 0;
    case TITAN_TYPE_FLOAT: lua_pushnumber(L, titan_codec_get_float(L, field, data)); return 0;
    case TITAN_TYPE_STRING: {
        TString *text = titan_codec_get_string(L, field, data);
        setsvalue2s(L, L->top.p, text);
        L->top.p++;
        luaC_checkGC(L);
        return 0;
    }
    case TITAN_TYPE_VALUE:
        titan_codec_get_value(L, state, field, index, data, length, depth, plan->owner,
                              plan->variant, index, scratch);
        return 0;
    case TITAN_TYPE_NOMINAL:
        titan_codec_get_nominal(L, state, &module->uv[plan->slot].uv, plan->nominal, plan->detail,
                                field, index, data, length, depth, plan->owner, plan->variant, index, scratch);
        return 0;
    }
    if (field->count == 1 && field->wire == 2) {
        const uint8_t *slice = data + field->offset;
        switch (plan->kind) {
        case TITAN_TYPE_ARRAY: {
            Table *mutable_mt, *const_mt;
            titan_array_metatables(L, &mutable_mt, &const_mt);
            const TValue *writer = plan->slot >= 0 ? &module->uv[plan->slot].uv : NULL;
            Table *backing = titan_codec_try_get_packed_array(L, slice, field->length, plan->detail,
                                plan->qualifier, mutable_mt, const_mt, writer, depth);
            if (!backing) break;
            setuvalue(L, s2v(L->top.p - 1), titan_array_require_proxy(backing));
            luaC_checkGC(L);
            return 0;
        }
        case TITAN_TYPE_OWNED_ARRAY:
            titan_codec_decode_owned_c_data(L, slice, field->length, hvalue(&module->uv[plan->slot].uv),
                                            &plan->profile, depth);
            return 0;
        case TITAN_TYPE_C_ARRAY:
            if (titan_codec_try_get_packed_c_array(L, slice, field->length, array, plan->count,
                                                   &plan->profile, depth)) {
                lua_pushnil(L);
                return 1;
            }
            break;
        }
    }
    titan_codec_decode_field(L, state, plan->owner, plan->variant, index, index, field,
                             data, length, depth, scratch);
    return 0;
}
