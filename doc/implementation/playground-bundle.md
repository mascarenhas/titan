# Browser playground and portable WebAssembly compiler bundle

Titan 0.7.0 ships a complete, offline-capable ABI 3 browser playground bundle
alongside its portable WebAssembly bootstrap compiler. The playground runs the
self-hosted Titan compiler (`titanc.wasm.gz`), an offline WebAssembly LLVM
23.1.7 + `lldWasm` reactor worker (`llvm-worker.wasm.gz`), the precompiled
browser standard-library archive (`titan.a.gz`), and optional `.d.ts` bindings
(`dts-bundle.lua`) completely client-side with zero host filesystem or Python
dependencies.

---

## Building the bundle

`make playground-sdk` (defined in `scripts/browser.mk`, delegating to
`scripts/playground_sdk.mjs` and `scripts/playground_llvm_worker.mjs`) requires
a **`validation`-profile browser SDK**, `WASI_SDK_PATH`, and an explicit
`TITAN_WASM_LLVM_WORKER` (prebuilt `llvm-worker.wasm`) or
`TITAN_WASM_LLVM_BUILD` (staged WASI LLVM build tree) unless `llvm-worker.wasm`
is already staged inside the browser SDK
(`scripts/playground_sdk.mjs:1310–1318,1381–1385`), and builds and verifies the
bundle into `PLAYGROUND_OUT` (default `out/playground`):

1. **Compiler runner (`titanc.wasm.gz`, `titanc.runner.mjs`, `titanc.runner.worker.mjs`, `titanc.mjs`):**
   - Compiles the self-hosted playground runner against the 28-module browser
     `titan-compiler.a` and browser `titan.a` into a Wasm image, normalized and
     gzip-compressed to `titanc.wasm.gz` (`< 25 MiB` static-host cap).
   - `titan-runtime/playground/titanc.mjs` (`openCompiler`) instantiates
     `titanc.wasm` via `titanc.runner.mjs`, streams `<I4>`-framed binary RPC
     requests over stdin/stdout, translates between the editor's 0-based UTF-16
     offsets and Titan's UTF-8 byte positions, and verifies `target.tpk`,
     `stdlib_catalog.bin` (`TPG\1`), `sdkSha256`, and any extra provider locks.
2. **Offline WebAssembly LLVM+LLD reactor worker (`llvm-worker.wasm.gz`, `llvm_worker.mjs`):**
   - `scripts/playground_llvm_worker.mjs` compiles `src/bridge/llvm.c` and
     `src/bridge/llvm_replay.c` under `-DTITAN_LLVM_WASM_ONLY` alongside
     `src/bridge/llvm_wasm_worker.cpp`, linked against a minimal `wasm32-wasip1`
     LLVM 23.1.7 + `lldWasm` archive closure (asserting zero `libclang`, zero
     x86/AArch64 backends, zero ELF/COFF/MachO linkers, and zero
     `LLVMParseIRInContext` text-IR parser).
   - Compresses to `llvm-worker.wasm.gz` (`~9.04 MiB` / `~9.48 MB` gzipped,
     well under the `25 MiB` static-host cap; built and cached in CI by
     `build-wasm-llvm`).
   - `titan-runtime/playground/llvm_worker.mjs` implements the minimal in-memory
     WASI preview1 filesystem (an immutable `mounted` SDK/provider layer plus a
     fresh per-`link()` ephemeral workspace layer that is discarded on every
     return or throw, and cleanly re-instantiates from the cached
     `WebAssembly.Module` on any trap or `!canRunAgain`).
   - Inside the playground, `TLB\1` IR emission and `wasm-ld` linking run
     in-browser inside `llvm-worker.wasm`, while pure-Titan
     `src/titan-compiler/browsertrace/` derives `.wasm.map` and deterministic
     `.wasm.trace.gz` directly inside `titanc.wasm`.
3. **Target pack, catalog, runtime archives, and companions:**
   - Copies the browser `target.tpk` (`TPK\1`), `stdlib_catalog.bin` (`TPG\1`
     binary catalog of public `TTMD` envelopes keyed by ABI key and raw
     `titan.a` SHA-256), `stdlib-sources.json`, `absent-modules`,
     `link-plan.json` (canonical JSON recording link inputs, flags, optimizer
     flags, and provider archive metadata), `titan.a.gz` (normalized RFC 1952
     deterministic gzip with zero mtime and OS `0xff`, published atomically via
     `.titan.a.gz.stage`), the WASI sysroot/runtime link inputs
     (`crt1-reactor.o`, `titan-runtime.a`, `liblua.a`, `libsetjmp.a`,
     `libwasi-emulated-*.a`, `libc.a`, `libclang_rt.builtins.a`), all 8 browser
     JS/Wasm runtime companions (`titan-browser.mjs`, `titan-wasm-factory.mjs`,
     `titan-browser-process.mjs`, `titan-browser-thread.mjs`,
     `titan-browser-vfs.mjs`, `titan-browser-sql.mjs`,
     `titan-storage-worker.mjs`, `titan-sqlite3-service.wasm`), and license
     notices (`LICENSE`, `THIRD_PARTY_NOTICES.md`, `LICENSES/`).
