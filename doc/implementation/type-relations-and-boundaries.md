# Type relations and boundaries

All static type relations, coercions, casts, type tests, and boundary guards
are owned by `src/titan-compiler/checker/relations.titan` and
`checker/casts.titan`, producing immutable `types.Conversion` and
`types.Adjustment` plans consumed verbatim by `physical.titan`,
`llvm/adjustments.titan`, `llvm/casts.titan`, `llvm/values.titan`, and
`llvm/entries.titan`.

---

## Consistency, widening, and explicit conversions

`checker/relations.titan:conversion(from, to)` classifies single-step
conversions:

- **Identity:** `from:same(to)` → `Conversion.identity()`.
- **Numeric widening / narrowing:** `integer -> float` widens via
  `Conversion.int_to_float()`; explicit `float -> integer` narrows via
  `Conversion.strict(integer)` (requiring exact integral value at runtime).
- **Boolean truthiness vs. `value -> boolean`:**
  - Branch conditions (`if cond then`, `while`, `repeat`, `not`) evaluate
    truthiness via `Conversion.test(boolean)` (`nil`, `false`, zero C scalars,
    C `false`, and `NULL` C pointers are falsy; non-zero C values and other
    Titan values are truthy; see [FFI truthiness](../language/ffi.md)).
  - Typed sinks (`local b: boolean = v`, `return v`, call arguments) from
    `value` emit `Conversion.strict(boolean)` (strict boolean tag check, never
    permissive truthiness).
- **Options (`T?`):** `nil` or `T` wraps into `T?` via `Conversion.wrap(T?)`;
  unwrapping `T? -> T` emits `Conversion.present()`.
- **Dynamic `value` boundary:** any guardable Titan type boxes into `value`
  (`Conversion.wrap(value)`); unboxing `value -> T` emits
  `Conversion.strict(T)`.
- **Array views (`State:widening`):** `{T}` and `const {T}` widen to
  `const? {T}` with zero copy (`Adjustment.view()`); `{T} -> const {T}` uses
  linear freeze analysis ([Const values](const-values.md#array-relations-and-linear-use-analysis)).
- **Interfaces and callables:** concrete nominal → interface wraps via
  `Adjustment.wrapper(actual, expected)`
  ([Interfaces](interfaces.md#frozen-conversion-and-adapter-plans));
  compatible function types adjust via `Adjustment.callable(adapter)`
  ([Closure adjustment wrappers](closure-adjustment-wrappers.md#relation-contract-nil_fill_result)).
- **Generics:** erased generic instantiation boundaries insert focused casts
  and adapters ([Generics](generics.md#focused-cast-and-adapter-insertion),
  [Container views and presence](generics.md#container-views-and-presence)).

---

## Dynamic coercion

At the Lua → Titan entry boundary (`_titanentry_lua` in
`src/titan-compiler/llvm/entries.titan`), coercive dynamic conversion delegates
to `titan_dynamic_scalar` (Lua truthiness for `boolean`, exact integral
conversion via `luaV_tointegerns(..., F2Ieq)` for `integer`—never
`lua_tointegerx`, which would accept numeric strings—and exact `lua_type`
checks for strings/tables/nominals), whereas `_titanentry_strict` and
Titan-internal `value -> T` conversions enforce strict Titan type identity
([Lua interop internals](lua-interop-internals.md#dynamic-boundary-conversion)).

---

## Checked C scalar conversions

Conversions between Titan numeric/boolean/string types and C FFI types
(`Conversion.foreign(ct)`, `Adjustment.from_foreign(target)` in
`llvm/adjustments.titan` and `llvm/entries.titan`) use Clang-probed C scalar
widths and signedness:

- `integer -> C integer` checks target range before truncating/narrowing;
  unsigned/signed boundaries follow the exact `cmodel.CType.integer(rank, bits,
  signed)` properties from `target.tpk`.
- `C float` (`f32`) travels as raw `i32` bitcast at the ABI 3 boundary to
  avoid unwanted NaN quieting or double-rounding.
- `TValue` and `Udata*` authenticated from `pack:lobject.h` convert directly
  via `Conversion.to_tvalue` / `from_tvalue` / `to_udata` / `from_udata`
  without crossing an arbitrary foreign-struct boundary.

---

## Failure contract and FFI boundary

Every failing runtime guard (`Image:require`, `Wrapper:check`,
`abi.Helper.value_failure()`) raises a located Lua error naming the expected
type and the exact `.titan` file, line, and column of the conversion or entry
declaration. Unverified C pointers (`void *`, raw C structs, non-`pack:lobject.h`
pointers) are never implicitly treated as Lua GC objects, and `owned *T` /
`owned T[]` /

`string` borrows keep their GC owners rooted across every C call
([Closure adjustment wrappers](closure-adjustment-wrappers.md#runtime-eligibility-and-fallback)).
