# Const values and `const` / `const?` Arrays

Titan separates binding immutability (`const x`, `const` record fields,
`const` module variables) from container-element immutability (`const {T}`
frozen immutable Arrays and `const? {T}` read-only Array views). In Titan
0.7.0, these rules live in `src/titan-compiler/checker/declarations.titan`,
`checker/expressions.titan`, `checker/statements.titan`, `checker/linear.titan`,
`checker/relations.titan`, `llvm/arrays.titan`, and `llvm/adjustments.titan`.

---

## Checker rules for declarations

- **Const locals and parameters (`Binding.is_const = true`):** cannot be
  assigned after initialization (`checker/expressions.titan`).
- **Const module variables (`DeclKind.variable(is_const = true, ...)`):**
  - An initialized `const x = expr` (including explicit `const x: T? = nil`)
    can never be reassigned anywhere—including inside a module's root
    `do ... end` initializer (`ConstModuleVariable`).
  - Only an initializer-less `const x: T?` (`init == nil`) may be assigned
    inside its own module's root `do ... end` initializer (both directly as
    `x = ...` and qualified as `M.x = ...`), and never outside the root
    initializer.
  - Const module variables cannot be mutated by importing modules.
- **Const record fields and interface fields (`Field.is_const = true`):**
  `const` record fields cannot be written after record construction
  (`checker/records.titan`). Interface fields are always read-only (written
  without a `const` keyword) and **require a `const` field** on the satisfying
  concrete record
  ([Direct structural satisfaction](interfaces.md#direct-structural-satisfaction)),
  capturing boxed field snapshots when wrapped
  ([Wrapper representation](interfaces.md#wrapper-representation)).

---

## Array relations and linear-use analysis

Every Array type carries a `types.Qualifier`:

- **`Qualifier.mutable()` (`{T}`):** mutable elements and length.
- **`Qualifier.view()` (`const? {T}`):** read-only view accepting `{T}`,
  `const {T}`, or `const? {T}` with zero copy (`types.Adjustment.view()`).
  Elements and length cannot be mutated through a view, though another mutable
  alias may still mutate the underlying Array.
- **`Qualifier.immutable()` (`const {T}`):** shallowly immutable Array
  guaranteed to have no live mutable aliases to its own backing container.

### Linear freeze (`checker/linear.titan`)

Converting a mutable `{T}` into `const {T}` (`arr as const {T}` or passing a
mutable Array into a `const {T}` sink) is analyzed by
`src/titan-compiler/checker/linear.titan` and lowered in
`lower/expressions.titan:494`:

- **Consumption proof (`array_freeze(in_place)`):** `checker/linear.titan`
  sets `in_place = true` when its narrow consumption proof establishes that
  no surviving mutable alias exists, and `in_place = false` otherwise.
  A builder must be frozen in the block that declares it, by its last use in the
  function. A read, a capture or a `defer` that mentions it anywhere later
  withdraws the proof, and so does a freeze inside a nested block, which a loop
  could run twice. Titan has no `goto`, so nothing else runs a block again
  without also making a new builder.
- **Lowering (`llvm/adjustments.titan`), the same with `--opt` and `--no-opt`:**
  - `array_freeze(true)` calls `titan_array_cached_metatables` and
    `titan_array_freeze` in `titan-runtime/titan.c`. The source proves that the
    metatables exist, so the freeze neither allocates nor raises, and
    `tir.effects` classes it as a write.
  - `array_freeze(false)` calls `titan_vector_copy`, an allocation that can
    collect and raise.
- **Finalizers:** all mutable Arrays share a metatable, so `gc.finalizable` on one
  of them also marks every mutable Array made later. A builder frozen in place
  leaves that metatable and never runs the callback. A copied source keeps it.

### Qualifier checks and element types

- **Runtime checks:** a written cast or test from `const? {A}` to `{B}` or
  `const {B}` uses `types.Adjustment.array_check(qualifier)`. Crossing from
  `value` uses the plan `Conversion.strict` or `Conversion.dynamic`. Arguments
  from Lua have no plan: the entry wrapper (`llvm/entries.titan`) calls
  `Image:check_array` itself. All of them test the actual qualifier with
  `titan_vector_backing`, so a mutable Array cannot pass where `const {T}` is
  required, nor the reverse.
- **Element types:** `array_freeze` and `array_check` may change the element type
  too. `State:consistent` in the checker decides which pairs are allowed, for
  `as`, `is` and implicit freezes alike. `verifier/adjustments.titan` checks only
  the two qualifiers, as it checks only the container kind of a `view`. It does
  not repeat the element test, because nothing depends on it: elements keep their
  values and tags, and each read checks the type that it is read at
  ([Dense Arrays](dense-arrays.md#exact-and-generic-call-paths)).
- **Writers:** neither plan installs a writer. A copy or a freeze in place gives a
  `const` Array, which has none. A checked view keeps the writer, and so the
  element type, that the Array was built with.
