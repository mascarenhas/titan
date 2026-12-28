# Driver, session API, and toolchain

In Titan 0.7.0, the driver is a self-hosted Titan program compiled to native
machine code (and to the portable WebAssembly bootstrap seed) rather than a
Lua script over a C emitter:

- **Launcher (`tools/titanc_start.c` → `bin/titanc`):** a tiny C executable
  that answers `--print-root` directly without loading any provider, resolves
  the installed root from its own executable path, and executes the sibling
  driver binary (`bin/titanc-driver`, or `bin/titanc-driver.exe` on Windows).
- **CLI driver (`tools/titanc.titan` + `tools/titanc_host.*.titan` → `bin/titanc-driver`):**
  parses CLI flags, discovers the active `target.tpk` target pack (`TPK\1`),
  opens the LLVM replay host (`libexec/titan/0.7/llvm-worker`) and Clang
  C-FFI query worker (`libexec/titan/0.7/query`), and drives `driver.Session`,
  `build.run`, `lint.check`, or `objects.check_provider`.
- **Reusable compiler session (`src/titan-compiler/driver.titan`):** shared by
  the CLI, editor / language-server hosts, and embedding hosts. A session owns
  its optional services (`cmodel.Queries`, `build.Services`), never mutates the
  caller's filesystem or published snapshots, and enforces non-overlapping
  request execution (`busy` / `closed` cancellation guards).
- **Resolution, analysis, and linting (`src/titan-compiler/resolver/`,
  `src/titan-compiler/analysis/`, `src/titan-compiler/lint/`):** pure-Titan
  modules with detached data structures and explicit `resolver.Files` I/O
  abstractions (`resolver.filesystem()` for host disk/VFS or
  `resolver.memory(...)` for in-memory snapshots).

---

## Module names and the search paths

A Titan module name is dot-separated (`foo.bar.baz`). Resolution splits source
lookup (`resolver/sources.titan`) from compiled-provider lookup
(`resolver/providers.titan`):

- **Source trees (`-t` / `--tree`):** searched in argument order, defaulting
  to the current working directory. Each logical module maps either to a flat
  file `foo/bar/baz.titan` (plus target-specific variants such as
  `foo/bar/baz.linux.titan`, `foo/bar/baz.browser.titan`) or to a folder module
  `foo/bar/baz/` with a main file (`baz.titan` / variant) and optional
  immediate contributor files (see [Folder modules](folder-modules.md) and
  [Target source selection](target-source-selection.md)).
- **Installed source fallback:** `<root>/lib/titan/0.7/` is searched read-only
  for `.titan` source after authored `--tree` roots.
- **Compiled provider roots (`--binary-root`, `TITAN_PATH_0_7`,
  `TITAN_PATH`):** `tools/titanc.titan` builds the ordered binary search list
  matching `titan-runtime/titan_path.c`:
  1. Explicit `--binary-root` directories in CLI order.
  2. `TITAN_PATH_0_7` if set in the environment (an explicitly empty
     `TITAN_PATH_0_7=""` overrides `TITAN_PATH` and yields an empty custom
     list); otherwise `TITAN_PATH` if set; otherwise, on native targets,
     `.` followed by `<root>/lib/titan/0.7/`.
  3. On `--target browser`, `<root>/lib/titan-browser/0.7/` (or
     `TITAN_BROWSER_SDK`) is appended.

Semicolon-separated entries in `TITAN_PATH_0_7` / `TITAN_PATH` follow the Lua
search-path tokens (`;;` inserts the default fallback; `!` expands to the
directory of the running executable).

### Source vs. compiled providers: the selection logic

`resolver/graph.titan` resolves each requested root and transitive import
against both `resolver.Providers` and `resolver.Sources`:

- **Ordinary compilation:** compiled providers matching the active target pack
  (`TargetSpec.abi_key`, ABI revision 3, compatible object format) win over
  source for imported modules unless the edge carries an explicit `.titan`
  source-import marker (`import "foo.titan"`), `--source-first` is active, or
  the module is an explicit CLI build root.
- **Testing (`--test`):** `tools/titanc.titan` enables `source_first = true`
  in `resolver.Options` so project source is preferred over stale compiled
  providers in `.` while still reusing installed SDK providers (`titan.*`).
- **Browser target:** only WebAssembly `.a` providers with valid ABI 3 `TTMD`
  metadata are eligible; native ELF/Mach-O/COFF archives and `.so`/`.dll`
  files are skipped or rejected when directly targeted.
- **Canonical prefix providers:** a multi-module provider (`prefix.so` /
  `prefix.a` / `prefix.dll`) is discovered by walking parent prefixes of the
  requested module name (`a.b.c` → `a/b/c`, `a/b`, `a`) and verifying its
  embedded `TTMD` public interface inventory via `objects.lookup`.

---

## Compiler I/O strategy

Compiler subsystems never touch the ambient host filesystem directly for
source or provider reads. Instead, `src/titan-compiler/resolver/resolver.titan`
defines the `resolver.Files` interface:

```titan
union Entry
  missing()
  file(canonical_path: string)
  directory(canonical_path: string)
end

interface Files
  function inspect(path: string): diagnostic.Result<|Entry|>
  function list(path: string): diagnostic.Result<|const {string}|>
  function read(path: string, max_bytes: integer): diagnostic.Result<|string|>
end
```

