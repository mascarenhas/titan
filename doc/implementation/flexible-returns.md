# Flexible return tails (`...: T`)

Titan functions, methods, statics, and lambdas may declare a homogeneous
flexible return tail (`(A, B, ...: T)`), returning zero or more trailing values
of type `T` after their fixed results. In Titan 0.7.0, flexible returns are
checked by `src/titan-compiler/checker/expansion.titan` and `checker/calls.titan`,
lowered by `src/titan-compiler/lower/runs.titan`, verified by
`src/titan-compiler/verifier/runs.titan` and `verifier/tail_abi.titan`, and
emitted by `src/titan-compiler/llvm/tails.titan`, `llvm/run_sinks.titan`, and
`llvm/entries.titan`.

---

## One finite/open result demand

Every multi-value expression context in Titan—`local` bindings, multiple
assignments, `return` statements, call argument lists, and Array/Map
constructors—computes a single unified demand (`checker/expansion.titan`):

- **Finite demand (`wanted = k`):** the caller needs at most `k` results.
  Fixed results cover `1..#fixed`; if `k > #fixed`, the flexible tail supplies
  up to `k - #fixed` values (filling `nil` for absent optional/value slots
  when the callee returns fewer). If `k <= #fixed`, the callee receives
  `wanted = 0` for its flexible tail and skips materializing tail elements.
- **Open demand (`wanted = -1` / `LUA_MULTRET`):** the call sits in the final
  position of a `return`, a variadic call, or an Array constructor sink, so
  all trailing values flow directly into the caller's flexible destination or
  run sink (`lower/runs.titan`, `llvm/run_sinks.titan`).

### Declared call shape versus visible call shape

When a flexible-returning call appears inside a parenthesized expression
`(f())` or a non-final list position `f(), x`, its total demand collapses to
`1` value: for a signature with `#fixed >= 1`, the first fixed result satisfies
that demand and the flexible tail receives `wanted = 0`; for a tail-only
signature (`#fixed == 0`), the single-result context demands `wanted = 1`
flexible element (`max(0, 1 - #fixed)`). Only the unparenthesized final
position exposes the full multi-value flexible return shape.

---

## ABI 3 calling convention and `flex_dest`

In the ABI 3 native calling convention (`src/titan-compiler/abi/abi.titan`),
a function with a flexible return tail receives two hidden trailing arguments:

```
(..., flex_dest: ptr, wanted: i32)
```

- `flex_dest` points to a caller-owned `TitanVarg*` descriptor (`llvm/tails.titan`,
  see [Seven `TitanVarg` structs](variadic-parameters.md#seven-titanvarg-structs-one-per-ctype))
  sized for the caller's demanded capacity (or up to 200 elements for an open
  call; closed packs in `llvm/protection.titan:capacities` reserve only their
  exact fixed suffix).
- `wanted` specifies how many flexible elements the caller can accept (with
  `0` meaning none).
- Inside the callee, `return` writes at most `wanted` tail elements into
  `flex_dest`'s native backing (updating `n_args` via `Image:set_count`); the
  caller publishes any returned GC-bearing tail roots into its rooted Lua
  stack frame via `Flow:publish_tail`
  ([Values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport)).
- Across protected `catch`/`defer` regions (`llvm/protection.titan`),
  flexible return values are preserved cleanly in `Activation` while pending
  cleanup runs ([Unwinding through `finally`](error-handling.md#unwinding-through-finally)).

---

## Lua-stack entries

In `_titanentry_lua` and `_titanentry_strict` (`src/titan-compiler/llvm/entries.titan:237,275`):

- The entry wrapper computes `titan_flex_want(L, #fixed)` (`abi3_values.c:959`):
  `LUA_MULTRET` (`-1`, up to the 200-element cap) when the Lua call expects
  open results, or `max(0, nresults - #fixed)` capped at 200 for finite Lua
  call demand.
- It allocates a `TitanVarg*` buffer for the demanded flexible tail, calls the
  native body with that demand, checks stack space via `luaL_checkstack`,
  pushes all fixed results followed by `0..n_args-1` flexible tail elements
  onto `L`, and returns `#fixed + n_args`.


### Choosing the Lua VM result request

When Titan calls a Lua function or unbranded callable value (`llvm/relays.titan`,
see [Calling function values](codegen-overview.md#calling-function-values)):

- Finite caller demand passes the exact finite result count `nresults = wanted`
  to `lua_callk`.
- Open caller demand (for example forwarding into a flexible return, variadic
  argument tail, or Array literal spread) passes `LUA_MULTRET`, reads the
  returned range `[base .. L->top)` on the Lua stack, validates each element
  strictly against the expected tail type, and writes it into the caller's
  `TitanVarg*` or run sink ([Spread expressions](spread-expressions.md#generated-carrier-and-result-run)).

---

## Serialization and ABI boundary

`types.Signature.flex: types.Type?` serializes into `TTMD` public interfaces
and enters `abi.callable_key` (`TAK\1`), so adding, removing, or changing a
flexible return tail type changes the module's runtime compatibility key and
prevents ABI mismatch across separately compiled providers.
