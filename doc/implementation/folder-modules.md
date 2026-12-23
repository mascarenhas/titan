# Folder modules

Folder modules are a source-discovery and compilation-unit feature owned in
Titan 0.7.0 by `src/titan-compiler/resolver/sources.titan` and
`src/titan-compiler/checker/modules.titan` (`checker.assemble`). They let one
logical module be assembled from several sibling `.titan` files without
changing Titan's syntax/type model, checker scopes, ABI 3 module protocol, or
runtime loader.

For logical module `M`, the driver derives the slash path `P` and final
component `B`. A flat source is `P.titan`; a folder source has the required
main `P/B.titan` plus every other immediate regular `*.titan` sibling. Each of
these logical filenames is a family whose target variants
`name.<label>.titan` are selected per compilation target before anything else
happens; [Target source selection](target-source-selection.md) owns the
grammar, the selection rows, and the probes. Below, "the main" and "a
contributor" mean the selected member of the family.

## Tagged source resolution

`Sources:select` (`src/titan-compiler/resolver/sources.titan`) returns
`diagnostic.Result<|resolver.Selection|>`, making representation and privacy
decisions explicit:

```titan
record Member
  const display_path: string
  const canonical_path: string
end

record Unit
  const name: string
  const files: const {Member} -- main first, followed by bytewise-sorted contributors
  const output_stem: string   -- canonical logical "P" (flat) or "P/B" (folder)
  const installed: boolean
end

union Selection
  missing()
  selected(Unit)
end
```

`Selection.missing()` means a clean miss. An apparent flat child whose
immediate parent directory holds any member of the parent's main family fails
with a `FolderConstituent` diagnostic (naming the parent logical module, the
existing parent main file, and the requested flat constituent), and failure to
enumerate an already selected folder returns a hard `diagnostic.Result.failed`
error. These distinctions matter because a selected or blocked result must not
silently fall through to a flat candidate or a later source root.

For each source-root entry, `Sources:select`:

1. probes the folder main family (`P/B.<suffix>.titan` in
   `SourceLabel:suffixes(false)` order) for a regular file;
2. if one is selected, calls `Sources:folder` to enumerate its directory,
   classify every immediate regular `.titan` name with `SourceLabel:select`
   (a stacked or mis-cased label is a hard error), remove the whole main
   family, select the highest-priority member per remaining logical filename,
   drop `Selection.inactive` families, sort the selected logical filenames with
   `sort_names` (unsigned-byte heap sort), and return main followed by
   contributors;
3. otherwise probes the flat family of `P.titan`;
4. before accepting a nested flat source, probes its immediate parent's main
   family with `SourceLabel:suffixes(true)` (every label, applicable or not);
   if any member exists the lookup fails with `FolderConstituent`;
5. otherwise accepts the flat source or proceeds to the next root.

Testing the requested folder form before the flat form is what permits a real
deeper folder module such as `pkg/service/worker/worker.titan` even when
`pkg/service/worker.titan` contributes to `pkg.service`. Conversely, the
parent marker alone does not block a missing child: the privacy result exists
only when the requested flat constituent itself has an applicable member. The
any-label parent check keeps a folder's default contributors private on a
target for which the folder has no main and is itself absent.

The source resolver runs only after ordinary compiled-module lookup for a
dependency has missed (unless `--source-first` or `--test` is active), so
compiled providers keep precedence. Explicit CLI roots pass
`explicit_root = true` so they skip binary selection and the implicit SDK
source fallback, using the same folder/flat resolver over authored `--tree`
roots. An import marked `source_required` (written with `.titan`) takes the
same canonical resolver path under its stripped logical name, but a clean miss
is terminal and no compiled lookup or fallback occurs. In-memory test and
embedding hosts use `resolver.memory(...)`, which feeds the same
`resolver.Sources` logic over virtual file maps.

## Source descriptors are not AST nodes

`resolver.Unit` is resolution metadata; there is no contributor namespace or
per-file scoping wrapper in `syntax.ModuleSyntax`. `Sources:parse` calls the
reentrant `parser.parse(source_file)` independently for each `Member` using
its real `display_path` and `canonical_path`, producing one
`syntax.FileSyntax` per file, and hands the array to `checker.assemble`.

Independent parsing preserves exact `source.Span` coordinates and prevents
token or comment boundaries from flowing between files.

Assembly order (`src/titan-compiler/checker/modules.titan`, `checker.assemble`) is:

1. `main.declarations` in parser order;
2. contributor declarations in unsigned-byte order of their logical filenames
   (`.titan` included, target label removed) and their parser order;
3. `main.initializer` stored once as `ModuleSyntax.initializer`.

