local assert = require "luassert"
local lfs = require "lfs"
local dts = require "titan-compiler.dts"
local naming = require "titan-compiler.dts.naming"
local paths = require "titan-compiler.path"
local platform = require "titan-compiler.platform"
local process = require "titan-compiler.process"
local installed_prefix = require "spec.support.installed_prefix"
local toolchain = require "spec.support.browser_toolchain"
local temporary = require "spec.support.temporary"
local files = require "spec.fixtures.target_selection.support"

local REPO = toolchain.repository
local PREFIX = installed_prefix.active()
local LUA_EXE = PREFIX .. "/bin/lua" .. (platform.windows and ".exe" or "")

local function format_diags(diags)
    local out = {}
    for i = 1, #diags do
        out[i] = dts.format_diagnostic(diags[i])
    end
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
    local root = temporary.name()
    assert(os.remove(root))
    files.mkdir(root)
    temp_dirs[#temp_dirs + 1] = root
    return root
end

local function cleanup_all()
    if active_fixture then
        active_fixture:close()
        active_fixture = nil
    end
    for i = #temp_dirs, 1, -1 do
        files.remove(temp_dirs[i])
        temp_dirs[i] = nil
    end
end

local function run_dts_gen(cwd, args, env_extra)
    local init = string.format("package.path=%q..package.path;",
        REPO .. "/?.lua;" .. REPO .. "/?/init.lua;")
    local argv = { LUA_EXE, "-E", "-e", init, REPO .. "/scripts/titan-dts-gen" }
    for _, a in ipairs(args) do argv[#argv + 1] = a end
    local env = {
        TITAN_ROOT = PREFIX,
        TERM = "dumb",
        PATH = PREFIX .. "/bin" .. (platform.windows and ";" or ":") .. (os.getenv("PATH") or ""),
    }
    for k, v in pairs(env_extra or {}) do env[k] = v end
    local res = process.capture(argv, { cwd = cwd, env = env })
    res.output = (res.output or res.diagnostic or ""):gsub("\r\n", "\n")
    return res
end

local function run_node_esm(info, cwd, script_name, script_source)
    local script_path = paths.join(cwd, script_name)
    files.write(script_path, script_source)
    local res = process.capture({ info.node.path, script_path }, { cwd = cwd })
    res.output = (res.output or res.diagnostic or ""):gsub("\r\n", "\n")
    return res
end

local function lint_browser_sources(sources_map, module_names)
    local fx = files.new()
    active_fixture = fx
    for rel, content in pairs(sources_map) do
        files.write(fx.source .. "/" .. rel, content)
    end
    local argv = { "--lint", "--lint-enable=all", "--lint-deny=warnings", "--lint-deny=hints", "-T", "browser" }
    for _, m in ipairs(module_names) do argv[#argv + 1] = m end
    local res = fx:compile(argv, {
        TITAN_EXTRA_CPPFLAGS = "",
        TITAN_EXTRA_CFLAGS = "",
        TITAN_EXTRA_LDFLAGS = "",
        TITAN_PATH_0_6 = "",
    }, true)
    assert.is_true(res.ok, "titanc --lint failed:\n" .. res.output)
    assert.equal("", res.output, "expected 0 warnings and 0 hints, got:\n" .. res.output)
    fx:close()
    active_fixture = nil
end

local function build_browser_app(info, fx, tree, module_name, image_name)
    local output = fx.output .. "/images"
    files.mkdir(output)
    local init = string.format("package.path=%q..package.path; ",
        fx.frontend .. "/?.lua;" .. fx.frontend .. "/?/init.lua;") ..
        fx.collector:init_code() ..
        ";require('titan-compiler.driver').browser_link_options={purpose='program'};"
    local image = output .. "/" .. image_name .. ".mjs"
    local argv = { info.lua, "-E", "-e", init, fx.frontend .. "/titanc",
        "-q", "--target", "browser", "--incremental",
        "--tree", tree, "--output", output, "--exe", image, module_name }
    local result = fx:run(argv, {
        TITAN_EXTRA_CPPFLAGS = "", TITAN_EXTRA_CFLAGS = "",
        TITAN_EXTRA_LDFLAGS = "", TITAN_PATH_0_6 = "",
    })
    fx.collector:collect()
    assert.is_true(result.ok, "browser build failed for " .. module_name .. ":\n" .. result.output)
    toolchain.check_imports(image, { "entry" })
    return "out/images/" .. image_name .. ".mjs"
end

local function run_with_bindings(info, fx, engine, bindings_files, image_rel)
    local argv = toolchain.runner(info, "--engine", engine,
        "--timeout", "120000", "--grace", "1500", "--root", fx.root)
    for _, bf in ipairs(bindings_files) do
        argv[#argv + 1] = "--bindings"
        argv[#argv + 1] = bf
    end
    argv[#argv + 1] = image_rel
    return fx:run(argv, {
        TITAN_NODE = info.node.path,
        TITAN_CHROME = info.chrome and info.chrome.path or "",
        TITAN_EXTRA_CFLAGS = "",
        TITAN_EXTRA_LDFLAGS = "",
    })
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

        -- Manifest schema checks in JS
        assert.matches('nominal:%s*"DerivedNom"', js_src)
        -- DerivedNom flattens BaseNom's ping & id into DerivedNom's nominal brand!
        assert.matches("ping", js_src)
        -- Window.matchMedia uses own: true on Window.prototype (never target: window)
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

        -- 3. Innocuous `import * as Object from "./mock_obj.mjs"` must NOT shadow JS intrinsics!
        local _, _, obj_js = compile_ok("obj_alias.d.ts", [[
import * as Object from "./mock_obj.mjs";
declare namespace Object {
    const VERSION: TitanInt;
    class Widget {
        constructor();
        ping(): void;
    }
}
]])
        files.write(paths.join(dir, "mock_obj.mjs"), [[
export const VERSION = 7;
export class Widget { ping() {} }
]])
        files.write(paths.join(dir, "dom.bindings.mjs"), dom_js)
        files.write(paths.join(dir, "nom.bindings.mjs"), nom_js)
        files.write(paths.join(dir, "obj_alias.bindings.mjs"), obj_js)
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
}
/** @titan-nominal */
interface SubWidget extends Widget {
    tag: string;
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
/** @titan-nominal */
interface HopTarget {
    value: TitanInt;
    scale(factor: TitanInt): TitanInt;
}
/** @titan-nominal */
interface Harness {
    readonly hop: HopTarget;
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
    makeWidget(id: TitanInt): Widget;
    makeSubWidget(id: TitanInt, tag: string): SubWidget;
    resolveLater(x: TitanInt): Promise<TitanInt>;
    rejectLater(msg: string): Promise<TitanInt>;
}
declare function getHarness(): Harness;
/** @titan-root globalThis.__w2_dts_state.rootWidget */
declare const ROOT_WIDGET: Widget;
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
const state = {
    scalarReads: 0,
    liveVar: 10,
    rootWidget,
    bytesConst: buf,
    get scalarConst() {
        state.scalarReads += 1;
        return 777;
    },
};
globalThis.__w2_dts_state = state;

const hop = { value: 5, scale(f) { return this.value * f; } };
const harness = {
    hop,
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
    makeWidget(id) { return { id, label: "w" + id }; },
    makeSubWidget(id, tag) { return { id, label: "s" + id, tag }; },
    resolveLater(x) { return Promise.resolve(x + 1); },
    rejectLater(msg) { return Promise.reject(new Error(msg)); },
};

export default function createCustom(_host) {
    return {
        getHarness() { return harness; },
        getScalarReads() { return state.scalarReads; },
        mutateLiveState() {
            buf[0] = 90; // 'Z'
            state.liveVar = 25;
        },
        async runAsyncCb(cbView, x) {
            try {
                await new Promise(r => setTimeout(r, 0));
                return await cbView.call(x);
            } finally {
                cbView.release();
            }
        },
        async runAsyncPick(cbView, a, b) {
            try {
                await new Promise(r => setTimeout(r, 0));
                const picked = await cbView.call(a, b);
                return picked === a;
            } finally {
                cbView.release();
            }
        },
    };
}
]])
        files.write(fx.source .. "/app_wf3.titan", [[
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

  const thrower = h.new_widget_thrower_callback(function (_: h.Widget) raise "boom-sync" end)
  defer thrower:close()
  if not api:run_sync_throw(thrower, w1) then raise "sync throw should propagate to JS" end
  -- Instance remains healthy after throw cleanup
  if w1:id() ~= 1 then raise "w1 damaged after sync throw" end

  -- 10. Promise<T> resolve & reject
  if api:resolve_later(41) ~= 42 then raise "resolve_later mismatch" end
  must_raise(function () api:reject_later("nope") end, "reject_later")

  -- 11. @titan-async-callback typed scalar roundtrip & borrowed-handle return handoff
  const async_n = h.run_async_cb(function (x: float): float return x + 2.5 end, 4.0)
  if async_n ~= 6.5 then raise "async scalar callback mismatch" end
  const async_ok = h.run_async_pick(function (a: h.Widget, _: h.Widget): h.Widget return a end, w1, w2)
  if not async_ok then raise "async handle pick mismatch" end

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

        -- Execute Workflows 1, 2, 3, and negative sole-generated missing-custom check on BOTH Node & Chromium!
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

            -- Sole generated module with unsatisfied requiredCustomBindings MUST fail cleanly!
            local r_neg = run_with_bindings(info, fx, engine, { fx.source .. "/harness.bindings.mjs" }, wf3_img)
            assert.is_false(r_neg.ok, engine .. " sole generated module missing custom bindings should fail")

            if engine == "chromium" then
                local r_dom = run_with_bindings(info, fx, engine, { fx.source .. "/dom_live.bindings.mjs" }, dom_live_img)
                assert.is_true(r_dom.ok, "chromium DOM_LIVE failed:\n" .. r_dom.output)
                assert.matches("DOM_LIVE_PASS", r_dom.output)
            end
        end
    end)
end)
