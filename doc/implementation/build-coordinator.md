# Build coordinator

The build coordinator lives in the folder module `src/titan-compiler/build/`:

| File | Responsibility |
| --- | --- |
| `build.titan` | Top-level `build.run`, `Request`/`Services`/`Tools`/`Stage`/`Report`, cooperative `-j` compilation loop |
| `plan.titan` | Whole-graph validation, product inference, browser `--ldflag` policy, reserved compiler metadata preflight |
| `stage.titan` | Output-domain lock acquisition, `.titan-stage-*` atomic staging, input-path protection |
| `certificates.titan` | Object (`titan.object.3.4`), interface (`titan.interface.3.1`), requirement (`titan.requirements.3.1`), and link (`titan.link.3.2`) digests; `Job:restore` and `Job:revalidate` |
| `c_sources.native.titan` | `--c-source` compilation, `-MD`/`-MP` depfile parsing, `.native/` `TNC\1` certification |
| `bodies.titan` | Bodies that modules copy from each other, and from the `.ttin` files of libraries |
| `exports.titan` | Transitive `--export-lib` / `--export-framework` link-input ordering and conflict checks |
| `support.titan` | `--provider-support` (`TPS\1`) manifest verification and `-X` / `--extra-object` target/metadata checks |
| `link.titan` | Target link/optimizer argument lists and link orchestration |
| `link_cert.native.titan` | `.titan-links/` (`TLC\1`) final-link certificate validation and atomic persistence |
| `browser.titan` | Browser `.mjs` loader generation, capability-gated storage/SQLite/process/thread assets, `browsertrace.build` handoff |
| `test.titan` | Synthetic `titan.test.runner` generation from discovered `test_*` functions |
| `host.native.titan` | Native OS lock (`_output_lock_open`, `_stat_precise`), LLD/Clang/ar/wasm-opt spawning, provider export lists |
| `host.browser.titan` | Browser-hosted compiler `TLK\2` link transport (`compiler.link` binding), sequential worker limit `1` |
| `discovery.titan` | Public host C-toolchain discovery (`discover_toolchain`, `system_includes`, `clang_resources`, `library_dirs`, `wasi_sdk`, `discover_optimizer`) shared by `titanc` and library consumers |
| `probes.native.titan`, `probes.browser.titan` | Native host probes (`clang`, `xcrun`, `pkg-config`, `brew`, `wasi-sdk` 34 `PATH` scan) and portable browser stubs backing `discovery.titan` |

---

## End-to-end invocation sequence

`build.run(files, source_roots, binary_roots, queries, services, request, cancel, options)`
executes one self-contained build transaction against an active `target.TargetPack`:

1. **Request validation:** checks `request.roots`, `--jobs >= 1`, `--export-lib` /
   `--export-framework` library-only rules, `--no-uv-bootstrap` executable-only
   rules, and `-c` incompatibility with link-only inputs.
2. **Output-domain locking (`Tools:lock`):** acquires `.titan-build.lock` across
   at most two canonical directories (`--output` and, when distinct, the
   explicit `--exe` parent directory), creates an exclusive `.titan-stage-*`
   staging directory, and validates/records `.titan-target`.
3. **Graph resolution and typechecking (`resolver.resolve`):** discovers and
   parses source modules, resolves compiled providers, runs `checker.check`
   (with Clang `TCQ\6` queries only for modules using `foreign import`), and
   computes transitive module obligations (`resolver.Obligations`). When
   `request.test_build` is set, `build/test.titan` generates and checks the
   synthetic `titan.test.runner` module.
4. **Whole-graph planning and preflight (`Job:plan`):** checks symbol and
   output-stem collisions, `main` presence/uniqueness, provider common prefix,
   browser `--ldflag` policy, `--provider-support` (`TPS\1`), `-X` payloads,
   and reserved compiler metadata overlap before emitting any file.
5. **Incremental object restoration and parallel emission (`Job:build_objects`):**
   for each source module, computes `Recipe` (`titan.object.3.4`), attempts
   `Job:restore` when `request.incremental` is enabled, and dispatches misses
   across up to `worker_limit(request.jobs)` cooperative `async` tasks
   (`lower` → `verifier.semantic` → `physical` → `verifier.physical` →
   `Emitter:emit` → `objects.seal`).
