-- Offline tests for scripts/check_bundled_deps.lua.
-- Runs both under Busted (`make test`) and standalone (`lua5.4 spec/check_bundled_deps_spec.lua`)
-- so `.github/workflows/bundled-deps.yml` requires no Python or LuaRocks test runner.

local standalone = (type(describe) ~= "function")
local standalone_tests = {}
local standalone_assert

if standalone then
    local raw_assert = assert
    local function eq_deep(a, b)
        if a == b then return true end
        if type(a) ~= "table" or type(b) ~= "table" then return false end
        for k, v in pairs(a) do if not eq_deep(v, b[k]) then return false end end
        for k in pairs(b) do if a[k] == nil then return false end end
        return true
    end
    standalone_assert = {
        is_true = function(v, m) raw_assert(v == true, m or ("expected true, got " .. tostring(v))) end,
        is_false = function(v, m) raw_assert(v == false, m or ("expected false, got " .. tostring(v))) end,
        truthy = function(v, m) raw_assert(v, m or "expected truthy value") end,
        falsy = function(v, m) raw_assert(not v, m or "expected falsy value") end,
        equal = function(a, b, m) raw_assert(a == b, m or string.format("expected %s, got %s", tostring(a), tostring(b))) end,
        same = function(a, b, m) raw_assert(eq_deep(a, b), m or "tables differ") end,
        is_nil = function(v, m) raw_assert(v == nil, m or ("expected nil, got " .. tostring(v))) end,
    }
    _G.assert = setmetatable({}, {
        __call = function(_, ...) return raw_assert(...) end,
        __index = standalone_assert,
    })
    _G.describe = function(_, fn) fn() end
    _G.it = function(name, fn) standalone_tests[#standalone_tests + 1] = { name = name, fn = fn } end
end

local mod = dofile("scripts/check_bundled_deps.lua")
local json = dofile("scripts/json_codec.lua")

local is_windows = package.config:sub(1, 1) == "\\"
local ok_lfs, lfs = pcall(require, "lfs")

local function shell_quote(s)
    if is_windows then return '"' .. s:gsub('"', '\\"') .. '"' end
    return "'" .. s:gsub("'", "'\\''") .. "'"
end

local function mkdir_p(dir)
    if ok_lfs then
        local cur = ""
        for part in dir:gsub("\\", "/"):gmatch("[^/]+") do
            if cur == "" and dir:sub(1, 1) == "/" then
                cur = "/" .. part
            elseif cur == "" then
                cur = part
            else
                cur = cur .. "/" .. part
            end
            lfs.mkdir(cur)
        end
    elseif is_windows then
        os.execute('mkdir "' .. dir:gsub("/", "\\") .. '" 2>NUL || exit 0')
    else
        os.execute("mkdir -p " .. shell_quote(dir))
    end
end

local function rm_rf(dir)
    if is_windows then
        os.execute('rmdir /s /q "' .. dir:gsub("/", "\\") .. '" 2>NUL || exit 0')
    else
        os.execute("rm -rf " .. shell_quote(dir))
    end
end

local temp_seq = 0
local function new_tempdir()
    local base = os.getenv("TMPDIR") or os.getenv("TEMP") or "/tmp"
    temp_seq = temp_seq + 1
    local dir = base:gsub("[/\\]+$", "") .. string.format("/titan-deps-test-%d-%d-%d",
        os.time(), temp_seq, math.random(10000, 99999))
    mkdir_p(dir)
    return dir
end

local function read_text(path)
    local f = assert(io.open(path, "rb"))
    local data = f:read("a")
    f:close()
    return data
end

local function write_text(path, text)
    local parent = path:gsub("\\", "/"):match("^(.*)/[^/]+$")
    if parent then mkdir_p(parent) end
    local f = assert(io.open(path, "wb"))
    f:write(text)
    f:close()
end

local function new_fake_fetcher(responses, manifest_text)
    local fetcher = {}
    function fetcher:github_json(path)
        local val = responses[path]
        if val == nil then error("unexpected GitHub path: " .. path, 0) end
        if type(val) == "table" and val.__error then error(val.__error, 0) end
        return val
    end
    function fetcher:get_text(url)
        if url == mod.LUAROCKS_MANIFEST_5_5 then
            return manifest_text or ""
        end
        error("unexpected URL: " .. url, 0)
    end
    return fetcher
end

local SAMPLE_MANIFEST = [[
commands = {}
modules = {}
repository = {
   ["15puzzle.nvim"] = {
      ["1.4.0-1"] = { { arch = "src" } }
   },
   argparse = {
      ["0.7.2-1"] = { { arch = "rockspec" } },
      ["scm-1"] = { { arch = "rockspec" } }
   },
   busted = {
      ["2.0.rc13-0"] = { { arch = "src" } },
      ["2.3.0-1"] = { { arch = "src" } }
   },
   cluacov = {
      ["0.1.4-1"] = { { arch = "src" } },
      ["1.0.0-1"] = { { arch = "src" } }
   },
   inspect = {
      ["3.1.3-0"] = { { arch = "src" } }
   },
   lpeglabel = {
      ["1.6.2-1"] = { { arch = "src" } }
   },
   luafilesystem = {
      ["1.9.0-1"] = { { arch = "src" } }
   },
   luv = {
      ["1.53.0-1"] = { { arch = "src" } },
      ["1.53.1-0"] = { { arch = "src" } },
      ["v1.50.0-0"] = { { arch = "src" } },
      ["scm-1"] = { { arch = "src" } }
   },
}
]]

describe("check_bundled_deps.lua", function()
    it("evaluates version and constraint helpers accurately", function()
        assert.is_true(mod.satisfies_constraint("1.52.1-0", ">= 1.52.1"))
        assert.is_true(mod.satisfies_constraint("2.3.0-1", ">= 2.0"))
        assert.is_false(mod.satisfies_constraint("1.9.0-1", ">= 2.0"))
        assert.is_true(mod.satisfies_constraint("5.5.1", "~> 5.5"))
        assert.is_false(mod.satisfies_constraint("6.0.0", "~> 5.5"))
        assert.is_true(mod.satisfies_constraint("1.6.9", "~> 1.6.2"))
        assert.is_false(mod.satisfies_constraint("1.7.0", "~> 1.6.2"))
        assert.equal("3530400", mod.sqlite_release_code("3.53.4"))
        assert.equal("3540100", mod.sqlite_release_code("3.54.1"))
    end)

    it("parses LuaRocks manifests and filters prereleases and non-numeric tags", function()
        local parsed = mod.parse_luarocks_manifest(SAMPLE_MANIFEST, { "luv", "busted", "argparse" })
        assert.equal("1.53.1-0", mod.latest_stable_rock_version(parsed.luv))
        assert.equal("2.3.0-1", mod.latest_stable_rock_version(parsed.busted))
        assert.equal("0.7.2-1", mod.latest_stable_rock_version(parsed.argparse))
    end)

    it("passes offline parity against the live repository pins", function()
        local pins, parity_errors = mod.load_repo_pins(".")
        assert.same({}, parity_errors)
        local names = {}
        for k in pairs(pins.bundled) do names[#names + 1] = k end
        table.sort(names)
        assert.same({ "libbacktrace", "libuv", "llhttp", "lpeglabel", "openssl", "sqlite3", "uwasi" }, names)
        assert.is_nil(pins.bundled.minicoro)
        assert.truthy(pins.luarocks_lock.luv)
    end)

    it("ignores companion titan-* rockspecs when selecting the main rockspec", function()
        local root = new_tempdir()
        local ok, err = pcall(function()
            local main_rockspec = root .. "/titan-0.6.6-1.rockspec"
            write_text(main_rockspec,
                'dependencies = {\n   "lua ~> 5.5",\n   "luv >= 1.52.1"\n}\n' ..
                'test_dependencies = {\n   "busted >= 2.0"\n}\n')
            write_text(root .. "/titan-browser-0.6.6-1.rockspec",
                'dependencies = {\n   "lua ~> 5.5",\n   "titan == 0.6.6"\n}\n')
            write_text(root .. "/titan-extra-1.0.0-1.rockspec",
                'dependencies = {\n   "lua ~> 5.5"\n}\n')

            local full_path, filename, deps, test_deps = mod.read_rockspec(root)
            assert.equal(main_rockspec:gsub("\\", "/"), full_path:gsub("\\", "/"))
            assert.equal("titan-0.6.6-1.rockspec", filename)
            assert.same({ { "lua", "~> 5.5" }, { "luv", ">= 1.52.1" } }, deps)
            assert.same({ { "busted", ">= 2.0" } }, test_deps)

            write_text(root .. "/titan-0.6.7-1.rockspec", 'dependencies = { "lua ~> 5.5" }\n')
            local ok2, err2 = pcall(mod.read_rockspec, root)
            assert.is_false(ok2)
            assert.truthy(tostring(err2):find("found 2", 1, true), tostring(err2))

            os.remove(main_rockspec)
            os.remove(root .. "/titan-0.6.7-1.rockspec")
            local ok0, err0 = pcall(mod.read_rockspec, root)
            assert.is_false(ok0)
            assert.truthy(tostring(err0):find("found 0", 1, true), tostring(err0))
        end)
        rm_rf(root)
        assert(ok, err)
    end)

    it("detects mismatched Windows TSV and uwasi commit pins", function()
        local root = new_tempdir()
        local ok, err = pcall(function()
            local files_to_copy = {
                "Makefile",
                "luarocks.lock",
                "vendor/windows-native/dependencies.tsv",
                "vendor/libbacktrace/dependencies.tsv",
                "vendor/lpeglabel/UPSTREAM.md",
                "vendor/uwasi/UPSTREAM.md",
                "scripts/build_uwasi_bundle.mjs",
            }
            for _, rel in ipairs(files_to_copy) do
                write_text(root .. "/" .. rel, read_text(rel))
            end
            local _, rs_name = mod.read_rockspec(".")
            write_text(root .. "/" .. rs_name, read_text(rs_name))

            local tsv_path = root .. "/vendor/windows-native/dependencies.tsv"
            write_text(tsv_path, read_text(tsv_path):gsub("libuv%-v", "libuv-v99.", 1))
            local uwasi_path = root .. "/scripts/build_uwasi_bundle.mjs"
            write_text(uwasi_path, read_text(uwasi_path):gsub(
                "const UPSTREAM = '[0-9a-f]+';",
                "const UPSTREAM = '" .. string.rep("0", 40) .. "';", 1))

            local _, errors = mod.load_repo_pins(root)
            local saw_libuv, saw_uwasi = false, false
            for _, e in ipairs(errors) do
                if e:find("libuv:", 1, true) then saw_libuv = true end
                if e:find("uwasi:", 1, true) then saw_uwasi = true end
            end
            assert.is_true(saw_libuv)
            assert.is_true(saw_uwasi)
        end)
        rm_rf(root)
        assert(ok, err)
    end)

    it("classifies end-to-end statuses and OpenSSL 4.* track", function()
        local pins, parity_errors = mod.load_repo_pins(".")
        assert.same({}, parity_errors)
        local bt_sha = pins.bundled.libbacktrace.commit
        local fetcher = new_fake_fetcher({
            ["/repos/libuv/libuv/releases?per_page=100&page=1"] = {
                { tag_name = "v" .. pins.bundled.libuv.version, draft = false, prerelease = false, html_url = "https://example.test/libuv" },
            },
            ["/repos/nodejs/llhttp/git/matching-refs/tags/release/v"] = {
                { ref = "refs/tags/release/v9.4.4" },
                { ref = "refs/tags/release/v9.4.5" },
            },
            ["/repos/sqlite/sqlite/git/matching-refs/tags/version-"] = {
                { ref = "refs/tags/vesion-3.45.1" },
                { ref = "refs/tags/version-3.54.1" },
                { ref = "refs/tags/version-3.54.2" },
            },
            ["/repos/ianlancetaylor/libbacktrace/commits/master"] = {
                sha = bt_sha,
                commit = { committer = { date = "2026-09-03T19:30:32Z" } },
            },
            ["/repos/sqmedeiros/lpeglabel/tags?per_page=100"] = {
                { name = "v" .. pins.bundled.lpeglabel.version },
            },
            ["/repos/swiftwasm/uwasi/releases?per_page=100&page=1"] = {
                { tag_name = pins.bundled.uwasi.version, draft = false, prerelease = false, html_url = "https://example.test/uwasi" },
            },
            ["/repos/openssl/openssl/releases?per_page=100&page=1"] = {
                { tag_name = "openssl-4.2.0-beta1", draft = false, prerelease = true, html_url = "https://example.test/o-beta" },
                { tag_name = "openssl-4.1.1", draft = false, prerelease = false, html_url = "https://example.test/o-411" },
                { tag_name = "openssl-3.5.9", draft = false, prerelease = false, html_url = "https://example.test/o-359" },
            },
        }, SAMPLE_MANIFEST)

        local bundled_list = mod.check_bundled_dependencies(pins, fetcher)
        local rockspec_list = mod.check_rockspec_dependencies(pins, fetcher)
        local bundled, rockspec = {}, {}
        for _, item in ipairs(bundled_list) do bundled[item.name] = item end
        for _, item in ipairs(rockspec_list) do rockspec[item.name] = item end

        assert.equal("up-to-date", bundled.libuv.status)
        assert.equal("outdated", bundled.llhttp.status)
        assert.equal("9.4.5", bundled.llhttp.latest)
        assert.equal("outdated", bundled.sqlite3.status)
        assert.equal("3.54.2", bundled.sqlite3.latest)
        assert.equal("up-to-date", bundled.libbacktrace.status)
        assert.equal("up-to-date", bundled.lpeglabel.status)
        assert.equal("up-to-date", bundled.uwasi.status)
        assert.equal("outdated", bundled.openssl.status)
        assert.equal("4.1.1", bundled.openssl.latest)

        assert.equal("outdated", rockspec.luv.status)
        assert.equal("1.53.1-0", rockspec.luv.latest)
        assert.equal("up-to-date", rockspec.argparse.status)
        assert.equal("tracked", rockspec.busted.status)
        assert.equal("2.3.0-1", rockspec.busted.latest)

        local md = mod.render_markdown(pins, bundled_list, rockspec_list, {}, true)
        assert.truthy(md:find(mod.ISSUE_MARKER, 1, true))
        assert.truthy(md:find("openssl", 1, true))
        assert.truthy(md:find("4.1.1", 1, true))
        assert.truthy(md:find("luv", 1, true))
    end)

    it("succeeds in CLI offline JSON mode", function()
        local root = new_tempdir()
        local ok, err = pcall(function()
            local out = root .. "/out.json"
            local rc = mod.main({ "--root", ".", "--offline", "--format", "json", "--output", out })
            assert.equal(0, rc)
            local data = json.decode(read_text(out))
            assert.same({}, data.parity_errors)
            assert.same({}, data.lookup_errors)
            assert.equal(7, #data.bundled)
            assert.equal("offline", data.bundled[1].status)
        end)
        rm_rf(root)
        assert(ok, err)
    end)

    it("reports libbacktrace behind master and surfaces lookup errors", function()
        local pins = mod.load_repo_pins(".")
        local cur_sha = pins.bundled.libbacktrace.commit
        local new_sha = string.rep("f", 40)
        local fetcher = new_fake_fetcher({
            ["/repos/libuv/libuv/releases?per_page=100&page=1"] = { __error = "rate limited" },
            ["/repos/nodejs/llhttp/git/matching-refs/tags/release/v"] = {
                { ref = "refs/tags/release/v" .. pins.bundled.llhttp.version },
            },
            ["/repos/sqlite/sqlite/git/matching-refs/tags/version-"] = {
                { ref = "refs/tags/version-" .. pins.bundled.sqlite3.version },
            },
            ["/repos/ianlancetaylor/libbacktrace/commits/master"] = {
                sha = new_sha,
                commit = { committer = { date = "2026-11-20T00:00:00Z" } },
            },
            ["/repos/ianlancetaylor/libbacktrace/compare/" .. cur_sha .. "..." .. new_sha] = {
                ahead_by = 4,
            },
            ["/repos/sqmedeiros/lpeglabel/tags?per_page=100"] = {
                { name = "v" .. pins.bundled.lpeglabel.version },
            },
            ["/repos/swiftwasm/uwasi/releases?per_page=100&page=1"] = {
                { tag_name = pins.bundled.uwasi.version, draft = false, prerelease = false, html_url = "https://example.test/uwasi" },
            },
            ["/repos/openssl/openssl/releases?per_page=100&page=1"] = {
                { tag_name = "openssl-4.1.0", draft = false, prerelease = false, html_url = "https://example.test/o" },
            },
        }, SAMPLE_MANIFEST)

        local bundled = {}
        for _, item in ipairs(mod.check_bundled_dependencies(pins, fetcher)) do
            bundled[item.name] = item
        end
        assert.equal("error", bundled.libuv.status)
        assert.truthy(bundled.libuv.error:find("rate limited", 1, true))
        assert.equal("outdated", bundled.libbacktrace.status)
        assert.truthy(bundled.libbacktrace.notes:find("4 commit(s) behind master", 1, true))
        assert.truthy(bundled.libbacktrace.url:find(cur_sha:sub(1, 12) .. "..." .. new_sha:sub(1, 12), 1, true))
    end)

    it("supports --help, rejects missing option values cleanly, never executes manifests, and enforces strict JSON numbers", function()
        -- CR-4: --help returns 0; missing flag value returns 2 without throwing.
        assert.equal(0, mod.main({ "--help" }))
        assert.equal(2, mod.main({ "--format" }))
        assert.equal(2, mod.main({ "--root" }))

        -- CR-10: parse_luarocks_manifest must be purely lexical and never execute embedded Lua.
        local hostile = "error('must not execute')\n" .. SAMPLE_MANIFEST
        local parsed = mod.parse_luarocks_manifest(hostile, { "luv" })
        assert.equal("1.53.1-0", mod.latest_stable_rock_version(parsed.luv))

        -- CR-10: json_codec rejects non-RFC-8259 numbers.
        for _, bad in ipairs({ "01", "-01", "1.", ".5", "1e", "1e+", "+1" }) do
            local ok = pcall(json.decode, bad)
            assert.is_false(ok, "expected json.decode to reject " .. bad)
        end
        for _, good in ipairs({ "0", "-0", "42", "0.25", "-3.5e-2", "1E+3" }) do
            local ok = pcall(json.decode, good)
            assert.is_true(ok, "expected json.decode to accept " .. good)
        end
    end)
end)

if standalone then
    local passed, failed = 0, 0
    for _, t in ipairs(standalone_tests) do
        local ok, err = pcall(t.fn)
        if ok then
            passed = passed + 1
            print("ok - " .. t.name)
        else
            failed = failed + 1
            io.stderr:write("FAIL - " .. t.name .. ": " .. tostring(err) .. "\n")
        end
    end
    print(string.format("Ran %d tests (%d passed, %d failed)", passed + failed, passed, failed))
    os.exit(failed == 0 and 0 or 1)
end