- `resolver.filesystem()` binds `Files` to `titan.fs` (native POSIX/Windows
  filesystem or the browser resident VFS), normalizing canonical paths with
  `fs.realpath`, rejecting dangling symlinks and non-regular files, and
  enforcing per-read byte caps without trusting `stat` size alone.
- `resolver.memory(...)` snapshots an in-memory map of file paths and bytes
  so editor sessions, tests, and the browser playground compiler can run
  completely off-disk.

---

## Language-server compiler API

`src/titan-compiler/driver.titan` and `src/titan-compiler/analysis/` provide
the compiler session API consumed by `titan-language-server` and embedding
hosts.

```titan
record driver.Config
  const source_roots: const {string}
  const binary_roots: const {string}
  const queries: cmodel.Queries?
  const services: build.Services?
  const options: resolver.Options?
end

function driver.open(config: driver.Config, files: resolver.Files,
                     target: target.TargetSpec): diagnostic.Result<|driver.Session|>
```

A `driver.Session` exposes four non-overlapping request methods plus `close()`:

- `Session:parse(file: source.SourceFile, cancel: diagnostic.Cancel): diagnostic.Result<|syntax.FileSyntax|>` —
  parses a single source buffer without touching other files.
- `Session:analyze(request: analysis.Request, cancel: diagnostic.Cancel): diagnostic.Result<|analysis.Analysis|>` —
  resolves and typechecks `request.roots` with unsaved editor `request.overlays`
  (`Overlay.replace(SourceFile)` / `Overlay.remove(canonical_path)`), minting
  an immutable monotonically numbered `analysis.Analysis` snapshot (`generation`,
  `issues`, hover/definition/reference indices). `analysis.validate_overlays`
  rejects duplicate overlay paths before reselection.
- `Session:complete(request: analysis.CompletionRequest, cancel: diagnostic.Cancel): diagnostic.Result<|analysis.Completion|>` —
  requires `request.base` to match the session's current `Analysis` generation
  (returning `StaleGeneration` otherwise) and runs disposable completion using
  the graph's pre-captured `resolver/catalog.titan` (`Catalog`/`Captured`) and
  `checker.observe` with zero disk or Clang I/O (see [Completion](completion.md)).
- `Session:build(request: build.Request, cancel: diagnostic.Cancel): diagnostic.Result<|build.Report|>` —
  requires `config.services` (returning `AnalysisOnly` otherwise) and invokes
  `build.run` (see [Build coordinator](build-coordinator.md)).

Sessions without `build.Services` are lightweight analysis-only sessions; they
never spawn LLVM workers or acquire output locks. Calling `Session:close()`
while a request is suspended marks the session closed, triggers its
`Cancellation` token, and defers releasing `queries` / `emitter` / `tools`
until the active call unwinds.

### Host C toolchain discovery

A host that analyzes or builds modules with C imports needs a
`target.Toolchain`. `titanc` and embedding hosts get theirs from
`titan-compiler.build`, so both read the same settings
(`build/discovery.titan`; the probes are in `build/probes.native.titan` and
`build/probes.browser.titan`):

```titan
function build.discover_toolchain(pack: target.TargetPack, root: string,
                                  files: resolver.Files): (target.Toolchain?, string?)
function build.system_includes(pack: target.TargetPack, files: resolver.Files, clang: string,
                               resources: string): ((const {string})?, string?)
function build.clang_resources(clang: string, browser: boolean?): string
function build.library_dirs(spec: target.TargetSpec, files: resolver.Files): const {string}
function build.wasi_sdk(files: resolver.Files): string?
function build.discover_optimizer(root: string): string
```