6. **Certified `--c-source` compilation (`Stage:compile_c`):** after
   `build_objects()`, compiles or reuses authored C helpers under
   `<output>/.native/` (`TNC\1`).
7. **Final-link certification and linking (`Stage:link_reuse`, `Stage:link`):**
   computes `image_key` (`titan.link.3.2`), reuses verified outputs on a valid
   `TLC\1` hit, or—on a miss—compiles the synthetic `titan.test.runner` (when
   `test_build` is set) and `titan.launcher`, and links the provider
   pair/archive or standalone executable (plus `wasm-opt` + `browsertrace.build`
   + `build/browser.titan` for browser images) into `.titan-stage-*`.
8. **Input revalidation and rollback-capable publication (`Job:revalidate`,
   `Stage:publish`):** re-reads every source file, provider, observed C header,
   support object, and `-X` payload to confirm nothing mutated mid-build,
   publishes staged outputs via a rollback-capable per-file rename sequence,
   writes any `TLC\1` certificate via `.titan-links/.tmp-*` after pending
   renames succeed, and releases the output lock.

---

## Output-tree coordination

Two concurrent `titanc` invocations targeting the same `--output` (or an
explicit `--exe` parent directory) serialize on `.titan-build.lock`:

- **Lock acquisition (`build/host.native.titan`):** calls the audited runtime
  helper `titan._output_lock_open` to open `.titan-build.lock` without
  following symlinks and acquires a non-blocking OS lock in a `timer.sleep(10)`
  cancellation-aware polling loop. When two domains are locked, they are
  deduplicated and ordered by OS file identity (`lock.identity`) to prevent
  deadlock, and verified still linked to their paths after acquisition.
- **Lock-identity protection (`build/stage.titan`):** `stat_file_identity`
  (via `titan._stat_precise`) checks that no explicit `--exe` path aliases an
  active lock file via hard link or bind mount.
- **Staging and cleanup:** build outputs (`.o`, `.ll`,
  `.so`/`.a`/`.dll`, executable, and `.mjs`/`.wasm`/`.wasm.map`/`.wasm.trace.gz`/
  `.worker.mjs`/`.sqlite3.wasm`) are written inside an exclusive
  `.titan-stage-*` directory under the nearest existing destination ancestor
  and published via rollback-capable per-file renames only after the whole
  transaction succeeds (missing destination subdirectories are created only
  during publication and removed on rollback; `TLC\1` records are then
  persisted separately via `.titan-links/.tmp-*` rename); any failure or
  cancellation removes the staging directory via `defer`. Once outputs are
  published or rolled back, a file that can't be deleted never fails the build:
  `discard` skips it and removes the rest.
- **Leftover staging directories:** a killed build leaves its staging directories
  behind, and on Windows so does replacing a running program. Their names are
  `.titan-stage-<owner>-<nonce>`, where `<owner>` is 12 hex digits of the SHA-256
  of an output lock's file identity: the lock of the directory itself if the build
  holds one there, otherwise the lock of `--output`. When a build closes, and
  before it releases its locks, `Transaction:reclaim` looks in its locked
  directories and in every directory where it staged, and deletes the staging
  directories whose owner is a lock it holds. Holding the lock proves that their
  build is gone. (A linker that a killed build left running then fails to write its
  output, which nothing reads.) The location doesn't prove it: `-o out` stages `a.b`
  in `out/a`, where a concurrent `-o out/a` holds a different lock. If a build was
  killed while publishing, the backup of an old output goes too. Links, regular
  files, and directories with another owner or none are left alone, including those
  of Titan 0.7.0, which has no owner in the name.

---

## Pre-dispatch output preflight

Before compiling any object or invoking the linker, `Job:plan`
(`src/titan-compiler/build/plan.titan`) checks that no output path collides
with another output, an input, a provider, or compiler-owned metadata:

