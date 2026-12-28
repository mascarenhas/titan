# The Titan compiler and runtime

This manual documents how Titan 0.7.4 is implemented: a **self-hosted
Titan-in-Titan compiler** (`src/titan-compiler/`) targeting **LLVM 23.1** (ABI
3) directly against the **Lua 5.5.1** object model, paired with host Clang/LLVM
bridges (`src/bridge/`), a small C runtime (`titan-runtime/`), and a portable
WebAssembly bootstrap seed (`scripts/bootstrap_*.mjs`,
`scripts/pack_source_rocks.mjs`). It is written for contributors changing the
compiler, runtime, or standard library. For the language itself, see
[*The Titan Programming Language*](../language/index.md).

## The pipeline at a glance

```
each flat P.titan or folder P/B.titan + immediate contributors
   │  resolver source discovery + parser.parse (src/titan-compiler/parser/)
   ▼
immutable syntax.ModuleSyntax  (closed unions + source.Span; no AST mutation)
   │  checker.assemble + checker.check (src/titan-compiler/checker/, types.titan)
   │  Clang C-FFI queries via TCQ\6 (src/titan-compiler/clang/ ↔ src/bridge/query.cpp)
   ▼
immutable checker.CheckedModule (detached types.InterfaceSnapshot, facts, plans)
   │  lower.build (src/titan-compiler/lower/) → tir.TirModule + verifier.semantic
   ▼
semantic TIR (src/titan-compiler/tir/, verifier/)
   │  opt.rewrite (src/titan-compiler/opt/), in optimized builds only
   │  physical.lower_with (src/titan-compiler/physical.titan) + verifier.physical
   ▼
physical TIR (ABI 3 reps/slots, outlined protection, GC roots & barriers)
   │  llvm.open + Emitter:emit (src/titan-compiler/llvm/) → TLB\1 replay stream over TLE\2
   │  (src/bridge/llvm_replay.c + src/bridge/clang.cpp C-ABI adapters)
   ▼
object files (.o carrying TTMD protobuf .titan.meta & .titan.source sections)
   │  build coordinator (src/titan-compiler/build/): --incremental object &
   │  .titan-links/ (TLC\1) link certification, --c-source (TNC\1), LLD link
   ├──► provider.so / provider.a (or .dll / browser .a) checked by objects.check_provider
   └──► executable (native LLD or browser wasm-ld → Binaryen 134 → browsertrace .wasm.trace.gz)
```

`tools/titanc_start.c` (`bin/titanc`) answers `--print-root` directly without
loading providers and forwards all other invocations to `bin/titanc-driver`
(`tools/titanc.titan`). `driver.open` creates a `driver.Session`, and
`build.run` (`build.Request`) locks the output domain (`.titan-build.lock`),
resolves the module graph against `target.tpk` (`TPK\1`), restores certified
objects (`--incremental`), compiles misses across cooperative `-j` tasks,
compiles `--c-source` helpers, and publishes providers or executables
atomically behind `.titan-links/` (`TLC\1`) certificates
([driver and toolchain](driver.md), [build coordinator](build-coordinator.md)).

Two invariants shape everything downstream of the checker:

* **Compiled code targets the Lua 5.5.1 ABI directly.** LLVM-emitted objects
  and ABI 3 runtime helpers (`titan-runtime/abi3_{values,entry,codecs}.c`) use
  exact Clang-probed layouts sealed in `target.tpk`, avoiding dynamic Lua C
  API overhead while keeping each release paired with pinned **Lua 5.5.1**
  ([Lua installation](driver.md#lua-installation-and-executable-relative-search-paths)).
* **Titan data is Lua data.** Every ordinary Titan value is representable as a
  Lua value, and physical TIR / LLVM lowering obeys Lua's generational
  collector invariants: fresh objects are anchored in rooted stack slots and
  mutations emit the required write barriers. Direct C FFI locals and native
  nominal fields are the deliberate exception, boxing only at a dynamic
  boundary.

## Reading guide

### Workflow, Build & CI

| Chapter | Covers |
| --- | --- |
| [Repository development workflow](repository-workflow.md) | Isolated prefixes, profile and environment hygiene, repository make/test commands, ABI 3 compiler tests, output routing, and shared-artifact ownership. |
| [Build and installation responsibilities](build-script-audit.md) | Makefile and LuaRocks ownership: Lua and native dependency preparation, `titanc --incremental` delegation, job pools, `make browser-sdk`, install targets, [ABI 3 SDK ownership](build-script-audit.md#abi-3-sdk-ownership), [module rock publication/removal](build-script-audit.md#module-rock-publication-and-removal), [portable seed integrity](build-script-audit.md#verifying-the-portable-compiler-seed), and [ABI 3 publication qualification](build-script-audit.md#abi-3-publication-qualification). |
| [Continuous integration and platform validation](continuous-integration.md) | Linux lanes, four-way coverage shards, `browser-toolchain`/`browser-stdlib`/`browser-playwright`/`browser-packaging` jobs, Windows bundled/system OpenSSL cells and caches, sanitizers, and macOS pre-merge gates. |
| [Experimental Windows build](windows-build.md) | Stock Lua DLL and SDK recipe, import-library OpenSSL DLL discovery, UTF-8 relocation, `titanc.exe` launcher, DLL publication, NTFS test ownership, and Windows runtime limits. |
| [Native test runner](test-runner.md) | `--test-dir` discovery, certified-object case discovery, synthetic runner, browser stdlib test images, parallel aggregate groups, and regression placement. |
| [Native source coverage](native-coverage.md) | Built-in LLVM relaxed-atomic line counters (`TLB_ATOMIC_INC`), `.coverage/` object separation, `build/coverage.titan` selection and pure-Titan `coverage.gcov`/LCOV/Cobertura/HTML reporting (zero `gcovr`/Python), and serial Make targets. |
| [Standard-library implementation rules](standard-library-maintenance.md) | Contributor rules for stdlib modules: declaration ownership, browser subset parity, Titan-first C/Lua/JS layering, call/result modeling, and boundary tests. |
| [Archived issue benchmarks](benchmark-archives.md) | Index of benchmark pre-release ZIP archives, SHA-256 verification steps, and commit permalinks to retired measurement and audit chapters. |

### Lexer, Parser & Type Checker

| Chapter | Covers |
| --- | --- |
| [AST and typedecl](ast-typedecl.md) | Immutable `syntax.titan`, detached `types.titan`, and elaborated `checker.titan` closed unions/records, `source.Span`, pass separation, and add-a-node checklists. |
| [Lexer and parser](lexer-parser.md) | Scannerless `titan.peg` Relabel grammar (`src/titan-compiler/parser/`), longest-match rules, foreign-body grammar, precedence, error labels, `source.Span`, and reentrancy. |
| [The type checker](checker.md) | `checker.assemble`/`checker.check`/`checker.observe`, `LocalVisibility`, `resolver/catalog.titan`, Clang `cmodel` queries, staged collection, definite assignment, non-fallthrough analysis, and pure per-check state. |
| [Type relations and boundary plans](type-relations-and-boundaries.md) | Consistency versus coercion, strict guards, dynamic conversion, C scalar rules, written casts, boundary matrix, and checker-owned plans. |
| [Const-value implementation](const-values.md) | `const` locals and fields, same-module `const` reads and `_init_callable_error` propagation, initializer-only write authority, Interface snapshots, concrete Array construction, optional maybe-const views, and linear-use freeze proofs. |
| [Generics](generics.md) | Rigid checking, local type inference, declared/erased-graph validation, Interface constraint erasure, [container views and Option adjustment](generics.md#container-views-and-presence), FFI admission, metadata serialization, and async owners. |
| [Interfaces](interfaces.md) | Structural satisfaction, frozen conversion and adapter plans, wrapper userdata layout, four dispatch paths, metatable identity, downcasts, and separate compilation. |
| [Union implementation](unions.md) | Parser lowering, variant descriptors, visibility, payload eligibility, `case` checking and non-fallthrough, runtime layout, dispatch, Lua exposure, and schemas. |
| [Record constructors](record-constructors.md) | Record-call desugaring, custom `new` overrides, private literal construction authority, provider metadata, Lua namespace calls, and stdlib usage. |
| [Type aliases](type-aliases.md) | Lazy resolution in the type namespace, foreign aliases, serialized `type_members`, and preserved nominal member lookup across providers. |
| [Named arguments](named-arguments.md) | `syntax.ExprKind.named_call` parser nodes, declaration parameter names (`types.Callable`), C prototype parameter names, checker normalization (`checker/calls.titan`), evaluation order, and missing-field synthesis. |
| [Explicit source-import collaboration interfaces](source-import-visibility.md) | `.titan` import markers, logical identity, loader views, checker staging, inherited C headers, private state sharing, and binary boundary rules. |
| [Documentation comments](documentation-comments.md) | LDoc comment attachment rules, detached document contract, declaration binding, `Documented` serialization, and language-server hover/completion export. |
| [Completion analysis](completion.md) | Coordinate-preserving source transforms, foreign type leaves, C struct literal field completion, state-adopting `in` lexical tracking, `M.@` frontier qualification, definite-assignment lexical filtering, detached saved descriptors, and private editor analysis. |

### Code Generation, GC & ABI

| Chapter | Covers |
| --- | --- |
| [Code generator: overview](codegen-overview.md) | `tir` → `verifier` → `lower` → `physical` → `llvm` (`TLB\1`/`TLE\2`), Clang C-ABI adapters, ABI 3 calling convention, `abi3_{entry,values,codecs}.c`, module protocol, runtime views, dependency wiring, and Lua upgrades. |
| [Values and the GC](values-and-gc.md) | `TValue` and Lua stack layout, inline `llvm/tagged.titan` value/slot operations, C types of Titan values, nominal userdata, generational GC invariants, caller-rooted inputs, and write barriers. |
| [Native nominal storage](nominal-storage.md) | Traced versus native record/union regions, embedded fixed C objects, trailing buffers, direct fresh construction, exact native options, and callback access. |
| [Dense Arrays](dense-arrays.md) | Backing/proxy userdata pair, deterministic `lenhint` length, writers, strict reads and writes, `const` snapshot/freeze lowering, and GC barriers. |
| [Code generator: constructs](codegen-constructs.md) | Per-construct TIR/LLVM lowering (`lower/` → `physical.titan` → `llvm/`) for locals, assignment order, loops (`lower/loops.titan`, `titan_gc_poll`), Maps, strings, operators, casts (`Image:fits_f32`), C indexing (`Flow:c_index`), `is`, calls, and runtime error messages. |
| [Closure adjustment wrappers](closure-adjustment-wrappers.md) | Callable shape adaptation, `nil_fill_result`, frozen adapter plans, wrapper eligibility and layout, native adapters, strict relays, and GC rooting. |
| [Immediately called anonymous functions](immediate-functions.md) | Inline lowering of immediately invoked lambdas: eligibility rules, inline return destinations, result demand, conversion edges, captures, and rooting. |
| [Variadic parameters](variadic-parameters.md) | `...: T` parser encoding (`syntax.Tail`), checker scoping (`checker/expansion.titan`), `TitanVarg*` descriptor ABI, checked C-scalar boxing into `value` varargs, and payload rooting. |
| [Flexible returns and contextual `value` calls](flexible-returns.md) | Representation of open return tails, finite/open result demand, callable adjustment, generated result runs, Lua-stack entries, and pending-return lifetimes. |
| [Spread expressions](spread-expressions.md) | `syntax.ExprKind.spread`/`subset` ownership, checker planning (`checker/expansion.titan`), generated carrier and result runs (`llvm/run_sinks.titan`), element reads with GC roots, and open-sink preflight. |
| [Error handling](error-handling.md) | Trace pinning, libbacktrace/fallback/browser trace backends, inline and [outlined protection](error-handling.md#outlined-protection), [logical outline frames](error-handling.md#outlined-protection-frames), pending control actions, volatile recovery spills, and unwind landings. |
| [Defer](defer.md) | `defer` grammar (`syntax.StmtKind.deferred`), in-place desugaring into nested `StatementKind.protected` regions, iterative `lower/recovery.titan:Builder:storage_in` home promotion, and `return`/`break` checks. |

### FFI, Lua C API & Browser Runtime

| Chapter | Covers |
| --- | --- |
| [Lua interop internals](lua-interop-internals.md) | Dual Lua-stack entries, dynamic conversion of containers and nominal types, module metatables, registry footprint, loading paths, and boundary safety. |
| [FFI internals](ffi-internals.md) | Clang 23.1 `TCQ\6` query worker (`src/bridge/query.cpp`, `src/titan-compiler/clang/`), detached `cmodel` descriptors, `TLE\2` C-ABI adapters (`src/bridge/clang.cpp`), semantic header observations, `titan/ffi.h`/`titan/scope.h` bridges, and owned storage. |
| [C FFI declarations and expressions](c-ffi-expressions.md) | C tag identity, `__typeof__`-shielded declarators, target arithmetic profile, batched acceptance probes and caching, `foreign bool`, `const`-only string pointers, value-checked C integer constants and bit-field widths, escaping temporary `owned` rejection, compound-literal macros, [C struct literals](c-ffi-expressions.md#c-struct-literals), counted byte copies, FAM allocation, and enums. |
| [Foreign-function implementation](foreign-functions.md) | Raw-C foreign-body grammar and checking, C99 literal/operator typing, allocation plans, ABI 3 raw-export and `TLE\2` C-ABI adapter planning, sequencing, [state scopes](foreign-functions.md#state-scopes) (`titan_scope_domain`, `TITAN_NOINLINE` invoker, Rule A6), [unassignable aggregate returns](foreign-functions.md#unassignable-results), and stdlib callbacks. |
| [Trusted Lua C API boundary](ffi-lua-api-followup.md) | Audited stdlib-only discipline for direct Lua C API calls, per-operation stack/root ledgers, and why it stays outside public FFI. |
| [Browser target](browser-target.md) | `--target browser` architecture: `wasi-sdk` 34 and Binaryen 134 pins, browser Lua and SDK, 24-module browser provider and subset parity gate, [browser storage runtime and worker](browser-target.md#the-browser-storage-runtime), [browser virtual-process runtime](browser-target.md#the-browser-virtual-process-runtime), [browser thread runtime](browser-target.md#the-browser-thread-runtime), automatic link-gating and companion publication, JSPI runtime, [Window shutdown](browser-target.md#window-shutdown), byte channels, [portable LLVM trace assets](browser-target.md#portable-llvm-trace-assets), [gzip trace tables and background loading](browser-target.md#eager-trace-loader-and-trace-metadata), `titan-browser-run` (`--imports`, `--processes`, `--bindings`, `--import-map`, `--cross-origin-isolated`), [offline `.d.ts` binding generator](browser-target.md#offline-dts-binding-generator) (`titan-compiler/dts/`, `scripts/titan-dts-gen`), and validation suites. |
| [Browser bridge runtime](browser-bridge.md) | Generated browser launcher, `titan/browser/` folder module foreign entries and pin table, JS file ownership (`titan-wasm-factory.mjs`, `titan-browser.mjs`, `titan-browser-vfs.mjs`, `titan-browser-sql.mjs`, `titan-storage-worker.mjs`, `titan-browser-process.mjs`, `titan-browser-thread.mjs`), `create({ imports, importsModule, reflection, directBlobBorrow })`, `BrowserValue` marshalling and `BrowserOptions`, [capability-attenuated reflection](browser-bridge.md#capability-attenuated-reflection-and-manifest-enforcement), [reflection caches and scratch space](browser-bridge.md#reflection-caches-and-scratch-space), [bulk byte transfer and zero-copy leaf sinks](browser-bridge.md#bulk-byte-transfer-and-zero-copy-leaf-sinks), synchronous C and JS (`BrowserSyncCallback`) callbacks, [coalescing DOM event sources and `HandleScope`](browser-bridge.md#coalescing-dom-event-sources-and-handlescope), `fetch`/`websocket` sources, [storage and SQLite host bindings](browser-bridge.md#storage-and-sqlite-host-bindings), [virtual-process host binding](browser-bridge.md#virtual-process-host-binding), and [thread host binding](browser-bridge.md#thread-host-binding). |
| [Browser analysis and source rocks](driver.md#browser-analysis-target) | Tool-free type checking against the Wasm archive, library-series `analysis-target` checks, lazy `wasi-sdk` probes, cache identities, and [browser source-rock publishing](browser-target.md#publishing-the-browser-source-rock). |
| [Browser playground bundle](playground-bundle.md) | Portable WebAssembly compiler (`compiler.mjs` / `compiler.wasm`, `tools/titanc_runner.browser.titan`), 28-module `titan-compiler.a`, host bindings (`compiler.llvm`, `compiler.clang`, `compiler.link` / `TLK\2`), link-only providers (`--no-source-records`), cached catalog interfaces (`Index:cached_view`), `resolver.memory`, pure-Titan `browsertrace`, and seed integrity (`SEED_SHA256`). |
| [Windows-host browser builds](browser-target.md#windows-and-other-hosts) | Shared browser SDK recipes and Wasm validation on Windows hosts, `wasi-sdk`/Binaryen discovery, and per-engine runner job ownership. |
| [Browser Wasm-EH longjmp contract](browser-target.md#wasm-eh-longjmp-contract) | `wasm-exnref` (`-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false`), ambient flag isolation, EH fingerprints, stale-record refusal, and protected JSPI suspension. |

### Build Coordinator, Incremental Cache & Providers

| Chapter | Covers |
| --- | --- |
| [Driver and toolchain](driver.md) | Module lookup, `driver.Session`, Titan path and SDK fallback, language-server API, compile/link entry points, `titanc` flags, [`titanc --lint`](driver.md#lint-analysis), and `titan-runtime/`. |
| [Compiler-owned build coordinator](build-coordinator.md) | `.titan-build.lock`, closure planning, preflight, cooperative `-j` workers (`TLE\2`/`TCQ\6`/`TLK\2`), staged publication, `--c-source` (`TNC\1`), `--provider-support` (`TPS\1`), final-link certificates (`TLC\1`), and `--test-dir`. |
| [Output-directory routing](output-directory.md) | `-o`/`--output` and `--exe` path mapping, lock domains, `.titan`/`.native`/`.titan-links` state directories, temporary files, and coverage artifact routing. |
| [Object-backed source modules](incremental-compilation.md) | `--incremental` and `-c` `.titan.source` certificates (`titan.object.3.4`), self-verifying `.native/` `TNC\1` and `.titan-links/` `TLC\1` records, `cmodel.Observation` Clang VFS header tracking, contextual owners, and pre-publication revalidation. |
| [Folder modules](folder-modules.md) | Folder main and contributor discovery, deterministic declaration order, single-AST assembly, canonical output stems, and standard-library ensembles. |
| [Target source selection](target-source-selection.md) | `src/titan-compiler/target.titan` variant filename classification, `-T`/`TITAN_TARGET` selection rows, folder sweeps, cache admission, logical stems, and Make inventories. |
| [Multi-module libraries](multi-module-libraries.md) | Common-prefix `.so`/`.a` provider selection, shared candidate search with the package searcher, canonical imports, validated publication, and the stdlib image. |
| [Static compiled modules](static-compiled-modules.md) | [ABI 3 metadata envelopes](static-compiled-modules.md#abi-3-metadata-envelopes), [generic and nominal wire shapes](static-compiled-modules.md#generic-and-nominal-wire-shapes), [raw declarations and scope origins](static-compiled-modules.md#raw-declarations-and-scope-origins), [exported links and restored source evidence](static-compiled-modules.md#exported-links-and-restored-source-evidence), [container readers and source seals](static-compiled-modules.md#abi-3-container-boundary), [checking complete providers](static-compiled-modules.md#checking-complete-providers), ABI 2 archive metadata (`OBJECT_RECORD_SCHEMA = "3"`, `link_inputs`/`link_provider`) and import inventories, producer-proved dynamic carriers, producer-grouped dependency-ordered link streams, `archive_member_kinds` structural validation, native dependency closure, container readers, target fingerprints, and provider validation. |
| [The linked provider set](codegen-overview.md#the-linked-provider-set) | Private per-state executable catalog (Unix, Windows, and browser Wasm on demand) that supplies reached archive members, app-owned source modules, and selected external required providers without initializing them early or publishing Lua loaders. |
| [Selective binary dependency verification](binary-compatibility.md) | [ABI 3 runtime views](binary-compatibility.md#abi-3-runtime-views), consumer-used compatibility projections, construction and closed-union proofs, generated load-time verification exports, and provider-owned slots. |

### Standard-Library Internals

| Chapter | Covers |
| --- | --- |
| [Coroutines](coroutines.md) | `titan.coroutine`: minicoro SELF/BACK routing, transfer roots, trace outcomes, native stacks and JSPI browser backend, retirement, [ABI 3 scope adoption](foreign-functions.md#abi-3-scope-adoption), [mixed-stack qualification](coroutines.md#abi-3-runtime-qualification), and abandoned-stack unwind. |
| [Async runtime and public libuv ownership](libuv-runtime.md) | `titan.async`: Task scheduler over public UV, browser driver, Completion/subscription/external waits, [state-scope callback adoption in `titan.uv`](libuv-runtime.md#state-scope-callback-adoption-in-titanuv), native retirement, receivers, workers, and Lua-state close. |
| [Extending the libuv binding](libuv-extension-guide.md) | Adding `uv_*` wrappers and Task adapters: native owners, foreign callback boundary, synchronization entries, external wake bridge, socket handoff, and teardown. |
| [Thread-library implementation](thread-library.md) | `titan.thread`: native bounded MPMC ring over external wake, registration pins, state-close withdrawal, endpoint release chain, OS-join retirement, shared `Group` and `thread.map` coordination, and [browser `SharedArrayBuffer` / Web Worker implementation](thread-library.md#browser-implementation) (`TWP\x02` wire framing, `titan-browser-thread.mjs`, `WaitHub`, `RetirementGate`, F1/F2 abandonment). |
| [Transfer-policy implementation](transfer-library.md) | `titan.transfer`: packet layout and classification, root Array and owned C primitive array transfer, raw-slot decode, closure snapshots, [ABI 3 closure authority](transfer-library.md#abi-3-closure-authority), [Interface witness dispatch](interfaces.md#abi-3-witness-registration-and-dispatch), scoped endpoint resource table, manual handoff, and [cross-worker wire packets and closure-ordinal transcoding](transfer-library.md#cross-worker-wire-packets-and-closure-transcoding). |
| [I/O-library implementation](io-library.md) | `titan.io`: target-shared interface facade, one-write `print` through current `os.stdout`, and owned `io.lines` iteration and close paths. |
| [Operating-system library implementation](os-library.md) | `titan.os`: native/browser clock, environment, directory (`cwd`/`chdir`/`homedir`/`tmpdir`), and parent-stream contributors, native process spawn rollback and [browser Web Worker virtual processes](os-library.md#browser-virtual-processes), captured streams, signals, transfer/disposal, and shell ownership. |
| [Lexical filesystem paths](standard-library-path.md) | `titan.path`: shared Titan/Lua lexical normalization, POSIX/Windows grammar selection, Windows volume/namespace parsing, and deliberate differences from Go. |
| [Filesystem-library implementation](filesystem-library.md) | `titan.fs`: descriptor ownership, one-shot async UV requests, Lua-state close abandonment, `File` transfer, metadata/canonical paths, `Watcher` buffering, and [browser VFS files](filesystem-library.md#browser-files). |
| [DNS and TCP implementation](libuv-networking.md) | `titan.net`: DNS/TCP policy above UV/async, cached socket addresses, default `TCP_NODELAY`, one-shot requests, dialing and listening, persistent and demand-driven reads, accept delivery, and connection transfer. |
| [TLS-library implementation](ssl-library.md) | `titan.ssl`: OpenSSL over `net.Connection`, trust contexts, PEM decoding, BIO ownership, duplex state machine, shutdown/EOF, transfer, and OpenSSL build modes. |
| [URL-library implementation](url-library.md) | `titan.url`: stored Relabel PEG parsing and normalization, labeled failure position tuples, and separate request-component boundaries. |
| [HTTP-library implementation](http-library.md) | `titan.http`: `RequestOptions`, native redirects, llhttp callback bridge, client pooling, upgrades, server keep-alive Tasks, response coalescing and endpoint inspection, transfer, and browser `titan:fetch` client. |
| [WebSocket-library implementation](websocket-library.md) | `titan.websocket`: HTTP upgrade handoff, bounded framing and UTF-8, control priority, operation lifetimes, connection transfer, and browser `titan:websocket` client. |
| [String-library implementation](string-library.md) | `titan.string`: exact-byte operations, `tostring`/`convertible` (`__tostring` registration), `format`/`pack` translation, regex compilation over `titan.peg`, match projection, `Writer` streams, and rooting. |
| [LPegLabel embedding and `titan.peg`](lpeglabel-embedding.md) | Vendored LPegLabel namespacing, typed Titan boundary, construction budgets and string labels, match adapter, Relabel translation, and provider payload. |
| [Mathematical-library implementation](math-library.md) | `titan.math`: fixed numeric wrappers over C99 math, xoshiro256** PRNG port, and length-bounded numeral parsing. |
| [Iteration-library implementation](iteration-library.md) | `titan.iteration`: `lua_next` stack ledger, generic erasure, generic-`for` iterator tuple, and closed projections. |
| [Garbage-collection library implementation](gc-library.md) | `titan.gc`: weak-mode and finalizer stack ledgers, finalizer marking, the `gc.finalizable<\|value\|>` idiom, the [`gc.keep_alive` intrinsic](gc-library.md#keep-alive-intrinsic), and collector controls. |
| [Lua-state and loading library implementation](lua-library.md) | `titan.lua`: native and browser composition (shared `loading.titan`), synchronous browser states and browser temporary I/O (`titan_browser_install_tmp_io`), preload snapshots, Receiver bootstrap, protected execution, native workers, and `load` and `require`. |
| [Reflection-library implementation](standard-library-reflect.md) | [ABI 3 reflection arenas](standard-library-reflect.md#abi-3-reflection-arenas), `titan.reflect` metadata ownership, descriptor hydration, constructor compatibility, generated field accessors, native projections, value classification, and owned C storage. |
| [JSON-library implementation](json-library.md) | `titan.json`: whole-document PEG parser, fold budgets, error locations, exact scalar conversion, reflection mapping, and shared writer resource policy. |
| [Protocol Buffers-library implementation](protobuf-library.md) | `titan.protobuf`: reflective and generated codecs, packed scalar and owned/fixed C primitive arrays, canonical heap buffer identity, portable copied-data policy, cached schemas, `TitanValue` fields, wire decoding, [metered compiler input](protobuf-library.md#metered-compiler-input), nesting limits, and anonymous roots. |
| [SQLite-library implementation](sqlite3-library.md) | `titan.sqlite3`: native packet boundary, worker reservations and lifetimes, connection transfer, cancellation, abandoned state-close waits, reflected row decoding, [browser connections](sqlite3-library.md#browser-connections), and [browser service frames](sqlite3-library.md#browser-service-frames). |

## Upgrading Lua

The pinned-Lua upgrade procedure is in
[codegen-overview](codegen-overview.md#upgrading-the-pinned-lua).

## Known limitations and quirks

Contributor hazards in the current implementation; each row links to the
owning section.

| Where | Contributor hazard / quirk |
| --- | --- |
| [AST and typedecl](ast-typedecl.md#the-cost-of-adding-a-node-or-type) | Syntax, semantic types, and checked graphs are separate closed Titan unions; adding a variant still requires updating every downstream stage (`parser`, `checker`, `lower`, `verifier`, `physical`, `llvm`, `metadata`). |
| [Lexer and parser](lexer-parser.md#non-reentrancy) | `parser.parse` is reentrant (immutable `peg.Pattern`, no mutable global parse state). `goto` and `finally` remain reserved words without surface statements. |
| [The type checker](checker.md#non-fallthrough-analysis) | Dead statements after a proven non-fallthrough statement are unchecked. Re-declaring a local in the same block shadows the earlier binding. [Per-check state](checker.md#process-global-state) is isolated per `checker.check` invocation. |
| [Code generator: overview](codegen-overview.md#compiled-module-abi) | Providers must be built against a matching ABI 3 `target.tpk`; `titan.protobuf`'s handoff entry validates its codec descriptor against the active runtime module at init. |
| [Variadic parameters](variadic-parameters.md#gc-discipline-descriptor-pointers-and-untraced-payloads) | `TitanVarg*` descriptor payloads are untraced (elements need independent roots) and capped at `TITAN_VARARG_MAX = 200`. |
| [Values and the GC](values-and-gc.md#gc-discipline-the-invariants) | Under Lua's generational collector, a missing write barrier or an unanchored fresh allocation causes reproducible use-after-free bugs. |
| [Dense Arrays](dense-arrays.md#failure-and-performance-boundaries) | Debug-library or raw C API code can corrupt the private backing/proxy cycle, writer, or `lenhint` without runtime detection. |
| [Error handling](error-handling.md#setjmp-sensitive-localparameter-spills) | Volatile address-exposed recovery homes rely on GCC/Clang guarantees rather than strict ISO C; whole-program LTO exposing Lua's error machinery requires requalification. |
| [C FFI declarations and expressions](c-ffi-expressions.md#longjmp-safe-aggregate-spills) | Untracked raw aliases and asynchronous C writes sit outside the tracked mutable-out recovery guarantee. |
| [Coroutines](coroutines.md#unwinding-an-abandoned-coroutine) | All translation units must share one sanitizer configuration. Abandoned-coroutine unwind relies on structured-entry invariants (violations abort), skips foreign C frames and non-protocol providers, and runs inside a non-yielding finalizer; Windows Fiber stack bounds are unvalidated. |
| [Async runtime: Lua-state close](libuv-runtime.md#lua-state-close-of-an-unretired-runtime) | State close unwinds parked Tasks and runs closure-registered `unregister` hooks inside a finalizer where awaiting, yielding, or starting a Runtime is forbidden and newer objects may already be finalized. |
| [Filesystem library: Lua-state close](filesystem-library.md#lua-state-close) | A `File` whose in-flight read, write, or flush is abandoned by Lua-state close leaks its OS descriptor until process exit so the worker never writes to a recycled fd. |
| [Transfer policy](transfer-library.md#packet-scoped-resource-table-titan_transfer_resource_table) | The packet resource table does not collect cross-channel cycles. Holding a [decode context past its decode](transfer-library.md#registration-attachment-and-claim) raises when idle, but reuse on a pooled frame during a later decode is undetected. |
| [Lua interop internals](lua-interop-internals.md#safety-summary) | Container boundaries validate only the outer representation; debug or C code can break private user-value, upvalue, and metatable invariants. |
| [Type relations and boundary plans](type-relations-and-boundaries.md#failure-contract-and-ffi-boundary) | Raw C pointers box as untyped light userdata, and `value as` raw-pointer casts are unchecked reinterpretations. |
| [Const values](const-values.md#array-relations-and-linear-use-analysis) | `array_freeze` falls back to copying unless `checker/linear.titan` proves the source Array has no surviving live mutable alias. |
| [FFI internals](ffi-internals.md#platform-constraints-and-failure-modes) | C-FFI header queries require `libexec/titan/0.7/query` (Clang 23.1) and cap type nesting at 48 and `TCQ\6` / adapter frames at 16 MiB. |
| [LPegLabel embedding](lpeglabel-embedding.md#construction-accounting-and-string-labels) | `behind` checks only projected tree size; the C engine alone enforces the capture-free, fixed-length, 255-byte look-behind limit. |

| [Driver and toolchain](driver.md#module-names-and-the-search-paths) | Without the native `titan` support module (or on Windows volumes lacking `ChangeTime`/file IDs), file observations fall back to coarse timestamps and re-hash headers per pass. The [SDK fallback](driver.md#the-run-time-titan-path-and-sdk-fallback) `titanc --print-root` query has no timeout. |
| [Driver and toolchain](driver.md#gnu-make-jobserver-participation) | The 0.7.0 `titanc` driver uses cooperative `-j`/`TITAN_JOBS` concurrency (GNU Make jobserver borrowing and interactive terminal progress are tracked separately from the core LLVM pipeline). |
| [Object-backed source modules](incremental-compilation.md#build-and-validation-ownership) and [Build coordinator](build-coordinator.md) | `TTMD` `.titan.source` certificates hash exact source bytes and `target.tpk` build keys; links with opaque native flags (`-L`/`-l`/`--ldflag`), `--export-lib`/`--export-framework`, or opaque linker env vars bypass `.titan-links/` reuse conservatively; `.titan-build.lock` covers local filesystems only. |
| [Multi-module libraries](multi-module-libraries.md#validated-publication) | The Titan searcher runs after Lua's searchers, so a provider directory on `package.cpath` or a stale `.lua` file on `package.path` shadows it. |
| [Static compiled modules](static-compiled-modules.md#publication-and-installation) | Archive and provider publication is recoverable within the process, not crash- or power-loss-atomic. |
| [Browser target](browser-target.md#scope) | Cross-heap JS/Lua cycles are not collected; production inlining can drop physical stack frames and WebKit/Safari has reduced trace fidelity; Lua's C-call limit is capped at 100; [browser analysis](driver.md#browser-analysis-target) checks types without compiling an image. |
| [Binary compatibility](binary-compatibility.md#generated-exports-and-runtime-verification) | Load-time verification is a protocol between generated providers, not a security sandbox for untrusted DSOs. |
| [Windows build](windows-build.md#test-ownership-and-keep-going) | The Windows native test aggregate runs in one serial process; only Unix splits it into parallel owner groups. |
| [Native source coverage](native-coverage.md#direct-execution-and-reports) | Coverage counts Titan executable lines only with no denominator exclusions; timing-sensitive paths can vary between runs. |
| [OS and networking libraries](os-library.md#shell-stream-transfer) | On Windows, live shell pipes and persistent-read sockets reject transfer while overlapped reads are pending (fresh sockets need one yield; see [TCP transfer](libuv-networking.md#connection-transfer-ownership)). Closing a shell stream [does not terminate](os-library.md#shell-process-stream) descendants. [WebSocket fairness](websocket-library.md#protocol-state-and-fairness) has no starvation bound, and [TLS](ssl-library.md#contexts-and-trust) omits CA directories, platform trust stores, and encrypted keys. |

## Repository map

| Path | What it is |
| --- | --- |
| `src/titan-compiler/` | Self-hosted 28-module Titan compiler library (`source`, `diagnostic`, `sha256`, `target`, `syntax`, `parser`, `cmodel`, `bridge`, `clang`, `types`, `checker`, `analysis`, `abi`, `tir`, `verifier`, `lower`, `opt`, `physical`, `metaread`, `metadata`, `backend`, `llvm`, `objects`, `resolver`, `browsertrace`, `build`, `driver`, `lint`). |
| `src/bridge/` | Native C/C++ LLVM 23.1 & Clang 23.1 host bridges: `llvm_replay.c` / `llvm.c` / `llvm_main.c` (`TLB\1` over `TLE\2`), `clang.cpp` (C-ABI adapters), `query.cpp` / `query_main.cpp` (`TCQ\6`), and `target_layout.c`. |
| `tools/` | Native CLI launcher `titanc_start.c` (`bin/titanc`), self-hosted compiler driver `titanc.titan` (`bin/titanc-driver`), host adapters (`titanc_host.{native,browser}.titan`, `titanc_host_os.*.titan`), portable browser compiler runner (`titanc_runner.browser.titan`, `titanc_transport.titan`), installer (`titan_installer.titan`, `installer.titan`), and `titan-dts-gen` command (`dts_gen.titan`, `dts_bundle.titan`). |
| `titan/` | Standard-library sources: 26 native roots linked into `titan.so`/`titan.a`, and 24 browser modules (including browser-only folder module `titan/browser/`); see [root list](multi-module-libraries.md#reserved-titan-and-the-standard-library-image) and [browser standard library](browser-target.md#the-browser-standard-library). |
| `titan-runtime/` | C runtime (`titan.h`/`titan.c`, `abi3_values.{c,h}`, `abi3_entry.{c,h}`, `abi3_codecs.c`, `titan_path.c`, `minicoro`, `transfer.h`, `ltitanlib.c`, Windows loader, SDK `titan/ffi.h`, `titan/scope.h`, and `titan/browser.h`) and `titan-runtime/browser/` (JS loader/bridge modules, runner, trace header). |
| `bootstrap/s1/` | S1-only bootstrap `metaread.titan` (`install_manifest`) used during cold `S0 → S1` bootstrap; excluded from ordinary builds and shipping rocks. |
| `titan-compiler/dts.lua`, `titan-compiler/dts/` | Decoupled offline `.d.ts` binding generator, inside the `titan-dts-gen` and the Lua module `titan-compiler.dts` of `titan-browser-0.7.4-1.rockspec`, and the playground. |
| `scripts/` | Build, bootstrap, rock-packing, and install tooling: `abi3.mk`, `abi3_base.mjs`, `bootstrap_sdk.mjs`, `bootstrap_stage.mjs`, `pack_source_rocks.mjs`, `target_pack.mjs`, `provider_support.mjs`, `seed_integrity.mjs`, `titan_install.lua`, `titan-install`, `titan-uninstall`, `dts_gen.mjs`, `windows_launcher.mjs`, `titan_support_exports.map`, and live verification harnesses (`check_*.mjs`). |
| `spec/` | Self-hosted Titan compiler suites (`spec/compiler/titan/compiler_tests/`), native/browser standard-library suites (`spec/stdlib/titan/`), and remaining transitional specs. |
| `doc/` | This implementation manual, [*The Titan Programming Language*](../language/index.md), and the [style guide](../style-guide.md). |

Start with [repository workflow](repository-workflow.md) for prerequisites,
isolated SDKs, profiles, and commands. [AGENTS.md](../../AGENTS.md) is the
compact agent routing and policy guide; the implementation chapters own the
operational and technical detail.
