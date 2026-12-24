# Titan agent guide

Titan is a statically typed sister language to Lua. In Titan **0.7.2 (ABI 3)**,
the self-hosted Titan-in-Titan compiler (`src/titan-compiler/`) compiles each
logical `.titan` module directly through typed IR (`tir` → `physical`) and
LLVM 23.1 (`TLB\1` over `TLE\2` via `libexec/titan/0.7/llvm-worker`, with
Clang 23.1 `TCQ\6` via `libexec/titan/0.7/query` for `foreign import`) against
the pinned Lua 5.5.1 internals. Start with the relevant documentation below
before changing its contract; read the matching chapters rather than loading
the whole manual into context.

## Startup and working rules

Before writing, editing, or reviewing any `.titan` source, read
[`.agents/skills/titan-programmer/SKILL.md`](.agents/skills/titan-programmer/SKILL.md).
It is the mandatory Titan basics cartridge; do not reconstruct Titan from Lua,
TypeScript, Go, or C. Load every applicable peer cartridge as well:

| Work | Skill |
| --- | --- |
| Everyday stdlib (`string`/`Regex`, `math`, `iteration`, `io`, `path`, `fs`, `os`, `gc`) | [titan-stdlib](.agents/skills/titan-stdlib/SKILL.md) |
| Application repository, build layout, executable delivery, browser application layout and deployment | [titan-application](.agents/skills/titan-application/SKILL.md) |
| Packaging and distributing Titan library modules as LuaRocks rocks (`titan-install`, `titan-uninstall`, staging `dist/`, rockspecs, source-only vs compiled rocks) | [titan-package](.agents/skills/titan-package/SKILL.md) |
| Native tests, fixtures, test-layer placement, filtering | [titan-tester](.agents/skills/titan-tester/SKILL.md) |
| Tasks, timers, cross-state Receivers, cancellation, libuv callbacks, native ownership | [titan-async](.agents/skills/titan-async/SKILL.md) |
| Cross-thread channels, thread handles, thread groups | [titan-thread](.agents/skills/titan-thread/SKILL.md) |
| URL, TCP, TLS, HTTP | [titan-networking](.agents/skills/titan-networking/SKILL.md) |
| WS/WSS messages, upgrades, controls, lifecycle, conformance | [titan-websocket](.agents/skills/titan-websocket/SKILL.md) |
| C imports, callbacks, Lua interop, `titan.lua`, browser `titan.browser` JavaScript bindings, authored runtime C and browser JavaScript (the loader, Wasm factory, `create({ imports })` host imports) | [titan-ffi](.agents/skills/titan-ffi/SKILL.md) |
| PEG/relabel parsers and combinators | [titan-pegs](.agents/skills/titan-pegs/SKILL.md) |
| Runtime schemas, nominal descriptors, reflected access | [titan-reflect](.agents/skills/titan-reflect/SKILL.md) |
| JSON, null policy, typed mappings, diagnostics | [titan-json](.agents/skills/titan-json/SKILL.md) |
| Proto3 wire serialization, record/union codecs, portable browser codec (`titan-protobuf.mjs`) | [titan-protobuf](.agents/skills/titan-protobuf/SKILL.md) |
| Async SQLite connections, prepared statements, Blob binding, cursors, transactions, handoff | [titan-sqlite3](.agents/skills/titan-sqlite3/SKILL.md) |
| Editing compiler completion internals (`analysis/completion.titan`, `checker/observations.titan`, detached descriptors) | [titan-completion](.agents/skills/titan-completion/SKILL.md) |
| Configuring, running, or querying `titan-language-server` via omp `lsp`/stdio (diagnostics, completion, hover, definition, refs, rename) | [titan-language-server](.agents/skills/titan-language-server/SKILL.md) |

For example, async networking behavior tests require programmer, tester, async,
and networking. The cartridges are the operational default; follow their links
into manuals, source, and focused tests for edge cases or contract changes.

