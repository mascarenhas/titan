# Code completion

In Titan 0.7.0, code completion is a stateless, zero-I/O query layered cleanly
on top of `driver.Session:analyze`, `src/titan-compiler/analysis/completion.titan`,
`src/titan-compiler/resolver/catalog.titan`, and
`src/titan-compiler/checker/observations.titan`.

---

## Generation contract and zero-I/O catalog

1. An editor calls `Session:analyze(request, cancel)` to produce an immutable
   `analysis.Analysis` snapshot (`generation = N`) backed by a `resolver.Graph`.
2. During analysis, `resolver/catalog.titan` (`Catalog` / `Captured`) records
   the exact source files, resolved `checker.Imported` views, public module
   catalog, and Clang `cmodel.Answer` for each checked module.
3. When the editor calls `Session:complete(CompletionRequest(base, overlays, caret), cancel)`:
   - `driver.titan` verifies `request.base == current.analysis` (rejecting
     stale generations with `StaleGeneration`).
   - `analysis/completion.titan` prepares a disposable transformed buffer
     (`Prepared(file, hole, replacement, context, resume)`), classifying the
     caret context (`lexical`, `type_name`, `dot`, `colon`, `foreign`, or
     `import_name`) and inserting a synthetic identifier hole at the caret
     while skipping comments, string literals, and long brackets cleanly.
   - `resolver` reassembles only the edited file with its sibling folder
     contributors and invokes `checker.observe(module, imports, target, hole,
     cancel, foreign_config, catalog, public_catalog)` directly against the
     captured `cmodel.Answer` and `public_catalog`—performing **zero disk reads
     and zero Clang worker calls**.

---

## Checker observation points

`src/titan-compiler/checker/observations.titan` runs the ordinary typechecker
with a `Probe(hole, lookup, items)` attached (`checker/modules.titan:run`):

- When checking reaches the synthetic `hole` span in expression position
  (`expressions.titan`), member access (`members.titan`), method call,
  record/struct literal field (`c_values.titan`), type annotation
  (`declarations.titan`), foreign `ffi.*` lookup (`c_calls.titan`,
  `c_types.titan`), or `import "..."` string (`import_name`), the probe
  records exact typed `Suggestion`s (`name`, `SuggestionKind`, formatted
  signature `detail`, owner key, scope depth, declaration order, and
  `types.Document?`).
- `checker.observe` stops short of emitting a `CheckedModule` and returns
  `checker.Observation(lookup, has_issues, suggestions)`.

---

## Candidate ranking and detached results

`analysis/completion.titan` transforms `Observation` into a detached
`analysis.Completion(quality, context, replacement, candidates)`:

- `Quality` reports `complete()`, `partial()`, or `unresolved()`.
- Each `Candidate` carries `name`, `CandidateKind` (`local_var`, `module_var`,
  `parameter`, `func`, `method`, `static_func`, `field`, `record_type`,
  `union_type`, `interface_type`, `variant`, `type_alias`, `module_name`,
  `foreign_decl`, `keyword`), `detail`, `owner_key`, `lookup_key`, `context`,
  `scope_depth`, `order`, and detached `types.Document?`.
- `Prepared:original_byte(offset)` maps transformed offsets back to the
  caller's original buffer byte range (`analysis.Range`) without retaining any
  AST or checker state.
