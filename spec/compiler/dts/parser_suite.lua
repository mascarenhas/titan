-- Standalone pure-Lua port of spec/dts_parser_spec.lua (22 tests; zero Busted, zero legacy compiler).
return function(H, env)
local assert = H.assert
local describe, it, after_each, pending = env.describe, env.it, env.after_each, env.pending
local dts = require "titan-compiler.dts"
local parser = require "titan-compiler.dts.parser"
local jsdoc = require "titan-compiler.dts.jsdoc"
local naming = require "titan-compiler.dts.naming"

local function format_diags(diags)
    local out = {}
    for i = 1, #diags do
        out[i] = dts.format_diagnostic(diags[i])
    end
    return table.concat(out, "\n")
end

local function parse_ok(source, filename)
    local ast = dts.parse_file(filename or "test.d.ts", source)
    assert.is_table(ast)
    assert.equal(0, #ast.diagnostics, "unexpected diagnostics:\n" .. format_diags(ast.diagnostics))
    return ast
end

local function parse_err(source, filename)
    local ast = dts.parse_file(filename or "test.d.ts", source)
    assert.is_table(ast)
    assert.is_true(#ast.diagnostics > 0, "expected at least one diagnostic")
    return ast, format_diags(ast.diagnostics)
end

local function find_decl(ast, tag, name)
    for _, decl in ipairs(ast.decls) do
        if decl.tag == tag and (name == nil or decl.name == name) then
            return decl
        end
    end
    return nil
end

local function assert_linear_scaling(label, sizes, run_size)
    local baseline_n = sizes[1]
    local baseline_lex, baseline_parse
    for idx, n in ipairs(sizes) do
        local t0 = os.clock()
        local lex_steps, parse_steps = run_size(n)
        local dt = os.clock() - t0
        assert.is_true(lex_steps and lex_steps > 0, label .. ": expected positive lex_steps at N=" .. tostring(n))
        assert.is_true(parse_steps and parse_steps >= 0, label .. ": expected non-negative parse_steps at N=" .. tostring(n))
        assert.is_true(dt < 3.0, string.format("%s: elapsed %.3fs exceeded 3.0s at N=%d", label, dt, n))
        if idx == 1 then
            baseline_lex = lex_steps
            baseline_parse = parse_steps
        else
            local k = n / baseline_n
            local lex_limit = baseline_lex * k * 1.25 + 64
            assert.is_true(lex_steps <= lex_limit,
                string.format("%s: non-linear lex_steps at N=%d (k=%.1f): got %d, base=%d, limit=%.1f",
                    label, n, k, lex_steps, baseline_lex, lex_limit))
            if baseline_parse > 0 then
                local parse_limit = baseline_parse * k * 1.25 + 64
                assert.is_true(parse_steps <= parse_limit,
                    string.format("%s: non-linear parse_steps at N=%d (k=%.1f): got %d, base=%d, limit=%.1f",
                        label, n, k, parse_steps, baseline_parse, parse_limit))
            end
        end
    end
end

describe("dts ambient TypeScript parser syntax coverage", function()
    it("parses full ambient top-level declarations, modifiers, and member kinds", function()
        local src = [[
import * as THREE from "three";
import type { Foo, Bar as Baz } from "pkg-a";
import DefaultThing from "pkg-b";
import "side-effect";

/**
 * Primary canvas interface.
 * Extra details here.
 * @titan-caps domObserve
 */
export interface CanvasLike<T extends Node = HTMLElement> extends EventTarget, Drawable {
    readonly width: TitanInt;
    "data-id"?: string;
    'on-click'(): void;
    get title(): string;
    set title(v: string);
    (x: number): boolean;
    new (w: number, h?: number): CanvasLike<T>;
    readonly [key: string]: number;
    draw(this: CanvasLike<T>, x: number, ...rest: number[]): void;
}

export declare abstract class Widget extends Base implements Clickable, Focusable {
    public static readonly version: string;
    protected secret: number;
    private internal(): void;
    abstract override render(dt: number): void;
    constructor(name: string, flags?: TitanInt);
}

declare namespace A.B {
    const FLAG: TitanInt;
    function helper(a: string): boolean;
}

declare module "custom-mod" {
    export function init(): void;
}

declare function topFn(x: number, y?: string): Promise<boolean>;
declare const ROOT: CanvasLike<HTMLElement>;
declare let mutableVal: number;
declare var legacyVar: string;

export const enum Mode {
    Fast = 0,
    Accurate = 1,
    Label = "auto",
    AutoNext,
}

enum PlainEnum {
    Neg = -1,
    Hex = 0x10,
}

declare global {
    interface Window {
        customFlag: boolean;
    }
}

export { CanvasLike, Widget as UiWidget };
export * from "pkg-a";
export default Widget;
]]
        local ast = parse_ok(src, "ambient.d.ts")
        assert.equal("ambient.d.ts", ast.file)
        assert.equal(4, #ast.imports)
        assert.equal("namespace", ast.imports[1].kind)
        assert.equal("THREE", ast.imports[1].alias)
        assert.equal("three", ast.imports[1].specifier)
        assert.equal("named", ast.imports[2].kind)
        assert.is_true(ast.imports[2].is_type)
        assert.equal("default", ast.imports[3].kind)
        assert.equal("DefaultThing", ast.imports[3].alias)
        assert.equal("side_effect", ast.imports[4].kind)

        local iface = find_decl(ast, "InterfaceDecl", "CanvasLike")
        assert.is_table(iface)
        assert.is_true(iface.exported)
        assert.equal(1, #iface.type_params)
        assert.equal("T", iface.type_params[1].name)
        assert.equal("RefType", iface.type_params[1].constraint.tag)
        assert.equal("RefType", iface.type_params[1].default.tag)
        assert.equal(2, #iface.extends)
        assert.equal(9, #iface.members)

        -- Verify member tags and quoted names
        assert.equal("PropertySig", iface.members[1].tag)
        assert.is_true(iface.members[1].readonly)
        assert.equal("PropertySig", iface.members[2].tag)
        assert.equal("data-id", iface.members[2].name)
        assert.is_true(iface.members[2].name_quoted)
        assert.is_true(iface.members[2].optional)
        assert.equal("MethodSig", iface.members[3].tag)
        assert.equal("on-click", iface.members[3].name)
        assert.is_true(iface.members[3].name_quoted)
        assert.equal("GetterSig", iface.members[4].tag)
        assert.equal("SetterSig", iface.members[5].tag)
        assert.equal("CallSig", iface.members[6].tag)
        assert.equal("ConstructSig", iface.members[7].tag)
        assert.equal("IndexSig", iface.members[8].tag)
        assert.is_true(iface.members[8].readonly)
        assert.equal("MethodSig", iface.members[9].tag)
        assert.is_true(iface.members[9].params[1].is_this)
        assert.is_true(iface.members[9].params[3].rest)

        -- JSDoc attached to interface
        assert.is_table(iface.doc)
        assert.matches("Primary canvas interface", iface.doc.summary)
        assert.equal(1, #iface.doc.tags)
        assert.equal("titan-caps", iface.doc.tags[1].name)
        assert.equal("domObserve", iface.doc.tags[1].value)

        local cls = find_decl(ast, "ClassDecl", "Widget")
        assert.is_table(cls)
        assert.is_true(cls.abstract)
        assert.is_true(cls.declared)
        assert.equal("RefType", cls.extends.tag)
        assert.equal(2, #cls.implements)
        assert.equal("ConstructorSig", cls.members[5].tag)

        local ns = find_decl(ast, "NamespaceDecl")
        assert.is_table(ns)
        assert.same({ "A", "B" }, ns.parts)
        assert.equal(2, #ns.decls)

        local mod = find_decl(ast, "ModuleDecl")
        assert.is_table(mod)
        assert.equal("custom-mod", mod.specifier)

        local fn = find_decl(ast, "FunctionDecl", "topFn")
        assert.is_table(fn)
        assert.equal(2, #fn.params)
        assert.is_true(fn.params[2].optional)

        local c_var = find_decl(ast, "VarDecl", "ROOT")
        assert.equal("const", c_var.kind)
        local l_var = find_decl(ast, "VarDecl", "mutableVal")
        assert.equal("let", l_var.kind)
        local v_var = find_decl(ast, "VarDecl", "legacyVar")
        assert.equal("var", v_var.kind)

        local c_enum = find_decl(ast, "EnumDecl", "Mode")
        assert.is_true(c_enum.is_const)
        assert.equal(4, #c_enum.members)
        local p_enum = find_decl(ast, "EnumDecl", "PlainEnum")
        assert.is_false(p_enum.is_const)

        assert.is_table(find_decl(ast, "GlobalDecl"))
    end)

    it("parses all TypeScript type expressions including generics, tuples, predicates, and 5-token mapped-type lookahead", function()
        local src = [=[
type Prims = number | string | boolean | void | undefined | null | bigint | symbol | any | unknown | never | object;
type Inter = A & B & C;
type Arr = readonly number[];
type Tup = [x: number, y?: string, ...rest: boolean[]];
type Fn = (a: number, b?: string) => boolean;
type CtorFn = new (x: number) => Foo;
type Paren = ((number));
type Cond<T> = T extends Array<infer U> ? U : never;
type KeyIdx<T, K extends keyof T> = T[K];
type Tof = typeof THREE.Scene;
type Lit = "a" | 'b' | 42 | true | false | 99n;
type Tpl = `prefix-${string}`;
type ObjLit = { readonly x: number; y?: string };
type ObjIdx = { readonly [key: string]: number };
type Map1<T> = { [K in keyof T]: T[K] };
type Map2<T> = { readonly [K in keyof T]: T[K] };
type Map3<T> = { +readonly [K in keyof T]-?: T[K] };
type Map4<T> = { -readonly [K in keyof T as string]+?: T[K] };
declare function isFoo(x: unknown): x is Foo;
declare function assertFoo(x: unknown): asserts x is Foo;
]=]
        local ast = parse_ok(src, "types.d.ts")

        assert.equal("UnionType", find_decl(ast, "TypeAliasDecl", "Prims").value.tag)
        assert.equal("IntersectionType", find_decl(ast, "TypeAliasDecl", "Inter").value.tag)
        local arr = find_decl(ast, "TypeAliasDecl", "Arr").value
        assert.equal("ReadonlyType", arr.tag)
        assert.equal("ArrayType", arr.inner.tag)

        local tup = find_decl(ast, "TypeAliasDecl", "Tup").value
        assert.equal("TupleType", tup.tag)
        assert.equal(3, #tup.items)
        assert.equal("x", tup.items[1].name)
        assert.is_true(tup.items[2].optional)
        assert.is_true(tup.items[3].rest)

        local fn = find_decl(ast, "TypeAliasDecl", "Fn").value
        assert.equal("FunctionType", fn.tag)
        assert.is_false(fn.is_constructor)
        local ctor_fn = find_decl(ast, "TypeAliasDecl", "CtorFn").value
        assert.equal("FunctionType", ctor_fn.tag)
        assert.is_true(ctor_fn.is_constructor)

        assert.equal("ParenType", find_decl(ast, "TypeAliasDecl", "Paren").value.tag)
        assert.equal("ConditionalType", find_decl(ast, "TypeAliasDecl", "Cond").value.tag)
        assert.equal("IndexedAccessType", find_decl(ast, "TypeAliasDecl", "KeyIdx").value.tag)
        assert.equal("TypeofType", find_decl(ast, "TypeAliasDecl", "Tof").value.tag)
        assert.equal("TemplateLiteralType", find_decl(ast, "TypeAliasDecl", "Tpl").value.tag)

        -- Distinguish object type literal, index signature, and 5-token mapped types
        local obj_lit = find_decl(ast, "TypeAliasDecl", "ObjLit").value
        assert.equal("ObjectType", obj_lit.tag)
        assert.equal("PropertySig", obj_lit.members[1].tag)

        local obj_idx = find_decl(ast, "TypeAliasDecl", "ObjIdx").value
        assert.equal("ObjectType", obj_idx.tag)
        assert.equal("IndexSig", obj_idx.members[1].tag)

        for _, name in ipairs({ "Map1", "Map2", "Map3", "Map4" }) do
            local m = find_decl(ast, "TypeAliasDecl", name).value
            assert.equal("MappedType", m.tag, name .. " should parse as MappedType")
            assert.equal("K", m.param)
        end
        local map3 = find_decl(ast, "TypeAliasDecl", "Map3").value
        assert.equal("+", map3.readonly_mod)
        assert.equal("-", map3.opt_mod)
        local map4 = find_decl(ast, "TypeAliasDecl", "Map4").value
        assert.equal("-", map4.readonly_mod)
        assert.equal("+", map4.opt_mod)
        assert.is_table(map4.as_type)

        local p1 = find_decl(ast, "FunctionDecl", "isFoo").return_type
        assert.equal("PredicateType", p1.tag)
        assert.is_false(p1.asserts)
        assert.equal("x", p1.param)
        local p2 = find_decl(ast, "FunctionDecl", "assertFoo").return_type
        assert.equal("PredicateType", p2.tag)
        assert.is_true(p2.asserts)
    end)

    it("parses JSDoc prose, @param/@returns, and @titan-* tags cleanly and ignores empty /**/", function()
        local doc = jsdoc.parse([[/**
 * Draw a sprite.
 *
 * Supports scaling and alpha.
 * @param x Horizontal coordinate
 * @param y Vertical coordinate
 * @returns Drawn width
 * @titan-rename draw_sprite_ex
 * @titan-caps domObserve domPrevent
 */]], { file = "doc.d.ts", line = 10, col = 1, pos = 1, end_pos = 180 })
        assert.equal(0, #doc.diagnostics)
        assert.equal("Draw a sprite.", doc.summary)
        assert.matches("Supports scaling", doc.description)
        assert.is_nil(doc.description:find("@titan%-"))
        assert.equal("Horizontal coordinate", doc.param_docs.x)
        assert.equal("Vertical coordinate", doc.param_docs.y)
        assert.equal("Drawn width", doc.return_doc)
        assert.equal(2, #doc.tags)
        assert.equal("titan-rename", doc.tags[1].name)
        assert.equal("draw_sprite_ex", doc.tags[1].value)
        assert.equal("titan-caps", doc.tags[2].name)
        assert.equal("domObserve domPrevent", doc.tags[2].value)

        local src = [[
/** Attached doc. */
// regular comment between JSDoc and decl
/* ordinary block comment */

declare function keepDoc(): void;

/**/
declare function noDoc(): void;
]]
        local ast = parse_ok(src, "jsdoc_trivia.d.ts")
        local d1 = find_decl(ast, "FunctionDecl", "keepDoc")
        local d2 = find_decl(ast, "FunctionDecl", "noDoc")
        assert.is_table(d1.doc)
        assert.matches("Attached doc", d1.doc.summary)
        assert.is_nil(d2.doc)
    end)
end)

describe("dts lexical fidelity and error recovery (W2-D2)", function()
    it("handles delimiter-specific quotes and decodes JS/TS escapes accurately", function()
        local src = table.concat({
            [[type DoubleWithSingle = "it's a 'quoted' value";]],
            [[type SingleWithDouble = 'say "hello" world';]],
            [[type Escapes = "\\\'\"\n\r\t\b\f\v\0a\x41\x001\u0042\u03B1\uD83D\uDE00\u{1F600}\u{0}";]],
            "type Continued = \"hello \\\nworld\\\r\n!\";",
            "interface AfterLineCont { ok: boolean; }",
        }, "\n")
        local ast = parse_ok(src, "strings.d.ts")

        assert.equal("it's a 'quoted' value", find_decl(ast, "TypeAliasDecl", "DoubleWithSingle").value.value)
        assert.equal('say "hello" world', find_decl(ast, "TypeAliasDecl", "SingleWithDouble").value.value)

        local expected_esc = "\\'\"\n\r\t\b\f\v\0aA\0" .. "1B" ..
            utf8.char(0x03B1) .. utf8.char(0x1F600) .. utf8.char(0x1F600) .. "\0"
        assert.equal(expected_esc, find_decl(ast, "TypeAliasDecl", "Escapes").value.value)

        assert.equal("hello world!", find_decl(ast, "TypeAliasDecl", "Continued").value.value)
        local after = find_decl(ast, "InterfaceDecl", "AfterLineCont")
        assert.is_table(after)
        assert.equal(7, after.loc.line)
    end)

    it("rejects malformed escapes, lone UTF-16 surrogates, and legacy octal escapes", function()
        local bad_cases = {
            { name = "bad hex", src = [[type A = "\xZZ";]] },
            { name = "short unicode", src = [[type A = "\u123";]] },
            { name = "out of range codepoint", src = [[type A = "\u{110000}";]] },
            { name = "lone high surrogate", src = [[type A = "\uD800";]] },
            { name = "lone low surrogate", src = [[type A = "\uDC00";]] },
            { name = "high surrogate without low", src = [[type A = "\uD83D\u0041";]] },
            { name = "legacy octal \\01", src = [[type A = "\01";]] },
            { name = "legacy octal \\123", src = [[type A = "\123";]] },
        }
        for _, tc in ipairs(bad_cases) do
            local ast, text = parse_err(tc.src, tc.name .. ".d.ts")
            assert.is_true(#ast.diagnostics >= 1, tc.name .. " should report a diagnostic")
            assert.equal(1, ast.diagnostics[1].line, tc.name .. " wrong line: " .. text)
        end
    end)

    it("scans nested template literals with quoted/commented braces and recovers cleanly", function()
        local src = table.concat({
            "type PlainTpl = `hello-world`;",
            [[type NestedTpl = `pre-${"}" + '}' + /* } ` */ (`inner-${"}"}`)}-post`;]],
            "interface SurvivingDecl { count: TitanInt; }",
        }, "\n")
        local ast = parse_ok(src, "tpl.d.ts")
        local plain = find_decl(ast, "TypeAliasDecl", "PlainTpl").value
        assert.equal("TemplateLiteralType", plain.tag)
        assert.is_false(plain.has_substitutions)
        local nested = find_decl(ast, "TypeAliasDecl", "NestedTpl").value
        assert.equal("TemplateLiteralType", nested.tag)
        assert.is_true(nested.has_substitutions)
        local surviving = find_decl(ast, "InterfaceDecl", "SurvivingDecl")
        assert.is_table(surviving)
        assert.equal(3, surviving.loc.line)

        local unclosed_ast = parse_err("type Bad = `unclosed ${foo;\ninterface NeverReached {}", "unclosed_tpl.d.ts")
        assert.equal(1, unclosed_ast.diagnostics[1].line)
    end)

    it("keeps <, >, and = following > as single tokens while preserving => as ARROW", function()
        local src = [[
type X<T = Y<Z>> = (a: T) => Array<Promise<T>>;
interface Deep<A = Box<Pair<string, number>>> {
    run(cb: (x: A) => void): Map<string, Array<A>>;
}
]]
        local ast = parse_ok(src, "generics_eq.d.ts")
        local x = find_decl(ast, "TypeAliasDecl", "X")
        assert.is_table(x)
        assert.equal("RefType", x.type_params[1].default.tag)
        assert.equal("Y", x.type_params[1].default.parts[1])
        assert.equal("FunctionType", x.value.tag)
        assert.equal("RefType", x.value.return_type.tag)
        assert.equal("Array", x.value.return_type.parts[1])

        local deep = find_decl(ast, "InterfaceDecl", "Deep")
        assert.is_table(deep)
        assert.equal(1, #deep.members)
    end)

    it("diagnoses stacked JSDoc blocks when the discarded earlier block contains @titan-* tags", function()
        local bad = [[
/** @titan-own */
/** Second doc block overwrites first. */
interface Window {
    matchMedia(q: string): boolean;
}
]]
        local ast, text = parse_err(bad, "stacked_bad.d.ts")
        assert.equal(1, ast.diagnostics[1].line)
        assert.matches("JSDoc", text)

        local ok = [[
/** Prose-only banner comment without directives. */
/**
 * Real attached doc.
 * @titan-own
 */
interface Window {
    matchMedia(q: string): boolean;
}
]]
        local ok_ast = parse_ok(ok, "stacked_ok.d.ts")
        local win = find_decl(ok_ast, "InterfaceDecl", "Window")
        assert.is_table(win.doc)
        assert.equal("titan-own", win.doc.tags[1].name)
    end)

    it("recovers monotonically with exact inline (line, col) across LF/CRLF and enforces depth/size/diag caps", function()
        -- Unclosed block comment with repeated /* does not re-scan or emit N diagnostics
        local bc_ast = parse_err("/* /* /* /* /* unclosed", "unclosed_block.d.ts")
        assert.equal(1, #bc_ast.diagnostics)
        assert.equal(1, bc_ast.diagnostics[1].line)
        assert.equal(1, bc_ast.diagnostics[1].col)

        -- Unclosed string on line 1 recovers to parse valid declaration on line 2 (CRLF)
        local str_ast = parse_err('type Bad = "unclosed\r\ninterface Good { x: number; }\r\n', "crlf_recover.d.ts")
        assert.equal(1, str_ast.diagnostics[1].line)
        local good = find_decl(str_ast, "InterfaceDecl", "Good")
        assert.is_table(good)
        assert.equal(2, good.loc.line)
        assert.equal(1, good.loc.col)

        -- Nesting depth <= 64 succeeds; > 64 emits clean diagnostic well under LUAI_MAXCCALLS = 100
        local ok_nest = "type Ok = " .. string.rep("(", 40) .. "number" .. string.rep(")", 40) .. ";"
        parse_ok(ok_nest, "depth_ok.d.ts")

        local deep_nest = "type TooDeep = " .. string.rep("(", 72) .. "number" .. string.rep(")", 72) .. ";"
        local deep_ast, deep_text = parse_err(deep_nest, "depth_err.d.ts")
        assert.is_true(#deep_ast.diagnostics >= 1)
        assert.matches("depth", deep_text:lower())

        -- Diagnostic cap (MAX_DIAGNOSTICS = 64) stops runaway floods cleanly
        local many_errs = string.rep('type E = "\\xZZ";\n', 100)
        local flood_ast = parse_err(many_errs, "flood.d.ts")
        assert.is_true(#flood_ast.diagnostics <= 64,
            "expected diagnostics capped at 64, got " .. tostring(#flood_ast.diagnostics))

        -- Oversized file (> 4 MiB) rejected upfront
        local huge = string.rep(" ", 4 * 1024 * 1024 + 32)
        local huge_ast = parse_err(huge, "huge.d.ts")
        assert.is_true(#huge_ast.diagnostics >= 1)
    end)

    it("preserves semicolonless multi-declaration, class-initializer, and postfix/predicate line boundaries and preserves @titan-* JSDoc directives (W2-C13)", function()
        -- 1. Semicolonless variable initializer followed by another declaration on next line
        local semi_src = "declare const X = 1\ndeclare function f(): void\n"
        local semi_ast = parser.parse("semi.d.ts", semi_src)
        local x_decl = find_decl(semi_ast, "VarDecl", "X")
        local f_decl = find_decl(semi_ast, "FunctionDecl", "f")
        assert.is_table(x_decl, "expected VarDecl X to be parsed")
        assert.is_table(f_decl, "expected semicolonless declare function f() NOT to be swallowed by X's initializer")
        assert.equal(2, f_decl.loc.line)

        -- 2. Class/property initializer on newline preserves following method
        local cls_src = [[
declare class C {
    readonly a = 1
    b(): void
}
]]
        local cls_ast = parser.parse("cls_init.d.ts", cls_src)
        local c_decl = find_decl(cls_ast, "ClassDecl", "C")
        assert.is_table(c_decl)
        local found_a, found_b = false, false
        for _, m in ipairs(c_decl.members) do
            if m.tag == "PropertySig" and m.name == "a" then found_a = true end
            if m.tag == "MethodSig" and m.name == "b" then found_b = true end
        end
        assert.is_true(found_a, "expected property a")
        assert.is_true(found_b, "expected method b NOT to be swallowed by property initializer")

        -- 3. Postfix `[` and predicate `is` / `asserts` respect line boundaries across semicolonless members
        local lb_src = [[
interface PostfixLB {
    foo(): Foo
    [key: string]: number
}
interface PredLB {
    foo(): Foo
    is(): void
}
interface AssertLB {
    foo(): asserts
    bar(): void
}
]]
        local lb_ast = parse_ok(lb_src, "line_bounds.d.ts")
        local p_iface = find_decl(lb_ast, "InterfaceDecl", "PostfixLB")
        assert.equal(2, #p_iface.members)
        assert.equal("MethodSig", p_iface.members[1].tag)
        assert.equal("RefType", p_iface.members[1].return_type.tag)
        assert.equal("IndexSig", p_iface.members[2].tag)

        local pred_iface = find_decl(lb_ast, "InterfaceDecl", "PredLB")
        assert.equal(2, #pred_iface.members)
        assert.equal("RefType", pred_iface.members[1].return_type.tag)
        assert.equal("MethodSig", pred_iface.members[2].tag)
        assert.equal("is", pred_iface.members[2].name)

        local asrt_iface = find_decl(lb_ast, "InterfaceDecl", "AssertLB")
        assert.equal(2, #asrt_iface.members)
        assert.equal("RefType", asrt_iface.members[1].return_type.tag)
        assert.equal("MethodSig", asrt_iface.members[2].tag)
        assert.equal("bar", asrt_iface.members[2].name)

        -- 4. @titan-* after standard JSDoc tags (@deprecated / @param) on the SAME line
        local same_line_src = [[
/**
 * @deprecated @titan-rename legacy_fn
 */
declare function oldFn(): void;
/**
 * @param x input @titan-sync
 */
type Cb = (x: number) => void;
]]
        local sl_ast = parse_ok(same_line_src, "same_line_tags.d.ts")
        local old_fn = find_decl(sl_ast, "FunctionDecl", "oldFn")
        local cb_decl = find_decl(sl_ast, "TypeAliasDecl", "Cb")
        local found_rename, found_sync = false, false
        for _, t in ipairs(old_fn.doc.tags) do
            if t.name == "titan-rename" and t.value == "legacy_fn" then found_rename = true end
        end
        for _, t in ipairs(cb_decl.doc.tags) do
            if t.name == "titan-sync" then found_sync = true end
        end
        assert.is_true(found_rename, "expected @titan-rename after @deprecated on same line")
        assert.is_true(found_sync, "expected @titan-sync after @param on same line")

        -- 5. Unattached / trailing / mid-modifier @titan-* directives are diagnosed (not silently dropped)
        parse_err("declare function ok(): void;\n/** @titan-sync */\n", "orphan_eof.d.ts")
        parse_err("declare /** @titan-rename mid_bad */ function f(): void;\n", "mid_modifier.d.ts")
        parse_err("interface I { /** @titan-own */\n }\n", "orphan_member.d.ts")
        -- Plain trailing prose JSDoc without @titan-* remains clean
        parse_ok("declare function ok(): void;\n/** Trailing prose only. */\n", "plain_eof.d.ts")
    end)

    it("records per-file ast.failed = true even when shared max_diagnostics cap is already full (W2-C2)", function()
        local shared_budget = { max_diagnostics = 2 }
        local bad1 = parser.parse("bad1.d.ts", 'type A = "\\xZZ";\ntype B = "\\xZZ";\ntype C = "\\xZZ";\n', shared_budget)
        assert.is_true(bad1.failed)
        assert.equal(2, #bad1.diagnostics)

        -- Shared cap is now full: bad2 records 0 additional display diagnostics yet MUST set failed = true!
        local bad2 = parser.parse("bad2.d.ts", 'type D = "\\xZZ";\ninterface Broken { (\n', shared_budget)
        assert.is_true(bad2.failed, "expected bad2.failed == true even with full diagnostic cap")
        assert.equal(0, #bad2.diagnostics)

        -- A subsequent valid file sharing the same full budget stays failed == false
        local good = parser.parse("good.d.ts", "interface Good { readonly x: number; }\n", shared_budget)
        assert.is_false(good.failed)
        assert.equal(0, #good.diagnostics)
    end)
end)

describe("dts adversarial O(N) scaling (W2-D1)", function()
    local SIZES = { 250, 500, 1000, 2000 }

    it("scales linearly on deeply nested parens and generics (bounded and over-limit)", function()
        assert_linear_scaling("bounded nested parens/generics", SIZES, function(n)
            local chunk = "type T = " .. string.rep("Array<", 12) .. "((number))" .. string.rep(">", 12) .. ";\n"
            local ast = parser.parse("nest_ok.d.ts", string.rep(chunk, n))
            assert.equal(0, #ast.diagnostics)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)

        assert_linear_scaling("unclosed nested parens over depth cap", SIZES, function(n)
            local src = "type Bad = " .. string.rep("(", n) .. "number"
            local ast = parser.parse("nest_bad.d.ts", src)
            assert.is_true(#ast.diagnostics >= 1)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)
    end)

    it("scales linearly on long union and intersection chains", function()
        assert_linear_scaling("long union chain", SIZES, function(n)
            local parts = {}
            for i = 1, n do parts[i] = "T" .. i end
            local src = "type U = " .. table.concat(parts, " | ") .. ";"
            local ast = parser.parse("union.d.ts", src)
            assert.equal(0, #ast.diagnostics)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)

        assert_linear_scaling("long intersection chain", SIZES, function(n)
            local parts = {}
            for i = 1, n do parts[i] = "I" .. i end
            local src = "type I = " .. table.concat(parts, " & ") .. ";"
            local ast = parser.parse("inter.d.ts", src)
            assert.equal(0, #ast.diagnostics)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)
    end)

    it("scales linearly on repeated function-type vs paren-type and tuple probes", function()
        assert_linear_scaling("function-type vs paren-type probes", SIZES, function(n)
            local parts = {}
            for i = 1, n do
                parts[i] = "type F" .. i .. " = ((a: number, b?: string) => [x: number, y: ((boolean))]);"
            end
            local ast = parser.parse("fn_probes.d.ts", table.concat(parts, "\n"))
            assert.equal(0, #ast.diagnostics)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)
    end)

    it("scales linearly on unclosed comments, brackets, and templates", function()
        assert_linear_scaling("unclosed block comment storm", SIZES, function(n)
            local src = string.rep("/* ", n)
            local ast = parser.parse("unclosed_c.d.ts", src)
            assert.equal(1, #ast.diagnostics)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)

        assert_linear_scaling("unclosed template storm", SIZES, function(n)
            local src = "type T = " .. string.rep("`${", n)
            local ast = parser.parse("unclosed_t.d.ts", src)
            assert.is_true(#ast.diagnostics >= 1)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)
    end)

    it("scales linearly on nontrivial valid multi-interface files with inline (line, col)", function()
        assert_linear_scaling("valid multi-interface file", SIZES, function(n)
            local parts = {}
            for i = 1, n do
                parts[i] = string.format(
                    "/** Doc %d. */\ninterface Node%d {\n  readonly id: TitanInt;\n  step(dt: number, label?: string): void;\n}",
                    i, i)
            end
            local ast = parser.parse("valid_many.d.ts", table.concat(parts, "\n"))
            assert.equal(0, #ast.diagnostics)
            assert.equal(n, #ast.decls)
            -- Exact inline line tracking check on the final declaration
            assert.equal((n - 1) * 5 + 2, ast.decls[n].loc.line)
            return ast.stats.lex_steps, ast.stats.parse_steps
        end)
    end)

    it("scales linearly in naming.to_snake_case on long all-uppercase acronyms", function()
        local acronym_sizes = { 2048, 4096, 8192, 16384 }
        local base_steps
        for idx, n in ipairs(acronym_sizes) do
            local ident = string.rep("A", n) .. "End"
            local t0 = os.clock()
            local snake, err = naming.to_snake_case(ident)
            local dt = os.clock() - t0
            assert.is_nil(err)
            assert.equal(string.rep("a", n) .. "_end", snake)
            assert.is_true(dt < 1.0, string.format("to_snake_case took %.3fs at L=%d", dt, n))

            local res = dts.compile_file("acronym.d.ts", "declare function " .. ident .. "(): void;")
            assert.equal(0, #res.diagnostics, format_diags(res.diagnostics))
            local steps = res.stats and res.stats.naming_steps
            assert.is_true(type(steps) == "number" and steps >= n,
                "expected deterministic stats.naming_steps >= " .. tostring(n))
            if idx == 1 then
                base_steps = steps
            else
                local k = n / acronym_sizes[1]
                assert.is_true(steps <= base_steps * k * 1.25 + 64,
                    string.format("non-linear naming_steps at L=%d: got %d, base=%d", n, steps, base_steps))
            end
        end
    end)

    it("scales linearly across full resolved-graph lowering and emission using real work/cost counters (W2-C2, W2-C11)", function()
        local full_sizes = { 40, 80, 160, 320 }
        local base_lower, base_charged
        for idx, n in ipairs(full_sizes) do
            local parts = { "/** @titan-nominal */ interface BaseItem { readonly id: TitanInt; }" }
            -- Include a chain of aliases + interfaces exercising full resolution, lowering, and Titan+JS emission
            parts[#parts + 1] = "type A0 = TitanInt;"
            for i = 1, n do
                parts[#parts + 1] = string.format("type A%d = A%d;", i, i - 1)
                parts[#parts + 1] = string.format(
                    "/** @titan-nominal */\ninterface Item%d extends BaseItem { step(v: A%d): number; }",
                    i, i)
            end
            local t0 = os.clock()
            local res = dts.compile_file("full_scale.d.ts", table.concat(parts, "\n"))
            local dt = os.clock() - t0
            assert.equal(0, #res.diagnostics, format_diags(res.diagnostics))
            local lower_steps = res.stats and res.stats.lower_steps
            local charged = res.stats and res.stats.output_bytes_charged
            local actual_bytes = #(res.files["full_scale.browser.titan"] or "") + #(res.bindings["full_scale.bindings.mjs"] or "")
            assert.is_true(type(lower_steps) == "number" and lower_steps >= n,
                "expected deterministic stats.lower_steps >= " .. tostring(n) .. ", got " .. tostring(lower_steps))
            assert.is_true(type(charged) == "number" and charged >= actual_bytes and charged > 0,
                "expected deterministic stats.output_bytes_charged >= actual output bytes")
            assert.is_true(dt < 2.0, string.format("full compile_file took %.3fs at N=%d", dt, n))
            if idx == 1 then
                base_lower = lower_steps
                base_charged = charged
            else
                local k = n / full_sizes[1]
                assert.is_true(lower_steps <= base_lower * k * 1.35 + 128,
                    string.format("super-linear lower_steps at N=%d: %d (base=%d)", n, lower_steps, base_lower))
                assert.is_true(charged <= base_charged * k * 1.25 + 4096,
                    string.format("super-linear output_bytes_charged at N=%d: %d (base=%d)", n, charged, base_charged))
            end
        end
    end)
end)

describe("dts lexer, parser, jsdoc, and naming edge cases", function()
    it("lexes BOM, triple-slash refs, templates, numbers, escapes, and reports malformed inputs", function()
        local src = "\xEF\xBB\xBF"
            .. '/// <reference path="./one.d.ts" />\n'
            .. "/// <reference path='./two.d.ts' />\n"
            .. "type T1 = `line1\r\nline2\rline3\n\\`\\z\\${x}`;\n"
            .. "type T2 = `outer ${`inner ${a + { k: 1 }.k}`}`;\n"
            .. 'type Esc = "\\b\\f\\v\\0\\x41\\u0041\\u{1F600}\\z\\\ncont\\\r\ncont2";\n'
            .. "declare const nums: [0x1f, 0b1010, 0o77, 1_000, 1.5e-3, 2.5E+2, 42n];\n"
        local ast = parse_ok(src, "lex_ok.d.ts")
        assert.equal(2, #ast.triple_slash)
        assert.equal("./one.d.ts", ast.triple_slash[1].ref_path)
        assert.equal("./two.d.ts", ast.triple_slash[2].ref_path)

        local _, e1 = parse_err('type BadEsc = "\\8\\9\\u{xyz}\\u{D800}\\xZZ";')
        assert.truthy(e1:find("invalid numeric escape", 1, true))
        assert.truthy(e1:find("malformed Unicode escape", 1, true))
        assert.truthy(e1:find("UTF%-16 surrogate"))

        local _, e2 = parse_err('type BadNums = [1..2, 1e2e3, 1__2, 0x, 123abc];')
        assert.truthy(e2:find("malformed number literal", 1, true))

        local _, e3 = parse_err("declare const bad = \\;\n")
        assert.truthy(e3:find("unexpected character", 1, true))

        local _, e4 = parse_err('type Unterm = "abc\\')
        assert.truthy(e4:find("Unclosed string", 1, true) or e4:find("incomplete escape", 1, true))

        local deep_ast = parser.parse("deep_t2.d.ts", "type DeepT = `a ${`b ${`c ${`d ${x}`}`}`}`;", { max_nesting_depth = 2 })
        assert.is_true(#deep_ast.diagnostics > 0)
        assert.truthy(format_diags(deep_ast.diagnostics):find("template literal nesting depth", 1, true))

        local tok_ast = parser.parse("tok_cap.d.ts", "declare function f(a: number, b: number, c: number): void;", { max_tokens = 6 })
        assert.is_true(#tok_ast.diagnostics > 0)
        assert.truthy(format_diags(tok_ast.diagnostics):find("token count exceeds limit", 1, true))
    end)

    it("parses ambient initializers, imports/exports, advanced types, enums, and recovers from syntax errors", function()
        local ambient = [[
            import Def1, * as NS from "pkg-a";
            import Def2, { type Alpha, Beta as Gamma } from "pkg-b";
            import Req = require("pkg-c");
            import Alias = NS.Sub;
            export = Alias;
            export as namespace GlobalNS;
            export type { Alpha, type Beta as Beta2 } from "pkg-b";
            export type * as AllB from "pkg-b";
            export { Def1, Def2 as D2 };
            declare const expr = 1 + 2 * (3 - 4) + fn(a, b) + [1, 2] + { k: 1 } + `t ${y}`;
            declare function withDefaults(public a: number = 1 + (2), { x, y }: Opts, [p, q]: Pair): void;
            type EmptyTup = [];
            type OptTup = [string, number?];
            type GenFn = <T>(x: T) => T;
            type InlineImp = import("three").Vector3<number>;
            type PrefixTypes = readonly (keyof typeof NS.Sub)[];
            type MappedMod<T> = { -readonly [K in keyof T]+?: T[K] };
            declare enum ComputedFlags { A = 1 << 2, B = A | 1 }
            interface Complex {
                [key: string]: number;
                [Symbol.iterator](): void;
                (x: number): string;
                new (x: number): Complex;
                readonly flag?: boolean;
                check(x: unknown): asserts x is string;
                isStr(x: unknown): x is string;
            }
        ]]
        local ast = parse_ok(ambient, "ambient.d.ts")
        assert.is_true(#ast.decls >= 15)

        local bad_src = [[
            type NonMappedObj = { +foo: number; };
            interface BadMembers {
                a: ;
                b(x: number y: string): void;
                c(123): void;
                d: [string number];
                e: Foo<number string;
                ok(): number;
            }
            enum BadEnum { 123, X = 1 Y = 2 }
            export { A B };
            declare function 999(): void;
            interface Recovered { ping(): void; }
        ]]
        local bad_ast, bad_msg = parse_err(bad_src, "recover.d.ts")
        assert.is_true(#bad_ast.diagnostics >= 4, bad_msg)
        assert.is_not_nil(find_decl(bad_ast, "InterfaceDecl", "Recovered"))

        local deep_src = "type D = " .. string.rep("Box<", 8) .. "number" .. string.rep(">", 8) .. ";"
        local deep_ast = parser.parse("deep.d.ts", deep_src, { max_nesting_depth = 3 })
        assert.is_true(#deep_ast.diagnostics > 0)
        assert.truthy(format_diags(deep_ast.diagnostics):find("nesting depth exceeds limit", 1, true))

        local deep_params = "declare function f(a: " .. string.rep("(", 6) .. "x: number) => void" .. string.rep(")", 5) .. "): void;"
        local deep_p_ast = parser.parse("deep_p.d.ts", deep_params, { max_nesting_depth = 3 })
        assert.is_true(#deep_p_ast.diagnostics > 0)

        local cap_ast = parser.parse("node_cap.d.ts", ambient, { max_ast_nodes = 12 })
        assert.is_true(#cap_ast.diagnostics > 0)
        assert.truthy(format_diags(cap_ast.diagnostics):find("AST node count exceeds limit", 1, true))
    end)

    it("parses JSDoc @param/@returns braced types, optional defaults, inline tags, CRLF, and lone @", function()
        local raw = "/**\r\n"
            .. " * Summary with trailing space   \r\n"
            .. " * Lead prose @titan-rename renamed_fn\r\n"
            .. " * @ lone at sign stays prose\r\n"
            .. ' * @titan-module "my-pkg"\r\n'
            .. " * @param {number} count - number of items\r\n"
            .. " * @param {{ a: number, b: { c: string } }} [opts=default] - nested config\r\n"
            .. " * @param [] empty bracket ignored\r\n"
            .. " * @returns {{ ok: boolean }} outcome object\r\n"
            .. " */"
        local doc = jsdoc.parse(raw, { file = "doc.d.ts", line = 1, col = 1 })
        assert.equal("Summary with trailing space", doc.summary)
        assert.equal("number of items", doc.param_docs.count)
        assert.equal("nested config", doc.param_docs.opts)
        assert.equal("outcome object", doc.return_doc)
        local saw_rename, saw_mod = false, false
        for _, tag in ipairs(doc.tags) do
            if tag.name == "titan-rename" and tag.value == "renamed_fn" then saw_rename = true end
            if tag.name == "titan-module" and tag.value == '"my-pkg"' then saw_mod = true end
        end
        assert.is_true(saw_rename)
        assert.is_true(saw_mod)
        assert.equal(0, #doc.diagnostics)
        local empty_doc = jsdoc.parse("/*", nil)
        assert.equal("", empty_doc.summary)
    end)

    it("validates naming edge cases, parameter collisions, bare specifiers, and Scope guards", function()
        assert.is_false(naming.is_valid_ident("bad-ident"))
        local s_empty, e_empty = naming.to_snake_case("")
        assert.is_nil(s_empty); assert.truthy(e_empty:find("empty", 1, true))
        local stats = {}
        local s_under, e_under = naming.to_snake_case("___", stats)
        assert.equal("___", s_under); assert.is_nil(e_under); assert.is_true((stats.naming_steps or 0) >= 3)
        local s_bad, e_bad = naming.to_snake_case("foo!bar", stats)
        assert.is_nil(s_bad); assert.truthy(e_bad:find("not a valid ASCII", 1, true))
        local s_dol, e_dol = naming.to_snake_case("foo$bar", stats)
        assert.is_nil(s_dol); assert.truthy(e_dol:find("contains '$'", 1, true))
        local s_digit, e_digit = naming.to_snake_case("123abc", stats)
        assert.is_nil(s_digit); assert.truthy(e_digit:find("start with a digit", 1, true))

        local ok_r1, er1 = naming.validate_rename("")
        assert.is_false(ok_r1); assert.truthy(er1:find("Titan identifier", 1, true))
        local ok_r2, er2 = naming.validate_rename("integer", true)
        assert.is_false(ok_r2); assert.truthy(er2:find("primitive type name", 1, true))

        local ok_b1 = naming.is_valid_bare_specifier("")
        assert.is_false(ok_b1)
        local ok_b2, eb2 = naming.is_valid_bare_specifier("pkg name")
        assert.is_false(ok_b2); assert.truthy(eb2:find("whitespace", 1, true))
        local ok_b3, eb3 = naming.is_valid_bare_specifier("pkg!bad")
        assert.is_false(ok_b3); assert.truthy(eb3:find("unsupported character", 1, true))
        local ok_b4, eb4 = naming.is_valid_bare_specifier("@onlyscope")
        assert.is_false(ok_b4); assert.truthy(eb4:find("both '@scope' and package name", 1, true))

        local used = { end_ = true, dup = true }
        local p1 = naming.escape_param("end", used, false)
        assert.equal("end_param", p1)
        used["end_param"] = true
        local p2, ep2 = naming.escape_param("end", false, used)
        assert.is_nil(p2); assert.truthy(ep2:find("collides", 1, true))
        local p3, ep3 = naming.escape_param("dup", false, used)
        assert.is_nil(p3); assert.truthy(ep3:find("duplicate parameter", 1, true))
        local p4 = naming.escape_param("__dts_x", false, {})
        assert.equal("p___dts_x", p4)
        local p5, ep5 = naming.escape_param("bad!p", false, {})
        assert.is_nil(p5); assert.truthy(ep5:find("not a valid ASCII", 1, true))

        local scope = naming.new_scope("test")
        assert.is_nil(scope:get("missing"))
        local ok_d, ed = scope:declare("__dts_bad", { file = "a.d.ts", line = 1, col = 1 }, "fn")
        assert.is_false(ok_d)
        assert.truthy(ed.message:find("reserved '__dts_' prefix", 1, true))
    end)
end)

end
