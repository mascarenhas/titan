# Generics

Titan uses **erased generics**: generic functions, methods, records, unions,
and interfaces compile to a single native body whose type parameters erase to
their runtime carrier (`value` / boxed `TValue`, or interface constraint
representation), with focused runtime casts and adapters inserted at
instantiation boundaries. In Titan 0.7.0, generics span:

- `src/titan-compiler/types.titan` (`types.Binder`, `types.Scheme`,
  `types.Type.parameter`, `types.erase`),
- `src/titan-compiler/checker/generics.titan`, `checker/equations.titan`, and
  `checker/reconstruction.titan`,
- `src/titan-compiler/physical.titan` (`Carriers:erase`, erased boundary guards),
- `src/titan-compiler/llvm/adjustments.titan`, `llvm/projections.titan`, and
  `llvm/reflection.titan`.

---

## Type parameters, constraints, and inference

`checker/generics.titan`, `checker/equations.titan`, and
`checker/reconstruction.titan` resolve generic declarations and call sites:

- Explicit type arguments (`f<|integer, string|>`, `Box<|integer|>`) bind
  directly against `types.Scheme.parameters` (scoped by `types.Scheme.binder`)
  and check every optional interface constraint (`T: Interface`).

- Omitted type arguments at call sites are inferred by collecting structural
  type equations from argument types and expected return context
  (`checker/equations.titan`), solving them deterministically
  (`checker/reconstruction.titan`), and verifying all constraints before
  elaborating the call.
- Every solved instantiation is recorded on the elaborated `checker.Expression`
  so downstream passes never re-run constraint solving or unification.

---

## Container views and presence

Generic containers and optional types preserve soundness under erasure:

- **Arrays (`{T}`, `const {T}`, `const? {T}`):** mutable `{T}` is invariant in
  `T`, while `const? {T}` (read-only view) and `const {T}` enforce element
  access discipline across generic boundaries without copying when a view
  suffices (`types.Adjustment.view()`, `array_freeze()`, `array_check()`).
- **Maps (`{K:V}`):** invariant in both key and value types; reads from an
  erased generic map unbox through focused boundary casts.
- **Options (`T?`):** because a type parameter `T` may itself be instantiated
  with an optional or `nil`-bearing type, `T?` under erasure carries boxed
  `TValue` presence checks (`abi.Rep.boxed()`) while concrete native C options
  use dedicated native `{ present, value }` snapshots.

---

## Focused cast and adapter insertion

Because a generic body operates on erased representations (`types.erase(ty,
outer_scheme, member_scheme)`), `physical.titan` and `llvm/adjustments.titan`
insert minimal boundary transitions at the exact points where concrete and
erased types meet:

- **Passing concrete arguments into an erased generic call:** boxes direct
  scalars (`i64`, `f64`, `i32`, `collectable`) into `TValue` slots (or wraps
  a concrete nominal into its constraint interface when constrained).
- **Receiving results from an erased generic call or generic nominal field
  read (`llvm/projections.titan`):** unboxes/checks the returned `TValue`
  back to the caller's instantiated concrete type (`Image:component`), or
  constructs an adjustment wrapper when the instantiated type is a callable or
  interface.
- **Reading what constrained code stored:** `T: I` erases to `I`, so an element,
  field or part that generic code stores is an `I` wrapper. The container is
  shared rather than converted, and it has no record of the type argument.
  The reader therefore accepts the wrapper, as described in
  [reading a concrete type](interfaces.md#reading-a-concrete-type).
- **Callables over a constrained parameter:** are relayed at the exact applied
  witness, as described in
  [closure adjustment wrappers](closure-adjustment-wrappers.md#callables-over-a-constrained-parameter).
- **Generic closures (`llvm/provider.titan`):** captured bindings inside a
  generic function erase their capture types via `types.erase(capture.ty,
  outer, member)` before emitting `TitanTransferEntry` descriptors.

---

## Runtime reflection and metadata

Erased generic records and unions share a single canonical metatable and
`TitanReflectionModule` descriptor per declaration (`llvm/reflection.titan`),
recording `types.Scheme` binders in `TTMD` and using `abi.export_key` (erased
`TAK\1`) for runtime load-time compatibility checks alongside
`abi.declared_export_key` (declared `TTMD` inventory) for compile-time
projection checks and incremental certification.
