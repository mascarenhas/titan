# Foreign Functions and C Callbacks

C libraries such as `qsort`, event loops, and native widget toolkits expect plain C function pointers with no implicit Lua state or Titan closure environment. Rather than dropping down to a separate `.c` file for every small callback or native entry point, Titan lets you define **foreign functions** directly in `.titan` source using a restricted, GC-free C subset.

```titan
local io = import "io"
foreign import "stdlib.h"

local foreign function compare_ints(left: const *void, right: const *void): int
  local a = (left as const *int)[0]
  local b = (right as const *int)[0]
  if a < b then return -1 end
  if a > b then return 1 end
  return 0
end

function main(args: {string}): integer
  local nums = foreign int.new_array(5)
  nums[0], nums[1], nums[2], nums[3], nums[4] = 42, 7, 19, 3, 25

  ffi.qsort(nums, #nums, foreign int.sizeof, compare_ints)

  for i = 0, #nums - 1 do
    io.print(nums[i])
  end
  return 0
end
```

A `foreign function` compiles directly to a plain C-ABI function with no `lua_State *` parameter, no GC frame, and no Titan error handler. It is **not** an adapter around a Titan closure: ordinary Titan functions and closures cannot be passed as C callbacks.

## Declaration syntax and callback types

A foreign function is a top-level declaration:

```text
[local] foreign function name(p1: C1, p2: C2): CResult
  body
end
```

Omit `: CResult` for a C `void` function. Add `local` to keep the function private to its defining module (and direct `.titan` source collaborators); omit `local` to export it to importing Titan modules and C code via the generated `.titan.h` header. Foreign declarations cannot be nested, cannot be record or union methods, and cannot have variadic `...` parameters or multiple return values.

Inside a foreign function's signature and body, write C types **without** the `foreign` prefix (`left: const *void`, `local count: size_t = 0`, `raw as *int`). Writing `foreign` on a parameter, local, or cast inside a foreign function is a syntax error; only the expression-level layout, allocation, and struct/union literal forms keep the prefix (`foreign T.new()`, `foreign T.new_array(N)`, `foreign T.sizeof`, `foreign T.alignof`, `foreign T { ... }`).

Every parameter and optional result must be a direct C FFI type: built-in C primitives (`int`, `double`, `size_t`, `void`, …), pointers, function pointers, or complete by-value C structs and unions. Titan types (`integer`, `string`, `boolean`, `value`, Arrays, Maps, `owned`) are not allowed in foreign signatures.

Calling a foreign function uses strict C arity (missing or surplus positional arguments are errors), and supports named calls when the declaration has unique parameter names.

### Foreign function-pointer types

In ordinary Titan code, a C function-pointer type is spelled `foreign function (P1, P2): R` (or `void` for a void return); inside a `foreign type` or foreign function, omit the leading `foreign`:

```titan
foreign type IntCompare = function (const *void, const *void): int

local foreign function asc(a: const *void, b: const *void): int
  local x = (a as const *int)[0]
  local y = (b as const *int)[0]
  if x < y then return -1 end
  if x > y then return 1 end
  return 0
end

function comparator_ready(): boolean
  local cb: foreign IntCompare = asc
  return cb ~= nil
end
```

The type is already a pointer (`foreign *(function (...): ...)` is a pointer to a function pointer). Every foreign function has one canonical address across the linked image, so two pointers taken to the same function compare equal. A foreign function is a C designator, never a Titan closure: it cannot inhabit a Titan `function (...)` type, cross to Lua, or be boxed directly as a Titan callable.

## Public exports and source visibility

Exporting a `foreign function` (without `local`) makes it callable by other Titan modules via an ordinary `import`, both from ordinary Titan functions and from other foreign functions:

```titan
foreign function clamp_int(x: int, low: int, high: int): int
  if x < low then return low end
  if x > high then return high end
  return x
end

function clamped_percent(n: integer): integer
  return clamp_int(n, 0, 100)
end
```

