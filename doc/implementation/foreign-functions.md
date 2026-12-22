# Foreign functions and state scopes

In Titan 0.7.0, `foreign function` declarations and `in <scope>` / `in <token>`
state scopes are typechecked by `src/titan-compiler/checker/raw.titan` and
`src/titan-compiler/checker/state_scopes.titan`, lowered through
`src/titan-compiler/lower/foreign.titan` and `lower/scopes.titan`, and emitted
by `src/titan-compiler/llvm/foreign.titan`, `llvm/adapters.titan`, and
`llvm/scopes.titan` over `src/bridge/clang.cpp` and `titan-runtime/abi3_values.c`.

---

## One checker, a restricted context

`checker/raw.titan` checks every `foreign function` inside a `RawContext`
using the same checker core as ordinary Titan functions, while restricting the
body to C-ABI-safe constructs:

- **Signature rules (`State:raw_signature`):** variadic `foreign function`
  declarations are rejected (`ForeignVariadic`). Every parameter and optional
  result must be a C type (`self:c_parameter`, `self:c_type`); passing or
  returning `titan_scope` by value is rejected (`ScopeCopy`). Public
  `foreign function` signatures are validated by `self:public_c` so they remain
  ABI-safe across binary provider boundaries.
- **Body rules (`State:raw_body`):** operates without an implicit `lua_State*`
  unless explicitly entered through an `in <token>` adoption block. Ordinary
  Titan GC allocations, `raise`, and non-raw Titan calls are rejected outside
  `in <token>`. Non-`void` bodies must return on all reachable paths
  (`MissingRawReturn`).
- **Reverse C-ABI adapters (`cmodel.Adapter.reverse`):** each `foreign function`
  maps an external C-ABI symbol (`cmodel.public_entry` for public,
  `cmodel.raw_entry` for local) to an internal LLVM body (`cmodel.raw_body`).
  `llvm/adapters.titan` passes the structural `cmodel.Prototype` witness to
  `src/bridge/clang.cpp` over `TLE\2`, so Clang emits the exact platform C
  calling-convention wrapper (struct-by-value, ABI registers, Windows/SysV/Wasm
  conventions) calling the LLVM body without writing any `.titan.h` file to
  disk.

### Unassignable results

`checker/c_values.titan` and `checker/c_storage.titan` enforce that C
aggregate returns containing `const`-qualified fields cannot be assigned into
existing lvalues (`const`-field C aggregate assignment is rejected; only
fresh initialization is permitted), matching ISO C semantics.

---

## Allocation and recovery storage

Inside a `foreign function`, C locals (`StorageClass.foreign_auto()`) live on
the native C stack frame (`alloca` in LLVM). When a `foreign function` enters
an `in <token>` adoption block, `checker/state_scopes.titan` records every
referenced enclosing C local in `Adoption.captures` (never boxing or copying
it; closures inside `in <token>` cannot capture enclosing raw C locals and
must copy them into an `in`-block local first, reporting `AdoptCapture`).

`llvm/scopes.titan` (`Flow:adopt`) passes an environment array of borrowed
pointers to those C locals plus a dedicated output buffer (for returning a C
value out of the adopted block) into `titan_adopt_invoke`, so the C stack
frame stays valid across Lua execution and `longjmp` refusal never reads an
uninitialized result.

---

## Source collaboration and binary isolation

Raw (`foreign function`) symbols obey Titan's source-collaboration boundary
(`checker/raw.titan:Frame:raw_designator` and `llvm/provider.titan`):

- **Direct `.titan` source imports (`import "m.titan"`):** expose local and
  public raw helpers and their ordered C headers (`CheckedModule:source_view()`).
  Direct calls to a raw helper across a `.titan` edge carry the helper's
  `RawSymbol`, collected `cmodel.Query` evidence, and every non-local public C
  entry named in the copied body so the consuming module requires those public
  entries just as the owner did.
- **Compiled binary providers:** expose only public `foreign function` symbols
  via `TTMD` and `<prefix>symbols`. Consumers resolve imported raw function
  pointers at module initialization via `abi.Helper.raw_bind()` checking exact
  counted `TAK\1` signatures against the provider (`<name>_key`), and private
  raw helpers are never reachable across binary DSO boundaries.

---

## State scopes

State scopes (`titan/scope.h`: `titan_scope` storage and `titan_scope_token`
opaque token) bridge Titan execution into synchronous C callbacks safely
without exposing raw `lua_State*` pointers across C APIs.

- **Authenticated builtins (`checker/state_scopes.titan`):** only `titan_scope`
  and `titan_scope_token` authenticated by the active `target.tpk` pack's
  `titan/scope.h` carry `cmodel.Builtin.scope_storage()` /
  `cmodel.Builtin.scope_token()`. Copying `titan_scope` storage by value is
  rejected (`ScopeCopy`); callers pass `.token` instead.
- **Publishing (`in <storage> do ... end`):** `Frame:publish` requires a
  mutable `titan_scope` local, an `owned *titan_scope` local, module variable,
  or field (`const` or not, since the owned storage remains mutable), or an
  embedded record native field (rejecting raw `foreign *titan_scope` pointers,
  `const` scope storage, and temporaries), automatically adds `titan/scope.h` /
  `titan_scope_token` to the module's foreign unit, and emits
  `StatementKind.publish` carrying the storage type so lowering reads an owner
  from any place. `llvm/scopes.titan`
  (`Flow:publish_scope` / `Flow:retract_scope`) publishes the storage via
  `titan_scope_publish` (`titan-runtime/titan.c`) bound to the module's
  non-interposable hidden `scope_identity` (`<prefix>source_owner`), snapshots
  the token bytes, and guarantees retraction via `abi.Helper.scope_retract`
  (which calls `titan_scope_unpublish` in `titan-runtime/titan.c`, delegating
  to `titan_scope_retract`) on every exit path (normal exit, `return`,
  `break`, or Lua error).

### ABI 3 scope adoption

Inside a `foreign function`, `in <token> do ... catch ... [else ...] end`
re-enters the Lua state associated with an active `titan_scope_token` (see
[State scopes](../language/foreign-functions.md)):

1. `llvm/scopes.titan` (`Flow:adopt`) calls `titan_scope_reserve()`
   (`titan-runtime/abi3_values.c`) to obtain the stack-frame reserve count and
   invokes `titan_adopt_invoke(token, scope_identity, reserve, adopter_fn, env)`
   in **`titan-runtime/titan.c`** (`titan_adopt_enter` / `titan_adopt_invoke`,
   lines `5049–5063`).
2. `titan_adopt_invoke` (`titan.c`) validates that `token` matches an active
   publication owned by the calling module's physical `scope_identity` and
   currently running on the same OS thread / active coroutine; if the scope
   was already retracted, belongs to another module, or is suspended on another
   coroutine, `titan_adopt_invoke` refuses without touching `L`.
3. When accepted, `titan_adopt_invoke` establishes the single `TITAN_SETJMP`
   protection guard, runs the outlined `<prefix>adopt_<ordinal>` body with
   full Titan/Lua access, closes any rooted temporary slots via
   `titan_values_close` (`Flow:leave_adoption`), and runs the **mandatory**
   nested `catch` handler if Titan code raises an error. The optional raw
   `else` branch handles scope refusal or a fault inside the adoption/catch
   boundary (`TITAN_ADOPT_FAULT`).