`parser.parse` stores a module's trailing `do ... end` (or `do ... catch ... end`)
initializer directly in `syntax.FileSyntax.initializer`. `checker.assemble`
rejects any contributor whose `tree.initializer` is non-nil at its `do` span
with `ContributorInitializer` (`module initializer is only allowed in the
folder main source '…'`). Nested block statements remain ordinary descendants
inside function bodies.

The unsigned-byte comparator (`earlier` / `sort_names` in
`resolver/sources.titan`) compares `string.byte` values and shorter prefixes,
not locale collation. Ordered interface data remains ordered: module-member,
record-field, and union-variant arrays are never alphabetized.

## One checker invocation and one identity

After assembly, `resolver/graph.titan` marks logical name `M` as
`State.visiting()` for cycle detection and calls `checker.check` once with the
assembled `syntax.ModuleSyntax`, its resolved `checker.Imported` inputs,
`target.TargetSpec`, and optional `cmodel.Queries`.

This produces one immutable `checker.CheckedModule` (stored in
`resolver.SourceModule(unit, tree, checked)` on `resolver.Graph.ordered`): one
scope, one declared/erased interface, one nominal-owner set, one dependency
closure, and one `main` decision. A top-level `local` declaration is
consequently module-private across all contributors, never file-private. An
import in any contributor enters the one direct-dependency set. Circularity
and graph identity remain keyed solely by `M`.

The selected main's directory (`unit.files[1]`) remains the checker's base
directory for quoted `foreign import`s. Because every contributor is an
immediate sibling of the main, a quoted `foreign import` from any contributor
resolves relative to that shared directory.

Every syntax node keeps its own `source.Span` (pointing to its originating
`source.SourceFile`), so duplicate-declaration diagnostics in
`checker/modules.titan` (`State:reserve_name`) cite the exact
`display_path:line:col` of both the later and earlier declarations across
files.

The checker reserves declarations in combined order (`State:reserve` in
`checker/modules.titan` and `checker/declarations.titan`), rejecting
duplicates in combined order before resolving types, imports, aliases,
records/unions, callable signatures, nominal members, module variables, and
bodies. This visitation schedule makes nominal owners, aliases, functions,
methods, and static functions visible across file boundaries regardless of
placement, while module-variable initializers still enforce combined-order
initialization frontiers. Folder composition therefore supplies the order but
no new visibility mechanism.

## One code-generation pass

The LLVM backend receives the assembled `CheckedModule` and emits one compiled
[object](codegen-overview.md#anatomy-of-a-generated-object) (plus optional
C-ABI adapter companions), never one unit per contributor.

Declaration-list passes iterate in index order (`1 .. #decls`), making the
declared composition order explicit.

Checker declaration staging never rearranges this list. Consequently duplicate
precedence, ordered interface members, module slots, module-variable
initialization, and code emission follow main/contributor source order even
though declaration visibility is broader.

The generated module name, mangled symbols, nominal type names, Lua registry
key, `_init`, `luaopen_*`, ABI marker, and serialized interface all derive
from logical name `M`, never a contributor basename. Public declarations from
contributors therefore occupy the same module member space and module
`Udata` as declarations from the main source.

