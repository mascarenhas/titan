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
- **Current ABI 3 lowering (`llvm/adjustments.titan:41`):** `llvm/adjustments.titan`
  lowers `array_freeze` through `Image:array_copy` (`llvm/arrays.titan` →
  `titan_vector_copy` in `titan-runtime/abi3_values.c:650`), always preserving
  the `const {T}` immutability invariant safely without promising in-place
  copy elision in emitted machine code. `tir.effects` therefore treats every
  freeze as an allocation that can collect.

- **Dynamic boundary checks:** crossing from `value` into `{T}` or `const {T}`
  emits `types.Adjustment.array_check(qualifier)` (`Image:check_array`) so
  Lua callers cannot pass a mutable Array where `const {T}` is required or
  mutate a frozen `const {T}` Array.
