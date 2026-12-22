# Explicit `.titan` source imports and local visibility

An ordinary `import "foo"` consumes only a module's public surface (and prefers
a matching compiled provider when available). An explicit source import
`import "foo.titan"` selects source explicitly, exposes `foo`'s private
collaboration view (`local` declarations, private record/union fields and
variants, `local foreign function` helpers, and ordered C headers), and binds
the two modules into the same compiled image. In Titan 0.7.0, this boundary is
enforced across `src/titan-compiler/syntax.titan`, `resolver/`, `checker/`,
`metadata/`, `build/certificates.titan`, `build/foreign.titan`,
`titan-runtime/abi3_values.c`, and `titan-runtime/titan.c`.

---

## Loader result and module views

- **Edge normalization (`src/titan-compiler/syntax.titan:normalize_import`):**
  detects a trailing `.titan` suffix before standard-library shorthand
  expansion, returning `(canonical_name, source_required = true)`.
- **Resolver enforcement (`src/titan-compiler/resolver/graph.titan`):** when
  `source_required` is true, the resolver refuses compiled-provider fallback
  and resolves the module strictly from source (`resolver/sources.titan`).
- **Two distinct checker views (`src/titan-compiler/checker/checker.titan`):**
  - `Imported.public(view)` supplies only `types.InterfaceSnapshot` (used for
    all compiled providers and ordinary `import "foo"` edges).
  - `Imported.source(declared, private_entries, headers, raw_functions, private_docs)`
    is minted exclusively by `CheckedModule:source_view()`. Even if a caller
    supplies a richer `Imported` value, `checker` verifies the written `.titan`
    marker on the import edge before exposing private entries.
- **No transitive private leakage:** `CheckedModule:declared_interface()`
  excludes imported private shapes, and `CheckedModule:source_shapes()` keeps
  private owner overlays strictly as verification evidence for the direct
  importer rather than re-exporting them.

---

## Combined C environment inheritance

When module `A` writes `import "B.titan"`, `B`'s ordered `cmodel.Header`
directives (and `cmodel.TypeDef` C aliases) from `B:source_view()` prepend
into `A`'s `cmodel.Environment` (`src/titan-compiler/checker/foreign.titan`):

- Each inherited `cmodel.Header` keeps its original `origin` file path so
  quoted `#include "local.h"` directives continue resolving relative to `B`'s
  source directory rather than `A`'s.
- Ordinary non-`.titan` imports (`import "B"`) never inherit `B`'s C headers
  or private `local foreign function` helpers.
- `A` asks for the layout of every C type that `B`'s public and private
  entries hold by value (`State:imported_declarations` with an inherited
  `CImport`), as `need_layout` would for a written C type. `A` lays out
  `B`'s private records and unions and passes C structs through `B`'s
  functions without ever naming them. Pointees stay unasked unless they are
  callable prototypes.
- A declaration that `A` requires from any owner, including one reached
  only through a value, gets the same layout queries for the C values its
  signature, variable, alias, raw prototype, or Interface members carry
  (`State:required_layouts`, before `ForeignUnit:finish`). Record and union
  shapes are not walked, because they lay out their own fields. Without
  headers, `A` reports `ImportedCType` for such a struct. The state-scope
  builtins attach the pack's `titan/scope.h` (`State:need_layout`).

---

## Incremental certification and runtime isolation

- **Incremental builds (`build/certificates.titan`, `build/foreign.titan`):**
  `Job:recipe` hashes `dep.source_required` and, when true, includes the
  dependency's private collaboration digest (`view.copies_digest` /
  `private_key(checked)` in `build/foreign.titan:1–20`), so editing a private
  declaration, layout, or `local foreign function` prototype in `B`
  invalidates `A`'s cached `.o` while leaving ordinary importers of `B`
  untouched. A mere local raw function **body** edit is not part of
  `private_key` (taking a raw address depends only on the declaration);
  however, `Job:foreign_key` (`build/foreign.titan:62–77`) hashes the exact
  source spans of any cross-module raw bodies that the checker actually
  selected for a direct call copy.
- **Runtime same-image isolation (`titan-runtime/abi3_values.c` + `titan.c`):**
  explicit `.titan` source edges call `titan_source_import` (`abi3_values.c`),
  which copies `TitanRuntimeImport` with `edge->direct` set to the hidden
  `<prefix>source_owner()` result, and `titan_runtime_check` (`titan.c`)
  enforces `edge->direct == module`, refusing canonical module state published
  by a different physical provider image (see
  [Static vs dynamic dependency wiring](codegen-overview.md#static-vs-dynamic-dependency-wiring)).
