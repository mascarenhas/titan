# Unions

Tagged `union` types carry a closed set of named variants with optional
positional or named payload parts, matched exhaustively with `case ... when`.
In Titan 0.7.0, unions are parsed in `src/titan-compiler/parser/declarations.titan`
and `statements.titan`, checked in `src/titan-compiler/checker/unions.titan`,
verified in `src/titan-compiler/verifier/variants.titan`, lowered in
`src/titan-compiler/lower/cases.titan` and `physical.titan`, and emitted in
`src/titan-compiler/llvm/unions.titan` and `llvm/union_reflection.titan`.

---

## AST and parser lowering

- `syntax.DeclKind.union_type(name, variants, type_parameters)` holds
  `syntax.Variant(span, is_local, name, parts)` where each `syntax.VariantPart`
  carries an optional `name: Identifier?` and `annotation: TypeSyntax`.
- `syntax.StmtKind.case_of(subject, arms, otherwise)` holds `syntax.CaseArm`
  records (`name`, `is_named`, `bindings: const {CaseBinding}`, `body`); the
  parser rejects duplicate named part bindings (`DuplicateCasePart`).

---

## Type descriptors

`checker/unions.titan:46–53` assigns deterministic **0-based variant tags:
all public variants first in declaration order, followed by any `local`
variants in declaration order** (even when public and `local` variants are
interleaved in source). While `syntax.Variant` carries `is_local`,
`types.Variant` does not—visibility lives on the export projection, and
`types.Export.union_type(owner, variants, total, scheme)` carries `total`
(the full declared variant count) even in a public view. It serializes cleanly
into `TTMD` and exposes runtime arena metadata through
`llvm/union_reflection.titan` (`__titan_reflection`, `TitanReflectionModule`).

- Public unions may declare `local` variants; external consumers importing the
  union from a compiled provider see only the public variants (while `total`
  still records the full variant count) and cannot construct or exhaustively
  match hidden variants without an `else` arm.
- Union variants expose constructor functions (`U.Variant(...)` on the union's
  statics table) checked through the standard callable and named-argument
  pipeline.

---

## Case checking and control flow

`checker/unions.titan` elaborates `case` statements into
`checker.StatementKind.case_of(subject, arms, otherwise, exhaustive,
uses_inventory)`:

- Verifies that `subject` has a nominal `union` type (or generic instantiation
  of one) and rejects duplicate `when` arms for the same variant.
- Checks positional vs. named `CaseBinding` lists against the matched variant's
  declared parts, creating fresh immutable/mutable `checker.Binding`s scoped to
  each arm's `Block`.
- Computes `complete = matched == total` (all declared variants matched by
  explicit `when` arms). `uses_inventory` is recorded **only** when `complete`
  is true **and** `exits:stronger_than(unmatched)` (that is, the closed match
  actually proves termination or definite assignment that would not hold with
  an unmatched path—an independently returning `else` branch can eliminate
  the closed-count obligation; see
  [Binary compatibility](binary-compatibility.md#construction-and-closed-union-proofs)).
- Dead-code / reachability analysis merges control flow across all reachable
  arms and the optional `else` branch.

---

## Generated case dispatch

`lower/cases.titan` and `llvm/unions.titan` lower union construction and
`case` dispatch directly into LLVM IR:

- **Representation:** a union value is a Lua `Udata` (`abi.Rep.collectable()`)
  whose metatable is installed by the declaring module via
  `abi.Helper.union_install()`, sized to the exact extent of the active variant
  (`abi.variant_layout`). Byte `0` of its native payload holds the 0-based
  `unsigned int` variant tag, followed by variant-specific native fields;
  GC-traced variant parts occupy traced user-value slots (see
  [Native nominal storage](nominal-storage.md)).
- **Dispatch:** `llvm/unions.titan` loads the `unsigned int` variant tag from
  payload byte `0` and emits an LLVM `switch` jumping directly to each
  matching arm's block (unpacking traced slots and native offsets for that
  variant's `CaseBinding`s). When a `case` binding crosses a protected region,
  `lower/recovery.titan` carries it in `Activation` or a rooted stack slot.
- **Unmatched path (`lower/cases.titan`):** when an `else` arm is absent and
  the `case` is not a closed exhaustive proof, unmatched tags fall through
  cleanly to the join block; the unmatched path becomes `unreachable` only for
  a closed exhaustive `case` with no continuing alternate.
