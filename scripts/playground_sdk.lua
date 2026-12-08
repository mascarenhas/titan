-- Browser playground bundle for `make playground-sdk`: the compiler Wasm and
-- its adapter, the semantic catalog, and the link-only SDK the page compiles
-- user C against. Inputs are this checkout and the installed validation
-- browser SDK; nothing installed is modified.
--
-- With `--provider`, `make playground-provider` instead packages one extra
-- provider for an existing bundle: it builds the archive itself from the
-- given sources against the same validation SDK (a trusted isolated build of
-- every input), and writes the compressed archive, its catalog and its lock.
-- Implementation notes: doc/implementation/playground-bundle.md
-- Parse the exact stdout inventory emitted by `titanc --print-c-objects`,
-- accepting both POSIX (`/…`) and Windows (`C:/…`, `C:\…`, `\\…`) absolute
-- paths and failing unless the count matches `expected_count` in order.
local function parse_printed_c_objects(printed, expected_count, provider_name, path_mod)
    if expected_count == 0 then return {} end
    local objects = {}
    for raw in (tostring(printed or "") .. "\n"):gmatch("([^\r\n]*)[\r\n]+") do
        local line = raw:match("^%s*(.-)%s*$")
        if line ~= "" then
            local absolute = (path_mod and path_mod.is_absolute(line))
                or line:sub(1, 1) == "/"
                or line:match("^[A-Za-z]:[/\\]") ~= nil
                or line:sub(1, 2) == "\\\\"
            if not absolute or not line:match("%.o$") then
                return nil, "unexpected --print-c-objects output for provider "
                    .. tostring(provider_name) .. ": '" .. line .. "'"
            end
            objects[#objects + 1] = line
        end
    end
    if #objects ~= expected_count then
        return nil, string.format(
            "provider %s expected %d --print-c-objects path(s), got %d",
            tostring(provider_name), expected_count, #objects)
    end
    return objects
end
local function within(candidate, directory, is_windows)
    if is_windows == nil then is_windows = package.config:sub(1, 1) == "\\" end
    if is_windows then
        local a = candidate:gsub("\\", "/"):gsub("/+$", ""):lower()
        local b = directory:gsub("\\", "/"):gsub("/+$", ""):lower()
        return a == b or a:sub(1, #b + 1) == b .. "/"
    end
    if directory == "/" then return candidate:sub(1, 1) == "/" end
    return candidate == directory or candidate:sub(1, #directory + 1) == directory .. "/"
end
if select("#", ...) == 0 then
    return { parse_printed_c_objects = parse_printed_c_objects, within = within }
end
local build_dir, out_dir, repository = ...
assert(build_dir and out_dir and repository, "usage: playground_sdk.lua BUILD_DIR OUT_DIR REPOSITORY " ..
    "[--runtime-source FILE]... [--lpeglabel-source FILE]... ROOT...\n" ..
    "       playground_sdk.lua BUILD_DIR OUT_DIR REPOSITORY --provider BUNDLE NAME TREE " ..
    "[--provider-path DIR]... [--c-source FILE]... ROOT...")
-- then the browser standard library roots. Provider mode: the bundle, the
-- archive name, the source tree, dependency provider directories, C sources
-- and the provider's roots.
local runtime_sources, lpeglabel_sources, roots = {}, {}, {}
local provider_request
do
    local arguments = { select(4, ...) }
    local index = 1
    if arguments[1] == "--provider" then
        provider_request = { bundle = arguments[2], name = arguments[3], tree = arguments[4],
            paths = {}, c_sources = {} }
        assert(provider_request.bundle and provider_request.name and provider_request.tree,
            "--provider needs BUNDLE NAME TREE")
        index = 5
    end
    while index <= #arguments do
        local argument = arguments[index]
        local list = argument == "--runtime-source" and not provider_request and runtime_sources or
            argument == "--lpeglabel-source" and not provider_request and lpeglabel_sources or
            argument == "--c-source" and provider_request and provider_request.c_sources or
            argument == "--provider-path" and provider_request and provider_request.paths
        if list then
            list[#list + 1] = assert(arguments[index + 1], argument .. " needs a file")
            index = index + 2
        else
            roots[#roots + 1] = argument
            index = index + 1
        end
    end
    assert(#roots > 0 and (provider_request or (#runtime_sources > 0 and #lpeglabel_sources > 0)),
        "runtime sources and roots are required")
end

local function getenv(name)
    local value = os.getenv(name)
    if value == nil or value == "" then return nil end
    return value
end

local prefix = assert(getenv("PREFIX"), "PREFIX is required")
local install_tree = getenv("TITAN_INSTALL_TREE") or prefix

do
    local roots_list = install_tree ~= prefix and { install_tree, prefix } or { install_tree }
    local lua_paths, c_paths = {}, {}
    for _, root in ipairs(roots_list) do
        lua_paths[#lua_paths + 1] = root .. "/share/lua/5.5/?.lua"
        lua_paths[#lua_paths + 1] = root .. "/share/lua/5.5/?/init.lua"
        c_paths[#c_paths + 1] = root .. "/lib/lua/5.5/?.so"
    end
    lua_paths[#lua_paths + 1] = package.path
    c_paths[#c_paths + 1] = package.cpath
    package.path = table.concat(lua_paths, ";")
    package.cpath = table.concat(c_paths, ";")
end

local lfs = require "lfs"
local support = require "titan"
local driver = require "titan-compiler.driver"
local browser_target = require "titan-compiler.browsertarget"
local compiler_io = require "titan-compiler.io"
local graphcodec = require "titan-compiler.graphcodec"
local paths = require "titan-compiler.path"
local sha256 = require "titan-compiler.sha256"
local staticmetadata = require "titan-compiler.staticmetadata"
local util = require "titan-compiler.util"
local cdriver = require "c-parser.cdriver"

local strategy = compiler_io.new_sync()
-- Every bundle file is a public asset; the page's static host refuses larger
-- files.
local MAX_ASSET_BYTES = 25 * 1024 * 1024
local function fail(message)
    io.stderr:write("playground-sdk: ", tostring(message), "\n")
    os.exit(1)
end

local function ensure_dir(dir)
    if lfs.attributes(dir, "mode") == "directory" then return end
    local parent = paths.dirname(dir)
    if parent and parent ~= dir then ensure_dir(parent) end
    local made, err = lfs.mkdir(dir)
    if not made and lfs.attributes(dir, "mode") ~= "directory" then
        fail("cannot create directory '" .. dir .. "': " .. tostring(err))
    end
end

local function read(filename)
    local bytes, err = strategy:read_file(filename)
    if not bytes then fail("cannot read '" .. filename .. "': " .. tostring(err)) end
    return bytes
end

local function write(filename, bytes)
    ensure_dir(assert(paths.dirname(filename)))
    local written, err = strategy:write_file(filename, bytes)
    if not written then fail("cannot write '" .. filename .. "': " .. tostring(err)) end
end

local function run(argv, what, options)
    local result = strategy:run(argv, options or { stderr_to_stdout = true })
    if not result.ok then
        fail(what .. " failed: " .. tostring(result.output or result.diagnostic))
    end
    return result.output or ""
end

local function sorted_keys(map)
    local keys = {}
    for key in pairs(map) do keys[#keys + 1] = key end
    table.sort(keys, util.bytewise_less)
    return keys
end

-- Deterministic JSON: sorted object keys, arrays as written.
local function json(value, out)
    out = out or {}
    if type(value) == "string" then
        out[#out + 1] = '"' .. value:gsub('[%c"\\]', function(char)
            local escapes = { ['"'] = '\\"', ['\\'] = '\\\\', ['\n'] = '\\n', ['\t'] = '\\t', ['\r'] = '\\r' }
            return escapes[char] or string.format("\\u%04x", char:byte())
        end) .. '"'
    elseif math.type(value) == "integer" then
        out[#out + 1] = string.format("%d", value)
    elseif type(value) == "boolean" then
        out[#out + 1] = tostring(value)
    elseif type(value) == "table" and value[1] ~= nil then
        out[#out + 1] = "["
        for index, item in ipairs(value) do
            if index > 1 then out[#out + 1] = "," end
            json(item, out)
        end
        out[#out + 1] = "]"
    elseif type(value) == "table" then
        out[#out + 1] = "{"
        for index, key in ipairs(sorted_keys(value)) do
            if index > 1 then out[#out + 1] = "," end
            json(key, out)
            out[#out + 1] = ":"
            json(value[key], out)
        end
        out[#out + 1] = "}"
    else
        fail("cannot encode " .. type(value) .. " as JSON")
    end
    return out
end

local function write_json(filename, value)
    write(filename, table.concat(json(value)) .. "\n")
end

-- A deterministic ustar archive of regular files and directories: relative
-- names of at most 100 bytes, directory names without a trailing slash,
-- parents before children, zero owner and time.
local function ustar(entries)
    local blocks = {}
    local function octal(value, width)
        return string.format("%0" .. (width - 1) .. "o", value) .. "\0"
    end
    for _, entry in ipairs(entries) do
        assert(#entry.name <= 100 and entry.name:sub(1, 1) ~= "/" and entry.name:sub(-1) ~= "/",
            "invalid archive member name " .. entry.name)
        local contents = entry.contents or ""
        local header = entry.name .. string.rep("\0", 100 - #entry.name) ..
            octal(entry.contents and 420 or 493, 8) .. octal(0, 8) .. octal(0, 8) ..
            octal(#contents, 12) .. octal(0, 12) .. "        " ..
            (entry.contents and "0" or "5") .. string.rep("\0", 100) .. "ustar\0" .. "00" ..
            string.rep("\0", 32) .. string.rep("\0", 32) .. octal(0, 8) .. octal(0, 8) ..
            string.rep("\0", 155) .. string.rep("\0", 12)
        local sum = 0
        for index = 1, #header do sum = sum + header:byte(index) end
        header = header:sub(1, 148) .. string.format("%06o", sum) .. "\0 " .. header:sub(157)
        blocks[#blocks + 1] = header
        blocks[#blocks + 1] = contents .. string.rep("\0", (512 - #contents % 512) % 512)
    end
    blocks[#blocks + 1] = string.rep("\0", 1024)
    return table.concat(blocks)
end

-- A Lua long string holding `text` verbatim.
local function long_string(text)
    local level = 0
    while text:find("]" .. string.rep("=", level) .. "]", 1, true) do level = level + 1 end
    local equals = string.rep("=", level)
    return "[" .. equals .. "[\n" .. text .. "]" .. equals .. "]"
end

-- The run's own directories, checked before anything is written or removed.
-- Neither the build directory nor the output may overlap the checkout's
-- library sources, the installation, the toolchain or each other. Each must
-- be missing, empty or marked as an earlier run's: the build directory with
-- `.playground-build`, the output with `.playground-bundle` (which the
-- packager, reading named files, never publishes). The output may not be a
-- symbolic link, and a marked one may hold only bundle files, which the run
-- replaces; only the build directory's own contents are ever removed.
local BUILD_MARKER = ".playground-build"
local OUT_MARKER = ".playground-bundle"
-- A `--provider` output holds only provider packages: `<stem>.a.gz`,
-- `<stem>_catalog.bin` and `<stem>.lock.json` per provider, and their
-- reserved staging names while one is published.
local PROVIDER_MARKER = ".playground-provider"
-- Single reserved non-published staging filename for atomic `titan.a.gz`
-- publication; recognized only as a regular file inside a marked output so an
-- interrupted run can be retried cleanly without accepting arbitrary `*.tmp`.
local PROVIDER_STAGE = ".titan.a.gz.stage"
-- The storage runtime's JavaScript, worker and SQLite service let the page
-- publish an image that links titan.fs, titan.sqlite3, os.cwd, os.chdir or
-- titan.lua (`app.worker.mjs`, `app.sqlite3.wasm`).
local STORAGE = { "titan-browser-vfs.mjs", "titan-browser-sql.mjs", "titan-storage-worker.mjs",
    "titan-sqlite3-service.wasm", "titan-browser-process.mjs" }
local BUNDLE = { ["titanc.wasm"] = "file", ["titanc.mjs"] = "file", ["stdlib_catalog.bin"] = "file",
    ["analysis-target"] = "file", ["absent-modules"] = "file", ["stdlib-sources.json"] = "file",
    ["titan.a.gz"] = "file", ["libtitan.a"] = "file", ["libtitan-lpeglabel.a"] = "file", ["liblua.a"] = "file",
    ["headers.tar"] = "file", ["link-plan.json"] = "file", ["titan-browser.mjs"] = "file",
    ["titan-wasm-factory.mjs"] = "file", ["titan-browser-thread.mjs"] = "file",
    ["LICENSE"] = "file", ["THIRD_PARTY_NOTICES.md"] = "file", ["LICENSES"] = "directory" }
for _, name in ipairs(STORAGE) do BUNDLE[name] = "file" end
-- Legacy bundle files an earlier `.playground-bundle` output may carry and
-- that this run migrates away from before writing the new bundle.
local LEGACY_BUNDLE = { ["titan.a"] = "file" }
local NOTICES = {}
for name in lfs.dir(paths.join(repository, "LICENSES")) do
    if name:sub(1, 1) ~= "." then NOTICES[#NOTICES + 1] = name end
end
table.sort(NOTICES, util.bytewise_less)

-- The physical spelling of `path`: resolve existing paths via OS `realpath`
-- BEFORE any lexical `..` folding (so ancestor symlinks followed by `..`
-- resolve to their true physical parent). For not-yet-existing outputs, peel
-- only plain trailing segments (rejecting `.`/`..` across missing segments)
-- until an existing ancestor resolves physically.
local function physical(path)
    local raw = path
    if not paths.is_absolute(raw) then
        local sep = package.config:sub(1, 1)
        local cwd = assert(lfs.currentdir())
        raw = cwd:sub(-1) == sep and (cwd .. raw) or (cwd .. sep .. raw)
    end
    local direct = strategy:realpath(raw)
    if direct then return direct end
    local missing = {}
    local cursor = raw:gsub("[/\\]+$", "")
    while cursor ~= "" and not lfs.symlinkattributes(cursor, "mode") do
        local parent, leaf = cursor:match("^(.*)[/\\]([^/\\]+)$")
        if not leaf then break end
        if leaf == "." or leaf == ".." then
            fail("ambiguous non-existent path traversal in '" .. path .. "'")
        end
        table.insert(missing, 1, leaf)
        cursor = parent == "" and "/" or parent
    end
    local real, err = strategy:realpath(cursor)
    if not real then fail("cannot resolve '" .. path .. "': " .. tostring(err)) end
    for _, name in ipairs(missing) do real = paths.join(real, name) end
    return real
end
local physical_build, physical_out = physical(build_dir), physical(out_dir)
local function refuse_overlaps(protected)
    for _, owned in ipairs({ { "the build directory", physical_build }, { "the output directory", physical_out } }) do
        for _, input in ipairs(protected) do
            if within(owned[2], input[2]) or within(input[2], owned[2]) then
                fail(owned[1] .. " '" .. owned[2] .. "' overlaps " .. input[1] .. " '" .. input[2] .. "'")
            end
        end
    end
end
refuse_overlaps({ { "the library sources", physical(paths.join(repository, "titan")) },
    { "the installation", physical(install_tree) }, { "the prefix", physical(prefix) } })
if within(physical_build, physical_out) or within(physical_out, physical_build) then
    fail("the build directory '" .. physical_build .. "' and the output directory '" .. physical_out .. "' overlap")
end
if provider_request then
    local provider_inputs = {
        { "the input playground bundle", physical(provider_request.bundle) },
        { "the provider source tree", physical(provider_request.tree) },
    }
    for _, directory in ipairs(provider_request.paths) do
        provider_inputs[#provider_inputs + 1] = {
            "a dependency provider directory", physical(directory),
        }
    end
    refuse_overlaps(provider_inputs)
    local tree_mode = lfs.symlinkattributes(provider_request.tree, "mode")
    if tree_mode == "link" then
        fail("the provider source tree '" .. provider_request.tree .. "' is a symbolic link; name the directory itself")
    elseif tree_mode ~= "directory" then
        fail("the provider source tree '" .. provider_request.tree .. "' is not a directory")
    end
end

local function entries(directory)
    local names = {}
    for name in lfs.dir(directory) do
        if name ~= "." and name ~= ".." then names[#names + 1] = name end
    end
    table.sort(names, util.bytewise_less)
    return names
end

for _, spec in ipairs({ { "the build directory", build_dir }, { "the output directory", out_dir } }) do
    if lfs.symlinkattributes(spec[2], "mode") == "link" then
        fail(spec[1] .. " '" .. spec[2] .. "' is a symbolic link; name the directory itself")
    end
    local mode = lfs.attributes(spec[2], "mode")
    if mode and mode ~= "directory" then fail("'" .. spec[2] .. "' is not a directory") end
end
-- Whether `directory` exists with entries but without its run's marker.
local function unowned(directory, marker)
    return lfs.attributes(directory, "mode") and #entries(directory) > 0 and
        lfs.symlinkattributes(paths.join(directory, marker), "mode") ~= "file"
end
if unowned(build_dir, BUILD_MARKER) then
    fail("the build directory '" .. build_dir .. "' holds files playground-sdk did not create; " ..
        "choose another TITAN_PLAYGROUND_BUILD_DIR")
end
local output_marker = provider_request and PROVIDER_MARKER or OUT_MARKER
if unowned(out_dir, output_marker) then
    fail("the output directory '" .. out_dir .. "' is not empty and is not an earlier " ..
        (provider_request and "provider package" or "playground bundle") ..
        "; choose an empty or missing " .. (provider_request and "PROVIDER_OUT" or "PLAYGROUND_OUT"))
end
-- A reused build directory never legitimately holds symlinks; refuse any before
-- touching either directory so no intermediate write can escape the build tree.
local function refuse_symlinks(directory, label)
    label = label or ("the build directory '" .. build_dir .. "'")
    for _, name in ipairs(entries(directory)) do
        local full = paths.join(directory, name)
        local mode = lfs.symlinkattributes(full, "mode")
        if mode == "link" then
            fail(label .. " contains symbolic link '" .. full .. "'")
        elseif mode == "directory" then
            refuse_symlinks(full, label)
        end
    end
end
if lfs.symlinkattributes(build_dir, "mode") == "directory" then
    refuse_symlinks(build_dir)
end
if provider_request then
    refuse_symlinks(provider_request.tree, "the provider source tree '" .. provider_request.tree .. "'")
end
-- Whether `name` is a file a `--provider` output may hold.
local function provider_package_file(name)
    return name == PROVIDER_MARKER or name:match("^[%w_-][%w_.-]*%.a%.gz$") or
        name:match("^[%w_-][%w_.-]*_catalog%.bin$") or name:match("^[%w_-][%w_.-]*%.lock%.json$") or
        name:match("^%.[%w_-][%w_.-]*%.a%.gz%.stage$")
end
if lfs.attributes(out_dir, "mode") and provider_request then
    for _, name in ipairs(entries(out_dir)) do
        if not provider_package_file(name) or lfs.symlinkattributes(paths.join(out_dir, name), "mode") ~= "file" then
            fail("the output directory '" .. out_dir .. "' holds '" .. name .. "', which is not a provider package file")
        end
    end
elseif lfs.attributes(out_dir, "mode") then
    local notices = {}
    for _, name in ipairs(NOTICES) do notices[name] = "file" end
    local expected = { [OUT_MARKER] = "file", [PROVIDER_STAGE] = "file" }
    for name, kind in pairs(BUNDLE) do expected[name] = kind end
    for name, kind in pairs(LEGACY_BUNDLE) do expected[name] = kind end
    for _, listing in ipairs({ { out_dir, expected }, { paths.join(out_dir, "LICENSES"), notices } }) do
        if lfs.symlinkattributes(listing[1], "mode") then
            for _, name in ipairs(entries(listing[1])) do
                if lfs.symlinkattributes(paths.join(listing[1], name), "mode") ~= listing[2][name] then
                    fail("the output directory '" .. out_dir .. "' holds '" .. name .. "', which is not a " ..
                        "bundle file")
                end
            end
        end
    end
end

-- A bundle file's path in the output directory.
local function output(name)
    assert(BUNDLE[name:match("^[^/]+")], name)
    return paths.join(out_dir, name)
end

local sdk = driver.installed_paths(install_tree, "browser")
local profile = read(paths.join(sdk.titan_bin, "build-profile"))
if profile ~= "validation\n" then
    fail("the playground needs a validation browser SDK; " .. sdk.titan_bin .. " is " .. profile:gsub("\n", ""))
end
local jobs = getenv("TITAN_JOBS") or "4"

-- The real validated descriptor of this SDK, without this script's own
-- build flags: it names the toolchain and the compile and link recipe of a
-- playground program.
driver.EXTRA_CPPFLAGS, driver.EXTRA_CFLAGS, driver.EXTRA_LDFLAGS = {}, {}, {}
driver.TITAN_ROOT = install_tree
driver.INSTALL_PATHS = driver.installed_paths(install_tree)
local build_context = driver.new_resolver_context({ io = strategy, target = "browser" })
local descriptor, descriptor_error = driver.context_target_descriptor(build_context)
if not descriptor then fail(descriptor_error) end
if #descriptor.include_dirs ~= 2 or descriptor.include_dirs[1] ~= sdk.lua_source or
    descriptor.include_dirs[2] ~= sdk.include then
    fail("unexpected browser include roots")
end
local wasi_sdk = descriptor.tools.location
refuse_overlaps({ { "wasi-sdk", physical(wasi_sdk) } })
ensure_dir(build_dir)
write(paths.join(build_dir, BUILD_MARKER), "")
ensure_dir(out_dir)
write(paths.join(out_dir, output_marker), "")
local stage_path = paths.join(out_dir, PROVIDER_STAGE)
if not provider_request and lfs.symlinkattributes(stage_path, "mode") == "file" then
    local removed, remove_err = os.remove(stage_path)
    if not removed then fail("cannot reclaim interrupted staging file '" .. stage_path .. "': " .. tostring(remove_err)) end
end

-- Every C object the bundle ships is compiled by the same titanc browser
-- recipe as the SDK's, plus prefix maps: line tables and `__FILE__` name the
-- checkout, SDK, wasi-sdk and this build's provider tree logically, so the
-- bytes do not depend on where those trees are. The provider's generated C
-- lives in its output root and its source copy below that root; both read as
-- `./titan/...`. Clang applies the last matching map, so the most specific
-- (longest) prefix comes last.
local lean_dir = paths.join(build_dir, "provider")
local provider_sources = paths.join(lean_dir, "src")
-- The browser titanc command for a provider built in `output` from the
-- sources copied to `sources`, searching `search` (dependency provider
-- directories) before the current directory.
local function titanc_environment(output, sources, search)
    local maps = { { repository, "." }, { install_tree, "titan-sdk" }, { wasi_sdk, "wasi-sdk" },
        { output, "." }, { sources, "." } }
    table.sort(maps, function(left, right) return #left[1] < #right[1] end)
    local flags = {}
    for index, map in ipairs(maps) do
        flags[index] = cdriver.shell_quote("-ffile-prefix-map=" .. map[1] .. "=" .. map[2])
    end
    local path_list = {}
    for _, directory in ipairs(search or {}) do path_list[#path_list + 1] = directory end
    path_list[#path_list + 1] = "."
    return { "env", "TITAN_ROOT=" .. install_tree, "TITAN_PATH_0_6=" .. table.concat(path_list, ";"), "TITAN_PATH=",
        "CPPFLAGS=", "TITAN_EXTRA_CPPFLAGS=" .. cdriver.shell_quote("-I" .. paths.join(repository, "vendor/lpeglabel")),
        "TITAN_EXTRA_CFLAGS=" .. table.concat(flags, " "), "TITAN_EXTRA_LDFLAGS=",
        paths.join(install_tree, "bin/titanc"), "--target", "browser" }
end

-- Run titanc in `directory` (default: the checkout), with the environment
-- `environment` (default: the standard library provider's).
local function titanc(arguments, what, directory, environment, run_options)
    local argv = { table.unpack(environment or titanc_environment(lean_dir, provider_sources)) }
    for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
    if directory then assert(lfs.chdir(directory)) end
    local output = run(argv, what, run_options)
    if directory then assert(lfs.chdir(repository)) end
    return output
end

local function copy_tree(source, destination)
    for name in lfs.dir(source) do
        if name ~= "." and name ~= ".." then
            local from, to = paths.join(source, name), paths.join(destination, name)
            local mode = lfs.symlinkattributes(from, "mode")
            if mode == "link" then
                fail("the provider source tree contains symbolic link '" .. from .. "'")
            elseif mode == "directory" then
                copy_tree(from, to)
            elseif mode == "file" then
                write(to, read(from))
            else
                fail("unsupported entry '" .. tostring(mode) .. "' in '" .. from .. "'")
            end
        end
    end
end

local function remove_tree(path)
    local mode = lfs.symlinkattributes(path, "mode")
    if mode == "directory" then
        for name in lfs.dir(path) do
            if name ~= "." and name ~= ".." then remove_tree(paths.join(path, name)) end
        end
        assert(lfs.rmdir(path))
    elseif mode then
        assert(os.remove(path))
    end
end

local node = getenv("TITAN_NODE") or "node"
-- Publish the deterministic gzip of `source` (< 25 MiB) at `destination`
-- through the reserved staging name `stage` and an atomic rename, after
-- checking the raw bytes against `expected_sha256` and a byte-exact round trip.
local gzip_script = [[
const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const [src, stage, dst, expectedSha] = process.argv.slice(1);
const raw = fs.readFileSync(src);
const rawSha = crypto.createHash('sha256').update(raw).digest('hex');
if (rawSha !== expectedSha) throw new Error(`provider sha256 mismatch: ${rawSha} !== ${expectedSha}`);
const gz = zlib.gzipSync(raw, { level: 9 });
if (gz.length < 10 || gz[0] !== 0x1f || gz[1] !== 0x8b || gz[2] !== 8 || gz[3] !== 0) {
  throw new Error('unexpected gzip header');
}
gz[4] = 0; gz[5] = 0; gz[6] = 0; gz[7] = 0; gz[9] = 0xff;
const decoded = zlib.gunzipSync(gz);
if (!decoded.equals(raw)) throw new Error('gzip round-trip byte mismatch');
const decodedSha = crypto.createHash('sha256').update(decoded).digest('hex');
if (decodedSha !== expectedSha) throw new Error(`round-trip sha256 mismatch: ${decodedSha} !== ${expectedSha}`);
let fd, created = false;
try {
  fd = fs.openSync(stage, 'wx', 0o644);
  created = true;
  fs.writeFileSync(fd, gz);
  fs.closeSync(fd);
  fd = undefined;
  fs.renameSync(stage, dst);
} catch (err) {
  if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  if (created) { try { fs.unlinkSync(stage); } catch {} }
  throw err;
}
]]
local function publish_gzip(source, stage, destination, expected_sha256, what)
    if lfs.symlinkattributes(stage, "mode") == "file" then
        local removed, remove_err = os.remove(stage)
        if not removed then fail("cannot reclaim interrupted staging file '" .. stage .. "': " .. tostring(remove_err)) end
    end
    run({ node, "-e", gzip_script, "--", source, stage, destination, expected_sha256 }, what)
end

local function check_size(filename)
    local size = lfs.symlinkattributes(filename, "mode") == "file" and lfs.attributes(filename, "size")
    if not size then fail("the file '" .. filename .. "' was not written") end
    if size >= MAX_ASSET_BYTES then
        fail("the file '" .. filename .. "' is " .. size .. " bytes; the limit is " .. MAX_ASSET_BYTES)
    end
end

-- Build one extra provider from its sources in a fresh output root inside the
-- build directory, with the SDK's own recipe, and package it into
-- `destination`: `<stem>.a.gz`, `<stem>_catalog.bin`, `<stem>.lock.json`.
-- The archive holds exactly the objects this build compiled: its source
-- modules and C sources, never the members of the providers it imports (a
-- browser library build would compose those in). The catalog binds the
-- archive's members to those objects, so no prebuilt or differently
-- configured object can be packaged. `request`: `name`, `tree`, `roots`,
-- `c_sources` (relative to `tree`), `paths` (dependency provider
-- directories, such as an earlier package's output root).
local function package_provider(handle, request, destination)
    local prefix = staticmetadata.valid_relative_archive(request.name)
    if not prefix then fail("invalid provider archive name '" .. tostring(request.name) .. "'") end
    local root = paths.join(build_dir, "providers", prefix)
    local sources = paths.join(root, "src")
    assert(within(physical(root), physical_build))
    remove_tree(root)
    ensure_dir(root)
    -- A fresh build context: an analysis context opened since (the semantic
    -- handle's) owns the compiler caches now.
    local context = driver.new_resolver_context({ io = strategy, target = "browser" })
    local claimed, claim_error = driver.validate_output_target(context, root, true)
    if not claimed then fail(claim_error) end
    copy_tree(request.tree, sources)
    local arguments = { "--output", root, "-c", "-j" .. jobs, "-q", "-I", sources }
    for _, source in ipairs(request.c_sources) do
        if paths.is_absolute(source) then fail("provider C source '" .. source .. "' must be relative to its tree") end
        arguments[#arguments + 1] = "--c-source"
        arguments[#arguments + 1] = paths.join(sources, source)
    end
    if #request.c_sources > 0 then arguments[#arguments + 1] = "--print-c-objects" end
    for _, name in ipairs(request.roots) do arguments[#arguments + 1] = name end
    local search = {}
    for _, directory in ipairs(request.paths) do search[#search + 1] = physical(directory) end
    local printed = titanc(arguments, "building provider " .. request.name, sources,
        titanc_environment(root, sources, search),
        #request.c_sources > 0 and { stderr_to_stdout = false } or nil)
    -- Module objects (primaries before their parts, bytewise), then the C
    -- objects in exact --c-source order.
    local objects, seen = {}, {}
    local function collect(directory)
        for _, name in ipairs(entries(directory)) do
            local full = paths.join(directory, name)
            local mode = lfs.symlinkattributes(full, "mode")
            if mode == "directory" and full ~= sources and name:sub(1, 1) ~= "." then
                collect(full)
            elseif mode == "file" and name:match("%.o$") then
                objects[#objects + 1], seen[full] = full, true
            end
        end
    end
    collect(root)
    local c_objects, c_err = parse_printed_c_objects(
        printed, #request.c_sources, request.name, paths)
    if not c_objects then fail(c_err) end
    for _, line in ipairs(c_objects) do
        if not seen[line] then objects[#objects + 1], seen[line] = line, true end
    end
    local inputs, members = {}, {}
    for index, object in ipairs(objects) do
        local bytes = read(object)
        local classified, err = staticmetadata.classify_object(bytes, object, descriptor.fingerprint)
        if not classified then fail(err) end
        inputs[index] = { path = paths.basename(object), object = classified }
        members[index] = sha256.hex_via(support._sha256_binary, bytes)
    end
    local archive_path = paths.join(root, request.name)
    local built, archive_error = driver.build_static_archive(archive_path, inputs, nil, descriptor.fingerprint,
        false, nil, context)
    if not built then fail(archive_error) end
    assert(driver.close_resolver_context(context))
    local archive = read(archive_path)
    local catalog, catalog_error = driver.browser_provider_catalog(handle, request.name, archive, { members = members })
    if not catalog then fail(catalog_error) end
    local lock = assert(driver.browser_provider_lock(handle, catalog))
    local stem = prefix
    local archive_file, catalog_file, lock_file = stem .. ".a.gz", stem .. "_catalog.bin", stem .. ".lock.json"
    ensure_dir(destination)
    publish_gzip(archive_path, paths.join(destination, "." .. archive_file .. ".stage"),
        paths.join(destination, archive_file), lock.archive_sha256, "compressing " .. request.name)
    write(paths.join(destination, catalog_file), catalog)
    write_json(paths.join(destination, lock_file), {
        lock = lock,
        archive = { path = archive_file, encoding = "gzip", bytes = #archive },
        catalog = { path = catalog_file, bytes = #catalog },
    })
    for _, name in ipairs({ archive_file, catalog_file, lock_file }) do check_size(paths.join(destination, name)) end
    return lock
end

-- `make playground-provider`: package one provider against an existing
-- bundle, which must have been built from the installed browser SDK.
if provider_request then
    local bundle = provider_request.bundle
    if lfs.symlinkattributes(paths.join(bundle, OUT_MARKER), "mode") ~= "file" then
        fail("'" .. bundle .. "' is not a playground bundle (no " .. OUT_MARKER .. ")")
    end
    local digest_context = { cache_adapter = { sha256_binary = support._sha256_binary } }
    local packaged_bytes = read(paths.join(bundle, "analysis-target"))
    local installed = assert(browser_target.decode_analysis(digest_context,
        read(paths.join(sdk.titan_bin, "analysis-target"))))
    local packaged, packaged_error = browser_target.decode_analysis(digest_context, packaged_bytes)
    if not packaged then fail("bundle analysis-target: " .. tostring(packaged_error)) end
    installed.provider_sha256, packaged.provider_sha256 = nil, nil
    if browser_target.encode_analysis_data(digest_context, installed) ~=
        browser_target.encode_analysis_data(digest_context, packaged) then
        fail("the bundle '" .. bundle .. "' was not built from the installed browser SDK " .. sdk.titan_bin)
    end
    local memory_root = "/bundle"
    local directory = driver.installed_paths(memory_root, "browser").titan_bin
    local handle, handle_error = driver.browser_analysis_target(memory_root, {
        io = compiler_io.new_memory({ files = {
            [directory .. "/analysis-target"] = packaged_bytes,
            [directory .. "/absent-modules"] = read(paths.join(bundle, "absent-modules")),
        } }),
        catalog = read(paths.join(bundle, "stdlib_catalog.bin")),
        cache_adapter = digest_context.cache_adapter,
    })
    if not handle then fail(handle_error) end
    provider_request.roots = roots
    package_provider(handle, provider_request, out_dir)
    print("playground-provider: wrote " .. out_dir)
    os.exit(0)
end

-- 1. The runtime and LPegLabel archives, from the SDK's own sources.
local runtime_archive = paths.join(build_dir, "runtime/libtitan.a")
local lpeglabel_archive = paths.join(build_dir, "runtime/libtitan-lpeglabel.a")
do
    local arguments = { "--output", paths.join(build_dir, "runtime"), "-c", "-q", "--print-c-objects" }
    local sources = {}
    for _, list in ipairs({ runtime_sources, lpeglabel_sources }) do
        for _, source in ipairs(list) do
            sources[#sources + 1] = source
            arguments[#arguments + 1] = "--c-source"
            arguments[#arguments + 1] = source
        end
    end
    local objects = {}
    for line in titanc(arguments, "compiling the runtime"):gmatch("[^\n]+") do objects[#objects + 1] = line end
    if #objects ~= #sources then fail("unexpected runtime object list") end
    -- Members are named after their sources, not the certified object paths.
    local function archive(output, first, last)
        local inputs = {}
        for index = first, last do
            local classified, err = staticmetadata.classify_object(read(objects[index]), objects[index],
                descriptor.fingerprint)
            if not classified then fail(err) end
            local member = paths.basename(sources[index]):gsub("%.c$", ".o")
            inputs[#inputs + 1] = { path = member, object = classified }
        end
        local built, err = driver.build_static_archive(output, inputs, nil, descriptor.fingerprint, false, nil,
            build_context)
        if not built then fail(err) end
    end
    archive(runtime_archive, 1, #runtime_sources)
    archive(lpeglabel_archive, #runtime_sources + 1, #objects)
end

-- The fork owns the browser Lua build. Its line tables name the builder's
-- checkout and wasi-sdk and never reach a trace table, which keeps only
-- `.titan` rows, so the bundle's copy drops its debug sections.
local lua_archive = paths.join(build_dir, "runtime/liblua.a")
run({ paths.join(wasi_sdk, "bin/llvm-objcopy"), "--strip-debug", sdk.liblua, lua_archive }, "stripping liblua.a")

-- 2. The link-only provider: the browser standard library rebuilt without
-- source records. It compiles a copy of the library's sources inside its
-- output root, which the compiler relocates, so the identities of the C
-- headers beside those sources (and with them the provider's metadata) do not
-- name the checkout. The root is claimed for the browser target, as titanc
-- claims an empty one, before the copy makes it nonempty.
do
    -- Inside the marked build directory: never anything else.
    assert(within(physical(provider_sources), physical_build))
    remove_tree(provider_sources)
    ensure_dir(lean_dir)
    local claimed, claim_error = driver.validate_output_target(build_context, lean_dir, true)
    if not claimed then fail(claim_error) end
    copy_tree(paths.join(repository, "titan"), paths.join(provider_sources, "titan"))
    local arguments = { "--output", lean_dir, "--source-first", "--no-source-records", "-j" .. jobs,
        "-X", lpeglabel_archive, "-q" }
    for _, root in ipairs(roots) do arguments[#arguments + 1] = root end
    titanc(arguments, "building the link-only provider", provider_sources)
end
local provider_path = paths.join(lean_dir, "titan.a")
local provider = read(provider_path)
local digest_context = { cache_adapter = { sha256_binary = support._sha256_binary } }
local provider_sha256 = sha256.hex_via(support._sha256_binary, provider)
-- Publish deterministic `titan.a.gz` directly into `out_dir` (no named
-- intermediate in `build_dir`), keeping raw `titan.a` inside `build_dir` for
-- canonical semantic binding and catalog scanning. Legacy `titan.a` is
-- removed only after `titan.a.gz` is in place so an interruption before
-- rename never leaves a bundle without a provider.
publish_gzip(provider_path, stage_path, output("titan.a.gz"), provider_sha256, "compressing titan.a")
for name in pairs(LEGACY_BUNDLE) do
    local stale = paths.join(out_dir, name)
    if lfs.symlinkattributes(stale, "mode") == "file" then
        local removed, remove_err = os.remove(stale)
        if not removed then fail("cannot remove legacy bundle file '" .. stale .. "': " .. tostring(remove_err)) end
    end
end

-- 3. The semantic assets: analysis-target rebound to this provider, and the
-- catalog captured from one validated scan of it.
local analysis = assert(browser_target.decode_analysis(digest_context, read(paths.join(sdk.titan_bin, "analysis-target"))))
analysis.provider_sha256 = provider_sha256
local analysis_bytes = assert(browser_target.encode_analysis_data(digest_context, analysis))
local absent = read(paths.join(sdk.titan_bin, "absent-modules"))
local semantic_root = paths.join(build_dir, "semantic")
local semantic = driver.installed_paths(semantic_root, "browser").titan_bin
write(paths.join(semantic, "titan.a"), provider)
write(paths.join(semantic, "analysis-target"), analysis_bytes)
write(paths.join(semantic, "absent-modules"), absent)
local handle, handle_error = driver.browser_analysis_target(semantic_root)
if not handle then fail(handle_error) end
local catalog = assert(driver.browser_analysis_catalog(handle))
write(output("analysis-target"), analysis_bytes)
write(output("absent-modules"), absent)
write(output("stdlib_catalog.bin"), catalog)

-- 4. The selected browser sources of every provider module, keyed by their
-- checkout-relative paths (the paths the provider's line tables name).
do
    local context = driver.new_resolver_context({ target = "browser", analysis_only = true,
        browser_analysis_target = handle })
    local sources = {}
    local checkout = repository .. "/"
    for _, name in ipairs(sorted_keys(assert(graphcodec.decode(catalog)).modules)) do
        local source, err = driver.resolve_source(context, name, repository)
        if not source then fail("cannot resolve the source of " .. name .. ": " .. tostring(err)) end
        for _, filename in ipairs(source.files) do
            if filename:sub(1, #checkout) ~= checkout then fail(filename .. " is outside " .. repository) end
            sources[filename:sub(#checkout + 1)] = read(filename)
        end
    end
    assert(driver.close_resolver_context(context))
    write_json(output("stdlib-sources.json"), sources)
end

-- 5. The compile and link recipe of a playground program.
do
    local plan, err = driver.browserlink.profile(descriptor, { purpose = "program" })
    if not plan then fail(err) end
    local compile_flags = {}
    for index, flag in ipairs(descriptor.compile_flags) do compile_flags[index] = flag end
    write_json(output("link-plan.json"), {
        compile_flags = compile_flags, include_roots = { "lua", "sdk" },
        link_flags = plan.link_flags, optimizer_flags = plan.optimizer_flags,
        provider_archive = {
            path = "titan.a.gz",
            encoding = "gzip",
            bytes = #provider,
            sha256 = analysis.provider_sha256,
        },
        -- Every provider of the bundle; extra providers come with their own
        -- locks (`make playground-provider`).
        providers = { { name = "titan.a", path = "titan.a.gz", encoding = "gzip", bytes = #provider,
            sha256 = analysis.provider_sha256 } },
    })
end

-- 6. The include roots those flags name: verified browser Lua headers and
-- the Titan SDK headers.
do
    local entries = { { name = "lua" } }
    local lua_headers = {}
    for name in lfs.dir(sdk.lua_source) do
        if name:match("%.h$") then lua_headers[#lua_headers + 1] = name end
    end
    table.sort(lua_headers, util.bytewise_less)
    for _, name in ipairs(lua_headers) do
        entries[#entries + 1] = { name = "lua/" .. name, contents = read(paths.join(sdk.lua_source, name)) }
    end
    local sdk_entries, directories = {}, { sdk = true }
    for _, relative in ipairs(browser_target.SDK_HEADERS) do
        local directory = relative:match("^(.*)/[^/]+$")
        if directory then directories["sdk/" .. directory] = true end
        sdk_entries["sdk/" .. relative] = read(paths.join(sdk.include, relative))
    end
    for directory in pairs(directories) do sdk_entries[directory] = false end
    for _, name in ipairs(sorted_keys(sdk_entries)) do
        entries[#entries + 1] = { name = name, contents = sdk_entries[name] or nil }
    end
    write(output("headers.tar"), ustar(entries))
end

-- 7. The compiler Wasm: this installation's compiler Lua, its pure Lua
-- dependencies and the playground entry, over the bundle's browser Lua,
-- LPegLabel and Titan support archives.
do
    local share = paths.join(install_tree, "share/lua/5.5")
    local modules = {}
    local excluded = { ["titan-compiler.build"] = true, ["titan-compiler.build_worker"] = true,
        ["titan-compiler.process"] = true, ["titan-compiler.titanc"] = true }
    local function collect(directory, relative)
        for name in lfs.dir(directory) do
            local full, child = paths.join(directory, name), relative .. "/" .. name
            local mode = name:sub(1, 1) ~= "." and lfs.attributes(full, "mode")
            if mode == "directory" then
                collect(full, child)
            elseif mode == "file" and name:match("%.lua$") then
                local modname = child:gsub("%.lua$", ""):gsub("/", ".")
                if not excluded[modname] then modules[modname] = { file = child, source = read(full) } end
            end
        end
    end
    collect(paths.join(share, "titan-compiler"), "titan-compiler")
    collect(paths.join(share, "c-parser"), "c-parser")
    modules.relabel = { file = "relabel.lua", source = read(paths.join(repository, "vendor/lpeglabel/relabel.lua")) }
    modules.inspect = { file = "inspect.lua", source = read(paths.join(share, "inspect.lua")) }
    modules.lfs = { file = "lfs.lua", source = read(paths.join(repository, "titan-runtime/playground/lfs.lua")) }
    local chunks = { "-- Generated by scripts/playground_sdk.lua: the playground compiler's Lua modules.\n",
        "local preload, load = package.preload, load\n",
        "local function module(name, chunkname, source)\n",
        "    preload[name] = function(...) return assert(load(source, chunkname, \"t\"))(...) end\n",
        "end\n" }
    for _, modname in ipairs(sorted_keys(modules)) do
        local item = modules[modname]
        chunks[#chunks + 1] = string.format("module(%q, %q, ", modname, "@" .. item.file) ..
            long_string(item.source) .. ")\n"
    end
    chunks[#chunks + 1] = 'assert(require("titan-compiler.browsertrace")._native_available(), ' ..
        '"playground titanc.wasm must register native browsertrace helpers")\n'
    chunks[#chunks + 1] = 'return require("titan-compiler.playground").host()\n'
    local wasm_dir = paths.join(build_dir, "titanc")
    write(paths.join(wasm_dir, "titanc-bundle.lua"), table.concat(chunks))
    local compile = browser_target.compiler_argv(descriptor.tools)
    for _, flag in ipairs(descriptor.compile_flags) do compile[#compile + 1] = flag end
    for _, argument in ipairs({ "-std=c23", "-I", sdk.lua_source, "--embed-dir=" .. wasm_dir, "-c",
            paths.join(repository, "titan-runtime/playground/titanc.c"), "-o", paths.join(wasm_dir, "titanc.o") }) do
        compile[#compile + 1] = argument
    end
    run(compile, "compiling titanc.c")
    local link = browser_target.compiler_argv(descriptor.tools)
    for _, argument in ipairs({ "-mexec-model=reactor", "-Wl,--stack-first", "-Wl,-z,stack-size=8388608",
            "-Wl,--strip-debug", "-o", output("titanc.wasm"), paths.join(wasm_dir, "titanc.o"),
            lua_archive, runtime_archive, lpeglabel_archive,
            "-lsetjmp", "-lwasi-emulated-process-clocks", "-lc-printscan-long-double" }) do
        link[#link + 1] = argument
    end
    run(link, "linking titanc.wasm")
end

-- 8. The remaining inputs of a playground link and its loader, the adapter,
-- and the notices covering every redistributed file.
write(output("liblua.a"), read(lua_archive))
write(output("libtitan.a"), read(runtime_archive))
write(output("libtitan-lpeglabel.a"), read(lpeglabel_archive))
for _, name in ipairs({ "titan-browser.mjs", "titan-wasm-factory.mjs", "titan-browser-thread.mjs",
        table.unpack(STORAGE) }) do
    write(output(name), read(paths.join(sdk.titan_bin, name)))
end
write(output("titanc.mjs"), read(paths.join(repository, "titan-runtime/playground/titanc.mjs")))
for _, name in ipairs({ "LICENSE", "THIRD_PARTY_NOTICES.md" }) do
    write(output(name), read(paths.join(repository, name)))
end
for _, name in ipairs(NOTICES) do
    write(output("LICENSES/" .. name), read(paths.join(repository, "LICENSES/" .. name)))
end
-- Every published file, each notice included, must exist under the cap.
local published = {}
for name, kind in pairs(BUNDLE) do
    if kind == "file" then published[#published + 1] = name end
end
for _, name in ipairs(NOTICES) do published[#published + 1] = "LICENSES/" .. name end
table.sort(published, util.bytewise_less)
for _, name in ipairs(published) do
    local size = lfs.symlinkattributes(output(name), "mode") == "file" and lfs.attributes(output(name), "size")
    if not size then fail("the bundle file '" .. name .. "' was not written") end
    if size >= MAX_ASSET_BYTES then
        fail("the bundle file '" .. name .. "' is " .. size .. " bytes; the limit is " .. MAX_ASSET_BYTES)
    end
end
if lfs.symlinkattributes(stage_path, "mode") ~= nil then
    fail("the staging file '" .. PROVIDER_STAGE .. "' remained in '" .. out_dir .. "'")
end

-- 9. The compiler must open over its own catalog and emit a program, and
-- over two mock packages, packaged as `make playground-provider` packages
-- them: `zb` imports `za`, so their link order is the reverse of their names,
-- and `za` carries a C payload.
local smoke_providers = paths.join(build_dir, "smoke-providers")
do
    local sources = paths.join(build_dir, "smoke-sources")
    assert(within(physical(sources), physical_build) and within(physical(smoke_providers), physical_build))
    remove_tree(sources)
    remove_tree(smoke_providers)
    write(paths.join(sources, "za/za_native.h"), "int za_native_base(void);\n")
    write(paths.join(sources, "za/za_native.c"), "#include \"za_native.h\"\nint za_native_base(void) { return 40; }\n")
    write(paths.join(sources, "za/za.titan"), table.concat({
        'local math = import "math"',
        'foreign import "za_native.h"',
        "",
        "-- The base of the mock package chain.",
        "function base(): integer",
        "    return math.abs(ffi.za_native_base() as integer)",
        "end",
        "",
    }, "\n"))
    write(paths.join(sources, "zb/zb.titan"), table.concat({
        'local za = import "za"',
        "",
        "-- Two parts of the mock answer.",
        "record Pair",
        "    left: integer",
        "    right: integer",
        "end",
        "",
        "-- The parts, the first from the package `za`.",
        "function pair(): Pair",
        "    return Pair(za.base(), 2)",
        "end",
        "",
        "-- The sum of both parts.",
        "function total(parts: Pair): integer",
        "    return parts.left + parts.right",
        "end",
        "",
    }, "\n"))
    package_provider(handle, { name = "za.a", tree = paths.join(sources, "za"), roots = { "za" },
        c_sources = { "za_native.c" }, paths = {} }, smoke_providers)
    package_provider(handle, { name = "zb.a", tree = paths.join(sources, "zb"), roots = { "zb" },
        c_sources = {}, paths = { paths.join(build_dir, "providers/za") } }, smoke_providers)
end
run({ node, paths.join(repository, "scripts/playground_smoke.mjs"), out_dir, smoke_providers },
    "checking titanc.wasm")
print("playground-sdk: wrote " .. out_dir)