4. **Portable bootstrap seed (`compiler.mjs` / `compiler.wasm`):**
   - Separately from the browser playground, the offline 7-stage bootstrap
     pipeline (`scripts/bootstrap_sdk.mjs`, `scripts/bootstrap_stage.mjs`,
     `scripts/seed_integrity.mjs`) builds the host-bridged portable Wasm
     compiler (`tools/titanc_runner.browser.titan`), which delegates `TLB\1` /
     `TLE\2`, `TCQ\6`, and `TLK\2` to host services (`compiler.llvm`,
     `compiler.clang`, `compiler.link`) and ships inside
     `bootstrap/verified/bundle/` in `titan-0.7.4-1.src.rock`.

---

## The link-only provider

Both `titan.a.gz` in the playground bundle and extra provider packages built by
`make playground-provider` (`scripts/playground_sdk.mjs --provider BUNDLE ...`)
compile modules with `titanc --no-source-records` so private `.titan.source`
(`TTMD` kind `2`, format `4`) records are omitted while public `.titan.meta`
(`TTMD` kind `1`, format `2`) interfaces remain intact:

- Downstream browser images and link-only consumers resolve every exported type,
  signature, layout, and doc comment from `stdlib_catalog.bin` / provider
  catalogs, decompress the `.a.gz` transport asset to raw `.a` bytes, and mount
  and link the decompressed `.a` archive inside `llvm-worker.wasm`
  (`scripts/playground_smoke.mjs:59,243`).
- Omitting private incremental source records shrinks archive size and removes
  host-specific canonical source paths from redistributable bundles.
- Extra playground provider packages carry a canonical lock object checked by
  `openCompiler({ providers: [{ lock, catalog }] })` and are published
  atomically with deterministic gzip bytes (`< 25 MiB` cap).

### Reusing decoded provider interfaces

When `playground.open_bundle` (`src/titan-compiler/playground/catalog.titan`)
opens `stdlib_catalog.bin` and any extra provider catalogs, it constructs each
archive's `objects.Index` through `objects.index_from_envelopes`
(`src/titan-compiler/objects/lookup.titan`). Validating a catalog upfront
already decodes every public `TTMD` envelope with `metadata.read_public`, so
`objects.index_from_envelopes` retains the resulting immutable
`types.InterfaceSnapshot` map (`views`) alongside `target.triple` on the
returned `objects.Index`:

- On subsequent `check`, `hover`, `complete`, and `emit` requests,
  `resolver/providers.titan` (`Providers:claim`) and `resolver/catalog.titan`
  (`Catalog:dormant`) still run `index:lookup(name)` first to enforce orphan
  and stem-collision checks, then call `index:cached_view(name, destination)`
  and fall back to `metadata.read_public` only on a miss.
- `Index:cached_view(name, destination)` returns a retained snapshot only when
  `destination.abi_revision == 3`, `destination.triple == self.target_triple`,
  and `view.abi_key == destination.abi_key`; a different target gets `nil` so
  the caller decodes against `destination` and rejects target mismatches.
- Native physical-archive scans (`objects.index` / `scan`) store an empty
  `target_triple` and empty `views` map, retaining no decoded declaration
  graphs.
- Cache lifetime equals the `objects.Index` lifetime inside the opened bundle:
  replacing or unmounting an archive via `playground.WireHost` (`open`) swaps
  in a newly built bundle and fresh indexes (while a rejected `open` leaves
  the previous bundle in service), so stale interfaces cannot outlive an
  archive change or leak between separate hosts.

---

## Inspecting SSA TIR

`openCompiler().inspect_tir(files, moduleName = '')` shows how the compiler
lowered one project module: the control-flow graph of every function in
Semantic and Physical SSA TIR, storage-home counts, the counters of the emitted
`TLB\1` command stream, and stage timings. `playground.Service:inspect_tir`
(`src/titan-compiler/playground/inspect.titan`) implements it. It runs only when
called, and it reuses the snapshot of an earlier `check`, `hover` or `complete`
of the same files.

