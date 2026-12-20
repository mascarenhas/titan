# Syntax, semantic types, and checked graphs

In Titan 0.7.0's self-hosted compiler, mutable plain-table ASTs and
`typedecl.lua` are completely replaced by **three separate immutable Titan data
layers** built from closed nominal `union`s and `const` `record`s:

1. **Parsed syntax (`src/titan-compiler/syntax.titan`):** `FileSyntax`,
   `ModuleSyntax`, `Decl`, `DeclKind`, `TypeSyntax`, `TypeKind`, `Stmt`,
   `StmtKind`, `Expr`, `ExprKind`, `Identifier`, and `Comment`. Built once by
   `parser.parse`, never mutated by later passes.
2. **Detached semantic descriptors (`src/titan-compiler/types.titan`):**
   `Type`, `Owner`, `OwnerKind`, `Binder`, `Scheme`, `Signature`, `Callable`,
   `Field`, `Variant`, `Export`, `Layout`, `Storage`, `InterfaceSnapshot`,
   `Adjustment`, `Conversion`, `Witness`, `LinkInput`, `LinkGroup`, and
   `Document`/`DocKey`. Carries zero syntax spans, resolver handles, or live
   Clang objects so interfaces serialize cleanly into `TTMD` and detach safely
   for editor snapshots.
3. **Elaborated checked module (`src/titan-compiler/checker/checker.titan`):**
   `CheckedModule`, `Binding`, `StorageClass`, `Function`, `Closure`,
   `RawSymbol`, `RawFunction`, `Block`, `Statement`, `StatementKind`,
   `PlacePlan`, `Expression`, `ExpressionKind`, `IteratorPlan`, `CaseArm`,
   `Handler`, and `Fact`. Emitted once by `checker.check` and consumed
   read-only by `lower` (to build semantic `tir.TirModule`) and `lint`.

Every syntax node carries a `source.Span` (`src/titan-compiler/source.titan`)
holding `(file: SourceFile, first: integer, limit: integer)` byte offsets.
Structural dispatch uses Titan's exhaustive `case ... when ...` over closed
unions rather than runtime `_tag` strings or dynamic visitor tables.

---

## Parsed syntax (`src/titan-compiler/syntax.titan`)

- **Top-level declarations (`Decl` / `DeclKind`):** `import_module`,
  `import_header`, `raw_func`, `c_alias`, `alias`, `record_type`,
  `union_type`, `interface_type`, `func`, `method`, `static`, `variable`.
- **Statements (`Stmt` / `StmtKind`):** `scope`, `publish`, `adopt`,
  `catch_block`, `deferred`, `raise_error`, `bind`, `assign`, `branch`,
  `case_of`, `while_loop`, `repeat_loop`, `numeric_for`, `iterate`,
  `break_loop`, `return_values`, `call`.
- **Expressions (`Expr` / `ExprKind`):** `name`, `literal`, `constructor`,
  `c_type`, `c_literal`, `cast`, `type_test`, `lambda`, `type_apply`,
  `method_ref`, `dots`, `dots_count`, `spread`, `subset`, `unary`, `binary`,
  `group`, `call`, `named_call`, `member`, `index`.
- **Type annotations (`TypeSyntax` / `TypeKind`):** `nil_type`, `boolean`,
  `integer`, `float`, `string`, `value`, `named`, `qualified`, `applied`,
  `grouped`, `callable`, `array`, `qualified_array`, `map`, `option`,
  `c_name`, `c_pointer`, `c_array`, `owned`, `c_function`.

---

## Semantic types (`src/titan-compiler/types.titan`)

- `types.Type` is a closed union covering `nil_type`, `boolean`, `integer`,
  `float`, `string`, `value`, `option`, `array(Qualifier, Type)`,
  `map(Type, Type)`, `nominal(Owner, args)`, `callable(Signature)`,
  `parameter(Binder)`, `foreign(cmodel.CType)`, and `owned(cmodel.CType)`.
- Parameter names live only on declarations (`types.Callable`), never on
  `types.Signature`, so names never affect type equality, callable adjustment,
  or structural `abi.callable_key` keys—while erased export/requirement keys
  (`abi.export_key` / `declaration_key` in `abi/keys.titan:222–234`) **do**
  include formal value parameter names because named calls depend on them.
- `types.Field.logical_index` is zero-based (`0..declared_fields - 1`) to match
  `TitanRuntimeField.logical_index` and `titan.reflect` directly without
  adjustment.
- `types.Layout` records nominal storage (`uv_count`, byte `size`, `alignment`,
  and ordered `types.Storage.traced(slot)` / `Storage.native(offset, size,
  alignment)` entries) computed by `src/titan-compiler/abi/layout.titan`
  during `physical` lowering.

---

## Dataflow across passes (no in-place AST mutation)

Passes never attach underscore decoration fields onto AST tables. Each phase
produces its own immutable typed representation:

| Phase | Input | Output |
| --- | --- | --- |
| `parser` | `source.SourceFile` | `syntax.FileSyntax` |
| `checker.assemble` | `name: string`, `const {syntax.FileSyntax}` | `diagnostic.Result<\|syntax.ModuleSyntax\|>` |
| `checker.check` | `syntax.ModuleSyntax`, `const {checker.Imported}`, `target.TargetSpec`, `cmodel.Queries?`, `diagnostic.Cancel`, ... | `diagnostic.Result<\|checker.Check\|>` (`CheckedModule`, `issues`, `facts`) |
| `lower.build` | `checker.CheckedModule` | semantic `tir.TirModule` |
| `physical.lower` | verified semantic `tir.TirModule` | `diagnostic.Result<\|verifier.VerifiedModule\|>` (verified physical `tir.TirModule` with `abi.Rep`, homes, roots, barriers) |
| `llvm` | `verifier.VerifiedModule` | `TLB\1` / `TLE\2` stream → `backend.ObjectSet` |

---

## The cost of adding a node or type

Every layer is represented as a closed Titan `union`. Note that Titan's `case`
statement allows partial matches or `else` arms, so adding a new variant only
produces a compile error at closed exhaustive `case` sites without `else`—every
pass switching on that union must still be audited:

- **Adding a `syntax.DeclKind` / `StmtKind` / `ExprKind` / `TypeKind` variant:**
  update `syntax.titan`, the parser slice in `src/titan-compiler/parser/`, the
  corresponding `checker/` slice, `analysis/analysis.titan` (if it introduces
  a declaration/definition), and `lint/walk.titan`.

- **Adding a `types.Type` or `types.Export` variant:** update `types.titan`,
  `checker/relations.titan`, `abi/abi.titan`, `abi/keys.titan` (`TAK\1`),
  `metadata/{encode,decode,inventory,validate}.titan` (`TTMD`), `physical.titan`,
  `verifier/`, and `llvm/{values,entries,adjustments,reflection}.titan`.
- **Adding a `tir.Op` or `tir.Term` variant:** update `tir/{tir,operands,effects,dump}.titan`,
  `lower/`, `verifier/`, `physical.titan`, and `llvm/`.