- `discover_toolchain` applies the `TITAN_CLANG`, `TITAN_LLD`, `TITAN_AR`,
  `TITAN_CLANG_RESOURCES`, `TITAN_CLANG_WORKER` and `WASI_SDK_PATH` settings
  [listed below](#reference-environment-variables-paths-and-flags). `root` is
  the Titan installation that holds `libexec/titan/0.7/query`. For a browser
  pack with neither `WASI_SDK_PATH` nor `TITAN_CLANG`, it uses
  the `wasi-sdk` 34 that installing the browser SDK downloaded, then the first on
  `PATH` (`wasi_sdk`), then `/opt/wasi-sdk`. `discover_optimizer` finds
  `wasm-opt` in the [same way](browser-target.md#toolchain-pins-and-tool-location).
- An invalid setting returns `nil` and a message. A missing tool does not: the
  first job that needs the tool reports it.
- `system_includes` returns `nil` for a browser pack or one with its own
  sysroot. Otherwise it lists `CPATH`, then `C_INCLUDE_PATH`, then
  `TITAN_SYSTEM_INCLUDES` or the host's defaults.
- The native probes may run `clang`, `xcrun`, `pkg-config` or `brew`, so call
  these functions inside a Task and keep the result. On a browser host they
  find nothing and run nothing.

### Browser analysis target

Passing the browser `TargetSpec` (loaded from `lib/titan-browser/0.7/target.tpk`,
with `source_label = SourceLabel.browser()`, `object_format = ObjectFormat.wasm()`,
and `binary_roots = { browser_sdk }`) to `driver.open` runs full browser-target
variant selection (`.browser.titan` + shared `.titan`), browser stdlib
resolution, and browser C-FFI header queries through the exact same `Session`
API without emitting objects.

### Interface recovery and the closed validator

Compiled providers carry detached `TTMD` public interfaces (`types.InterfaceSnapshot`)
validated on load by `metadata/validate.titan` and `objects.lookup` before
reaching `checker.check`. Because `types.InterfaceSnapshot` holds zero syntax
spans or resolver references, a `Session:analyze` snapshot and its detached
`analysis.Hover` / `analysis.Range` results never pin live compiler state or
Clang workers.

### Declared project manifests

A `driver.Session` operates on explicit `Config.source_roots`,
`Config.binary_roots`, and `analysis.Request.roots` rather than scanning
directories implicitly. External project manifests (such as editor workspace
configs or LuaRocks build rules) translate their declared roots into
`driver.Config` and `analysis.Request` / `build.Request`.

---

## Compilation and linking entry points

All compilation and linking flow through `build.run`
(`src/titan-compiler/build/build.titan`), invoked either directly by
`tools/titanc.titan` or via `Session:build`:

### Compiling one module

For each dirty source module in `resolver.Graph`:

1. `checker.check` produces an immutable `checker.CheckedModule` (queried
   against Clang 23.1 via `TCQ\6` only when `foreign import` is present).
2. `lower.build` (`src/titan-compiler/lower/`) translates `CheckedModule` to
   semantic `tir.TirModule`, checked by `verifier.semantic`.
3. `opt.rewrite` (`src/titan-compiler/opt/`) rewrites the semantic module when
   the build's [optimization policy](#titans-optimizer) enables it, and
   otherwise returns it unchanged.
4. `physical.lower_with` (`src/titan-compiler/physical.titan`) lowers semantic IR
   into ABI 3 physical `tir.TirModule` (hidden parameters, calling convention
   carriers, GC roots, write barriers, and outlined protection), checked by
   `verifier.physical` to mint a `verifier.VerifiedModule` proof.
5. `llvm.open_configured` + `Emitter:emit` (`src/titan-compiler/llvm/`) serializes the
   verified physical IR—including the public `TTMD` section emitted by
   `llvm/provider.titan:Image:accessors` / `src/bridge/llvm_replay.c`
   (`.titan.meta` on ELF, `__TEXT,__titanmeta` on Mach-O, `.ttmeta` on COFF,
   and a named data segment on Wasm)—into a `TLB\1` command stream framed over
   `TLE\2` to `libexec/titan/0.7/llvm-worker` (and companion C-ABI adapter
   units through `src/bridge/clang.cpp` when needed), receiving
   `backend.ObjectSet`.
6. Unless `--no-source-records` is set, `objects.seal` appends the private
   incremental source record (`.titan.source` on ELF/Wasm, `__TITAN,__src` on
   Mach-O, `.ttsrc` on COFF); `objects.for_link` strips this private record
   before linking or archiving.

### Titan's optimizer

`src/titan-compiler/opt/` rewrites verified Semantic TIR into equivalent, smaller
Semantic TIR. LLVM cannot make these rewrites because lowering hides them behind
runtime calls and root stores.

`opt.select(spec, instrumented, requested)` picks the `opt.Policy`: `--opt` and
`--no-opt` win; otherwise only a `production` target without `--test` or
`--coverage` is optimized. `build.run_with` and `Session:build_with` take the
policy. `build.run` and `Session:build` keep their behavior and never optimize.
Every object recipe hashes `Policy:key()`, so builds with different policies
never share an object. The emitter gets the matching `llvm.Policy` through
`llvm.open_configured`, which gates inline Map read probes, inline `#s` and inline
typed equality.

| File | Contents |
|---|---|
| `opt.titan` | Policy, statistics, pass order, and which functions are eligible |
| `analysis.titan` | The editable view of one function: reachable blocks, edges, dominators, and value replacement |
| `effects.titan` | Which operations may be deleted, shared or evaluated |
| `fold.titan` | Constant and branch folding, single-source block parameters, and dead-code removal |
| `guards.titan` | Tests and checks that a dominating edge already answered |
| `gvn.titan` | Sharing equal pure scalar results |
| `forward.titan` | Reads of values built in the same function, direct calls instead of known closures, bound methods and Interface wrappers, and `case` on known variants |
| `scalars.titan` | Removing objects and captured cells that never leave the function |
| `inline.titan` | Which functions can be copied into their callers, and which calls are worth it |
| `tails.titan` | Copies of a variadic function for a fixed number of trailing arguments |
| `recipe.titan` | Bodies that other modules may copy, and the key of each |
| `cross.titan` | Second versions of functions that copy bodies from other modules |
| `sidecar.titan` | The `.ttin` file that carries the recipes of a published library |
| `clone.titan` | Building the new function with fresh identities, and copying inlined bodies into it |

Callees are optimized before their callers, so a call copies a finished body.
Each round simplifies the function, then inlines the calls that qualify; at most
three rounds inline. This part stays inside one module; copies from other modules
are a [separate step](#bodies-from-other-modules).

These rules keep a rewrite safe:

- **The input is immutable.** A changed function is cloned. Every other function
  is reused by reference, and Physical lowering verifies the whole result again.
- **Some functions are skipped:** raw foreign bodies, scope-adoption helpers and
  every function with a recovery region (`catch`, `defer` and scopes).
- **An operation is rewritten only if `effects.titan` names it.** A type that
  mentions a type parameter disqualifies it, because erasure can add a check.
- **Folding is exact for every target.** Results that depend on the C library or
  locale, NaN results, C overflow and other undefined C cases, and integer
  division by zero stay at run time.
- **A type test never replaces a conversion.** `2.0 is integer` is true, yet the
  strict guard for `integer` rejects `2.0`.
- **A declared type is not proof of a value.** A typed callable can hold `nil` or
  `false` until it is called, `nil is boolean` is true, and boxing a wide C
  integer can raise. `never_nil` and `boxes_freely` in `effects.titan` list the
  types that do prove presence, and those that box without a check.
- **Uses of an implicit strict guard are neither added nor removed.** Physical
  lowering decides from those uses whether to defer the check to an erased
  parameter (`Graph:find_peeled`), and so where a wrong value raises. A call is not
  inlined if that would need to keep the result of such a guard alive.
- **Some C operands have one permitted use.** The space of an inline C array
  belongs to the allocation that follows, so a call that can raise in between is
  not inlined. The address of a C temporary can only be passed to a call, so that
  call is not inlined either.
- **Only scalars are shared by value numbering,** so no object lives longer.
- **Only a construction in the same function proves what a value is.** A `const`
  of function type can hold any Lua function, so calls through it stay indirect.
- **A wrapper is transparent only if its coercion converts nothing.** An Interface
  field that needs any conversion was converted once, at the coercion. Such a
  wrapper is kept, and so is one whose identity can be seen.
- **C values stay boxed.** Capturing or storing one can round or raise, so an
  object that holds a C value is never removed.
- **Nothing is collected earlier than without the optimizer.** The parts of a
  removed object get their own root for as long as the object had one. An inlined
  call keeps its arguments and the closure it went through alive from their
  evaluation until every way out of its body, even if the body ignores them. If
  the body can raise or loop, it also keeps the objects that the caller uses after
  the call. An object whose read, test, unwrap or comparison goes away stays alive
  up to that point. Only this function's own parameters need no such care: its
  caller holds them. Out-of-memory errors and the moment of a collection may
  change; a loop keeps the poll on its back edge.
- **Strings count as collectable.** C code can borrow the bytes of a string, and
  the allocator of an external string sees when it is freed.
- **A closure that shares a variable holding an object stays.** It can outlive the
  variable's scope, and is then the only thing that keeps the object alive.
- **Storing into a type parameter can raise.** A bounded parameter converts the
  value to its Interface, so an object with such a member is never removed.
- **`alloc_variant` never leaves its constructor.** The verifier rejects it
  anywhere else, so `case` is resolved from the constructor call itself.

Optimization comes before exact tracebacks. An inlined body gets an
`InlineFrame`, and the evidence below names it in the native debug information,
but LLVM can still merge two such frames. A browser traceback has one frame for
each Wasm function, so it omits them. The frame that remains keeps the caller's
name but can show the file and line of the inlined body, as in
`parser.titan:446: in titan.json.decode`. `llvm.Policy.inline_functions` also lets
LLVM inline Titan functions that have no recovery region; the entries for Lua
callers stay separate. Use `--no-opt` for exact frames.

A call that passes a fixed list of scalars to `...` gets a copy of the function
for that many arguments, in which `#...` and each `...[i]` are plain values. This
needs every index to become a constant inside the list; otherwise the call stays,
with its range check and message.

Not inlined: recursive and generic functions, functions that never return, other
calls with variable arguments, functions with flexible results or a recovery
region, and functions that use C storage, scopes or pins. A call that passes an implicitly
checked `value` is not inlined either.

`opt.SemanticEvidence` carries facts that TIR has no place for: the name of the
function that each inlined frame copies, the bodies that other modules may copy,
and the second versions described below. `physical.lower_with` translates them to
the identities it created, and `llvm.emit_lowered` uses them. Set `verify_each_pass` in a `Policy` to verify after every pass, as
`opt_test` does.

### Bodies from other modules

A module can also copy small public functions of other modules, whether they are
in the same build or in an installed library. Those modules can be replaced later,
so the copy is used only while the module that runs still has the same body.

**Recipes.** After its own optimization, a module offers the public functions that
compute with `boolean`, `integer`, `float`, and public records of them. The body
must have no recovery region, private function, module variable, C value or
operation that raises, apart from running out of memory. Only a function with
variable arguments may loop, since a copy for a fixed number has no loop left. It has at most 128
operations and 16 blocks. Its calls to other modules stay calls. `Encoder` in
`recipe.titan` writes a body in a form that depends only on what it computes, and
refuses everything else; the SHA-256 of that form, the target and the `TAK\1` keys
is the body's key.

**Copying.** `opt.specialize` first expands every call inside a recipe, to a depth
of 8 modules and 32 bodies, and gives up on the recipe if one call remains. The
bodies that one caller copies, and those they contain, may not exceed 32 either. It then
inlines the result like a function of the same module. The caller keeps its
original body and gains a second, fast one. A fast body is dropped if it still
creates a record of another module of a type that a copied body creates, so a module
never needs an import, a link or a metatable that its source did not ask for.

**Checking at run time.** `llvm/versions.titan` publishes two kinds of private name
through the `<prefix>symbols` lookup: `__titan_inline_1.KEY` gives the member that
has the body, and `__titan_inline_edge_1.KEY.N` gives a function that returns what
the module bound for its N-th call. When a module starts, it follows these names
through the modules it was bound to, and stores one byte for each distinct set of
bodies. Each call of the function branches on that byte. A module built without the
optimizer or by an older compiler has no such names, so its callers use their
original bodies.

**Builds.** `build/bodies.titan` optimizes a module when it is first needed and
shares the result, so objects do not depend on the number of jobs. The recipe of a
module whose object is reused is derived again from its source. An object's key
includes the keys of the modules it could copy from; see [incremental
compilation](incremental-compilation.md#bodies-copied-from-other-modules).

**Libraries.** A library build with the optimizer writes the recipes of its modules
to `<library>.ttin`, next to each `.a`, `.so` or `.dll`. A build without the
optimizer, or without any recipe, removes the file that an earlier one left there.
The file starts with `TTIN\1`, a format version, the target's triple and ABI key,
and the SHA-256 of the library. For each module, sorted by the bytes of its name,
it then holds the forms that `Encoder` wrote and their keys, in the order of the
source. Nothing goes into the library itself, and
`--check-provider` does not look at the file.

An optimized build that selects a library reads the file next to it. The file is a
hint, never an authority:

- It must name the exact library that was selected, so a file left from another
  version is ignored.
- `Section:decode` rebuilds every body of a module against the interfaces that the
  build has loaded, runs the Semantic verifier, and encodes the result again. The
  bytes and the key must come out the same, or the whole module is ignored.
- Any problem with a file only means that its bodies are not copied. It never
  fails a build. A file that appears, changes or goes away during the build does,
  like any other input.
- The checks at run time are the same as for modules of one build.

| Limit | One recipe | One file | One build |
|---|---:|---:|---:|
| Bytes | 16 KiB | 1 MiB | 16 MiB |
| Operations | 128 | – | 65,536 |
| Blocks | 16 | – | – |
| Recipes | – | 1,024 | – |
| Calls to other modules | – | 4,096 | – |

`Job:read_sidecars` applies the limits of the build to whole files, in the order of
the module graph and before compiling anything. The result therefore depends
neither on the number of jobs nor on what is reused. A missing or refused file also
decides what later ones may use, so the build remembers every file it looked for
and fails if one of them has changed by the time it publishes. A module's recipes
are decoded when something first needs them.

### Batch planning

`build/plan.titan` validates the whole dependency closure before emitting any
output: checking module symbol collisions, output-stem collisions,
source-adjacent installed outputs, `main` uniqueness (`MultipleMain` /
`MissingMain`), common library prefix (`ProviderPrefix`), archive-only provider
rules on dynamic libraries, `--no-uv-bootstrap` constraints, browser `--ldflag`
restrictions, and reserved compiler metadata overlaps.

### Linking a provider pair

When `build.Product` is `Product.library()` (or `Product.infer` with no `main`
root):

- **Linux / macOS:** links both `<prefix>.so` (shared library exporting
  `<stem>_{abi,abi_value,types,layouts,runtime,init,symbols}` and
  `luaopen_<stem>`) and `<prefix>.a` (static archive carrying the compiled
  objects, `--c-source` objects, `-X` objects, and `--provider-support`
  `TPS\1` objects).
- **Windows:** links `<prefix>.dll` (static providers are disallowed on COFF).
- **Browser (`--target browser`):** produces only `<prefix>.a`, validated
  structurally via `objects.check_provider` against the browser target pack.

### Linking a standalone program

When `build.Product` is `Product.program(path, static_link)` (or
`Product.infer` when one root declares `function main(args: {string}): integer`):

1. `Emitter:launcher` (`src/titan-compiler/llvm/launcher.titan`) compiles a
   synthetic launcher object (`titan.launcher`) containing the lexicographically
   sorted `titan_linked_entries` catalog, `titan_module_preload` registrations
   for every statically linked module, optional `titan_entry_skip_bootstrap`
   (`--no-uv-bootstrap`), and either native `main` or browser
   `titan_browser_initialize` / `titan_browser_entry` / `titan_browser_trace_identity`
   exports.
2. `build/host.native.titan` (or `build/host.browser.titan`) links the pack's
   runtime archives, launcher object, Titan objects, `--c-source`
   objects, `-X` objects, external provider archives, exported provider link
   inputs (`--export-lib` / `--export-framework`), CLI `-L`/`-l`/`--ldflag`
   arguments, pack startup objects, and pack link inputs with LLD
   (`clang -fuse-ld=lld` / `wasm-ld`). On Windows the only startup object is the
   [default manifest](windows-build.md#relocation-and-native-library-loading), which has to
   follow the caller's inputs.
3. On `--target browser`, `wasm-opt` (Binaryen 134) optimizes the linked Wasm
   image, `browsertrace.build` derives `<stem>.wasm`, `<stem>.wasm.map`, and
   deterministically gzip-compressed `<stem>.wasm.trace.gz` in pure Titan, and
   `build/browser.titan` emits the self-contained `<stem>.mjs` loader plus
   link-gated storage/SQLite companions when needed.

---

## The `titanc` command line

`tools/titanc.titan` parses CLI options and dispatches four top-level modes:

- **Default build mode:** compiles roots to objects (`-c`), library providers,
  or a standalone executable (`--exe`, `--static`, `--incremental`, `-j`,
  `--opt`, `--no-opt`, `--emit-llvm`, `--no-source-records`, `--no-uv-bootstrap`, `--c-source`,
  `--print-c-objects`, `-X`, `-I`, `-D`, `-L`, `-l`, `--ldflag`,
  `--export-lib`, `--export-framework`, `--provider-support`,
  `--source-first`).
- **Test mode (`--test`, `--test-dir`, `--test-exclude`):** discovers test
  roots via `resolver/discovery.titan`, synthesizes `titan.test.runner` via
  `build/test.titan`, and links a test executable.
- **Lint mode (`--lint`, `--lint-enable`, `--lint-allow`, `--lint-deny`,
  `--lint-format=human|json`):** runs `lint.check` without emitting objects.
- **Provider validation (`--check-provider`):** runs `objects.check_provider`
  on compiled archives/shared libraries (used by `tools/installer.titan`).

Early-exit informational flags and usage diagnostics are handled inside
`tools/titanc.titan`:

- **Help and version (`-h`/`--help`, `-V`/`--version`):** `options()` answers
  as soon as either flag is parsed—before validating the target, SDK
  (`TITAN_ROOT`), `TITAN_JOBS`, or later arguments—by storing `help_text` (7
  groups, wrapped to 80 columns) or `version_text` (formatted from
  `ffi.TITAN_VERSION` and `ffi.TITAN_ABI_VERSION` in `titan.h` as
  `titanc <version> (ABI <abi>)\n`) in `config.answer`; `run()` writes
  `config.answer` to `os.stdout` and returns `0`. Both flags are treated as
  ordinary text after `--` or when consumed as another option's value (for
  example `--exe --help`). Lowercase `-v` remains `--verbose`.
- **Usage errors vs. build errors:** `Usage` exceptions (status `2`) and
  `misuse(...)` calls (status `1`, used for bare `titanc` and option conflicts
  whose callers expect exit status `1`) route through `complain(message)`,
  writing `titanc: <message>\n` followed by `usage_text`
  (`Usage: titanc [options] <module>...\nTry 'titanc --help' for more information.\n`)
  to stderr. Build, resolution, and compilation failures (`reject(...)` and
  `show(issues)`) do not append `usage_text`.

`tools/titanc_start.c` handles `--print-root` directly before invoking
`bin/titanc-driver`. On Windows, because `bin/titanc-driver.exe` dynamically
links its sibling `..\lib\titan\0.7\{titan,titan-compiler}.dll`, the launcher
records the caller's `TITAN_PATH_0_7` (or `TITAN_PATH`) in
`TITAN_DRIVER_CALLER_PATH` (`"unset"` or `"set:<value>"`, preserving
present-empty `""` without leaking stale ancestor values) and overrides
`TITAN_PATH_0_7` to `!\..\lib\titan\0.7` before spawning `titanc-driver.exe`;
`tools/titanc.titan` decodes `TITAN_DRIVER_CALLER_PATH` on Windows (falling
back to `TITAN_PATH_0_7` / `TITAN_PATH` on direct driver invocations).

### Progress reporting

`tools/titanc.titan` writes `-h`/`--help`, `-V`/`--version`, `--print-root`,
`--print-c-objects` (certified C object paths in argument order with `-c` and
`--c-source`), and lint reports (`report:human()` or `report:json()`) to
stdout. Progress, usage errors, and build/check diagnostics go to stderr in
deterministic order (`problem:format()` for located diagnostics and
`<name or titanc>: <message>` for external diagnostics).

The compiler computes for seconds without returning to the event loop: checking,
lowering and emission never suspend. Neither the terminal nor signals may depend
on the loop, and stages must not start to suspend for their sake, because the
order in which Tasks optimize modules and decode library recipes would then
depend on `-j` (`Job:catalog` in `build/bodies.titan`). So everything goes
through the cancellation check that each stage already makes:

- `LiveCancel` in `tools/titanc.titan` calls `ProgressReporter:pulse()`, which
  draws the next frame if 100 ms have passed. A ticker Task does the same while
  the build waits for its tools.
- `installation.open_terminal` supplies a writer that neither suspends nor blocks:
  `uv_try_write` on a private handle for the terminal. It keeps what a stopped
  terminal does not take. If the terminal cannot be opened again, progress is
  plain, and plain lines go through `os.stderr` as before.
- `installation.open_interrupt_guard` catches `SIGINT`, `SIGTERM` and `SIGHUP` in
  a thread with its own loop, and the check asks its channel.

A stage that computes for more than about 100 ms must therefore ask `cancel`
now and then. Emission does so in `Image:command`, the object readers in
`Budget:row` (use `objects.seal_with` and `objects.for_link_with` in a build).
`ProgressReporter:status` names what a build does while no module is active. It
is not an event, so a build that fails there prints no summary.

### GNU Make jobserver participation

Parallel compilation in Titan 0.7.0 is bounded by `--jobs N` (or `TITAN_JOBS`,
default `4`) using cooperative Titan tasks driving the worker pool inside
`build/build.titan` and `build/host.native.titan` (always `1` on the browser
compiler host). `titanc` does not parse `MAKEFLAGS` jobserver descriptors;
Makefiles pass explicit `-j` / `TITAN_JOBS` caps when coordinating sub-builds.

---

## Lint analysis

`src/titan-compiler/lint/` is a read-only analyzer over successfully checked
`syntax.ModuleSyntax` + `checker.Check` pairs (no filesystem, resolver, or
LLVM worker is needed).

- `lint.configure(directives)` validates ordered `--lint-enable`,
  `--lint-allow`, and `--lint-deny` directives (`all`, `warnings`, `hints`, or
  individual rule IDs). Default warnings emit; hints are off until enabled;
  enabling a rule cannot weaken a prior denial.
- Inline `-- titan-lint: allow(rule-id, ...)` directives are parsed from
  `syntax.Comment` tokens (`lint/directives.titan`).
- `lint.check(units, config, cancel)` walks declarations and elaborated
  statements/expressions (`lint/walk.titan`, `lint/declarations.titan`,
  `lint/expressions.titan`) and formats human or JSON (`FORMAT_VERSION = 1`)
  output via `lint/report.titan`.

### Lint rules

`lint.rules()` (`src/titan-compiler/lint/lint.titan`) defines 22 built-in rules
(4 default warnings and 18 opt-in hints):

| Severity | Rule IDs |
| --- | --- |
| Warning (default on) | `unused-local-binding`, `unused-lambda-param`, `prefer-record-call-shorthand`, `c-number-condition` |
| Hint (opt-in) | `unmatched-public-test-signature`, `union-identity-equality`, `stdlib-import-spelling`, `prefer-const-local-field`, `prefer-const-local`, `boolean-option-silent-truthiness-local`, `tautological-boolean-test`, `falsy-ternary-branch`, `ephemeral-interface-map-key`, `catch-reraise-resets-trace`, `extra-do-block-around-try`, `duplicate-record-literal-field`, `gc-finalizable-non-collectable-arg`, `gc-finalizable-captures-target`, `race-any-unmanaged-losers`, `header-dependent-public-c-export`, `dso-imported-record-literal`, `dso-closed-union-case` |

---

## The runtime support library: `titan-runtime/`

Compiled Titan modules link against the pinned Lua 5.5.1 archive plus the
C runtime in `titan-runtime/`:

- `titan-runtime/titan.c`, `titan.h`: core runtime support, nominal metatable
  creation, dense Arrays, coroutine/minicoro integration, libbacktrace stack
  traces, ABI 3 module activation (`titan_runtime_begin`,
  `titan_runtime_publish`, `titan_runtime_open`, `titan_runtime_import`), and
  state-scope publication/adoption (`titan_scope_publish`,
  `titan_scope_unpublish`, `titan_adopt_invoke`).
- `titan-runtime/abi3_entry.c`, `abi3_entry.h`: linked catalog registration
  (`titan_entry_catalog`, `titan_entry_skip_bootstrap`), standalone program
  startup (`titan_entry_main`, `titan_entry_initialize`, `titan_entry_run`),
  and entry argument-error helpers.
- `titan-runtime/abi3_values.c`, `abi3_values.h`: ABI 3 value conversions,
  nominal/record/union/interface binding and projection helpers, closure
  restoration, `titan_source_import`, `titan_scope_reserve`, string pool
  initialization, and ABI 3 compatibility helpers such as `titan_values_close`
  (newly emitted code restores `L->top.p` inline via `Image:close_values` in
  `src/titan-compiler/llvm/tagged.titan` and performs common `TValue`/slot
  operations inline across `llvm/tagged.titan` and `llvm/body.titan`, while
  `titan_values_close` and `titan_value_*` remain exported for hand-written C
  and Titan 0.7.0 objects; see [Values and GC](values-and-gc.md)).
- `titan-runtime/abi3_codecs.c`: ABI 3 Proto3/transfer wire primitives
  (`titan_wire_*`) backing LLVM-emitted `__titan_codecs` callbacks.
- `titan-runtime/titan_path.c`: runtime provider search path resolution
  (`TITAN_PATH_0_7` → `TITAN_PATH` → executable-relative `!;!/../lib/titan/0.7`
  and `TITANC --print-root` SDK fallback), `titan_module_preload`, and the Lua
  `package.searchers` Titan loader.
- `titan-runtime/ltitanlib.c`: the `luaopen_titan` support module
  (`lib/lua/5.5/titan.so`), exposing output lock userdata (`_output_lock_open`)
  and precise stat/access helpers (`_stat_precise`, `_executable_access`).

### The Titan package searcher

`luaopen_titan` (`lib/lua/5.5/titan.so`, exporting only `luaopen_titan` via
`scripts/titan_support_exports.map`) installs Titan's searcher into Lua's
`package.searchers`. When Lua calls `require "foo.bar"`, the searcher resolves
the module across `TITAN_PATH_0_7` / `TITAN_PATH` (including prefix providers),
loads the shared library (`dlopen` with `RTLD_LAZY | RTLD_GLOBAL` on Unix,
`LoadLibraryExW` on Windows), verifies ABI version `"3"` via `<prefix>_abi_value`,
and calls `luaopen_<prefix>`.

### The run-time Titan path and SDK fallback

`titan-runtime/titan_path.c` evaluates `TITAN_PATH_0_7` first (honoring an
explicitly empty value as empty), then `TITAN_PATH`, and finally the compiled
default `!;!/../lib/titan/0.7` plus the SDK fallback discovered from
`TITAN_ROOT` or `TITANC --print-root` (a single program name or path, never a
shell command line).

---

## Lua installation and executable-relative search paths

Titan 0.7.0 pairs with pinned **Lua 5.5.1** (`lua-5.5.1/`). The host Lua
binary uses executable-relative path resolution (`!` anchored to the executable
directory) so `<root>/bin/lua` finds `<root>/share/lua/5.5` and
`<root>/lib/lua/5.5` regardless of working directory or symlinks. Compiled
ABI 3 Titan objects embed exact Lua 5.5.1 struct offsets probed by Clang into
`target.tpk` (`src/bridge/target_layout.c`); upgrading the pinned Lua version
requires regenerating `target.tpk` and rebuilding all providers.

---

## Reference: environment variables, paths, and flags

| Variable | Owner | Effect |
| --- | --- | --- |
| `TITAN_ROOT` | `titan_path.c`, `titanc` | Override installed SDK root (`<root>/lib/titan/0.7`, `libexec/titan/0.7`). |
| `TITAN_PATH_0_7` | `titan_path.c`, `titanc.titan` | Semicolon-separated compiled provider search path (checked before `TITAN_PATH`; empty overrides fallback). |
| `TITAN_PATH` | `titan_path.c`, `titanc.titan` | Fallback compiled provider search path when `TITAN_PATH_0_7` is unset. |
| `TITAN_DRIVER_CALLER_PATH` | `titanc_start.c`, `titanc.titan` | Internal Windows launcher handoff (`"unset"` or `"set:<value>"`) preserving the caller's `TITAN_PATH_0_7`/`TITAN_PATH` while isolating `titanc-driver.exe`'s own DLL load path. |
| `TITANC` | `titan_path.c` | Single program name or path queried with `--print-root` when `TITAN_ROOT` is unset. |
| `TITAN_TARGET` | `titanc.titan` | Default target when `-T` / `--target` is omitted. |
| `TITAN_TARGET_PACK` | `titanc.titan` | Explicit `target.tpk` manifest path (overridden by `--pack` / `--target-pack`). |
| `TITAN_BROWSER_SDK` | `titanc.titan` | Override `<root>/lib/titan-browser/0.7` browser SDK directory. |
| `TITAN_BUILD_PROFILE` | SDK / rock build | `production` (default, LLVM `-O2`) or `validation` (LLVM `-O0`). |
| `TITAN_JOBS` | `titanc.titan` | Default `--jobs` concurrency cap (fallback `4`). |
| `TITAN_SYSTEM_INCLUDES` | `build/discovery.titan` | Semicolon-separated absolute host system include directories for native packs without a sysroot. |
| `TITAN_CLANG`, `TITAN_LLD`, `TITAN_AR` | `build/discovery.titan` | Override Clang, LLD, and `llvm-ar`. On `--target browser` with `WASI_SDK_PATH` set, `$WASI_SDK_PATH/bin/{clang,wasm-ld}` win over `TITAN_CLANG`/`TITAN_LLD`. |
| `TITAN_CLANG_RESOURCES` | `build/discovery.titan` | Override Clang resource directory (`clang -print-resource-dir`). |
| `TITAN_LLVM_WORKER`, `TITAN_CLANG_WORKER` | `titanc.titan`, `build/discovery.titan` | Override `libexec/titan/0.7/llvm-worker` and `libexec/titan/0.7/query`. |
| `WASI_SDK_PATH` | `build/discovery.titan`, `browser_toolchain.mjs` | Active `wasi-sdk` 34 root (`$WASI_SDK_PATH/bin/{clang,wasm-ld,llvm-ar}`). |
| `BINARYEN_ROOT`, `WASM_OPT` | `build/discovery.titan`, `browser_toolchain.mjs` | Active Binaryen `version_134.a` `wasm-opt` executable for `--target browser`. |
| `TITAN_OFFLINE` | `browser_toolchain.mjs` | `1` forbids an SDK build to download a missing `wasi-sdk` or Binaryen. |
| `TITAN_NODE` | Bootstrap, `titan-browser-run` | Node 26+ JSPI executable (never invoked by `titanc`). |

### Windows process transports

On Windows (MSYS2 CLANG64), `tools/titanc_host_os.windows.titan` supplies the
host OS label (`windows`), while `src/titan-compiler/bridge.native.titan` runs
`libexec/titan/0.7/llvm-worker.exe` and `libexec/titan/0.7/query.exe` over
binary pipes (`TLE\2` / `TCQ\6`) using standard `titan.os.spawn` pipe
descriptors without POSIX-only fork or jobserver assumptions (see [Windows build](windows-build.md)).
