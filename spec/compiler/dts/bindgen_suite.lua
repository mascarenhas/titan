-- Standalone pure-Lua port of spec/dts_bindgen_spec.lua (30 tests; zero Busted, zero legacy compiler).
-- Exercises decoupled titan-compiler/dts/*.lua + the compiled titan-dts-gen + real ABI 3 titanc + titan-browser-run (Node + Chromium).
return function(H, env)
local assert = H.assert
local describe, it, after_each, pending = env.describe, env.it, env.after_each, env.pending
local lfs = require "lfs"
local dts = require "titan-compiler.dts"
local naming = require "titan-compiler.dts.naming"
local paths = require "titan-compiler.path"

local REPO = assert(os.getenv("TEST_REPO"), "TEST_REPO required")
local ABI3 = assert(os.getenv("TITAN_ABI3_PREFIX"), "TITAN_ABI3_PREFIX required")
local LUA_PREFIX = os.getenv("TITAN_LUA_PREFIX") or ABI3
local LUA_EXE = LUA_PREFIX .. "/bin/lua"
local DTS_GEN = os.getenv("TITAN_DTS_GEN") -- only for the CLI group
local TITANC = ABI3 .. "/bin/titanc"
local BROWSER_RUN = ABI3 .. "/lib/titan-browser/0.7/titan-browser-run"
local NODE_BIN = os.getenv("TITAN_NODE") or "node"
local CHROME_BIN = os.getenv("TITAN_CHROME") or ""
local WASI_SDK = os.getenv("WASI_SDK_PATH") or "/opt/wasi-sdk"
local WASM_OPT = os.getenv("WASM_OPT") or "wasm-opt"
local TMP_BASE = os.getenv("TMPDIR") or "/tmp"
local platform = { windows = (package.config:sub(1, 1) == "\\") }
local process = { capture = H.capture }

local function base_tool_env(extra)
  local cc = os.getenv("TITAN_CLANG") or "clang"
  local lld = os.getenv("TITAN_LLD") or os.getenv("TITAN_LD_LLD") or ""
  local ar = os.getenv("TITAN_AR") or os.getenv("TITAN_LLVM_AR") or ""
  local path_parts = { LUA_PREFIX .. "/bin", "/usr/bin", "/bin" }
  if cc:find("/", 1, true) then table.insert(path_parts, 1, cc:match("^(.*)/[^/]+$")) end
  if lld ~= "" and lld:find("/", 1, true) then table.insert(path_parts, 1, lld:match("^(.*)/[^/]+$")) end
  if WASM_OPT:find("/", 1, true) then table.insert(path_parts, 1, WASM_OPT:match("^(.*)/[^/]+$")) end
  local e = {
    HOME = TMP_BASE,
    TITAN_ROOT = ABI3,
    TITAN_PATH_0_7 = false,
    TITAN_PATH_0_6 = false,
    TITAN_PATH = false,
    TITAN_TARGET = false,
    TITAN_TARGET_PACK = false,
    TITAN_BROWSER_SDK = false,
    CPATH = false,
    C_INCLUDE_PATH = false,
    CPLUS_INCLUDE_PATH = false,
    LIBRARY_PATH = false,
    CCC_OVERRIDE_OPTIONS = false,
    TITAN_CLANG = cc,
    TITAN_CLANG_RESOURCES = os.getenv("TITAN_CLANG_RESOURCES") or "",
    TITAN_SYSTEM_INCLUDES = "/usr/local/include;/usr/include/x86_64-linux-gnu;/usr/include",
    WASI_SDK_PATH = WASI_SDK,
    WASM_OPT = WASM_OPT,
    TITAN_NODE = NODE_BIN,
    TITAN_CHROME = CHROME_BIN,
    TMPDIR = TMP_BASE,
    TERM = "dumb",
    PATH = table.concat(path_parts, ":"),
  }
  if lld ~= "" then e.TITAN_LLD = lld end
  if ar ~= "" then e.TITAN_AR = ar end
  for k, v in pairs(extra or {}) do e[k] = v end
  return e
end

-- Pure-Lua Wasm import-section allowlist verifier matching scripts/check_browser_gate.lua:
-- checks module, name, import kind, and exact function/tag signature against scripts/browser_imports.lua.
local WASM_VALTYPES = {
  [0x7f] = "i32", [0x7e] = "i64", [0x7d] = "f32", [0x7c] = "f64",
  [0x7b] = "v128", [0x70] = "funcref", [0x6f] = "externref", [0x69] = "exnref",
}
local WASM_IMPORT_KINDS = { [1] = "table", [2] = "memory", [3] = "global", [4] = "tag" }

local function check_wasm_imports(image_mjs, classes)
  local wasm_path = image_mjs:gsub("%.mjs$", ".wasm")
  local raw = H.read(wasm_path)
  assert(raw:sub(1, 8) == "\0asm\1\0\0\0", "not a Wasm module: " .. wasm_path)
  local manifest = dofile(REPO .. "/scripts/browser_imports.lua")
  local permitted = {}
  local want = {}
  for _, c in ipairs(classes) do
    assert(manifest.classes[c], "unknown browser import class " .. tostring(c))
    want[c] = true
  end
  for _, row in ipairs(manifest.imports) do
    if want[row[1]] then
      local key = row[2] .. "\0" .. row[3]
      permitted[key] = permitted[key] or {}
      permitted[key][row[4]] = true
    end
  end
  local pos = 9
  local function uleb()
    local val, shift = 0, 0
    while true do
      local b = raw:byte(pos); pos = pos + 1
      val = val + ((b & 0x7f) << shift)
      if (b & 0x80) == 0 then return val end
      shift = shift + 7
    end
  end
  local function read_valtypes()
    local count = uleb()
    local items = {}
    for i = 1, count do
      local code = raw:byte(pos); pos = pos + 1
      items[i] = assert(WASM_VALTYPES[code], string.format("unsupported Wasm valtype 0x%02x", code))
    end
    return table.concat(items, ",")
  end
  local types = {}
  while pos <= #raw do
    local id = raw:byte(pos); pos = pos + 1
    local sz = uleb()
    local stop = pos + sz
    if id == 1 then
      local n = uleb()
      for i = 0, n - 1 do
        local form = raw:byte(pos); pos = pos + 1
        assert(form == 0x60, string.format("unexpected Wasm type form 0x%02x", form))
        local params = read_valtypes()
        local results = read_valtypes()
        types[i] = "(" .. params .. ")->(" .. results .. ")"
      end
    elseif id == 2 then
      local n = uleb()
      for _ = 1, n do
        local ml = uleb(); local mod = raw:sub(pos, pos + ml - 1); pos = pos + ml
        local nl = uleb(); local nm = raw:sub(pos, pos + nl - 1); pos = pos + nl
        local kind = raw:byte(pos); pos = pos + 1
        local sig
        if kind == 0 then
          local tidx = uleb()
          sig = assert(types[tidx], "invalid Wasm function import type index " .. tostring(tidx))
        elseif kind == 1 then
          pos = pos + 1; local fl = uleb(); uleb(); if (fl & 1) ~= 0 then uleb() end
          sig = WASM_IMPORT_KINDS[1]
        elseif kind == 2 then
          local fl = uleb(); uleb(); if (fl & 1) ~= 0 then uleb() end
          sig = WASM_IMPORT_KINDS[2]
        elseif kind == 3 then
          pos = pos + 2
          sig = WASM_IMPORT_KINDS[3]
        elseif kind == 4 then
          pos = pos + 1; local tidx = uleb()
          sig = WASM_IMPORT_KINDS[4] .. " " .. assert(types[tidx], "invalid Wasm tag import type index")
        else
          error("unknown Wasm import kind " .. tostring(kind))
        end
        local key = mod .. "\0" .. nm
        assert(permitted[key] and permitted[key][sig],
          "disallowed Wasm import " .. mod .. "." .. nm .. " " .. sig .. " in " .. wasm_path)
      end
      break
    end
    pos = stop
  end
end

local files = {
  mkdir = H.mkdir,
  write = H.write,
  read = H.read,
  remove = H.remove,
}
function files.new()
  local root = H.temp_dir(TMP_BASE)
  local src = root .. "/src"
  local out = root .. "/out"
  H.mkdir(src); H.mkdir(out)
  return {
    root = root,
    source = src,
    output = out,
    close = function(self) H.remove(self.root) end,
    run = function(_, argv, extra) return H.capture(argv, { cwd = root, env = base_tool_env(extra) }) end,
  }
end

local toolchain = {
  repository = REPO,
  require = function(spec)
    if spec and spec.chrome and CHROME_BIN == "" then
      return nil, "TITAN_CHROME not set"
    end
    return {
      lua = LUA_EXE,
      node = { path = NODE_BIN },
      chrome = CHROME_BIN ~= "" and { path = CHROME_BIN } or nil,
    }
  end,
  runner = function(_, ...)
    local argv = { BROWSER_RUN }
    for i = 1, select("#", ...) do argv[#argv + 1] = select(i, ...) end
    return argv
  end,
  check_imports = check_wasm_imports,
}

local function format_diags(diags)
  local out = {}
  for i = 1, #diags do out[i] = dts.format_diagnostic(diags[i]) end
  return table.concat(out, "\n")
end

local function compile_ok(filename, source, options)
  local res = dts.compile_file(filename, source, options)
  assert.is_table(res)
  assert.equal(0, #res.diagnostics, "unexpected diagnostics:\n" .. format_diags(res.diagnostics))
  local titan_path, titan_src = next(res.files)
  assert.is_string(titan_path, "expected generated .browser.titan output")
  assert.is_string(titan_src)
  local js_src
  if not (options and options.no_js) then
    local js_path
    js_path, js_src = next(res.bindings)
    assert.is_string(js_path, "expected generated .bindings.mjs output")
    assert.is_string(js_src)
  end
  return res, titan_src, js_src
end

local function compile_err(filename, source, options)
  local res = dts.compile_file(filename, source, options)
  assert.is_table(res)
  assert.is_true(#res.diagnostics > 0, "expected compile diagnostics for " .. filename)
  return res, format_diags(res.diagnostics)
end

local temp_dirs = {}
local active_fixture

local function make_tempdir()
  local root = H.temp_dir(TMP_BASE)
  temp_dirs[#temp_dirs + 1] = root
  return root
end

local function cleanup_all()
  if active_fixture then
    active_fixture:close()
    active_fixture = nil
  end
  for i = #temp_dirs, 1, -1 do
    H.remove(temp_dirs[i])
    temp_dirs[i] = nil
  end
end

local function run_dts_gen(cwd, args, env_extra)
  local argv = { DTS_GEN }
  for _, a in ipairs(args) do argv[#argv + 1] = a end
  return H.capture(argv, { cwd = cwd, env = base_tool_env(env_extra) })
end

local function run_node_esm(info, cwd, script_name, script_source)
  local script_path = paths.join(cwd, script_name)
  files.write(script_path, script_source)
  return H.capture({ info.node.path, script_path }, { cwd = cwd, env = base_tool_env() })
end

local function lint_browser_sources(sources_map, module_names)
  local fx = files.new()
  active_fixture = fx
  for rel, content in pairs(sources_map) do
    files.write(fx.source .. "/" .. rel, content)
  end
  local argv = { TITANC, "--lint", "--lint-enable=all", "--lint-deny=warnings", "--lint-deny=hints",
    "-T", "browser", "-t", fx.source }
  for _, m in ipairs(module_names) do argv[#argv + 1] = m end
  local res = H.capture(argv, { cwd = fx.root, env = base_tool_env() })
  assert.is_true(res.ok, "ABI 3 titanc --lint failed:\n" .. res.output)
  assert.equal("", res.output, "expected 0 warnings and 0 hints, got:\n" .. res.output)
  fx:close()
  active_fixture = nil
end

local function build_browser_app(_, fx, tree, module_name, image_name)
  local output = fx.output .. "/images"
  files.mkdir(output)
  local image = output .. "/" .. image_name .. ".mjs"
  local argv = { TITANC, "-q", "--target", "browser", "--incremental",
    "-t", tree, "-o", output, "--exe", image, module_name }
  local result = fx:run(argv)
  assert.is_true(result.ok, "ABI 3 browser build failed for " .. module_name .. ":\n" .. result.output)
  toolchain.check_imports(image, { "entry" })
  return "out/images/" .. image_name .. ".mjs"
end

local function run_with_bindings(info, fx, engine, bindings_files, image_rel, import_map)
  local argv = toolchain.runner(info, "--engine", engine,
    "--timeout", "120000", "--grace", "1500", "--root", fx.root)
  for _, bf in ipairs(bindings_files) do
    argv[#argv + 1] = "--bindings"
    argv[#argv + 1] = bf
  end
  if import_map then
    argv[#argv + 1] = "--import-map"
    argv[#argv + 1] = import_map
  end
  argv[#argv + 1] = image_rel
  return fx:run(argv)
end

describe("dts naming, @titan-rename, collisions, and literal-tag factories", function()
    after_each(cleanup_all)

    it("converts identifiers deterministically with to_snake_case and rejects '$'", function()
        local cases = {
            { "fillRect", "fill_rect" },
            { "drawImage", "draw_image" },
            { "getElementById", "get_element_by_id" },
            { "createImageData", "create_image_data" },
            { "URL", "url" },
            { "innerHTML", "inner_html" },
            { "getHTMLRoot", "get_html_root" },
            { "SRGBColorSpace", "srgb_color_space" },
            { "RGBAFormat", "rgba_format" },
            { "ctx2D", "ctx_2d" },
            { "texSubImage2D", "tex_sub_image_2d" },
            { "WebGL2", "web_gl2" },
            { "vec3ToArray", "vec3_to_array" },
            { "f32", "f32" },
            { "_internalProp", "_internal_prop" },
        }
        for _, tc in ipairs(cases) do
            local snake, err = naming.to_snake_case(tc[1])
            assert.is_nil(err, tc[1])
            assert.equal(tc[2], snake, tc[1])
        end

        local bad, err = naming.to_snake_case("$foo")
        assert.is_nil(bad)
        assert.is_string(err)

        -- $foo rejected without @titan-rename, accepted with @titan-rename
        compile_err("dollar.d.ts", "declare function $foo(): void;")
        local _, titan_src = compile_ok("dollar_ok.d.ts", [[
/** @titan-rename dollar_foo */
declare function $foo(): void;
]])
        assert.matches("function dollar_foo%(", titan_src)
    end)

    it("handles all 38 Titan reserved words on params vs declarations", function()
        -- Reserved words as parameters auto-escape to `<kw>_`
        local _, titan_src = compile_ok("kw_params.d.ts", [[
declare function takeKeywords(
    type: string,
    end: TitanInt,
    owned: boolean,
    const: number,
    case: string,
    defer: string,
    in: TitanInt,
    local: boolean,
    record: string,
    union: string,
    interface: string,
    self: string
): void;
]])
        assert.matches("type_: string", titan_src)
        assert.matches("end_: integer", titan_src)
        assert.matches("owned_: boolean", titan_src)
        assert.matches("self_: string", titan_src)

        -- Reserved words as declaration/property names require @titan-rename
        for _, decl in ipairs({
            "interface Ev { readonly type: string; }",
            "interface Box { readonly owned: boolean; }",
            "declare function end(): void;",
        }) do
            local _, text = compile_err("kw_decl.d.ts", decl)
            assert.matches("@titan%-rename", text)
        end

        -- With @titan-rename, keyword members succeed verbatim
        local _, ok_src = compile_ok("kw_rename.d.ts", [[
interface Ev {
    /** @titan-rename event_type */
    readonly type: string;
    /** @titan-rename is_active_flag */
    owned: boolean;
}
]])
        assert.matches("function Ev:event_type%(%)", ok_src)
        assert.matches("function Ev:is_active_flag%(%)", ok_src)
        assert.matches("function Ev:set_is_active_flag%(", ok_src)
    end)

    it("enforces @titan-rename validation and reports collisions citing both locations", function()
        -- Invalid @titan-rename spellings
        for _, bad in ipairs({
            "/** @titan-rename 123bad */ declare function f(): void;",
            "/** @titan-rename end */ declare function f(): void;",
            "/** @titan-rename self */ declare function f(): void;",
            "/** @titan-rename __dts_x */ declare function f(): void;",
            "/**\n * @titan-rename a\n * @titan-rename b\n */ declare function f(): void;",
        }) do
            compile_err("bad_rename.d.ts", bad)
        end

        -- Overloaded methods without @titan-rename cite BOTH lines
        local _, ov_text = compile_err("overload.d.ts", [[
interface Ctx {
    drawImage(a: string): void;
    drawImage(a: string, b: number): void;
}
]])
        assert.matches("overload%.d%.ts:2:", ov_text)
        assert.matches("overload%.d%.ts:3:", ov_text)

        -- Collisions against ALL synthesized reserved names
        local synth_cases = {
            "interface W { fromHandle(): void; }",
            "interface W { borrowHandle(): void; }",
            "interface W { rawHandle(): void; }",
            "interface W { isOwned(): void; }",
            "interface W { close(): void; }",
            "declare class W { constructor(); new(): void; }",
            "interface Base {} interface Sub extends Base { asBase(): void; }",
            "declare class Base {} declare class Sub extends Base { static fromBase(): void; }",
            "/** @titan-options */ interface Opts { toBrowserOptions?: boolean; }",
            "/** @titan-sync */ type Tick = (x: number) => void;\ndeclare function newTickCallback(): void;",
        }
        for i, src in ipairs(synth_cases) do
            local _, text = compile_err("synth_" .. i .. ".d.ts", src)
            assert.matches("@titan%-rename", text, 1, false, "case " .. i .. ": " .. text)
        end

        -- Conflicting Wave 1 manifest policy across overloads sharing a JS member
        local _, pol_text = compile_err("conflict_pol.d.ts", [[
interface Target {}
interface Host {
    /**
     * @titan-rename get_a
     * @titan-caps bufferRead
     */
    getBuf(tag: "a"): Target;
    /**
     * @titan-rename get_b
     * @titan-caps bufferWrite
     */
    getBuf(tag: "b"): Target;
}
]])
        assert.matches("conflict_pol%.d%.ts:", pol_text)
    end)

    it("elides literal-tag parameters and passes fixed BrowserValue constants", function()
        local _, titan_src = compile_ok("lit_tag.d.ts", [[
/** @titan-options */
interface CtxOpts { alpha?: boolean; }
interface Ctx2D {}
interface Canvas {
    /** @titan-rename get_context_2d */
    getContext(id: "2d", opts?: CtxOpts): Ctx2D | null;
    /** @titan-rename set_slot_42 */
    setSlot(idx: 42, enabled: true, label: string): void;
}
]])
        assert.matches("function Canvas:get_context_2d%(opts: CtxOpts%?%): Ctx2D%?", titan_src)
        assert.matches('is_string%("2d"%)', titan_src)
        assert.matches("function Canvas:set_slot_42%(label: string%)", titan_src)
        assert.matches("safe_int%(42%)", titan_src)
        assert.matches("is_boolean%(true%)", titan_src)
    end)
end)