- **Blocked compiler metadata paths:** `<output>/.titan-build.lock`,
  `<output>/.titan-target`, `<output>/.titan-links`, `<output>/.native`, and
  `<output>/.titan` (plus `.titan-build.lock` and `.titan-target` beside an
  explicit `--exe`).
- **Browser companion set:** for a browser executable `<stem>.mjs`, preflight
  reserves `<stem>.mjs`, `<stem>.wasm`, `<stem>.wasm.map`, and
  `<stem>.wasm.trace.gz` against all blocked paths, module objects, source
  files, observed C headers, providers, `-X` payloads, and `--c-source` files.
- **Input protection (`Stage:protect`):** every source file, observed header,
  provider, pack asset, browser SDK asset, support file, and `-X` payload is
  registered with `Stage:protect` so staging refuses to overwrite any build
  input.

---

## Cooperative compilation and worker transport

Unlike Titan 0.6's separate Lua `build_worker.lua` process protocol, Titan
0.7.0 runs the entire frontend, IR lowering, verification, and build
coordination in-process inside `bin/titanc-driver`, using Titan's cooperative
`async` tasks (`build/build.titan`) to feed concurrent requests to the
out-of-process LLVM/Clang bridge workers:

- **Native LLVM bridge (`libexec/titan/0.7/llvm-worker`, `src/bridge/llvm_main.c`):**
  speaks the binary **`TLE\2`** packet framing carrying **`TLB\1`** LLVM IR
  replay commands (and optional C-ABI adapter sources compiled via
  `src/bridge/clang.cpp`). Multiple concurrent workers are bounded by
  `--jobs` / `TITAN_JOBS` (`host.native.titan:worker_limit`).
- **Native Clang query bridge (`libexec/titan/0.7/query`, `src/bridge/query_main.cpp`):**
  speaks **`TCQ\6`** binary framing for `foreign import` header queries.
- **Browser compiler host (`build/host.browser.titan`):** runs sequentially
  (`worker_limit = 1`) and sends archive/shared/program/optimize requests over
  the **`TLK\2`** binary framing on the `compiler.link` browser host binding.
  No raw shell command or arbitrary `--ldflag` crosses `TLK\2`.

Every worker request checks `diagnostic.Cancel` between steps so
cancellation or session shutdown terminates pending work promptly without
leaving orphaned outputs.

---

## Native inputs and `--c-source` nodes

Authored C helpers and prebuilt native support objects enter the build through
three distinct, validated channels:

### `--c-source` compilation and records

`src/titan-compiler/build/c_sources.native.titan` compiles each `--c-source`
file with Clang using the active target pack's triple, CPU/features, sysroot,
profile flags, and explicit `-D`/`-I` arguments (without `-std=c99` and
without ambient `TITAN_EXTRA_*` flags), placing outputs under
`<output>/.native/`:

- Every compile passes `-MD -MF` (plus `-MP` on POSIX paths containing literal
  backslashes) and parses the depfile strictly as data (`parse_depfile`),
  rejecting NUL bytes and malformed phony rules.
- Each cached `.o` is paired with a fixed **72-byte** binary **`TNC\1`**
  certificate (`"TNC\1"` + 32-byte input digest covering pack `build_key`,
  tool identity via `_stat_precise` `ctime_ns`/version probe, source, and
  prerequisites + 32-byte object SHA-256 + 4 zero bytes), with the parsed
  `-MD` depfile bytes compared separately.
- Before reuse or publication, `objects.check_provider` with
  `ProviderPolicy.support()` confirms the `.o` matches the target pack and
  carries no smuggled Titan `.titan.meta` section.
- `--c-source` is rejected on the browser compiler host (`NativeInputs`).

### `-X` / `--extra-object` and `--provider-support`

`src/titan-compiler/build/support.titan` enforces strict target and metadata
hygiene on prebuilt native inputs:

- **`-X` / `--extra-object`:** every file is verified with
  `objects.check_provider(..., ProviderPolicy.support())` so Titan modules
  cannot be smuggled past `--binary-root` lookup. Library builds accept only
  `.o` objects for `-X`; prebuilt archives for standard-library providers use
  `--provider-support`.
