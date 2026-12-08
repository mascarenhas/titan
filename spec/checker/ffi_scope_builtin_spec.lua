local h = require "spec.support.helpers"

-- The state-scope builtins (W2): `titan_scope` is storage for one
-- publication and is never copied; its `.token` is a read-only
-- `titan_scope_token` value, which copies, passes and exports freely.

local function accepts(body)
    local ok, err = h.run_checker(body)
    assert.truthy(ok, err)
end

local function rejects(body, message)
    local ok, err = h.run_checker(body)
    assert.falsy(ok, "expected a diagnostic: " .. message)
    assert.truthy(err:find(message, 1, true), err)
end

local COPY = "a 'titan_scope' is storage for one publication and cannot be copied"

describe("state scope builtin types", function()
    it("creates scope storage in place and reads its token", function()
        accepts([[
            record Owner
                local scope: foreign titan_scope
                active: foreign titan_scope_token
            end

            local function keep(token: foreign titan_scope_token): foreign titan_scope_token
                return token
            end

            function f(): Owner
                local scope = foreign titan_scope.new()
                local typed: foreign titan_scope = foreign titan_scope.new()
                local token = scope.token
                local copy: foreign titan_scope_token = keep(typed.token)
                local owner = Owner { scope = foreign titan_scope.new(), active = token }
                owner.active = owner.scope.token
                owner.active = copy
                local zero = foreign titan_scope_token.new()
                return owner
            end
        ]])
    end)

    it("never copies a scope", function()
        rejects([[
            function f()
                local scope = foreign titan_scope.new()
                local other = scope
            end
        ]], COPY)
        rejects([[
            function f()
                local scope = foreign titan_scope.new()
                local other: foreign titan_scope = scope
            end
        ]], COPY)
        rejects([[
            function f()
                local scope = foreign titan_scope.new()
                local other = foreign titan_scope.new()
                other = scope
            end
        ]], COPY)
        rejects([[
            local function take(scope: foreign titan_scope) end
            function f()
                local scope = foreign titan_scope.new()
                take(scope)
            end
        ]], COPY)
        rejects([[
            record Owner
                local scope: foreign titan_scope
            end
            local function give(owner: Owner): foreign titan_scope
                return owner.scope[0]
            end
        ]], COPY)
    end)

    it("exposes only the read-only token", function()
        rejects([[
            function f(token: foreign titan_scope_token)
                local scope = foreign titan_scope.new()
                scope.token = token
            end
        ]], "the 'token' of a 'titan_scope' is read-only")
        rejects([[
            function f()
                local scope = foreign titan_scope.new()
                local x = scope.publication
            end
        ]], "has no member 'publication' visible to Titan")
        rejects([[
            function f(token: foreign titan_scope_token)
                local x = token.scope
            end
        ]], "has no member 'scope' visible to Titan")
    end)

    it("exports a token through public foreign signatures", function()
        accepts([[
            foreign type token_alias = titan_scope_token

            foreign function echo(token: titan_scope_token): titan_scope_token
                return token
            end

            foreign function through_alias(token: token_alias, scope: *titan_scope): int
                return 0
            end
        ]])
    end)

    it("imports token and scope signatures from a compiled provider", function()
        local ok, err = pcall(function()
            local errs = h.check_against_so({ { name = "scope_builtin_provider", src = [[
                foreign function echo(token: titan_scope_token): titan_scope_token
                    return token
                end
                foreign function scoped(scope: *titan_scope): int
                    return 0
                end
            ]] } }, "scope_builtin_consumer", [[
                local p = import "scope_builtin_provider"
                foreign function relay(token: titan_scope_token, scope: *titan_scope): titan_scope_token
                    local n = p.scoped(scope)
                    return p.echo(token)
                end
            ]])
            assert.equal(0, #errs, table.concat(errs, "\n"))
        end)
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".ffi.h", ".titan.h" }) do
            os.remove("scope_builtin_provider" .. suffix)
        end
        assert(ok, err)
    end)

    it("rejects addresses of scalar, pointer, and array locals in adopting blocks (A6)", function()
        local ast = require "titan-compiler.ast"
        local checker_core = require "titan-compiler.checker.core"
        local types = require "titan-compiler.types"
        local loc = { filename = "a6.titan", line = 1, col = 1 }
        local c_int = types.CInteger("int", true, 3, 32)
        local c_const_int_ptr = types.CPointer(c_int, { "const" })
        local c_int_ptr = types.CPointer(c_int, {})
        local c_int_pp = types.CPointer(c_int_ptr, {})
        local c_const_void_ptr = types.CPointer(types.CVoid(), { "const" })
        local c_const_char_ptr = types.CPointer(types.CInteger("char", true, 1, 8), { "const" })
        local c_int_arr = types.CArray(c_int, 4, {})

        local function local_exp(name, typ, depth)
            local decl = ast.Decl(loc, name, nil, false, false)
            decl._type = typ
            decl._funcdepth = depth
            local var = ast.VarName(loc, name)
            var._decl = decl
            var._type = typ
            local exp = ast.ExpVar(loc, var)
            exp._type = typ
            return exp
        end

        local function check_escape(source, target, plan, use)
            local errors = {}
            local saved_depth = #checker_core.func_stack
            checker_core.func_stack[saved_depth + 1] = { foreign = true }
            checker_core.func_stack[saved_depth + 2] = { adopt = true }
            local escaped = checker_core.checker._adopt_escape(
                source, target, plan, errors, use or "return", nil)
            checker_core.func_stack[saved_depth + 2] = nil
            checker_core.func_stack[saved_depth + 1] = nil
            return escaped, errors
        end

        local depth = #checker_core.func_stack + 2
        local local_n = local_exp("n", c_int, depth)
        local outer_n = local_exp("outer_n", c_int, depth - 1)
        local local_p = local_exp("p", c_int_ptr, depth)
        local local_a = local_exp("a", c_int_arr, depth)
        local local_s = local_exp("s", types.String(), depth)

        -- Scalar local address (`&n` -> `const int *` and `(const int *)?`) is rejected.
        assert.is_true((check_escape(local_n, c_const_int_ptr,
            types.assignment_adjustment(c_int, c_const_int_ptr))))
        assert.is_true((check_escape(local_n, types.Option(c_const_int_ptr),
            types.assignment_adjustment(c_int, types.Option(c_const_int_ptr)))))
        -- Pointer-to-pointer (`&p` -> `int **`) is rejected.
        assert.is_true((check_escape(local_p, c_int_pp, {
            kind = "direct_coercion", source = c_int_ptr, target = c_int_pp,
            coercion = { kind = "coercion", op = "mutable_c_address",
                source = c_int_ptr, target = c_int_pp },
        })))
        -- Array decay of local array (`a` -> `const int *`, `(const int *)?`) is rejected.
        assert.is_true((check_escape(local_a, c_const_int_ptr,
            types.assignment_adjustment(c_int_arr, c_const_int_ptr))))
        assert.is_true((check_escape(local_a, types.Option(c_const_int_ptr),
            types.assignment_adjustment(c_int_arr, types.Option(c_const_int_ptr)))))
        -- Option-wrapped string borrow is rejected.
        assert.is_true((check_escape(local_s, types.Option(c_const_char_ptr),
            types.assignment_adjustment(types.String(), types.Option(c_const_char_ptr)))))
        -- Copying an externally-owned pointer value (`p` -> `const int *`, `const void *`, `(const int *)?`) stays allowed.
        assert.is_false((check_escape(local_p, c_const_int_ptr,
            types.assignment_adjustment(c_int_ptr, c_const_int_ptr))))
        assert.is_false((check_escape(local_p, c_const_void_ptr,
            types.assignment_adjustment(c_int_ptr, c_const_void_ptr))))
        assert.is_false((check_escape(local_p, types.Option(c_const_int_ptr),
            types.assignment_adjustment(c_int_ptr, types.Option(c_const_int_ptr)))))
        -- Probe-backed reinterpretations of local array/address are rejected;
        -- probe-backed reinterpretation of a copied external pointer stays allowed.
        local c_uchar_ptr = types.CPointer(types.CInteger("unsigned char", false, 1, 8), {})
        assert.is_true((check_escape(local_a, c_uchar_ptr, {
            kind = "unsafe_object_pointer", source = c_int_ptr, target = c_uchar_ptr,
        })))
        assert.is_true((check_escape(local_n, c_uchar_ptr, {
            kind = "address_then_unsafe_object_pointer", source = c_int_ptr, target = c_uchar_ptr,
        })))
        assert.is_false((check_escape(local_p, c_uchar_ptr, {
            kind = "unsafe_object_pointer", source = c_int_ptr, target = c_uchar_ptr,
        })))
        -- Outer foreign-frame local address stays allowed.
        assert.is_false((check_escape(outer_n, c_const_int_ptr,
            types.assignment_adjustment(c_int, c_const_int_ptr))))
    end)
end)