describe("dts companion annotations and Wave 1 manifest schema", function()
    after_each(cleanup_all)

    it("lowers all valid companion annotations and rejects misuse", function()
        local src = [[
interface AbortSignal {}
/** @titan-options */
interface FetchOpts {
    method?: string;
    signal?: AbortSignal;
}
/** @titan-nominal */
interface BaseNom {
    readonly id: TitanInt;
    ping(): void;
}
/** @titan-nominal */
interface DerivedNom extends BaseNom {
    label: string;
}
interface MediaQueryList { readonly matches: boolean; }
interface Window {
    /** @titan-own */
    matchMedia(query: string): MediaQueryList;
}
interface Inner {
    x: number;
    readonly locked: number;
    step(n: TitanInt): TitanInt;
}
interface Container {
    readonly inner: Inner;
    /** @titan-path get inner.x */
    getInnerX(): number;
    /** @titan-path set inner.x */
    setInnerX(v: number): void;
    /** @titan-path call inner.step */
    stepInner(n: TitanInt): TitanInt;
    /** @titan-retained */
    fetchData(url: string, opts?: FetchOpts): Promise<string>;
    /** @titan-caps bufferRead bufferWrite */
    getBuffer(): Float32Array;
    /** @titan-opaque */
    getOpaque(): unknown;
    /** @titan-callable-return */
    getFn(): unknown;
    onTick(/** @titan-sync */ cb: (dt: number) => void): void;
}
interface Float32Array {}
/** @titan-root globalThis.window */
declare const win: Window;
/**
 * @titan-accepts-opaque
 * @titan-binding custom_inspect
 */
declare function inspectOpaque(v: unknown, /** @titan-async-callback */ cb: (x: number) => number): Promise<string>;
]]
        local _, titan_src, js_src = compile_ok("ann.d.ts", src)

        -- Titan surface checks
        assert.matches("safe_int", titan_src)
        assert.matches('import "async"', titan_src)
        assert.matches("get_path", titan_src)
        assert.matches("set_path", titan_src)
        assert.matches("invoke_path", titan_src)
        assert.matches("browser%.sync_callback", titan_src)
        assert.matches("BrowserValue%.is_callable", titan_src)

        -- Manifest schema checks in JS (W2-C11: verify flattened members specifically inside DerivedNom's brand bucket!)
        local derived_start = js_src:find('nominal:%s*"DerivedNom"')
        assert.is_number(derived_start, "missing DerivedNom brand block in manifest")
        local derived_end = js_src:find("\n", derived_start, true) or #js_src
        local derived_block = js_src:sub(derived_start, derived_end)
        assert.matches('"ping"', derived_block, 1, true)
        assert.matches('"id"', derived_block, 1, true)
        assert.matches('"label"', derived_block, 1, true)
        assert.matches("matchMedia", js_src)
        assert.matches("own:%s*true", js_src)
        assert.is_nil(js_src:find("target:%s*window"))
        assert.matches('"retained"', js_src)
        assert.matches("signalArg", js_src)
        assert.matches("bufferRead", js_src)
        assert.matches("bufferWrite", js_src)
        assert.matches("opaqueReturn:%s*true", js_src)
        assert.matches("acceptsOpaque:%s*true", js_src)
        assert.matches("callableReturn:%s*true", js_src)
        assert.matches("custom_inspect", js_src)
    end)

    it("diagnoses invalid annotations, manifest conflicts, and forbidden paths", function()
        local bad_cases = {
            { "unknown tag", "/** @titan-bogus */ declare function f(): void;" },
            { "invalid cap name", "interface A {}\ninterface B { /** @titan-caps call */ get(): A; }" },
            { "invalid cap reflect", "interface A {}\ninterface B { /** @titan-caps reflect */ get(): A; }" },
            { "opaque + caps", "interface A {}\ninterface B { /** @titan-opaque\n * @titan-caps bufferRead */ get(): A; }" },
            { "opaque + callable-return", "interface B { /** @titan-opaque\n * @titan-callable-return */ get(): unknown; }" },
            { "accepts-opaque on brand invokeAsync", "interface B { /** @titan-accepts-opaque */ run(x: unknown): Promise<void>; }" },
            { "async-callback on reflected method", "interface B { on(/** @titan-async-callback */ cb: (x: number) => void): void; }" },
            { "unannotated callback param", "interface B { on(cb: (x: number) => void): void; }" },
            { "mixed nominal + prototype inheritance", "interface Proto {}\n/** @titan-nominal */ interface Nom extends Proto {}" },
            { "mixed prototype + nominal inheritance", "/** @titan-nominal */ interface Nom {}\ninterface Proto extends Nom {}" },
            { "path missing mode token", "interface H { x: number; }\ninterface C { readonly h: H; /** @titan-path h.x */ getX(): number; }" },
            { "path set on readonly", "interface H { readonly x: number; }\ninterface C { readonly h: H; /** @titan-path set h.x */ setX(v: number): void; }" },
            { "path call on property", "interface H { x: number; }\ninterface C { readonly h: H; /** @titan-path call h.x */ callX(): void; }" },
            { "path missing hop", "interface C { /** @titan-path get missing.x */ getX(): number; }" },
            { "root __proto__", "interface A {}\n/** @titan-root roots.__proto__ */ declare const a: A;" },
            { "root constructor", "interface A {}\n/** @titan-root globalThis.constructor */ declare const a: A;" },
            { "root expression injection", "interface A {}\n/** @titan-root window.eval() */ declare const a: A;" },
            { "binding titan: prefix", "/** @titan-binding titan:fetch */ declare function f(): void;" },
            { "options in return position", "/** @titan-options */ interface O { a?: number; }\ndeclare function mk(): O;" },
            { "options depth > 2", "/** @titan-options */ interface L3 { x?: number; }\n/** @titan-options */ interface L2 { l3?: L3; }\n/** @titan-options */ interface L1 { l2?: L2; }\ndeclare function f(o: L1): void;" },
            -- W2-C6: @titan-param-caps on non-handle scalar & @titan-path signature mismatches
            { "param-caps on scalar", "declare function f(/** @titan-param-caps bufferRead */ x: number): void;" },
            { "path get return mismatch", "interface H { x: number; }\ninterface C { readonly h: H; /** @titan-path get h.x */ getX(): string; }" },
            { "path set type mismatch", "interface H { x: number; }\ninterface C { readonly h: H; /** @titan-path set h.x */ setX(v: string): void; }" },
            { "path set arity mismatch", "interface H { x: number; }\ninterface C { readonly h: H; /** @titan-path set h.x */ setX(a: number, b: number): void; }" },
            { "path call arity mismatch", "interface H { scale(f: number): number; }\ninterface C { readonly h: H; /** @titan-path call h.scale */ scale(): number; }" },
            -- W2-C6 R3: @titan-path call optional-wrapping-required & raw_handle builtin mismatch
            { "path call optional wrapping required", "interface H { scale(f: number): number; }\ninterface C { readonly h: H; /** @titan-path call h.scale */ scale(f?: number): number; }" },
            { "path call Blob vs Float32Array mismatch", "interface Blob {}\ninterface Float32Array {}\ninterface H { getBuf(): Float32Array; }\ninterface C { readonly h: H; /** @titan-path call h.getBuf */ getBlob(): Blob; }" },
            -- W2-C4 R3: singleton literal / null / nested Promise<Promise<T>> result sinks diagnosed
            { "singleton literal fn return", 'declare function status(): "ok";' },
            { "singleton literal method return", '/** @titan-nominal */ interface S { status(): "ok"; }' },
            { "null-only method return", "/** @titan-nominal */ interface S { nothing(): null; }" },
            { "nested Promise<Promise<number>> return", "declare function deepP(): Promise<Promise<number>>;" },
            -- W2-C7: relative, absolute, and URL specifiers refused on both import and @titan-module
            { "relative import ./", 'import * as M from "./local.mjs";\ndeclare namespace M { function f(): void; }' },
            { "relative import ../", 'import * as M from "../parent.mjs";\ndeclare namespace M { function f(): void; }' },
            { "absolute import /", 'import * as M from "/abs.mjs";\ndeclare namespace M { function f(): void; }' },
            { "url import https:", 'import * as M from "https://cdn.example/mod.mjs";\ndeclare namespace M { function f(): void; }' },
            { "url import file:", 'import * as M from "file:///tmp/mod.mjs";\ndeclare namespace M { function f(): void; }' },
            { "relative @titan-module", '/** @titan-module ./local.mjs */\ndeclare namespace M { function f(): void; }' },
            { "url @titan-module", '/** @titan-module https://cdn.example/mod.mjs */\ndeclare namespace M { function f(): void; }' },
        }
        for _, tc in ipairs(bad_cases) do
            compile_err("bad_ann.d.ts", tc[2])
        end
    end)
end)

describe("dts arity, nullability, scalar/bytes roots, TS constructs, and budgets (W2-D1, W2-D4, W2-D9)", function()
    after_each(cleanup_all)

    it("enforces required-nullable vs optional vs rejected required undefined", function()
        -- Inbound T | undefined and T | null | undefined compile cleanly to T?
        local _, ok_src = compile_ok("arity_ok.d.ts", [[
interface Node {
    insertBefore(node: Node, before: Node | null): Node;
    find(id: string): Node | undefined;
    maybe(): string | null | undefined;
    readonly optProp: string | undefined;
    optArgs(a: TitanInt, b?: TitanInt, c?: TitanInt): void;
}
]])
        assert.matches("function Node:insert_before%(node: Node, before: Node%?%): Node", ok_src)
        assert.matches("function Node:find%(id: string%): Node%?", ok_src)
        assert.matches("function Node:maybe%(%): string%?", ok_src)
        assert.matches("function Node:opt_prop%(%): string%?", ok_src)

        -- Required outbound `undefined` (without `?`), non-optional setter with `undefined`,
        -- non-optional options field with `undefined`, and interior optional before required are rejected!
        for _, bad in ipairs({
            "interface A { f(x: string | undefined): void; }",
            "interface A { f(x: string | null | undefined): void; }",
            "interface A { f(x: undefined): void; }",
            "interface A { x: string | undefined; }",
            "/** @titan-options */ interface O { x: string | undefined; }\ndeclare function f(o: O): void;",
            "interface A { f(a?: TitanInt, b: TitanInt): void; }",
        }) do
            compile_err("bad_undef.d.ts", bad)
        end
    end)

    it("supports non-generic type aliases, literal enums, this: elision, private skip, abstract class, and rejects unsupported TS", function()
        local _, ok_src = compile_ok("ts_rules.d.ts", [[
type Count = TitanInt;
type Mode = "fast" | "slow";
const enum Flags {
    None = 0,
    Read = 1,
    Label = "ok",
}
declare abstract class Base {
    private secret(): void;
    protected hidden: number;
    step(this: Base, n: Count): Mode;
}
]])
        assert.matches("Flags_None", ok_src)
        assert.matches("Flags_Read", ok_src)
        assert.matches("Flags_Label", ok_src)
        assert.is_nil(ok_src:find("function Base%.new%("))
        assert.is_nil(ok_src:find("secret"))
        assert.is_nil(ok_src:find("hidden"))
        assert.matches("function Base:step%(n: integer%): string", ok_src)

        -- Unsupported TS constructs produce crisp located diagnostics
        local unsupported = {
            "type CycleA = CycleB; type CycleB = CycleA; declare function f(x: CycleA): void;",
            "enum Uninit { A, B }",
            "interface A { f(this: Other): void; } interface Other {}",
            "declare function f(this: number): void;",
            "interface A { f(...args: number[]): void; }",
            "interface Gen<T> { get(): T; }",
            "interface A {} interface A {}",
            "declare function f(x: number[]): void;",
            "declare function f(x: any): void;",
            "declare function f(x: unknown): void;",
            "declare function f(x: symbol): void;",
            "interface A {} interface B {} declare function f(x: A | B): void;",
            "interface A { [k: string]: number; }",
            "type T = `a-${string}`; declare function f(x: T): void;",
            "type K<T> = keyof T;",
            "declare global { interface X {} }",
        }
        for i, src in ipairs(unsupported) do
            local _, text = compile_err("unsup_" .. i .. ".d.ts", src)
            assert.matches("unsup_" .. i .. "%.d%.ts:%d+:%d+:", text)
        end
    end)

    it("detects inheritance cycles and enforces depth and flattened-member budgets", function()
        -- Direct & 3-node inheritance cycles
        compile_err("cycle2.d.ts", "interface A extends B {}\ninterface B extends A {}")
        compile_err("cycle3.d.ts", "interface A extends B {}\ninterface B extends C {}\ninterface C extends A {}")

        -- Inheritance depth > 32 rejected
        local chain = { "interface C0 { m0(): void; }" }
        for i = 1, 35 do
            chain[#chain + 1] = string.format("interface C%d extends C%d { m%d(): void; }", i, i - 1, i)
        end
        compile_err("deep_chain.d.ts", table.concat(chain, "\n"))

        -- Flattened members > 2048 rejected
        local base_members = {}
        for i = 1, 700 do base_members[i] = string.format("m%d(): void;", i) end
        local b0 = "interface B0 {\n" .. table.concat(base_members, "\n") .. "\n}\n"
        local b1_m, b2_m, b3_m = {}, {}, {}
        for i = 1, 700 do
            b1_m[i] = string.format("a%d(): void;", i)
            b2_m[i] = string.format("b%d(): void;", i)
            b3_m[i] = string.format("c%d(): void;", i)
        end
        local big = b0 ..
            "interface B1 extends B0 {\n" .. table.concat(b1_m, "\n") .. "\n}\n" ..
            "interface B2 extends B1 {\n" .. table.concat(b2_m, "\n") .. "\n}\n" ..
            "interface B3 extends B2 {\n" .. table.concat(b3_m, "\n") .. "\n}\n"
        compile_err("too_many_members.d.ts", big)
    end)

    it("handles explicit options inheritance cycles, forward & reverse 33-level chains, and linear deep alias chains (W2-C1)", function()
        -- 2-node explicit @titan-options inheritance cycle MUST terminate cleanly with diagnostics
        local t0 = os.clock()
        local _, cyc_text = compile_err("opts_cycle2.d.ts", [[
/** @titan-options */
interface OptA extends OptB { a?: number; }
/** @titan-options */
interface OptB extends OptA { b?: number; }
declare function useOpts(o: OptA): void;
]])
        assert.is_true(os.clock() - t0 < 2.0, "explicit options cycle took too long")
        assert.matches("cycle", cyc_text:lower())

        -- Forward 33-level inheritance chain (C0 -> C33) rejected
        local fwd = { "/** @titan-nominal */ interface C0 { m0(): void; }" }
        for i = 1, 33 do
            fwd[#fwd + 1] = string.format("/** @titan-nominal */ interface C%d extends C%d { m%d(): void; }", i, i - 1, i)
        end
        compile_err("fwd33.d.ts", table.concat(fwd, "\n"))

        -- Reverse-order 33-level inheritance chain (C33 declared FIRST, C0 LAST) rejected BEFORE deep descent!
        local rev = {}
        for i = 33, 1, -1 do
            rev[#rev + 1] = string.format("/** @titan-nominal */ interface R%d extends R%d { m%d(): void; }", i, i - 1, i)
        end
        rev[#rev + 1] = "/** @titan-nominal */ interface R0 { m0(): void; }"
        compile_err("rev33.d.ts", table.concat(rev, "\n"))

        -- Deep alias chain resolves linearly via memoization
        local alias_parts = { "type AL0 = TitanInt;" }
        for i = 1, 250 do
            alias_parts[#alias_parts + 1] = string.format("type AL%d = AL%d;", i, i - 1)
            alias_parts[#alias_parts + 1] = string.format("declare function fn%d(x: AL%d): AL%d;", i, i, i)
        end
        local ta = os.clock()
        local res_a = dts.compile_file("alias_chain.d.ts", table.concat(alias_parts, "\n"))
        assert.equal(0, #res_a.diagnostics, format_diags(res_a.diagnostics))
        assert.is_true(os.clock() - ta < 2.0, "deep alias chain exceeded linear budget")

        -- W2-C1 R3: Reverse-ordered (longest-first: A250 -> A249 -> ... -> A1 -> string) 250-hop alias chain
        local rev_alias = {}
        for i = 250, 1, -1 do
            rev_alias[#rev_alias + 1] = string.format("type RA%d = RA%d;", i, i - 1)
        end
        rev_alias[#rev_alias + 1] = "type RA0 = string;"
        rev_alias[#rev_alias + 1] = "declare function useRev(x: RA250): RA125;"
        local tr = os.clock()
        local res_ra = dts.compile_file("rev_alias.d.ts", table.concat(rev_alias, "\n"))
        assert.equal(0, #res_ra.diagnostics, format_diags(res_ra.diagnostics))
        assert.is_true(os.clock() - tr < 2.0, "reverse 250-hop alias chain exceeded linear budget")

        -- W2-C1 R3: Reverse-ordered 34-edge inheritance chain across separate files:
        -- depth <= 32 ancestors (`c0`, `c20`, `c32`) MUST remain valid & emitted while only depth > 32 (`c33`, `c34`) fail!
        local chain_files = {}
        for i = 34, 1, -1 do
            chain_files[#chain_files + 1] = {
                path = string.format("c%d.d.ts", i),
                source = string.format("/** @titan-nominal */ interface N%d extends N%d { m%d(): void; }", i, i - 1, i),
            }
        end
        chain_files[#chain_files + 1] = {
            path = "c0.d.ts",
            source = "/** @titan-nominal */ interface N0 { m0(): void; }",
        }
        local res_ch = dts.compile_project(chain_files)
        assert.is_true(#res_ch.diagnostics >= 2, "expected depth > 32 diagnostics")
        assert.is_string(res_ch.files["c0.browser.titan"], "root ancestor c0 (depth 0) must stay valid")
        assert.is_string(res_ch.files["c20.browser.titan"], "mid ancestor c20 (depth 20) must stay valid")
        assert.is_string(res_ch.files["c32.browser.titan"], "depth-32 ancestor c32 must stay valid")
        assert.is_nil(res_ch.files["c33.browser.titan"], "depth-33 c33 must fail")
        assert.is_nil(res_ch.files["c34.browser.titan"], "depth-34 c34 must fail")

        -- W2-C1 R3: Separate-file legal child options module (depth 1) referenced by overdeep outer options (depth 3):
        -- child_opt MUST remain valid & emitted while only outer_opt fails!
        local res_opt = dts.compile_project({
            {
                path = "outer_opt.d.ts",
                source = "/** @titan-options */ interface OuterOpt { mid?: MidOpt; }\n" ..
                    "/** @titan-options */ interface MidOpt { child?: ChildOpt; }\n" ..
                    "declare function useOuter(o: OuterOpt): void;\n",
            },
            {
                path = "child_opt.d.ts",
                source = "/** @titan-options */ interface LeafOpt { x?: number; }\n" ..
                    "/** @titan-options */ interface ChildOpt { leaf?: LeafOpt; }\n" ..
                    "declare function useChild(o: ChildOpt): void;\n",
            },
        })
        assert.is_true(#res_opt.diagnostics >= 1)
        assert.is_nil(res_opt.files["outer_opt.browser.titan"], "overdeep outer_opt must fail")
        assert.is_string(res_opt.files["child_opt.browser.titan"], "legal child_opt must stay valid & emitted")
    end)

    it("enforces reduced configurable budgets without over-budget or dependent output and isolates malformed files past diag cap (W2-C2)", function()
        -- 1. Reduced max_output_bytes stops emission, emits zero over-budget files, and invalidates dependents!
        local res_out = dts.compile_project({
            {
                path = "base.d.ts",
                source = "/** @titan-nominal */ interface BigBase {\n" ..
                    "  m1(): void; m2(): void; m3(): void; m4(): void; m5(): void;\n" ..
                    "  m6(): void; m7(): void; m8(): void; m9(): void; m10(): void;\n}\n",
            },
            {
                path = "consumer.d.ts",
                source = "declare function useBase(b: BigBase): void;\n",
            },
        }, nil, { max_output_bytes = 256 })
        assert.is_true(#res_out.diagnostics > 0)
        assert.is_nil(res_out.files["base.browser.titan"])
        assert.is_nil(res_out.files["consumer.browser.titan"])
        local emitted_total = 0
        for _, s in pairs(res_out.files) do emitted_total = emitted_total + #s end
        for _, s in pairs(res_out.bindings) do emitted_total = emitted_total + #s end
        assert.is_true(emitted_total <= 256, "emitted bytes exceeded max_output_bytes: " .. tostring(emitted_total))

        -- 2. Reduced max_decls stops lowering and omits over-budget module
        local decls = {}
        for i = 1, 15 do decls[i] = string.format("declare function f%d(): void;", i) end
        local res_decls = dts.compile_file("many_decls.d.ts", table.concat(decls, "\n"), { max_decls = 5 })
        assert.is_true(#res_decls.diagnostics > 0)
        assert.is_nil(res_decls.files["many_decls.browser.titan"])

        -- 3. Malformed file parsed AFTER shared max_diagnostics cap is full MUST still fail (zero emitted output!)
        local res_cap = dts.compile_project({
            { path = "bad1.d.ts", source = 'type A = "\\xZZ";\ntype B = "\\xZZ";\ntype C = "\\xZZ";\n' },
            { path = "bad2.d.ts", source = 'type D = "\\xZZ";\ninterface Broken { (\n' },
            { path = "good.d.ts", source = "/** @titan-nominal */ interface Good { readonly ok: boolean; }\n" },
        }, nil, { max_diagnostics = 2 })
        assert.is_true(#res_cap.diagnostics > 0 and #res_cap.diagnostics <= 2)
        assert.is_nil(res_cap.files["bad1.browser.titan"])
        assert.is_nil(res_cap.files["bad2.browser.titan"])
        assert.is_string(res_cap.files["good.browser.titan"])

        -- 4. W2-C2 R3: Tiny-budget amplified single record aborts mid-record without allocating a giant block!
        local long_name = "AmplifiedRecord" .. string.rep("X", 80)
        local amp_members = {}
        for i = 1, 40 do
            amp_members[i] = string.format("  methodNumber%d(a: TitanInt, b: string): boolean;", i)
        end
        local amp_src = "/** @titan-nominal */\ninterface " .. long_name .. " {\n" ..
            table.concat(amp_members, "\n") .. "\n}\n"
        local res_amp = dts.compile_file("amp.d.ts", amp_src, { max_output_bytes = 512 })
        assert.is_true(#res_amp.diagnostics > 0)
        assert.is_nil(res_amp.files["amp.browser.titan"])
        local amp_charged = res_amp.stats and res_amp.stats.output_bytes_charged
        assert.is_true(type(amp_charged) == "number" and amp_charged <= 512 + 256,
            "streaming sink should abort mid-record <= 768 bytes, charged: " .. tostring(amp_charged))

        -- 5. W2-C2 R3 (#127): Escape-heavy string literal whose raw bytes fit (<= 512) but escaped form exceeds 512!
        local raw_200_nuls = string.rep("\\x00", 200) -- 200 raw bytes, expands to 800 bytes escaped in Titan!
        local esc_src = 'type EscUnion = "' .. raw_200_nuls .. '" | "ok";\ndeclare function useEsc(v: EscUnion): void;\n'
        local res_esc = dts.compile_file("esc_budget.d.ts", esc_src, { max_output_bytes = 512 })
        assert.is_true(#res_esc.diagnostics > 0)
        assert.is_nil(res_esc.files["esc_budget.browser.titan"])
        local esc_charged = res_esc.stats and res_esc.stats.output_bytes_charged
        assert.is_true(type(esc_charged) == "number" and esc_charged <= 512 + 256,
            "escape-heavy write should abort within budget, charged: " .. tostring(esc_charged))
    end)

    it("diagnoses unsupported sink TypeIRs, preserves non-options optional properties, handles +-2^53 tags, and avoids private record field clashes (W2-C4, W2-C6, W2-C9, W2-C10)", function()
        -- W2-C4: clean diagnostics (no Lua crash / silent fallback)
        compile_err("undef_prop.d.ts", "/** @titan-nominal */ interface U { readonly x: undefined; }")
        compile_err("untyped_param.d.ts", "declare function bad(x): void;")
        compile_err("opt_lit_param.d.ts", 'declare function bad(kind?: "fast"): void;')
        compile_err("promise_param.d.ts", "declare function bad(p: Promise<number>): void;")
        compile_err("inexact_tag.d.ts", "declare function bad(k: 9007199254740993): void;")

        -- W2-C4: ±2^53 numeric literal tag NEVER emits BrowserValue.safe_int(9007199254740992)
        local tag_res = dts.compile_file("pow53_tag.d.ts", [[
/** @titan-rename tag_pos */
declare function tag(k: 9007199254740992): void;
/** @titan-rename tag_neg */
declare function tag(k: -9007199254740992): void;
]])
        if #tag_res.diagnostics == 0 then
            local tsrc = tag_res.files["pow53_tag.browser.titan"]
            assert.is_nil(tsrc:find("safe_int%(9007199254740992", 1))
            assert.is_nil(tsrc:find("safe_int%(%-9007199254740992", 1))
        end

        -- W2-C4: non-options optional property `?`, TS method named handle() + ownsHandle, nullable root
        local _, c4_titan, c4_js = compile_ok("c4_valid.d.ts", [[
/** @titan-nominal */
interface OptAndNames {
    title?: string;
    count?: TitanInt;
    handle(): TitanInt;
    readonly ownsHandle: boolean;
}
/** @titan-root roots.maybeItem */
declare const MAYBE_ITEM: OptAndNames | null;
]])
        assert.matches("function OptAndNames:title%(%): string%?", c4_titan)
        assert.matches("function OptAndNames:count%(%): integer%?", c4_titan)
        assert.matches("function OptAndNames:handle%(%): integer", c4_titan)
        assert.matches("function OptAndNames:owns_handle%(%): boolean", c4_titan)
        assert.matches("__dts_handle", c4_titan)
        assert.matches("__dts_owns_handle", c4_titan)
        assert.matches("function maybe_item%(%): OptAndNames%?", c4_titan)
        assert.is_string(c4_js)

        -- W2-C6: private/protected constructors filtered (NO public new(), NO manifest construct);
        -- @titan-root on declare class with public constructor emits BOTH new() and root;
        -- deliberate void discard on @titan-path call succeeds.
        local _, c6_titan, c6_js = compile_ok("c6_auth.d.ts", [[
declare class Secret {
    private constructor();
    readonly id: TitanInt;
}
declare class ProtectedOnly {
    protected constructor();
    readonly id: TitanInt;
}
/** @titan-root roots.svc */
declare class Svc {
    constructor();
    ping(): void;
}
interface Hop {
    scale(f: number): number;
}
interface Host {
    readonly hop: Hop;
    /** @titan-path call hop.scale */
    scaleDiscard(f: number): void;
}
]])
        assert.is_nil(c6_titan:find("function Secret%.new"))
        assert.is_nil(c6_titan:find("function ProtectedOnly%.new"))
        local secret_start = c6_js:find('ctor: __dts_resolveCtor%(roots, options, "Secret"%)')
        assert.is_number(secret_start)
        local secret_end = c6_js:find("\n", secret_start, true) or #c6_js
        assert.is_nil(c6_js:sub(secret_start, secret_end):find("construct", 1, true))
        assert.matches("function Svc%.new%(%): Svc", c6_titan)
        assert.matches("__dts_resolveRootCtor", c6_js)

        -- W2-C9: generated-vs-custom key collision rejected before emission!
        compile_err("col_gen_custom.d.ts", [[
/** @titan-root roots.x */
declare const X: TitanInt;
/** @titan-binding __dts_col_5fgen_5fcustom_val_X */
declare function evil(): TitanInt;
]])

        -- W2-C10: Promise<T> vs Promise<T | undefined> interning distinctness
        local _, p_titan = compile_ok("p_distinct.d.ts", [[
interface El { label(): string; }
interface Box {
    /** @titan-caps await */
    readonly pReq: Promise<El>;
    /** @titan-caps await */
    readonly pUndef: Promise<El | undefined>;
}
]])
        assert.matches(":await%(%): El\n", p_titan)
        assert.matches(":await%(%): El%?\n", p_titan)
    end)
end)

describe("dts cross-file resolution, canonical planner, and failure isolation (W2-D8, W2-D9)", function()
    after_each(cleanup_all)

    it("resolves cross-file ambient symbols using identifier-only aliases (__dts_mod_1) for hyphenated/dotted modules", function()
        local res = dts.compile_project({
            {
                path = "ui/my-dom.d.ts",
                source = [[
interface HTMLCanvasElement {
    width: TitanInt;
}
]],
            },
            {
                path = "app.d.ts",
                source = [[
/** @titan-options */
interface RendererOpts {
    canvas?: HTMLCanvasElement;
}
interface Renderer {
    attach(c: HTMLCanvasElement): HTMLCanvasElement;
    init(opts?: RendererOpts): void;
}
]],
            },
        })
        assert.equal(0, #res.diagnostics, format_diags(res.diagnostics))
        local app_titan = res.files["app.browser.titan"]
        assert.is_string(app_titan)
        assert.matches('local __dts_mod_1 = import "ui%.my%-dom"', app_titan)
        assert.matches("__dts_mod_1%.HTMLCanvasElement", app_titan)
        -- Never emits raw hyphenated/dotted identifier
        assert.is_nil(app_titan:find("__dts_mod_ui%.my%-dom"))
        assert.is_nil(app_titan:find("__dts_mod_ui_my%-dom"))
    end)

    it("detects cross-file collisions, circular dependencies, and isolates failed files + dependents from unrelated modules", function()
        -- Same-name collision across two files cites BOTH files
        local dup = dts.compile_project({
            { path = "a.d.ts", source = "interface Shared { x: number; }" },
            { path = "b.d.ts", source = "interface Shared { y: number; }" },
        })
        assert.is_true(#dup.diagnostics > 0)
        local dup_text = format_diags(dup.diagnostics)
        assert.matches("a%.d%.ts", dup_text)
        assert.matches("b%.d%.ts", dup_text)

        -- Cross-file cycle
        local cyc = dts.compile_project({
            { path = "a.d.ts", source = "interface A { getB(): B; }" },
            { path = "b.d.ts", source = "interface B { getA(): A; }" },
        })
        assert.is_true(#cyc.diagnostics > 0)
        assert.is_nil(cyc.files["a.browser.titan"])
        assert.is_nil(cyc.files["b.browser.titan"])

        -- Broken dom.d.ts -> dependent three.d.ts omitted, unrelated audio.d.ts succeeds!
        local iso = dts.compile_project({
            { path = "dom.d.ts", source = "interface HTMLCanvasElement { bad(x: unknown): void; }" },
            { path = "three.d.ts", source = "interface WebGL { mount(c: HTMLCanvasElement): void; }" },
            { path = "audio.d.ts", source = "interface AudioCtx { readonly sampleRate: number; }" },
        })
        assert.is_true(#iso.diagnostics >= 2, format_diags(iso.diagnostics))
        assert.is_nil(iso.files["dom.browser.titan"])
        assert.is_nil(iso.files["three.browser.titan"])
        assert.is_string(iso.files["audio.browser.titan"])
    end)

    it("keeps bijective encode_mod_id keys disjoint across a/b vs a_b and diagnoses cross-file custom-binding policy conflicts", function()
        -- Bijective encode_mod_id: a/b.d.ts (`a.b` -> `a_2eb`) vs a_b.d.ts (`a_b` -> `a_5fb`) never collide
        local r_dot = dts.compile_file("a/b.d.ts", "/** @titan-root roots.x */ declare const X: TitanInt;")
        local r_und = dts.compile_file("a_b.d.ts", "/** @titan-root roots.x */ declare const X: TitanInt;")
        assert.equal(0, #r_dot.diagnostics, format_diags(r_dot.diagnostics))
        assert.equal(0, #r_und.diagnostics, format_diags(r_und.diagnostics))
        assert.matches("__dts_a_2eb_val_X", r_dot.files["a/b.browser.titan"])
        assert.matches("__dts_a_5fb_val_X", r_und.files["a_b.browser.titan"])
        assert.matches("__dts_a_2eb_val_X", r_dot.bindings["a/b.bindings.mjs"])
        assert.matches("__dts_a_5fb_val_X", r_und.bindings["a_b.bindings.mjs"])

        local bij = dts.compile_project({
            { path = "a/b.d.ts", source = "/** @titan-root roots.x */ declare const X1: TitanInt;" },
            { path = "a_b.d.ts", source = "/** @titan-root roots.y */ declare const X2: TitanInt;" },
        })
        assert.equal(0, #bij.diagnostics, format_diags(bij.diagnostics))
        assert.matches("__dts_a_2eb_val_X1", bij.combined_bindings)
        assert.matches("__dts_a_5fb_val_X2", bij.combined_bindings)

        -- Cross-file custom-binding sync-vs-async conflict (distinct TS names sharing @titan-binding) cites BOTH files
        local sync_async = dts.compile_project({
            { path = "f1.d.ts", source = "/** @titan-binding sharedOp */ declare function opSync(): TitanInt;" },
            { path = "f2.d.ts", source = "/** @titan-binding sharedOp */ declare function opAsync(): Promise<TitanInt>;" },
        })
        assert.is_true(#sync_async.diagnostics > 0)
        local sa_text = format_diags(sync_async.diagnostics)
        assert.matches("f1%.d%.ts", sa_text)
        assert.matches("f2%.d%.ts", sa_text)

        -- Cross-file conflicting async policy (@titan-retained vs default detachable) cites BOTH files
        local async_pol = dts.compile_project({
            { path = "p1.d.ts", source = "/** @titan-binding loadData */ declare function loadDetached(): Promise<string>;" },
            { path = "p2.d.ts", source = "/**\n * @titan-binding loadData\n * @titan-retained\n */\ndeclare function loadRetained(): Promise<string>;" },
        })
        assert.is_true(#async_pol.diagnostics > 0)
        local ap_text = format_diags(async_pol.diagnostics)
        assert.matches("p1%.d%.ts", ap_text)
        assert.matches("p2%.d%.ts", ap_text)
    end)

    it("preserves cross-file IR imports/validators across 3-file alias chains, grandparent upcasts, and embedded-NUL literal unions (W2-C3)", function()
        -- 1. 3-file alias chain A -> B -> C (C must import A directly!)
        local chain = dts.compile_project({
            { path = "a.d.ts", source = "/** @titan-nominal */ interface Widget { readonly id: TitanInt; }" },
            { path = "b.d.ts", source = "type WidgetAlias = Widget;" },
            { path = "c.d.ts", source = "declare function makeW(): WidgetAlias;" },
        })
        assert.equal(0, #chain.diagnostics, format_diags(chain.diagnostics))
        assert.matches('import "a"', chain.files["c.browser.titan"])

        -- 2. 3-file grandparent upcast GP <- Mid <- Leaf (Leaf must import GP!)
        local gp = dts.compile_project({
            { path = "gp.d.ts", source = "/** @titan-nominal */ interface GP { readonly g: TitanInt; }" },
            { path = "mid.d.ts", source = "/** @titan-nominal */ interface Mid extends GP { readonly m: TitanInt; }" },
            { path = "leaf.d.ts", source = "/** @titan-nominal */ interface Leaf extends Mid { readonly l: TitanInt; }" },
        })
        assert.equal(0, #gp.diagnostics, format_diags(gp.diagnostics))
        assert.matches('import "gp"', gp.files["leaf.browser.titan"])
        assert.matches('import "mid"', gp.files["leaf.browser.titan"])

        -- 3. Distinct embedded-NUL literal unions in one file MUST NOT collide onto the same validator!
        local _, nul_titan = compile_ok("nul_lits.d.ts", [[
type U1 = "a\x00b" | "c";
type U2 = "a" | "b\x00c";
declare function f1(x: U1): U1;
declare function f2(x: U2): U2;
]])
        assert.matches("__dts_check_lit_1", nul_titan)
        assert.matches("__dts_check_lit_2", nul_titan)

        -- 4. Cross-file string-literal union alias re-interns validator locally in consumer!
        local xlit = dts.compile_project({
            { path = "lit_def.d.ts", source = 'type Mode = "fast" | "safe";' },
            { path = "lit_use.d.ts", source = "declare function setMode(m: Mode): Mode;" },
        })
        assert.equal(0, #xlit.diagnostics, format_diags(xlit.diagnostics))
        assert.matches("local function __dts_check_lit_1", xlit.files["lit_use.browser.titan"])

        -- Lint-check cross-file outputs if browser SDK is installed
        local info = toolchain.require({ sdk = true })
        if info then
            lint_browser_sources(chain.files, { "a", "b", "c" })
            lint_browser_sources(gp.files, { "gp", "mid", "leaf" })
            lint_browser_sources(xlit.files, { "lit_def", "lit_use" })
            local c4_lint = dts.compile_file("c4_lint.d.ts", [[
/** @titan-nominal */
interface Tricky {
    title?: string;
    handle(): TitanInt;
    readonly ownsHandle: boolean;
}
interface PlainEl { label(): string; }
interface Holder {
    /** @titan-caps await */
    readonly pReq: Promise<PlainEl>;
    /** @titan-caps await */
    readonly pUndef: Promise<PlainEl | undefined>;
}
]])
            assert.equal(0, #c4_lint.diagnostics, format_diags(c4_lint.diagnostics))
            lint_browser_sources(c4_lint.files, { "c4_lint" })
        end

        -- 5. W2-C3 R3: Two consumer files sharing ONE callback alias with different local literal-union IDs
        local shared_cb = dts.compile_project({
            {
                path = "defs.d.ts",
                source = '/** @titan-async-callback */\ntype ModeCb = (mode: "a" | "b") => void;\n',
            },
            {
                path = "c1.d.ts",
                source = 'type Prior = "x" | "y";\ndeclare function usePrior(p: Prior): void;\n' ..
                    "declare function reg1(cb: ModeCb): void;\n",
            },
            {
                path = "c2.d.ts",
                source = "declare function reg2(cb: ModeCb): void;\n",
            },
        })
        assert.equal(0, #shared_cb.diagnostics, format_diags(shared_cb.diagnostics))
        assert.matches("local function __dts_check_lit_1", shared_cb.files["c1.browser.titan"])
        assert.matches("local function __dts_check_lit_2", shared_cb.files["c1.browser.titan"])
        assert.matches("__dts_check_lit_2", shared_cb.files["c1.browser.titan"])
        assert.matches("local function __dts_check_lit_1", shared_cb.files["c2.browser.titan"])
        assert.is_nil(shared_cb.files["c2.browser.titan"]:find("__dts_check_lit_2", 1, true))
        if info then
            lint_browser_sources(shared_cb.files, { "defs", "c1", "c2" })
        end
    end)

    it("validates callback alias transport at use sites in both source orders and shares immutable literal-union payloads in O(H+L) (W2-C1)", function()
        -- 1. Same @titan-async-callback alias used by BOTH a custom declare function (legal)
        -- and a reflected interface method (illegal) in all 3 file orderings:
        -- reflected method MUST fail with a located diagnostic on method_user.d.ts, while
        -- defs.d.ts and custom_user.d.ts remain 100% valid and emitted!
        local f_defs = {
            path = "defs.d.ts",
            source = "/** @titan-async-callback */\ntype ModeCb = (x: number) => void;\n",
        }
        local f_custom = {
            path = "custom_user.d.ts",
            source = "declare function runCustom(cb: ModeCb): void;\n",
        }
        local f_method = {
            path = "method_user.d.ts",
            source = "interface Widget { onTick(cb: ModeCb): void; }\n",
        }
        local orders = {
            { f_defs, f_custom, f_method },
            { f_defs, f_method, f_custom },
            { f_method, f_custom, f_defs },
        }
        for oi, entries in ipairs(orders) do
            local res = dts.compile_project(entries)
            local dtxt = format_diags(res.diagnostics)
            assert.is_true(#res.diagnostics > 0, "order " .. oi .. " must reject reflected @titan-async-callback")
            assert.matches("method_user%.d%.ts:1:", dtxt, "order " .. oi .. " must attribute diagnostic to method_user.d.ts")
            assert.matches("@titan%-async%-callback is only valid on top%-level custom", dtxt)
            assert.is_nil(res.files["method_user.browser.titan"], "order " .. oi .. " must not emit invalid method_user")
            assert.is_string(res.files["defs.browser.titan"], "order " .. oi .. " must keep defs valid")
            assert.is_string(res.files["custom_user.browser.titan"], "order " .. oi .. " must keep custom_user valid")
            assert.matches("function run_custom", res.files["custom_user.browser.titan"])
        end

        -- Conflicting @titan-sync parameter referencing @titan-async-callback alias also attributes to bad caller only.
        local conflict = dts.compile_project({
            f_defs,
            f_custom,
            { path = "conflict_user.d.ts", source = "declare function badMix(/** @titan-sync */ cb: ModeCb): void;\n" },
        })
        local ctxt = format_diags(conflict.diagnostics)
        assert.matches("conflict_user%.d%.ts", ctxt)
        assert.matches("cannot combine", ctxt)
        assert.is_nil(conflict.files["conflict_user.browser.titan"])
        assert.is_string(conflict.files["custom_user.browser.titan"])

        -- 2. Product-shaped H x L nullable literal-union alias chain (reverse order):
        -- MUST share ONE immutable sorted L-element payload (O(H + L), NOT O(H * L))!
        local function build_product_chain(H, L)
            local labels = {}
            for j = 1, L do labels[j] = string.format('"lbl_%03d"', j) end
            local lines = {}
            for i = H, 1, -1 do
                lines[#lines + 1] = string.format("type U%d = U%d;", i, i - 1)
            end
            lines[#lines + 1] = "type U0 = " .. table.concat(labels, " | ") .. " | null;"
            return dts.compile_project({
                { path = "unions.d.ts", source = table.concat(lines, "\n") .. "\n" },
                { path = "consumer.d.ts", source = string.format("declare function takeA(x: U%d): void;\ndeclare function takeB(y: U%d): void;\n", H, math.floor(H / 2)) },
            })
        end
        local r1 = build_product_chain(80, 60)
        assert.equal(0, #r1.diagnostics, format_diags(r1.diagnostics))
        assert.is_string(r1.files["consumer.browser.titan"])
        assert.equal(60, r1.stats.lit_values_copied,
            "H=80 x L=60 alias chain must copy L=60 labels once, not H*L=4800")

        local r2 = build_product_chain(160, 60)
        assert.equal(0, #r2.diagnostics, format_diags(r2.diagnostics))
        assert.equal(60, r2.stats.lit_values_copied,
            "H=160 x L=60 alias chain must STILL copy L=60 labels once, not H*L=9600")
        assert.is_true(r2.stats.lower_steps < r1.stats.lower_steps * 2.5,
            string.format("expected linear lower_steps scaling across 2x H (H=80: %d, H=160: %d)",
                r1.stats.lower_steps, r2.stats.lower_steps))
    end)

    it("diagnoses generated-vs-generated a/a.d.ts + a.d.ts folder collisions and allows --no-js beside handwritten .bindings.mjs (W2-C8)", function()
        -- Generated-vs-generated folder main collision (`a/a.d.ts` + `a.d.ts`) on a fresh tree cites BOTH files
        local col = dts.plan_project({
            { path = "a.d.ts", source = "declare function f(): void;" },
            { path = "a/a.d.ts", source = "declare function g(): void;" },
        })
        assert.is_true(#col.diagnostics > 0)
        local col_text = format_diags(col.diagnostics)
        assert.matches("a%.d%.ts", col_text)
        assert.matches("a/a%.d%.ts", col_text)

        -- `--no-js` beside an existing handwritten `demo.bindings.mjs` MUST succeed!
        local nojs = dts.plan_project(
            { { path = "demo.d.ts", source = "declare function f(): void;" } },
            { ["demo.bindings.mjs"] = "user" },
            { no_js = true }
        )
        assert.equal(0, #nojs.diagnostics, format_diags(nojs.diagnostics))
        assert.equal(1, #nojs.entries)
        assert.is_nil(nojs.entries[1].js_path)

        -- W2-C8 R3: Standalone single-input `a/a.d.ts` rejected (while `--module a` succeeds!)
        local solo_aa = dts.plan_project({
            { path = "a/a.d.ts", source = "declare function f(): void;" },
        })
        assert.is_true(#solo_aa.diagnostics > 0, "standalone a/a.d.ts must be rejected as unimportable folder-main")
        local solo_aa_override = dts.plan_project({
            { path = "a/a.d.ts", source = "declare function f(): void;", module_override = "a" },
        })
        assert.equal(0, #solo_aa_override.diagnostics, format_diags(solo_aa_override.diagnostics))
        assert.equal("a", solo_aa_override.entries[1].modname)

        -- W2-C9 R3: Two packages exporting same name `draw` get distinct private bindings;
        -- two @titan-rename overloads of ONE imported export reuse ONE binding; incompatible overload policies diagnose!
        local two_pkgs = compile_ok("two_pkgs.d.ts", [[
import * as A from "pkg-a";
import * as B from "pkg-b";
declare namespace A {
    /** @titan-rename draw_a */
    function draw(x: TitanInt): TitanInt;
}
declare namespace B {
    /** @titan-rename draw_b */
    function draw(x: TitanInt): TitanInt;
}
]])
        assert.matches("draw_a", two_pkgs.files["two_pkgs.browser.titan"])
        assert.matches("draw_b", two_pkgs.files["two_pkgs.browser.titan"])
        local nsfn_keys = {}
        for k in two_pkgs.bindings["two_pkgs.bindings.mjs"]:gmatch('bindings%[("[^"]+_nsfn_[^"]+")%]') do
            nsfn_keys[k] = true
        end
        local nsfn_count = 0
        for _ in pairs(nsfn_keys) do nsfn_count = nsfn_count + 1 end
        assert.equal(2, nsfn_count, "two packages exporting draw must emit 2 distinct private nsfn bindings")

        local ov_same = compile_ok("ov_same.d.ts", [[
import * as A from "pkg-a";
declare namespace A {
    /** @titan-rename draw_num */
    function draw(x: TitanInt): TitanInt;
    /** @titan-rename draw_str */
    function draw(x: string): string;
}
]])
        local ov_keys = {}
        for k in ov_same.bindings["ov_same.bindings.mjs"]:gmatch('bindings%[("[^"]+_nsfn_[^"]+")%]') do
            ov_keys[k] = true
        end
        local ov_count = 0
        for _ in pairs(ov_keys) do ov_count = ov_count + 1 end
        assert.equal(1, ov_count, "two overloads of one imported export must reuse ONE nsfn binding")

        compile_err("ov_incompat.d.ts", [[
import * as A from "pkg-a";
declare namespace A {
    /** @titan-rename draw_sync */
    function draw(x: TitanInt): TitanInt;
    /** @titan-rename draw_async */
    function draw(x: string): Promise<string>;
}
]])
    end)

    it("enforces canonical dts.plan_project spelling, folder-shadowing, and user-vs-generated inventory", function()
        -- Reserved target suffixes, invalid module names, reserved titan.*
        for _, bad_path in ipairs({
            "dom.browser.d.ts",
            "dom.native.d.ts",
            "dom.linux.d.ts",
            "foo.titan.d.ts",
            "titan.d.ts",
            "titan/sub.d.ts",
            "bad space.d.ts",
        }) do
            local plan = dts.plan_project({ { path = bad_path, source = "" } })
            assert.is_true(#plan.diagnostics > 0, "expected plan_project to reject " .. bad_path)
        end

        -- Case-insensitive pairwise collision
        local ci_plan = dts.plan_project({
            { path = "Dom.d.ts", source = "" },
            { path = "dom.d.ts", source = "" },
        })
        assert.is_true(#ci_plan.diagnostics > 0)

        -- Flat-vs-folder/contributor shadowing and user-authored files rejected
        for _, existing in ipairs({
            { ["dom.titan"] = "user" },
            { ["dom.native.titan"] = "user" },
            { ["dom.browser.titan"] = "user" },
            { ["dom.bindings.mjs"] = "user" },
            { ["dom/dom.titan"] = "user" },
            { ["dom/helper.titan"] = "user" },
        }) do
            local plan = dts.plan_project({ { path = "dom.d.ts", source = "" } }, existing)
            assert.is_true(#plan.diagnostics > 0)
        end

        -- Exact planned destinations marked "generated" ARE admitted cleanly!
        local gen_plan = dts.plan_project(
            { { path = "dom.d.ts", source = "" } },
            { ["dom.browser.titan"] = "generated", ["dom.bindings.mjs"] = "generated" }
        )
        assert.equal(0, #gen_plan.diagnostics, format_diags(gen_plan.diagnostics))
    end)
end)

describe("dts generated .bindings.mjs Node JS runtime invariants (W2-D6, W2-D7)", function()
    after_each(cleanup_all)

    it("enforces sentinels, allowAmbient default-false, anti-ambient-function guard, Object alias isolation, escaping, and composeBindings", function()
        local info, why = toolchain.require({ node = true })
        if not info then pending(why) return end
        local dir = make_tempdir()

        -- 1. Global WebIDL + ambient root + custom binding + adversarial strings
        local _, dom_titan, dom_js = compile_ok("dom.d.ts", [[
interface Document {
    title: string;
}
/** @titan-root globalThis.document */
declare const doc: Document;
/** @titan-root globalThis.eval */
declare const badEval: Document;
declare function customHelper(tag: "</ScRiPt><!-- -->\r\n" | "\x001"): void;
]])
        assert.is_true(dts.is_generator_owned_titan(dom_titan))
        assert.is_true(dts.is_generator_owned_js(dom_js))
        assert.equal(1, dom_titan:find(dts.GENERATOR_TITAN_SENTINEL, 1, true))
        assert.equal(1, dom_js:find(dts.GENERATOR_JS_SENTINEL, 1, true))
        -- Zero case-insensitive </script or <!-- or --> in .bindings.mjs!
        assert.is_nil(dom_js:lower():find("</script", 1, true))
        assert.is_nil(dom_js:find("<!--", 1, true))
        assert.is_nil(dom_js:find("-->", 1, true))
        -- NUL+digit encoded as fixed \x001 (never greedy decimal \01) in Titan!
        assert.matches("\\x001", dom_titan, 1, true)
        assert.is_nil(dom_titan:find("\\01", 1, true))

        -- 2. Nominal-only module (eager reflection)
        local _, _, nom_js = compile_ok("nom.d.ts", [[
/** @titan-nominal */
interface Token { readonly id: TitanInt; }
declare function makeToken(): Token;
]])

        -- 3. Innocuous `import * as Object from "mock-obj"` (real bare specifier via node_modules) must NOT shadow JS intrinsics!
        local _, _, obj_js = compile_ok("obj_alias.d.ts", [[
import * as Object from "mock-obj";
declare namespace Object {
    const VERSION: TitanInt;
    class Widget {
        constructor();
        ping(): void;
    }
}
]])
        files.mkdir(paths.join(dir, "node_modules/mock-obj"))
        files.write(paths.join(dir, "node_modules/mock-obj/package.json"), '{"type":"module","exports":"./index.mjs"}\n')
        files.write(paths.join(dir, "node_modules/mock-obj/index.mjs"), [[
export const VERSION = 7;
export class Widget { ping() {} }
]])
        -- 4. W2-C4 R3: T | undefined delegated object root (present undefined -> nil; missing prop -> throws)
        local _, _, opt_root_js = compile_ok("opt_root.d.ts", [[
/** @titan-nominal */
interface R { readonly ok: boolean; }
/** @titan-root roots.optRoot */
declare const OPT_ROOT: R | undefined;
]])
        -- 5. W2-C9 R3: Two packages exporting `draw` + overloaded single imported export execute cleanly in Node ESM!
        local _, _, pkgs_js = compile_ok("pkgs_rt.d.ts", [[
import * as A from "pkg-a";
import * as B from "pkg-b";
declare namespace A {
    /** @titan-rename draw_a_num */
    function draw(x: TitanInt): TitanInt;
    /** @titan-rename draw_a_str */
    function draw(x: string): string;
}
declare namespace B {
    /** @titan-rename draw_b */
    function draw(x: TitanInt): TitanInt;
}
]])
        files.mkdir(paths.join(dir, "node_modules/pkg-a"))
        files.write(paths.join(dir, "node_modules/pkg-a/package.json"), '{"type":"module","exports":"./index.mjs"}\n')
        files.write(paths.join(dir, "node_modules/pkg-a/index.mjs"), 'export function draw(x) { return typeof x === "number" ? x + 10 : "A:" + x; }\n')
        files.mkdir(paths.join(dir, "node_modules/pkg-b"))
        files.write(paths.join(dir, "node_modules/pkg-b/package.json"), '{"type":"module","exports":"./index.mjs"}\n')
        files.write(paths.join(dir, "node_modules/pkg-b/index.mjs"), 'export function draw(x) { return x * 10; }\n')
        files.write(paths.join(dir, "dom.bindings.mjs"), dom_js)
        files.write(paths.join(dir, "nom.bindings.mjs"), nom_js)
        files.write(paths.join(dir, "obj_alias.bindings.mjs"), obj_js)
        files.write(paths.join(dir, "opt_root.bindings.mjs"), opt_root_js)
        files.write(paths.join(dir, "pkgs_rt.bindings.mjs"), pkgs_js)
        -- Default-only legacy custom bindings.js (no named `reflection` export!)
        files.write(paths.join(dir, "legacy_custom.mjs"), [[
export default function createCustom(_host) {
    return {
        customHelper() {},
        then() { return "not-a-promise"; },
        bindings() { return "not-an-envelope"; },
    };
}
]])
        local res = run_node_esm(info, dir, "verify_js.mjs", [[
import assert from "node:assert/strict";
import * as domMod from "./dom.bindings.mjs";
import * as nomMod from "./nom.bindings.mjs";
import * as objMod from "./obj_alias.bindings.mjs";
import * as optRootMod from "./opt_root.bindings.mjs";
import * as pkgsMod from "./pkgs_rt.bindings.mjs";
import * as customMod from "./legacy_custom.mjs";
// Node-safe eager vs null reflection
assert.equal(domMod.reflection, null, "global WebIDL module must export reflection === null");
assert.ok(nomMod.reflection && nomMod.reflection.version === 1, "nominal-only module must export eager reflection");
assert.ok(objMod.reflection && objMod.reflection.version === 1, "imported-only module must export eager reflection");

// import * as Object did not shadow Object.freeze / Object.hasOwn / Set / Array / Symbol
assert.equal(Object.isFrozen(objMod.requestedImports), true);
const objGen = objMod.createGenerated();
assert.equal(objGen.bindings.__dts_obj_5falias_val_VERSION(), 7);

// allowAmbient defaults to false: undelegated globalThis access refused
class FakeDocument { get title() { return "ok"; } set title(_v) {} }
const fakeDoc = new FakeDocument();
globalThis.Document = FakeDocument;
globalThis.document = fakeDoc;
assert.throws(() => domMod.createReflection({}), /allowAmbient/);
assert.throws(() => domMod.createGeneratedBindings({}), /allowAmbient/);

// Explicit roots delegation works with allowAmbient: false (and anti-ambient-function refuses globalThis.eval!)
assert.throws(
    () => domMod.createGeneratedBindings({ document: fakeDoc }, { allowAmbient: true }),
    /non-null object|bare global functions/i
);
// Explicit allowlist Array & Set work for reflection anchors
assert.ok(domMod.createReflection({}, { allowAmbient: ["Document"] }).version === 1);
assert.ok(domMod.createReflection({}, { allowAmbient: new Set(["Document"]) }).version === 1);
assert.throws(() => domMod.createReflection({}, { allowAmbient: ["Other"] }), /allowAmbient/);

// composeBindings: default-only custom module, `then`/`bindings` keys preserved, missing/non-fn rejected
const nomGen = nomMod.createGenerated();
// Sole generated module with missing requiredCustomBindings must fail
assert.throws(() => nomMod.composeBindings(nomGen), /missing|required|custom binding/i);
// Non-function custom binding must fail
assert.throws(() => nomMod.composeBindings(nomGen, { makeToken: 123 }), /non-function|function/i);
// Valid custom map with keys literally named `then` and `bindings` succeeds!
const customMap = customMod.default({});
const merged = nomMod.composeBindings(nomGen, { ...customMap, makeToken() { return { id: 1 }; } });
assert.equal(typeof merged.bindings.then, "function");
assert.equal(typeof merged.bindings.bindings, "function");
assert.equal(merged.bindings.then(), "not-a-promise");
assert.equal(merged.bindings.bindings(), "not-an-envelope");
// bindingsEnvelope works and rejects duplicate 3rd-arg reflection
const env = nomMod.bindingsEnvelope({ makeToken() { return { id: 2 }; } }, { version: 1, brands: [] });
const mergedEnv = nomMod.composeBindings(nomGen, env);
assert.ok(Array.isArray(mergedEnv.reflection));
assert.throws(() => nomMod.composeBindings(nomGen, env, { version: 1, brands: [] }), /both/i);
// Reserved titan: prefix and duplicate keys rejected
assert.throws(() => nomMod.composeBindings(nomGen, { makeToken() {}, "titan:evil"() {} }), /titan:/);
// W2-C4 R3: T | undefined delegated object root: present undefined -> undefined; missing prop -> throws
const optGetterPresent = Object.values(optRootMod.createGeneratedBindings({ optRoot: undefined }))[0];
assert.equal(optGetterPresent(), undefined);
const optObj = { ok: true };
const optGetterObj = Object.values(optRootMod.createGeneratedBindings({ optRoot: optObj }))[0];
assert.equal(optGetterObj(), optObj);
const optGetterMissing = Object.values(optRootMod.createGeneratedBindings({}))[0];
assert.throws(() => optGetterMissing(), /missing required host root/i);
// W2-C9 R3: Two packages exporting draw + overloaded single imported export execute cleanly
const pkgBindings = Object.values(pkgsMod.createGeneratedBindings());
assert.equal(pkgBindings.length, 2);
const results = pkgBindings.map(fn => fn(3)).sort((a, b) => a - b);
assert.deepEqual(results, [13, 30]);
console.log("NODE_JS_BINDINGS_OK");
]])
        assert.is_true(res.ok, res.output)
        assert.matches("NODE_JS_BINDINGS_OK", res.output)
    end)
end)

describe("dts generated Titan lint gate and showcase sketches (W2-D3, §3.4)", function()
    after_each(cleanup_all)

    it("produces 0-warning/0-hint Titan code under --lint-enable=all for kitchen-sink features and all 3 showcases", function()
        local info, why = toolchain.require({ sdk = true })
        if not info then pending(why) return end

        -- 1. Kitchen-sink multi-file fixture covering W2-D3..W2-D6
        local ks = dts.compile_project({
            {
                path = "ui/my-dom.d.ts",
                source = [[
interface EventTarget {}
interface Node extends EventTarget {
    insertBefore(node: Node, before: Node | null): Node;
}
interface HTMLElement extends Node {
    textContent: string | null;
}
]],
            },
            {
                path = "kitchen.d.ts",
                source = [[
interface AbortSignal {}
/** @titan-options */
interface InnerOpts { flag?: boolean; }
/** @titan-options */
interface FullOpts {
    req: TitanInt;
    nullable: string | null;
    opt?: boolean;
    both?: string | null;
    nested?: InnerOpts;
    signal?: AbortSignal;
}
type Mode = "fast" | "safe";
/** @titan-sync */
type Mapper = (x: TitanInt) => TitanInt;
/** @titan-nominal */
interface Hop { val: TitanInt; bump(d: TitanInt): TitanInt; }
declare class Widget extends HTMLElement {
    readonly hop: Hop;
    constructor(name: string, count?: TitanInt);
    /** @titan-path get hop.val */
    getHopVal(): TitanInt;
    /** @titan-path set hop.val */
    setHopVal(v: TitanInt): void;
    /** @titan-path call hop.bump */
    bumpHop(d: TitanInt): TitanInt;
    configure(opts?: FullOpts): Mode;
    onMap(cb: Mapper): void;
    /** @titan-retained */
    load(url: string, opts?: FullOpts): Promise<Widget>;
}
interface MediaQueryList { readonly matches: boolean; }
interface Window {
    /** @titan-own */
    matchMedia(q: string): MediaQueryList;
}
declare const rootWidget: Widget;
/** @titan-root globalThis.window */
declare const win: Window;
declare const CONST_NUM: TitanInt;
declare const CONST_BYTES: Uint8Array;
declare var LIVE_STR: string;
declare function customAsync(
    tag: "\x001",
    /** @titan-async-callback */ cb: (x: number) => number
): Promise<number>;
]],
            },
        })
        assert.equal(0, #ks.diagnostics, format_diags(ks.diagnostics))
        -- Verify generated wrapper uses `owns_handle` (never reserved keyword `owned`)
        local k_titan = ks.files["kitchen.browser.titan"]
        assert.matches("owns_handle: boolean", k_titan)
        assert.is_nil(k_titan:find("local const owned:", 1, true))
        assert.is_nil(k_titan:find("owned: boolean", 1, true))
        lint_browser_sources(ks.files, { "ui.my-dom", "kitchen" })

        -- 2. mini-react showcase sketch
        local mr = dts.compile_project({
            {
                path = "dom.d.ts",
                source = [[
interface EventTarget {}
interface Node extends EventTarget {
    nodeValue: string | null;
    readonly parentNode: Node | null;
    insertBefore(node: Node, before: Node | null): Node;
    removeChild(child: Node): Node;
}
interface Element extends Node {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    replaceChildren(): void;
}
interface HTMLElement extends Element {}
interface HTMLInputElement extends HTMLElement { value: string; checked: boolean; }
interface Document extends Node {
    createElement(tag: string): HTMLElement;
    createTextNode(text: string): Node;
}
/** @titan-caps domObserve domPrevent domExtract */
declare const root: HTMLElement;
/** @titan-root globalThis.document */
declare const doc: Document;
declare function domSetPropStr(node: Node, key: string, value: string): void;
declare function domSetPropBool(node: Node, key: string, value: boolean): void;
]],
            },
        })
        assert.equal(0, #mr.diagnostics, format_diags(mr.diagnostics))
        lint_browser_sources(mr.files, { "dom" })

        -- 3. huygens-lander showcase sketch
        local hl = dts.compile_project({
            {
                path = "browser_2d.d.ts",
                source = [[
/** @titan-options */
interface FocusOptions { preventScroll?: boolean; }
/** @titan-options */
interface CanvasRenderingContext2DSettings { alpha?: boolean; }
interface CSSStyleDeclaration { cssText: string; }
interface HTMLElement {
    textContent: string | null;
    readonly style: CSSStyleDeclaration;
    /** @titan-path set style.cssText */
    setCssText(css: string): void;
    setAttribute(name: string, value: string): void;
    append(node: HTMLElement): void;
    prepend(node: HTMLElement): void;
    remove(): void;
    focus(options?: FocusOptions): void;
}
interface ImageData {}
interface CanvasRenderingContext2D {
    imageSmoothingEnabled: boolean; fillStyle: string; strokeStyle: string;
    globalAlpha: number; lineWidth: number; font: string; textAlign: string;
    save(): void; restore(): void; translate(x: number, y: number): void;
    rotate(angle: number): void; fillRect(x: number, y: number, w: number, h: number): void;
    beginPath(): void; moveTo(x: number, y: number): void; lineTo(x: number, y: number): void;
    arc(x: number, y: number, r: number, start: number, end: number): void;
    stroke(): void; fill(): void; fillText(text: string, x: number, y: number): void;
    putImageData(img: ImageData, dx: TitanInt, dy: TitanInt): void;
    /** @titan-rename draw_image_at */
    drawImage(img: HTMLCanvasElement, dx: number, dy: number): void;
    /** @titan-rename draw_image_scaled */
    drawImage(img: HTMLCanvasElement, dx: number, dy: number, dw: number, dh: number): void;
}
interface HTMLCanvasElement extends HTMLElement {
    width: TitanInt; height: TitanInt;
    /** @titan-rename get_context_2d */
    getContext(id: "2d", opts?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | null;
}
interface Document {
    /** @titan-rename create_canvas */
    createElement(tag: "canvas"): HTMLCanvasElement;
    createElement(tag: string): HTMLElement;
}
interface MediaQueryList { readonly matches: boolean; }
interface Window {
    /** @titan-own */
    matchMedia(query: string): MediaQueryList;
}
/** @titan-caps domObserve domPrevent */
declare const root: HTMLElement;
/** @titan-caps domObserve domPrevent */
declare const canvas: HTMLCanvasElement;
/** @titan-root globalThis.document */
declare const doc: Document;
/**
 * @titan-root globalThis.window
 * @titan-caps domObserve domPrevent domExtract
 */
declare const win: Window;
]],
            },
        })
        assert.equal(0, #hl.diagnostics, format_diags(hl.diagnostics))
        lint_browser_sources(hl.files, { "browser_2d" })

        -- 4. gravity-assist two-file showcase sketch (dom.d.ts + three.d.ts)
        local ga = dts.compile_project({
            {
                path = "dom.d.ts",
                source = [[
interface HTMLElement {}
interface HTMLCanvasElement extends HTMLElement {
    width: TitanInt;
    height: TitanInt;
}
interface Float32Array {}
]],
            },
            {
                path = "three.d.ts",
                source = [[
import * as THREE from "three";
/** @titan-options */
interface WebGLRendererParameters { canvas?: HTMLCanvasElement; antialias?: boolean; alpha?: boolean; }
/** @titan-options */
interface MeshStandardMaterialParameters {
    color?: TitanInt; roughness?: number; metalness?: number;
    emissive?: TitanInt; emissiveIntensity?: number; map?: THREE.DataTexture; side?: TitanInt;
}
declare namespace THREE {
    const RGBAFormat: TitanInt; const SRGBColorSpace: string; const LinearFilter: TitanInt;
    const RepeatWrapping: TitanInt; const ClampToEdgeWrapping: TitanInt;
    const FrontSide: TitanInt; const BackSide: TitanInt; const DoubleSide: TitanInt;
    class DataTexture {}
    class Vector3 { set(x: number, y: number, z: number): Vector3; }
    class Euler { set(x: number, y: number, z: number): Euler; }
    class Color { setHex(hex: TitanInt): Color; }
    class Object3D {
        readonly position: Vector3; readonly rotation: Euler; readonly scale: Vector3;
        visible: boolean; frustumCulled: boolean;
        /** @titan-path call position.set */ setPosition(x: number, y: number, z: number): void;
        /** @titan-path call rotation.set */ setRotation(x: number, y: number, z: number): void;
        /** @titan-path call scale.set */ setScale(x: number, y: number, z: number): void;
        add(child: Object3D): Object3D; remove(child: Object3D): Object3D;
        lookAt(x: number, y: number, z: number): void;
    }
    class Scene extends Object3D { constructor(); }
    class Group extends Object3D { constructor(); }
    class PerspectiveCamera extends Object3D {
        aspect: number;
        constructor(fov: number, aspect: number, near: number, far: number);
        updateProjectionMatrix(): void;
    }
    class BufferAttribute {
        /** @titan-caps bufferRead bufferWrite */
        readonly array: Float32Array;
        readonly count: TitanInt;
        needsUpdate: boolean;
        constructor(array: Float32Array, itemSize: TitanInt);
        addUpdateRange(start: TitanInt, count: TitanInt): void;
    }
    class BufferGeometry {
        constructor();
        setAttribute(name: string, attr: BufferAttribute): BufferGeometry;
        setDrawRange(start: TitanInt, count: TitanInt): void;
        dispose(): void;
    }
    class MeshStandardMaterial {
        opacity: number; readonly color: Color;
        /** @titan-path call color.setHex */ setColorHex(hex: TitanInt): void;
        constructor(params?: MeshStandardMaterialParameters);
        dispose(): void;
    }
    class Mesh extends Object3D { constructor(geom: BufferGeometry, mat: MeshStandardMaterial); }
    class WebGLRenderer {
        constructor(params?: WebGLRendererParameters);
        setPixelRatio(r: number): void;
        setSize(w: TitanInt, h: TitanInt, updateStyle: boolean): void;
        setClearColor(hex: TitanInt, alpha: number): void;
        render(scene: Scene, camera: PerspectiveCamera): void;
        dispose(): void;
    }
}
]],
            },
        })
        assert.equal(0, #ga.diagnostics, format_diags(ga.diagnostics))
        assert.same({ "three" }, ga.imports)
        lint_browser_sources(ga.files, { "dom", "three" })
    end)
end)

describe("titan-dts-gen CLI publication, --check, and safety (W2-D8)", function()
    after_each(cleanup_all)

    it("generates, repeats, --checks, updates, and refuses sentinel-less user files and collisions", function()
        local dir = make_tempdir()
        local out_dir = paths.join(dir, "gen")
        files.mkdir(out_dir)
        local dts_path = paths.join(dir, "demo.d.ts")
        files.write(dts_path, "/** @titan-nominal */ interface Counter { readonly n: TitanInt; }\n")

        -- --version exits 0; unknown flag exits 2
        local ver = run_dts_gen(dir, { "--version" })
        assert.equal(0, ver.status, ver.output)
        local bad_flag = run_dts_gen(dir, { "--not-a-real-flag" })
        assert.equal(2, bad_flag.status, bad_flag.output)

        -- Initial generation succeeds with sentinels
        local gen1 = run_dts_gen(dir, { "-o", out_dir, "demo.d.ts" })
        assert.equal(0, gen1.status, gen1.output)
        local t_out = paths.join(out_dir, "demo.browser.titan")
        local j_out = paths.join(out_dir, "demo.bindings.mjs")
        assert.is_true(dts.is_generator_owned_titan(files.read(t_out)))
        assert.is_true(dts.is_generator_owned_js(files.read(j_out)))

        -- --check on already-generated tree exits 0
        local chk1 = run_dts_gen(dir, { "-o", out_dir, "--check", "demo.d.ts" })
        assert.equal(0, chk1.status, chk1.output)

        -- Repeat generation on already-generated tree succeeds (exits 0)
        local gen2 = run_dts_gen(dir, { "-o", out_dir, "-q", "demo.d.ts" })
        assert.equal(0, gen2.status, gen2.output)
        assert.equal("", gen2.output)

        -- Changed input: --check detects drift (exit 1), regeneration updates atomically (exit 0)
        files.write(dts_path, "/** @titan-nominal */ interface Counter { readonly n: TitanInt; bump(): void; }\n")
        local chk_drift = run_dts_gen(dir, { "-o", out_dir, "--check", "demo.d.ts" })
        assert.equal(1, chk_drift.status, chk_drift.output)
        local gen3 = run_dts_gen(dir, { "-o", out_dir, "demo.d.ts" })
        assert.equal(0, gen3.status, gen3.output)
        assert.matches("function Counter:bump%(%)", files.read(t_out))

        -- Multi-file atomic preservation: adding a broken second file fails with exit 1 and keeps demo.browser.titan intact!
        local prev_bytes = files.read(t_out)
        files.write(paths.join(dir, "broken.d.ts"), "interface Bad { x: unknown; }\n")
        files.write(dts_path, "/** @titan-nominal */ interface Counter { readonly n: TitanInt; bump2(): void; }\n")
        local fail_multi = run_dts_gen(dir, { "-o", out_dir, "demo.d.ts", "broken.d.ts" })
        assert.equal(1, fail_multi.status, fail_multi.output)
        assert.equal(prev_bytes, files.read(t_out))
        assert.is_nil(lfs.attributes(paths.join(out_dir, "broken.browser.titan"), "mode"))

        -- Sentinel-less hand-written file at destination is REFUSED and preserved untouched!
        local hand_dir = paths.join(dir, "hand")
        files.mkdir(hand_dir)
        local hand_target = paths.join(hand_dir, "demo.browser.titan")
        files.write(hand_target, "-- User-owned hand-written file\n")
        local hand_res = run_dts_gen(dir, { "-o", hand_dir, "demo.d.ts" })
        assert.equal(1, hand_res.status, hand_res.output)
        assert.equal("-- User-owned hand-written file\n", files.read(hand_target))

        -- Sibling demo.titan collision refused
        local sib_dir = paths.join(dir, "sib")
        files.mkdir(sib_dir)
        files.write(paths.join(sib_dir, "demo.titan"), "-- user sibling\n")
        local sib_res = run_dts_gen(dir, { "-o", sib_dir, "demo.d.ts" })
        assert.equal(1, sib_res.status, sib_res.output)
        assert.is_nil(lfs.attributes(paths.join(sib_dir, "demo.browser.titan"), "mode"))

        -- --combined-bindings colliding with per-file .bindings.mjs or escaping --out-dir refused
        local comb_dir = paths.join(dir, "comb")
        files.mkdir(comb_dir)
        local comb_col = run_dts_gen(dir, { "-o", comb_dir, "--combined-bindings", "demo.bindings.mjs", "demo.d.ts" })
        assert.equal(1, comb_col.status, comb_col.output)
        local comb_esc = run_dts_gen(dir, { "-o", comb_dir, "--combined-bindings", "../escape.mjs", "demo.d.ts" })
        assert.equal(1, comb_esc.status, comb_esc.output)

        -- --module, --no-js, and non-colliding --combined-bindings succeed
        local mod_dir = paths.join(dir, "mod")
        files.mkdir(mod_dir)
        local mod_res = run_dts_gen(dir, { "-o", mod_dir, "-m", "sub.custom", "--no-js", "demo.d.ts" })
        assert.equal(0, mod_res.status, mod_res.output)
        assert.equal("file", lfs.attributes(paths.join(mod_dir, "sub/custom.browser.titan"), "mode"))
        assert.is_nil(lfs.attributes(paths.join(mod_dir, "sub/custom.bindings.mjs"), "mode"))

        local comb_ok = run_dts_gen(dir, { "-o", comb_dir, "--combined-bindings", "all.bindings.mjs", "demo.d.ts" })
        assert.equal(0, comb_ok.status, comb_ok.output)
        assert.is_true(dts.is_generator_owned_js(files.read(paths.join(comb_dir, "all.bindings.mjs"))))

        -- W2-C8: --no-js beside an existing handwritten demo.bindings.mjs SUCCEEDS and preserves JS untouched
        local nojs_dir = paths.join(dir, "nojs_hand")
        files.mkdir(nojs_dir)
        local hand_js = paths.join(nojs_dir, "demo.bindings.mjs")
        files.write(hand_js, "// handwritten custom bindings\nexport default () => ({});\n")
        local nojs_res = run_dts_gen(dir, { "-o", nojs_dir, "--no-js", "demo.d.ts" })
        assert.equal(0, nojs_res.status, nojs_res.output)
        assert.equal("// handwritten custom bindings\nexport default () => ({});\n", files.read(hand_js))

        -- W2-C8: Deep directory stem parity (> depth 4 under out_dir/demo/) detected just like playground.lua
        local deep_dir = paths.join(dir, "deep_stem")
        local deep_nested = paths.join(deep_dir, "demo/d1/d2/d3/d4/d5")
        files.mkdir(deep_nested)
        files.write(paths.join(deep_nested, "leaf.titan"), "function x(): integer return 1 end\n")
        local deep_res = run_dts_gen(dir, { "-o", deep_dir, "demo.d.ts" })
        assert.equal(1, deep_res.status, deep_res.output)
        assert.is_nil(lfs.attributes(paths.join(deep_dir, "demo.browser.titan"), "mode"))

        -- W2-C8: POSIX symlinked destination alias refusal + mode preservation / umask respect
        if not platform.windows then
            local sym_src = paths.join(dir, "sym_src")
            local sym_out = paths.join(dir, "sym_out")
            files.mkdir(paths.join(sym_src, "real"))
            files.mkdir(paths.join(sym_src, "alias"))
            files.write(paths.join(sym_src, "real/x.d.ts"), "declare function f1(): void;\n")
            files.write(paths.join(sym_src, "alias/x.d.ts"), "declare function f2(): void;\n")
            files.mkdir(paths.join(sym_out, "real"))
            local ln_res = process.capture({ "ln", "-s", "real", paths.join(sym_out, "alias") })
            assert.is_true(ln_res.ok, ln_res.output or ln_res.diagnostic)
            local sym_res = run_dts_gen(sym_src, { "-o", sym_out, "real/x.d.ts", "alias/x.d.ts" })
            assert.equal(1, sym_res.status, sym_res.output)

            -- Preserve existing POSIX mode (0600) on generator-owned replacement
            local mode_dir = paths.join(dir, "mode_preserve")
            files.mkdir(mode_dir)
            local m1 = run_dts_gen(dir, { "-o", mode_dir, "demo.d.ts" })
            assert.equal(0, m1.status, m1.output)
            local mt = paths.join(mode_dir, "demo.browser.titan")
            local ch = process.capture({ "chmod", "0600", mt })
            assert.is_true(ch.ok)
            local m2 = run_dts_gen(dir, { "-o", mode_dir, "demo.d.ts" })
            assert.equal(0, m2.status, m2.output)
            assert.equal("rw-------", lfs.attributes(mt, "permissions"))

            -- Honor restrictive umask 077 on first creation (no group/other bits!)
            local umask_dir = paths.join(dir, "umask_first")
            files.mkdir(umask_dir)
            local cmd = string.format("umask 077 && %q -o %q demo.d.ts", DTS_GEN, umask_dir)
            local ures = process.capture({ "/bin/sh", "-c", cmd }, {
                cwd = dir,
                stderr_to_stdout = true,
                env = { TITAN_ROOT = PREFIX, TITAN_SOURCE_ROOT = REPO },
            })
            assert.equal(0, ures.status, ures.output or ures.diagnostic)
            assert.equal("rw-------", lfs.attributes(paths.join(umask_dir, "demo.browser.titan"), "permissions"))

            -- Inputs that share only the root are named by their files, which can collide.
            local far = H.temp_dir(dir:match("^/dev/") and "/tmp" or "/dev/shm")
            temp_dirs[#temp_dirs + 1] = far
            local far_out = paths.join(dir, "far_out")
            files.mkdir(far_out)
            files.write(paths.join(far, "far.d.ts"), "declare function f(): void;\n")
            files.write(paths.join(far, "demo.d.ts"), "declare function g(): void;\n")
            local near = paths.join(dir, "demo.d.ts")
            local far_ok = run_dts_gen(dir, { "-o", far_out, near, paths.join(far, "far.d.ts") })
            assert.equal(0, far_ok.status, far_ok.output)
            assert.equal("file", lfs.attributes(paths.join(far_out, "demo.browser.titan"), "mode"))
            assert.equal("file", lfs.attributes(paths.join(far_out, "far.browser.titan"), "mode"))
            local far_same = run_dts_gen(dir, { "-o", far_out, near, paths.join(far, "demo.d.ts") })
            assert.equal(1, far_same.status, far_same.output)

            -- W2-C8 R3: Standalone `a/a.d.ts` rejected by CLI, while `-m a` on `a/a.d.ts` succeeds!
            local aa_src = paths.join(dir, "aa_src")
            local aa_out = paths.join(dir, "aa_out")
            files.mkdir(paths.join(aa_src, "a"))
            files.mkdir(aa_out)
            files.write(paths.join(aa_src, "a/a.d.ts"), "declare function f(): void;\n")
            local aa_fail = run_dts_gen(aa_src, { "-o", aa_out, "a/a.d.ts" })
            assert.equal(1, aa_fail.status, aa_fail.output)
            local aa_ok = run_dts_gen(aa_src, { "-o", aa_out, "-m", "a", "a/a.d.ts" })
            assert.equal(0, aa_ok.status, aa_ok.output)
            assert.equal("file", lfs.attributes(paths.join(aa_out, "a.browser.titan"), "mode"))

            -- W2-C8 R3: Out-of-tree linked stem directory (`out/foo -> outside_dir`) refused WITHOUT descending!
            local outside = make_tempdir()
            files.write(paths.join(outside, "secret.txt"), "do not read\n")
            -- Place a self-loop inside outside_dir too: descending would waste work; refusing at stem avoids it completely
            process.capture({ "ln", "-s", ".", paths.join(outside, "loop") })
            local oot_src = paths.join(dir, "oot_src")
            local oot_out = paths.join(dir, "oot_out")
            files.mkdir(oot_src)
            files.mkdir(oot_out)
            files.write(paths.join(oot_src, "foo.d.ts"), "declare function f(): void;\n")
            local ln_oot = process.capture({ "ln", "-s", outside, paths.join(oot_out, "foo") })
            assert.is_true(ln_oot.ok, ln_oot.output or ln_oot.diagnostic)
            local oot_res = run_dts_gen(oot_src, { "-o", oot_out, "foo.d.ts" })
            assert.equal(1, oot_res.status, oot_res.output)
            assert.is_nil(lfs.attributes(paths.join(oot_out, "foo.browser.titan"), "mode"))
        end
    end)

    it("enforces ONE identical bare-specifier grammar across naming.is_valid_bare_specifier and titan-browser-run --import-map (W2-C7)", function()
        local cases = {
            { "three", true },
            { "@scope/pkg/sub", true },
            { "__proto__", false },
            { "constructor", false },
            { "prototype", false },
            { "@.scope/pkg", false },
            { "@scope/.pkg", false },
            { ".pkg", false },
            { "pkg/.", false },
            { "pkg/..", false },
            { "pkg//sub", false },
            { "http://x", false },
            { "./rel", false },
        }
        for _, tc in ipairs(cases) do
            local ok = naming.is_valid_bare_specifier(tc[1])
            assert.equal(tc[2], ok == true, "naming.is_valid_bare_specifier mismatch for " .. tc[1])
        end

        local info = toolchain.require({ node = true, sdk = true })
        if info then
            local dir = make_tempdir()
            files.write(paths.join(dir, "mod.mjs"), "export const x = 1;\n")
            files.write(paths.join(dir, "dummy.mjs"), "export default function() {}\n")
            for idx, tc in ipairs(cases) do
                if not tc[2] then
                    local map_path = paths.join(dir, "bad_" .. idx .. ".json")
                    files.write(map_path, string.format('{"imports":{%q:"./mod.mjs"}}\n', tc[1]))
                    local argv = toolchain.runner(info, "--engine", "node",
                        "--root", dir, "--import-map", map_path, "dummy.mjs")
                    local res = process.capture(argv, {
                        cwd = dir,
                        stderr_to_stdout = true,
                        env = { TITAN_NODE = info.node.path },
                    })
                    assert.is_false(res.ok, "titan-browser-run --import-map unexpectedly accepted invalid specifier: " .. tc[1])
                end
            end
        end
    end)
end)

describe("dts real browser execution via ordinary titan-browser-run --bindings (Node + Chromium)", function()
    after_each(cleanup_all)

    it("runs all 3 composition workflows end-to-end on Node and Chromium and enforces runtime contracts", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
        if not info then pending(why) return end

        local fx = files.new()
        active_fixture = fx

        -- =====================================================================
        -- Workflow 1 (.d.ts only — cross-runtime native Web globals: URL, URLSearchParams, EventTarget, Event)
        -- =====================================================================
        local wf1_dts = [[
/** @titan-sync */
type SearchEntryCb = (value: string, key: string) => void;
/** @titan-sync */
type EventListenerCb = (ev: Event) => void;

declare class URLSearchParams {
    get(name: string): string | null;
    set(name: string, value: string): void;
    forEach(cb: SearchEntryCb): void;
}
declare class URL {
    readonly searchParams: URLSearchParams;
    pathname: string;
    readonly href: string;
    constructor(url: string, base?: string);
    /** @titan-path call searchParams.set */
    setQuery(name: string, value: string): void;
    /** @titan-path call searchParams.get */
    getQuery(name: string): string | null;
}
declare class Event {
    readonly type_name_placeholder?: never;
    /** @titan-rename event_type */
    readonly type: string;
    constructor(type: string);
}
declare class EventTarget {
    constructor();
    addEventListener(type: string, listener: EventListenerCb): void;
    removeEventListener(type: string, listener: EventListenerCb): void;
    dispatchEvent(event: Event): boolean;
}
]]
        -- Note: omit `never` property so wf1_dts is 100% valid bindgen input
        wf1_dts = wf1_dts:gsub("    readonly type_name_placeholder%?: never;\n", "")
        local _, wf1_titan, wf1_js = compile_ok("web_api.d.ts", wf1_dts)
        files.write(fx.source .. "/web_api.browser.titan", wf1_titan)
        files.write(fx.source .. "/web_api.bindings.mjs", wf1_js)
        files.write(fx.source .. "/app_wf1.titan", [[
local io = import "io"
local web = import "web_api"

function main(_: {string}): integer
  const u = web.URL.new("https://titan-lang.org/start?a=1")
  defer u:close()
  -- Optional base? trimmed cleanly; also test 2-arg form
  const u2 = web.URL.new("/rel", "https://titan-lang.org")
  defer u2:close()
  if u2:pathname() ~= "/rel" then raise "relative URL failed" end

  -- Bare wrapper allocation via borrow_handle does NOT invoke URL.new and close() is no-op
  const borrowed = web.URL.borrow_handle(u:raw_handle())
  if borrowed:is_owned() then raise "borrowed should not be owned" end
  borrowed:close()
  if u:pathname() ~= "/start" then raise "closing borrowed invalidated owner" end

  -- @titan-path call searchParams.set / get
  u:set_query("b", "2")
  const got? = u:get_query("b")
  if got ~= "2" then raise "path query mismatch" end

  -- Real @titan-sync callback invoked by native URLSearchParams.forEach (which passes 3rd handle arg!)
  const sp = u:search_params()
  defer sp:close()
  local seen = ""
  const cb = web.new_search_entry_cb_callback(function (v: string, k: string)
    seen = seen .. k .. "=" .. v .. ";"
  end)
  defer cb:close()
  sp:for_each(cb)
  if seen ~= "a=1;b=2;" then raise "forEach sync callback mismatch: " .. seen end

  -- EventTarget add/removeEventListener === identity via BrowserSyncCallback
  const et = web.EventTarget.new()
  defer et:close()
  local hits = 0
  const on_ping = web.new_event_listener_cb_callback(function (ev: web.Event)
    if ev:event_type() ~= "ping" then raise "unexpected event type" end
    hits = hits + 1
  end)
  defer on_ping:close()
  et:add_event_listener("ping", on_ping)
  const ev1 = web.Event.new("ping")
  defer ev1:close()
  et:dispatch_event(ev1)
  et:remove_event_listener("ping", on_ping)
  const ev2 = web.Event.new("ping")
  defer ev2:close()
  et:dispatch_event(ev2)
  if hits ~= 1 then raise "removeEventListener === identity failed" end

  io.print("WF1_PASS")
  return 0
end
]])
        local wf1_img = build_browser_app(info, fx, fx.source, "app_wf1", "app-wf1")

        -- =====================================================================
        -- Workflow 2 (bindings.js only — legacy custom default export, 0 generated modules)
        -- =====================================================================
        files.write(fx.source .. "/custom_only.mjs", [[
export default function createBindings(_host) {
    return {
        ping_legacy(x) { return Number(x) + 10; },
    };
}
]])
        files.write(fx.source .. "/app_wf2.titan", [[
local browser = import "browser"
local io = import "io"

function main(_: {string}): integer
  const fn = browser.binding("ping_legacy")
  defer fn:close()
  const res = fn:call(browser.BrowserValue.safe_int(32))
  const n? = res:as_safe_int()
  if n ~= 42 then raise "legacy binding mismatch" end
  io.print("WF2_PASS")
  return 0
end
]])
        local wf2_img = build_browser_app(info, fx, fx.source, "app_wf2", "app-wf2")

        -- =====================================================================
        -- Workflow 3 (.d.ts + default-only legacy custom bindings.js exercising W2-D3..W2-D7!)
        -- =====================================================================
        local wf3_dts = [[
/** @titan-nominal */
interface Widget {
    readonly id: TitanInt;
    label: string;
    readonly optTag?: string;
}
/** @titan-nominal */
interface SubWidget extends Widget {
    tag: string;
}
/** @titan-nominal */
interface Alien {
    readonly code: TitanInt;
}
interface PlainEl {
    label(): string;
}
/** @titan-options */
interface BagOpts {
    req: TitanInt;
    nullable: string | null;
    opt?: boolean;
    both?: string | null;
}
type Mode = "fast" | "safe";
/** @titan-sync */
type IntMapper = (x: TitanInt) => TitanInt;
/** @titan-sync */
type WidgetPicker = (a: Widget, b: Widget) => Widget;
/** @titan-sync */
type WidgetThrower = (a: Widget) => void;
/** @titan-sync */
type HandleAndInt = (a: Widget, n: TitanInt) => void;
/** @titan-sync */
type OptNumCb = (x: number | null) => string;
/** @titan-nominal */
interface HopTarget {
    value: TitanInt;
    scale(factor: TitanInt): TitanInt;
}
/** @titan-nominal */
interface Harness {
    readonly hop: HopTarget;
    /** @titan-caps await */
    readonly readyEl: Promise<PlainEl>;
    /** @titan-caps await */
    readonly maybeElSome: Promise<PlainEl | null>;
    /** @titan-caps await */
    readonly maybeElNull: Promise<PlainEl | null>;
    /** @titan-path get hop.value */
    getHopValue(): TitanInt;
    /** @titan-path set hop.value */
    setHopValue(v: TitanInt): void;
    /** @titan-path call hop.scale */
    scaleHop(factor: TitanInt): TitanInt;
    insertBefore(node: Widget, before: Widget | null): TitanInt;
    optArity(a: TitanInt, b?: TitanInt, c?: TitanInt): TitanInt;
    checkOpts(opts: BagOpts): string;
    echoMode(m: Mode): Mode;
    badMode(): Mode;
    echoText(s: string): string;
    runSync(cb: IntMapper, x: TitanInt): TitanInt;
    runSyncPick(cb: WidgetPicker, a: Widget, b: Widget): boolean;
    runSyncDupPick(cb: WidgetPicker, a: Widget): boolean;
    runSyncThrow(cb: WidgetThrower, a: Widget): boolean;
    runSyncMalformed(cb: HandleAndInt): boolean;
    verifyMalformedRetired(): Promise<boolean>;
    runSyncOptNum(cb: OptNumCb, x: number | null): string;
    makeWidget(id: TitanInt): Widget;
    makeTaggedWidget(id: TitanInt, tag: string): Widget;
    makeShadowedWidget(id: TitanInt): Widget;
    makeSubWidget(id: TitanInt, tag: string): SubWidget;
    makeAlien(): Alien;
    acceptWidget(w: Widget): TitanInt;
    acceptOptWidget(w: Widget | null): TitanInt;
    optWidgetOnly(p?: Widget): TitanInt;
    getOptWidgetCalls(): TitanInt;
    resolveLater(x: TitanInt): Promise<TitanInt>;
    rejectLater(msg: string): Promise<TitanInt>;
}
declare function getHarness(): Harness;
/** @titan-binding __proto__ */
declare function protoBinding(x: TitanInt): TitanInt;
/** @titan-root globalThis.__w2_dts_state.rootWidget */
declare const ROOT_WIDGET: Widget;
/** @titan-root globalThis.__w2_dts_state.nullWidget */
declare const NULL_WIDGET: Widget | null;
/** @titan-root globalThis.__w2_dts_state.undefWidget */
declare const UNDEF_WIDGET: Widget | undefined;
/** @titan-root globalThis.__w2_dts_state.scalarConst */
declare const SCALAR_CONST: TitanInt;
/** @titan-root globalThis.__w2_dts_state.bytesConst */
declare const BYTES_CONST: Uint8Array;
/** @titan-root globalThis.__w2_dts_state.liveVar */
declare var LIVE_VAR: TitanInt;
declare function getScalarReads(): TitanInt;
declare function mutateLiveState(): void;
declare function runAsyncCb(
    /** @titan-async-callback */ cb: (x: number) => number,
    x: number
): Promise<number>;
declare function runAsyncOptNum(
    /** @titan-async-callback */ cb: (x: number | null) => string,
    x: number | null
): Promise<string>;
declare function runAsyncPick(
    /** @titan-async-callback */ cb: (a: Widget, b: Widget) => Widget,
    a: Widget,
    b: Widget
): Promise<boolean>;
]]
        local _, wf3_titan, wf3_js = compile_ok("harness.d.ts", wf3_dts)
        files.write(fx.source .. "/harness.browser.titan", wf3_titan)
        files.write(fx.source .. "/harness.bindings.mjs", wf3_js)

        -- Default-only custom bindings.js (NO named `reflection` export!)
        files.write(fx.source .. "/harness_custom.mjs", [[
const buf = new Uint8Array([65, 66, 67]);
const rootWidget = { id: 99, label: "root" };
class PlainEl {
    constructor(name) { this._name = name; }
    label() { return "el:" + this._name; }
}
globalThis.PlainEl = PlainEl;
const state = {
    scalarReads: 0,
    liveVar: 10,
    rootWidget,
    nullWidget: null,
    undefWidget: undefined,
    bytesConst: buf,
    get scalarConst() {
        state.scalarReads += 1;
        return 777;
    },
};
globalThis.__w2_dts_state = state;

let malformedWeakRef = null;
let optWidgetCalls = 0;
const hop = { value: 5, scale(f) { return this.value * f; } };
const harness = {
    hop,
    readyEl: Promise.resolve(new PlainEl("ready")),
    maybeElSome: Promise.resolve(new PlainEl("some")),
    maybeElNull: Promise.resolve(null),
    insertBefore(_node, before) {
        if (arguments.length !== 2) throw new Error("expected argc=2, got " + arguments.length);
        if (before !== null) throw new Error("expected null before");
        return arguments.length;
    },
    optArity(_a, _b, _c) {
        return arguments.length;
    },
    checkOpts(o) {
        return JSON.stringify({
            req: o.req,
            hasNullable: Object.hasOwn(o, "nullable"),
            nullable: o.nullable,
            hasOpt: Object.hasOwn(o, "opt"),
            hasBoth: Object.hasOwn(o, "both"),
            both: o.both,
        });
    },
    echoMode(m) { return m; },
    badMode() { return "illegal"; },
    echoText(s) { return s; },
    runSync(cb, x) { return cb(x); },
    runSyncPick(cb, a, b) {
        const picked = cb(a, b);
        return picked === a;
    },
    runSyncDupPick(cb, a) {
        const picked = cb(a, a);
        return picked === a;
    },
    runSyncThrow(cb, a) {
        try {
            cb(a);
            return false;
        } catch (_err) {
            return true;
        }
    },
    runSyncMalformed(cb) {
        let ephemeral = { id: 999, label: "ephemeral" };
        malformedWeakRef = new WeakRef(ephemeral);
        try {
            cb(ephemeral, "not-an-integer");
            return false;
        } catch (_err) {
            return true;
        } finally {
            ephemeral = null;
        }
    },
    async verifyMalformedRetired() {
        await new Promise(r => setTimeout(r, 0));
        if (typeof globalThis.gc === "function") {
            globalThis.gc();
            await new Promise(r => setTimeout(r, 0));
            globalThis.gc();
            return malformedWeakRef !== null && malformedWeakRef.deref() === undefined;
        }
        return malformedWeakRef !== null;
    },
    runSyncOptNum(cb, x) { return cb(x); },
    makeWidget(id) { return { id, label: "w" + id }; },
    makeTaggedWidget(id, tag) { return { id, label: "w" + id, optTag: tag }; },
    makeShadowedWidget(id) { return Object.assign(Object.create({ optTag: "proto-shadow" }), { id, label: "s" + id }); },
    makeSubWidget(id, tag) { return { id, label: "s" + id, tag }; },
    makeAlien() { return { code: 404 }; },
    acceptWidget(w) { return w.id; },
    acceptOptWidget(w) { return w === null ? -1 : w.id; },
    optWidgetOnly(p) { optWidgetCalls += 1; return p === undefined ? -1 : p.id; },
    getOptWidgetCalls() { return optWidgetCalls; },
    resolveLater(x) { return Promise.resolve(x + 1); },
    rejectLater(msg) { return Promise.reject(new Error(msg)); },
};

export default function createCustom(_host) {
    const out = Object.create(null);
    out["__proto__"] = (x) => x * 2;
    out.getHarness = () => harness;
    out.getScalarReads = () => state.scalarReads;
    out.mutateLiveState = () => {
        buf[0] = 90; // 'Z'
        state.liveVar = 25;
    };
    out.runAsyncCb = async (cbView, x) => {
        try {
            await new Promise(r => setTimeout(r, 0));
            return await cbView.call(x);
        } finally {
            cbView.release();
        }
    };
    out.runAsyncOptNum = async (cbView, x) => {
        try {
            await new Promise(r => setTimeout(r, 0));
            return await cbView.call(x);
        } finally {
            cbView.release();
        }
    };
    out.runAsyncPick = async (cbView, a, b) => {
        try {
            await new Promise(r => setTimeout(r, 0));
            const picked = await cbView.call(a, b);
            return picked === a;
        } finally {
            cbView.release();
        }
    };
    return out;
}
]])
        files.write(fx.source .. "/app_wf3.titan", [[
local browser = import "browser"
local io = import "io"
local h = import "harness"

local function must_raise(fn: function (), label: string)
  do
    fn()
  catch
    return
  end
  raise "expected error for: " .. label
end

function main(_: {string}): integer
  const api = h.get_harness()
  defer api:close()

  -- 1. Fresh owning root per call: closing first root_widget() keeps second live!
  const r1 = h.root_widget()
  if r1:id() ~= 99 then raise "root_widget id mismatch" end
  r1:close()
  const r2 = h.root_widget()
  defer r2:close()
  if r2:label() ~= "root" then raise "second root_widget invalidated" end

  -- 2. Flattened @titan-nominal inheritance + borrowed upcast close() no-op
  const sw = api:make_sub_widget(7, "hero")
  defer sw:close()
  if sw:id() ~= 7 or sw:tag() ~= "hero" then raise "nominal inheritance failed" end
  const up = sw:as_widget()
  if up:is_owned() then raise "upcast must be borrowed" end
  up:close()
  if sw:id() ~= 7 then raise "closing upcast closed owner" end

  -- 3. Immutable scalar const (cached once) vs const Uint8Array (NEVER cached!) vs var (live)
  if h.scalar_const() ~= 777 or h.scalar_const() ~= 777 then raise "scalar_const value" end
  if h.get_scalar_reads() ~= 1 then raise "scalar_const should cache after first read" end
  if h.bytes_const() ~= "ABC" then raise "initial bytes_const mismatch" end
  if h.live_var() ~= 10 then raise "initial live_var mismatch" end
  h.mutate_live_state()
  if h.bytes_const() ~= "ZBC" then raise "const Uint8Array must NOT cache mutations" end
  if h.live_var() ~= 25 then raise "live_var must reflect updated value" end

  -- 4. Required-nullable arity-2 vs trailing optional trimming vs interior optional rejection
  const w1 = api:make_widget(1)
  defer w1:close()
  const w2 = api:make_widget(2)
  defer w2:close()
  if api:insert_before(w1, nil) ~= 2 then raise "insertBefore(w, nil) must preserve arity 2" end
  if api:opt_arity(1, nil, nil) ~= 1 then raise "trailing optional trim failed (1)" end
  if api:opt_arity(1, 2, nil) ~= 2 then raise "trailing optional trim failed (2)" end
  if api:opt_arity(1, 2, 3) ~= 3 then raise "trailing optional trim failed (3)" end
  must_raise(function () api:opt_arity(1, nil, 3) end, "interior optional omission")

  -- 5. Options bag omitted vs explicit null vs conflict
  const o1 = h.BagOpts { req = 5, nullable = nil, opt = nil, both = nil, both_null = true }
  const s1 = api:check_opts(o1)
  if s1 ~= '{"req":5,"hasNullable":true,"nullable":null,"hasOpt":false,"hasBoth":true,"both":null}' then
    raise "check_opts mismatch: " .. s1
  end
  must_raise(function ()
    const bad_o = h.BagOpts { req = 1, nullable = "x", opt = nil, both = "v", both_null = true }
    api:check_opts(bad_o)
  end, "options both + both_null conflict")

  -- 6. Closed string-literal union checked on BOTH outbound and inbound
  if api:echo_mode("fast") ~= "fast" then raise "valid mode failed" end
  must_raise(function () api:echo_mode("bogus") end, "invalid outbound mode")
  must_raise(function () api:bad_mode() end, "invalid inbound mode")

  -- 7. @titan-path get / set / call
  if api:get_hop_value() ~= 5 then raise "get_hop_value mismatch" end
  api:set_hop_value(8)
  if api:scale_hop(3) ~= 24 then raise "scale_hop mismatch" end

  -- 8. Inert NUL+digit string roundtrip ("\x001")
  const nul_digit = "\x001"
  const echoed = api:echo_text(nul_digit)
  if #echoed ~= 2 or echoed ~= nul_digit then raise "NUL+digit roundtrip mismatch" end

  -- 9. @titan-sync scalar, borrowed-handle return handoff (distinct & duplicate args), and throw cleanup
  const mapper = h.new_int_mapper_callback(function (x: integer): integer return x * 3 end)
  defer mapper:close()
  if api:run_sync(mapper, 14) ~= 42 then raise "sync mapper failed" end

  const picker = h.new_widget_picker_callback(function (a: h.Widget, _: h.Widget): h.Widget return a end)
  defer picker:close()
  if not api:run_sync_pick(picker, w1, w2) then raise "sync borrowed return handoff failed" end
  if not api:run_sync_dup_pick(picker, w1) then raise "sync duplicate borrowed return handoff failed" end

  -- W2-C5: Immediate temporary-handle retirement oracle on throwing & malformed callbacks
  local captured_throw_handle: browser.BrowserHandle? = nil
  const thrower = h.new_widget_thrower_callback(function (a: h.Widget)
    captured_throw_handle = a:raw_handle()
    raise "boom-sync"
  end)
  defer thrower:close()
  if not api:run_sync_throw(thrower, w1) then raise "sync throw should propagate to JS" end
  const leaked_h? = captured_throw_handle
  if leaked_h == nil then raise "thrower callback did not capture handle" end
  must_raise(function () h.Widget.borrow_handle(leaked_h):id() end, "temporary handle must be closed immediately on throw")
  if w1:id() ~= 1 then raise "w1 damaged after sync throw" end

  const malformed_cb = h.new_handle_and_int_callback(function (_a: h.Widget, _n: integer) end)
  defer malformed_cb:close()
  if not api:run_sync_malformed(malformed_cb) then raise "malformed callback ingress must throw" end
  if not api:verify_malformed_retired() then raise "ephemeral handle slot was not retired on malformed callback" end

  -- W2-C5: Required nullable scalar callback receives JS null cleanly (sync & async)
  const opt_num_cb = h.new_opt_num_cb_callback(function (x: float?): string
    if x == nil then return "was-nil" end
    return "num:" .. (x as integer)
  end)
  defer opt_num_cb:close()
  if api:run_sync_opt_num(opt_num_cb, nil) ~= "was-nil" then raise "sync nullable scalar cb failed on null" end
  if api:run_sync_opt_num(opt_num_cb, 7.0) ~= "num:7" then raise "sync nullable scalar cb failed on value" end

  -- 10. Promise<T> resolve & reject
  if api:resolve_later(41) ~= 42 then raise "resolve_later mismatch" end
  must_raise(function () api:reject_later("nope") end, "reject_later")

  -- 11. @titan-async-callback typed scalar, nullable scalar, & borrowed-handle return handoff
  const async_n = h.run_async_cb(function (x: float): float return x + 2.5 end, 4.0)
  if async_n ~= 6.5 then raise "async scalar callback mismatch" end
  const async_nil = h.run_async_opt_num(function (x: float?): string
    if x == nil then return "async-nil" end
    return "async-num"
  end, nil)
  if async_nil ~= "async-nil" then raise "async nullable scalar cb failed on null" end
  const async_ok = h.run_async_pick(function (a: h.Widget, _: h.Widget): h.Widget return a end, w1, w2)
  if not async_ok then raise "async handle pick mismatch" end

  -- 12. W2-C4 nullable & undefined object roots + absent/present/shadowed optional own-data properties
  const nw? = h.null_widget()
  if nw ~= nil then
    nw:close()
    raise "nullable object root should return nil for JS null"
  end
  const uw? = h.undef_widget()
  if uw ~= nil then
    uw:close()
    raise "T | undefined object root with present undefined should return nil"
  end
  if w1:opt_tag() ~= nil then raise "absent optional own property must return nil" end
  const tw = api:make_tagged_widget(11, "gold")
  defer tw:close()
  if tw:opt_tag() ~= "gold" then raise "present optional own property mismatch" end
  const shw = api:make_shadowed_widget(12)
  defer shw:close()
  must_raise(function () shw:opt_tag() end, "prototype-shadowed optional property must raise capability error")

  -- 13. W2-C6 polymorphic & nullable nominal argBrands + optional-only (nullable=false) 3-case oracle!
  if api:accept_widget(w1) ~= 1 then raise "accept_widget(Widget) failed" end
  if api:accept_widget(sw:as_widget()) ~= 7 then raise "accept_widget(SubWidget) failed" end
  if api:accept_opt_widget(nil) ~= -1 then raise "accept_opt_widget(nil) failed" end
  if api:accept_opt_widget(sw:as_widget()) ~= 7 then raise "accept_opt_widget(SubWidget) failed" end
  const alien = api:make_alien()
  defer alien:close()
  const forged = h.Widget.borrow_handle(alien:raw_handle())
  must_raise(function () api:accept_widget(forged) end, "accept_widget must reject Alien brand")
  must_raise(function () api:accept_opt_widget(forged) end, "accept_opt_widget must reject Alien brand")
  -- Direct 3-case test on optional: true, nullable: false (`p?: Widget`) with independent host-call counter
  if api:opt_widget_only(nil) ~= -1 then raise "opt_widget_only omitted failed" end
  if api:get_opt_widget_calls() ~= 1 then raise "opt_widget_only call count after omit != 1" end
  must_raise(function ()
    api:raw_handle():invoke("optWidgetOnly", browser.BrowserValue.is_nil())
  end, "optional-only argBrands must REJECT present raw-wire null")
  if api:get_opt_widget_calls() ~= 1 then raise "rejected present null must NOT invoke host method" end
  if api:opt_widget_only(w1) ~= 1 then raise "opt_widget_only(w1) failed" end
  if api:get_opt_widget_calls() ~= 2 then raise "opt_widget_only call count after Widget != 2" end

  if h.proto_binding(21) ~= 42 then raise "__proto__ custom binding key failed" end

  -- 15. W2-C10 standalone Promise<PlainEl> & Promise<PlainEl | null> (non-nominal prototype wrapper!)
  const pel_p = api:ready_el()
  defer pel_p:close()
  const pel = pel_p:await()
  defer pel:close()
  if pel:label() ~= "el:ready" then raise "standalone Promise<PlainEl> label mismatch" end

  const pms_p = api:maybe_el_some()
  defer pms_p:close()
  const pms? = pms_p:await()
  if pms == nil then raise "standalone Promise<PlainEl | null> expected element" end
  defer pms:close()
  if pms:label() ~= "el:some" then raise "standalone Promise<PlainEl | null> label mismatch" end

  const pmn_p = api:maybe_el_null()
  defer pmn_p:close()
  const pmn? = pmn_p:await()
  if pmn ~= nil then
    pmn:close()
    raise "standalone Promise<PlainEl | null> expected nil"
  end

  io.print("WF3_PASS")
  return 0
end
]])
        local wf3_img = build_browser_app(info, fx, fx.source, "app_wf3", "app-wf3")

        -- =====================================================================
        -- Chromium-only live DOM + [Global=Window] @titan-own Workflow 1 check
        -- =====================================================================
        local dom_live_dts = [[
/** @titan-options */
interface Ctx2DOpts { alpha?: boolean; }
interface CSSStyleDeclaration { cssText: string; }
interface Node {
    insertBefore(node: Node, before: Node | null): Node;
}
interface HTMLElement extends Node {
    readonly style: CSSStyleDeclaration;
    /** @titan-path set style.cssText */
    setCssText(css: string): void;
    readonly tagName: string;
}
interface CanvasRenderingContext2D {
    fillStyle: string;
    fillRect(x: number, y: number, w: number, h: number): void;
}
interface HTMLCanvasElement extends HTMLElement {
    width: TitanInt;
    height: TitanInt;
    /** @titan-rename get_context_2d */
    getContext(id: "2d", opts?: Ctx2DOpts): CanvasRenderingContext2D | null;
}
interface Document extends Node {
    /** @titan-rename create_canvas */
    createElement(tag: "canvas"): HTMLCanvasElement;
    createElement(tag: string): HTMLElement;
}
interface MediaQueryList { readonly matches: boolean; }
interface Window {
    /** @titan-own */
    matchMedia(query: string): MediaQueryList;
}
/** @titan-root globalThis.document */
declare const doc: Document;
/** @titan-root globalThis.window */
declare const win: Window;
]]
        local _, dom_live_titan, dom_live_js = compile_ok("dom_live.d.ts", dom_live_dts)
        files.write(fx.source .. "/dom_live.browser.titan", dom_live_titan)
        files.write(fx.source .. "/dom_live.bindings.mjs", dom_live_js)
        files.write(fx.source .. "/app_dom_live.titan", [[
local io = import "io"
local dom = import "dom_live"

function main(_: {string}): integer
  const d = dom.doc()
  defer d:close()
  const c = d:create_canvas()
  defer c:close()
  c:set_width(32)
  c:set_height(16)
  c:set_css_text("display:block;")
  const ctx? = c:get_context_2d(nil)
  if ctx == nil then raise "get_context_2d returned nil" end
  defer ctx:close()
  ctx:set_fill_style("#00ff00")
  ctx:fill_rect(0.0, 0.0, 32.0, 16.0)

  const div = d:create_element("div")
  defer div:close()
  const inserted = div:insert_before(c:as_node(), nil)
  defer inserted:close()

  const w = dom.win()
  defer w:close()
  const mq = w:match_media("(min-width: 1px)")
  defer mq:close()
  if not mq:matches() then raise "matchMedia failed" end

  io.print("DOM_LIVE_PASS")
  return 0
end
]])
        local dom_live_img = build_browser_app(info, fx, fx.source, "app_dom_live", "app-dom-live")
        -- =====================================================================
        -- Workflow 4 (W2-C7: REAL bare `import * as THREE from "three"` via `--import-map` on Node + Chromium!)
        -- =====================================================================
        local wf4_dts = [[
import * as THREE from "three";
declare namespace THREE {
    const VERSION: TitanInt;
    class Scene {
        constructor(name: string);
        describe(): string;
    }
}
]]
        local _, wf4_titan, wf4_js = compile_ok("three_pkg.d.ts", wf4_dts)
        files.write(fx.source .. "/three_pkg.browser.titan", wf4_titan)
        files.write(fx.source .. "/three_pkg.bindings.mjs", wf4_js)
        files.write(fx.source .. "/mock_three.mjs", [[
export const VERSION = 42;
export class Scene {
    constructor(name) { this._name = name; }
    describe() { return "scene:" + this._name; }
}
]])
        files.write(fx.source .. "/import_map.json", '{"imports":{"three":"./mock_three.mjs"}}\n')
        files.write(fx.source .. "/app_wf4.titan", [[
local io = import "io"
local three = import "three_pkg"

function main(_: {string}): integer
  if three.version() ~= 42 then raise "bare three.VERSION mismatch" end
  const s = three.Scene.new("apollo")
  defer s:close()
  if s:describe() ~= "scene:apollo" then raise "bare three.Scene.describe mismatch" end
  io.print("WF4_PASS")
  return 0
end
]])
        local wf4_img = build_browser_app(info, fx, fx.source, "app_wf4", "app-wf4")

        -- Rootless generated module requiring a custom binding so createGenerated() succeeds and
        -- normalizeBindingsModules specifically hits the requiredCustomBindings guard (W2-C11).
        local _, _, req_only_js = compile_ok("req_only.d.ts", "declare function missingHostFn(): TitanInt;\n")
        files.write(fx.source .. "/req_only.bindings.mjs", req_only_js)

        -- Execute Workflows 1, 2, 3, 4 (--import-map bare "three"), and negative missing-custom check on BOTH Node & Chromium!
        for _, engine in ipairs({ "node", "chromium" }) do
            local r1 = run_with_bindings(info, fx, engine, { fx.source .. "/web_api.bindings.mjs" }, wf1_img)
            assert.is_true(r1.ok, engine .. " WF1 failed:\n" .. r1.output)
            assert.matches("WF1_PASS", r1.output)

            local r2 = run_with_bindings(info, fx, engine, { fx.source .. "/custom_only.mjs" }, wf2_img)
            assert.is_true(r2.ok, engine .. " WF2 failed:\n" .. r2.output)
            assert.matches("WF2_PASS", r2.output)

            local r3 = run_with_bindings(info, fx, engine,
                { fx.source .. "/harness_custom.mjs", fx.source .. "/harness.bindings.mjs" }, wf3_img)
            assert.is_true(r3.ok, engine .. " WF3 failed:\n" .. r3.output)
            assert.matches("WF3_PASS", r3.output)

            -- W2-C7: Bare package import `"three"` resolved via standard `--import-map` on BOTH Node & Chromium!
            local r4 = run_with_bindings(info, fx, engine,
                { fx.source .. "/three_pkg.bindings.mjs" }, wf4_img, fx.source .. "/import_map.json")
            assert.is_true(r4.ok, engine .. " WF4 (--import-map three) failed:\n" .. r4.output)
            assert.matches("WF4_PASS", r4.output)

            -- W2-C11: Sole generated module with unsatisfied requiredCustomBindings MUST fail with specific missing-binding diagnostic!
            local r_neg = run_with_bindings(info, fx, engine, { fx.source .. "/req_only.bindings.mjs" }, wf2_img)
            assert.is_false(r_neg.ok, engine .. " sole generated module missing custom bindings should fail")
            assert.matches("missing or non%-function custom binding 'missingHostFn'", r_neg.output)

            if engine == "chromium" then
                local r_dom = run_with_bindings(info, fx, engine, { fx.source .. "/dom_live.bindings.mjs" }, dom_live_img)
                assert.is_true(r_dom.ok, "chromium DOM_LIVE failed:\n" .. r_dom.output)
                assert.matches("DOM_LIVE_PASS", r_dom.output)
            end
        end
    end)

    it("exposes dts.output_paths_for, dts.parse_origin_tag, and emits rich .d.ts provenance docs with @dts_origin tags", function()
        local p = assert(dts.output_paths_for("gfx/three.d.ts"))
        assert.equal("gfx.three", p.modname)
        assert.equal("gfx/three.browser.titan", p.titan)
        assert.equal("gfx/three.bindings.mjs", p.bindings)
        local p_nojs = assert(dts.output_paths_for("dom.d.ts", { no_js = true }))
        assert.is_nil(p_nojs.bindings)
        assert.is_nil(dts.output_paths_for("../escape.d.ts"))
        assert.is_nil(dts.output_paths_for("titan/dom.d.ts"))
        assert.is_nil(dts.output_paths_for("dom.browser.d.ts"))
        assert.is_nil(dts.output_paths_for("dom.titan"))

        assert.same({ path = "three.d.ts", line = 86, col = 5, end_col = 16 },
            dts.parse_origin_tag("three.d.ts:86:5:16"))
        assert.same({ path = "../shared/dom.d.ts", line = 12, col = 3 },
            dts.parse_origin_tag("../shared/dom.d.ts:12:3"))
        assert.is_nil(dts.parse_origin_tag("/etc/passwd:1:1"))
        assert.is_nil(dts.parse_origin_tag("a\\b.d.ts:1:1"))
        assert.is_nil(dts.parse_origin_tag("a.d.ts:0:1"))
        assert.is_nil(dts.parse_origin_tag("a.d.ts:5:10:4"))

        local src = [[
import * as THREE from "three";
/** @titan-options */
interface Cfg {
    /**
     * Enable shadows.
     * Uses soft PCF filtering.
     */
    shadows?: boolean;
}
interface Vec {
    set(x: number, y: number): void;
}
class Sprite {
    constructor(cfg?: Cfg);
    readonly pos: Vec;
    /**
     * @titan-path call pos.set
     * @titan-rename move_to
     */
    moveTo(x: number, y: number): void;
}
/** @titan-root globalThis.sprite */
declare const mainSprite: Sprite;
/** @titan-root THREE.Scene */
declare const defaultScene: Sprite;
declare const stage: Sprite;
declare function ping(n: TitanInt): TitanInt;
]]
        local _, titan_src = compile_ok("ui/sprite.d.ts", src)
        assert.truthy(titan_src:find("Corresponds to `interface Cfg` from `ui/sprite.d.ts:3`, and encodes an options bag via `@titan-options`.", 1, true))
        assert.truthy(titan_src:find("-- @dts_origin sprite.d.ts:3:11:14", 1, true))
        -- PG-8: options field keeps user summary, user description, provenance sentence, AND @dts_origin!
        assert.truthy(titan_src:find("  --- Enable shadows.\n  -- Uses soft PCF filtering.\n  -- Corresponds to `Cfg#shadows?: boolean` from `ui/sprite.d.ts:8`.\n  -- @dts_origin sprite.d.ts:8:5:12\n", 1, true))
        assert.truthy(titan_src:find("Corresponds to `Sprite#moveTo(x: number, y: number): void` from `ui/sprite.d.ts:20`, and calls `pos.set` via `@titan-path`; renamed via `@titan-rename`.", 1, true))
        assert.truthy(titan_src:find("-- @dts_origin sprite.d.ts:20:5:11", 1, true))
        -- PG-8: explicit @titan-root global, explicit @titan-root import (with member!), and inferred roots.<name> (WITHOUT claiming @titan-root!).
        assert.truthy(titan_src:find("Corresponds to `declare const mainSprite: Sprite` from `ui/sprite.d.ts:23`, and reads root `globalThis.sprite` via `@titan-root`.", 1, true))
        assert.truthy(titan_src:find("Corresponds to `declare const defaultScene: Sprite` from `ui/sprite.d.ts:25`, and reads root `three#Scene` via `@titan-root`.", 1, true))
        assert.truthy(titan_src:find("Corresponds to `declare const stage: Sprite` from `ui/sprite.d.ts:26`, and reads root `roots.stage`.", 1, true))
        assert.is_nil(titan_src:find("reads root `roots.stage` via `@titan-root`", 1, true))
        assert.truthy(titan_src:find("Corresponds to `declare function ping(n: TitanInt): TitanInt` from `ui/sprite.d.ts:27`, and calls custom binding `ping`.", 1, true))
    end)

    it("bounds provenance leaf bytes pre-allocation, shares union/inherited origins, and streams under tight byte budgets (PG-2)", function()
        -- 1. String-literal union with a huge 16 KiB literal + 40 short arms must build ONE shared
        --    bounded origin (NOT 40 x 16 KiB) ahead of the output sink!
        local huge_lit = string.rep("x", 16384)
        local arms = { '"' .. huge_lit .. '"' }
        for i = 1, 40 do arms[#arms + 1] = '"arm_' .. i .. '"' end
        local union_src = "type BigModes = " .. table.concat(arms, " | ") .. ";\n"
        local ures = dts.compile_project({ { path = "modes.d.ts", source = union_src } })
        assert.same({}, ures.diagnostics)
        assert.equal(1, ures.stats.origin_builds)
        assert.is_true(ures.stats.origin_sig_bytes <= 200,
            "expected bounded origin signature bytes, got " .. tostring(ures.stats.origin_sig_bytes))

        -- 2. Flattening 10 base methods across 16 subclasses builds each base method origin ONCE (not 160x).
        local lines = { "interface Base {" }
        for m = 1, 10 do
            lines[#lines + 1] = string.format("  op%d(a: number, b: string): void;", m)
        end
        lines[#lines + 1] = "}"
        for c = 1, 16 do
            lines[#lines + 1] = string.format("interface Sub%d extends Base {}", c)
        end
        local inh_res = dts.compile_project({ { path = "inh.d.ts", source = table.concat(lines, "\n") .. "\n" } })
        assert.same({}, inh_res.diagnostics)
        -- 17 interface wrapper origins + 10 memoized base method origins = 27 total (vs 17 + 170 = 187 unmemoized).
        assert.equal(27, inh_res.stats.origin_builds)

        -- 3. Tight max_output_bytes budget on BOTH the huge-literal union and the inheritance fanout
        --    must fail cleanly via streaming sink without multiplied origin work or retained bytes.
        local tight_union = dts.compile_project(
            { { path = "modes.d.ts", source = union_src } },
            nil,
            { max_output_bytes = 256 }
        )
        assert.is_true(#tight_union.diagnostics > 0)
        assert.equal(1, tight_union.stats.origin_builds)
        assert.is_true(tight_union.stats.origin_sig_bytes <= 200)

        local tight = dts.compile_project(
            { { path = "inh.d.ts", source = table.concat(lines, "\n") .. "\n" } },
            nil,
            { max_output_bytes = 256 }
        )
        assert.is_true(#tight.diagnostics > 0)
        assert.equal(27, tight.stats.origin_builds)
        assert.truthy(tight.diagnostics[1].message:find("maximum size", 1, true)
            or tight.diagnostics[1].message:find("output", 1, true))

        -- 4. Varying long TS owner name (2 KiB vs 16 KiB, renamed to short Titan name) x many
        --    distinct methods/properties/accessors/options/roots/functions must retain O(members)
        --    provenance bytes INDEPENDENT of owner-name length (single budget owner, PG-2)!
        local function build_long_owner_src(owner_len, member_count)
            local owner = "LongOwner_" .. string.rep("A", owner_len)
            local out = {
                "/** @titan-options @titan-rename Opt */",
                "interface " .. owner .. "_Opt {",
                "  /** Option flag. */",
                "  flag?: boolean;",
                "}",
                "/** @titan-rename Short */",
                "declare class " .. owner .. " {",
                "  constructor(opt?: " .. owner .. "_Opt);",
                "  propA: number;",
                "  get tag(): string;",
                "  set tag(v: string);",
            }
            for m = 1, member_count do
                out[#out + 1] = string.format("  op_%d(x: number, y: string): void;", m)
            end
            out[#out + 1] = "}"
            out[#out + 1] = "/** @titan-rename root_obj */"
            out[#out + 1] = "declare const " .. owner .. "_root: " .. owner .. ";"
            out[#out + 1] = "/** @titan-rename custom_fn */"
            out[#out + 1] = "declare function " .. owner .. "_fn(a: " .. owner .. "): " .. owner .. ";"
            return table.concat(out, "\n") .. "\n"
        end

        local small_owner = dts.compile_project({ { path = "nested/dir/long_owner.d.ts", source = build_long_owner_src(2048, 32) } })
        assert.same({}, small_owner.diagnostics)
        local big_owner = dts.compile_project({ { path = "nested/dir/long_owner.d.ts", source = build_long_owner_src(16384, 32) } })
        assert.same({}, big_owner.diagnostics)
        -- Scaling owner length 8x (2 KiB -> 16 KiB) MUST keep retained origin_sig_bytes and origin_via_bytes IDENTICAL!
        assert.equal(small_owner.stats.origin_builds, big_owner.stats.origin_builds)
        assert.equal(small_owner.stats.origin_sig_bytes, big_owner.stats.origin_sig_bytes)
        assert.equal(small_owner.stats.origin_via_bytes, big_owner.stats.origin_via_bytes)
        assert.is_true(big_owner.stats.origin_sig_bytes <= big_owner.stats.origin_builds * 192)
        assert.is_true(big_owner.stats.origin_via_bytes <= big_owner.stats.origin_builds * 160)
        -- Full machine-readable @dts_origin path stays intact and unclipped!
        local big_titan = assert(big_owner.files["nested/dir/long_owner.browser.titan"])
        assert.truthy(big_titan:find("-- @dts_origin long_owner.d.ts:", 1, true))
        -- Scaling distinct member count (32 -> 64) scales linearly with members, never with owner length!
        local more_members = dts.compile_project({ { path = "nested/dir/long_owner.d.ts", source = build_long_owner_src(16384, 64) } })
        assert.same({}, more_members.diagnostics)
        assert.is_true(more_members.stats.origin_sig_bytes <= more_members.stats.origin_builds * 192)
        assert.is_true(more_members.stats.origin_sig_bytes < 16384,
            "64 distinct methods on 16 KiB owner should retain < 16 KiB total sig bytes, got " .. tostring(more_members.stats.origin_sig_bytes))
        -- Under tight max_output_bytes = 256, 16 KiB owner x 64 methods still bounds pre-sink provenance identically and fails cleanly!
        local tight_owner = dts.compile_project(
            { { path = "nested/dir/long_owner.d.ts", source = build_long_owner_src(16384, 64) } },
            nil,
            { max_output_bytes = 256 }
        )
        assert.is_true(#tight_owner.diagnostics > 0)
        assert.equal(more_members.stats.origin_sig_bytes, tight_owner.stats.origin_sig_bytes)
        assert.equal(more_members.stats.origin_via_bytes, tight_owner.stats.origin_via_bytes)

        -- 5. UTF-8 scalar boundary preservation when eliding text in string literals & multi-byte doc prose!
        --    31 ASCII bytes + 4-byte emoji (🚀 = \xF0\x9F\x9A\x80) + CJK (漢字 = 3 bytes each) straddling the 36-byte cap.
        local emoji = "\xF0\x9F\x9A\x80"
        local cjk = "\xE6\xBC\xA2\xE5\xAD\x97"
        local utf8_lit_a = string.rep("a", 31) .. emoji .. "tail_after_emoji"
        local utf8_lit_b = string.rep("b", 27) .. emoji .. cjk .. "more_tail"
        local utf8_lit_c = string.rep("c", 28) .. cjk .. emoji .. "more"
        local utf8_src = 'type Utf8Modes = "' .. utf8_lit_a .. '" | "' .. utf8_lit_b .. '" | "' .. utf8_lit_c .. '" | "ok";\n'
            .. 'declare function check_mode(m: Utf8Modes): void;\n'
        local utf8_res = dts.compile_project({ { path = "utf8_bound.d.ts", source = utf8_src } })
        assert.same({}, utf8_res.diagnostics)
        local utf8_titan = assert(utf8_res.files["utf8_bound.browser.titan"])
        -- Lua 5.5 utf8.len returns nil + err_pos if ANY byte sequence is malformed UTF-8!
        local valid_len, bad_pos = utf8.len(utf8_titan)
        assert.is_number(valid_len, "generated .browser.titan contained invalid UTF-8 at byte " .. tostring(bad_pos))
        -- 31-ASCII + emoji clips cleanly BEFORE the emoji (leaving 31 'a's + ..."),
        -- 27-ASCII + emoji retains the intact 4-byte emoji before ...",
        -- and 28-ASCII + CJK retains the intact first 3-byte CJK scalar before ..."!
        assert.truthy(utf8_titan:find('"' .. string.rep("a", 31) .. '..."', 1, true))
        assert.truthy(utf8_titan:find('"' .. string.rep("b", 27) .. emoji .. '..."', 1, true))
        assert.truthy(utf8_titan:find('"' .. string.rep("c", 28) .. "\xE6\xBC\xA2" .. '..."', 1, true))
    end)
end)

describe("dts planner, lowering diagnostics, and full-matrix Titan/JS emission coverage", function()
    local emit_js = require "titan-compiler.dts.emit_js"
    local emit_titan = require "titan-compiler.dts.emit_titan"

    it("validates output_paths_for, plan_project, compile_project inputs, collisions, and byte budgets", function()
        local bad_paths = { "", "a\0b.d.ts", "a\\b.d.ts", "/abs.d.ts", "dir//a.d.ts", "dir/.d.ts", "foo.browser.d.ts", "123bad.d.ts", "titan.d.ts" }
        for _, bp in ipairs(bad_paths) do
            local info, err = dts.output_paths_for(bp)
            assert.is_nil(info, "expected rejection for " .. bp)
            assert.is_string(err)
        end

        local p_bad = dts.plan_project("not-a-table")
        assert.is_true(#p_bad.diagnostics > 0)
        local p_bad_entry = dts.plan_project({ "not-a-table" }, nil, { combined_bindings = "/bad/path.mjs" })
        assert.is_true(#p_bad_entry.diagnostics >= 2)

        -- Folder-main collision with existing flat Titan file and existing directory contributor
        local p_fold = dts.plan_project(
            { { path = "sub/sub.d.ts", source = "declare function f(): void;" } },
            {
                ["sub.titan"] = "user",
                ["sub/helper.titan"] = "user",
            },
            { combined_bindings = "gen/all.bindings.mjs" }
        )
        local p_fold_msg = format_diags(p_fold.diagnostics)
        assert.truthy(p_fold_msg:find("folder", 1, true), p_fold_msg)

        local c_bad1 = dts.compile_project("not-a-table")
        assert.is_true(#c_bad1.diagnostics > 0)
        local c_bad2 = dts.compile_project({
            "not-a-table",
            { path = "nonstr.d.ts", source = 42 },
            { path = "big.d.ts", source = string.rep(" ", 128) },
        }, nil, { max_file_bytes = 64 })
        local c_bad2_msg = format_diags(c_bad2.diagnostics)
        assert.truthy(c_bad2_msg:find("must be a table", 1, true))
        assert.truthy(c_bad2_msg:find("must be a string", 1, true))
        assert.truthy(c_bad2_msg:find("exceeds maximum size", 1, true))

        local c_proj_cap = dts.compile_project({
            { path = "a.d.ts", source = "declare function a(): void;" },
            { path = "b.d.ts", source = "declare function b(): void;" },
        }, nil, { max_project_bytes = 40 })
        assert.truthy(format_diags(c_proj_cap.diagnostics):find("aggregate .d.ts project size", 1, true))

        -- Combined bindings budget overflow
        local c_comb = dts.compile_project({
            { path = "a.d.ts", source = "declare function a(): void;" },
            { path = "b.d.ts", source = "declare function b(): void;" },
        }, nil, { combined_bindings = "all.bindings.mjs", max_output_bytes = 1200 })
        assert.is_true(#c_comb.diagnostics > 0)

        -- Output sink direct edge cases (single-stream finish, remaining, escape overflow)
        local sink = dts.new_output_sink(10)
        local tx = sink:begin_file()
        assert.equal(10, tx:remaining())
        local s1 = tx:stream()
        assert.is_true(s1:write("abc"))
        assert.is_false(s1:write_escaped(string.rep('"', 8), emit_js.js_string_len, emit_js.js_string))
        assert.is_nil(tx:finish(s1))

        local sink2 = dts.new_output_sink(64)
        local tx2 = sink2:begin_file()
        local s2 = tx2:stream()
        assert.is_true(s2:write("ok"))
        assert.equal("ok", tx2:finish(s2))
    end)

    it("diagnoses malformed @titan-* annotations, invalid roots/paths/signals, and unsupported return/param types", function()
        local cases = {
            { "/** @titan-rename */\ndeclare function f(): void;", "@titan-rename" },
            { "/** @titan-rename a b */\ndeclare function f(): void;", "@titan-rename" },
            { "/** @titan-sync */\ndeclare function f(): void;", "@titan-sync" },
            { "/** @titan-sync extra */\ntype Cb = (x: number) => void;", "@titan-sync" },
            { "/** @titan-async-callback */\ninterface Foo { x: number; }", "@titan-async-callback" },
            { "/** @titan-async-callback extra */\ntype Cb = (x: number) => void;", "@titan-async-callback" },
            { "/** @titan-retained */\ninterface Foo { x: number; }", "@titan-retained" },
            { "/** @titan-retained extra */\ndeclare function f(): Promise<void>;", "@titan-retained" },
            { "/** @titan-signal */\ninterface Foo { x: number; }", "@titan-signal" },
            { "/** @titan-signal a b c */\ndeclare function f(a: number): Promise<void>;", "@titan-signal" },
            { "/** @titan-signal a __proto__ */\ndeclare function f(a: number): Promise<void>;", "forbidden" },
            { "/** @titan-root */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "@titan-root" },
            { "/** @titan-root .bad */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "dot placement" },
            { "/** @titan-root a!b */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "plain ASCII identifier" },
            { "/** @titan-root globalThis.a.b.c.d.e.f.g.h.i.j */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "exceeds maximum depth" },
            { "/** @titan-root globalThis */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "globalThis" },
            { "/** @titan-root roots */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "requires a property segment" },
            { "/** @titan-root UnknownHead.x */\ndeclare const r: Foo;\ninterface Foo { x(): void; }", "must be 'roots'" },
            { "declare class Foo { /** @titan-path call a.b */ constructor(); }", "@titan-path" },
            { "declare function f(): Promise<string> | null;", "nullable Promise" },
            { "/** @titan-options */ interface Opts { a?: number; }\ndeclare function f(): Opts;", "outbound-only" },
            { "/** @titan-sync */ type Cb = () => void;\ndeclare function f(): Cb;", "callback" },
            { "type RestCb = (...xs: number[]) => void;\ndeclare function f(/** @titan-sync */ cb: RestCb): void;", "rest parameter" },
            { "interface Foo { m(x: number, this: Foo): void; }", "'this' parameter" },
            { "declare enum EmptyEnum {}", "no members" },
            { "declare enum CompEnum { A = 1 << 2 }", "computed" },
        }
        for idx, tc in ipairs(cases) do
            local _, msg = compile_err("diag_" .. tostring(idx) .. ".d.ts", tc[1])
            assert.truthy(msg:find(tc[2], 1, true),
                "case " .. tostring(idx) .. " expected '" .. tc[2] .. "' in:\n" .. msg)
        end
    end)

    it("escapes all JS/Titan special characters and emits full callback/options/import/policy matrices", function()
        -- Cover every escape branch in emit_js.js_string / js_string_len / js_comment_line / emit_titan.titan_string
        local tricky = '\\"\n\r\t\b\f<>/\xE2\x80\xA8\xE2\x80\xA9\x01\x7f\0ok'
        local js_s = emit_js.js_string(tricky)
        assert.equal(emit_js.js_string_len(tricky), #js_s)
        assert.truthy(js_s:find("\\u003c", 1, true))
        assert.truthy(js_s:find("\\u2028", 1, true))
        assert.truthy(js_s:find("\\u2029", 1, true))
        assert.truthy(js_s:find("\\u0001", 1, true))
        local js_c = emit_js.js_comment_line("a\nb\rc<d>e\xE2\x80\xA8\xE2\x80\xA9\0")
        assert.equal(emit_js.js_comment_line_len("a\nb\rc<d>e\xE2\x80\xA8\xE2\x80\xA9\0"), #js_c)
        local ti_s = emit_titan.titan_string(tricky)
        assert.equal(emit_titan.titan_string_len(tricky), #ti_s)

        -- Rich .d.ts exercising options (empty + bigint/int/bool/float/string/bytes/nested/wrapper/optional),
        -- import * as Lib constructors/prototypes/target/dotted fn, construct policies, awaitPolicy,
        -- createOwn/accessor/signalProp, and full sync + async callback parameter/return matrices.
        local full_src = [[
import * as Lib from "my-lib";

/** @titan-options */
interface EmptyOpts {}

/** @titan-options */
interface InnerOpts {
    tag?: string;
}

/** @titan-options */
interface FullOpts {
    flag: boolean;
    count: TitanInt;
    big: bigint;
    ratio: number;
    label: string;
    raw: Uint8Array;
    nested?: InnerOpts;
    item?: Widget;
    abortCtrl?: AbortSignal;
}

type Mode = "fast" | "slow";

/**
 * Rich widget wrapper.
 * Second paragraph with CRLF-safe prose.
 */
/** @titan-root Lib.Widget */
declare class Widget {
    /**
     * Construct widget with options.
     * @param opts configuration bag
     */
    constructor(opts: FullOpts, empty: EmptyOpts);
    /** @titan-own @titan-accessor */
    value: number;
    /** @titan-own */
    extra: string;
    /** @titan-signal opts abortCtrl */
    load(opts: FullOpts, mode?: Mode): Promise<Widget>;
    /** @titan-caps await */
    readonly ready: Promise<Widget>;
    getOptMode(): Mode | null;
    /** @titan-opaque */
    getOptOpaque(): unknown | null;
    midOpt(a: number, b?: string, c?: TitanInt): void;
    /**
     * Full sync callback matrix.
     * @param cb callback invoked synchronously
     * @returns result value
     */
    onAllSync(
        /** @titan-sync */
        cb: (
            b: boolean, ob: boolean | null,
            i: TitanInt, oi: TitanInt | null,
            n: number, on: number | null,
            s: string, os: string | null,
            u: Uint8Array, ou: Uint8Array | null,
            w: Widget, ow: Widget | null,
            m: Mode, om: Mode | null
        ) => Widget | null
    ): void;
    onRetInt(/** @titan-sync */ cb: () => TitanInt | null): void;
}

/** @titan-root Lib.Sub.engine */
declare const subEngine: Widget;

declare function runAsyncAll(
    /** @titan-async-callback */
    cb: (w: Widget | null, m: Mode | null, i: TitanInt | null, b: boolean | null) => string | null
): Promise<void>;
]]
        local res, titan_src, js_src = compile_ok("full_matrix.d.ts", full_src)
        assert.truthy(titan_src:find("EmptyOpts:to_browser_options", 1, true))
        assert.truthy(titan_src:find("__dts_bag:set_integer(", 1, true))
        assert.truthy(titan_src:find("expect_opt_boolean", 1, true))
        assert.truthy(titan_src:find("expect_opt_handle", 1, true))
        assert.truthy(titan_src:find("expect_opt_string", 1, true))
        assert.truthy(js_src:find("signalProp:", 1, true))
        assert.truthy(js_src:find("createOwn: true", 1, true))
        assert.truthy(js_src:find("accessor: true", 1, true))
        assert.truthy(js_src:find("__dts_resolveImport", 1, true))
        assert.truthy(js_src:find("awaitPolicy:", 1, true))
        assert.is_table(res.bindings)
    end)

    it("validates remaining annotation conflicts, unsupported TS types, options/member rules, and enum/this types", function()
        -- Valid numeric enum, string enum, `this` return type, and Uint8Array/Function handle forms
        local valid_src = [[
declare enum NumKind { Zero = 0, One = 1 }
declare enum StrKind { A = "a", B = "b" }
declare class Chain {
    setKind(n: NumKind, s: StrKind): this;
    getNum(): NumKind;
    getStr(): StrKind;
    /** @titan-caps bufferRead */
    getBuf(): Uint8Array;
}
]]
        local _, valid_ti = compile_ok("valid_enums_this.d.ts", valid_src)
        assert.truthy(valid_ti:find("function Chain:set_kind", 1, true))

        local diag_cases = {
            -- Annotation duplicates, arguments, placements, and conflicts
            { "/** @titan-signal a\n * @titan-signal b */\ndeclare function f(a: number): Promise<void>;", "duplicate @titan-signal" },
            { "/** @titan-caps */\ndeclare function f(): void;", "@titan-caps requires" },
            { "/** @titan-param-caps x nope */\ndeclare function f(x: number): void;", "unknown or disallowed capability" },
            { "/** @titan-opaque extra */\ndeclare function f(): unknown;", "@titan-opaque takes no arguments" },
            { "/** @titan-accepts-opaque extra */\ndeclare function f(x: unknown): void;", "@titan-accepts-opaque takes no arguments" },
            { "/** @titan-callable-return extra */\ndeclare function f(): unknown;", "@titan-callable-return takes no arguments" },
            { "/** @titan-own */\ndeclare function f(): void;", "@titan-own is only valid" },
            { "declare class C { /** @titan-own extra */ x: number; }", "@titan-own takes no arguments" },
            { "/** @titan-accessor */\ndeclare function f(): void;", "@titan-accessor is only valid" },
            { "declare class C { /** @titan-accessor extra */ x: number; }", "@titan-accessor takes no arguments" },
            { "/** @titan-nominal */\ndeclare class C {}", "@titan-nominal is only valid" },
            { "/** @titan-nominal extra */\ninterface C { x(): void; }", "@titan-nominal takes no arguments" },
            { "/** @titan-options */\ndeclare class C {}", "@titan-options is only valid" },
            { "/** @titan-options extra */\ninterface C { x?: number; }", "@titan-options takes no arguments" },
            { "declare class C { /** @titan-path get a.b\n * @titan-path get a.c */ m(): number; }", "duplicate @titan-path" },
            { "declare class C { /** @titan-path get a.b.c */ m(): number; }", "exact 1-hop path" },
            { "declare class C { /** @titan-path get __proto__.x */ m(): number; }", "forbidden property name" },
            { "/** @titan-root globalThis.a */\ndeclare function f(): void;", "@titan-root is only valid" },
            { "/** @titan-root globalThis.a\n * @titan-root globalThis.b */\ndeclare const r: C;\ninterface C { x(): void; }", "duplicate @titan-root" },
            { "/** @titan-binding k */\ninterface C { x(): void; }", "@titan-binding is only valid" },
            { "/** @titan-binding a\n * @titan-binding b */\ndeclare function f(): void;", "duplicate @titan-binding" },
            { "/** @titan-binding */\ndeclare function f(): void;", "@titan-binding requires" },
            { "/** @titan-module my-pkg */\ninterface C { x(): void; }", "@titan-module is only valid" },
            { "/** @titan-module a\n * @titan-module b */\ndeclare namespace NS { function f(): void; }", "duplicate @titan-module" },
            { "/** @titan-nominal @titan-options */\ninterface C { x?: number; }", "cannot be combined" },
            { "/** @titan-sync @titan-async-callback */\ntype Cb = () => void;\ndeclare function f(cb: Cb): void;", "cannot be combined" },
            -- Unsupported TS types & callback rules
            { "declare function f(): this;", "'this' type is only valid" },
            { "declare function f(x: symbol): void;", "not supported without" },
            { "declare function f(x: TitanInt<number>): void;", "TitanInt does not accept" },
            { "declare function f(): Promise<number, string>;", "Promise<T> requires exactly 1" },
            { "interface Box<T> { x(): void; }\ndeclare function f(x: Box<number>): void;", "generic type instantiation" },
            { 'declare enum Mix { A = 1, B = "b" }\ndeclare function f(x: Mix): void;', "mixed string/numeric enum" },
            { "declare const Val: number;\ndeclare function f(x: Val): void;", "unknown type" },
            { "declare function f(x: readonly number[]): void;", "'readonly T[]' is not supported" },
            { "interface A { x: number; }\ndeclare function f(x: A['x']): void;", "indexed access type" },
            { "interface A { a(): void; } interface B { b(): void; }\ndeclare function f(x: A & B): void;", "intersection type" },
            { "declare function f(x: { a: number }): void;", "inline object type literal" },
            { "declare function f(x: unknown): x is string;", "type predicate" },
            { "declare function f(/** @titan-sync */ cb: <T>(x: T) => void): void;", "generic callback" },
            { "declare function f(/** @titan-sync */ cb: new () => void): void;", "constructor function type" },
            { "declare function f(/** @titan-sync */ cb: (this: unknown, x: number) => void): void;", "'this' parameter in callback" },
            { "declare function f(/** @titan-sync */ cb: (x) => void): void;", "explicit type annotation" },
            { "declare function f(/** @titan-sync */ cb: (x?: number, y: number) => void): void;", "cannot follow an optional" },
            { "declare function f(/** @titan-sync */ cb: () => number | undefined): void;", "callback return type cannot include 'undefined'" },
            -- Params & options interface rules
            { "/** @titan-param-caps x bufferRead */\ndeclare function f(x: number): void;", "requires a browser handle type" },
            { "/** @titan-param-caps x bufferRead */\ndeclare function f(x: Uint8Array | null): void;", "required, non-nullable handle" },
            { "/** @titan-param-caps missing bufferRead */\ndeclare function f(x: number): void;", "references unknown parameter" },
            { "/** @titan-signal missing */\ndeclare function f(x: number): Promise<void>;", "references unknown parameter" },
            { "/** @titan-signal x */\ndeclare function f(x: number): Promise<void>;", "must be an options bag" },
            { "/** @titan-options */\ninterface BadOpt { run(): void; }", "can only contain non-static property fields" },
            { "/** @titan-options */\ninterface BadOpt { __proto__?: number; }", "forbidden" },
            { "/** @titan-options */\ninterface BadOpt { a?; }", "explicit type annotation" },
            { "/** @titan-options */\ninterface CycA { b?: CycB; }\n/** @titan-options */\ninterface CycB { a?: CycA; }", "circular nesting" },
            -- Wrapper member rules
            { "declare class Sub { x: number; }\ndeclare class C { sub: Sub; /** @titan-path get sub.x */ static g(): number; }", "not supported on static" },
            { "declare class C { sub: number; /** @titan-path get sub.x */ g(): number; }", "must resolve to a non-nullable wrapper" },
            { "declare class Sub { x: number; }\ndeclare class C { sub: Sub; /** @titan-path get sub.missing */ g(): number; }", "not found" },
            { "declare class Sub { x: number; }\ndeclare class C { sub: Sub; /** @titan-path get sub.x */ g(a: number): number; }", "must take 0 parameters" },
            { "declare class Sub { readonly x: number; }\ndeclare class C { sub: Sub; /** @titan-path set sub.x */ s(v: number): void; }", "readonly property" },
            { "declare class Sub { x: number; }\ndeclare class C { sub: Sub; /** @titan-path set sub.x */ s(v: number): number; }", "must return void" },
            { "declare class Sub { run(): void; }\ndeclare class C { sub: Sub; /** @titan-path call sub.run */ prop: number; }", "only valid on methods" },
            { "declare class C { untyped; }", "explicit type annotation" },
            { "declare class C { readonly p: Promise<number>; }", "requires /** @titan-caps await */" },
            { "declare class C { /** @titan-caps await */ p: Promise<number>; }", "mutable Promise property" },
            { "declare class C { get g(); }", "explicit return type" },
            { "declare class C { get p(): Promise<number>; }", "requires /** @titan-caps await */" },
            { "declare class C { set s(v); }", "explicit type annotation" },
            { "declare class C { set s(v: number | undefined); }", "includes 'undefined'" },
            { "declare class C { gen<T>(x: T): T; }", "generic method" },
            { "declare class C { /** @titan-retained */ syncM(): number; }", "Promise-returning" },
        }
        for idx, tc in ipairs(diag_cases) do
            local _, msg = compile_err("lower_diag_" .. tostring(idx) .. ".d.ts", tc[1])
            assert.truthy(msg:find(tc[2], 1, true),
                "lower_diag_" .. tostring(idx) .. " expected '" .. tc[2] .. "' in:\n" .. msg)
        end
    end)
end)

end