- **`--provider-support` (`TPS\1`):** library-only binary manifest carrying
  magic `"TPS\1"`, the producing target pack's 32-byte `build_key`, ordered
  `(owner_code, sha256)` rows for authorized support owners (`titan.peg`,
  `titan.uv`, `titan.http`, `titan.sqlite3`, `titan.ssl`; only `titan.peg` on
  browser), and a trailing SHA-256 checksum. Each referenced `support.<owner>.<i>.o`
  is digest-checked, target-verified, and revalidated before publication.

### Recipe file digests and native library policy

- **Exported provider link inputs (`build/exports.titan`):** `--export-lib` and
  `--export-framework` are recorded in provider `TTMD` metadata (`types.LinkGroup`)
  and ordered topologically across statically linked providers; conflicting
  export declarations for the same provider fail with `LinkInputs`.
- **Invocation-local link flags (`build/plan.titan`):** `-L`, `-l`, and
  `--ldflag` are represented as `build.LinkArg` and never serialized into
  object `TTMD` metadata. On `--target browser`, `-L`, `-l`, `--export-lib`,
  and `--export-framework` are rejected, target-owned / LTO / debug /
  optimization `--ldflag` switches are rejected (`browser_disallowed_ldflag`),
  and the browser-hosted compiler rejects all `--ldflag` arguments.

---

## Final-link certificate and gate

`src/titan-compiler/build/link_cert.native.titan` caches whole-product links
under `<output>/.titan-links/` using binary **`TLC\1`** records (max 64 KiB,
max 16 outputs):

1. `Job:begin_link_key` and `Job:hash_object` (`certificates.titan`) compute a
   path-independent SHA-256 `image_key` over domain `"titan.link.3.2"`, the
   target pack `build_key`, exported link inputs, entry module, `--no-uv-bootstrap`,
   synthetic test runner source, program/optimizer flags, roots, linked module
   table, pack startup/runtime/provider assets, pack link inputs, all primary
   (and any recorded `ObjectSet` companions), support/extra objects, and `--c-source` digests.

2. `link_cert.native.titan` pairs `image_key` with a local target ID
   (`"titan.link.target.3.1"` + canonical destination path), the local linker /
   archiver / `wasm-opt` tool identities, and browser SDK asset digests.
3. Reuse is disabled (`cacheable = false`) whenever `--incremental` is off,
   `--no-source-records` is set, any invocation-local `-L`/`-l`/`--ldflag`
   (`request.native_links`) or exported provider link inputs
   (`exported_inputs()`) are non-empty (`build/build.titan`), or opaque ambient
   linker environment variables (`LIBRARY_PATH`, `COMPILER_PATH`, `LD_RUN_PATH`,
   `GCC_EXEC_PREFIX`, `DYLD_*`) are non-empty on native targets.
4. On a candidate `TLC\1` hit, `expected_outputs` derives the authoritative
   output inventory directly from `(product, roots, format)`, with or without the
   `.ttin` files of a library—never trusting
   cached path lists—checks regular-file / non-symlink status and executable
   mode, and verifies the exact SHA-256 of every output file on disk before
   skipping the link. On a cacheable miss, the new `TLC\1` record is written
   via `.titan-links/.tmp-*` rename after pending output renames complete.


On the browser compiler host (`build/host.browser.titan`), `link_reuse` is a
no-op (`nil`) and links run fresh through `TLK\2`.

---

## Automatic test-root discovery

`--test-dir DIR` and `--test-exclude MOD` are implemented across two modules:

- `src/titan-compiler/resolver/discovery.titan`: walks each `--test-dir` root
  (respecting target source variants and folder modules), selects modules whose
  leaf name matches `test`, `tests`, `spec`, `specs`, `*_test(s)`, or
  `*_spec(s)`, and filters out `--test-exclude` entries.
- `src/titan-compiler/build/test.titan`: inspects every non-installed module in
  the resolved graph via `metadata.test_functions(public)` to collect public
  `test_*` functions, synthesizes `titan.test.runner` as an ordinary Titan
  module with `main(args: {string}): integer`, and feeds it through the normal
  check → lower → LLVM → link pipeline (including frame-preserving `wasm-opt`
  skip passes for browser `--test` images).
