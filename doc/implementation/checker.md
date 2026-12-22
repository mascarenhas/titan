# The type checker

The self-hosted type checker lives in the folder module
`src/titan-compiler/checker/` (`checker.titan` plus focused slices for
`modules`, `declarations`, `signatures`, `scopes`, `statements`, `expressions`,
`calls`, `casts`, `closures`, `records`, `unions`, `interfaces`, `generics`,
`equations`, `reconstruction`, `relations`, `initializers`, `loops`, `linear`,
`literals`, `members`, `native_fields`, `operators`, `recovery`, `strings`,
`foreign`, `raw`, `state_scopes`, `c_*`, `dependencies`, `documentation`, and
`observations`). It consumes an immutable `syntax.ModuleSyntax` assembled from
one or more parsed `syntax.FileSyntax` units and produces an immutable
`checker.CheckedModule` (together with `diagnostic.Issue`s and optional
detached `checker.Fact`s) consumed by `lower` ([Code generator: overview](codegen-overview.md)),
`analysis` (detached hover/definition/references/completion for editors), and
`lint`.

The checker does not mutate syntax nodes: it constructs a separate **elaborated
graph** where every implicit conversion, callable adjustment, finite extra call
projection, iterator plan, capture list, and storage class is explicit.
Downstream `lower`, `verifier`, `physical`, and `llvm` passes consume these
decisions directly without re-running semantic type relations.

---

## Entry point and contract

```titan
function checker.assemble(name: string, files: const {syntax.FileSyntax}): diagnostic.Result<|syntax.ModuleSyntax|>
function checker.check(module: syntax.ModuleSyntax, imports: const {checker.Imported},
                       target: target.TargetSpec, queries: cmodel.Queries?,
                       cancel: diagnostic.Cancel, foreign_config: checker.ForeignConfig?,
                       public_catalog: checker.Catalog?,
                       visibility: checker.LocalVisibility?): diagnostic.Result<|checker.Check|>
function checker.observe(module: syntax.ModuleSyntax, imports: const {checker.Imported},
                         target: target.TargetSpec, hole: source.Span,
                         cancel: diagnostic.Cancel, foreign_config: checker.ForeignConfig?,
                         catalog: cmodel.Answer?,
                         public_catalog: checker.Catalog?): diagnostic.Result<|checker.Observation|>
```

- `checker.assemble` combines one flat file or one folder module's selected
  main and contributors into a `syntax.ModuleSyntax` (enforcing main-only
  module initializers).
- `checker.check` checks the module against pre-resolved `checker.Imported`
  views (`Imported.public(view)` for binary/ordinary imports, or
  `Imported.source(...)` via `CheckedModule:source_view()` strictly for written
  `.titan` source edges). C headers and `foreign import` directives are queried
  through the detached `cmodel.Queries` interface (backed by the Clang 23.1
  `TCQ\6` worker; see [FFI internals](ffi-internals.md)) using the optional
  `foreign_config` (`-I`/`-D` roots and defines). Optional `public_catalog` and
  `LocalVisibility` callbacks let `resolver` supply closed-world visibility
  policies without live filesystem coupling.
- `checker.observe` runs disposable completion probes without a `cmodel.Queries`
  service: `resolver/catalog.titan` (`Catalog`/`Captured`) supplies pre-captured
  `cmodel.Answer` (`catalog`) and `public_catalog` snapshots so
  `analysis/completion.titan` executes with zero disk or Clang I/O.
- `CheckedModule` exposes detached views: `declared_interface()` (the
  `types.InterfaceSnapshot` serialized to `TTMD`), `source_view()` (private
  source-collaboration view), `imported_layouts()`, `source_shapes()`, and
  `local_surface()` (public members of local nominals for `titan.reflect`).

---

## Process-global state

Titan 0.7.0 has **zero process-global checker state**: there is no global
`types.registry` or `driver.imported`. Every `checker.check` / `checker.observe`
call builds a fresh local `State`, resolves nominal types and imports solely
from the explicit `imports` and `target` parameters, and returns detached
immutable outputs. Multiple sessions for different targets (native and browser)
can run in the same process without invalidating or sharing state.

---

## Staged checking sequence

`src/titan-compiler/checker/modules.titan` checks a module in deterministic
passes:

1. **Top-level inventory & imports (`declarations.titan`, `foreign.titan`):**
   registers imports (`Imported.public` / `Imported.source`), detects duplicate
   top-level names, builds the ordered `cmodel.Environment` (inheriting ordered
   C headers from direct `.titan` source imports), and batches any pending
   `cmodel.Query` items to Clang 23.1 via `TCQ\6`.
2. **Type aliases and nominal headers (`declarations.titan`, `records.titan`,
   `unions.titan`, `interfaces.titan`, `c_aliases.titan`):** resolves
   transparent type aliases (checking for cycles), record fields, union
   variants, interface members, and generic `types.Scheme` binders.
3. **Signatures (`signatures.titan`, `raw.titan`):** resolves parameter and
   return types for all functions, methods, statics, and `foreign function`
   declarations before checking any body, allowing arbitrary mutual recursion.
4. **Bodies and module initializer (`statements.titan`, `expressions.titan`,
   `initializers.titan`):** elaborates every function body and the root
   `do ... end` initializer into `checker.Block` / `checker.Statement` /
   `checker.Expression`, validating definite initialization, module-variable
   initializer dependencies, and `const` mutability.
5. **Linear freeze, dependency collection, and documentation
   (`linear.titan`, `dependencies.titan`, `documentation.titan`):** plans
   in-place vs. copy array freezes, collects `checked.requirements` and
   `checked.imported_layouts()`, attaches detached `types.Document` entries,
   and seals the immutable `CheckedModule`.

---

## Lexical scopes and bindings

`src/titan-compiler/checker/scopes.titan` manages nested lexical `Scope` chains
(replacing the legacy mutable `symtab.lua`). Each declared variable, parameter,
or loop binding allocates an immutable `checker.Binding(name, ty, is_const,
storage, span, borrow)`.

### Definite assignment

- Local `const` and non-optional bindings must be initialized before use;
  uninitialized optional locals (`local x: T?`) default to `nil`.
- Top-level `const` module variables with an initializer (including explicit
  `= nil`) cannot be reassigned anywhere; only an initializer-less `const x: T?`
  may be assigned inside its own module's root `do ... end` initializer
  ([Const values](const-values.md#checker-rules-for-declarations)).
- `checker/initializers.titan` checks initialization order across module
  variables (`InitializerDependency`) and records consumer construction and
  closed-union proofs ([Binary compatibility](binary-compatibility.md#construction-and-closed-union-proofs)).

### Non-fallthrough analysis

`Frame.dead` tracks control-flow reachability through `return`, `break`,
`raise`, `if`/`elseif`/`else`, `case ... when`, loops, and `catch` blocks. A
non-`void` function (and a non-`void` `foreign function`) that can reach its
closing `end` with `not frame.dead` is rejected statically.

---

## Elaboration and capture classification

Rather than mutating syntax nodes in place, the checker builds an immutable
elaborated tree in `src/titan-compiler/checker/checker.titan`:

- **Source semantic bindings:** every identifier, member, method, or static
  reference resolves to an explicit `checker.Binding`, `types.Callable`,
  `types.Field`, `cmodel.Declaration`, or `RawSymbol` (recording detached
  `checker.Fact` entries for editor hover/definition/references).
- **Capture flags (`checker/closures.titan`):** assigns `StorageClass`
  (`local_value`, `captured_cell`, `stable`, `recovery`, `loop_control`,
  `foreign_auto`) and collects `Closure.captures` in deterministic first-use
  order (including bindings forwarded only to deeper nested closures).
- **Conversions and adjustments (`checker/relations.titan`):** wraps every
  implicit conversion, `value -> boolean` strict guard vs. branch truthiness
  test, `as` cast, `is` test, interface wrap/unwrap, and callable adjustment in
  explicit `types.Conversion` / `types.Adjustment` nodes
  ([Type relations and boundaries](type-relations-and-boundaries.md)).
- **Generic `for ... in` tuple elaboration (`checker/loops.titan`):**
  elaborates every `for ... in` loop into `checker.IteratorPlan` (`values`,
  `slots`, `signature`, `state`/`initial`/`next_control` adjustments,
  `bindings`, and optional `ClosePlan`).
- **Syntax candidates and semantic validation:** parser constructs such as
  callable/record calls, named calls, spreads, and `ffi.*` expressions remain
  pure syntax in `syntax.titan` until validated semantically here
  ([Lexer and parser](lexer-parser.md)).