Because declarations from several files compile into one module object, per-node
DWARF `DISubprogram` / `DILocation` records name each contributor's own file; see
[Mixed-source `#line`
attribution](codegen-overview.md#mixed-source-line-attribution).

## C, library, and program paths

`build/coverage.titan:object_filename` derives a module's `.o` path from
`unit.output_stem`, which is the canonical main's logical path even when a
main variant is selected. With `-o`, `build/stage.titan` reroots that stem
under the output directory (see [output-directory
routing](output-directory.md)); the table shows paths relative to the output
root:

| Form for `foo.bar` | Canonical `output_stem` | Compiled object | Companion C-ABI adapters when needed |
| --- | --- | --- | --- |
| flat | `foo/bar` | `foo/bar.o` | `foo/bar.<adapter>.o` |
| folder | `foo/bar/bar` | `foo/bar/bar.o` | `foo/bar/bar.<adapter>.o` |

Only one compile job runs per logical module, so contributors produce no
standalone object, generated header, or provider artifacts (Titan 0.7.0 emits
no on-disk `.c`, `.titan.h`, or `.ffi.h` files). In library mode the logical
module's object set joins the invocation-wide source union, and only logical
`foo.bar` has a `luaopen_foo_bar` entry in the provider (see
[Multi-module libraries](multi-module-libraries.md#provider-selection-for-a-library-invocation)
for provider naming). The provider and program link paths create their output
parent directories, so a dotted module under an external `--tree` does not
depend on source-shaped directories already existing in the working directory.
Archive `TTMD` metadata belongs to the one logical module object, never to its
contributors; see [Static compiled modules](static-compiled-modules.md).

Standalone entrypoint generation is logical-name based: `llvm/launcher.titan`
emits the synthetic `titan.launcher` object referencing `luaopen_foo_bar`
directly. Only the default executable path depends on the form
(`build/plan.titan:Job:product()` compares `unit.output_stem ~= slash(owner)`):

- flat source: `foo/bar` (or `foo/bar.mjs` on browser, `bin/foo.bar.exe` on Windows);
- folder source: `foo/bar__main` (or `foo/bar__main.mjs` on browser, `bin/foo.bar__main.exe` on Windows).

See [Linking a standalone program](driver.md#linking-a-standalone-program).
The `__main` sibling avoids colliding with the folder `foo/bar/`, including
when `--tree` is outside the current directory.

## Interface determinism and compatibility

Folder modules add no AST tag, `types.Type` variant, serialized descriptor
field, native function parameter, module-state slot category, or runtime DSO
lookup rule.

Interfaces are reproducible because `src/titan-compiler/metadata/` encodes
ordered `types.InterfaceSnapshot` tables deterministically in unsigned-byte
order; Lua table iteration order is never a contract. Ordered module members,
record fields, and union variants keep source order because they define module
slots, field slots, and absolute tags.

A language `interface` declaration may appear in the main or any immediate
contributor. Because the files become one dense AST before checking, it shares
the module-wide type namespace, duplicate rules, declaration staging, and
fully qualified identity with every other top-level declaration. Its method
order is its written declaration order inside that source file; contributor
byte order decides only where the whole declaration appears in the combined
AST. No contributor name enters the Interface identity or wrapper ABI.

Folder composition has no independent ABI identity: contributors first become
one checked AST and then emit one logical module, one `_mod` Udata, and one
initializer per Lua state. Contributor filenames never enter runtime identity.

## `titan.uv` dogfooding

The standard-library folder ensembles are listed in [Reserved `titan` and the
standard-library
image](multi-module-libraries.md#reserved-titan-and-the-standard-library-image),
which also owns the root list, payload order, and provider counts. Each follows
the rules above: one canonical main, immediate contributors sharing
module-private scope, one primary object file, and one logical Lua entry.

Contributor filenames never become modules or archive metadata keys.

`titan.uv` is the largest. Its sources are enumerated explicitly by the
Makefile's `UV_TITAN_SOURCES`, not by a wildcard. The list is the source
inventory the compiler test audits read; the compiler's own incremental build
certifies the module graph, so no listed source is a Make prerequisite of the
standard-library build. Its main exists only as the `native` variant
`uv.native.titan`, with no default, so the family lists just that variant
([Make inventories](target-source-selection.md#make-inventories-and-audits))
and the browser target selects no main and composes none of the
contributors. That main shares one
logical module with contributors for callbacks, constants, data records,
addresses, descriptors, streams, TCP/UDP, DNS, processes, threading,
synchronization, dynamic libraries, startup, and utilities. Exported records
and functions live in their semantic contributors, so member order follows
contributor order. Moving private records or constants among contributors
changes private initialization order without changing the public schema. The
one `titan.uv` compiled object carries its embedded `TTMD` interface metadata
and compiled foreign callbacks directly inside the standard provider; consumers
such as `titan.async` and `titan.fs` use its public declarations through
ordinary imports, without explicit source imports.

`titan.http`, like `titan.uv`, keeps public declarations with their semantic
contributors and carries its public interface and foreign callbacks in the
compiled provider. The `titan.peg` and `titan.string` mains instead own their
complete public APIs, and their contributors have only module-local top-level
declarations.

`titan.async` is the standard library's first folder with per-target
contributors. Its shared main `async.titan` keeps the scheduling core and the
Task, wait, combinator, channel, and subscription API. Natively the
contributors keep the libuv backend (`runtime.native.titan`), external waits
and retirement barriers (`external.native.titan`), cross-state receivers
(`receiver.native.titan`), and worker-pool offload (`foreign.native.titan`),
each with its public declarations, so member order follows contributor order
in the emitted `TTMD` public interface. On the browser target the `runtime`
and `external` families select their `.browser` members (the browser driver
and the type-only `ExternalWait`), and the `receiver` and `foreign` families,
which have no browser member, are dropped (audited against
`scripts/browser_stdlib_inventory.lua` by
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan`).
The
private C headers `async_receiver_native.h` and `async_signal_platform.h` sit
beside the main, because quoted headers resolve relative to the selected
main's directory; only native contributors import them.

See [Driver and toolchain](driver.md) for the complete search/build flow,
[Lexer and parser](lexer-parser.md) for locations and non-reentrancy,
[The type checker](checker.md) for the combined scope, and
[Code generator: overview](codegen-overview.md) for the generated module
protocol.
