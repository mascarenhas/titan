# Compiler output-directory routing

The CLI's `-o/--output` argument is a directory.
`titanc` normalizes it to an absolute path and creates it recursively before
compilation (`src/titan-compiler/build/stage.titan`). Source
resolution and output routing are separate: the logical module name and source
form determine the source-root-relative native output stem beneath the
destination. No absolute source prefix or `..` component enters an
output-relative stem.

[Output directories](../language/toolchain.md#output-directories) defines paths and
compatibility. In Titan 0.7.0, the self-hosted implementation lives in
`tools/titanc.titan`, `src/titan-compiler/build/stage.titan` (output locking,
`_stat_precise` / device-inode lock identity `lock_ids`, and atomic
`.titan-stage-*` publication), `src/titan-compiler/build/plan.titan` (reserved
compiler metadata preflight covering `.titan-build.lock`, `.titan-target`,
`.titan-links`, `.native`, and `.titan`), `build/c_sources.native.titan`
(`.native/` `TNC\1` records), `build/link_cert.native.titan` (`.titan-links/`
`TLC\1` records), and `src/titan-compiler/resolver/sources.titan`.

## One source identity, separate artifact locations

The selected flat or folder source keeps its original filenames and constituent
list. Those identities drive diagnostics, `#line`, source content digests and
folder-membership certificates, quoted authored-header resolution, coverage
source lines, and source-private import permissions. Only native output and
program output paths move. Folder contributors still form one generated module
owned by the canonical main. Any companion C-ABI adapter `.o` files derive
from the same mapped stem ([object
anatomy](codegen-overview.md#anatomy-of-a-generated-object)) and are recorded
in the primary `<stem>.o`'s `.titan.source` metadata.


The resolver sets `native_output` on every filesystem source descriptor to the
canonical logical path in the selected source root, `<root>/P.titan` or
`<root>/P/B.titan`, whether or not that file exists; a selected [target
variant](target-source-selection.md#logical-output-stems) such as
`P.linux.titan` stays in `main` and `files` only. The resolver's `output_root`
option maps that canonical source-root-relative path to `native_output` and
`program_output` (`driver.relocate_source_output`; other generated files use
`driver.generated_output_path`). The stem is the logical name with dots
replaced by slashes, plus the repeated final component for a folder module.
Every stem consumer derives its names through `driver.module_output_stem`
(`src/titan-compiler/resolver/sources.titan`), so no compiled object or

executable name carries a target label.
Incremental object lookup and missing-header restoration consume that mapped
stem, so they never pick up source-adjacent objects from another configuration.
Without an output root the resolver keeps the source-adjacent canonical paths,
except when a build selects an installed `.titan` source through the read-only
implicit SDK source fallback (`<root>/lib/titan/0.7`)—including when a library
build only checks it: `titanc` then refuses (naming the logical module and
asking for `--output DIR`) rather than writing generated files or taking a
build lock in that implicit fallback root. With `--output`, compiled objects
for an installed source compiled by an application or
`--test` build map under the consumer's output directory by logical module name
(library builds check the installed source without emitting objects or headers
for it), and builds that do not select an installed source keep their existing
behavior. Routing changes neither serialized interfaces nor the generated-code
ABI.

Final providers keep common-prefix naming below the output root; library mode
writes no Lua loader files, and a [browser](browser-target.md) library writes
only `<provider>.a`. Without `--exe`, Unix programs
and test runners use mapped `program_output` stems below the output root,
browser programs and tests write `<stem>.mjs` and `<stem>.wasm` from the same
stems (an explicit browser `--exe` must end in `.mjs` and names the `.wasm`
beside it), and Windows programs use `<output>/bin/<logical>.exe` and
`<output>/lib/titan/0.7/<logical/module>.dll`.
With `--exe PATH`, `PATH` is resolved relative to the invocation working
directory rather than `--output`: on Unix the executable (and Darwin `.dSYM`
bundle) is written at `PATH`, while on Windows the launcher (`.exe` appended if
absent) is written at `PATH`, the companion provider DLL stays at
`<output>/lib/titan/0.7/<logical/module>.dll`, and the launcher embeds the
relative path from `<exe-dir>/../lib/titan/0.7` to that provider DLL (requiring
both paths to share a volume). Output routing never changes the source or
binary search paths.

## Headers, temporary files, and coverage

Generated FFI and foreign-function headers follow `native_output`. Checking FFI
bundles and compiler-owned temporary files (diagnostics, child notifications,
native validation) are created under the output root: the resolver context wraps
`io:tmpname` into `<output_root>/.titan-temporary-*`, and `driver.OUTPUT_ROOT`
places the compile-log temporaries. Both keep their normal cleanup. Before
dispatching a worker for a module miss, the coordinator unlinks the old primary
`<stem>.o` and its recorded part objects (`driver.invalidate_source_object`);
the worker compiles object parts into unique sibling temporaries and the
coordinator renames non-primary parts before renaming `<stem>.o` last. Provider
and archive publication stages sit beside their mapped final paths. The C probe
cache keeps its own storage root, separate for the browser target
([Probe-cache isolation](browser-target.md#probe-cache-isolation)).

`titanc` locks `--output`, or without `--output` every authored `--tree` source
root plus the working directory (never the read-only implicit SDK fallback
root), and adds `dirname(--exe)` when `--exe` is used.
A browser invocation takes these locks immediately after validating its target
and required `--output`, before its descriptor probes write output-scoped
temporaries; a native invocation locks after option normalization and source
discovery. Under the primary output domain (`--output`, or the first `--tree`
source root when `--output` is omitted), `titanc` also owns:

- `<domain>/.titan-build.lock` (`build.lock_outputs`): the permanent OS lock
  file (`O_NOFOLLOW | O_CLOEXEC` + `flock` on POSIX; `CreateFileW` with
  `FILE_FLAG_OPEN_REPARSE_POINT` and no `FILE_SHARE_DELETE` + `LockFileEx` on
  Windows) held from certification through publication; every other lock
  domain has its own;
- `<domain>/.titan/`: reserved compiler state directory (protected by
  `build/plan.titan` preflight);

- `<domain>/.native/` (`build/c_sources.native.titan`): compiled objects and
  `TNC\1` sidecar certificates for each `--c-source` input (plus preprocessor
  dependency headers). The `.d` of a successful compile is kept as header
  provenance on cache misses, hits, and uncacheable builds; preprocessed output,
  staged objects, and the `.d` of a failed or cancelled compile are invocation
  scratch;
- `<domain>/.native/`: holds certified `--c-source` objects, `-MD` depfiles,
  and 72-byte `TNC\1` certificates written by `build/c_sources.native.titan`. `titanc`
  calls it only when `--c-source` is given, so a later invocation without
  `--c-source` leaves the inventory unchanged;
- `<domain>/.titan-links/` (`build/link_cert.native.titan`): per-target
  `TLC\1` final-link certificates binding canonical output paths, executable
  modes, exact output SHA-256 bytes, `target.tpk` build keys/assets, and
  linker/archiver/`wasm-opt` identities; and
- `<output>/.titan-target` (`build/stage.titan` `target_marker`): the one-line
  target marker. Only a browser invocation that owns an empty `--output` root
  writes it (`browser\n`); every invocation validates the marker of each
  locked domain under its lock and refuses a domain that belongs to another
  target.

Before any compilation starts, `build/stage.titan` records the exact
device/inode identity (`lock_ids` via `stat_file_identity` / `_stat_precise`)
of each locked domain's `.titan-build.lock` and rejects any `--exe` or staged
output colliding with an active lock file; `build/plan.titan` reserves every
generated object, program/provider output, and compiler metadata path
(`.titan-build.lock`, `.titan-target`, `.titan-links`, `.native`, `.titan`)
and rejects overlaps with inputs, objects, or compiler metadata
([Pre-dispatch output preflight](build-coordinator.md#pre-dispatch-output-preflight)).

Native source coverage is not yet enabled in the 0.7.0 LLVM driver
([Native source coverage](native-coverage.md)); when added, it will keep the same

source-relative hierarchy while separating coverage objects from ordinary
incremental objects. Unless `--coverage-output` overrides it, the report goes
to `<output-root>/.coverage/report` (`coverage.prepare`). Source and counter
inventories keep absolute paths.

The repository Makefiles invoke one `titanc --incremental --output ...` command
per target (`out` for `stdlib`/`stdlib-objects`, `out/tests` for
`titan-stdlib-test-build`/`-objects`, `out/tests/native/<helper>.o` for
child-only C fixture preparation, and `out/coverage` for
`titan-native-coverage-build`); see [Build and installation
responsibilities](build-script-audit.md). The Windows scripts keep their
private source, SDK, fixture, native-helper, coverage, and launcher trees
inside the selected build root; see [Experimental Windows
build](windows-build.md).

## Validation boundaries

`spec/compiler/titan/compiler_tests/{driver_test,driver_migration_test,build_test,build_coordination_test.native,coverage_test,test_runner_migration_test}.titan`
and the ABI 3 CLI harnesses
(`scripts/check_{driver_cli,incremental_cli,link_cert,final_link_cert,native_inputs,test_cli,coverage_cli}.mjs`)
cover mapping, directory preparation, and compilation/execution of external
source trees,
libraries, folder modules, and test runners with output paths that contain
spaces. Incremental cases verify reuse
and header restoration in the selected tree, and coverage cases verify the
relocated `.coverage` artifacts and default report directory. Packaging specs
check that publication and invalidation consume the output stage. The native
Linux, macOS, and Windows gates exercise real toolchain paths.
