# Target source selection

Target source selection lets one logical source file `name.titan` have target
variants `name.<label>.titan`, and selects one file per family for the
compilation's target before any source byte is read. The language rules are in
[Target-specific source files](../language/modules.md#target-specific-source-files)
and [target CLI options](../language/toolchain.md#selecting-the-target--t----target-and-titan_target). This chapter
covers the shared policy module, the target carried by the resolver context,
the resolver, the callers routed through it, logical output stems, incremental
certificates, the `titanc` option, test-root discovery, the language-server
helpers, and the repository's Make inventories.

Selection is a source-discovery feature only. It adds no AST node, `types.Type`
variant, interface field, runtime lookup, ABI marker, cache or record schema, or
worker protocol change. `TITAN_ABI_VERSION` and every persisted `TTMD` /
`target.tpk` schema version are unchanged.

In Titan 0.7.0, target source selection is owned directly by the self-hosted
compiler:

| Owner | Responsibility |
| --- | --- |
| `src/titan-compiler/target.titan` | `SourceLabel` (`linux`, `darwin`, `windows`, `browser`), `Selection` (`ignored`, `inactive`, `candidate`), `SourceLabel:suffixes(all)`, and `SourceLabel:select(basename)` enforcing lowercase non-stacked labels and priority ordering (destination `3`, `.native` `2`, default `1`). |
| `src/titan-compiler/resolver/sources.titan` | Family probes, folder sweeps, constituent privacy (`all = true` parent checks), and canonical logical `output_stem` derivation. |
| `tools/titanc.titan` | `-T`/`--target` and `TITAN_TARGET` validation against `target.tpk` (`TPK\1`). |
| `src/titan-compiler/resolver/discovery.titan` | Variant-aware `--test-dir` candidate naming. |

## The policy module

`src/titan-compiler/target.titan` holds the one copy of the grammar. The
driver, the resolver, coverage, test-root discovery, the compiler test audits,
and the language server all consume it through `target.SourceLabel`; none keeps
a second copy.

* `SourceLabel` is the closed union `linux() | darwin() | windows() | browser()`,
  stored as `TargetSpec.source_label` in every sealed `target.tpk`.
* `SourceLabel:suffixes(all)` returns the ordered suffix list for direct family
  probes: `{".linux", ".native", ""}` (likewise `.darwin` and `.windows`) or
  `{".browser", ""}` when `all` is `false`, and all five reserved suffixes plus
  the default (`{".windows", ".darwin", ".linux", ".browser", ".native", ""}`)
  when `all` is `true` for parent-folder privacy checks.
* `SourceLabel:select(basename)` classifies a leaf filename before opening it:
  - names not ending in `.titan` return `Selection.ignored()`;
  - names whose final dot-separated stem component is not one of the five
    reserved labels (checked case-insensitively, requiring a nonempty base)
    return `Selection.candidate(basename, 1)` (`linux.titan` and `x.y.titan`
    are their own logical filenames);
  - a reserved suffix that is not lowercase fails with `MisCasedTarget`
    (`mis-cased target label in source '<basename>'`);
  - a reserved suffix whose base also ends in a reserved suffix fails with
    `StackedTargets` (`stacked target labels in source '<basename>'`);
  - otherwise the logical filename is `<base>.titan`, returning
    `Selection.candidate(logical, 3)` for the destination's own suffix,
    `Selection.candidate(logical, 2)` for `.native` on a native destination, or
    `Selection.inactive(logical)` for an inapplicable label.
* `Unit.output_stem` (`src/titan-compiler/resolver/sources.titan`) carries the
  canonical logical output stem described in
  [logical output stems](#logical-output-stems).

## Driver API

In Titan 0.7.0, target source selection is exposed directly by the self-hosted
compiler modules (`src/titan-compiler/target.titan`,
`src/titan-compiler/resolver/`):

| Export | Result |
| --- | --- |
| `target.SourceLabel` | Destination source label (`linux`, `darwin`, `windows`, `browser`) carried on `target.TargetSpec.source_label`. |
| `SourceLabel:suffixes(all)` | Ordered candidate suffixes for the destination (`all = false`) or all five reserved labels plus default (`all = true`). |
| `SourceLabel:select(basename)` | `diagnostic.Result<\|target.Selection\|>`: `ignored()`, `inactive(logical)`, or `candidate(logical, priority)` (`3` destination, `2` `.native`, `1` default); fails on mis-cased or stacked labels. |
| `resolver.sources(files, roots, label, overlays, installed)` | Constructs a validated `resolver.Sources` bound to one `target.SourceLabel`, explicit `resolver.Files`, and optional in-memory `analysis.Overlay` edits. |
| `Sources:select(name, cancel, explicit_root?)` | Selects one `resolver.Selection` (`missing()` or `selected(resolver.Unit)`) without reading source bytes; see [below](#the-resolver). |
| `resolver.discover(roots, directories, excluded, explicit, label, cancel)` | Target-aware `--test-dir` root discovery (`src/titan-compiler/resolver/discovery.titan`). |

### The context target

Every `driver.Session` (`src/titan-compiler/driver.titan`) binds one immutable
`target.TargetSpec` at `driver.open`, carrying `TargetSpec.source_label`,
`TargetSpec.object_format`, `TargetSpec.triple`, and `TargetSpec.abi_key`.
For analysis-only sessions (such as the language server or a
[browser analysis handle](driver.md#browser-analysis-target)), supplying a
`TargetSpec` with `SourceLabel.browser()` selects the browser suffix row and
archive-only `.a` provider policy without consulting the host OS or requiring a
browser link toolchain.

The `titan-compiler` library never reads `TITAN_TARGET` from the environment;
only the CLI driver (`tools/titanc.titan`) reads `-T`/`--target` and
`TITAN_TARGET`.

### CLI vocabulary

`tools/titanc.titan` parses `-T`, `--target`, `--target=<label>`, and attached
`-T<label>` in `options()` (falling back to `TITAN_TARGET` when no CLI target
option is passed; an empty `--target ""` clears it and selects the host) and
checks the value in `validate_destination(config)`:

* `origin` formats diagnostics with `--target <value>` or `TITAN_TARGET=<value>`.
* Explicit `native` is rejected (`'native' selects source files for native
  hosts; it is not a compilation target`).
* Anything outside `linux`, `darwin`, `windows`, or `browser` fails with
  `unknown target '<value>': expected linux, darwin, windows or browser`.
* Outside `--lint` and `--check-provider`, `browser` requires `--output`, and a
  native OS label that differs from `installation.host_target()` fails with
  `native cross-compilation is not supported (host is <host>)`.

## The resolver

`Sources:select(name, cancel, explicit_root)` (`src/titan-compiler/resolver/sources.titan`)
validates `name` with `valid_name` and walks `self.roots` (appending the
read-only implicit SDK source root `self.installed` only when `explicit_root`
is not set). For each root (anchored at
[Tagged source resolution](folder-modules.md#tagged-source-resolution)):

1. probes the folder main family with `Sources:family(folder, base, false, cancel)`:
   for canonical main `P/B.titan` it tests `P/B.<suffix>.titan` in
   `self.label:suffixes(false)` order and returns the first regular file;
2. if a main is selected, calls `Sources:folder` to enumerate the directory and
   assemble the contributor list;
3. otherwise probes the flat family `P.titan` with `Sources:family(parent, base, false, cancel)`;
4. before accepting a nested flat file (`rel ~= base`), probes the immediate
   parent's main family with `all = true` (**all five reserved labels** plus
   default, regardless of the active target); any existing member fails with
   `FolderConstituent`;
5. otherwise accepts the flat file as `Unit(name, {flat}, rel, installed)` or
   continues to the next root.

Probes go through `Sources:inspect` over the caller's `resolver.Files`
interface (honoring in-memory `analysis.Overlay` replacements and removals
first, then `files:inspect`), so non-regular entries named like variants are
ignored. The probes use exact lowercase spellings; on a case-insensitive
filesystem a probe inherits that filesystem's case folding, as module paths do.

`Sources:folder` lists the directory once through `files:list` (plus any
virtual overlay additions under that directory) and, for every regular `.titan`
entry, calls `self.label:select(name)`. A `MisCasedTarget` or `StackedTargets`
error fails the module immediately, whichever family the file belongs to and
whether or not its label applies. The sweep skips every member of the main
family (`logical == base .. ".titan"`), keeps the highest-priority candidate
per remaining logical filename (`3` destination > `2` `.native` > `1` default),
drops `Selection.inactive` entries, and sorts the selected logical filenames
with `sort_names` (in-place unsigned-byte heap sort, locale-independent). The
sort key is the logical filename including `.titan`, so renaming `helper.titan`
to `helper.linux.titan` keeps the exact same contributor position relative to
`helper_extra.titan`.

The selected `resolver.Unit` is:

```titan
record Unit
  const name: string          -- dotted logical module name
  const files: const {Member} -- { main, sorted contributors... } (display_path + canonical_path)
  const output_stem: string   -- canonical logical "P" (flat) or "P/B" (folder)
  const installed: boolean    -- true when resolved from the implicit SDK root
end
```

A `FolderConstituent` failure names the first existing member of the parent's
main family (probed in `SourceLabel:suffixes(true)` order) and the requested
flat contributor.

Specificity applies only within one probe; the order folder, then flat, then
the next root is not affected. A module can therefore resolve as a folder on
one target and as a flat file on another, with its default executable name
following the form.

Fallback is absence-only: once a family member is selected, an enumeration
failure, a classification error, and later read, parse, header, or type errors
are terminal for that module; the resolver never retries a less specific
member, the flat form, or a later root.

### One resolver for every caller

Every source-file decision goes through `resolver.Sources:select` before
parsing, checking, or FFI collection:

* `resolver/graph.titan` (`resolver.resolve`), shared by CLI builds, `--test`,
  `--source-first`, `--lint`, explicit `.titan` imports, and
  `driver.Session:analyze`;
* `resolver/discovery.titan` (`resolver.discover`), validating `--test-dir`
  candidates against both the local area root and the full `--tree` path; and
* `resolver/catalog.titan`, which records exact `resolver.Files` observations
  during `driver.Session:analyze` so disposable `Session:complete` probes
  replay the same selection with zero disk or Clang I/O.

`unit.files[1]` is the selected main `Member`. Its directory remains the
checker's base directory for quoted `foreign import`s; variants are siblings of
their default, so header resolution does not change. The selected files are
parsed individually and combined into one `syntax.ModuleSyntax` by
`checker.assemble`, and `checker/foreign.titan` builds the ordered
`cmodel.Environment` from it, so a `foreign import` in an unselected file never
reaches Clang queries.

`import "foo.linux.titan"` strips only the explicit-source marker and requests
logical module `foo.linux`, whose source forms are `foo/linux/linux.titan` and
`foo/linux.titan`; `valid_name` rejects dotted components, so no request can
name a physical variant.

### Cache admission scope

During `driver.Session:analyze`, `resolver/catalog.titan` captures every
`Files:inspect`, `Files:list`, and `Files:read` observation into an immutable
generation snapshot. Subsequent `Session:complete` probes replay that captured
catalog without touching disk. When files are created, modified, or deleted
on disk (or supplied via `analysis.Overlay`), the caller opens a new analysis
generation and `resolver.resolve` re-runs `Sources:select` against the updated
filesystem and overlays.

### Coordinator and workers

In Titan 0.7.0, whole-graph resolution runs once inside `build.run`
(`src/titan-compiler/build/build.titan`) against the sealed `target.TargetPack`
(`TargetSpec`), producing an immutable `resolver.Graph` whose `SourceModule`
entries carry the frozen `Unit` and `CheckedModule`. Cooperative `-j` workers
compile directly from those frozen checked modules and emit object bytes over
`TLE\2` to `llvm-worker`; workers never re-resolve source files.

## Logical output stems

Stripping `.titan` from a physical filename would name artifacts after the
variant (`foo.linux.o` or an executable `foo.linux`). Every output consumer
therefore reads the canonical logical `Unit.output_stem` (`P` for a flat
module, `P/B` for a folder module):

* `build/coverage.titan:object_filename(item, coverage)` maps `item.unit.output_stem`
  to `<stem>.o` (or `<dir>/.coverage/<base>.o` via `coverage_object_stem` when
  `--coverage` is active), rerooted under `--output` by `build/stage.titan`;
* companion C-ABI adapter `.o` files (when needed) derive from the same stem;
* `cmodel.Environment` derives its logical include-root identity without
  writing any `.ffi.h` or `.titan.h` files to disk; and
* `build/plan.titan:Job:product()` derives the default executable path from
  the logical module name and form (`<rel>` for flat, `<rel>__main` for folder,
  with `.mjs` appended on `--target browser` and `<output>/bin/<owner>[__main].exe`
  on Windows). See [Output-directory routing](output-directory.md).

## Locations

Physical filenames are kept where locations are reported. `Sources:parse`
parses each selected `Member` under its real `display_path` and
`canonical_path`, so every `source.Span` points to the selected variant.
Checker diagnostics, DWARF `DISubprogram` / `DILocation` records in emitted
LLVM IR, and built-in coverage reader tables (`<prefix>coverage_read`) all use
those physical paths. The native trace filter keeps frames whose basename ends
in `.titan` (`titan-runtime/titan.c`), which every variant does.

## Certificates

`build/certificates.titan` (`Job:recipe`) records the module's layout,
`target.tpk` `build_key`, and ordered `{ path, sha256 }` digests of every
selected file in `.titan.source` (`TTMD` kind 2 format 4; see
[Trusted source record](incremental-compilation.md#trusted-source-record)).

Because selection happens in `resolver.resolve` on every invocation, the
required behavior follows without a format change:

* adding or removing `foo.linux.titan` beside `foo.titan` changes the selected
  path and invalidates the object certificate;
* switching between byte-identical files invalidates too, because reported
  DWARF source paths differ;
* editing `foo.windows.titan` on Linux leaves the selected file list and its
  digests unchanged: a hit with no compile and no relink;
* a contributor variant added in a folder misses for that module while
  unrelated dependencies stay hits; and
* imports newly introduced by a selected variant are discovered during
  `resolver.resolve` before object certification runs.

A producer's interface digest follows its selection, so importers invalidate
through the existing [interface digests](incremental-compilation.md#interface-digests-contextual-owners-and-bindings).
Certificates record no absent candidates: fresh resolution supplies the
negative evidence. The target identity enters every certificate through
`TargetPack.build_key` and `TargetSpec.abi_key`.

## The `titanc` option

`tools/titanc.titan` parses `-T`, `--target`, `--target=<label>`, and attached
`-T<label>` in `options()`, keeping `-t` as `--tree`. It initializes
`config.destination` from `TITAN_TARGET` (unless overridden by a CLI target
option; an empty option clears it and selects the host) and calls
`validate_destination(config)` before the missing-module check, before
toolchain lookup, and before `--test-dir` discovery or source resolution, so
`-c --c-source` invocations without Titan roots validate the target too.

`--print-root` is answered directly by `tools/titanc_start.c` (and short-circuits
in `tools/titanc.titan` before `validate_destination`), so it ignores
`-T`/`--target` and `TITAN_TARGET` and never rejects the combination. The
run-time SDK fallback runs that query and must not depend on target settings.

## Test-root discovery

`resolver.discover` (`src/titan-compiler/resolver/discovery.titan`) receives
`pack.spec.source_label` directly from `tools/titanc.titan`. `Discovery:walk`
lists entries in bytewise order (`sort_names`) and `Discovery:entry` inspects
each non-hidden entry with `fs.lstat`, classifying candidate `.titan` files
and symlinks through `self.sources.label:select(file)`:

* a mis-cased or stacked label fails discovery with `MisCasedTarget` /
  `StackedTargets`; a symlink with a reserved spelling is diagnosed only when
  `fs.stat` resolves it to a regular file, so a reserved link to a directory or
  a missing target is ignored;
* a `Selection.candidate(name)` whose stripped leaf is a valid discoverable
  test component (`test`, `tests`, `spec`, `specs`, `*_test(s)`, `*_spec(s)`)
  produces a root candidate; `Selection.inactive` variants are skipped
  silently;
* other dotted stems fail `discoverable(leaf)` and stay non-candidates.

Only a root candidate accepted by this classification authorizes following a
symbolic link via `fs.stat`, so inactive and non-label dotted links are never
followed. `Discovery:entry` also follows a symlink whose whole name is a
discoverable test component so a linked directory can stand as a folder-module
candidate without being descended.

The candidate names the logical root; `Discovery:consider` validates it through
`local_sources:select` and the full `self.sources:select` so several variants
of one root deduplicate under `self.found[name]`. A folder directory whose main
family has no applicable member resolves to `Selection.missing()` and is
skipped like any non-module directory. Shadowing and ambiguity diagnostics are
unchanged. See [Automatic test-root
discovery](build-coordinator.md#automatic-test-root-discovery).

## Language-server helpers and the companion server

The [language-server compiler API](driver.md#language-server-compiler-api)
exposes `driver.Session` (`driver.open`, `Session:analyze`,
`Session:complete`) alongside `target.SourceLabel:select` and
`SourceLabel:suffixes`, so the `vscode-titan` server consumes the compiler's
exact target-selection grammar rather than mirroring it.

The `vscode-titan` server defaults to the native host target pack; a browser
root uses the SDK's browser target pack. Project discovery groups variants
under their logical module with that root's `SourceLabel` and follows the
composition order, privacy, and precedence rules above. Only selected files
carry unsaved editor text (`analysis.Overlay`) into `Session:analyze`. An
inactive variant is never a module file and gets no `invalid-module` issue; it
receives one information-severity diagnostic that names the selected member, or
says that the family has no active variant. The default contributors of a
folder module absent for the selected target get the same diagnostic, named
after the main family. Such files get no semantic completion. Creating or
deleting a variant re-selects and re-analyzes the affected module.
`TITAN_TARGET` in the server's environment has no effect, and the extension
adds no target setting.

## Make inventories and audits

The standard library's native-only modules keep their canonical mains as
target variants: the flat `titan/{net,ssl}.native.titan` and the folder main
`titan/uv/uv.native.titan`. These three families have no default
and no `browser` member, so for `browser` the resolver selects no main: the
module is absent (an import reports the
[absent-module diagnostic](browser-target.md#the-absent-module-diagnostic)),
and the folder's contributors are neither composed nor resolvable as flat
modules. Native selection, logical names, and canonical output stems (such as
`titan/uv/uv.o`) are unchanged; only the physical main is a variant.
Fourteen further standard modules have no variants and form the shared part of
the [browser standard library](browser-target.md#the-browser-standard-library).
`titan.timer` and `titan.fs` are flat families with a `native` and a `browser`
member (`titan/timer.{native,browser}.titan`, `titan/fs.{native,browser}.titan`
plus declaration-only `titan/fs.browser.h`) and no default. `titan.sqlite3`
has a `native` and `browser` main family (`sqlite3.native.titan`,
`sqlite3.browser.titan`), a `native` and `browser` `bindings` family
(`bindings.native.titan`, `bindings.browser.titan`), a native-only
`worker.native.titan`, shared `validation.titan` and `row.titan`, and
per-target headers `native.h` and `sqlite3.browser.h` (`SQLITE3_TITAN_SOURCES`
enumerates all seven Titan sources). `titan.async` has the shared main
`titan/async/async.titan`; its contributor families have `native` and `browser`
members (`runtime`, `external`) or only `native` ones (`receiver`, `foreign`),
so each target composes its own members and the browser drops the native-only
families. The browser-only folder module `titan/browser/` (main
`titan/browser/browser.browser.titan` plus its `.browser.titan` contributors)
is the opposite of a native-only module: its main family has only a `browser`
member, so native targets select no main for `titan.browser`.

`titan.os` has the shared main `titan/os/os.titan`; its `clock`,
`environment`, `process`, and `stdio` contributor families each have `native`
and `browser` members. `OS_TITAN_SOURCES` enumerates the main and both
members of every family. `OS_TITAN_HEADERS` names the two sibling native
headers and the browser-only `environment.browser.h` declarations. Each
target composes its matching four contributors. The complete shared
`titan.io` facade has the flat main `titan/io.titan` and uses that target's
`os` composition for its standard streams.

`titan.lua` has the shared main `titan/lua/lua.titan`, shared `loading.titan`
and `worker.titan`, and a native-only `background` family. `LUA_TITAN_SOURCES`
lists all four sources. Native composition preserves file loading and worker
execution; browser composition shares `loading.titan` (`dofile` and VFS source
search) and keeps synchronous states while omitting `background.native.titan`.

`titan.http` has the shared main `titan/http/http.titan` and the shared
contributors `headers.titan` and `options.titan`. Its `client` family has
`native` and `browser` members, and the `native_imports`, `pool`, `parser`,
`server`, `transfer`, and `upgrade` families have only `native` ones, so the browser
composes the shared files with `client.browser.titan`. `titan.websocket`'s
main family has `native` and `browser` members (`websocket.native.titan`,
`websocket.browser.titan`) and no default; `types.titan` and `utf8.titan` are
shared, `handshake`, `connection`, `frames`, and `crypto` are native-only,
and `client.browser.titan` is browser-only. `STDLIB_HTTP_SOURCES` and
`WEBSOCKET_TITAN_SOURCES` list every source of both modules.

* The native Makefile source lists (`UV_TITAN_SOURCES` and the other stdlib
  lists under `STDLIB_TITAN_SOURCES`) name every source of a native module
  explicitly. A variant follows its default when the family has one; a
  variant-only family lists just its variants, as each native-only main does,
  `STDLIB_TITAN_SOURCES` lists both `timer` variants, `ASYNC_TITAN_SOURCES`
  lists both members of each `async` family, and `OS_TITAN_SOURCES` lists
  every `os` source, so the list-versus-disk audit sees every folder file.
  There are no wildcards. The
  lists are audit inventories, not Make prerequisites: `titanc --incremental`
  certifies the module graph. The browser provider instead names logical
  roots in `BROWSER_STDLIB_ROOTS`, so the browser-only
  `titan/browser/` sources appear in no native source list.
* `spec/compiler/titan/compiler_tests/bundled_deps_test.native.titan`
  (`test_authored_stdlib_source_invariants`) and
  `browser_stdlib_audit_test.native.titan` audit the standard-library source
  tree (no explicit source imports, single `lua_setmetatable` owner, no uv FFI
  outside `titan.uv`, complete root/inventory coverage, and browser-only
  `titan/browser/` alignment), while `scripts/pack_source_rocks.mjs` and
  `scripts/bootstrap_sdk.mjs` (`sourceFiles()`) verify that packed source rocks
  carry every required input ([build and installation
  responsibilities](build-script-audit.md#checks)).
* The native recipes that invoke `titanc` (`stdlib`, `stdlib-objects`,
  `titan-stdlib-test-objects`, `titan-stdlib-test-build`, the native fixture
  rule, and `titan-native-coverage-build`) unset `TITAN_TARGET`, as do the
  Windows build and test scripts; the browser recipes (`browser-sdk` and
  `titan-stdlib-browser-test`) unset it too and pass `--target browser`
  explicitly. See [Repository development workflow](repository-workflow.md).

## Validation

ABI 3 compiler tests (`spec/compiler/titan/compiler_tests/`) and CLI harnesses
(`scripts/check_*.mjs`) cover target source selection across all five labels:

* `target_test.titan`, `resolver_test.titan`, `driver_test.titan`, and
  `driver_migration_test.titan`: target label precedence (`<label>` > `native`
  > default), inapplicable labels, target-only families, unread inactive files,
  folder-on-one-target precedence, reserved spellings, and native-only vs.
  browser stdlib diagnostics;
* `scripts/check_driver_cli.mjs`, `scripts/check_cli_jobs.mjs`,
  `scripts/check_incremental_cli.mjs`, `scripts/check_coverage_cli.mjs`, and
  `scripts/check_test_cli.mjs`: CLI `-T`/`--target`/`TITAN_TARGET` precedence,
  folder composition, incremental `source-set` misses, coverage objects/reports,
  and `--test-dir` variant root discovery; and
* `bundled_deps_test.native.titan` and `browser_stdlib_audit_test.native.titan`:
  stdlib source invariants, root inventories, and Make recipes that unset
  `TITAN_TARGET`.
