#ifndef TITAN_TEST_CODEC_ROUNDTRIP_H
#define TITAN_TEST_CODEC_ROUNDTRIP_H
#include "titan.h"

/* Only the runtime ABI is available. No reflective handoff or resource
 * overrides may be needed to service these generated fast paths. */
static int roundtrip(lua_State *L) {
    TValue item = lua_totvalue(L, 1), none = {0};
    setnilvalue(&none);
    const TitanTransferCodec *codec = titan_codec_find(L, none, item);
    if (!codec) return 0;
    uint8_t bytes[512];
    titan_protobuf_buffer buf;
    titan_protobuf_buf_init(&buf, bytes, 0, sizeof(bytes), NULL, NULL);
    titan_codec_encode_root(L, none, none, 0, none, &buf, codec, item);
    if (lua_gettop(L) != 1) return luaL_error(L, "leaked encoder root");
    TValue mt;
    sethvalue(L, &mt, uvalue(&item)->metatable);
    titan_codec_decode_nominal(L, none, none, none, none, codec, mt, bytes, buf.length, 1);
    if (lua_gettop(L) != 2) return luaL_error(L, "leaked decoder root");
    lua_pushlstring(L, (const char *)bytes, buf.length);
    return 2;
}
#endif
