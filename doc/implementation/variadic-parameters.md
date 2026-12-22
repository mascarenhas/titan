# Variadic input parameters (`...`)

Titan supports homogeneous typed variadic input parameters (`...: T`) on
functions, methods, statics, and lambdas, together with `...` / `...[first, last]`
forwarding and `#...` length queries. In Titan 0.7.0, variadic inputs span
`src/titan-compiler/checker/expansion.titan`, `checker/signatures.titan`,
`lower/runs.titan`, `verifier/tail_abi.titan`, `verifier/runs.titan`,
`llvm/tails.titan`, `llvm/run_sinks.titan`, and `llvm/entries.titan`.

---

## Titan `...: T` vs. C variadic `...`

Titan variadic signatures (`types.Signature.vararg: types.Type?`) are completely
distinct from C variadic prototypes (`cmodel.Prototype.variadic: boolean`):

- **Titan `...: T`:** carries a single typed element `T` passed through a
  typed `TitanVarg*` descriptor (`vararg_desc`, `vararg_start`) in the ABI 3
  native calling convention.
- **C `...` (`foreign import`):** carries untyped C variadic arguments lowered
  with default C argument promotions through Clang C-ABI adapters
  (`llvm/adapters.titan`, `src/bridge/clang.cpp`). A `foreign function`
  declaration cannot be variadic (`ForeignVariadic`).

---

## Shared finite/open expression-list demand

`checker/expansion.titan` resolves `...` using the same finite/open demand
model as flexible returns and spread expressions
([Flexible returns](flexible-returns.md#one-finiteopen-result-demand),
[Spread expressions](spread-expressions.md#checker-planning)):

- **Finite position (e.g. `local a, b = ...` or fixed parameter slots):**
  projects fixed elements `1..k` from the vararg descriptor, supplying `nil`
  (when allowed by optional/value sinks) if fewer than `k` arguments were passed.
- **Open tail position (final item of a call argument list, `return`, or
  array/map constructor):** forwards the entire remaining slice of the vararg
  descriptor (adjusting element types if required) without materializing an
  intermediate Array.
- **`#...` (`syntax.ExprKind.dots_count`):** computes `n_args - start` from
  the descriptor's total `n_args` and the separate `start` native parameter
  (`llvm/tails.titan`).

---

## Seven `TitanVarg` structs (one per `ctype`)

`src/titan-compiler/llvm/tails.titan` (`family(ty)`) maps the variadic element
type `T` to one of seven typed descriptor structures probed from `target.tpk`
(`runtime_layout`):

| Element type `T` | Descriptor struct |
| --- | --- |
| `integer` | `TitanVargInteger` |
| `float` | `TitanVargFloat` |
| `boolean` | `TitanVargBoolean` |
| `string` | `TitanVargString` |
| `{E}` (Array) or `{K:V}` (Map) | `TitanVargArrayOrMap` |
| `record`, `union`, `interface`, `owned *T` / `owned T[]` | `TitanVargNominal` |
| `value`, callable, `T?`, generic parameter, or other boxed | `TitanVargValue` |

Each `TitanVarg*` C struct (`titan-runtime/titan.h:550–586`) contains **only**
two fields: `lu_byte n_args` (total backing count, capped at `TITAN_VARARG_MAX
= 200`) and the typed element pointer `args`. `start` is never a struct field—it
travels as a separate native `int` parameter so forwarding a subslice never
mutates a shared descriptor. For flexible return buffers, LLVM appends a
separate 32-bit demand word *after* the `TitanVarg*` struct and aligns the
backing store (`llvm/tails.titan:tail_size`, `want_field`).


---

## Lua entry vararg collection

In `_titanentry_lua` and `_titanentry_strict` (`src/titan-compiler/llvm/entries.titan`),
extra arguments on the Lua stack past the fixed parameters are validated and
copied into a stack-allocated `TitanVarg*` buffer before calling the native
body:

- Coercive `_titanentry_lua` applies Lua coercions to each element; strict
  `_titanentry_strict` enforces exact Titan types.
- For indirect calls through function values, `llvm/relays.titan` dispatches
  through the fast native path when `TAK\1` matches (passing the descriptor
  directly) or unpacks the descriptor onto the Lua stack for fallback calls
  ([Calling function values](codegen-overview.md#calling-function-values)).

---

## GC discipline: descriptor pointers and untraced payloads

`src/titan-compiler/verifier/tail_abi.titan` and `llvm/tails.titan` enforce
strict GC safety on variadic descriptors
([Values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport)):

- The `TitanVarg*` struct and its typed backing array live in caller-owned
  native stack storage (untraced by Lua GC).
- Whenever the variadic element type `T` is GC-bearing (`collectable` or
  `boxed`), the caller anchors every GC element in a contiguous range of
  rooted Lua stack slots (`Image:dynamic_root` / `Flow:tail_root`, addressed
  by byte offset from `L->stack` via `Image:stack_slot` so stack growth never
  invalidates roots) for the full duration of the call.
- A callee reading from `...` may borrow elements directly while the caller's
  roots stay live; storing a read element into a local or passing it across a
  further call anchors it in the callee's own root slot.