**Module selection.** An empty `moduleName` selects `main`, or the first checked
module by name when the project has no `main`. Every reply lists the modules that
checked, with their source paths, in `modules`:

| Selected module | Reply |
|---|---|
| Checked | `semantic`, `physical` and `tlb` are filled. `diagnostics` repeats those of `check`, which can concern only other modules or be warnings. |
| Failed to check, itself or through an import | `module_name` names it, `diagnostics` repeats those of `check`, and there are no graphs. |
| Not a project module | `module_name` is `""` and `diagnostics` holds one `unknown project module` error. |
| Failed in a later stage | `module_name` names it, `diagnostics` holds the errors of that stage, and there are no graphs. |

`tlb` is `null` whenever there are no graphs. Invalid project paths reject the
request, as they do for `check`.

**Function graphs.** Block and region IDs are the 1-based numbers in
`TirModule:dump()`; a `scope_id` of 0 means that the block is in no region. Each
function's `dump` is its exact slice of that text, and each block's `dump` is the
slice from its label through its terminator. A closure is named after the source
function that contains it, as in `adder [lambda#2]`. `homes.total` also counts
external homes, which have no counter of their own.

| `term_kind` | Outgoing edges: `kind` (`label`) |
|---|---|
| `jump` | `normal` |
| `branch` | `true` (`T`), `false` (`F`) |
| `variant` | one `variant` (variant name) per arm, `false` (`else`) |
| `invoke` | `normal` (`ok`), optional `error` (`err`), optional `cleanup` (`abdn`, an abandoned coroutine) |
| `raise` | optional `error` (`raise`) |
| `leave` | `cleanup` (`leave rN`) |
| `dispatch` | `normal` (`continue`), `cleanup` (`return`, `break`, `unwind`), `error` (`error`) |
| `adopt` | optional `normal` (`done`), optional `normal` (`ret`), `error` (`refused`) |
| `ret`, `adopt_done`, `propagate`, `unwind`, `unreachable` | none |

**Source spans.** The `span` of a function or block is
`{ path, from, to, line, col }`, or `null` for code outside the project. On the
wire, `from` and `to` are 0-based UTF-8 byte offsets. The adapter converts them
to UTF-16 offsets into the matching entry of `files`. A module generated from a
`.d.ts` file has no such entry, so its spans contain only `path`, `line` and
`col`. `line` and `col` are always the 1-based line and byte column of the start.

**Timings.** Each `timings` field is in milliseconds, and a stage that did not
run is 0. `physical_ms` includes the Semantic verification that Physical
lowering repeats. `total_ms` covers the whole request, including building the
graphs, so it exceeds the sum of the stages.

The wire request is `["inspect_tir", module, path, bytes, ...]`, and the reply is
`["ok", json]` with sorted object keys and the field names shown above.

**Before and after optimization.** `inspect_tir` always shows the module as
lowering built it. `inspect_tir_opt(files, moduleName = '', optimize = true)`
returns the same fields for either view. With `optimize` set, it first runs
[Titan's optimizer](driver.md#titans-optimizer) with every pass on; `semantic`,
`physical`, `tlb` and the later timings then describe the rewritten module.
Three more fields describe the rewrite:

| Field | Meaning |
|---|---|
| `optimized` | The `optimize` argument |
| `opt_ms` | Milliseconds spent optimizing, including its own verification |
| `opt_stats` | One `{ name, count }` per kind of rewrite; the list can grow |

The wire request is `["inspect_tir_opt", module, "0" or "1", path, bytes, ...]`.
`emit` optimizes only when the bundle's target has the `production` profile, so
the `tlb.sha256` of the matching view is the hash of the emitted unit.

---

## Offline `.d.ts` bindings

`scripts/playground_sdk.mjs` (with `scripts/dts_gen.mjs`) bundles the pure-Lua offline `.d.ts` bindgen
modules (`titan-compiler/dts.lua` + `titan-compiler/dts/*.lua`) into
`dts-bundle.lua`, loaded inside `titanc.wasm` over the private LPegLabel engine
so virtual `.d.ts` files in a playground project expand in memory into
`.browser.titan` and `.bindings.mjs` outputs without leaving the browser. On
the command line, the same modules ship as `bin/titan-dts-gen` in
`titan-browser-0.7.4-1.src.rock` (see
[Offline `.d.ts` binding generator](browser-target.md#offline-dts-binding-generator)).