- **Public exports** must use exportable C types ([Chapter 16](ffi.md#public-c-types-across-modules)). Compiled `.so` and `.a` providers record the exact C signature and expose the raw C address to importing Titan modules; Lua `require` cannot see or call foreign functions.
- **Local foreign functions** (`local foreign function`) stay private to their source module and direct explicit `.titan` source imports (`import "pkg.helper.titan"`). Compiled providers contain no local foreign entries.

### Generated `.titan.h` headers

Every module that defines a foreign function generates a compiler-owned `<module>.titan.h` header beside its generated C file (under `-o <dir>` when specified), alongside `<module>.ffi.h` for its C imports and `foreign type` typedefs. `.titan.h` declares the module's foreign function prototypes so explicit `.titan` source collaborators and native C code built in the same source tree can call them directly. Do not hand-edit `.ffi.h` or `.titan.h`; `titanc` owns both files and refuses to overwrite user-authored files at those paths.

## Body subset

Because a foreign function runs without a Lua state or GC frame, its body uses a dedicated, strictly C-only subset:

**Allowed:**

- parameters and C-typed locals (mutable pointers without an initializer default to `NULL`; scalars, aggregates, and all `const` locals require an initializer);
- calls to imported `ffi.*` functions, current-module foreign functions, imported public foreign functions, and `.titan`-imported local foreign functions;
- C field access, pointer/array indexing, C casts, `foreign T.sizeof`, `foreign T.alignof`, and C-mode operators;
- assignment statements, call statements, and C struct/union literals (`foreign T { ... }`);
- `do`, `if`/`elseif`/`else`, `while`, `repeat`, numeric `for` (with C numeric bounds and a nonzero step), `break`, `return`, and state-adopting `in <token> do ... catch ... [else ...] end` blocks (where `catch` is mandatory; only the raw-C `else` branch is optional—see [State scopes and synchronous callbacks](#state-scopes-and-synchronous-callbacks)).

**Rejected:**

- ordinary Titan module variables, functions, records, unions, methods, and builtins `L` and `M` (a foreign body can touch `lua_State *` only when an explicit C parameter or C declaration supplies one);
- `raise`, `catch`, `defer`, `case`, `for ... in`, lambdas, `{...}` constructors, `:` method calls, generic type arguments, `...`, spreads, `is`, `as string(n)`, `..`, `#`, `//`, `^`, `and`/`or`/`not`, `?`, `owned`, Arrays, Maps, and multiple returns.

### Zeroed locals

A foreign body cannot allocate Lua-owned `owned` userdata. The only allocation forms permitted inside a foreign body are direct local declarations that allocate **block-scoped automatic C storage** zeroed each time the declaration runs:

| Declaration in a foreign body | Storage |
| --- | --- |
| `local x = foreign T.new()` *(or `: T`)* | Zeroed automatic struct or union `T` |
| `local a = foreign T.new_array(N)` | Zeroed automatic `T[N]` *(positive literal or integer macro `N`)* |
| `local p: *T = foreign T.new_array(N)` *(or `: T[]`)* | Pointer to zeroed automatic `T[N]` |
| `local f = foreign F.new(N)` | Zeroed automatic FAM struct `F` with `N` trailing elements *(nonnegative literal `N`)* |

Passing a mutable local aggregate or fixed array to a C pointer parameter passes its address:

```titan
foreign import "time.h"

local foreign function default_year(): int
  local date = foreign tm.new()
  date.tm_year = 126
  return date.tm_year + 1900
end

function year(): integer
  return default_year()
end
```

Any allocation requiring GC ownership—such as a dynamic `.new_array(count)` or an allocation returned from the function—is rejected inside a foreign body.

### Literals, operators, and sequencing

Literals and operators inside a foreign body follow C99 rules directly:

- `true` and `false` have C type `_Bool` (`1` / `0`); string literals have type `const char *` with static storage; `nil` is contextual `NULL` (an unannotated `local p = nil` is rejected—annotate `local p: *int = nil`).
- Numeric literals adapt to an explicit C target type when in range (`local wide: long long = 5`, `return 0`, `ffi.malloc(16)`), and otherwise use unsuffixed C99 literal types (`int`/`long`/`long long` for decimal, including unsigned ranks for hex, `double` for floats).
- Pointer subtraction yields `ptrdiff_t`; relational and equality operators yield C `int` (`0` or `1`); `foreign T.sizeof` and `foreign T.alignof` yield C `size_t`. Conditions test C scalar truth (nonzero).
- Pointer dereferences, indexing, and C function-pointer calls emit raw C with **no NULL or bounds checks**, and C integer overflow/shift rules apply directly.
- Unlike C, Titan still guarantees strict left-to-right single evaluation of operands, callees, and arguments before each operation or call.

## State scopes and synchronous callbacks

When a C library calls back synchronously on the same OS thread into a `foreign function` belonging to the **same module image** that published the scope—for example an event-loop pump, parser callback, or immediate-mode GUI hook—that `foreign function` can re-enter ordinary Titan code safely without `lua_pcall` or manual Lua stack manipulation by using a **state scope**.

Two built-in opaque C types (requiring no `foreign import` in Titan, and also declared in `<titan/scope.h>` for authored C) govern publication and adoption:

- **`foreign titan_scope`:** Storage for one active publication at a time. Allocate it with `foreign titan_scope.new()` as an automatic local or a record's native field. A `titan_scope` cannot be copied; read its current token through its read-only `.token` field while published.
- **`foreign titan_scope_token`:** An ordinary copyable opaque value (target-sized: `uintptr_t`, `const void *`, and two `uint64_t` fields—32 bytes on 64-bit native targets, 24 bytes on `wasm32`) passed to C (for example inside a callback's `void *userdata` struct) so a `foreign function` in the publishing module image can adopt the publishing Lua state.

### Publishing a state scope (`in <scope> do ... end`)

In ordinary Titan code, `in <scope> do ... end` publishes the current Lua state through `scope`—which must name a mutable `titan_scope` local, an `owned *titan_scope` local, module variable, or field (a `const` owner too: it is never rebound, and the storage it owns stays mutable), or an embedded record field (raw `foreign *titan_scope` pointers, `const` scope storage, and temporaries are rejected)—for the dynamic extent of the block, and retracts it (clearing `scope.token` if it still holds that publication) on every exit, including `return`, `break`, and `raise`:

```text
local scope = foreign titan_scope.new()
in scope do
  ctx.token = scope.token
  ffi.c_library_pump(ctx)
end
```

- Nested publications in the same module are allowed: each `in` binds its own publication slot, and an adopting callback may target either an inner or still-live outer publication's token.
- Publishing fails if the scope is already published or if the per-state publication pool is exhausted.
- A token's lifetime must never exceed the `lua_State` that published it (`lua_close`). Delivering a retracted token, a token from another OS thread, or a token to a `foreign function` in a different module image is refused safely without touching foreign thread state.

### Adopting a scope in a `foreign function`

Inside a `foreign function` in the publishing module image, `in <token> do ... catch ... [else ...] end` adopts the Lua state named by `token` (a `titan_scope_token` value). Both the `do` body and the `catch` handler are mandatory; only the raw-C `else` branch is optional:

```text
local foreign function on_event(ud: *void, code: int): int
  local ctx = ud as *CallbackCtx
  local handled: int = 0
  in ctx.token do
    handle_event(code as integer)
    handled = 1
  catch
    record_error(error, traceback)
    return -1
  else
    return -2
  end
  return handled
end
```

- **Full Titan in `do` and `catch`, raw C in `else`:** Inside the `do` and `catch` bodies, ordinary Titan syntax, closures, module functions, records, allocations, `defer`, `raise`, and `catch` are available; the optional `else` block returns to restricted raw-C syntax and runs when adoption is refused (retracted, stale, foreign-thread, or resource-exhausted) or when the adopted bodies fault (uncaught error).
- **Outer C locals and typed returns:** Adopted bodies can read and assign outer C locals from the enclosing `foreign function` (and observe any modifications in `else` even if the body faults). A `return` inside `do` or `catch` returns directly from the enclosing `foreign function` when its expression matches the C return type—including C aggregates with `const` members. Falling off the end continues after `end`.
- **Anti-escape safety (Rule A6):** Storage kept alive only by the adopted frame—Titan `string`s, `owned` C values, and addresses of block-local C variables (scalars, pointer out-parameters, aggregates, or arrays)—cannot implicitly escape through a `return` or a store into a C place of the enclosing `foreign function`. Copying an externally owned pointer remains allowed; an explicit cast is required if you intentionally assert external lifetime.
- **Pinned-stack coroutine yield restriction:** Adopted callbacks run on a non-yieldable pooled Lua callback thread, and Titan's stackful `coroutine.yield` raises (and `coroutine.is_yieldable` returns `false`) whenever yielding to a tag would suspend a coroutine stack holding a live `in <scope>` publication or an active `in <token>` adoption. A yield targeting an inner handler established entirely *inside* the adopted block remains valid; native state scopes do not impose the browser bridge's blanket `coroutine.resume`/`error`/`transfer` ban.

## Wrapping callbacks safely from Titan

Keep foreign functions small and private, and wrap the surrounding memory management and error handling in ordinary Titan functions:

```titan
local io = import "io"
foreign import "stdlib.h"

local foreign function compare_desc(left: const *void, right: const *void): int
  local a = (left as const *int)[0]
  local b = (right as const *int)[0]
  if a > b then return -1 end
  if a < b then return 1 end
  return 0
end

function sort_descending(values: {integer}): {integer}
  local n = #values
  local buf: owned int[] = foreign int.new_array(n)
  for i = 1, n do
    buf[i - 1] = values[i]
  end
  ffi.qsort(buf, n, foreign int.sizeof, compare_desc)
  local sorted: {integer} = {}
  for i = 1, n do
    sorted[i] = buf[i - 1]
  end
  return sorted
end

function main(args: {string}): integer
  local sorted = sort_descending({3, 1, 4, 1, 5, 9})
  for i = 1, #sorted do
    io.print(sorted[i])
  end
  return 0
end
```

Here `compare_desc` stays `local` and purely C, while `sort_descending` owns the GC-managed `owned int[]` scratch buffer, validates integer conversions at the Titan/C boundary, and returns an ordinary Titan `{integer}` Array.

When a C callback must invoke Titan code synchronously on the same OS thread within the publishing module image, use a [state scope](#state-scopes-and-synchronous-callbacks) (`titan_scope` / `in <token> do ... catch ... [else ...] end`), which is the same mechanism used by Titan's own native `titan.uv` (including inline Windows TTY producers such as `tty_set_mode` and `read_start`) and `titan.http` callback bindings. On the browser target, host-driven JS callbacks also support `browser.pin` and `titan_browser_call_sync` ([Chapter 18](browser-target.md#synchronous-c-callbacks)). Do not call arbitrary Lua API functions from an unmanaged C thread.
