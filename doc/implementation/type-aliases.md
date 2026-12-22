# Transparent type aliases

Type aliases (`type Name = T`) are transparent synonyms for their underlying
types, while preserving optional owner-namespace lookup when aliasing a
nominal type (including a bare alias of a generic nominal owner, which
forwards type arguments at use sites; parameterized alias declarations like
`type Box<|T|> = ...` are not supported—see
[Transparent type aliases](../language/types.md#transparent-type-aliases)). In Titan 0.7.0, aliases
are parsed in `src/titan-compiler/parser/declarations.titan`, resolved in
`src/titan-compiler/checker/declarations.titan` and `checker/c_aliases.titan`,
and serialized in `src/titan-compiler/metadata/`.

---

## Frontend and resolution

- **Syntax (`src/titan-compiler/syntax.titan`):**
  - `syntax.DeclKind.alias(name: Identifier, annotation: TypeSyntax)` for
    Titan type aliases.
  - `syntax.DeclKind.c_alias(name: Identifier, annotation: TypeSyntax)` for
    C `foreign type` typedef declarations (emitted as ordered `cmodel.TypeDef`
    entries inside `cmodel.Environment` so Clang sees them in source order).
- **Cycle detection and transparency (`checker/declarations.titan`):**
  top-level alias declarations are staged before member signatures and bodies.
  Direct or mutual alias cycles are rejected statically. Once resolved, an
  alias expands to its underlying `types.Type` everywhere in type equality,
  subtyping, generics, and ABI 3 `TAK\1` structural keys—an alias never creates
  a distinct nominal identity.
- **Owner namespaces:** when an alias refers to a `record` or `union`, using
  the alias in expression position (`Alias.static_fn`, `Alias(...)`,
  `Alias.Variant(...)`) forwards to the underlying nominal owner's static
  members and constructors.

---

## Serialization, navigation, and completion

- **Public interfaces (`TTMD`):** `types.Export.alias(name, target)` is
  serialized into the declaring module's `types.InterfaceSnapshot` so
  importing modules resolve `m.Alias` across compiled providers and
  [source imports](source-import-visibility.md#loader-result-and-module-views).
- **Editor navigation and completion (`analysis/analysis.titan`,
  `checker/observations.titan`):** `index_declarations` indexes alias
  definitions under `name .. "\0type"` for go-to-definition and hover, and
  `checker/observations.titan` emits `CandidateKind.type_alias()` suggestions
  for both local and imported public aliases.
- **ABI invariance:** because `abi.export_key` / `abi.callable_key` (`TAK\1`)
  operate on expanded underlying types, replacing a type spelling with an
  identical transparent alias preserves binary compatibility (note that for
  exported functions, `abi.export_key` still binds formal value parameter
  names; see [Binary compatibility](binary-compatibility.md#abi-3-runtime-views)).
