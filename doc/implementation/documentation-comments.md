# Documentation comments

Titan doc comments (`---` triple-dash leading comment blocks and `--`
continuation lines) attach structured Markdown prose and `@tag` entries to
modules, functions, variables, records, fields, unions, variants, interfaces,
methods, statics, and type aliases. In Titan 0.7.0, documentation parsing and
attachment live in `src/titan-compiler/parser/comments.titan`,
`src/titan-compiler/checker/documentation.titan`, `src/titan-compiler/types.titan`,
and `src/titan-compiler/metadata/`.

---

## Lexical capture and attachment

- `parser/comments.titan` records every comment token in `syntax.FileSyntax.comments`
  as a `syntax.Comment(span, body, is_long, starts_block, follows_code, next_token)`
  with zero mutation of declaration nodes.
- `checker/documentation.titan` (`Documents`) associates contiguous leading
  `---` comment blocks with the immediately following declaration (or with the
  module itself when a doc block carries an `@module` tag).
- `parse_doc(text)` normalizes CRLF/CR line endings, splits the opening prose
  into `summary` (up to the first sentence-ending `.`/`?` followed by
  whitespace, or first newline) and `description`, and parses `@tag` lines
  (`@param`, `@return`, `@field`, `@usage`, `@see`, `@module`, etc.) into
  detached `types.Document(summary, description, tags: const {types.Tag})`
  values.
- `@field <name> ...` tags on a record or interface doc comment automatically
  synthesize per-field `types.Document` entries (inheriting `@usage` and `@see`
  links from the owner) when the field lacks its own inline doc comment.

---

## Detached serialization and hover delivery

- **Zero live AST pinning:** `types.Document` contains only plain strings and
  `types.Tag(name, value)` pairs—no `source.Span` or file handles.
- **Public vs. private docs:** `Documents` keeps `public` (`const {types.NamedDoc}`)
  and `private` docs separately. Public docs serialize into the module's
  `TTMD` `types.InterfaceSnapshot` keyed by `types.DocKey:pack()`, so compiled
  providers (including installed SDK modules) deliver full hover and completion
  documentation without needing source files on disk.
- **Hover and completion (`analysis/analysis.titan`, `checker/observations.titan`):**
  `checker.Fact.documentation` and `analysis.Candidate.documentation` carry
  the resolved `types.Document?` directly to `driver.Session:analyze` and
  `driver.Session:complete`.
