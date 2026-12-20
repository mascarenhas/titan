# Lexer and parser

In Titan 0.7.0, lexing and parsing are implemented in the pure-Titan folder
module `src/titan-compiler/parser/` (`parser.titan`, `lexical.titan`,
`declarations.titan`, `statements.titan`, `expressions.titan`,
`signatures.titan`, `comments.titan`, `errors.titan`) using `titan.peg`
(LPegLabel). The grammar produces immutable `syntax.FileSyntax` values
(`src/titan-compiler/syntax.titan`) with exact `source.Span` byte ranges and
labeled syntax errors.

---

## Architecture and grammar slices

- **`parser/lexical.titan`:** tokenizes keywords (`syntax.reserved_words`),
  identifiers, integer/float/string literals (including long-bracket strings
  and escapes), operators, and comments.
- **`parser/comments.titan`:** captures every short (`--`) and long
  (`--[=[...]=]`) comment into `syntax.FileSyntax.comments` as immutable
  `syntax.Comment` records for `checker/documentation.titan` and
  `lint/directives.titan`.
- **`parser/declarations.titan` & `signatures.titan`:** parse top-level
  `import`, `foreign import`, `foreign function`, `foreign type`, `type`,
  `record`, `union`, `interface`, `function`, methods, statics, module
  variables, generic `<|...|>` binders, variadic `...: T`, and flexible
  return tails.
- **`parser/statements.titan` & `expressions.titan`:** parse blocks, control
  flow, `case ... when`, `do ... catch ... end`, `defer`, `in <scope>`,
  `raise`, named calls, spreads and subrange spreads (`...expr`,
  `...expr[first, last]`, `...[first, last]`), vararg count (`#...`), C struct
  literals (`foreign T { ... }`), `is`/`as` casts, and lambdas.
- **`parser/errors.titan`:** maps LPegLabel failure labels to user-facing
  `diagnostic.Diagnostic` messages with exact `source.Span` locations.

### Non-reentrancy

Unlike Titan 0.6's Lua parser with module-global line/comment tables, Titan
0.7.0's `parser.parse` and `parser.parse_request(file, cancel)` carry **zero
process-global mutable state**: the compiled `peg.Pattern` is immutable and
each parse invocation owns its local capture state, so concurrent or nested
parses (for example across cooperative tasks or multiple `driver.Session`
instances) are completely reentrant and isolated.

---

## Location tracking

`src/titan-compiler/source.titan` defines `source.SourceFile` (holding
`display_path`, `canonical_path`, `revision`, `bytes`, and LF line-offset
tables built eagerly in `SourceFile.new`) and `source.Span(file, first, limit)`
(1-based inclusive start byte, exclusive end byte).

- `Span:line_column()` binary-searches the line-offset table on demand when
  formatting diagnostics, emitting DWARF `DILocation` records in `llvm/`, or
  reporting lint findings.
- `Span:text()` extracts the substring from `file.bytes` via `strings.sub`.

- Every syntax node (`Decl`, `Stmt`, `Expr`, `TypeSyntax`, `Identifier`,
  `Comment`) carries its `source.Span`, keeping syntax and semantic validation
  cleanly separated ([The type checker](checker.md#elaboration-and-capture-classification)).
