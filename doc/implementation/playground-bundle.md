# Browser playground bundle

`make playground-sdk` builds the files the [Titan playground](https://titan-lang.dev/play/)
loads: the Titan compiler as a WebAssembly module, its JavaScript adapter, the
semantic assets the compiler checks against, and the link-only browser SDK the
page compiles and links user C against with its own in-browser C toolchain.
Everything is derived from the installed **validation** browser SDK and this
checkout; nothing installed is modified.

The page never runs `titanc`, a coordinator or a subprocess. The compiler
checks, describes, completes and emits C entirely in memory; the page compiles
the C, links it with the bundle's archives, optionally strips DWARF before
Binaryen via `prepare_trace` (passing the pre-opt source map through `wasm-opt
-ism/-osm/-osu`), and hands the optimized image back to `build_trace` for its
trace table and loader module, matching
[`driver.compile_browser_image`](browser-target.md#program-and-test-images).

## Building the bundle

```sh
make playground-sdk PREFIX="$PREFIX" PLAYGROUND_OUT=/path/to/bundle
```

The prefix must hold a validation installation with its browser Lua and SDK
(`make lua-browser`, `make browser-sdk` with `TITAN_BUILD_PROFILE=validation`);
a production SDK is refused. The recipe needs the browser toolchain
(`wasi-sdk` 34 and Binaryen `version_133`, discovered as for `--target browser`)
and Node 26 or newer (`TITAN_NODE` or `node`), which compresses, verifies, and
publishes `titan.a.gz` in step 2 and runs the final check.
`TITAN_PLAYGROUND_BUILD_DIR` (default `out/playground-build`) holds
intermediate outputs; keep it inside the checkout so its relative layout, and
with it the bytes, stay the same on every machine.

Before writing or removing anything, the recipe checks both directories by
their physical paths. Neither may overlap the checkout's `titan/` sources,
the installation, the prefix, `wasi-sdk` or the other, and neither directory
itself may be a symbolic link. Each must be missing, empty or marked by an
earlier run: the build directory with `.playground-build`, the output directory
with `.playground-bundle`, a hidden marker the packager never reads (it reads
the bundle's files by name). Before touching either directory, any existing
build directory is walked recursively with `lfs.symlinkattributes` and refused
if it contains any symbolic link, so no intermediate write inside a reused
build tree can escape it. Only the build directory's own contents are ever
replaced. A marked output directory may hold only the bundle's regular files
and directories (`LICENSES/` holding only the checkout's notices), a legacy
regular `titan.a` from an earlier bundle, or the single reserved non-published
staging regular file `.titan.a.gz.stage`; the run replaces the bundle files
and removes legacy `titan.a`. File names alone never prove
ownership: `.titan.a.gz.stage` is refused in an unmarked output or as a
symbolic link, arbitrary `*.tmp` entries and mixed unowned files are refused,
and any preflight failure leaves both directories untouched.

After full preflight passes, any stale regular `.titan.a.gz.stage` left by an
interrupted run is reclaimed before building. During publication, `titan.a.gz`
is written directly into the output directory by creating `.titan.a.gz.stage`
exclusively (`wx`, mode `0644`, with a `created`-guarded unlink on error) and
atomically renaming it to `titan.a.gz`; legacy `titan.a` is removed only after
that rename succeeds, so an interrupted migration never leaves a marked output
without a provider and can be retried cleanly.

| File | Contents |
| --- | --- |
| `titanc.wasm`, `titanc.mjs` | The compiler and its adapter (`openCompiler`). |
| `stdlib_catalog.bin` | The provider's metadata, captured from one validated scan ([semantic catalog](#the-semantic-catalog)). |
| `analysis-target`, `absent-modules` | The SDK's semantic assets, `analysis-target` rebound to the raw (uncompressed) `titan.a` digest (`provider_sha256`). |
| `stdlib-sources.json` | `{ "titan/…": source }`: every selected source file of every provider module, keyed by its checkout-relative path. |
| `titan.a.gz` | Deterministic gzip-compressed [link-only provider](#the-link-only-provider) (`node:zlib` level 9, normalized RFC 1952 header with `mtime = 0` and `OS = 0xff` after requiring flags `0`, verified via in-memory gunzip against raw `provider_sha256`). Raw `lean_dir/titan.a` stays unpublished inside `build_dir` for canonical semantic binding and catalog scanning; catalog-backed analysis ([semantic catalog](#the-semantic-catalog)) never reads the archive. |
| `libtitan.a`, `libtitan-lpeglabel.a`, `liblua.a` | The runtime, LPegLabel and browser Lua archives a program links. |
| `headers.tar` | Two include roots, `lua` (the verified browser Lua headers) and `sdk` (`browsertarget.SDK_HEADERS`), as a deterministic ustar archive with relative names of at most 100 bytes and directory entries without a trailing slash. |
| `link-plan.json` | `compile_flags`, `include_roots` (`["lua", "sdk"]`), the program profile's `link_flags` and `optimizer_flags` from the real validated [descriptor](browser-target.md#the-descriptor), and `provider_archive` (`{ path: "titan.a.gz", encoding: "gzip", bytes, sha256 }` giving the uncompressed byte length and raw SHA-256 of `titan.a`). |
| `titan-browser.mjs`, `titan-wasm-factory.mjs` | The SDK loader and factory `build_trace` embeds. |
| `titan-browser-vfs.mjs`, `titan-browser-sql.mjs`, `titan-storage-worker.mjs`, `titan-sqlite3-service.wasm`, `titan-browser-process.mjs`, `titan-browser-thread.mjs` | The SDK storage, virtual-process, and thread runtime assets `build_trace` embeds (or publishes as `app.worker.mjs` and `app.sqlite3.wasm`) when a playground program links the filesystem, SQLite, `os.spawn`/`titan.lua`, or `titan.thread`. |
| `LICENSE`, `THIRD_PARTY_NOTICES.md`, `LICENSES/` | Notices for every redistributed file (including `LICENSES/uwasi-LICENSE`). |

`scripts/playground_sdk.lua` builds them in order:

1. The runtime and LPegLabel archives, compiled by `titanc --target browser -c
   --c-source` from the same sources and descriptor flags as the SDK's, with
   members named after their sources.
2. The browser standard library roots, rebuilt with `--no-source-records`
   against that LPegLabel archive into an unpublished `lean_dir/titan.a` inside
   `build_dir`. The build claims its output directory for the browser target
   (`driver.validate_output_target`, as titanc claims an empty one), copies the
   checkout's `titan/` tree inside it, and runs there with `TITAN_PATH_0_6=.`.
   Node then compresses `lean_dir/titan.a` with `node:zlib` (`level: 9`),
   checks the 10-byte RFC 1952 header (`flags == 0`), normalizes `mtime = 0`
   and `OS = 0xff`, verifies in-memory `gunzipSync` byte equality and decoded
   SHA-256 against `provider_sha256`, publishes `titan.a.gz` directly into
   `out_dir` via exclusive `.titan.a.gz.stage` (`wx`) and atomic rename, and
   only then removes any legacy regular `titan.a`.
3. `analysis-target` with `provider_sha256` set to the raw `lean_dir/titan.a`
   digest (`browsertarget.encode_analysis_data`), and `stdlib_catalog.bin` from
   `driver.browser_analysis_target` over that staged semantic pack in
   `build_dir/semantic` (catalog-backed analysis via
   `driver.browser_analysis_target(prefix, { catalog = bytes })` never reads
   the archive).
4. `stdlib-sources.json`, from `driver.resolve_source` on a browser analysis
   context.
5. `link-plan.json`, from `driver.context_target_descriptor` and
   `browserlink.profile(descriptor, { purpose = "program" })`, with the
   script's own build flags cleared first, plus `provider_archive` recording
   `titan.a.gz`'s `encoding`, raw `bytes`, and raw `sha256`.
6. `headers.tar`.
7. `titanc.wasm`.
8. The remaining archives, JavaScript, storage/process/thread assets, and
   notices, followed by a size check requiring every published file—including
   `titan.a.gz` and every notice under `LICENSES/`—to exist as a regular file
   strictly below `MAX_ASSET_BYTES` (25 MiB; the interim 32 MiB
   `MAX_PROVIDER_BYTES` exception for raw `titan.a` is retired), and confirming
   `.titan.a.gz.stage` did not remain in `out_dir`.
9. `scripts/playground_smoke.mjs`, which verifies canonical `titan.a.gz`
   (header, `< 25 MiB` cap, decoded SHA-256 matching `link-plan.json` and
   `analysis-target`, absence of `titan.a` and `.titan.a.gz.stage`), opens the
   new compiler over its own catalog, and exercises `check` (including
   definite-assignment diagnostics), `hover`, `complete`, `emit_c`,
   `prepare_trace`, and `build_trace` across storage, process, thread, and
   pre-mapped paths.

### Reproducible bytes

The bundle is byte-identical for the same sources and tools (including the
Node / `node:zlib` build that compresses `titan.a.gz`) wherever the checkout,
prefix and `wasi-sdk` live. Every C object it ships is compiled with
`-ffile-prefix-map` entries that rename the checkout, the provider's build
output root (`lean_dir`), and the provider's source copy (`provider_sources`)
to `.`, the installation to `titan-sdk`, and `wasi-sdk` to `wasi-sdk` (sorted
by ascending prefix length so the most specific prefix wins), so neither line
tables nor `__FILE__` strings name a host path, and generated C and provider
line tables name `./titan/...`. A provider module's interface names the C types
it uses by the identity of their declaring header, which is a path; the source copy puts
the headers beside the library's sources under the build's output root, which
the compiler [relocates](incremental-compilation.md) to `<titan:output>`, so
those identities do not name the checkout either. The browser Lua archive
belongs to the fork's own build, whose line tables name the builder's paths;
Lua's C rows never reach a trace table (it keeps only `.titan` rows), so the
bundle's copy is the SDK archive with its debug sections removed
(`llvm-objcopy --strip-debug`). `titan.a.gz` fixes `node:zlib` level 9 and
normalizes the RFC 1952 header (`mtime = 0`, `OS = 0xff`) after requiring
flags `0`, the tar writer zeroes owners and times, JSON objects are written
with sorted keys, and the catalog is a `graphcodec` encoding with canonical
key order.

## The link-only provider

`titanc --no-source-records` omits the trusted source record
([`objectmetadata`](incremental-compilation.md#trusted-source-record)) that
every module object normally carries in its `.titan.source` section. For the
standard library that record is about 8.8 MiB of the uncompressed browser SDK
`titan.a`; without it the unpublished `lean_dir/titan.a` keeps its public
`.titan.meta` metadata, nominal layouts, initializers, function names and
`.debug_line`, links and archives exactly as before, and compresses into
published `titan.a.gz` well under the 25 MiB asset cap.

The build coordinator still needs each record: workers restore planned
dependencies from it and publication revalidates the module's inputs against
it. Under the option the record travels in memory instead:

- `prepare_compile` still certifies and encodes the record but does not
  append its rendering to the primary C file; the materialized compilation
  carries the encoded `record_payload`.
- The worker returns it as its result's `interface`, beside the staged
  objects.
- `driver.publish_staged_module` decodes that record instead of reading the
  staged object, revalidates and publishes the objects as usual, and keeps the
  payload as the certified `interface`.
- `driver.plan_descriptor` hands a dependency's certified `interface` to every
  later worker, which restores the dependency from it.

The policy is part of `context.codegen_policy` (`source_records = false`) and
of the worker configuration. Because no object can be restored afterwards,
`titanc` rejects the option with `--incremental`, `-c` and `--print-ast`.

## The semantic catalog

`driver.browser_analysis_catalog(handle)` encodes the provider of a handle that
`driver.browser_analysis_target` scanned from its archive: for each module its
canonical metadata payload and its archive member description (the origin
without the archive path), plus `format`, the compiled-module ABI and the
analysis-target's `provider_sha256`. The encoding is deterministic, so the
same archive gives the same catalog at any path.

`driver.browser_analysis_target(prefix, { catalog = bytes })` reads
`analysis-target` and `absent-modules` from the prefix as usual but never reads
`titan.a`. It requires the catalog's ABI and provider digest to match, then
validates every payload exactly as an archive scan validates its members
(`staticmetadata.metadata_view`, including the types and the target profile)
and builds the same immutable handle; its `provider_file` is the would-be
archive path. A catalog handle cannot produce another catalog. Archive
structure (Wasm members, symbols, forbidden imports) was validated by the scan
that produced the catalog.

### Extra provider packages (`--provider` and format-2 catalogs)

`make playground-provider` (in `scripts/browser.mk`, invoking
`scripts/playground_sdk.lua BUILD_DIR OUT_DIR REPOSITORY --provider BUNDLE NAME TREE [--provider-path DIR]... [--c-source FILE]... ROOT...`,
where each `--c-source` path is relative to `TREE`) packages one third-party
browser provider for an existing validation playground bundle:

* **Trusted isolated build & whole-archive provenance:** Rather than accepting
  an arbitrary prebuilt `.a` (whose metadata-free C objects or split companion
  objects lack `.titan.source` records), `playground_sdk.lua --provider` builds
  the archive itself from `TREE`, `ROOT...`, and any `--c-source` files against
  the bundle's validation browser SDK, hashes every compiled object member
  (parsing `titanc --print-c-objects` for C sources), and passes that trusted
  digest list as `provenance = { members = ... }` into
  `driver.browser_provider_catalog(handle, name, archive_bytes, provenance)`.
  The driver requires the validation browser SDK and checks that the archive's
  member digest multiset matches that passed-in provenance (rejecting any
  unmatched or foreign object); the script's trusted isolated validation build
  is what supplies the build-profile provenance.
* **Format-2 provider catalog & lock package:** `driver.browser_provider_catalog`
  encodes a `"titan-browser-catalog-2"` (`PROVIDER_CATALOG_FORMAT`) catalog,
  and `driver.browser_provider_lock(handle, catalog_bytes)` derives its lock
  table: `{ name, catalog_sha256, archive_sha256, abi, series, release,
  target_fingerprint_sha256, build_profile }`—explicitly distinguishing
  `series` (`TITAN_LIBRARY_VERSION`, `"0.6"`) from `release` (`TITAN_VERSION`,
  e.g. `"0.6.5"`). Output files are `<stem>.a.gz` (published atomically via
  staging), `<stem>_catalog.bin`, and the wrapper `<stem>.lock.json`
  (`{ lock, archive, catalog }`, each output file subject to the `< 25 MiB`
  cap, with symlinks refused).
* **Opening and emitting with extra providers:** `playground.open({ ...,
  providers = { { lock = ..., catalog = ... }, ... } })` and the JS adapter
  `openCompiler({ ..., providers })` (`titan-runtime/playground/titanc.mjs`,
  serializing each lock as sorted-key canonical JSON with no whitespace) pass
  extra providers into `driver.browser_analysis_target`. The host passes the
  nested `lock` object from its trusted configuration (not the outer
  `{ lock, archive, catalog }` `.lock.json` wrapper) together with the raw
  catalog bytes, and `playground.lua` rejects any user project path whose first
  module component shadows an extra provider's package name
  (`validate_package_path`). `Service:emit_c` returns an ordered `providers`
  array (`{ name, archive_sha256 }` in Lua, `{ name, archiveSha256 }` in
  `titanc.mjs`) in dependency link order (dependents before dependencies) so
  the host can verify each archive digest before handing it to the linker.

## Emitting C without a toolchain

A resolver context with `target = "browser"`, a `browser_analysis_target`
handle and `emit_c_only = true` checks with the compiled-module ABI (runtime
erasure on, `analysis_only` false) against the handle's provider, and never
builds a descriptor, compiles, links or writes outside its I/O strategy. Like
an analysis context, it checks foreign C with the analysis toolchain started
through its strategy, which the playground's in-memory strategy cannot start,
so there foreign C is a diagnostic. It rejects `analysis_only`, completion
options, an `output_root` and
a target descriptor. The handle's provider entries carry their actual
dependencies (`imports`, `source_requirements`, `dynamic_providers`) and
decoded nominal layouts in such a context, decoded once per handle.

After `driver.finalize_resolver_context`, `driver.emit_module_c(context,
modname, options)` returns one checked source module's translation unit and
generated headers, `{ unit = { filename, code }, headers = { ... } }`, named
after the module's logical path (`a/b.c`, `a/b.ffi.h`, and optional
`a/b.titan.h`). `playground.lua`'s `Service:emit_c` enables
`options.seal_locals = true` for every source module with no incoming explicit
`.titan` source import. It runs the same generation as object compilation
(`perf.generate_module_code`, which `prepare_compile` also calls) with one part,
so the unit is the object
compilation's C with two differences: no source record is appended, and every
include of a generated header is relative. The unit includes its `.ffi.h`
(and, with foreign functions, `.titan.h`) by the leaf name beside it, and a
generated header includes an explicit source dependency's header by its path
relative to its own, so the emitted files compile wherever they are placed.
The image entry is `driver.browser_entrypoint_contents(main, nil, { context =
context })` followed by `browsertrace.declaration(identity)`, emitted as
`.titan-links/main/synthetic/main__entrypoint.c`: like titanc's synthetic
entry it lives in a `.titan-links` directory, whose dot-led name no module
stem can have, so no module's unit can collide with it.

## The compiler Wasm

`titan-runtime/playground/titanc.c` owns one Lua state. It opens the standard
libraries, preloads `titan` (`luaopen_titan` from `libtitan.a`) and `lpeglabel`
(`titan_lpeglabel_open` from `libtitan-lpeglabel.a`), and runs the generated
`titanc-bundle.lua`, embedded with `#embed`. That chunk installs a
`package.preload` loader for every module of the installation's compiler Lua
(`titan-compiler`, `c-parser`; without `build`, `build_worker` and `process`,
which need `luv` and processes), `relabel`, `inspect` and
`titan-runtime/playground/lfs.lua`, and returns
`require("titan-compiler.playground").host()`. Sources are loaded as text
under their logical chunk names. `lfs.lua` stands in for LuaFileSystem in the
modules that require it at load time: there is no host filesystem, so every
query reports absence.

The module links against the bundle's `liblua.a` (the fork's browser Lua,
with its `LUAI_MAXCCALLS` of 100), `libtitan.a` and `libtitan-lpeglabel.a`, as
a WASI reactor with `--stack-first` and an 8 MiB stack, exporting
`titanc_alloc`, `titanc_free`, `titanc_open` and `titanc_call`. Each call
leaves its reply on the Lua stack, which keeps the borrowed bytes alive until
the next call.

`titan-compiler/playground.lua` serves one opened catalog handle. Every
request builds a fresh [in-memory I/O strategy](driver.md#compiler-io-strategy)
(`compiler_io.new_memory`) with the project at `/` and the SDK's semantic
assets under the reserved `/titan` prefix, resets `driver.imported` and
`types.registry`, and closes its context, so no module, edit or removal of an
earlier snapshot survives. Project paths are relative POSIX names; `titan/`
and `..` are refused. Sources resolve through the ordinary `.` source path, so
files are named `./main.titan` in diagnostics, line tables and frames. The
tree's absolute paths begin with `/`, the path model of `titanc.wasm`'s POSIX
(WASI) host; a Windows host runs this module only under the POSIX lexical
path rules, as `spec/playground_spec.lua` models with
`browser_fixtures.with_posix_host`.

The project's modules are those the ordinary tagged resolver selects for the
browser target. Each `.titan` file proposes its own dotted stem (its target
label removed by `driver.classify_source_filename`) and its folder's, and
`driver.resolve_source` decides: a file belongs to the module whose selected
sources list it. A folder contributor therefore belongs to its folder module,
and a variant for another target, or a flat file a folder module or a
selected variant shadows, belongs to none and is never checked on its own. A
misspelled target label is a diagnostic on its file.

Before running `check`, `hover`, `complete`, or `emit_c`, `expand_dts_files`
scans `files` for `.d.ts` entries (classifying all non-`.d.ts` paths as `"user"`
so generated virtual modules cannot silently overwrite user `.titan` files) and
compiles them in memory through `dts.compile_project`
([offline `.d.ts` binding generator](browser-target.md#offline-dts-binding-generator)).
Only successfully compiled virtual `.browser.titan` outputs are injected into a
shallow copy of
`files` (never mutating the caller's table). `check` merges any `.d.ts`
diagnostics ahead of Titan diagnostics, and `emit_c` returns `.d.ts`
diagnostics with no units whenever any `.d.ts` error occurs.

| Operation | Behavior |
| --- | --- |
| `check(files)` | Expands `.d.ts` files in memory, then checks each project module as a root of an analysis context; diagnostics are `{ message, severity, path, line, col }` (1-based lines, byte columns), merging `.d.ts` and Titan diagnostics. |
| `hover(files, cursor)` | Expands `.d.ts` files in memory, then finds the innermost checked node whose written name covers the byte offset in the module owning the cursor's file: `{ at, signature, summary?, declaration? }`. |
| `complete(files, cursor)` | Expands `.d.ts` files in memory, runs `completion.prepare`, then analyzes the transformed snapshot in the owning module: `{ replace, items }`. Inside an import string the host answers instead, as the [completion contract](completion.md) asks: every import spelling the parser maps to a loadable module, namely the other project modules (including virtual `.d.ts`-generated modules) as `name` and `name.titan`, and each SDK module by its canonical name and its standard shorthand (`driver.browser_analysis_modules`). A spelling `parser.normalize_import` maps to a different module is not offered, and modules absent from the target are not in the catalog. |
| `emit_c(files, identity)` | Expands `.d.ts` files in memory (aborting with diagnostics and no units if `.d.ts` compilation fails), then runs an emit-only context rooted at `main`: `{ files, units, entry, diagnostics }`; language errors return diagnostics and no units. |
| `generate_dts(files)` | Compiles any `.d.ts` files in `files` via `expand_dts_files` and returns `{ files, bindings, combined_bindings, imports, requested_roots, requested_global_anchors, diagnostics }` (`combined_bindings` is `null` on the wire when absent). |
| `prepare_trace(linked)` | Runs `browsertrace.dwarf_map` (stripping `.debug_*` and any prior `sourceMappingURL`, appending `sourceMappingURL` for `app.wasm.map`, and extracting the pre-opt source map) and `staticmetadata.browser_trace_image` on a freshly linked image, returning `{ wasm, map, capabilities }` where `capabilities` uses the authoritative `browserlink.storage`, `browserlink.process`, and `browserlink.threads` import classifiers (with absent `storage` serialized as explicit JSON `null` on the wire). |
| `build_trace(linked, identity, factory, loader, storage?, threads?, precomputed_map?)` | When `precomputed_map` is supplied (from `prepare_trace` rewritten through `wasm-opt -ism/-osm/-osu`), requires a string (`"precomputed source map must be a string"`), verifies via `browsertrace.check_stripped` that no `.debug_*` custom sections remain (refusing any with `"unstripped DWARF section in pre-mapped image: <name>"`), and skips `browsertrace.dwarf_map`; otherwise runs `browsertrace.dwarf_map` as before. Runs `browserlink.image_inventory` (preserving the `MAX_BODY_BYTES = 7,654,321` defined-function-body guard and attributing oversized bodies via `browsertrace.function_source` from either `precomputed_map` or `dwarf_map`), `browsertrace.rewrite`, `browserlink.storage`, `browserlink.process`, `browserlink.threads`, and `browserlink.embed` on `app.wasm`, returning `{ mjs, wasm, trace, map, companions, capabilities }` where `companions` holds `app.worker.mjs` (and `app.sqlite3.wasm` for SQLite) when linked. |

The private wire format is a little-endian `u32` count of `u32`-length-prefixed
byte strings in both directions: the operation and its arguments (file maps as
path and contents pairs, offsets in decimal), then `ok` and a JSON result or
`error` and a message. `generate_dts` sends `"generate_dts"` followed by the
project file map and replies `ok` with the JSON object documented above.
`prepare_trace` expects two strings (`"prepare_trace"` and `linked`, else
`"malformed prepare_trace request"`) and replies `ok`, JSON `capabilities`
(`{ storage: null | "vfs" | "sql", process: boolean, threads: boolean }`),
`wasm`, and `map`. For `build_trace`, optional runtime sources and a
precomputed source map follow `loader` as explicitly tagged sections, each
permitted at most once in any order:

- `"storage"` followed by all four storage payloads (`vfs`, `sql`, `worker`,
  `sqlite`; a partial tuple throws `TypeError` in `titanc.mjs`, and a
  `"storage"` section with fewer than four payloads or a repeated `"storage"`
  tag errors with `"incomplete browser storage sources"` in
  `operations.build_trace`),
- `"process"` followed by `titan-browser-process.mjs` (`"duplicate browser
  process source"` / `"incomplete browser process source"`),
- `"threads"` followed by `titan-browser-thread.mjs` (`"duplicate browser
  thread source"` / `"incomplete browser thread source"`), and
- `"map"` followed by the precomputed source map (`"duplicate precomputed
  source map"` / `"incomplete precomputed source map"`).

Any unrecognized section tag errors with `"unknown build_trace section
<quoted-tag>"`. The `build_trace` reply's JSON result is `{ companions,
capabilities }` (encoding absent `capabilities.storage` as explicit JSON
`null`), and its trailing binary strings carry `mjs`, `wasm`, `trace`, `map`,
and each companion's bytes in order.

`titan-runtime/playground/titanc.mjs` instantiates the module with exactly the
WASI functions it imports (standard output and error and the clocks work;
files and processes fail), and exposes `openCompiler({ wasm, catalog,
analysisTarget, absentModules })`. It converts the page's 0-based UTF-16
offsets to UTF-8 byte offsets on the way in and byte offsets and line/column
positions back on the way out, so its results use the editor's coordinates;
each file is encoded once per request. `generate_dts(files)` forwards the
operation, maps each diagnostic to `{ message, severity, at? }` (with
`at = { path, from, to }` in UTF-16 code-unit offsets, omitted when
unmappable), and normalizes an absent `combined_bindings` to `null`. Its trace
methods are `prepare_trace(linked)` (requiring a `Uint8Array` and returning
`{ wasm, map, capabilities }`) and `build_trace({ linked, map, identity,
factory, loader, vfs, sql, worker, sqlite, process, threads })` (validating
optional `map` as a string or `Uint8Array`, forwarding it under the `"map"`
tag, and returning `{ mjs, wasm, trace, map, companions, capabilities }`). A
refused request (an `error` reply) leaves the compiler usable. A trap leaves
the reactor undefined, so the adapter then drops the instance, as `dispose()`
(idempotent) does, and every later call is refused before it allocates; a
failed open drops it too. `titanc.c` copies a request into the Lua state inside
the protected call, so
no Lua allocation happens unprotected.

### Bounded Wasm framing and trace fast paths

`titan-compiler/browsertrace.lua` shares a single bounded Wasm section walker
(`walk_wasm_sections`) and 5-byte `wasm_u32` LEB128 decoder across both
`dwarf_map` and `check_stripped`. Matching `staticmetadata.lua`, it requires
`#wasm <= U32`, bounds every section length, custom-section name length, code
body count, code body length, and DWARF extended-opcode length against
remaining bytes before advancing the cursor, and rejects LEB128 values longer
than 5 bytes or with a 5th byte above `0x0f`.

To accelerate trace extraction and rewriting inside both native `titanc` and
the playground's `titanc.wasm` without adding compiler-only code to user
browser applications, `titan-runtime/titan_browsertrace.h` implements three
internal C99 helpers (`_browsertrace_dwarf_map`, `_browsertrace_build_trace`,
`_browsertrace_scan_json_string`) using public Lua C API headers only:
`titan-runtime/ltitanlib.c` registers them strictly under
`#if !defined(TITAN_TARGET_BROWSER)` (so browser user apps linking `libtitan.a`
carry zero bytes of compiler-only trace code and zero extra Wasm imports), and
`titan-runtime/playground/titanc.c` registers them on the preloaded `titan`
module exclusively inside `titanc.wasm`. `scripts/playground_sdk.lua` asserts
`browsertrace._native_available()` during `titanc-bundle.lua` initialization
before returning the request handler so the bundled `titanc.wasm` cannot
silently fall back to pure Lua. `browsertrace.lua` detects these helpers
automatically and retains its pure-Lua implementation (with cached
`string.byte`, precomputed `B64_CHAR`/`VLQ_CACHE`, 1-byte LEB/VLQ fast paths,
reused 4096-element `packed()` chunks, deterministic `(start, end, seq_index)`
sorting, and `nr` row counting) as a fallback and differential test oracle.

## Limits

- The parser's LPegLabel limits are the native compiler's:
  parenthesized expressions nested 24 deep fail with `subcapture nesting too
  deep` (the capture nesting limit) and blocks nested 60 deep with
  `backtrack stack overflow` (the backtrack limit). Both are raised as
  errors, which the adapter throws, rather than reported as diagnostics.
- A `foreign import` needs C header preprocessing, which needs `wasi-sdk`;
  the compiler reports that as a diagnostic. Explicit source imports of pure
  Titan modules need no C and work.

## Verification

`spec/playground_spec.lua` covers the in-memory strategy, the catalog round
trip, its digest binding and its rejections, the emit-only context rules and
`driver.emit_module_c`'s refusals, every playground operation over the
installed SDK (module selection with folders and target variants,
import-string completion, request and project errors, the entry's reserved
directory and pure source imports across directories), a foreign-function
dependency's relative header through a host strategy, a program linked from
emitted C whose trace names its frames (with the browser toolchain) across both
post-opt DWARF and pre-opt `prepare_trace` -> `wasm-opt -ism/-osm/-osu` ->
`build_trace(..., map)` pipelines (including the playground Binaryen recipe
modeled by `playground_optimizer_flags` without `-O1`, exact trace parity,
256 KiB coroutine stack-check trapping, `MAX_BODY_BYTES = 7,654,321` body
attribution on pre-mapped images, and unstripped `.debug_*` refusal), the
`titanc.wasm` request handler over a stand-in service (framing, `capabilities`
JSON with explicit `null` storage, tag-specific wire diagnostics, and every
refusal, with no SDK), a native `--no-source-records` build whose objects carry
no record, and the recipe's ownership hardening (refusal of unowned or
symlinked `build_dir`/`out_dir`, recursive symlink refusal in reused
`build_dir`, legacy `titan.a` refusal in unmarked/symlinked/mixed outputs and
preservation when a retry fails before publication, and `.titan.a.gz.stage`
preflight refusal as unmarked/symlink/mixed or arbitrary `*.tmp` plus
post-preflight stale-stage reclamation).
`spec/browser_trace_map_spec.lua` covers `browsertrace.check_stripped`, bounded
5-byte `wasm_u32` and section/body framing rejections, multi-chunk `packed()` /
wide-VLQ parity, differential native-C-vs-pure-Lua byte-for-byte parity
(including deterministic equal-span tie-breaking, late URL/error precedence,
64-bit scan positions, and a C GC-reentry / OOM guard fixture).
`spec/playground_spec.lua`'s SDK cases pend without the browser toolchain and
SDK and run in the
[`browser-stdlib`](continuous-integration.md#browser-stdlib-job) playground
shard, which also builds the bundle and verifies `libtitan.a` excludes
compiler-only browsertrace symbols while `wasm32` honors 64-bit scan positions.
`spec/driver_spec.lua` publishes lean worker objects from the records the
coordinator carries, and `spec/titanc_parallel_spec.lua` checks the option's
conflicts. `make playground-sdk` ends with `scripts/playground_smoke.mjs`,
which verifies canonical `titan.a.gz` against `link-plan.json` and
`analysis-target`, exercises DWARF `.debug_line` extraction and `TTRC` encoding
through `titanc.wasm`, and drives the new `titanc.wasm` through its adapter:
every operation (including `prepare_trace` and pre-mapped `build_trace`
capability gating), UTF-16 offsets, a failed open, recovery after refused
requests, independent instances and disposal.