When adding or changing a user-visible language feature, update **both** the
[language manual](doc/language/index.md) and
[implementation manual](doc/implementation/index.md), including their indexes,
in the same change. The paired [language](doc/language/functions.md#variadic-parameters)
and [implementation](doc/implementation/variadic-parameters.md) variadic sections
are the model. Documentation is part of done.

Much of Titan's architecture is intentional. Follow existing invariants for
routine gaps. If a solution appears to need identity tricks, symbolic/hard-link
dependencies, unusual indirection, or accumulating special cases, inspect the
design first and then ask the maintainer about the intended invariant before
adding a workaround.

Preserve concurrent checkout ownership. Use separate worktrees/source copies for
compiler fixtures and builds that share native Make outputs. Give concurrent
generated-code configurations distinct `--output` directories and incompatible
native inputs separate SDK prefixes. A different prefix alone does not isolate
build artifacts. Inspect checkout state before cleanup and remove only artifacts
owned by the current task.

## Find the implementation contract

The [implementation index](doc/implementation/index.md) contains the pipeline,
repository map, complete chapter catalogue, and known limitations. The
[language index](doc/language/index.md) is the normative syntax/API catalogue;
use the corresponding language chapter alongside an implementation change.
Read the [style guide](doc/style-guide.md) before application or stdlib work.

| Task | Read first |
| --- | --- |
| Add an AST node or type; audit visitors/decorations | [AST and typedecl](doc/implementation/ast-typedecl.md) |
| Syntax, tokens, precedence, labels, source locations | [Lexer and parser](doc/implementation/lexer-parser.md), [grammar](doc/language/grammar.md) |
| Checker staging, scopes, initialization frontiers, AST elaboration | [Checker](doc/implementation/checker.md) |
| Consistency, coercion, guards, casts/tests, callable/assignment plans | [Type relations and boundaries](doc/implementation/type-relations-and-boundaries.md), [language types](doc/language/types.md) |
| Generic inference, constraints, erasure, metadata | [Generics](doc/implementation/generics.md) |
| Const locals/fields/Arrays and initialization authority | [Const values](doc/implementation/const-values.md) |
| Record-call desugaring, `new` overrides, literal construction authority | [Record constructors](doc/implementation/record-constructors.md) |
| Transparent type aliases, owner namespaces, serialized `type_members` | [Type aliases](doc/implementation/type-aliases.md) |
| Interface field snapshots, method dispatch, structural satisfaction, wrapper conversions | [Interfaces](doc/implementation/interfaces.md) |
| Union constructors/payloads, `case` coverage, variant metadata and schema validation | [Unions](doc/implementation/unions.md) |
| Semantic TIR optimizer: `--opt`/`--no-opt`, `opt.Policy`, pass eligibility, `SemanticEvidence` | [Titan's optimizer](doc/implementation/driver.md#titans-optimizer) |
| Generated function entries/calling convention, closures/capture boxes, `_fn`, module `_init` | [Codegen overview](doc/implementation/codegen-overview.md) |
| Cross-state closure manifests, capture snapshots, fresh mutable cells, destination module loading | [Closure transfer metadata](doc/implementation/codegen-overview.md#cross-state-closure-transfer-metadata), [snapshot policy](doc/implementation/transfer-library.md#closure-snapshots); public [closure transfers](doc/language/closures.md#transferring-a-closure-between-lua-states) |
| Genuine Lua vs strict Titan calls, dynamic coercion, Lua-visible values and metatables | [Lua interop internals](doc/implementation/lua-interop-internals.md) |
| `TValue`/`Udata` representation, stack rooting, allocation anchoring, write barriers | [Values and GC](doc/implementation/values-and-gc.md) |
| Record/union traced UV and native payload, public prefixes, embedded C objects and tails | [Native nominal storage](doc/implementation/nominal-storage.md) |
| Arrays, proxy identity, length, Lua writes, strict reads | [Dense Arrays](doc/implementation/dense-arrays.md) |
| Operators, evaluation, control flow, Maps, generated constructs | [Codegen constructs](doc/implementation/codegen-constructs.md) |
| Function-type adjustment: target-tagged wrappers, native adapters, strict relays | [Closure adjustment wrappers](doc/implementation/closure-adjustment-wrappers.md) |
| Immediately called lambda inlining, logical frames, finite/open results, cleanup | [Immediate functions](doc/implementation/immediate-functions.md) |
| Named calls, declaration parameter names, omissions, source-order normalization | [Named arguments](doc/implementation/named-arguments.md) |
| Variadic input parameters, `...`, descriptor ABI, vararg scope and rooting | [Variadic parameters](doc/implementation/variadic-parameters.md) |
| Flexible result tails, finite/open result demand, contextual calls through `value` | [Flexible returns](doc/implementation/flexible-returns.md) |
| Array/integer-Map/vararg spread ranges, tail expansion, open-sink lowering | [Spread expressions](doc/implementation/spread-expressions.md) |
| `raise`/`catch`, traceback attribution, longjmp, cleanup | [Error handling](doc/implementation/error-handling.md), [defer](doc/implementation/defer.md) |
| Stackful coroutine transfer, minicoro, suspended roots | [Coroutines](doc/implementation/coroutines.md) |
| Clang 23.1 `TCQ\6` C-header queries, `foreign import`, detached `cmodel` descriptors, `TLE\2` C-ABI adapters | [FFI internals](doc/implementation/ffi-internals.md) |
| C casts/operators/macros/enums, `foreign bool`, value-checked C constants, `const`-only string pointers, temporary `owned` decay, FAM provenance, C struct literals (`foreign T { ... }`), target arithmetic, batched Clang answers | [C FFI declarations and expressions](doc/implementation/c-ffi-expressions.md) |
| Public/local C-ABI functions, runtime-resolved raw imports, restricted foreign bodies, C-ABI reverse adapters, sequencing, state scopes (`titan_scope`, `titan/scope.h`, `in <token> do ... catch ... [else ...] end`), unassignable `const`-field C aggregate returns | [Foreign functions](doc/implementation/foreign-functions.md) |
| Trusted raw Lua C API: stack/root ledger, protected independent-state calls, native preload helpers, longjmp, audited allowlist | [Trusted Lua C API boundary](doc/implementation/ffi-lua-api-followup.md) |
| Module lookup, LLVM/LLD compilation and linking, native CLI switches, `target.tpk` packs, SDK/tool paths, language-server `driver.Session` API, static linting (`titanc --lint`) | [Driver and toolchain](doc/implementation/driver.md), [linting guide](doc/language/toolchain.md#linting-with---lint) |
| Native loader/provider snapshots, canonical module selection, per-state Titan bindings, stable raw-function image bindings, ABI checks before initialization | [Module protocol](doc/implementation/codegen-overview.md#the-module-protocol), [dependency wiring](doc/implementation/codegen-overview.md#static-vs-dynamic-dependency-wiring), [runtime verification](doc/implementation/binary-compatibility.md#generated-exports-and-runtime-verification) |
| Generated files under `-o`/`--output`, `--exe` destinations, `.titan`/`.native`/`.titan-links` state, incremental/coverage paths | [Output-directory routing](doc/implementation/output-directory.md), [output user guide](doc/language/toolchain.md#output-directories) |
| Folder mains/contributors, declaration order, canonical module/output identity | [Folder modules](doc/implementation/folder-modules.md) |
| Target source selection: variant filenames, reserved labels, `-T`/`--target`/`TITAN_TARGET`, per-target selection rows, folder composition, canonical logical output, test-root discovery, Make inventories | [Target source selection](doc/implementation/target-source-selection.md), [language guide](doc/language/modules.md#target-specific-source-files) |
| Browser target: `--target browser`, `wasi-sdk` 34 and Binaryen 133 pins, fork browser Lua and its record (`LUAI_MAXCCALLS=100`, `wasm-exnref`), `target.tpk` (`TPK\1`), `production`/`validation` build profiles (per-profile LLVM/Binaryen flags, frame-preserving `--test` images and their Binaryen `--skip-pass` entries, measurements), `.titan-target` marker, archive-only providers, twenty-four-module standard provider (`os`/`io`, `fs`, `sqlite3`, `thread`, `http`/`websocket`), link-gated storage, virtual-process, and thread runtimes (`env.titan_browser_vfs_linked`, `env.titan_browser_process_linked`, `env.titan_browser_thread_*`), conditional `titan_browser_initialize_thread` / `titan_browser_thread_entry`, inventory audit (`compiler_tests.browser_stdlib_audit_test`, `scripts/browser_stdlib_inventory.lua`, `scripts/check_browser_gate.lua`), synchronous `lua` states and embedding parent streams, `.mjs`/`.wasm`/`.wasm.trace.gz`/`.wasm.map` images, pure-Titan `src/titan-compiler/browsertrace/` DWARF `.debug_line` trace table and deterministic gzip, background trace loading (`requireTrace`, `instance.trace`), protected entrypoint, runtime guards, budgets, `titan-browser-run`, offline `.d.ts` bindgen (`titan-compiler/dts/`, `scripts/titan-dts-gen`), live browser network and Playwright/CSP gates | [Browser target](doc/implementation/browser-target.md), [language guide](doc/language/browser-target.md) |
| Browser JavaScript bridge: browser-only `titan/browser/` folder module, installed `titan/browser.h`, shipped JS companions (`titan-browser-process.mjs`, `titan-browser-thread.mjs`, etc.), persistent initialize/run/call/drain/dispose lifecycle (`initialize_thread`, `thread_entry`, `runThread`), embedded `create(options)` image (`processes`, `importsModule`, `reflection`, `directBlobBorrow`), capability-attenuated reflection manifests, `BrowserOptions`, bulk `TypedArray`/zero-copy leaf sinks, `Promise` async wrappers, `BrowserSyncCallback`, `HandleScope`, state-token list and Titan callable pin table, wrapper and request hold lifetimes, `BrowserValue` runtime-type marshalling, requests and the notification queue, the `titan:fetch`, `titan:websocket`, `titan:dom_events`, `titan:raf`, `titan:resize`, `titan:vfs`, `titan:sqlite3`, `titan:process`, and `titan:thread` SDK sources | [Browser bridge runtime](doc/implementation/browser-bridge.md), [JavaScript bindings](doc/language/standard-library-browser.md), [loader API](doc/language/browser-target.md#the-loader-api) |
| Browser playground bundle: `make playground-sdk`, `make playground-provider` (`scripts/playground_sdk.mjs`, `scripts/playground_llvm_worker.mjs`), `titanc.wasm.gz` + `titan-runtime/playground/titanc.mjs`, offline `llvm-worker.wasm.gz` (~9.04 MiB / ~9.48 MB) + `titan-runtime/playground/llvm_worker.mjs`, `stdlib_catalog.bin` (`TPG\1`), `dts-bundle.lua`, link-only `titan.a.gz` (`titanc --no-source-records`, `< 25 MiB` cap, atomic `.titan.a.gz.stage`, `link-plan.json`), and the portable Wasm bootstrap seed (`bootstrap/verified/bundle/`) | [Browser playground bundle](doc/implementation/playground-bundle.md) |
| Trace backends: libbacktrace, `TITAN_NO_LIBBACKTRACE` fallback, browser trace backend (`.wasm.trace.gz`) | [Trace backends](doc/implementation/error-handling.md#trace-backends) |
| Explicit `.titan` imports: local visibility, trusted source provenance, inherited C headers | [Source-import visibility](doc/implementation/source-import-visibility.md) |
| Certified `--incremental` `.o` reuse, `.titan.source` (`TTMD` kind 2 format 4) certificates, `titan.object.3.4`/`titan.interface.3.1`/`titan.requirements.3.1`/`titan.link.3.2` digests, compile-only `-c` | [Incremental compilation](doc/implementation/incremental-compilation.md), [language guide](doc/language/toolchain.md#incremental-and-separate-compilation) |
| Whole-graph build coordinator (`src/titan-compiler/build/`), preflight, cooperative `-j` workers (`TLE\2`/`TCQ\6`/`TLK\2`), `.titan-build.lock`, `--c-source` (`TNC\1`), `--provider-support` (`TPS\1`), final-link certificates (`TLC\1`), `--test-dir` discovery | [Build coordinator](doc/implementation/build-coordinator.md) |
| Prefix providers, multi-root `.so`/`.a` bundles, Lua `require` through the Titan package searcher, staged pair publication | [Multi-module libraries](doc/implementation/multi-module-libraries.md) |
| Archive/object metadata (`TTMD` ABI 3, `.titan.meta`/`.titan.source`, `__TEXT,__titanmeta`/`__TITAN,__src`, `.ttmeta`/`.ttsrc`, `--export-lib`/`--export-framework`, `--check-provider`), ELF/Mach-O/COFF/relocatable-Wasm readers, `target.tpk`, static composition | [Static compiled modules](doc/implementation/static-compiled-modules.md) |
| Replacing a DSO: `TAK\1` erased export/callable keys, `TitanRuntimeModule`/`TitanRuntimeImport` runtime verification | [Binary compatibility](doc/implementation/binary-compatibility.md) |
| Hover/doc comments, completion (`analysis/completion.titan`), long-lived `driver.Session` clients | [Documentation comments](doc/implementation/documentation-comments.md), [completion](doc/implementation/completion.md), [language-server API](doc/implementation/driver.md#language-server-compiler-api) |

ABI 3 (`TITAN_ABI_VERSION "3"`, `TITAN_VERSION "0.7.2"`,
`TITAN_LIBRARY_VERSION "0.7"`) version identities live in
[`titan-runtime/titan.h`](titan-runtime/titan.h) and
[`src/titan-compiler/metadata/framing.titan`](src/titan-compiler/metadata/framing.titan);
wire protocol magic strings are pinned across `src/bridge/` and
`src/titan-compiler/` (`TPK\1`, `TCQ\6`, `TLE\2`, `TLB\1`, `TLK\2`, `TTMD`,
`TAK\1`, `TPS\1`, `TNC\1`, `TLC\1`, `TTRC\1`). ABI changes require a clean
compiler/runtime/provider rebuild without historical compatibility machinery
unless explicitly requested.

## Standard-library work

Read [standard-library maintenance](doc/implementation/standard-library-maintenance.md)
for implementation ownership, direct APIs, precise types, and audited Lua, C,
and JavaScript boundaries. Public behavior belongs in native Titan tests;
compiler mechanics belong in the corresponding compiler layer.

| Area | Implementation chapters |
| --- | --- |
| Native libuv owners/requests, callback lifetime, adding a binding or Task adapter | [Libuv extension guide](doc/implementation/libuv-extension-guide.md); [generic wait policy](doc/implementation/libuv-runtime.md) |
| Task scheduling, Completion waits, ResumeToken wakes, subscriptions, Runtime-close listeners, cancellation, shutdown, timers, monotonic clock | [Async continuation runtime](doc/implementation/libuv-runtime.md); public [async](doc/language/async-io.md) and [timer](doc/language/standard-library-timer.md) contracts |
| Cross-state `TransferValue` policies, flat packets, root Array and owned C array transfer, closure snapshots, custom hooks, manual native resource handoff, cross-worker wire packets and closure-ordinal transcoding | [Transfer policy](doc/implementation/transfer-library.md); public [transfer policies](doc/language/standard-library-transfer.md) and [conversions](doc/language/async-io.md#transfer-values) |
| Lossy coalescing Receiver ownership, copied packets, borrowed send handles, two-phase bootstrap/cleanup | [Receiver ownership](doc/implementation/libuv-runtime.md#cross-state-receiver-ownership), [bootstrap and teardown](doc/implementation/lua-library.md#receiver-bootstrap-and-teardown); public [receivers](doc/language/async-io.md#cross-state-receivers) |
| Cross-thread channels, standalone Thread handles, bounded Group and `thread.map` execution (native OS threads and browser `SharedArrayBuffer` / Web Worker threads) | [Thread library](doc/implementation/thread-library.md); public [thread](doc/language/standard-library-thread.md) contract |
| Shared I/O Interfaces, one-write printing through current `os.stdout`, owned line iteration on native and browser targets | [I/O library](doc/implementation/io-library.md), public [I/O contract](doc/language/standard-library-io.md) |
| Files, metadata, watchers, lexical paths | [Filesystem library](doc/implementation/filesystem-library.md), [path library](doc/implementation/standard-library-path.md) |
| OS helpers: native processes, signals and host queries; browser Web Worker virtual processes (`os.spawn`, `Process`, `ExitStatus`, `with_*`, `titan-browser-process.mjs`, `InputChannel`); shared calendars; process or instance environment; native descriptors or SDK-backed browser parent streams, declared backings and end hooks; Task exit | [OS library](doc/implementation/os-library.md), public [OS contract](doc/language/standard-library-os.md) |
| DNS/TCP, TLS, shared-port listener binds, URLs, HTTP pooling/framing/deadlines, `RequestOptions` and native redirects, the browser `fetch` client | [DNS/TCP request and stream adapters](doc/implementation/libuv-networking.md), [TLS](doc/implementation/ssl-library.md), [URL](doc/implementation/url-library.md), [HTTP](doc/implementation/http-library.md) |
| WebSocket framing, controls, byte/ownership handoff, retirement, the browser `WebSocket` client | [WebSocket library](doc/implementation/websocket-library.md) |
| PEG, relabel, private LPegLabel engine and payload | [LPegLabel embedding](doc/implementation/lpeglabel-embedding.md) |
| Byte strings, writers, regex, format/pack | [String library](doc/implementation/string-library.md) |
| Numeric functions, random, number parsing | [Math library](doc/implementation/math-library.md) |
| Independent Lua states, synchronous browser states and stock profile, native exclusive worker execution, preload snapshots, selected source loading and `require` cache | [Lua-state and loading library](doc/implementation/lua-library.md); public [Lua states and loading](doc/language/standard-library-lua.md) contract |
| Map/Array iteration, weak Maps, finalizers, collector controls | [Iteration](doc/implementation/iteration-library.md), [GC library](doc/implementation/gc-library.md) |
| Runtime reflection, public-constructor lookup, native projections/default construction, typed JSON mapping, asynchronous SQLite | [Reflection](doc/implementation/standard-library-reflect.md), [JSON](doc/implementation/json-library.md), [SQLite](doc/implementation/sqlite3-library.md) |
| Protocol Buffers encoding/decoding, packed scalar and owned/fixed C primitive arrays, portable copied-data codecs and public views, proto3 schemas, anonymous messages, reflected native fields | [Protocol Buffers](doc/implementation/protobuf-library.md); public [protobuf API](doc/language/standard-library-protobuf.md) |
| Native case discovery, subtests, cleanup, reporting | [Test runner](doc/implementation/test-runner.md), public [test API](doc/language/standard-library-test.md) |

Only `titan.uv` owns libuv FFI; adapters use ordinary compiled public UV imports
and generic async waits/subscriptions. Do not reach private binding or scheduler
state with `uv.titan`/`async.titan`. Keep GC-bearing semantic state on traced
owners, and preserve native ownership until terminal callbacks and cleanup.

## Build, test, and delivery

Read the matching workflow before executing commands or changing build policy:

| Task | Read first |
| --- | --- |
| Bootstrap Lua/LuaRocks, choose SDK, build/install/package/uninstall | [Repository workflow](doc/implementation/repository-workflow.md), [build responsibilities](doc/implementation/build-script-audit.md) |
| Third-party Titan module rocks (`titan-install`, `titan-uninstall ROCK [VERSION]`, `dist/{modules,browser,include,lib}` staging, SDK source fallback) | [Module rock publication](doc/implementation/build-script-audit.md#module-rock-publication-and-removal), [author packaging guide](doc/language/modules.md#packaging-and-distributing-modules-with-luarocks) |
| Production vs validation inputs, prefix isolation, effective flags | [Build profiles](doc/language/toolchain.md#build-profiles) |
| Test placement, shared helpers, fixture ownership, native aggregate | [Regression placement](doc/implementation/test-runner.md#regression-placement), [test-runner implementation](doc/implementation/test-runner.md), [repository workflow](doc/implementation/repository-workflow.md) |
| Linux/macOS lanes, sharding, caches, sanitizer diagnostics | [Continuous integration](doc/implementation/continuous-integration.md) |
| Real-toolchain browser gate (`wasi-sdk` 34 + Binaryen 133), `TITAN_REQUIRE_BROWSER_TOOLCHAIN`, `make lua-browser`, `make browser-sdk`, `make install-browser-sdk`, `make titan-stdlib-browser-test` (browser core stdlib suite), `make browser-stdlib-audit`, `make compiler-browser-gates-test`, Node 26+/JSPI-capable browser prerequisites, loader, runner, and trace suites, `scripts/check_browser_gate.lua`, the reviewed Wasm import allowlist (`scripts/browser_imports.lua`), the executable browser chapter (`scripts/doc_check.lua`, its clean checkout, the complete application's hosted deployment test), and the release records | [Browser target validation](doc/implementation/browser-target.md#validation), [browser SDK](doc/implementation/browser-target.md#the-browser-sdk), [browser standard library](doc/implementation/browser-target.md#the-browser-standard-library), [live network harness](doc/implementation/browser-target.md#the-live-browser-network-harness), [import manifest](doc/implementation/browser-target.md#import-manifest), [documentation checks](doc/implementation/browser-target.md#documentation-checks), [records](doc/implementation/browser-target.md#records), [`browser-toolchain`](doc/implementation/continuous-integration.md#browser-toolchain-job) job, [`browser-stdlib`](doc/implementation/continuous-integration.md#browser-stdlib-job) job, [`browser-playwright`](doc/implementation/continuous-integration.md#browser-playwright-job) matrix, [`browser-packaging`](doc/implementation/continuous-integration.md#browser-packaging-job) job, [installation](doc/language/installation.md#the-browser-lua-and-sdk) |
| Native ABI 3 built-in coverage (`--coverage`, relaxed-atomic LLVM counters, `.coverage/` objects, gcov/LCOV/Cobertura/HTML, zero gcovr/Python) | [Native coverage implementation](doc/implementation/native-coverage.md), [coverage commands](doc/language/toolchain.md#native-source-coverage) |
| Windows prerequisites, MSYS2 CLANG64 5-DLL SDK, DLL providers/launchers, native and browser tests | [Windows build](doc/implementation/windows-build.md), [Windows user guide](doc/language/windows-build.md) |

Use a prepared Lua **5.5.1** SDK and matching internal headers/archive, with
**LLVM/Clang 23.1**, **LLD**, **CMake**, **Node 26 (JSPI)**, and **OpenSSL 3+**
(plus `wasi-sdk` 34 and Binaryen 133 for browser targets; **zero Python**, **zero
Busted**, **zero LuaCov**). Ordinary builds default to `production`; repository
tests select `validation`. `PREFIX` owns Lua/LuaRocks and `ROCKS_TREE` owns
Titan's rock, SDK, and stdlib; the supported layout currently sets them equal.
Warm Lua/LuaRocks preparation does not rebuild installed programs after native
input changes.

For Unix verification, choose an absolute isolated prefix and put its `bin` on
`PATH`. Run from the repository root. The common entry points are:

```sh
make test                                              # run the full ABI 3 lint, compiler, stdlib, and (when installed) browser suites
make compiler-lint compiler-browser-lint               # strict all-rules lint for compiler, tools, and spec/compiler/titan/
make compiler-test TITAN_FILTER='^compiler_tests[.]'   # build and run portable ABI 3 compiler tests
make compiler-ffi-test                                 # run checker/TIR FFI (4 host×target cells) and Clang bridge harnesses
make compiler-cli-test TITAN_CLI_SHARD=all             # run migrated M4 ABI 3 CLI harnesses (batches|toolchain|browser; set TITAN_WASM_LLVM_WORKER to run #19 check_playground_sdk.mjs)
make titan-stdlib-test                                 # build and run the native stdlib aggregate
make titan-stdlib-test-run TITAN_FILTER='^ssl[.]tests[.]' # reuse its built executable
make titan-stdlib-browser-test                         # browser stdlib image under Node and Chromium (wasi-sdk, Binaryen, browser SDK)
make titan-native-coverage                             # native stdlib suite with built-in ABI 3 LLVM line coverage
```

All compiler and standard-library tests compile and execute directly through
the installed ABI 3 `titanc` binary (with `make compiler-test-inventory`
enforcing zero dropped modules across `spec/support/compiler_test_modules.mk`).
Canonical full runs must start without ambient `ROCKS_TREE`, `TITAN_ROOT`,
`TITANC`, `TITAN_PATH_0_7`, `TITAN_PATH`, `TITAN_TARGET`, `TITAN_TARGET_PACK`,
or `TITAN_BROWSER_SDK`; clear Lua path overrides (`LUA_PATH`, `LUA_CPATH`,
`LUA_PATH_5_5`, `LUA_CPATH_5_5`) for manual prefix-tool invocations too. Make sets its own `TITAN_ROOT` for the test suites (the SDK that
`TEST_TITANC --print-root` selects); that is not a reason to inherit one. See
the workflow for focused overrides.

Treat shared runtime archives, providers, the support module, and native
dependencies as Make-owned read-only inputs during compiler fixtures. Never
broadly delete `.a`, `.so`, or authored C fixtures. Clean affected generated/native outputs
when changing tools, flags, profile, or OpenSSL mode, following documented
ownership boundaries. Serialize builds that share those outputs.

Hosted Linux, macOS, and Windows CI and local validation are separate
evidence. Complete macOS validation remains a pre-merge gate. Record the
architecture and exact revision of any equivalent local run. The macOS and
Windows workflows run automatically; see [hosted
platforms](doc/implementation/continuous-integration.md#hosted-macos-and-windows).
Keep Windows source/output state separate from Unix, use `Makefile.win`, and
validate filesystem/SQLite/local watchers on NTFS. A VM boot or component check
is not complete platform validation.
