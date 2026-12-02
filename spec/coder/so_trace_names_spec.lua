-- Cross-module trace-name coverage for the `.so`-ONLY import path.
--
-- libbacktrace reports a native frame's MANGLED C symbol; the coder emits, in
-- each module's `_init`, a name table mapping that symbol to the qualified Titan
-- name (`<module>.<func>`), MERGED into a shared registry sub-table. Because
-- every loaded module's `_init` runs and merges (statically-linked AND dlopened
-- `.so` dependencies alike), a frame from a dlopened `.so` dependency must still
-- symbolize to its qualified name in an error trace.
--
-- This spec builds the raising function's module as a `.so`-ONLY dependency (its
-- `.titan` source never reaches the source path, so it is resolved via dlopen,
-- not statically linked — see build_so_chain) and asserts the trace shows the
-- dep's qualified `<module>.<func>` name, proving the cross-`.so` name merge.
local h = require 'spec.support.helpers'
local platform = require 'titan-compiler.platform'
local build_so_chain, call = h.build_so_chain, h.call


describe(".so-only cross-module trace names", function()
    after_each(function ()
        if platform.windows then return end
        os.execute("rm -rf *.o *.so *.dSYM")
        os.execute("rm -f *.c")
    end)

    it("shows the qualified <module>.<func> name for a frame from a dlopened .so dep",
       function ()
        local ok, err = build_so_chain({
            { name = "dfoo", src = [[
                function kaboom(): integer
                    raise "from-dfoo"
                    return 0
                end
            ]] },
            { name = "dbar", src = [[
                local foo = import "dfoo"
                function go(): integer
                    return foo.kaboom()
                end
            ]] },
        })
        assert.truthy(ok, err)
        local rok, out = call("dbar", [[
            local titan = require 'titan'
            local ok, err = pcall(dbar.go)
            assert(not ok, "expected the .so dep's raise to propagate")
            assert(err == "from-dfoo", "wrong error value: " .. tostring(err))
            local bt = titan.backtrace()
            -- the raising frame lives in the dlopened dfoo.so; its qualified name
            -- is only present if dfoo's _init merged its names into the shared
            -- registry table across the .so boundary
            assert(bt:find("in dfoo.kaboom", 1, true),
                   "missing qualified .so-dep frame name\n" .. bt)
            -- and the caller's own frame is qualified too
            assert(bt:find("in dbar.go", 1, true),
                   "missing caller frame\n" .. bt)
        ]])
        assert.truthy(rok, out)
    end)

    it("symbolizes a .so that is dlopened after libbacktrace has already snapshotted",
       function ()
        local ok, err = build_so_chain({
            { name = "btfirst", src = [[
                function boom(): integer
                    raise "first"
                    return 0
                end
            ]] },
            { name = "btsecond", src = [[
                function boom(): integer
                    raise "second"
                    return 0
                end
            ]] },
        })
        assert.truthy(ok, err)
        local rok, out = call("btfirst", [[
            local titan = require 'titan'
            local ok1, err1 = pcall(btfirst.boom)
            assert(not ok1 and err1 == "first")
            local t1 = titan.backtrace()
            assert(t1:find("in btfirst.boom", 1, true),
                   "first trace did not symbolize btfirst\n" .. tostring(t1))

            -- This require dlopens btsecond AFTER the previous trace forced
            -- libbacktrace to create/snapshot its state. loadlib must invalidate
            -- that state on the slow dlopen path, or btsecond's native frames are
            -- unsymbolized and get filtered out.
            local second = require 'btsecond'
            local ok2, err2 = pcall(second.boom)
            assert(not ok2 and err2 == "second")
            local t2 = titan.backtrace()
            assert(t2:find("in btsecond.boom", 1, true),
                   "post-dlopen trace did not symbolize btsecond\n" .. tostring(t2))
            assert(not t2:find("in btfirst.boom", 1, true),
                   "post-dlopen trace kept the previous module's frame\n" .. t2)
        ]])
        assert.truthy(rok, out)
    end)

    it("resymbolizes a Lua-required plugin called under an older module's handler",
       function ()
        local ok, err = build_so_chain({
            { name = "bthost", src = [[
                function boom(): integer
                    raise "host"
                    return 0
                end
                function apply(f: function (): integer): integer
                    return f()
                end
            ]] },
            { name = "btplugin", src = [[
                function boom(): integer
                    raise "plugin"
                    return 0
                end
            ]] },
        })
        assert.truthy(ok, err)
        local rok, out = call("bthost", [[
            local titan = require 'titan'
            local ok1, err1 = pcall(bthost.boom)
            assert(not ok1 and err1 == "host")
            assert(titan.backtrace():find("in bthost.boom", 1, true))

            -- Lua's own require dlopens btplugin after bthost's runtime has
            -- already snapshotted libbacktrace. The subsequent error is raised by
            -- btplugin's native function, but under bthost.apply's Titan entry
            -- handler, so bthost's runtime archive must notice the shared
            -- invalidation.
            local plugin = require 'btplugin'
            local ok2, err2 = pcall(bthost.apply, plugin.boom)
            assert(not ok2 and err2 == "plugin")
            local bt = titan.backtrace()
            assert(bt:find("in btplugin.boom", 1, true),
                   "plugin frame missing under host handler after Lua require\n" .. tostring(bt))
            assert(bt:find("in bthost.apply", 1, true),
                   "host caller frame missing under host handler\n" .. tostring(bt))
        ]])
        assert.truthy(rok, out)
    end)

    it("keeps legacy TITAN_BT_STATE_KEY disjoint and preserves bidirectional mixed ABI-2 attribution (XP-1)",
       function ()
        local suffix = platform.windows and ".dll" or ".so"
        local ok, err = build_so_chain({
            { name = "btabi_first", src = [[
                foreign import "stdint.h"
                foreign import "titan/ffi.h"
                function plant_legacy_sentinel()
                    local slot = ffi.lua_newuserdatauv(L, foreign (*void).sizeof, 0) as foreign *uintptr_t
                    slot[0] = (0x1234 as integer) as foreign uintptr_t
                    ffi.lua_setfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                end
                function legacy_sentinel_int(): integer
                    ffi.lua_getfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                    if ffi.lua_type(L, -1) == ffi.LUA_TNIL then
                        ffi.lua_settop(L, -2)
                        return -1
                    end
                    local slot = ffi.lua_touserdata(L, -1) as foreign *uintptr_t
                    local val = slot[0] as integer
                    ffi.lua_settop(L, -2)
                    return val
                end
                function legacy_slot_kind(): integer
                    ffi.lua_getfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                    local t = ffi.lua_type(L, -1) as integer
                    ffi.lua_settop(L, -2)
                    return t
                end
                function boom(): integer
                    raise "abi-first"
                    return 0
                end
            ]] },
            { name = "btabi_second", src = [[
                function boom(): integer
                    raise "abi-second"
                    return 0
                end
            ]] },
            { name = "btabi_perm", src = [[
                foreign import "stdint.h"
                foreign import "titan/ffi.h"
                function clear_legacy_slot()
                    ffi.lua_pushnil(L)
                    ffi.lua_setfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                end
                -- Simulate an old ABI-2 trace refilling TITAN_BT_STATE_KEY with a fresh userdata.
                function refill_legacy_userdata(tag: integer)
                    local slot = ffi.lua_newuserdatauv(L, foreign (*void).sizeof, 0) as foreign *uintptr_t
                    slot[0] = tag as foreign uintptr_t
                    ffi.lua_setfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                end
                function legacy_slot_kind(): integer
                    ffi.lua_getfield(L, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                    local t = ffi.lua_type(L, -1) as integer
                    ffi.lua_settop(L, -2)
                    return t
                end
                function snapshot_id(): integer
                    local gen = foreign lua_Integer.new_array(1)
                    local snap = foreign lua_Integer.new_array(1)
                    if ffi.titan_backtrace_snapshot_info(L, gen, snap) == 0 then return 0 end
                    return snap[0] as integer
                end
                function boom(): integer
                    raise "abi-perm"
                    return 0
                end
            ]] },
            { name = "btabi_perm2", src = [[
                function boom(): integer
                    raise "abi-perm2"
                    return 0
                end
            ]] },
            { name = "btabi_child_perm", src = [[
                function boom(): integer
                    raise "abi-child-perm"
                    return 0
                end
            ]] },
            -- Simulates pre-PR-465 ABI-2 plugins: openold clears ONLY legacy TITAN_BT_STATE_KEY
            -- (without invoking v2 titan_backtrace_on_open), and boomold calls a v2 raiser with
            -- this freshly mapped .titan frame on the native call stack.
            { name = "btlate", src = [[
                foreign import "lua.h"
                foreign import "titan/ffi.h"
                foreign function openold(st: *lua_State): int
                    ffi.lua_pushnil(st)
                    ffi.lua_setfield(st, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                    return 0
                end
                foreign function boomold(st: *lua_State): int
                    ffi.lua_callk(st, 0, 0, 0, nil)
                    return 0
                end
            ]] },
            { name = "btlatechild", src = [[
                foreign import "lua.h"
                foreign import "titan/ffi.h"
                foreign function openold(st: *lua_State): int
                    ffi.lua_pushnil(st)
                    ffi.lua_setfield(st, ffi.LUA_REGISTRYINDEX, "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c")
                    return 0
                end
                foreign function boomold(st: *lua_State): int
                    ffi.lua_callk(st, 0, 0, 0, nil)
                    return 0
                end
            ]] },
        })
        assert.truthy(ok, err)
        local rok, out = call("btabi_first", string.format([===[
            local titan = require 'titan'
            local tlua = require 'titan.lua'
            local tr = require 'titan.transfer'
            local suffix = %q
            -- Forward direction: legacy sentinel userdata at TITAN_BT_STATE_KEY stays
            -- untouched by v2 trace and is cleared without freeing 0x1234 on new load.
            btabi_first.plant_legacy_sentinel()
            local ok1, err1 = pcall(btabi_first.boom)
            assert(not ok1 and err1 == "abi-first")
            local bt1 = titan.backtrace()
            assert(bt1:find("in btabi_first.boom", 1, true), bt1)
            assert(btabi_first.legacy_sentinel_int() == 0x1234)

            local second = require 'btabi_second'
            assert(btabi_first.legacy_sentinel_int() == -1)
            local ok2, err2 = pcall(second.boom)
            assert(not ok2 and err2 == "abi-second")
            local bt2 = titan.backtrace()
            assert(bt2:find("in btabi_second.boom", 1, true), bt2)
            assert(btabi_first.legacy_slot_kind() == 1)

            -- Pre-load btabi_perm and btabi_perm2 permanently in parent and warm the
            -- pinned shared snapshot across parent + children.
            local saved_cpath = package.cpath
            package.cpath = ""
            local perm_p = require 'btabi_perm'
            local perm_p2 = require 'btabi_perm2'
            package.cpath = saved_cpath
            local warmup = tlua.new()
            warmup:close()
            local okp, errp = pcall(perm_p.boom)
            assert(not okp and errp == "abi-perm")
            local parent_snap = perm_p.snapshot_id()
            assert(parent_snap ~= 0)

            -- XP-1 Direction 1A (lookup + intervening known-permanent load):
            -- Old ABI-2 opener maps btlate and clears TITAN_BT_STATE_KEY = nil, then
            -- an old trace refills TITAN_BT_STATE_KEY with a fresh legacy userdata,
            -- followed by a disk-backed known-permanent load of btabi_perm2.
            -- The v2 handler MUST refresh and attribute btlate.titan's actual native frame!
            local child1 = tlua.new()
            child1:run([==[
                local suffix = ...
                local titan = require("titan")
                package.cpath = ""
                local perm = require("btabi_perm")
                assert(perm.legacy_slot_kind() == 1)
                local snap_before = perm.snapshot_id()
                assert(snap_before ~= 0)
                local open_late = assert(package.loadlib("./btlate" .. suffix, "btlate_\226\132\179_openold_titan"))
                local boom_late = assert(package.loadlib("./btlate" .. suffix, "btlate_\226\132\179_boomold_titan"))
                open_late()
                assert(perm.legacy_slot_kind() == 0)
                -- Old ABI-2 trace refills TITAN_BT_STATE_KEY with a new legacy userdata!
                perm.refill_legacy_userdata(0x5555)
                assert(perm.legacy_slot_kind() == 7)
                -- Intervening disk-backed load of ALREADY-KNOWN permanent btabi_perm2
                -- must invalidate the diverged userdata to nil without re-arming true.
                package.preload["btabi_perm2"] = nil
                local perm2 = require("btabi_perm2")
                assert(perm.legacy_slot_kind() == 0,
                       "known-permanent load erased refilled legacy mismatch")
                local ok3, err3 = pcall(boom_late, perm2.boom)
                assert(not ok3 and err3 == "abi-perm2")
                local bt3 = titan.backtrace()
                assert(bt3:find("btlate.titan", 1, true),
                       "v2 handler missed btlate.titan frame after old-trace refill: " .. tostring(bt3))
                assert(bt3:find("in btabi_perm2.boom", 1, true), bt3)
                local snap_after = perm.snapshot_id()
                assert(snap_after ~= 0 and snap_after ~= snap_before)
            ]==], "=xp1_dir1a", tr.TransferValue.is_string(suffix))
            child1:close()
            assert(perm_p.snapshot_id() == parent_snap,
                   "child1 reverse invalidation disturbed parent shared snapshot")

            -- XP-1 Direction 1A (direct refill with NO intervening permanent load ->
            -- child inheritance via lua.new() BEFORE any parent v2 trace, plus zero ping-pong):
            local host1a = tlua.new()
            host1a:run([==[
                local suffix = ...
                local titan = require("titan")
                local tlua_in = require("titan.lua")
                local tr_in = require("titan.transfer")
                package.cpath = ""
                local perm = require("btabi_perm")
                -- Warm host1a's v2 snapshot BEFORE btlatechild is mapped.
                pcall(perm.boom)
                local open_lc = assert(package.loadlib("./btlatechild" .. suffix, "btlatechild_\226\132\179_openold_titan"))
                local boom_lc = assert(package.loadlib("./btlatechild" .. suffix, "btlatechild_\226\132\179_boomold_titan"))
                open_lc()
                -- Old ABI-2 trace refills TITAN_BT_STATE_KEY with userdata (no intervening perm load).
                perm.refill_legacy_userdata(0x6666)
                assert(perm.legacy_slot_kind() == 7)
                -- Spawn a child BEFORE any v2 trace in host1a: must NOT propagate stale snapshot!
                local grand = tlua_in.new()
                grand:run([=[
                    local suffix = ...
                    local titan = require("titan")
                    package.cpath = ""
                    local perm = require("btabi_perm")
                    local boom_lc = assert(package.loadlib("./btlatechild" .. suffix, "btlatechild_\226\132\179_boomold_titan"))
                    local okc, errc = pcall(boom_lc, perm.boom)
                    assert(not okc and errc == "abi-perm")
                    local btc = titan.backtrace()
                    assert(btc:find("btlatechild.titan", 1, true),
                           "spawned child inherited stale pre-plugin snapshot: " .. tostring(btc))
                ]=], "=xp1_grand", tr_in.TransferValue.is_string(suffix))
                grand:close()
                -- Host1a's own v2 trace also attributes btlatechild.titan, preserves the
                -- refilled legacy userdata (kind == 7), and does NOT ping-pong on repeat!
                local okh, errh = pcall(boom_lc, perm.boom)
                assert(not okh and errh == "abi-perm")
                local bth = titan.backtrace()
                assert(bth:find("btlatechild.titan", 1, true),
                       "host v2 handler missed btlatechild.titan after refill: " .. tostring(bth))
                assert(perm.legacy_slot_kind() == 7)
                local stable_snap = perm.snapshot_id()
                assert(stable_snap ~= 0)
                pcall(perm.boom)
                assert(perm.snapshot_id() == stable_snap, "mixed legacy/v2 ping-ponged snapshot")
            ]==], "=xp1_host1a", tr.TransferValue.is_string(suffix))
            host1a:close()

            -- XP-1 Direction 1B (sibling's first permanent load + parent stock-searcher open):
            -- Parent holds a warm legacy userdata AND shares a v2 family with a child.
            -- Child maps NEW permanent provider btabi_child_perm; parent then opens
            -- btabi_child_perm via Lua's stock searcher_C (not Titan's searcher).
            -- Parent's legacy userdata MUST be invalidated to boolean true (so an old
            -- handler rebuilds and attributes btabi_child_perm) while parent's v2 family
            -- stays warm with btabi_child_perm's snapshot!
            local host1b = tlua.new()
            host1b:run([==[
                local titan = require("titan")
                local tlua_in = require("titan.lua")
                local saved = package.cpath
                package.cpath = ""
                local perm = require("btabi_perm")
                package.cpath = saved
                -- Plant warm legacy userdata BEFORE establishing shared family (so uv[1] == U0).
                perm.refill_legacy_userdata(0x7777)
                assert(perm.legacy_slot_kind() == 7)
                local sib = tlua_in.new()
                sib:run([=[
                    local titan = require("titan")
                    package.cpath = ""
                    local cp = require("btabi_child_perm")
                    local oks, errs = pcall(cp.boom)
                    assert(not oks and errs == "abi-child-perm")
                    assert(titan.backtrace():find("in btabi_child_perm.boom", 1, true))
                ]=])
                sib:close()
                local family_snap = perm.snapshot_id()
                assert(family_snap ~= 0)
                -- Legacy userdata is still U0 before parent opens btabi_child_perm.
                assert(perm.legacy_slot_kind() == 7)
                -- Parent now opens btabi_child_perm via Lua's STOCK searcher_C!
                local cp_parent = require("btabi_child_perm")
                assert(perm.legacy_slot_kind() == 1,
                       "stock-searcher open of sibling permanent provider left parent legacy userdata stale")
                assert(perm.snapshot_id() == family_snap,
                       "stock-searcher open of sibling permanent provider unnecessarily dropped warm v2 snapshot")
                local okp2, errp2 = pcall(cp_parent.boom)
                assert(not okp2 and errp2 == "abi-child-perm")
                assert(titan.backtrace():find("in btabi_child_perm.boom", 1, true))
            ]==])
            host1b:close()
        ]===], suffix))
        assert.truthy(rok, out)
    end)

    it("isolates transient _CLIBS libraries across parent-first and child-first close (XP-2)",
       function ()
        local suffix = platform.windows and ".dll" or ".so"
        local ok, err = build_so_chain({
            { name = "btstay", src = [[
                function boom(): integer
                    raise "stay-boom"
                    return 0
                end
            ]] },
            { name = "bttrans_parent", src = [[
                function boom(): integer
                    raise "trans-parent"
                    return 0
                end
            ]] },
            { name = "bttrans_child", src = [[
                function boom(): integer
                    raise "trans-child"
                    return 0
                end
            ]] },
            { name = "btunload_driver", src = [==[
                local tlua = import "lua"
                local transfer = import "transfer"
                foreign import "lua.h"
                foreign import "lauxlib.h"
                foreign import "titan/ffi.h"

                local foreign function run_child_trace(child: *lua_State, chunk: const *char): int
                    if ffi.luaL_loadstring(child, chunk) ~= ffi.LUA_OK then return 1 end
                    if ffi.lua_pcallk(child, 0, 0, 0, 0, nil) ~= ffi.LUA_OK then return 2 end
                    return 0
                end

                function verify_parent_first_close(transient_path: string, stay_path: string)
                    -- Direction 1: parent loads a transient _CLIBS library, warms a
                    -- local trace in it, then spawns + detaches a child via lua.new().
                    -- Parent closes first (unloading transient_path); surviving child
                    -- must still symbolize btstay with zero UAF.
                    local parent = tlua.new()
                    local child_raw: foreign *lua_State = nil
                    defer do
                        if child_raw ~= nil then ffi.lua_close(child_raw) end
                        parent:close()
                    end
                    local res = parent:run([=[
                        local tpath, spath = ...
                        local open = assert(package.loadlib(tpath, "luaopen_bttrans_parent"))
                        local tr = open()
                        local ok, err = pcall(tr.boom)
                        assert(not ok and err == "trans-parent")
                        local tlua = require("titan.lua")
                        local child = tlua.new()
                        local raw = child:detach()
                        return raw
                    ]=], "=parent",
                        transfer.TransferValue.is_string(transient_path),
                        transfer.TransferValue.is_string(stay_path))
                    case res
                    when is_pointer(st) then child_raw = st as foreign *lua_State
                    else raise "expected detached child lua_State"
                    end
                    -- Close parent FIRST, unloading bttrans_parent from _CLIBS.
                    parent:close()
                    local rc = run_child_trace(child_raw, [=[
                        local titan = require("titan")
                        local stay = require("btstay")
                        local ok, err = pcall(stay.boom)
                        assert(not ok and err == "stay-boom")
                        local bt = titan.backtrace()
                        assert(bt:find("in btstay.boom", 1, true), "missing btstay frame: " .. tostring(bt))
                    ]=])
                    if rc ~= 0 then
                        local msg = ffi.lua_tolstring(child_raw, -1, nil)
                        raise "surviving child failed: " .. (msg ~= nil and (msg as string) or ("rc=" .. (rc as integer)))
                    end
                end
            ]==] },
        })
        assert.truthy(ok, err)
        local rok, out = call("btunload_driver", string.format([[
            local titan = require 'titan'
            local tlua = require 'titan.lua'
            local stay = require 'btstay'
            -- Direction 1: parent closes first after warming a transient _CLIBS DSO.
            btunload_driver.verify_parent_first_close("./bttrans_parent%s", "./btstay%s")

            -- Direction 2: warm parent, then child installs a package.loadlib opener
            -- into package.preload (so require passes ":preload:"). Child must detach,
            -- symbolize bttrans_child accurately, and unload cleanly without harming parent.
            local okp1, errp1 = pcall(stay.boom)
            assert(not okp1 and errp1 == "stay-boom")
            assert(titan.backtrace():find("in btstay.boom", 1, true))

            local child = tlua.new()
            local okc = child:run([=[
                local path = ...
                local titan = require("titan")
                local open = assert(package.loadlib(path, "luaopen_bttrans_child"))
                package.preload["bttrans_child"] = open
                local mod = require("bttrans_child")
                local ok, err = pcall(mod.boom)
                assert(not ok and err == "trans-child")
                local bt = titan.backtrace()
                assert(bt:find("in bttrans_child.boom", 1, true),
                       "child preload loadlib trace missing frame: " .. tostring(bt))
                return true
            ]=], "=child", (require 'titan.transfer').TransferValue.is_string("./bttrans_child%s"))
            child:close()

            -- Parent's warm snapshot still symbolizes cleanly after child closed.
            local okp2, errp2 = pcall(stay.boom)
            assert(not okp2 and errp2 == "stay-boom")
            local btp2 = titan.backtrace()
            assert(btp2:find("in btstay.boom", 1, true), btp2)
        ]], suffix, suffix, suffix))
        assert.truthy(rok, out)
    end)

    it("reuses warm parent snapshot across repeated child opens of the same permanent provider and refreshes on a new one (XP-4/XP-5/XP-8)",
       function ()
        local suffix = platform.windows and ".dll" or ".so"
        local ok, err = build_so_chain({
            { name = "btperm_a", src = [[
                function boom(): integer
                    raise "perm-a"
                    return 0
                end
            ]] },
            { name = "btperm_b", src = [[
                function boom(): integer
                    raise "perm-b"
                    return 0
                end
            ]] },
            -- Distinct non-permanent image used solely via package.loadlib inside
            -- the XP-6/XP-8 GC reentry finalizer (never loaded permanently).
            { name = "btperm_transient", src = [[
                function ping(): integer
                    return 1
                end
            ]] },
            { name = "btperm_host", src = [[
                foreign import "titan/ffi.h"
                function boom(): integer
                    raise "perm-host"
                    return 0
                end
                -- Typed observation of (generation, snapshot_id) without struct punning.
                function holder_state(): (integer, integer)
                    local gen = foreign lua_Integer.new_array(1)
                    local snap = foreign lua_Integer.new_array(1)
                    if ffi.titan_backtrace_snapshot_info(L, gen, snap) == 0 then
                        return -1, 0
                    end
                    return gen[0] as integer, snap[0] as integer
                end
            ]] },
        })
        assert.truthy(ok, err)
        local rok, out = call("btperm_host", string.format([===[
            local titan = require 'titan'
            local tlua = require 'titan.lua'
            local tr = require 'titan.transfer'
            local suffix = %q
            local ok0, err0 = pcall(btperm_host.boom)
            assert(not ok0 and err0 == "perm-host")
            assert(titan.backtrace():find("in btperm_host.boom", 1, true))

            -- First child loads disk-backed permanent provider btperm_a via Titan searcher
            -- (empty package.cpath forces Titan's permanent searcher, not Lua's _CLIBS searcher_C).
            local c1 = tlua.new()
            c1:run([=[
                local titan = require("titan")
                package.cpath = ""
                local a = require("btperm_a")
                local ok, err = pcall(a.boom)
                assert(not ok and err == "perm-a")
                assert(titan.backtrace():find("in btperm_a.boom", 1, true))
            ]=])
            c1:close()

            -- Parent takes a trace and captures the warmed snapshot identity.
            local ok1 = pcall(btperm_host.boom)
            assert(not ok1)
            local gen1, snap1 = btperm_host.holder_state()
            assert(gen1 >= 1 and snap1 ~= 0, "expected warmed shared snapshot after first permanent load")

            -- Repeated fresh children opening the SAME permanent provider btperm_a
            -- (empty per-state TITAN_LIBS_KEY each time) MUST NOT drop parent's snapshot.
            for _ = 1, 3 do
                local c = tlua.new()
                c:run([=[
                    local titan = require("titan")
                    package.cpath = ""
                    local a = require("btperm_a")
                    local ok, err = pcall(a.boom)
                    assert(not ok and err == "perm-a")
                    assert(titan.backtrace():find("in btperm_a.boom", 1, true))
                ]=])
                c:close()
                local oki = pcall(btperm_host.boom)
                assert(not oki)
                local geni, snapi = btperm_host.holder_state()
                assert(geni == gen1, "same permanent provider bumped generation: " .. geni .. " vs " .. gen1)
                assert(snapi == snap1, "same permanent provider recreated snapshot")
            end

            -- A DIFFERENT new permanent provider btperm_b MUST refresh and symbolize.
            local c5 = tlua.new()
            c5:run([=[
                local titan = require("titan")
                package.cpath = ""
                local b = require("btperm_b")
                local ok, err = pcall(b.boom)
                assert(not ok and err == "perm-b")
                assert(titan.backtrace():find("in btperm_b.boom", 1, true))
            ]=])
            c5:close()
            local gen2, snap2 = btperm_host.holder_state()
            assert(gen2 > gen1, "different permanent provider did not bump generation")
            assert(snap2 ~= snap1, "different permanent provider kept old snapshot")

            -- XP-4 close-time finalizers (both never-traced and post-cache-__gc) must
            -- complete cleanly without crashing or leaking native holders.
            local cf1 = tlua.new()
            cf1:run([=[
                local a = require("btperm_a")
                _G.fin = setmetatable({}, { __gc = function() pcall(a.boom) end })
            ]=])
            cf1:close()

            local cf2 = tlua.new()
            cf2:run([=[
                local a = require("btperm_a")
                _G.older_fin = setmetatable({}, { __gc = function() pcall(a.boom) end })
                pcall(a.boom)
            ]=])
            cf2:close()

            -- XP-6 / XP-8: GC finalizer firing during lua.new() / titan_backtrace_shared_handle
            -- opening a DISTINCT non-permanent transient image (btperm_transient) must cleanly
            -- detach TITAN_BT_SHARED_KEY without UAF, verified via explicit flags outside __gc.
            local gc_parent = tlua.new()
            gc_parent:run([==[
                local suffix = ...
                local titan = require("titan")
                local tlua_inner = require("titan.lua")
                package.cpath = ""
                local a = require("btperm_a")
                local host = require("btperm_host")
                local transient_path = "./btperm_transient" .. suffix
                collectgarbage("incremental")
                collectgarbage("param", "pause", 100)
                collectgarbage("param", "stepmul", 10000)
                local fin_err = nil
                local fin_ok = 0
                local detached_hits = 0
                local target_hits = 0
                local in_target = false
                for _ = 1, 24 do
                    pcall(a.boom)
                    for _ = 1, 8 do
                        local dead = setmetatable({ pad = string.rep("x", 256) }, {
                            __gc = function()
                                local ok_f, err_f = pcall(function()
                                    local open = assert(package.loadlib(transient_path, "luaopen_btperm_transient"))
                                    local mod = open()
                                    assert(mod.ping() == 1)
                                    fin_ok = fin_ok + 1
                                    local g, s = host.holder_state()
                                    if g == -1 and s == 0 then
                                        detached_hits = detached_hits + 1
                                    end
                                    if in_target then
                                        target_hits = target_hits + 1
                                    end
                                end)
                                if not ok_f and fin_err == nil then
                                    fin_err = tostring(err_f)
                                end
                            end
                        })
                        dead = nil
                    end
                    in_target = true
                    local ch = tlua_inner.new()
                    in_target = false
                    ch:run("local t = require('titan'); package.cpath = ''; local a = require('btperm_a'); pcall(a.boom); assert(t.backtrace():find('in btperm_a.boom', 1, true))")
                    ch:close()
                end
                collectgarbage("collect")
                assert(fin_err == nil, "XP-6/XP-8 finalizer failed: " .. tostring(fin_err))
                assert(fin_ok > 0, "XP-6/XP-8 finalizer never ran successfully")
                assert(detached_hits > 0, "XP-6/XP-8 transient loadlib finalizer did not detach TITAN_BT_SHARED_KEY")
                assert(target_hits > 0, "XP-6/XP-8 finalizer never fired during lua.new() interval")
            ]==], "=xp8_gc_reentry", tr.TransferValue.is_string(suffix))
            gc_parent:close()
        ]===], suffix))
        assert.truthy(rok, out)
    end)
end)
