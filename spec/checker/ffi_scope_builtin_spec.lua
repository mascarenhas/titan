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
end)
