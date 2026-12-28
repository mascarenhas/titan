# Browser target

`titanc --target browser` compiles Titan modules directly through **LLVM 23.1**
(and C-ABI adapters / `--c-source` helpers through `wasi-sdk` 34 Clang) to
relocatable WebAssembly objects, publishes library-mode providers as
self-describing Wasm archives carrying `TTMD` `.titan.meta` sections, and links
programs and tests through `wasm-ld`, **Binaryen 134** (`wasm-opt`), and
pure-Titan `src/titan-compiler/browsertrace/` into a self-contained ES module
(`.mjs`), its WebAssembly binary (`.wasm`), its deterministic gzip trace table
(`.wasm.trace.gz`), and its extended source map (`.wasm.map`). The module
embeds Titan's loader and exports a default `create(options)` function and a
named `compile(options)` helper. Tests and command-line workflows run the same
images under Node 26+ (with JSPI), headless Chromium (`titan-browser-run`), and
Playwright Chromium, Firefox, and WebKit. The user contract is in the
[browser-target chapter](../language/browser-target.md) of the language
manual.

In Titan 0.7.0, the browser compiler pipeline lives in:

* `lib/titan-browser/0.7/target.tpk` (`TPK\1`) + `sdk-files` receipt, built
  from `scripts/abi3.mk` / `scripts/bootstrap_sdk.mjs` and packaged by
  `titan-browser-0.7.3-1.rockspec` (which also installs the decoupled offline
  `.d.ts` generator `bin/titan-dts-gen`);
* `src/titan-compiler/llvm/` + `src/bridge/{llvm_replay.c,clang.cpp,query.cpp}`:
  emit `wasm32-unknown-wasip1` relocatable objects directly via `TLB\1`/`TLE\2`
  and `TCQ\6`, plus `wasm-exnref` SJLJ flags for C-ABI adapters and `--c-source`;
* `src/titan-compiler/browsertrace/` (`browsertrace.titan`, `table.titan`,
  etc.): pure-Titan DWARF v4 `.debug_line` extraction, source-map rewrite,
  capability detection (`storage`, `process`, `threads`), and deterministic
  gzip-compressed `TTRC\1` `.wasm.trace.gz` emission (see
  [Portable LLVM trace assets](#portable-llvm-trace-assets));
* `src/titan-compiler/objects/wasm.titan` and `objects/provider.titan`:
  bounded relocatable-Wasm section/relocation readers and `objects.check_provider`;
* `src/titan-compiler/build/{build,browser,host.native,host.browser,link_cert.native,c_sources.native}.titan`:
  browser linking (`wasm-ld` + Binaryen `wasm-opt`), loader embedding,
  `TLC\1` link certification, and portable browser compiler RPC (`TLK\2`);
* `titan-runtime/` (`titan.c`, `abi3_{entry,values,codecs}.c`, `titan_path.c`,
  `ltitanlib.c`) and `titan-runtime/browser/` (`titan-wasm-factory.mjs`,
  `titan-browser.mjs`, `titan-browser-{vfs,sql,process,thread}.mjs`,
  `titan-storage-worker.mjs`, `titan-protobuf.mjs`, `titan-browser-run*`);
* `tools/titanc_runner.browser.titan` and `tools/titanc_transport.titan`:
  portable WebAssembly compiler seed bundled in `bootstrap/verified/` for
  offline source-rock builds.

* `scripts/abi3.mk`, `scripts/abi3_base.mjs`, `scripts/target_pack.mjs`,
  `scripts/bootstrap_sdk.mjs`, `scripts/bootstrap_stage.mjs`,
  `scripts/pack_source_rocks.mjs`, `scripts/lua_browser.sh`, and
  `scripts/browser_imports.lua`: the ABI 3 browser build, target-pack, SDK,
  and source-rock packaging pipeline used by `titan-browser-0.7.3-1.rockspec`
  (which also installs `bin/titan-dts-gen`).

The source label and the target name are both `browser`. `wasm32` is a
physical ABI and toolchain fact only: it never names a target, an SDK path
component, or a cache label.

## Scope

The browser target supports four kinds of work, all with an explicit
`--output` directory:

* object compilation with `-c` (with or without `--incremental`), including
  `--c-source` helpers compiled with `wasi-sdk` `clang --target=wasm32-wasip1`;
* library mode: a no-`main` build publishes `<provider>.a` only, validated
  structurally by `objects.check_provider`
  ([Library mode and structural validation](#library-mode-and-structural-validation));
* [program and test images](#program-and-test-images): a build with `main`,
  or `--test` without `-c`, links `<stem>.mjs`, `<stem>.wasm`,
  `<stem>.wasm.trace.gz`, and `<stem>.wasm.map` with the [link
  profile](#the-link-profile), the [browser entrypoint](#the-browser-entrypoint),
  and pure-Titan `browsertrace`
  ([source-map extensions](#source-map-extensions-and-image-identity) and
  [trace table](#the-trace-table)); and
* Clang 23.1 `TCQ\6` C-FFI header queries for `foreign import`.

`titanc` never invokes Node and never executes any program, test, or probe
image it links; the [runner](#the-runner) executes browser images. Semantic
clients can open a `driver.Session` with the browser `TargetSpec` from
`lib/titan-browser/0.7/target.tpk` ([browser analysis
target](driver.md#browser-analysis-target)) without linking or requiring a
live Wasm toolchain.

### Bootstrap order

Both the repository proof (`scripts/bootstrap_stage.mjs`) and the companion
source rock `titan-browser-0.7.3-1.rockspec` (depending on `lua ~> 5.5` and
`titan == 0.7.3-1`) use the same ABI 3 pipeline in `scripts/abi3.mk`, `scripts/abi3_base.mjs`,
`scripts/target_pack.mjs`, and `scripts/bootstrap_sdk.mjs`:

1. `scripts/abi3_base.mjs` builds the browser Lua 5.5.1 static archive
   (`liblua.a` via `scripts/lua_browser.sh`), the browser C runtime archive
   (`titan-runtime.a`), the LPegLabel provider-support bundle (`provider.tps`),
   and `titan-sqlite3-service.wasm`, and calls `scripts/target_pack.mjs` to
   probe `wasm32-wasip1` Lua 5.5.1 layouts (`src/bridge/target_layout.c`) and
   seal `target.tpk` (`TPK\1`).
2. `scripts/bootstrap_sdk.mjs` compiles the 24-module browser standard library
   (`titan.a`, passing `--provider-support provider.tps`) and the 28-module
   browser compiler library (`titan-compiler.a`) using the verified compiler
   seed or installed native `titanc`.
3. `scripts/target_pack.mjs:sealProviders` seals the final `target.tpk`, and
   installation writes `lib/titan-browser/0.7/` (including `build-profile`,
   JavaScript/runner/service assets, `lib/{titan-runtime.a,liblua.a}`,
   `include/`, `sysroot/`, and the `sdk-files` transaction receipt) plus
   `bin/titan-dts-gen`, which `scripts/dts_gen.mjs` compiles with the installed
   native `titanc`.

The main `titan-0.7.3-1.src.rock` stays completely independent of `wasi-sdk`
and Binaryen.

## The fork's `browser` target

The Lua fork pinned by the `lua-5.5.1` submodule owns the facts that do not
depend on a linked image. Its `browser` target builds a static Lua archive
with:

* `BROWSER_CC=clang` (or the user-passed path, or the first `clang` on `PATH`),
  `AR="llvm-ar rc"`, `RANLIB=llvm-ranlib`, and no `-fPIC`: a PIC Wasm object
  imports `GOT.mem`/`GOT.func` like a side module, which the static consumers
  reject; `--target=wasm32-wasip1` is the first word of `BROWSER_SYSCFLAGS`, so
  it lands in the record's `cflags`;
* `-DLUAI_MAXCCALLS=100 -DLUA_USE_BROWSER -DLUA_USE_OFF_T
  -D_WASI_EMULATED_PROCESS_CLOCKS -Dl_signalT=int`, without `LUA_USE_POSIX`,
  `LUA_USE_DLOPEN`, or readline ([the browser C-call
  limit](#the-browser-c-call-limit));
* `--target=wasm32-wasip1 -gdwarf-4 -gline-tables-only -mexception-handling
  -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false` in
  `BROWSER_SYSCFLAGS` (no `--sysroot` flag: `wasi-sdk`'s `clang.cfg` supplies
  it), with `MYCFLAGS` passed through and `CMCFLAGS` applied to every browser
  object;
* browser `LUA_PATH_DEFAULT`/`LUA_CPATH_DEFAULT` rooted at the empty
  `LUA_ROOT`, without the executable-relative `!/../` root; and
* its own object directory, `src/browser/obj`, separate from the native build.

`make install-browser PREFIX=<root>`, run in the fork, builds the archive if
needed and installs it. It writes only below `<root>/lib/browser`, never runs
a host Lua interpreter, and refuses an effective configuration that would make
the record false: a missing or wrong `wasi-sdk` `clang`, an effective
`LUA_USE_POSIX`/`LUA_USE_DLOPEN`/`LUA_USE_LINUX`/`LUA_USE_MACOSX`, a missing
`LUA_USE_BROWSER`, a longjmp mode other than `wasm-exnref`, missing standard
Wasm-EH/SJLJ flags, or any flag rejected on browser links
(joined `-mllvm=…`, `-Xclang…`, `--config…`, `@file`, `-target`,
`--sysroot…`, `-mexec-model…`, other exception switches, `-fPIC`/`-fpic`/
`-fPIE`/`-fpie`/`-pie`, `-shared`, `-dynamiclib`, `-rdynamic`, `-pthread`,
`-m32`, `-m64`, LTO, and `-march=`/`-mcpu=`/`-mtune=`). Its `-mllvm OPTION`
values must be exactly `-wasm-enable-sjlj` and `-wasm-use-legacy-eh=false`,
and `scripts/lua_browser.sh`'s reuse check applies the same list.
`fork_revision` comes from the fork tree's own `.git`; a tarball build must
pass `FORK_REVISION=<40-hex commit>`. The fork's README documents the
installer's own failure modes and the record's byte formats.

Titan pins the fork commit through the gitlink, not through the record's copy
of the revision. `archive_sha256` is stable for one
commit, flag set, and `wasi-sdk` build, because `llvm-ar` archives are
deterministic.

### Wasm-EH longjmp contract

Browser builds are pinned to standard WebAssembly `exnref` exceptions and
LLVM Wasm SJLJ (`-mexception-handling -mllvm -wasm-enable-sjlj
-mllvm -wasm-use-legacy-eh=false`, linked with `-lsetjmp`), using the
standardized `exnref` exception instruction encoding. Lua, the runtime,
generated Titan C, authored C helpers, and providers all use the same
settings.

The browser Lua record carries `sjlj=wasm-exnref`, the explicit flags in
`cflags`, and `+exception-handling` in `wasm_features`. Because these facts and
the descriptor's compile flags participate in target identity, objects or
records built under another SJLJ or EH encoding cannot qualify, and `make
lua-browser` rebuilds any stale installation. JSPI is the sole browser
coroutine backend, so protected calls never cross a JavaScript SJLJ trampoline.
Wasm EH catches language longjmp transfers, not engine traps, engine stack
overflow, or arbitrary JavaScript exceptions.

### `make lua-browser`

`make lua-browser PREFIX=<root>` is Titan's convenience wrapper around the
fork's `install-browser`, as `make lua` is for the native build. The Makefile
passes `PREFIX`, `LUA_DIR`, `FORK_REVISION`, the optional tool overrides
`LUA_BROWSER_CC`, `LUA_BROWSER_AR`, and `LUA_BROWSER_RANLIB`, and
`LUA_BROWSER_MYCFLAGS`/`LUA_BROWSER_MYLDFLAGS` (default `MYCFLAGS`/`MYLDFLAGS`;
an explicitly empty value stays empty) to `scripts/lua_browser.sh`. The script
and the fork's `tools/install-browser.sh` `unset` ambient
`CCC_OVERRIDE_OPTIONS`, `CPATH`, `C_INCLUDE_PATH`, `CPLUS_INCLUDE_PATH`,
`OBJC_INCLUDE_PATH`, `LIBRARY_PATH`, and `COMPILER_PATH`, while the fork's
`src/Makefile` runs its recursive compile/link makes (`browser`, `browser-js`)
under `env -u …` (never empty exports, which would make Clang emit its
`### CCC_OVERRIDE_OPTIONS:` banner to stderr). The script selects `clang` from
`LUA_BROWSER_CC`, then `$WASI_SDK_PATH/bin/clang`, then the first `clang` on
`PATH` that has a sibling `../VERSION` (a host `clang` earlier on `PATH` is
skipped; if none qualifies, it fails early with `no wasi-sdk clang on PATH
(WASI_SDK_PATH is unset, and a wasi-sdk clang has a sibling ../VERSION)`), and
requires `llvm-ar` and `llvm-ranlib` beside `clang` unless overridden. The
major-`34` `VERSION` check happens in the fork's `browser-version-check` (and
the reuse check), not in the script's discovery. Its own failures start with
`lua-browser: `.

An existing installation is reused only when all of these hold:

* the effective browser configuration that the fork's `browser-config`
  reports (fork revision, `wasi-sdk` version, target, longjmp mode,
  normalized compile flags, sorted `-D` set, preprocessed numeric types, and
  Wasm features) equals the installed record, which must also pass a strict
  syntax check (banner, UTF-8 without NUL or CR, trailing LF, exactly the ten
  keys, no blank, duplicate, or unknown line);
* the installed headers match both the record's `headers_sha256` and the
  fork's current source headers, with the same header count;
* `lib/browser/liblua.a` matches `archive_sha256` and is an intact Wasm
  archive (`!<arch>` magic, `lapi.o` and `linit.o` present, at least 32
  members, every member starting with `\0asm`); and
* when the fork's browser build directory exists, its archive and
  configuration stamp exist, the archive equals the installed one, and no
  source file is newer than it.

A revision-only or existence-only match never qualifies. Otherwise the script
removes the build tree's `liblua.a` and every object that is not Wasm, runs
the fork's `install-browser` with the selected tools and flags (the fork's
configuration stamp rebuilds stale objects in its separate browser object
directory), and verifies the installed archive again. Corrupt installed files
are rebuilt from verified build outputs, never blessed by rewriting the record.
The main `titan` rock (`luarocks make titan-0.7.3-1.rockspec`) and `make browser-sdk` never invoke it; `luarocks install titan-browser` invokes `lua-browser` in its build pass before `browser-sdk` in its install pass.

## Installed paths

Browser SDK files live under `<root>/lib/titan-browser/0.7/` (overridden by
`TITAN_BROWSER_SDK`), sibling to the native provider root
`<root>/lib/titan/0.7/` so native lookup never searches browser archives:

| Path under `lib/titan-browser/0.7/` | Contents |
| --- | --- |
| `target.tpk` | Sealed `TPK\1` browser target pack (`TargetSpec`, probed `wasm32-wasip1` Lua 5.5.1 layouts, archive digests, `abi_key`, `build_key`) |
| `lib/liblua.a`, `lib/titan-runtime.a` | Browser Lua 5.5.1 and ABI 3 runtime archives |
| `include/`, `sysroot/` | Browser Lua/Titan headers and WASI sysroot headers referenced by `target.tpk` |
| `titan.a` | 24-module browser standard library provider (with LPegLabel support objects) |
| `titan-compiler.a` | 28-module browser compiler library archive |
| `build-profile` | Active build profile (`production` or `validation`) plus newline |
| `sdk-files` | Installer transaction receipt tracking installed browser SDK files |
| `titan-wasm-factory.mjs`, `titan-browser.mjs`, `titan-protobuf.mjs` | Zero-dependency Wasm factory, embedded loader, and standalone portable Protobuf module |
| `titan-browser-{vfs,sql,process,thread}.mjs`, `titan-storage-worker.mjs`, `titan-sqlite3-service.wasm` | Link-gated storage, SQLite service, virtual-process, and Web Worker thread runtimes |
| `titan-browser-run`, `titan-browser-run.mjs`, `titan-browser-node-worker.mjs`, `titan-browser-page.mjs` | Browser CLI runner and Node/Chromium workers |

## The browser SDK

`scripts/bootstrap_sdk.mjs` and `scripts/abi3_base.mjs` populate
`<root>/lib/titan-browser/0.7/`. `src/titan-compiler/build/browser.titan`
embeds `titan-wasm-factory.mjs`, `titan-browser.mjs`, and only the
capability-gated JS/SQLite assets detected by `browsertrace.build`.
`titan-protobuf.mjs` is installed alongside them as a standalone ES module
that pages import directly (never embedded by `titanc`).

### Publishing the browser source rock

`scripts/pack_source_rocks.mjs` packages `titan-browser-0.7.3-1.src.rock`
(embedding the verified `bootstrap/verified/` portable seed, pinned
`SEED_SHA256`, browser runtime assets, and archive utilities in
`scripts/archive_util.lua` / `scripts/browser_extract_zip.lua`) for offline
installation on Linux, macOS, and Windows.

### Readiness and the missing-SDK diagnostic

At compile and link time, `titanc` loads `lib/titan-browser/0.7/target.tpk`
and verifies every referenced pack archive's SHA-256 digest (`PackChanged` on
mismatch). When linking a browser program or test image, `build/browser.titan`
reads the required JavaScript and SQLite service assets through
`resolver.filesystem()`, reporting `BrowserSDK` or `FileAccess` if any asset
is missing or malformed. Consumer builds always follow the `profile` sealed
inside `target.tpk` (`build-profile`), preventing mixed `production` and
`validation` objects.

### `make browser-sdk`

`scripts/abi3.mk` and `scripts/bootstrap_sdk.mjs` build and install the
browser SDK (Lua browser archive, ABI 3 runtime archive, `target.tpk`,
`titan-sqlite3-service.wasm`, JS/runner assets, 24-module `titan.a`, and
28-module `titan-compiler.a`) into `<root>/lib/titan-browser/0.7/` via
`titan-browser-0.7.3-1.rockspec` or the repository ABI 3 build targets.

## The browser standard library

The browser standard provider is a dependency-closed subset of the standard
library, built from the shared `titan/` tree. The user contract is
[the browser standard library](../language/browser-target.md#the-browser-standard-library)
in the language manual.

### Subset policy

The thirteen shared core standard modules reach neither `uv` nor
`async` through their Titan imports: `coroutine`, `gc`, `iteration`, `math`,
`test`, `reflect`, `json`, `protobuf`, `transfer`, `peg`, `string`, `url`, and
`path`. All thirteen are delivered, each with its complete public interface:
no member is omitted, stubbed, or made to raise "unavailable", and none of
them has a `.browser.titan` or `.native.titan` variant. Their foreign imports
are libc, Lua, the Titan SDK headers, and LPegLabel only, and the
target-dependent values they need come from target C defines rather than
whole-file variants: `TITAN_COROUTINE_STACK_SIZE` for `coroutine`, and
`_WIN32` (which `wasm32-wasip1` never defines) through `titan/path_platform.h`
for `path`. The [library nesting policies](#nesting-limits) are shared with
native targets and need no browser-specific defines.

The provider includes the browser-only `titan.browser` folder module under
`titan/browser/` (`browser.browser.titan` plus `reflection`, `options`,
`buffers`, `events`, and `handle_scope`), with no native placeholder. It
imports only `gc`; its [foreign entry points and state lifecycle](browser-bridge.md)
live in `titan/browser/browser.browser.titan` and the generated launcher, not
in a native-only dependency or a second coroutine driver.

`titan.async` is composed for the browser from its shared
main `titan/async/async.titan` and the contributors
`runtime.browser.titan` (the [browser driver](libuv-runtime.md#browser-driver))
and `external.browser.titan` (pre-armed `ExternalWait` retirement barriers:
`prepare_native_retirement`, `ExternalWait:wait_cleanup`, `ExternalWait:close`,
and `ExternalWait:allow_terminal_abandonment`); its native-only `receiver` and
`foreign` families are dropped. Its browser composition imports
`coroutine`, `gc`, `string`, `transfer`, and `titan.browser`.
Its absent members and type-only `Completion` record are recorded in the
[status inventory](#subset-parity-gate).
`ExternalWait` keeps private fields, so a record literal of it
outside `titan.async` is rejected on both targets, as
`spec/compiler/titan/compiler_tests/browser_incremental_closure_test.native.titan`
checks against the installed native and browser providers. `Completion` remains type-only: no browser
declaration can produce a value of it, which the gate checks.

`titan.timer`'s flat variant `titan/timer.browser.titan`
sits beside `titan/timer.native.titan` with the same public interface. It
imports `async`, `titan.browser` and `errno.h`, and builds one-shot sleeps on
the SDK's `titan:timeout` source. Tickers use `titan:interval` for bounded
periods and chain `titan:timeout` requests for longer ones
([browser timers](libuv-runtime.md#browser-timers)). Its `Ticker` keeps its
methods but holds a host request instead of a uv timer in its private
fields, which the gate's normalization leaves out of the comparison.

`titan.os` composes its shared main with browser clock, environment, process,
and stdio contributors. Calendar and locale code stays shared; environment
and wall time use libc (`environment.browser.h` exposes `setenv`, `unsetenv`,
and `extern char **environ;`), `cwd`/`chdir`/`homedir`/`tmpdir` use `wasi-libc`
and instance environment defaults, Task exit uses `async.request_exit`, parent
streams use SDK sources, and `spawn` / `Process` / `ExitStatus` / `SpawnConfig`
/ `SpawnOption` / `with_*` run registered virtual binaries in dedicated Web
Workers via `titan:process` (`0` runtime `.c` lines, `0` new `lua_*` calls).
Native host identity (`hostname`, `exepath`, `pid`, `ppid`), CPU `clock`,
`wait_signal`, `popen`, and `InputOutputStream` stay absent. The status
inventory records those absences; `InputStream` and `OutputStream` hold
browser-specific private fields and keep every public method. See
[the browser owner](os-library.md#browser-parent-stream-owner) and
[browser virtual processes](os-library.md#browser-virtual-processes). The
complete shared `titan.io` facade imports that composition and adds no foreign
boundary or target variant.

`titan.fs` selects `titan/fs.browser.titan` (with declaration-only
`titan/fs.browser.h`) and delivers 27 of 35 members over the instance's
resident `uwasi` VFS and the `titan:vfs` durability boundary
([browser files](filesystem-library.md#browser-files)); `Watcher`,
`WatcherEvent`, and `watcher` stay absent.

`titan.sqlite3` composes its shared `validation.titan` and `row.titan` with
`sqlite3.browser.titan`, `bindings.browser.titan`, and declaration-only
`sqlite3.browser.h`, delivering all 26 members over the worker-hosted SQLite
service without linking SQLite C headers or archives into the browser guest
([browser connections](sqlite3-library.md#browser-connections)).

`titan.lua` selects its shared main, shared `loading.titan` (`dofile` and
`package.path` source search over `titan.fs`), and shared `worker.titan`,
omitting only `background.native.titan` (`Lua:run_async` and
`Lua:run_async_from_loader`). The Titan package searcher keeps canonical and
preload lookup, then contributes a fixed no-dynamic-providers miss without
reading the environment or probing files. See
[the Lua composition](lua-library.md#browser-states-and-stock-profile).

`titan.http` composes its shared main `titan/http/http.titan` with the shared
`headers.titan` and `options.titan` and the browser contributor
`client.browser.titan`, which imports `titan.browser` and builds the client
on the SDK's `titan:fetch` source ([browser client](http-library.md#browser-client)).
Its servers, upgrades, `Exchange`, and llhttp parser live in `*.native.titan`
contributors that the browser never selects. `titan.websocket` selects its
browser main `websocket.browser.titan` and contributor `client.browser.titan`
beside the shared `types.titan` and `utf8.titan`, and builds the client on the
SDK's `titan:websocket` source ([browser client](websocket-library.md#browser-client)).
Neither brings llhttp, OpenSSL, or libuv into the browser closure. The status
inventory records their absent members.

`titan.thread` composes its browser main `titan/thread/thread.browser.titan`
with `channel.browser.titan`, `spawn.browser.titan`, `wire.browser.titan`,
shared `group.titan`, and `thread.browser.h`, delivering all 53 public members over
the link-gated `SharedArrayBuffer` / Web Worker host runtime
([browser thread implementation](thread-library.md#browser-implementation)).

Three standard modules have only native mains and are absent at compile time:
the flat `titan/{net,ssl}.native.titan` and the folder main
`titan/uv/uv.native.titan`
([Make inventories](target-source-selection.md#make-inventories-and-audits)).
For `browser` the resolver finds no main, so an import fails with the
[absent-module diagnostic](#the-absent-module-diagnostic), and a contributor
of a folder whose main is unselected stays blocked rather than resolving as a
flat module.

| Modules | Browser plan |
| --- | --- |
| `uv`, `net`, `ssl` | absent (require libuv, native sockets, or OpenSSL) |
No absent capability is exposed as a placeholder: the standard library has no
member that always raises. The [subset parity gate](#subset-parity-gate)
compares every delivered module with its native counterpart. `io` and OS
parent output use the SDK's awaited sinks. Test reporting stays on C stdio:
`titan.test` writes with `putchar`/`fflush`, and
`wasi_snapshot_preview1.fd_write` (`createWasiImports` in the factory) forwards
each nonempty iovec on descriptors 1 and 2 to the [loader](#the-loader)'s
copied-byte queues.
A program that links `titan.async` runs `main` through the async bootstrap
hook, as natively,
unless it is built with `--no-uv-bootstrap`; otherwise the
[entrypoint](#the-browser-entrypoint) calls `main` directly.

### Provider recipe

`scripts/bootstrap_sdk.mjs` (`stdlib.browser`) compiles the 24 browser
standard-library roots (`test`, `coroutine`, `gc`, `math`, `iteration`,
`reflect`, `json`, `protobuf`, `transfer`, `peg`, `string`, `url`, `path`,
`browser`, `async`, `timer`, `os`, `io`, `fs`, `lua`, `sqlite3`, `http`,
`websocket`, `thread`) in one library build passing `--no-source-records` and
`--provider-support provider.tps` (carrying only the five `titan.peg`
LPegLabel support objects—no native libuv, OpenSSL, llhttp, or native SQLite
objects or headers).

### The dependency-closure check

`scripts/bootstrap_sdk.mjs`, `objects.check_provider` (`objects/wasm.titan`,
`objects/provider.titan`), and `scripts/browser_imports.lua` enforce that the
browser standard library (`titan.a`) and browser program images remain
dependency-closed:

- Only the 24 delivered browser modules appear in `titan.a`; native-only
  modules (`titan.uv`, `titan.net`, `titan.ssl`) have no browser main and are
  excluded from `stdlib.browser`.
- `provider.tps` (`TPS\1`, verified by `build/support.titan`) permits only
  owner `titan.peg` on `--target browser` (`SupportOwner` on any native-only
  owner such as `titan.uv`, `titan.http`, `titan.sqlite3`, or `titan.ssl`).
- `objects.check_provider` validates every member of `titan.a` against the
  browser `TargetSpec` (rejecting bitcode, `GOT.*` PIC imports, and host
  formats), and `scripts/browser_imports.lua` audits linked Wasm images
  against the reviewed host-import allowlist.

### Subset parity gate

The browser standard library is a reviewed subset of the native one: a
delivered module keeps each native declaration it has with the identical
public signature, and every native declaration it lacks is recorded. In Titan
0.7.0, the ABI 3 inventory audit is enforced directly in native Titan by
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan`,
which inspects the installed native and browser `titan.a` providers via
`objects.index` → `Index:lookup` + `metadata.read_public` (`TTMD`), validates
member names, statuses, and test associations against
`scripts/browser_stdlib_inventory.lua`, verifies that browser archives contain
zero excluded C-library symbols, and exercises synthetic allowlist class/schema
cases against `scripts/browser_imports.lua`. Real linked Wasm image imports
and archive closure are checked by `scripts/check_browser_gate.lua` (plus
`spec/compiler/dts/bindgen_suite.lua` for linked DTS images).

**Status inventory.** `scripts/browser_stdlib_inventory.lua` is a data file
the maintainer reviews with every change. Its three tables are:

* `modules`: one row per native module and per browser-only module. A
  `present` row names its test owner and marks the thirteen dependency-free
  modules `core = true`; an `absent` row gives the reason the absent-module
  diagnostic prints; `browser-only` marks `titan.browser`.
* `members`: per present module, one `{ name, status, test }` row for every
  public callable, type, and variable (fields, union variants with their
  constructors, and Interface methods belong to their owner's row). The
  statuses are `implemented`, `raise`, `type-only`, `absent:typed` (the
  declaration names an absent module), and `absent:native-only`. No member
  currently raises.
* `stock_lua`: one row per operation group of the [stock Lua
  profile](lua-library.md#browser-states-and-stock-profile).

A test is `<owner>.<case>` as the runner reports it (subtests joined by `.`),
`os.browser_tests:<name>` for a case of the program-mode OS stream harness, or
a whole `<owner>`, which only implemented members of core modules may name.
`absent:*` and `type-only` rows name no test: the gate is their test.
The absent-module list, the browser-only module set, and the per-member status
table all live in `scripts/browser_stdlib_inventory.lua`, and
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan`
keeps its `present` + `browser-only` rows aligned with `BROWSER_STDLIB_ROOTS`
(24 modules) and its `present` + `absent` rows aligned with `STDLIB_ROOTS`
(26 native modules; 27 inventory rows total: 23 `present`, 3 `absent`, and 1
`browser-only`).

**Member collection.** In `browser_stdlib_audit_test.native.titan`,
`collect_public_members(view)` flattens each module's decoded
`types.InterfaceSnapshot.exports` into public inventory names: top-level
functions, methods, and statics (`func`, formatted via
`callable_inventory_name`), raw `foreign function` exports (`raw`), module
variables (`variable`), records (`record_type`, plus `<Name>.new` when a
literal or custom constructor is public), unions (`union_type`), Interfaces
(`interface_type`), and aliases (`alias`). Private layout details and machine
layouts stay outside the public inventory comparison.

**Parity and status checks.**
`test_browser_stdlib_inventory_parity_and_test_references` decodes both
installed `titan.a` archives (`lib/titan/0.7/titan.a` and
`lib/titan-browser/0.7/titan.a`) through `objects.index` → `Index:lookup` +
`metadata.read_public` and audits them against
`scripts/browser_stdlib_inventory.lua`:

* **Module parity:** all 27 rows are unique; every `present` module (23)
  exists in both native and browser `titan.a` with a non-empty `inv.members`
  table; every `absent` module (3: `titan.net`, `titan.ssl`, `titan.uv`)
  exists in native `titan.a`, is absent from browser `titan.a`, and carries a
  non-empty `reason`; the `browser-only` module (`titan.browser`) exists only
  in browser `titan.a`.
* **Member parity and statuses:** across all 23 shared modules, every row in
  `inv.members` must exist in the native `TTMD` export set; `implemented`,
  `raise`, and `type-only` rows must exist in the browser `TTMD` export set
  while `absent:typed` and `absent:native-only` rows must be absent from it;
  and every browser `TTMD` export must appear in `inv.members` (except a
  record's inherited `<Name>.new` when `<Name>` is recorded).
* **Test references:** `implemented` and `raise` rows must name a real test
  reference verified against `spec/stdlib/titan/**` or
  `spec/fixtures/browser_scheduler/os-streams.mjs`, while `absent:*` and
  `type-only` rows must carry no test reference.

**Test evidence.** In Titan 0.7.0,
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan`
runs the ABI 3 inventory audit (`make browser-stdlib-audit`): it checks the
installed native and browser `titan.a` `TTMD` member names, statuses, and test
associations against `scripts/browser_stdlib_inventory.lua` via `objects.index`
→ `Index:lookup` + `metadata.read_public`, verifies every referenced test owner
and `os-streams.mjs` harness registration against the live browser test
sources, verifies zero excluded C-library symbols in installed browser
archives, and validates synthetic allowlist cases against
`scripts/browser_imports.lua`. Linked Wasm image closure and import-allowlist
verification run through `scripts/check_browser_gate.lua` (and
`spec/compiler/dts/bindgen_suite.lua` for linked DTS images).

The raw `foreign function` exports of the subset are
`protobuf.write_resource_index_bytes(dst, index)` (writes a four-byte
little-endian index), `protobuf.write_resource_index(raw_buf, index)`
(reserves and appends four bytes to a caller-owned buffer and returns 0 when
the reservation fails), `transfer.copy_message`, `transfer.discard_message`,
and `transfer.transfer_load_module`. All five are portable C and are
delivered.

### The absent-module diagnostic

The shipping ABI 3 browser SDK (`lib/titan-browser/0.7/`) does not install an
`absent-modules` metadata file: native-only modules (`titan.uv`, `titan.net`,
`titan.ssl`) have no browser main or provider in `titan.a`. When an import of
one of them fails under `--target browser`, `browser_absence` in
`resolver/graph.titan` supplies the reason:

```text
module 'titan.net' is not available for target 'browser': requires native sockets
```

Only an ordinary import that finds neither source nor a provider gets the
reason, so a project or provider may still supply a module with that name. A
source-only import or a root reports that the source module was not found.
`browser_stdlib_audit_test.native.titan` checks that the reasons are those of
`scripts/browser_stdlib_inventory.lua`; change both together.


### Inventory record

The table summarizes the inventory's module rows and test owners; the status
inventory is the authority for each member.

| Module | Delivered | Absent members | Browser test owners | Final initializer (all delivered modules have init fixtures) | Raw exports |
| --- | --- | --- | --- | --- | --- |
| `coroutine` | yes | none | `coroutine.tests` (the Lua-host cases are in the native contributor `tests/lua_boundary_test.native.titan`) | allocates the module's `mco_runtime` | none |
| `gc` | yes | none | `gc.tests` | none | none |
| `iteration` | yes | none | `iteration.tests` | none | none |
| `math` | yes | none | `math.tests`, including automatic and argumentless seeding | calls `randomseed()` | none |
| `test` | yes | none | `test.tests`, and every other owner through the runner | loads the Lua trace and pattern helpers when the Lua `string` library is open | none |
| `reflect` | yes | none | `reflect.tests` | metatable, hydration, brand, and tag tables | none |
| `json` | yes | none | `json.tests` | builds the JSON pattern | none |
| `protobuf` | yes | none | `protobuf.tests`, including both raw index writers and the reservation failure; `protobuf.portable_tests` for copied-data policy | caches the nominal registry, sets up the ephemeron, validates the codec handoff | `write_resource_index`, `write_resource_index_bytes` |
| `transfer` | yes | none | `transfer.tests` (same-instance and cross-worker wire transcoding behavior), including all three raw exports | installs protobuf's packet-context provider and nominal loader, the ephemerons, and `closure_fields` | `copy_message`, `discard_message`, `transfer_load_module` |
| `peg` | yes | none | `peg.tests` | `_initialize_native()` | none |
| `string` | yes | none | `string.core_test`, `string.format_pack_test`, `string.regex_test` | target size, length-modifier, endianness, and alignment facts; the format and regex parsers | none |
| `url` | yes | none | `url.tests` | builds the URL patterns | none |
| `path` | yes | none | `path.tests` | separator from `TITAN_PATH_WINDOWS` (POSIX on the browser) | none |
| `async` | yes, from its shared main and browser contributors | the libuv-typed `current_loop`, `await_with`, `await_cleanup_with`, `await_cancellable_with`, `await_cancellable`; the native-only `run_foreign`, `wait_external_native`, `prepare_external_wait`, `wait_external`, `wait_external_cleanup`, `ExternalWait:wait`, `version`, `receiver`, `send`, `Receiver` (18 absent members); `Completion` remains type-only | `async.tests` (its portable contributors plus `external_wait_test.browser.titan`; the rest are `.native.titan` contributors), and the scheduler gate owner `async.browser_tests` driven by the scheduler spec | builds the nil-result caches, registers `titan:driver` in the owner state, and registers the bootstrap hook | none |
| `timer` | yes, from its browser variant `titan/timer.browser.titan` | none | `timer.tests` (portable cases; the native-only ones are in `tests/timers.native.titan`), and the timer cases of `async.browser_tests` | none | none |
| `io` | yes, from its complete shared source | none | `io.tests` (shared in-memory cases and browser parent-stream cases; captured-stdio printing is native-only); `os.browser_tests` for embedding-sensitive printing and line iteration | none | none |
| `os` | yes, from its shared main and browser contributors (52 of 67 inventory rows implemented) | `clock`; `hostname`, `exepath`, `pid`, `ppid`; `popen`, `wait_signal`; `InputOutputStream` and its 7 methods (15 rows) | `os.tests` (portable calendar/environment/directory cases, browser SDK parent streams, and `tests/browser_process.browser.titan` covering `ExitStatus` and spawn validation; host identity, CPU time, and forced time zones are in its native contributors); `os.browser_tests` for embedding options, stream lifetimes, and `process-*` virtual-process cases; native `spawn`, `popen`, `wait_signal`, and native stream tests stay in native-only `os.process_tests` | constructs stable parent facades and transfer-field descriptors; Stdio owners remain lazy | none |
| `lua` | yes, from its shared main and browser contributors | `dofile`, `Lua:run_async`, `Lua:run_async_from_loader` | `lua.tests` (portable loading, searcher, preload, synchronous state and browser stock-library cases) | none | none |
| `http` | yes, from its shared main, `headers.titan`, `options.titan`, and the browser contributor `client.browser.titan` | `ClientResponse:take_upgrade`, `Exchange`, `Handler`, `Request`, `Response`, `Server`, `UpgradedStream`, `listen`, `listen_tls`, `request_upgrade_on` | `http.tests` (portable header, request-option, fail-fast validation and `lua.new()` refusal cases; socket, server and TLS contributors are `.native.titan`); `http.browser_tests` in the [live network harness](#the-live-browser-network-harness) | none | none |
| `websocket` | yes, from its browser main `websocket.browser.titan`, the shared `types.titan` and `utf8.titan`, and the browser contributor `client.browser.titan` | `AcceptOptions`, `accept`, `Connection:ping`, `Connection:to_transfer_payload`, `Connection.from_transfer_payload`, `Connection.discard_transfer_payload` | `websocket.tests` (portable `DialOptions`, UTF-8 and fail-fast cases; socket, server and transfer contributors are `.native.titan`); `websocket.browser_tests` in the [live network harness](#the-live-browser-network-harness) | none | none |
| `thread` | yes, from `titan/thread/*.browser.titan`, shared `group.titan`, and `thread.browser.h` (all 53 members) | none | `thread.tests` (run under `--cross-origin-isolated` by `spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`, plus cross-engine `spec/browser/thread.test.mjs`) | reads image identity tag and 128-bit `capKey`, installs `_TITAN_THREAD_BOOTSTRAP`, registers channel resources and cross-worker transfer provider | `channel_retain_sender_native`, `channel_retain_receiver_native`, `channel_release_sender_native`, `channel_release_receiver_native` |

The table (together with `fs` and `sqlite3`) covers all twenty-three shared
browser modules (17 complete and 6 subsets, audited against
`scripts/browser_stdlib_inventory.lua` by
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan` and
`scripts/check_browser_gate.lua`). The provider's browser-only
`titan.browser` has no native counterpart; its owners and tests are described
in [browser bridge runtime](browser-bridge.md#test-layers).

The browser composition of `titan.async` imports `coroutine`, `gc`, `string`,
`transfer`, and `titan.browser`; `uv` and `iteration` are imported only by its
native contributors. `transfer` has zero dependency on `thread` (one-way
provider registration keeps unlinked images free of thread imports).

### Initializer audit

The loader opens the stock Lua libraries before module initialization. The
same ordering holds for independent states created by `lua.new()`. Module-local
initialization remains state-local; loading `async` in an independent state
does not register a second driver.

| Module | Browser initialization | Source site |
| --- | --- | --- |
| `async` | Builds the nil-result caches and stores the bootstrap hook. The browser backend registers `titan:driver` only in the owner state; it performs no signal or process-argument setup. The launcher reads the same bootstrap registry key. | the module `do` block of [`async.titan`](../../titan/async/async.titan), `initialize_backend` in [`runtime.browser.titan`](../../titan/async/runtime.browser.titan), and `titan_entry_run` in [`abi3_entry.c`](../../titan-runtime/abi3_entry.c) |
| `timer` | Initializes optional source handles to nil; timeout and interval bindings are opened on first use. | the source-handle variables of [`timer.browser.titan`](../../titan/timer.browser.titan) |
| `io` | Imports the selected OS facade and string helpers; no explicit initializer or host operation. | [`io.titan`](../../titan/io.titan) |
| `os` | Constructs stable parent facades and transfer descriptors, with empty lazy Stdio storage. Sources and kind metadata are acquired only by later stream operations. | `stdin`, `stdout` and `stderr` in [`os.titan`](../../titan/os/os.titan); `parent_streams`, `Stdio:open_source` and `Stdio:kind` in [`stdio.browser.titan`](../../titan/os/stdio.browser.titan) |
| `lua` | Creates its loading Map; creating and opening an independent state happens only in `new`, not at module load. The protected state opener installs the same stock profile and searcher as the launcher. | `loading` and `new` in [`lua.titan`](../../titan/lua/lua.titan); `lua_state_open_libraries` in [`worker.titan`](../../titan/lua/worker.titan) |
| `browser` | Allocates and registers its state record, callback thread and handlers. Both owner and independent states initialize without an embedding attach step; only the owner identifies itself as the driver owner. | `state_record` and the module `do` block of [`browser.browser.titan`](../../titan/browser/browser.browser.titan) |
| `math` | Seeds its generator. | the module `do` block of [`math.titan`](../../titan/math.titan) |
| `transfer` | Installs protobuf packet-context and nominal-loader callbacks, configures ephemerons, and builds closure-field descriptors. | the module `do` block of [`transfer.titan`](../../titan/transfer.titan) |
| `coroutine` | Allocates its per-state `mco_runtime` in module storage. | the `runtime` variable of [`coroutine.titan`](../../titan/coroutine.titan) |
| `reflect` | Initializes metatable, hydration, brand and tag tables. | the module `do` block of [`reflect.titan`](../../titan/reflect.titan) |
| `json` | Builds its parsing pattern. | the module `do` block of [`json.titan`](../../titan/json/json.titan) |
| `protobuf` | Retains the state's canonical nominal table, configures the payload ephemeron, and validates its codec handoff. | the module `do` block of [`protobuf.titan`](../../titan/protobuf/protobuf.titan) |
| `peg` | Opens one private LPegLabel engine for the state. | the module `do` block of [`peg.titan`](../../titan/peg/peg.titan) and `_initialize_native` in [`native.titan`](../../titan/peg/native.titan) |
| `string` | Computes target facts, builds format and regex parsers and byte tables, and makes the regex cache weak. | the module `do` block of [`string.titan`](../../titan/string/string.titan) |
| `url` | Builds its URL and request-target patterns. | the module `do` block of [`url.titan`](../../titan/url.titan) |
| `path` | Selects the POSIX separator from the target macro, without querying a host path. | the module `do` block of [`path.titan`](../../titan/path.titan) |
| `test` | Eagerly loads the Lua trace scanner and pattern matcher when the stock helpers are available. | the module `do` block of [`test.titan`](../../titan/test.titan) |
| `gc` | No explicit module initializer. | [`gc.titan`](../../titan/gc.titan) |
| `iteration` | No explicit module initializer. | [`iteration.titan`](../../titan/iteration.titan) |
| `http` | No explicit initializer; the browser client opens the `titan:fetch` source on first use. | [`http.titan`](../../titan/http/http.titan) and [`client.browser.titan`](../../titan/http/client.browser.titan) |
| `websocket` | No explicit initializer; the browser client opens the `titan:websocket` source on first use. The native main's `openings` ephemeron is not part of the browser composition. | [`websocket.browser.titan`](../../titan/websocket/websocket.browser.titan) and [`client.browser.titan`](../../titan/websocket/client.browser.titan) |
| `fs` | Builds its `File` transfer field descriptor; opens the `titan:vfs` binding lazily on the first durability sync. | [`fs.browser.titan`](../../titan/fs.browser.titan) |
| `sqlite3` | Builds its `Connection` transfer field descriptor; discovers `state_token` and caches the `titan:sqlite3` binding lazily on first use. | [`sqlite3.browser.titan`](../../titan/sqlite3/sqlite3.browser.titan) |
| `thread` | Reads the image identity tag and 128-bit `capKey`, installs `_TITAN_THREAD_BOOTSTRAP`, and registers channel resources and the cross-worker transfer provider. | the module `do` block of [`thread.browser.titan`](../../titan/thread/thread.browser.titan) |
| `uv`, `net`, `ssl` | No browser main is selected. Their imports have no browser source or provider in `titan.a`. | [native-only mains](target-source-selection.md#make-inventories-and-audits), [`target.titan`](../../src/titan-compiler/target.titan), [`resolver/sources.titan`](../../src/titan-compiler/resolver/sources.titan) |

* **`math`.** The automatic seed has two components: `time(NULL) ~ clock()`
  and a value drawn from the generator with `next_random()`, and
  `set_random_seed` takes both. `wasi-libc` supplies `time` and `clock`
  (via `-lwasi-emulated-process-clocks`) through `wasi_snapshot_preview1.clock_time_get`
  without a custom JavaScript bridge, on Node and in Chromium; `clock()`
  measures monotonic elapsed time, not process CPU time, which is an acceptable
  component of Lua's weak default seed. No delivered module calls
  `getrandom()`, which does not link.
* **`test`.** The browser entry opens the standard Lua libraries before any
  module initializes, as the native runner does, so the helpers load eagerly.
* **`string`.** The target facts are computed at run time: on wasm32,
  `size_t` and `long` are 4 bytes, and the browser Lua's `lua_Integer` is
  `long long`.
* **Locale.** `math`, `string` (`format`), and `json` (`numbers`) import
  `locale.h`. `wasi-libc`'s musl `localeconv` always returns the C locale's
  `.` decimal point, so the alternate-locale parity cases in
  `string.format_pack_test` and `json.tests` take their existing capability
  skip. `wasi-libc`'s musl also retains a valid unknown locale name as the
  selection while using C.UTF-8 locale data. OS tests keep that
  selected-name/query and unchanged-format behavior browser-specific; rejection
  of an uninstalled locale remains a native case.
* **`os` calendar.** The browser runtime/entrypoint supplies `localtime_r`,
  `localtime`, and `mktime` wrappers backed by `titan_browser_localtime` and
  `titan_browser_mktime`; on every successful call the host fills
  `tm_sec..tm_isdst` (`tm_isdst` in `{0, 1}`) and `__tm_gmtoff`, and the C
  wrapper sets `tm->__tm_zone` to a static per-`tm_isdst` numeric offset name
  (`+hhmm`/`-hhmm`) so `strftime` `%Z` never reads an uninitialized pointer.
* **`transfer`.** Its nominal loader reaches `transfer_load_module`, which
  loads a module through the image's static preload table.

### Test owners and the browser suite

Each browser test owner imports only delivered modules, owner-local support,
and the portable helpers `support.common.titan`, `support.runtime.titan`, and
`support.async.titan`. Cases that need native worker-based Lua execution, `uv`,
`net`, `ssl`, or a host command live in native-only owners or contributors
(`thread.tests` runs on the browser under `--cross-origin-isolated` in
`spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`):
`test.host_tests`, `reflect.lua_tests`, `json.lua_tests`,
`protobuf.resource_tests`, the `coroutine.tests` contributor
`tests/lua_boundary_test.native.titan`, the `async.tests` contributors named
`*.native.titan` (libuv callbacks, Receivers, foreign work, external waits,
and child Lua states), and the `timer.tests` contributor
`tests/timers.native.titan`. That contributor also counts the native timer
handles that the portable timer cases check; on the browser
`native_timers()` is nil and the scheduler gate counts JavaScript timers
instead. Same-instance `transfer` cases belong to `transfer.tests`; the
Task, thread, and independent-state transfer cases belong to `async.tests`'
native contributors and `thread.tests`. Both suites share the browser roots
and their portable cases, while target-selected contributors (such as
`coroutine.tests`' `tests/close.browser.titan` and
`tests/unwind_test.native.titan`) add cases to one target only.
`support.async` keeps its libuv-driving `drive_until` in the native
contributor `drive.native.titan`.
`io.tests` keeps captured-stdio printing in `printing.native.titan`, while
its shared contributors cover in-memory Readers and `streams.browser.titan`
covers parent-stream conversions and printing. `os.tests` keeps host identity
(and its Lua-host `exepath` probe), CPU clocks, and forced time zones in
native contributors; shared cases cover portable calendars, directories, and
environment mutations, and browser contributors cover SDK parent streams,
target-specific libc behavior, and `tests/browser_process.browser.titan`
(`ExitStatus` and spawn validation). `os.browser_tests` owns
embedding-sensitive streams and `process-*` virtual-process cases; native
`spawn`, `popen`, `wait_signal`, and native process-stream cases remain in
native-only `os.process_tests`.
`lua.tests` keeps synchronous loading and independent-state cases shared,
including transfer-policy, nominal, custom-hook and closure assertions run
through both chunk and borrowed-Reader entry points. Native contributors own
source files, C-module fixtures, asynchronous worker execution, Receivers and
resource handoff. Browser contributors check destination-stable parent-stream
transfers, stock Lua failures in both state kinds and fixed searcher misses.
`http.tests` keeps its server, socket, TLS, pooling, option, redirect, and
transfer cases in `.native.titan` contributors. Its shared `portable.titan`
covers headers, `RequestOptions` validation, and validation that precedes any
transport, and `validation.browser.titan` covers the browser client's
forbidden headers and method overrides, its method, body, and `ca_file`
checks, and the `lua.new()` refusal. `websocket.tests` likewise keeps
servers, framing, UTF-8 wire cases, and transfer in native contributors; its
shared `portable.titan` covers message kinds, error records, `DialOptions`
validation, and URL and scheme refusal, and `validation.browser.titan` covers
the refusal of dial headers and `ca_file` and the `lua.new()` refusal.
Network behavior of the two browser clients needs
live servers and belongs to `http.browser_tests` and `websocket.browser_tests`,
outside this root inventory ([live harness](#the-live-browser-network-harness)).

The separate embedding-sensitive owner `os.browser_tests` stays outside this
root inventory, like `async.browser_tests`.
`spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`
builds it as a normal program and runs `os-streams.mjs` (78 named cases) under
Node and Chromium with `TZ=Asia/Kolkata`. Public embedding options supply
delayed and failing streams, input, kinds, end hooks, and environment values.
The cases check binary printing and writes, C-stdio interleaving and return
flushing, cancellation and disposal, TCP shutdown, input and `io.lines`
cleanup, graceful exit, time, calendar zones (`calendar-zone-titan-and-stock`,
verifying `%z %Z` from Titan, stock Lua's owner state, and an independent
`lua.new()` state all equal the host offset `+hhmm`), and environment agreement
with C and stock Lua. Stock Lua checks repeat in public child states;
owner-Task `os.exit` also checks numeric and boolean statuses, while child exit
remains unavailable.
Private published callbacks use `test.assert` without `test.Context` runner
reports, which would pollute the streams under observation; the JavaScript
driver names, counts, and asserts every case. Its normal `main` covers `run()`
return and exit. The async owner's existing `streams.mjs` remains a separate
SDK-source gate, and `io.print_values` shares the Lua conversion probes with
native captured printing.

`spec/support/stdlib_test_modules.mk` lists the browser
roots in `TITAN_STDLIB_BROWSER_TEST_ROOTS`, next to the native
`TITAN_STDLIB_TEST_ROOTS`:

```text
coroutine.tests iteration.tests gc.tests lua.tests math.tests peg.tests
string.core_test string.format_pack_test string.regex_test url.tests path.tests
test.tests reflect.tests json.tests protobuf.tests protobuf.portable_tests transfer.tests async.tests timer.tests os.tests io.tests fs.tests sqlite3.tests http.tests websocket.tests
```

All twenty-five portable owners are compiled into `images/stdlib.mjs`, with its
`.wasm`, `.wasm.trace.gz`, and `.wasm.map` siblings (`thread.tests` stays out of
unisolated `images/stdlib.mjs` and is owned by
`spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`,
which runs it under `--cross-origin-isolated`). `TITAN_STDLIB_BROWSER_TEST_ROOTS_CHECK` rejects an
empty or duplicate root inventory before build setup. The compiler's
[general image bounds](#build-time-image-bounds) apply; the suite has no
separate image-size budget or partition policy.

`make titan-stdlib-browser-test` (a test goal, so it defaults to the
`validation` profile) needs the installed native provider, the browser SDK,
`wasi-sdk` 34, Binaryen `version_134.a`, Node 26+, and a JSPI-capable headless
Chromium. It:

1. writes `roots.txt` in `$(TITAN_BROWSER_TEST_BUILD_DIR)` (default
   `out/browser-stdlib`), then builds `images/stdlib.mjs` with one installed
   `titanc -q --target browser --test --incremental --no-uv-bootstrap --tree spec/stdlib/titan`
   invocation over every root. The compiler output is the directory's
   `objects/` subdirectory, which titanc creates and marks. The invocation
   adds `--c-source spec/fixtures/browser_runtime/close.c` (the browser helper
   of `coroutine.tests`) and runs under `BROWSER_SDK_ENV` with `TITAN_PATH_0_7`
   set to the installed browser SDK. `--no-uv-bootstrap` makes the runner call
   `main` directly, as in the native aggregate: the owners drive their own
   Runtimes through `support.runtime.run`. The target prints the build duration,
   then runs the ABI 3 closure and import-allowlist checks via
   `lua -E scripts/check_browser_gate.lua closure` and
   `lua -E scripts/check_browser_gate.lua imports entry,vfs,sqlite3,process`
   against `scripts/browser_imports.lua`;
2. runs `make browser-stdlib-audit`
   (`browser_stdlib_audit_test.native.titan`) to audit the installed native and
   browser `titan.a` `TTMD` member names, statuses, and test associations
   against `scripts/browser_stdlib_inventory.lua`
   ([subset parity gate](#subset-parity-gate));
3. for each engine of `TITAN_BROWSER_TEST_ENGINES` (default `node chromium`),
   runs the image with `TITAN_BROWSER_TEST_RUNNER --engine <engine> --timeout
   300000 --grace 2000` through `scripts/run_browser_stdlib.sh`, forwarding a
   nonempty `TITAN_FILTER` as one `--filter=` argument. The runner is a shell
   command that takes `titan-browser-run`'s options and defaults to the SDK's
   `titan-browser-run`; the validation Playwright cells pass their engine and
   `"$TITAN_NODE" spec/browser/playwright-run.mjs --image --sdk <sdk>`. The
   wrapper saves stdout in `stdlib.<engine>.log` and stderr in
   `stdlib.<engine>.stderr.log`, replays both, and preserves the runner's
   status. Failure under one engine does not hide the other; and
4. after each engine, verifies stdout test accounting (nonzero selection, no
   duplicate or foreign cases, complete status/count/timing accounting).
   The shared native validator requires nonzero selection, no duplicate or
   foreign cases, complete status/count/timing accounting, classified skips,
   and, without a filter, execution of every root. A filter may omit owners
   but must still select at least one case. The checker prints
   `Browser stdlib image stdlib: <n> cases (N.NN ms total)` from the run clock
   and `Browser stdlib owner <root>: <n> cases (N.NN ms total)` for each
   reported owner interval. The gate summary retains selected/pass/skip/fail
   counts, owner coverage and `images=1`, with `(filtered)` when applicable.
   Counts and available timing remain visible on failure; untimed final
   failure-name references are not second outcomes. An unfiltered audit then
   requires every image test the status inventory names to have passed
   ([test evidence](#subset-parity-gate)) and prints `Browser stdlib inventory
   evidence: every named image test passed.` The target fails if either
   engine or its audit fails.

The streams stay separate because a case may write to stderr while the runner
is in the middle of a report line, and a merged log then splits that line; the
expected Lua warnings (`Lua warning: error in coroutine cleanup ...`) are such
writes, and the validator rejects a split report. Warnings
stay visible in the `.stderr.log` files and on the console; nothing is
filtered out. `out/browser-stdlib/` therefore holds `objects/` (titanc's output
tree), `images/` (`stdlib.mjs`, `stdlib.wasm`, `stdlib.wasm.trace.gz`, and
`stdlib.wasm.map`), `roots.txt`, `members.md`, and the per-engine `stdlib.node.log`,
`stdlib.node.stderr.log`, `stdlib.chromium.log`, and
`stdlib.chromium.stderr.log`. The target never writes into `objects/`: titanc
creates it and its `.titan-target` marker on a cold run, because a browser
output root without a marker must be empty when titanc first claims it
([output roots](#output-roots-and-the-target-marker)), and the suite
directory already holds `images/` and `roots.txt` by then.
`spec/compiler/titan/compiler_tests/browser_incremental_closure_test.native.titan`
runs the target with one owner from a cold and then a warm directory and checks
this layout. The
[`browser-stdlib` matrix's `sdk` shard](continuous-integration.md#browser-stdlib-job)
runs the target unfiltered after the SDK is built and uploads everything but
`objects/` when that shard fails. It uses Chrome for Testing with the normal
sandbox and no `HigherRendererMemoryLimit` wrapper.

### Initialization and fidelity gate

`spec/compiler/titan/compiler_tests/browser_gates_test.native.titan` builds
twenty-five `--test` images from `spec/fixtures/browser_stdlib/` with the `test`
purpose, and runs them through `gate.mjs` under
`titan-browser-run --js-test` on Node and Chromium. The existing bounded process
batch runs at most two single-slot compiler children, each with an independent
output tree. A multi-root `--test` invocation would combine cases into one
image and would not prove isolated initialization. The isolated fixture list
comes from `BROWSER_STDLIB_ROOTS`; the toolchain-free inventory spec checks each
fixture's direct imports, both combined fixtures, and the child-state module
list against those same roots, and requires the directory's `init_*.titan`
files to be exactly those fixtures, so a stale one cannot go unbuilt:

* `init_<module>.titan`, one for each of the twenty-four delivered roots
  (including `init_thread.titan`), imports only that module (and the
  `titan.test` runner every test image has) and must return status 0, run and
  pass exactly one case, and write nothing to stderr. These images use
  `--no-uv-bootstrap`;
* a second image of `init_async` omits `--no-uv-bootstrap`, so the same one-case
  proof also runs through the registered async bootstrap;
* `init_subset.titan` imports all twenty-four roots and is initialized, run,
  and disposed three times through one cached image creator, with a tick and a
  collection between cycles (run with `--cross-origin-isolated`);
* `init_lua_states.titan` requires each root in a fresh `lua.new()` state, then
  requires all twenty-four in one more fresh state. Every state is explicitly
  closed; `async` only loads in the child, without trying to drive it; and
* `fidelity_test.titan` imports the real `coroutine.tests` owner, so its
  browser cases create coroutines first, then writes a marker with NUL, `0xFF`,
  and invalid UTF-8 bytes to stderr and fails a child case whose name and
  message carry the same bytes. The gate requires status 1 through the
  Titan-owned completion channel, the exact name on the run, failure, and
  summary lines, the exact message, and exactly the expected stderr bytes.

The deliberately failing case lives outside every suite root. The browser-only
`titan.browser` participates in the initializer matrix without custom bindings;
the [bridge gates](browser-bridge.md#test-layers) separately exercise its
embedding bindings and request lifecycle.

### The live browser network harness

The browser `http` and `websocket` clients need live servers, which a browser
test image cannot start. The harness in `spec/fixtures/browser_net/` runs from
two places: `spec/compiler/titan/compiler_tests/browser_gates_test.native.titan`
builds it into `out/browser-net` and runs it on Node and Chromium through the
SDK's `titan-browser-run`; the
[`browser-playwright` job](continuous-integration.md#browser-playwright-job)
runs it on each cell's managed Chromium, Firefox, or WebKit through
`spec/browser/playwright-run.mjs`, in both build profiles.

`spec/browser/build-net.lua OUTPUT` uses the installed `titanc` to build the
native peer `OUTPUT/native/server` from `server.titan`, the test image
`OUTPUT/images/http.mjs` of `http.browser_tests`, and the test image
`OUTPUT/images/websocket.mjs` of `websocket.browser_tests`, which also links
the fixture-only `controls.c`. The browser builds use an empty
`TITAN_PATH_0_7`, so they see only the browser SDK. The builder copies the
JavaScript drivers next to the images.

`run.mjs --root OUTPUT --engine ENGINE --sdk SDK --runner RUNNER --repository
REPO [--persistent-webkit]` owns one run. It starts the native server and
`wire_peer.mjs`, each in its own process group, waits for each `READY` line,
runs the driver with the peers' URLs, checks the final report, and kills and
joins every peer in `finally`. For Linux Chromium, `nss_trust.mjs` compiles and runs the small C helper
`nss_trust.c` (`dlopen("libnss3.so")`) to import the repository test CA into an
NSS database under a private `HOME` inside `OUTPUT`, so verified `https://` and
`wss://` run with no certificate-ignore flag and no Python or `certutil`
dependency; Node trusts the CA through `NODE_EXTRA_CA_CERTS`. `--persistent-webkit`, which only the CI step
passes, runs WebKit in a persistent Playwright context inside that private
home, because WebKit's default ephemeral context has no HTTP cache.

* `server.titan` scans loopback ports from 31000 and serves four listeners:
  plain HTTP, and HTTPS with `spec/fixtures/ssl/server.pem` (valid for
  `127.0.0.1` and `localhost`), with `wrong-server.pem` (the same CA, another
  host name), and with the committed self-signed `untrusted.pem`. Its HTTP
  routes echo and inspect requests, report the `Host` and `Content-Length`
  fields received, set `Set-Cookie` fields, answer CORS preflights and expose
  headers (with routes that omit or restrict CORS headers), serve cacheable
  resources with an ETag and hit and revalidation counters, implement every
  redirect status with and without `Location`, a redirect chain past the hop
  limit, and a cross-origin hop, and serve the runner page and the image's
  `.mjs`, `.wasm` and `.wasm.trace.gz` for same-origin requests. Its WebSocket routes echo with subprotocol
  selection and accept the request's own `Origin`, and one route denies every
  origin.
* `wire_peer.mjs` is a Node `node:net` peer for wire behavior that a
  compliant server does not produce: response headers held until
  cancellation, a held body, a chunked stream released on request, gzip with
  the compressed `Content-Length`, a partial body then a reset, and, for
  WebSocket, a 403, a malformed 101, a 101 without the offered subprotocol, a
  held handshake, an empty Close, a Close followed by a reset, a paused
  reader, peer FIN and reset, and a 20 MiB frame. The Close-then-reset route
  waits for the client's Close reply before resetting; after five seconds
  without a reply it records the timeout and resets, and the driver fails
  the missing-reply assertion. Per-route counters report when connections
  open and close.
* `net.test.mjs` is the `run(context)` driver for both runners. It passes the
  URLs in the instance's `env` (`TITAN_TEST_HTTP_URL`,
  `TITAN_TEST_HTTPS_VALID_URL`, `TITAN_TEST_HTTPS_WRONG_HOST_URL`,
  `TITAN_TEST_HTTPS_UNTRUSTED_URL`, the `ws`/`wss` forms of the same listeners
  as `TITAN_TEST_WS_URL` and `TITAN_TEST_WSS_*_URL`, `TITAN_TEST_RAW_URL`)
  with `TITAN_TEST_VERIFIED_TLS` (`"1"` where the CA is trusted),
  `TITAN_TEST_BROWSER`, and `TITAN_TEST_ENGINE`. It runs the HTTP image (39
  active cases, plus two that skip outside their capability context) and four
  Task-form cancellation phases: pending headers, an already-settled headers
  request before adoption, failing metadata, and a pending body. In real
  browsers an iframe from the native server's origin (`same-origin.mjs`,
  created with `requireTrace: true`, so a missing table fails it) runs
  the one filtered case for same-origin cache modes and `no_cors()`. It then
  hands over to `websocket.test.mjs`, which runs the WebSocket image and three
  cancellation phases (opening, read, write). That driver wraps the host
  `WebSocket` constructor to count listeners and sends, and `controls.c`
  wraps the bridge's binding and slot release to count `take` calls, holder
  releases, and Wasm copies, with no production hook.

Each of the four HTTP cancellation phases waits for the peer to see its
aborted connection close before disposal, since disposal is not the leak
oracle. The WebSocket driver, after its suite and after each cancellation
phase, waits for the peer to see every connection it observed close and
requires balanced host listeners on each, before disposal. Both drivers
require that no `onNotificationError` arrives before or during each
`dispose()` they await. The driver ends with one `BROWSER-NET` JSON report
(verdict, 68 cases, the cancellation phases, the same-origin page, engine,
and verified TLS) that `run.mjs` and the spec check.

The tests assert each engine's measured behavior where hosts deviate. Node
aborts the body of a `follow()` redirect response without `Location`. Firefox
and WebKit drop the quoted-list method-override value. WebKit sends a
cache-only miss to the network. Firefox keeps the TCP connection of a
cancelled or timed-out opening until the handshake is answered, and Node
keeps the TCP connection of a rejected opening until the peer closes it, so
those cases release a handshake reply or a peer FIN after their Titan
assertions and only then require the peer-side close. A peer FIN while
writes are buffered is reported late on every engine, so that case requires
that the in-flight or next write raise and that no write succeed once the
socket is not open, not that one particular write fail.

### Nesting limits

Browser and native builds share the 128-level codec budget in `transfer.h`.
The innermost field consumes one level: a nominal-root structural record
chain accepts 127 records, while protobuf's anonymous field root adds a level
and accepts 126, rejecting 127. Generated and reflective protobuf paths,
`protobuf.schema`, `TransferValue`, and packet encode/decode share the budget
and ordinary error string. The browser descriptor does not override it.
Reflective coroutine-stack boundary tests exercise the shared budget on
both targets.

JSON encoding uses only the call's validated `max_depth` (default 32);
there is no additional target cap or cached writer clamp. The owning native
tests exercise arrays, Maps and records at configured depth 128, rejection
at 129, and recovery; raising `max_depth` admits that next level. Parser
depth and PEG matching-stack limits are unchanged.

The former browser-only codec43 and writer103 restrictions bounded
instrumented protected-call stack costs. They are not JSPI budgets. Engine
stack exhaustion remains fatal, and neither these library limits nor the
linear C-stack sizes account for stack already consumed by an embedding
caller. General unbounded recursion is not promised safe.

## The Lua configuration record

`lib/browser/liblua-config.txt` is UTF-8 text: the banner line, then one
`key=value` line per key, each terminated by LF:

```text
# Lua 5.5.1 browser build record v2
fork_revision=<40 lowercase hex>
archive_sha256=<SHA-256 of lib/browser/liblua.a>
headers_sha256=<digest of the installed Lua headers>
wasi_sdk_version=34
target=wasm32-wasip1
wasm_features=<canonical sorted feature list>
sjlj=wasm-exnref
lua_defines=<sorted unique -D list>
numeric=integer=<C type>,float=<C type>
cflags=<effective compile flags>
```

The key set is closed. A line splits at its first `=`, so `numeric` and
`cflags` may contain more. The record must start with the exact banner,
contain no NUL or CR, be valid UTF-8, and end with LF; every line must match
`^[a-z][a-z0-9_]*=`. Values must be nonempty single-line UTF-8.
`fork_revision` is 40 lowercase hexadecimal characters and both digests are
64. `wasm_features`, `lua_defines`, and `cflags` are canonical lists: the
words the shell-word splitter produces, joined by one space, must reproduce
the value exactly, so leading, trailing, or repeated whitespace, tabs, and
quoting are rejected. `lua_defines` must be sorted (bytewise) and unique
`-D<identifier>` or `-D<identifier>=<value>` tokens.

`headers_sha256` lists the regular `*.h` basenames directly in `lua_source`,
sorts them bytewise, concatenates `name .. " " .. sha256(file) .. "\n"` for
each, and hashes the result.

### Verification order

At target-pack build time (`scripts/target_pack.mjs` and
`scripts/bootstrap_sdk.mjs`), Titan verifies the browser Lua installation and
seals its verified facts into `lib/titan-browser/0.7/target.tpk` (`TPK\1`):

1. `TITAN_BUILD_PROFILE` is `production` or `validation`.
2. `wasi-sdk` major version is `34` (`<sdk>/VERSION`, LLVM 23.1) and Binaryen
   `wasm-opt --version` reports `134`.
3. The Lua build record (`liblua-config.txt`, banner `v2`) is valid: `sjlj` is
   `wasm-exnref`, `target` is `wasm32-wasip1`, `lua_defines` contains
   `-DLUA_USE_BROWSER` and omits POSIX/dlopen defines, `cflags` enables
   standard WebAssembly `exnref` SJLJ (`-mexception-handling`,
   `-mllvm -wasm-enable-sjlj`, `-mllvm -wasm-use-legacy-eh=false`) without PIC
   or unsupported flags, and `archive_sha256` / `headers_sha256` match the
   installed `liblua.a` and headers.
4. `src/bridge/target_layout.c` probes exact `wasm32-wasip1` Lua 5.5.1
   structure layouts and numeric sizes against the browser Lua headers, and
   seals the resulting `TargetSpec`, `abi_key`, and `build_key` into
   `target.tpk`.

At link time, `titanc` checks each referenced pack archive's SHA-256 digest
(`PackChanged` on mismatch); in the native host's `optimize` step (program
and `--test` image links only—never compile-only or library builds),
`build/host.native.titan` verifies `wasm-opt --version` reports `134`
(`is_binaryen_134`).

## Toolchain pins and tool location

- **Selection and download (`scripts/browser_toolchain.mjs`):** the build
  resolves both tools once, at the start of `Destination.open`, and passes them
  to every step that needs them; no step looks for itself. `findToolchain` only
  looks, and is the default of the component tests; `obtainToolchain` also
  downloads what is missing into `<tree>/lib/titan-browser/0.7/toolchain`, unless
  `TITAN_OFFLINE=1`, which the bootstrap proof and the rock packer set.
  `vendor/browser-toolchain/dependencies.tsv` has the releases, URLs, and digests
  (tool, release, Node's platform and architecture, SHA-256, URL). CI runs the
  same script. A download is unpacked beside its destination, tried, and renamed
  into place, which cannot replace a directory that has anything in it. A build
  never removes or replaces a directory: each release has its own, and another
  installation may be using it. The `.titan-managed` file allows an uninstall to
  remove a directory; nothing else there is touched.
  The build judges the tool that `titanc` would select, the first on `PATH`, and
  does not search for a better one behind it: `titanc` would not find that one. A
  download comes before `PATH` for both.
  The directory is outside `sdk-files`, so it changes no pack and no rock.
- **`wasi-sdk` 34 (`build/discovery.titan`):**
  When `WASI_SDK_PATH` is set, `titanc` resolves browser `clang`,
  `wasm-ld`, and `llvm-ar` under `$WASI_SDK_PATH/bin/` (`TITAN_AR` still
  overrides `llvm-ar`, archive indexing uses `llvm-ar rcsD`, and
  `$WASI_SDK_PATH/bin/{clang,wasm-ld}` take precedence over `TITAN_CLANG` and
  `TITAN_LLD` on `--target browser`). Without it and
  `TITAN_CLANG`, `discover_toolchain` tries `toolchain/wasi-sdk-34` in
  `TITAN_BROWSER_SDK` and in `<root>/lib/titan-browser/0.7`, then `PATH`, then
  `/opt/wasi-sdk`. Host `CC`, `AR`, and `RANLIB` are never consulted.
- **Binaryen `version_134.a` (`build/discovery.titan`, `build/host.native.titan`):**
  `discover_optimizer` checks `WASM_OPT`, then `$BINARYEN_ROOT/bin/wasm-opt`,
  then `toolchain/binaryen-134` in the same two directories, then `PATH`,
  and the first link verifies `wasm-opt --version` reports `134`.

## The descriptor

In Titan 0.7.0, the immutable browser target descriptor is the `target.TargetPack`
/ `target.TargetSpec` loaded from `lib/titan-browser/0.7/target.tpk` (`TPK\1`),
carrying `source_label = SourceLabel.browser()`, `object_format = ObjectFormat.wasm()`,
triple `wasm32-unknown-wasip1`, 32-bit pointers/longs, little-endian layout,
build profile (`production` or `validation`), probed Lua 5.5.1 `runtime_layout`,
sealed pack archives (`startup`, `runtime`, `providers`), pack `link_inputs`,
32-byte `abi_key`, and 32-byte `build_key`.

### Compile prefix and target defines

LLVM-emitted browser objects target `wasm32-unknown-wasip1` directly via
`src/bridge/llvm.c` using the active pack's triple, CPU/features, and profile
pass pipeline (`default<O2>` for `production`, `default<O0>` for `validation`).
C-FFI queries (`src/bridge/query.cpp`), C-ABI adapters (`src/bridge/clang.cpp`),
and `--c-source` helpers (`build/c_sources.native.titan`) compile with the
pack's sysroot, `-DTITAN_TARGET_BROWSER=1`, `-DTITAN_COROUTINE_STACK_SIZE=262144`,
`wasm-exnref` SJLJ flags, and the Lua record defines sealed in `target.tpk`.

## Context initialization and activation

Every `driver.Session` (`src/titan-compiler/driver.titan`) binds one explicit
immutable `TargetSpec` at `driver.open` and verifies that `config.queries` and
`config.services` describe the exact same `TargetSpec` (`QueryTarget` /
`BuildTarget` on mismatch). Multiple sessions for different targets can coexist
in the same process without sharing or invalidating mutable global tables.

## Unsupported flags

`build/plan.titan` (`browser_disallowed_ldflag`) and `build/host.browser.titan`
enforce browser flag restrictions before linking:

- `-L`, `-l`, `--export-lib`, and `--export-framework` are rejected on
  `--target browser`.
- Target-owned, code-generation, debug, and optimization `--ldflag` switches
  are rejected on browser links: `-fPIC`/`-fpic`/`-fPIE`/`-fpie`/`-pie`,
  `-shared`/`-dynamiclib`/`-rdynamic`, `-pthread`, `-m32`/`-m64`,
  `-flto`/`-flto=*`/`-ffat-lto-objects`, `-march=*`/`-mcpu=*`/`-mtune=*`,
  `-mllvm`/`-mllvm=*`, `-Xclang*`, `-target`/`--target`/`--target=*`,
  `--sysroot*`, `-mexec-model*`, `--config*`, `@*`, `-fwasm-exceptions`/
  `-fno-wasm-exceptions`, `-mexception-handling`/`-mno-exception-handling`,
  `-mlegacy-exception-handling`/`-mno-legacy-exception-handling`, `-O*`, `-g*`,
  `-finline*`/`-fno-inline*`, `-foptimize-sibling-calls*`/
  `-fno-optimize-sibling-calls*`, and `-fomit-frame-pointer*`/
  `-fno-omit-frame-pointer*`.
- Safe target-compatible linker flags (such as `--ldflag=-Wl,--wrap=...`) are
  permitted on the native compiler host; the browser-hosted compiler rejects
  all `--ldflag` arguments (`LinkInputs`).

## Semantic-cache ownership

Titan 0.7.0 has no process-global `driver.imported` or `types.registry` tables.
Each `driver.Session:analyze` or `build.run` builds a fresh, self-contained
`resolver.Graph` scoped to its `TargetSpec` (`abi_key`), so native and browser
compilations never share or corrupt each other's semantic state.

## Probe-cache isolation

Clang C-FFI queries run per module inside the `TCQ\6` query worker against the
session's `TargetPack` and record exact VFS file reads and negative misses as
`cmodel.Observation` entries inside each object's `.titan.source` section.
There is no shared cross-target C probe cache on disk.

## Output roots and the target marker

`titanc --target browser` requires an explicit `--output DIR`. `build/stage.titan`
acquires `.titan-build.lock` and writes/verifies `.titan-target` inside the
output root so native and browser builds cannot silently mix objects in the
same directory.

## Object and link identity

- **Objects (`titan.object.3.4`):** `build/certificates.titan` hashes the
  browser `TargetPack.build_key` into every object recipe; switching between
  native and browser or between `production` and `validation` packs misses
  cleanly.
- **Links (`titan.link.3.2`, `TLC\1`):** `build/certificates.titan` and
  `build/link_cert.native.titan` hash the pack `build_key`, `program_flags`,
  `optimizer_flags`, linked objects/providers, browser SDK asset digests, and
  local `wasm-ld` / `wasm-opt` tool identities, and verify exact SHA-256 bytes
  for every output (`.mjs`, `.wasm`, `.wasm.map`, `.wasm.trace.gz`, plus
  optional `.worker.mjs` and `.sqlite3.wasm`) before reusing a link.

## Worker transport

On native hosts, `bin/titanc-driver` sends browser LLVM replay streams
(`TLB\1` over `TLE\2`) to `libexec/titan/0.7/llvm-worker` and C-FFI queries
(`TCQ\6`) to `libexec/titan/0.7/query`, parameterized by the browser
`TargetPack`. Inside the portable browser-hosted compiler,
`build/host.browser.titan` sends archive/program/optimize requests over
`TLK\2` on the `compiler.link` host binding with `worker_limit = 1`.

## Provider lookup

Browser builds never load dynamic libraries (`dlopen` / `.so` / `.dll`).
`resolver/providers.titan` accepts only WebAssembly `.a` providers carrying
valid ABI 3 `TTMD` metadata matching the browser `TargetSpec`, searching
explicit `--binary-root` directories, `TITAN_PATH_0_7` / `TITAN_PATH`, and
`<root>/lib/titan-browser/0.7/` (`TITAN_BROWSER_SDK`). Installed `.titan`
source under `<root>/lib/titan/0.7/` remains available as a read-only source
fallback (selecting `.browser.titan` and shared `.titan` variants).

## Library mode and structural validation

A no-`main` browser build publishes `<prefix>.a` only (`build/plan.titan`,
`build/host.native.titan`). Before publishing, `objects.check_provider`
(`src/titan-compiler/objects/provider.titan` and `objects/wasm.titan`) validates
every archive member structurally: exact relocatable-Wasm target fingerprint,
valid ABI 3 `TTMD` public interfaces, required protocol symbols, and absence of
forbidden host/bitcode constructs. `titanc` never invokes Node during library
publication.

## The link profile

`build/link.titan` and `build/host.native.titan` own the browser reactor link
and Binaryen `wasm-opt` settings:

| Flags | Purpose |
| --- | --- |
| `-mexec-model=reactor` | Builds a Wasm reactor exporting `_initialize` and `memory` (no `_start` `main`) |
| `-Wl,--stack-first -Wl,-z,stack-size=1048576` | Places the 1 MiB main linear C stack at low memory below static data so stack overflow traps rather than corrupting globals |
| `-Wl,--initial-heap=15728640 -Wl,--max-memory=2147483648` | Reserves 15 MiB initial heap above static data and stack, growing up to 2 GiB |
| `-Wl,--gc-sections` | Drops unreferenced `.titan.meta`/`.titan.source` sections and dead code |
| `-Wl,--export-table` | Exports `__indirect_function_table` so `create({ imports })` hosts can invoke C callbacks via `context.table` |
| `-Wl,--export=__stack_pointer -Wl,--export=__stack_low -Wl,--export=__stack_high` | Exports the stack-bound symbols used by `titan-wasm-factory.mjs` |
| `-lc-printscan-long-double -lsetjmp -lwasi-emulated-process-clocks` | Links IEEE binary128 `long double` printf, standard `exnref` `setjmp`/`longjmp`, and WASI clock emulation |
| `wasm-opt <level> --debuginfo --stack-check` + `--enable-exception-handling --enable-multivalue --enable-bulk-memory --enable-mutable-globals --enable-sign-ext --enable-nontrapping-float-to-int --enable-reference-types` | Optimizes the linked `.wasm`, preserves DWARF line data for `browsertrace`, and injects `__set_stack_limits` runtime stack checking |

**Filesystem and WASI stubs.** Images have no WASI preopened directories.
`createWasiImports` in `titan-wasm-factory.mjs` implements the
`wasi_snapshot_preview1` imports for stdio, clocks, random bytes, and
environment variables; when the storage runtime is linked, descriptors above
`2` route to `titan-browser-vfs.mjs`.

## Build profiles

Consumer builds follow the profile sealed in `lib/titan-browser/0.7/target.tpk`
(`production` by default, or `validation` when built with
`TITAN_BUILD_PROFILE=validation`).

### Object flags

LLVM emits browser objects with `default<O2>` (`LLVMCodeGenLevelDefault`) in
`production` and `default<O0>` (`LLVMCodeGenLevelNone`) in `validation`
(`src/bridge/llvm.c`), always emitting DWARF line info for `browsertrace`.

### Link flags per purpose

`build/link.titan` (`optimizer_flags`) adds `-O2` in `production` (plus
frame-preserving skip passes when `preserve_frames` is true for `--test`).

In `validation` it passes no `-O` flag, only `--coalesce-locals`. LLVM at `O0`
gives nearly every value its own Wasm local, and V8's baseline compiler gives
every local a stack slot, so recursive functions could exhaust the engine stack.
The pass lets values share locals. It neither merges nor removes a function or a
call, so tracebacks keep every frame and position.

Binaryen warns that the pass is "not fully compatible with DWARF", because it
loses the locations of variables. `browsertrace` reads only `.debug_line`, which
the pass updates, so `build/host.native.titan` drops that one line from the output
of a successful run.

### Test images

When `request.test_build` is true on a `production` browser pack,
`optimizer_flags` adds `--skip-pass=inlining-optimizing` and
`--skip-pass=duplicate-function-elimination` so test tracebacks preserve
distinct frames without losing production code generation.

### Measurements

Historical pre-Wasm-EH / pre-JSPI measurements are archived in
[retired evidence records](benchmark-archives.md#retired-evidence-records);
current JSPI production measurements live under [Records](#records).

## Program and test images

`build/plan.titan`, `build/host.native.titan`, `build/browser.titan`, and
`src/titan-compiler/browsertrace/` link browser programs and `--test` images:

1. **Preflight (`build/plan.titan`):** verifies `--exe` ends in `.mjs` and
   reserves `<stem>.mjs`, `<stem>.wasm`, `<stem>.wasm.map`, and
   `<stem>.wasm.trace.gz` against compiler metadata, objects, sources, and
   inputs.
2. **Launcher emission (`llvm/launcher.titan`):** emits `titan.launcher`
   embedding the 64-hex `image_key` (`titan_browser_trace_identity`),
   `titan_image_install`, `titan_browser_initialize`, `titan_browser_entry`,
   `titan_browser_close`, `titan_browser_invoke`, `titan_browser_call_sync`,
   `titan_browser_release_callable`, and (when `titan.thread` is linked)
   `titan_browser_initialize_thread` and `titan_browser_thread_entry`.
3. **Link and Binaryen optimization (`build/host.native.titan` / `host.browser.titan`):**
   links the pack's startup/runtime archives, launcher object, module objects,
   `--c-source` / `-X` objects, and external browser provider archives with
   `wasm-ld` (via `clang --target=wasm32-wasip1 -mexec-model=reactor`), then
   runs Binaryen 134 `wasm-opt` with `--debuginfo --stack-check` and the
   [profile's passes](#link-flags-per-purpose).
4. **Trace and capability extraction (`browsertrace.build`):** parses DWARF
   `.debug_line` in pure Titan (`src/titan-compiler/browsertrace/`), strips
   `.debug_*` sections, appends `sourceMappingURL` (`<basename>.wasm.map`),
   enforces image and function-body byte bounds, detects linked capabilities
   (`storage`, `process`, `threads`), emits the extended `.wasm.map`
   (`x_titan_*`), and compresses the binary `TTRC\1` trace table into
   deterministic gzip `<stem>.wasm.trace.gz` via `browsertrace/gzip.titan`
   (zero Node or external gzip dependency).
5. **Loader embedding and atomic publication (`build/browser.titan`,
   `build/stage.titan`):** `Transaction:loader` embeds `titan-wasm-factory.mjs`,
   `titan-browser.mjs`, and only the capability-gated JS runtimes
   (`titan-browser-vfs.mjs`, `titan-browser-sql.mjs`,
   `titan-browser-process.mjs`, `titan-browser-thread.mjs`) into `<stem>.mjs`,
   writes optional `<stem>.worker.mjs` (with `Titan-Generated-Browser-Worker`
   header) and `<stem>.sqlite3.wasm` when storage/SQLite are linked, and
   publishes all staged artifacts atomically after `Job:revalidate`.

### Build-time image bounds

`src/titan-compiler/browsertrace/browsertrace.titan` enforces a maximum of
**1,073,741,824 bytes per final `.wasm`** (`max_image`) and **7,654,321 bytes
per defined function body** (`max_body`); equality is accepted.
These match the [WebAssembly JavaScript Interface
limits](https://webassembly.github.io/spec/js-api/index.html#limits), also
recorded in [JavaScriptCore's
limits](https://github.com/WebKit/WebKit/blob/main/Source/JavaScriptCore/wasm/WasmLimits.h).
They are static rejection bounds, not a guarantee of successful allocation or
instantiation. Other engine limits and resource exhaustion still apply.

`src/titan-compiler/browsertrace/image.titan` checks the total image size
before parsing and then checks each defined function body range (including the
local-declaration vector and excluding the preceding length LEB) in Wasm-index
order, rejecting any overlarge body before emitting `<stem>.wasm`,
`<stem>.wasm.map`, `<stem>.wasm.trace.gz`, or `<stem>.mjs`. Guard rejection
leaves predecessor bytes untouched and removes staged outputs cleanly.

### Self-contained image modules

One generated `.mjs` serves pages, bundlers, and Node without external module
imports. `build/browser.titan` (`Transaction:loader`) concatenates the
zero-dependency `titan-wasm-factory.mjs` (rewriting its named
`export function NAME(` unit-test seams to plain `function NAME(` and stripping
its trailing `export default instantiate;`), any linked storage, process, or
thread modules (`titan-browser-vfs.mjs`, `titan-browser-sql.mjs` for
`titan.sqlite3`, `titan-browser-process.mjs` for `os.spawn`/`titan.lua`, and
`titan-browser-thread.mjs` for `titan.thread`, rewritten the same way), and
`titan-browser.mjs`, then emits the `export default function create(options)`
and `export function compile(options)` wrappers. Node
local
file and `file:` URL reads inside `titan-wasm-factory.mjs` use
`process.getBuiltinModule('node:fs')` directly, with no `import` declarations,
dynamic `import()`, or `require()`. Page
JavaScript reaches Titan through `create({ bindings })` (`titan.browser`) or
through custom WebAssembly imports passed to `create({ imports })`.

### Import manifest

`scripts/browser_imports.lua` is the reviewed allowlist of the imports a final
browser image may contain. The maintainer reviews every change to it, as for the
[status inventory](#subset-parity-gate). Each row is
`{ class, module, name, signature, provider = ..., reason = ... }`:

* the class says which images may use the import;
* the signature is the Wasm function type as `(params)->(results)`, for
  example `(i32,i64,i32)->(i32)`; a non-function import names its kind
  (`memory`, `table`, `global`, or `tag` and its signature) instead;
* the provider names the JavaScript that implements the import:
  `titan-wasm-factory.mjs` (JSPI, bridge, trace, calendar, and
  `createWasiImports`) and `titan-browser-vfs.mjs` (the `uwasi` VFS and
  retirement imports) in the generated `.mjs`, `titan-storage-worker.mjs` for
  the 23 `service:sqlite3` rows hosted inside the storage worker rather than
  the generated `.mjs`, or a test fixture supplied via `create({ imports })`;
  and
* the reason says why images need it.

Every image has the `entry` class: programs, test images, and provider protocol
probes, which all link Titan's launcher. An image that links the filesystem
runtime adds the `vfs` class (and `sqlite3` when it links `titan.sqlite3`); an
image that links the virtual-process runtime adds the `process` class; and an
image that links `titan.thread` adds the `thread` class.
`service:sqlite3` is never an image class: `make browser-sdk` checks the
standalone `titan-sqlite3-service.wasm` reactor against exactly its 23
`wasi_snapshot_preview1` rows via `check_service`. A repository test image
adds one class for each test fixture it links, so one fixture's imports never
pass in an image that does not link that fixture:

| Class | Scope / Fixture |
| --- | --- |
| `vfs` | images that link the filesystem runtime (`titan.fs`, `titan.sqlite3`, `os.cwd`, `os.chdir`, or `titan.lua`): `env.titan_browser_vfs_linked`, `env.titan_browser_vfs_retire_sync`, and the `wasi_snapshot_preview1` filesystem calls served by `uwasi` |
| `sqlite3` | images that link `titan.sqlite3` (always alongside `vfs`): `env.titan_browser_sql_retire_sync` |
| `process` | images that link the browser virtual-process runtime (`os.spawn` or `titan.lua`): `env.titan_browser_process_linked` |
| `thread` | images that link `titan.thread`: the 14 reviewed `env.titan_browser_thread_*` imports (`channel_create`, `channel_retain`, `channel_release`, `channel_is_closed`, `channel_try_send`, `channel_try_recv`, `spawn`, `take_entry`, `complete`, `status`, `take_outcome`, `cancel`, `take_cancel`, `release`), implemented by `titan-browser-thread.mjs` |
| `service:sqlite3` | the SDK's standalone `titan-sqlite3-service.wasm` reactor (exact 23 WASI imports; never an image class) |
| `fixture:controls` | `spec/fixtures/browser_runtime/fixture_controls.h`, the `TITAN_WASM_IMPORT` controls that several C helpers include |
| `fixture:trace` | `spec/fixtures/browser_trace/trace_support.c` |
| `fixture:click` | the DOM click counter `spec/fixtures/browser_bridge/click_host.h` (`counter.titan`, `env.titan_test_set_click_callback`) |
| `fixture:net` | live network harness images (`spec/stdlib/titan/websocket/browser_tests/native.h`) |
| `fixture:loader` | `spec/fixtures/browser_loader/loader.c` |
| `fixture:gate` | `spec/fixtures/browser_runtime/gate.c` |
| `fixture:budget` | `spec/fixtures/browser_runtime/budget.c` (`env.fixture_sleep` and `env.budget_stack_state`) |
| `fixture:images` | entry-close C image (`spec/fixtures/browser_images/entry-close.c`) |
| `fixture:scheduler` | `spec/fixtures/browser_scheduler/mini_driver.c` and `scheduler_child.c` |

Fixture host imports are provided by `spec/fixtures/browser_runtime/fixture-imports.mjs`
through `titan-browser-run --imports`.

No non-function import (memory, table, global or tag) is listed, so any such
import fails the check.

The `entry` rows are the bridge, completion, admission, coroutine, relinquish,
trace, and calendar (`titan_browser_localtime`, `titan_browser_mktime`) `env`
imports implemented by `titan-wasm-factory.mjs`, together with the
`wasi_snapshot_preview1` imports implemented by `createWasiImports` (19 WASI
functions: `clock_time_get`, `environ_sizes_get`, `environ_get`, `fd_write`,
`fd_read`, `fd_close`, `fd_seek`, `fd_fdstat_get`, `fd_fdstat_set_flags`,
`fd_renumber`, `fd_prestat_get`, `fd_prestat_dir_name`, `path_filestat_get`,
`path_open`, `path_rename`, `path_unlink_file`, `path_remove_directory`,
`random_get`, and `proc_exit`). The embedded factory therefore implements every
`entry` import, and a browser image needs no external WASI host and no Node.

`src/titan-compiler/browsertrace/image.titan` reads each function or tag
import's signature from the type section. It refuses:


* a type form other than a function type;
* a value type other than `i32`, `i64`, `f32`, `f64`, `v128`, `funcref`,
  `externref`, or `exnref`;

`scripts/check_browser_gate.lua` (alongside `spec/compiler/dts/bindgen_suite.lua`
for linked DTS images) checks real linked Wasm image imports against
`scripts/browser_imports.lua`, while
`spec/compiler/titan/compiler_tests/browser_stdlib_audit_test.native.titan`
exercises the allowlist schema and class matrix with synthetic import rows:

* Allowlist validation checks its inputs: a nonempty list of known classes,
  complete rows with a provider and a reason, and one row per class, module,
  and name.
* Linked-image import checks parse the `.wasm` type and import sections and
  fail with one line per unlisted or mismatched import, pointing reviewers to
  `scripts/browser_imports.lua`.

The command-line form is
`lua -E scripts/check_browser_gate.lua imports CLASS[,CLASS...] WASM...` (and
`lua -E scripts/check_browser_gate.lua closure WASM...` for archive closure).

The check runs wherever the repository builds an image, with that image's own
classes:

| Where | Images and classes |
| --- | --- |
| `make titan-stdlib-browser-test`, after the closure check | `images/stdlib.wasm`: `entry,vfs,sqlite3,process` |
| `spec/browser/build-trace.lua` | the runtime, uncaught and async images: `entry,fixture:trace` (the degraded variants copy the runtime image's `.wasm`) |
| `spec/browser/build-bridge.lua` | `bridge`: `entry,fixture:controls`; `public-states`: `entry,fixture:controls,vfs,process`; `counter`: `entry,fixture:click`; `durable`: `entry,vfs,sqlite3,process`; `os-process`: `entry,vfs,process`; `initializer-failure`, `responsive`, and `stock-novfs`: `entry` |
| `spec/browser/build-net.lua` | `http`: `entry,vfs,process`; `websocket`: `entry,fixture:net` |
| `spec/browser/build-delivery.lua` | `hello`: `entry`; the chapter's complete application `app`: `entry,vfs,process` |
| The [`browser-toolchain`](continuous-integration.md#browser-toolchain-job) runner and loader image steps | the runner images and `loader_names`: `entry`; `loader_app`, `fidelity`, and the optimized `loader_app` and `fidelity`: `entry,fixture:loader,fixture:controls` |
| `scripts/check_browser_gate.lua imports`, called by each ABI 3 browser gate suite | bridge gate: as `build-bridge.lua`; entry gate: the `gate.c` images `entry,fixture:gate,fixture:controls`, the `entry_lifetimes.c` image `entry,fixture:controls`; scheduler: `mini-driver` `entry,fixture:scheduler`, `scheduler` `entry,fixture:scheduler,vfs,process`, `os-streams` `entry,vfs,process`, `os-process-cli` `entry,process`, `stream-kinds` and `bootstrap` `entry`; images gate: `entry-close` `entry,fixture:images`, the other `entry-*`, `stdio-only`, `dynamic-guards`, and real-image cases `entry`; toolchain exnref image: `entry`; budget probes: `entry,fixture:budget`; stdlib gate: `init_fs` `entry,vfs`, `init_lua` `entry,vfs,process`, `init_sqlite3` `entry,vfs,sqlite3`, `init_thread` `entry,thread`, `init_lua_states` and `init_subset` `entry,vfs,sqlite3,process,thread`, all others `entry`; thread gate (`spec/browser/build-thread.lua`): `control` `entry`, `thread_tests` `entry,vfs,sqlite3,process,thread`, `scenarios` `entry,vfs,sqlite3,thread`, `malloc_fault` `entry,thread`; the documented `hello` image of `scripts/check_browser_docs.lua`, archive-only consumers in `browser_providers_test.native.titan`, and the fixture and minicoro images: `entry` |

The trace-adapter units of the `browser-toolchain` job link
`spec/fixtures/browser_trace_adapter/lifecycle.c` and `filter.c` directly with
`$WASI_SDK_PATH/bin/clang --target=wasm32-wasip1 -mexec-model=reactor` and the
Titan C runtime, instantiating them via `createTrace` and `createWasiImports`
from `titan-wasm-factory.mjs`. They have no Titan launcher, are not final
browser images, and are not checked.

The allowlist is a repository check, not a compiler rule: an application
image may declare its own `TITAN_WASM_IMPORT` functions and supply them via
`create({ imports })`.

## The browser storage runtime

Storage linking is object-level and automatic—there is no CLI flag to enable or
disable the browser VFS. Three mechanisms anchor storage imports in linked Wasm
images so `wasm-ld --gc-sections` retains them if and only if a reached module
uses them:

* **Compiler marker (`src/titan-compiler/llvm/provider.titan`):**
  `browser_markers(ir)` sets `vfs = true` whenever a browser unit imports
  `titan.lua` or calls `titan.os.cwd` / `titan.os.chdir` (and `process = true`
  when it imports `titan.lua` or calls `titan.os.spawn`). When `vfs` is set,
  `Image:initialize` emits a call to Wasm import
  `env.titan_browser_vfs_linked` in `<prefix>init`.
* **`titan.fs` retirement import (`titan/fs.browser.h`):** `titan/fs.browser.titan`
  calls `TITAN_WASM_IMPORT("titan_browser_vfs_retire_sync")`, anchoring the VFS
  runtime for every image that links `titan.fs`.
* **`titan.sqlite3` retirement import (`titan/sqlite3/sqlite3.browser.h`):**
  `titan/sqlite3/sqlite3.browser.titan` calls
  `TITAN_WASM_IMPORT("titan_browser_sql_retire_sync")`, anchoring both the VFS
  runtime and the SQLite transport and service for every image that links
  `titan.sqlite3`.

Because the marker lives in the compiled `.o`, warm incremental links and
precompiled browser archives preserve storage demand automatically, while
images reaching none of those modules embed zero storage JavaScript and publish
no companions. At link time `browsertrace.build` classifies `capabilities.storage`
(`Storage.none()`, `Storage.vfs()`, or `Storage.sql()`), and
`build/browser.titan` embeds `titan-browser-vfs.mjs` (and
`titan-browser-sql.mjs` for `Storage.sql()`) into `<stem>.mjs` and publishes
`<stem>.worker.mjs` (and `<stem>.sqlite3.wasm` for `Storage.sql()`).

`titan-browser-vfs.mjs` bundles the guest-side `uwasi` namespace (`vendor/uwasi`,
generated and verified by `node scripts/build_uwasi_bundle.mjs --check`) and
`BrowserStorage`: it creates an ephemeral in-memory root `/` (with `/tmp` and
`/home`), routes WASI preview 1 filesystem syscalls for descriptors above `2`
while leaving descriptors `0..2` to `titan-wasm-factory.mjs`, journals guest
mutations against even inode IDs, enforces `maxHydratedBytes` (default 64 MiB)
on durable mounts, and exposes `titan:vfs` and `env.titan_browser_vfs_*`
([Storage and SQLite host bindings](browser-bridge.md#storage-and-sqlite-host-bindings)).

### The storage worker

`titan-storage-worker.mjs` runs in a dedicated Web Worker (or Node
`worker_threads` worker) spawned lazily by `BrowserStorage.start()` only when
at least one `"opfs"` mount is configured or the image links `titan.sqlite3`.
It owns:

* **Durable OPFS stores (`ExclusiveOPFSBackend`):** opens each configured OPFS
  directory with an exclusive lock (throwing `OPFSStoreBusyError` inside the
  worker, revived on the guest as a plain `Error` with
  `name === "OPFSStoreBusyError"`), hydrates its tree into the guest at
  `initialize()`, applies journaled guest ops in sequence order, settles and
  flushes synced files via `FileSystemSyncAccessHandle.flush()`, and tracks an
  `unflushed` set plus any latched permanent writeback failure across both
  guest and SQLite writes.
* **SQLite service hosting:** verifies the SHA-256 digest of the fetched
  `<stem>.sqlite3.wasm` bytes before compiling the standalone reactor,
  dispatches version-1 binary frames with the caller's working directory and
  durable byte allowance, captures actual worker filesystem mutations via its
  journaling backend, and serves SQLite's `unix-dotfile` lock directories from
  a private in-memory set so lock artifacts never enter the user namespace.
* **Graceful vs. forced disposal:** `dispose()` drains pending SQLite frames
  and ops, runs `persistAll()` and `close()` on every OPFS store, and stops the
  worker; `dispose({ force: true })` terminates the worker immediately and
  reports `TITAN_BROWSER_DISPOSED_DIRTY` whenever unapplied guest ops,
  in-flight requests, unflushed durable writes, a latched writeback failure, or
  an active SQLite write transaction may have been lost.

### The browser virtual-process runtime

Virtual-process linking follows the same object-level caller-marker pattern as
storage linking: whenever a browser unit imports `titan.lua` or calls
`titan.os.spawn`, `llvm/provider.titan` (`browser_markers`) emits a call to
Wasm import `env.titan_browser_process_linked` in `<prefix>init`. Because the
marker lives in the caller unit's `.o`, incremental builds and prebuilt
archives preserve demand automatically while images that do not reach
`os.spawn` or `titan.lua` link `0 B` of `titan-browser-process.mjs`.

At link time `browsertrace.build` detects `env.titan_browser_process_linked`
(`capabilities.process = true`), and `build/browser.titan` embeds
`titan-browser-process.mjs` into `<stem>.mjs` and adds
`process: titanBrowserProcess, moduleUrl: import.meta.url` to the image
descriptor. No separate companion file is published: for module-URL entries,
the host spawns `<stem>.mjs` itself as a dedicated module Worker
(`new URL('#titan-os-process', image.moduleUrl)` in browsers, or
`workerData: { titanOsProcess: true }` in Node `worker_threads`), and the
embedded Worker half runs its harness when that guard matches. See
[Browser virtual processes](os-library.md#browser-virtual-processes) and
[Virtual-process host binding](browser-bridge.md#virtual-process-host-binding).

### The browser thread runtime

`titan.thread` links conditionally with zero overhead on unthreaded images:

- **Post-`wasm-opt` link-gating (`browsertrace.build` / `build/browser.titan`):**
  After `wasm-opt`, `browsertrace.build` checks whether any function import in
  module `env` starts with `titan_browser_thread_` (`capabilities.threads`).
  Images without such an import embed **0 B** of `titan-browser-thread.mjs`
  and need no cross-origin isolation. When linked, `build/browser.titan`
  inlines `titan-browser-thread.mjs` (rewriting `export function titanBrowserThreads(`
  to `function titanBrowserThreads(`), binds `threads: titanBrowserThreads`,
  appends `titanBrowserThreads.boot?.(create);`, and emits
  `moduleUrl: import.meta.url` once (deduplicated when both `process` and
  `threads` are linked). No separate `.worker.mjs` companion file is published.
- **Conditional launcher exports (`src/titan-compiler/llvm/launcher.titan`):**
  When `"titan.thread"` is present in the linked module catalog,
  `Image:launcher` emits two additional Wasm exports—
  `titan_browser_initialize_thread` and `titan_browser_thread_entry`—backing
  child worker Lua state initialization and bootstrap. Unthreaded images omit
  both exports. See [browser thread implementation](thread-library.md#browser-implementation).

## The browser entrypoint

`src/titan-compiler/llvm/launcher.titan` (`Image:launcher`) emits the browser
launcher object (`titan.launcher`) directly through LLVM, exporting
`titan_browser_trace_identity`, `titan_browser_initialize`,
`titan_browser_entry`, `titan_browser_close`, `titan_browser_invoke`,
`titan_browser_call_sync`, `titan_browser_release_callable`, and—when
`titan.thread` is linked—`titan_browser_initialize_thread` and
`titan_browser_thread_entry`. These forward into `titan-runtime/abi3_entry.c`
(`titan_entry_initialize`, `titan_entry_run`, `titan_entry_catalog`,
`titan_module_preload`) and, when `titan.browser` is linked, to
`titan.browser`'s compiled public entries (otherwise returning unavailability
codes via `titan_entry_invoke_unavailable` / `titan_entry_call_sync_unavailable`).
The installed [`titan/browser.h`](browser-bridge.md#fixed-wasm32-layout)
defines the promised export signatures, synchronous wrapper release, shared
struct layouts, and JS imports.

The launcher also defines the calendar wrappers (`localtime_r`, `localtime`,
`mktime`) backed by `titan_browser_localtime` and `titan_browser_mktime`
(declared in `titan/browser.h`), setting `tm->__tm_zone` to a static
per-`tm_isdst` numeric offset (`+hhmm`/`-hhmm`) on every successful call so
`strftime` `%Z` never reads an uninitialized pointer. C stdio and WASI file
operations are served directly by `createWasiImports` in
`titan-wasm-factory.mjs` rather than launcher-defined `__wasi_fd_*` or
`__syscall_*` shims.

Initialization creates the owner Lua state and enters the image initializer
under the shared protected gateway. After `luaL_openlibs`,
`titan_browser_install_tmp_io`, and `titan_install_searcher`, the generated
Titan initializer loads and executes `TITAN_LUA_BROWSER_PROFILE` from
`titan/ffi.h`; load or runtime failure reaches
that same protected gateway before any application module loads. The chunk
replaces only stock `os.clock` and `os.exit`; independent states apply the same
chunk in their protected opener ([Lua profile](lua-library.md#browser-states-and-stock-profile)).
`titan.browser` initializes and publishes its module-owned state record in
ordinary dependency order, when linked.
Main runs once on that initialized state and leaves it live. Each promised C entry
receives a nonzero unsigned 64-bit operation id, echoes it with its expected
operation kind in exactly one completion, and returns only an admission code.
The loader waits for both completion and physical promised-entry retirement.

`argv` and `lengths` have `argc` elements, exclude the program name, and carry
byte strings; zero-length arguments need no valid data pointer. The main
worker constructs the normal string Array and calls `main(args)`, or the
existing registered bootstrap hook when enabled. Its low 32 result bits have
the documented signed application-status interpretation.

The launcher uses the fresh owner's preallocated stack; Lua C-function worker
entries receive `LUA_MINSTACK` slots. Saved stack heights bracket the pushed
handler, worker, context and results under `lua_pcall`. Error conversion has a
separate protected report without recapturing the original trace. Completion
copies rooted byte results, messages, and traces before the stack is restored,
so no separate native copy has to outlive the state.

Disposal holds the same execution owner while closing the state directly,
never by a pcall on the state being freed. The module-owned browser record
invalidates its state exactly once at its natural finalization point, after
finalizers of values created after `titan.browser` initialized. An earlier
finalizer can therefore see an invalidated state: close and release are inert,
and binding calls raise a Lua finalizer warning on stderr. The state keeps
`luaL_newstate`'s warning callback. Both libc streams are flushed before
completion; the loader owns final copied stream drainage.
Scope defers run when main returns or raises; state finalizers run at explicit
disposal.

`llvm/launcher.titan` supplies `titan_image_install`, which preloads every
statically linked module via `titan_module_preload` and installs the sorted
`titan_linked_entries` catalog via `titan_entry_catalog` during initialization;
`titan_browser_entry` then invokes `main` on that initialized state. See
[browser bridge runtime](browser-bridge.md) for the exact
C layout, state/capture roots, independent-state construction, errors, and
close admission.

## Runtime guards

The browser `lib/titan-runtime.a` carries the browser-compiled ABI 3 runtime
objects (`titan.o`, `abi3_entry.o`, `abi3_values.o`, `abi3_codecs.o`,
`minicoro.o`, `titan_path.o`, `ltitanlib.o`); no archive or image references
`dlopen`, `dlsym`, `dlerror`, or libbacktrace. Static images resolve modules through
provider symbol tables (`TitanModuleProvider.symbols`, the explicit-provider
discipline Windows also uses) and `package.preload`. `TITAN_TARGET_BROWSER`
excludes host-only discovery helpers; retained runtime entries reject operations
that require unavailable host services:

| Path | Browser behavior |
| --- | --- |
| `<dlfcn.h>` in `titan.c`, `ltitanlib.c`, `titan_path.c` | not included |
| `titan.c` `loadsym`, opaque-handle `titan_module_symbol` | `browser target symbol lookup requires an explicit provider symbol table` |
| `ltitanlib.c` `_loadlib`, `_loadlibglobal`, lazy loading | `browser target does not support dynamic provider loading` |
| `titan_path.c` provider open and ABI-checked entry lookup | `browser target does not support dynamic provider loading` |
| `titan_path.c` executable discovery (`/proc/self/exe` and its OS branches) | fails with `browser target cannot locate a host executable` |
| `titan_path.c` native compiler-root query (`titanc --print-root`) | compiled out |
| `ltitanlib.c` `SIGPIPE` guard, its restore, and the POSIX-only support functions | compiled out |
| the libbacktrace and `execinfo` trace backends | replaced by the [browser trace backend](error-handling.md#trace-backends) |

`titan.h` selects `_setjmp`/`_longjmp` under `LUA_USE_POSIX`, matching
`liblua.a`, and declares both for the Wasm build. It also defaults
`TITAN_COROUTINE_STACK_SIZE` to `(2 * 1024 * 1024)` unless overridden by the
target.

## Source-map extensions, eager loader, and stack survey

### Portable LLVM trace assets

`titan-compiler.browsertrace.build(wasm, image_key, cancel, wasm_name?)`
consumes the optimized Wasm image and the same 32-byte binary key used
by the launcher. It returns `Assets(wasm, map, trace_gzip, capabilities)`.
The optional name is a basename, not a staging path. When supplied, it
sets the source map's `file` and the relative `sourceMappingURL` in the
image. The sources themselves come from DWARF file entries, not the
deployment directory.

The compiler parses final code ranges, function imports and names from
the image. It removes `.debug_*` and prior map URLs, accounting for any
removed sections before `CODE`. A bounded DWARF v4 line program emits
both the developer map and the compact table. It drops tombstones,
backwards sequences, and ambiguous overlapping `--wrap` sequences; an
unambiguous owner ends exactly at its own function's end. Line zero and
end-of-sequence stop attribution. The table joins coincident PCs before
interning basenames: only the last segment at a PC can affect a row.

For offline optimization, `prepare_trace(wasm, cancel, wasm_name?)`
returns the stripped image, an unextended standard map, and the
pre-optimization capabilities. Pass that pair through Binaryen with
`-ism`, `-osm` and `-osu`. Then `build_trace(wasm, map, image_key, cancel,
wasm_name?)` binds the rewritten map to the **final** image. A source
map cannot supply function ranges or bypass the body-size guard. This
path rejects remaining DWARF and keeps the supplied stripped bytes
unchanged. Both paths derive storage (`none`, `vfs`, `sql`), virtual
process and thread capabilities from actual final function imports.
The build uses those flags to select the SDK JavaScript and sidecars.

The compressed asset is one deterministic gzip member. Its fixed-Huffman
DEFLATE stream uses a 32 KiB history and bounded search; the header has
zero modification time and OS byte `0xff`. Both native and browser
compiler hosts write the same bytes without a host compressor. The
older Lua compiler uses Node zlib for this step; both producers supply
the same [uncompressed table format](#the-trace-table).

`spec/compiler/titan/compiler_tests/browsertrace_test.titan`,
`spec/browser/build-trace.lua`, `spec/browser/trace.test.mjs`, and
`spec/browser/trace-adapter.test.mjs` verify the pure-Titan stripped Wasm,
source-map locations, deterministic gzipped `TTRC\1` tables, strict loader, and
bounded symbolizer on Node and Chromium (including the pre-mapped Binaryen
path).

### Source-map extensions and image identity

Before emitting `titan.launcher`, `build/certificates.titan` computes the
path-independent 32-byte SHA-256 `image_key` (`titan.link.3.2`) over the target
pack `build_key`, entry module, link/optimizer flags, linked module catalog,
pack assets, and all linked object bytes. `llvm/launcher.titan` embeds its
64-character lowercase hex string into `titan_browser_trace_identity()`.

After `wasm-ld` links and `wasm-opt` optimizes the image (retaining DWARF
`.debug_*` sections via `--debuginfo`), `src/titan-compiler/browsertrace/`
parses DWARF `.debug_line` against the final stripped `CODE` payload base,
strips every `.debug_*` and any existing `sourceMappingURL` section, appends
the `sourceMappingURL` custom section (`<basename>.wasm.map`), emits the
extended source map `<stem>.wasm.map`, and compresses the binary `TTRC\1`
[trace table](#the-trace-table) into `<stem>.wasm.trace.gz` via
`browsertrace/gzip.titan`:

```json
{
  "x_titan_image": "<64 lowercase hex SHA-256 input identity>",
  "x_titan_function_imports": 3,
  "x_titan_function_ranges": [[100, 120], [124, 165]],
  "x_titan_function_names": [null, null, null, "module_ℳ_f_titan", "module_ℳ_f_titanentry_lua"]
}
```

* `x_titan_image` is the 64-character lowercase hex digest that
  `titan_browser_trace_identity()` returns at run time.
* `x_titan_function_imports` is the exact count of imported functions (excluding
  memory, table, global, and tag imports).
* `x_titan_function_ranges` contains one `[start, end)` pair of zero-based
  absolute module byte offsets for each defined function in code-section order:
  `start` is the first byte after the function body's size LEB (including its
  local-declaration vector) and `end` is `start + body_size`. Row `j`
  (zero-based) describes module function index `imports + j`. Ranges are
  non-empty, strictly ordered, non-overlapping, and contained within the final
  code section.
* `x_titan_function_names` is a dense JSON array of length
  `imports + ranges.length`, indexed by zero-based module function index. Each
  element is the UTF-8 symbol string from final custom `name` section
  subsection 1, or `null` when absent. Source-map `names` are never used as a
  substitute for Wasm function names. The final `.wasm` retains its custom
  `name` section in this milestone for DevTools inspection; runtime
  symbolization reads the same names from the [trace table](#the-trace-table),
  so it works identically when the `name` section is stripped.

### Module and Wasm binding

`create(factory, options, image)` first requires `image` to be the generated
module's binding, `{identity, wasm, directory}` with a 64-digit lowercase
hexadecimal identity, a `.wasm` name, and a base directory URL, and validates
optional `options.wasmModule` (`WebAssembly.Module`) and `options.traceBytes`
(`undefined`, `null`, `Uint8Array`, or `ArrayBuffer`, snapshotting the exact
byte range synchronously without detaching or aliasing) before allocating an
owner, throwing `TypeError` otherwise. `compile(options)` shares the same
locator and image-URL helpers without allocating an owner, Lua state, or VFS,
returning a frozen `{ wasmModule, traceBytes }` bundle (`traceBytes` is a plain
`Uint8Array` or `null`). `BrowserOwner.instantiate` reads the instantiated
Wasm's `titan_browser_trace_identity()` string right after the factory resolves
and checks for Titan channels; a module without that export fails the channel
check (`browser image does not provide Titan channels`). It compares the
string with the identity that the generated module passed to `create`. A
difference throws
`failure('PROTOCOL', 'browser image mismatch: <stem>.mjs belongs to image
<12 hex>, <stem>.wasm is image <12 hex>')`, which poisons the owner before any
entry, whatever `requireTrace` says: a module wrapper generated for another
link is never safe to run. A trace table from another link stays a
degraded-trace condition ([eager trace loader](#eager-trace-loader-and-trace-metadata)).

Only the host sees both identities, so the comparison is loader JavaScript;
Titan code never runs before it.

Publication renames the trace table, the map, the `.wasm`, then the `.mjs`.
The runtime never reads the map, so an interruption can leave only two kinds
of mixed sets:

| Interrupted after | Files | Outcome |
| --- | --- | --- |
| the table or map rename | new table (and map), old `.wasm` and `.mjs` | degraded trace, or the `requireTrace` initialization failure |
| the `.wasm` rename | new table, map and `.wasm`, old `.mjs` | the protocol failure above |

The warm-link check relinks either set.

### The trace table

`browsertrace.rewrite` derives the table inside `<stem>.wasm.trace.gz` from the same validated walk
of the final map's segments that binds the map's extensions, so the runtime
reads a few compact arrays instead of parsing the map. A row starts where the
location of the code inside a defined function body changes: to a `.titan`
source line, or to a gap, which is an unmapped segment or a non-`.titan`
source such as C the optimizer inlined into the body. Each body starts in a
gap, the last of several segments at one offset wins, consecutive equal
locations share one row, rows never cross a body boundary, and segments outside
every body are dropped. A lookup that takes the last row at or before an
offset inside its body therefore sees exactly what the map's segments say
there. A body's declaring basename is that of its first `.titan` row, and the
table lists only the basenames of `.titan` rows, deduplicated (at most 32,767:
`too many Titan source names for the trace table`), so a segment that a later
one at the same offset replaces names nothing. The table also lists every
function name, imports first, empty when the name section has none. The
reader refuses rows that do not ascend and `.titan` rows without a line.

The layout is little-endian, every 4-byte array starts 4-byte aligned, and the
size is exact:

| Offset | Field |
| --- | --- |
| 0 | magic `TTRC` |
| 4 | u32 format version, 1 |
| 8 | the 64-character image identity |
| 72 | u32 function imports `I` |
| 76 | u32 defined bodies `B` |
| 80 | u32 rows `R` |
| 84 | u32 basenames `S` |
| 88 | u32 string bytes `T` |
| 92 | u32 `[B]` body start gaps, each from the previous body's end (the first from 0) |
| | u32 `[B]` body lengths |
| | u32 `[R]` row offset deltas |
| | u32 `[R]` row line deltas modulo 2<sup>32</sup>; a gap row repeats the previous line, so its delta is 0 |
| | u32 `[S + I + B + 1]` string offsets: basenames, then function names |
| | i16 `[R]` row basename index, -1 for a gap |
| | i16 `[B]` body declaring basename index, -1 when the body has no `.titan` location |
| | `T` bytes of UTF-8 strings |

`browsertrace.trace_table(map_bytes)` derives the same table from a final map,
which keeps the `x_titan_*` extensions as the readable form of the same
binding: developer tools ignore them, and tests and tools read function names
and ranges from them. The trace-gate builder makes its `missing_symbols`
variant this way.

Measured historically on Emscripten 6.0.13 images with Node 26.13.1 (current
maps are DWARF-derived). The map loader that the table replaces took 141–157 ms
on hello and 681 ms on the standard-library aggregate:

| Image | Rows | `.wasm.map` brotli bytes | Raw trace bytes / brotli | Read |
| --- | ---: | ---: | ---: | ---: |
| validation trace-gate runtime image | 363,566 | 321,184 | 4,245,930 / 221,340 | 1.6 ms |
| production hello | 401,750 | 397,757 | 4,504,015 / 219,249 | 1.9 ms |
| validation standard-library aggregate | 1,229,731 | 865,996 | 14,300,264 / 640,993 | 6.2 ms |

`browsertrace.rewrite` takes 0.63 s on the trace-gate runtime image and
2.29 s on the standard-library aggregate, of which the same parse and walk
without the table writer take 0.49 s and 1.70 s: the table costs those links
about 0.14 s and 0.6 s.

### Eager trace loader and trace metadata

The factory starts loading the table alongside Wasm. The public snapshot
starts at `created`. Once the factory attaches, it can report `loading`
with a null reason. `context.traceReady` settles after the table reaches
`ready` or `degraded`. The optional path schedules inflation and indexing
on a later turn, so even a cache hit does not hold up instantiation.
`requireTrace: true` waits for the index. Both paths still check the module
and Wasm identities before running C constructors.

`inflateTrace` inspects the first two bytes. Only `1f 8b` triggers
`DecompressionStream('gzip')` in a browser or `node:zlib.gunzipSync` in
Node. HTTP content decoding can already have produced the raw `TTRC`
table. `compile()` waits for its reusable bundle and returns raw bytes;
`create()` also accepts compressed `traceBytes`. The owner sends Workers
[decoded bytes, not a URL](browser-bridge.md#thread-host-binding).

During instantiation, `titan-wasm-factory.mjs` reuses a supplied
`wasmModule` (never calling `locateFile` for `<stem>.wasm`) and `traceBytes`
(distinguishing `undefined`—fetch `<stem>.wasm.trace.gz`—from explicit `null`,
which marks the trace unavailable without calling `locateFile`), or fetches
`<stem>.wasm` and `<stem>.wasm.trace.gz` concurrently through
`owner.options.locateFile(name, owner.image.directory)` (`fetch(path, {credentials: 'same-origin'})` in
browsers, failing with `trace table request failed (<status>)`, and
`fs.promises.readFile` via `process.getBuiltinModule('node:fs')` for local
paths and `file:` URLs in Node; if `locateFile` throws while resolving the
trace file, the error degrades the trace rather than failing initialization)
and passes the promise to `createTrace(views).load(bytesPromise, identity)`.
`readTable(data, identity)` compares against
`readCString(exports.titan_browser_trace_identity())` and checks only what the
bytes could get wrong: the magic and version and the exact size (`invalid trace
table`), the identity (`trace table image does not match`), and every body
bound, row offset and order, basename index, `.titan` row line, and string
offset. It copies a table whose bytes are not 4-byte aligned, decodes the
deltas into absolute `pcs`, `lines`, `starts`, and `ends` arrays, decodes the
basenames, and decodes a function name only when a frame needs it
([Browser trace backend](error-handling.md#browser-trace-backend)). It then
publishes the result on `context.trace`:

```text
{ state: 'ready' | 'degraded', reason: string | null,
  traceBytes: number, loadMilliseconds: number, indexBytes: number }
```

`traceBytes` is the byte length of the inflated table, `loadMilliseconds`
measures the elapsed time (`performance.now()`) from request/read start through
index readiness, and `indexBytes` is the retained table plus the four decoded
arrays (not total JavaScript heap usage; `0` when degraded). When the table is
missing, malformed, or from another link, `state` is `'degraded'`, `reason`
records the failure, and one `console.warn('Titan browser trace: ' + reason)`
is emitted at load time. Embeddings default to permitting degraded mode.
With `requireTrace: true`, `BrowserOwner.initializeEntry` checks the public
trace snapshot after factory readiness, before its first Lua initialization
entry. It saves an ordinary initialization failure with status 1 and message
bytes, but no Titan trace because Lua was never entered. The runner and
Playwright shared page pass `requireTrace: !allowDegradedTrace`; no wrapper
owns another lifecycle or admits a gap between initialization and main.

### WebAssembly stack survey

The stack parser and WebKit renderer follow the engine-specific Wasm stack
formats verified across V8 (Node and Chromium), SpiderMonkey (Firefox), and
JavaScriptCore (WebKit and Safari). The [capture contract](error-handling.md)
follows the JSPI runtime and current-engine tests:

1. **V8 (Node, Chromium, Chrome)** formats frames as
   `    at <module>.<func> (<url>:wasm-function[<N>]:0x<PC>)` when the `name`
   section is present and `    at <url>:wasm-function[<N>]:0x<PC>` when
   stripped (`wasm://wasm/...` in Node, `http://...` in Chromium/Chrome),
   preceded by an `Error: ...` title line. Both carry the decimal function
   index `N` and module-relative hexadecimal byte offset `0xPC`.
2. **SpiderMonkey (Firefox)** formats frames as
   `<name>@<url>:wasm-function[<N>]:0x<PC>` (with an empty `<name>` when
   stripped) and no `Error` title line. After suspension, Firefox appends saved
   asynchronous ancestry starting at cause markers (`async*`, `VoidFunction*`,
   `promise callback*`, `setTimeout handler*`). The parser stops before any
   saved-JavaScript-parent cause boundary rather than retaining saved Wasm
   callers past it.
3. **JavaScriptCore (WebKit and Safari)** formats named frames as
   `<func>@<image>.wasm:wasm-function[<N>]` and stripped or cold frames as
   `<N>@wasm-function[<N>]`, with no `Error` title line and no bytecode offset
   `0xPC` (cold runs may mix both forms in one trace). The bracketed decimal
   function index `[<N>]` resolves through the trace table and `TITAN_NAMES_KEY`
   to the Titan display name and declaring `.titan` basename for no-line
   rendering.
4. **Active-chain order and fibers.** Across all engines, the active Wasm call
   chain is ordered youngest-first. Inside a minicoro fiber, the physical stack
   starts at the exported `titan_mco_entry` → `_mco_main`; the resumer's native
   frames are supplied by the coroutine trace handoff.
5. **Depth limits.** Default `Error.stackTraceLimit` is 10 on V8, 100 on JSC,
   and absent on Firefox; temporarily raising the descriptor captures deeper
   stacks on V8 and WebKit 27.2+, while Firefox's 128-frame synchronous ceiling
   marks truncation.
6. **JS wrapper headroom.** Requesting 640 frames (512 Wasm capacity + 128
   headroom for interleaved JS wrappers) covers normal overhead, and the
   adapter conservatively marks any capture reaching the effective limit as
   truncated.

## Budgets

Linear stack and heap sizes are explicit image/SDK identity inputs:

| Resource | Setting | Ownership |
| --- | --- | --- |
| Main linear C stack | `-Wl,--stack-first -Wl,-z,stack-size=1048576` | the root entry's address-taken locals and Lua/Titan protected-call data |
| Coroutine linear C stack | `-DTITAN_COROUTINE_STACK_SIZE=262144` | one disjoint minicoro allocation; native default remains 2 MiB |
| Linear memory | `-Wl,--initial-heap=15728640 -Wl,--max-memory=2147483648` | initial memory is static data, the main stack and a 15 MiB heap; freed blocks can be reused but the grown Wasm heap never shrinks |
| Engine continuation stacks | JSPI engine-managed | not bounded by the linear C-stack sizes |

Initial memory is the image's memory-section minimum: `wasm-ld` places the
1 MiB main stack first (`--stack-first`) and static data above it, then adds
the 15 MiB `--initial-heap` to that heap base, rounded up to a 64-KiB page.
Using `--initial-heap` rather than a fixed 16 MiB `--initial-memory` ensures
large images (such as the full browser stdlib test suite, whose static data
plus stack exceeds 18 MiB) always link and start with a full 15 MiB heap.

`wasm-opt --stack-check` instruments every stack-pointer write to check against
bounds programmed through `__set_stack_limits`. Each coroutine switch checks
the outgoing context's stack cookie, saves SP and bounds, then programs the
destination bounds before restoring SP. A new coroutine stack receives a
two-word cookie at its low end; the main stack has none because its low bound
is `0` under `--stack-first`. Memory views are never retained across memory
growth.

A leaf function compiled at `O0` can write below the stack pointer without moving
it, and `--stack-check` does not see such a write. Past the end of the main stack
it is a memory fault, because that stack ends at address 0. Past the end of a
coroutine's stack it lands in the heap. `budget.c` therefore aborts when fewer than
16 bytes remain, before it calls a leaf, so both C-stack probes end in
`unreachable` on every engine.

`spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`
measures checked root/coroutine C-stack limits,
engine-stack limits with live Wasm-register canaries across JSPI waits and
transfers, the catchable Lua C-call limit, forced native allocation failure,
and the delivered 2-GiB heap boundary. `budget.c` reads the stack bounds the
factory installed and the live `__stack_pointer` (plus the two words at the low
bound) through the `fixture:budget` import `env.budget_stack_state`
(`fixture-imports.mjs`). The parked canary must remain usable before exhausted
owners are released, and fresh coroutines must work after collection. Native
allocation failures can be ordinary errors; an engine trap or JS allocation
failure poisons the instance instead of pretending that native cleanup or
continuation reuse is safe.

For each boundary row, the harness checks a positive lowest sample and
qualifies its declared, unit-aligned ceiling with the same limit-failure
classifier used for the final result. It then binary-searches to adjacent
units and attributes the final failing sample. Every probe starts a fresh
instance. The `lua-limit`, `create-failure`, and `exhaust` modes run once per
engine, without a search. Two cookie probes follow the seven
rows: `cookie-boundary` (verifying no cookie at the main stack's zero low bound
and an intact coroutine cookie across a switch) and `cookie-overwrite`
(requiring abort status 70 and `Stack overflow! Stack cookie has been
overwritten at 0x…`). The verdict line reads `rows=7 cookie_checks=2`.

## The browser C-call limit

The fork's browser target compiles Lua with `-DLUAI_MAXCCALLS=100`
(`BROWSER_SYSCFLAGS` in the fork's `src/Makefile`); the native, macOS, and
Windows targets read their own `SYSCFLAGS` and keep Lua's default 200. The
user contract is in [Lua's C-call
limit](../language/browser-target.md#luas-c-call-limit).

### What the limit counts

`LUAI_MAXCCALLS` bounds `getCcalls(L)`, the low 16 bits of `L->nCcalls`
(`lstate.h`). Each recursive C construct adds one per level:

* `ccall`, behind `luaD_call` and `luaD_callnoyield`: `pcall`, metamethod
  calls, `string.gsub` and `table.sort` callbacks, `__tostring`, and every
  call from compiled Titan into a Lua function. A Lua function calling a
  compiled Titan function enters it through `luaD_precall` without a count, so
  one interleaved Lua/Titan level costs one count.
* `lua_resume`, which starts a coroutine from its resumer's count (`L->nCcalls
  = getCcalls(from)`), refuses a resume at the limit with `C stack overflow`,
  and then adds one.
* The parser's `enterlevel`, through `luaE_incCstack`.

Exactly at the limit `luaE_checkcstack` raises `C stack overflow`; up to
`LUAI_MAXCCALLS / 10 * 11` it lets the overflow's error handling run, and
beyond that it raises the error-in-error-handling status.
`luaD_checkminstack` reports no room within two counts of the limit; the
collector then postpones pending `__gc` finalizers, and nothing is raised.
Titan's `errorhandler`, which `luaG_errormsg` calls through
`luaD_callnoyield`, takes one count, and closing the trace builder's spilled
`luaL_Buffer` box (`luaL_pushresult` → `lua_closeslot` → `callclosemethod` →
`luaD_callnoyield`) can take another. An error raised two counts below the
limit is therefore replaced by `C stack overflow` while its trace is built: a
mixed recursion that raises at its leaf, starting from the test runner's count
of 2, passes 195 levels and reports `C stack overflow` at 196 when the limit
is 200 (`LUAI_MAXCCALLS - 5` levels).

### How Titan carries the value

The fork's installer derives the record's `lua_defines` from the browser
build's own `-D` flags, sorted and unique, so the record reads
`lua_defines=-DLUAI_MAXCCALLS=100 -DLUA_USE_BROWSER -DLUA_USE_OFF_T
-D_WASI_EMULATED_PROCESS_CLOCKS -Dl_signalT=int` under the
`# Lua 5.5.1 browser build record v2` banner and closed key set.
Titan verifies it when sealing `target.tpk`: `lua_defines` must equal the `-D`
tokens of `cflags` ([verification order](#verification-order), step 3), and
the archive digest must match. `scripts/target_pack.mjs` seals the record's
defines into `target.tpk` so C-FFI queries, C-ABI adapters, and `--c-source`
objects compile against the same limit as `liblua.a`. Titan does not hard-code
the value: the
fork commit that the `lua-5.5.1` gitlink names, recorded as `fork_revision`,
does, and `make lua-browser` rebuilds an installation whose record names
another commit.

### Choosing 100

`LUAI_MAXCCALLS` must be above 10 (otherwise `LUAI_MAXCCALLS / 10 * 11` is 0
and every overflow escalates to error-in-error-handling), at least 20 in
practice so overflow handling and the two reserved finalizer slots stay
usable, within 16 bits, and at most half the lowest measured engine ceiling.

Under the pre-Wasm-EH JavaScript-SJLJ lowering, the lowest measured ceiling
was 204 counts (201 levels) for nested `pcall` and `coroutine.resume` on V8
(Node and Chromium) in validation mode, giving a chosen limit of 100 (~2.04×
headroom, whereas Lua's default 200 left ~1.03× margin). That limit is
retained until recursive Lua/C shapes are requalified across engines and
profiles under Wasm EH and JSPI. The historical per-engine ceiling table is
archived in [retired evidence
records](benchmark-archives.md#retired-evidence-records).

### Engine stack per construct

Each recursive Lua/C construct consumes one `getCcalls` count per level, but
protected calls (`pcall`, `coroutine.resume`) consume roughly 1.7× as much
engine stack per level as plain mixed Lua/Titan recursion because of their
extra `luaD_rawrunprotected` and error-handling frames. Wasm EH eliminates
the JavaScript `invoke_*`/`dynCall_*` SJLJ trampoline that previously drove
per-level stack cost up to ~4.9 KB on Node validation builds. Full historical
per-construct byte slopes and pre-cutover pass experiments are archived in
[retired evidence records](benchmark-archives.md#retired-evidence-records).

### The regression

`spec/fixtures/browser_trace/trace_cases/limits.titan` holds three rows:

* `test_mixed_recursion_headroom` recurses 90 mixed levels, below the 95
  (`LUAI_MAXCCALLS - 5`) that this fixture's accounting leaves room for, and
  must keep at most 91 `mixed_recurse` frames with at most one truncation
  marker.
* `test_mixed_recursion_overflow` and `test_pcall_recursion_overflow` recurse
  toward a bound of 150 (above Lua's limit of 100 and below engine ceilings)
  through `@trace-shape.lua` and `@trace-pcall.lua`. Each must catch
  `C stack overflow` with a real capture and return normally.

The loader still reports a real
engine failure with its `cause` ([Settlement](#the-loader)); the C-call limit only keeps Lua's
recursion from reaching one.

### JSPI and protected calls

Wasm-EH longjmp keeps protected-call frames inside Wasm while a JSPI import
suspends. It does not catch engine traps or change the conservative
`LUAI_MAXCCALLS=100` browser policy.

## Completion and output channels

`titan-wasm-factory.mjs` owns one per-instance `context` and JSPI execution
owner (`context.bridge.backend`) per instantiated WebAssembly module. Import
validation belongs to the loader's `importTable` (`create()` for the object
form, `owner.userImports(context)` for the function form, refusing non-plain
objects and any override under `wasi_snapshot_preview1.*`,
`env.titan_browser_*`, or `env.titan_mco_*`). `instantiate(owner)` merges the
validated user imports with the runtime imports, fetches `.wasm` and
`.wasm.trace.gz` concurrently, checks required exports (`memory`, `_initialize`,
`__stack_pointer`, `__stack_low`, `__stack_high`, `__set_stack_limits`,
`malloc`, `free`, `titan_browser_trace_identity`,
`__indirect_function_table` — refusing a missing required export with
`TITAN_BROWSER_PROTOCOL`), programs the main stack bounds, and resolves the
context before C constructors run. Only `requireTrace: true` waits for the
trace index. The loader then
attaches the context, verifies the Titan channels (including `_initialize`) and
the image identity, and only then calls `exports._initialize()` once, so
constructor output reaches an attached owner and a mismatched image runs no C.

**Completion.** `titan_browser_complete(pointer)` passes the
[completion record](browser-bridge.md#fixed-wasm32-layout) to the loader
owner, which validates its operation identity and kind against the pending
entry and copies its results, message, and raw trace with `HEAPU8.slice`
while C still owns and roots them. This record alone owns application status
and values. The promised export's fulfillment proves engine retirement, not
Titan success: the loader waits for both and never substitutes a promise
value or process exit state.

**Output.** C stdio writes reach `wasi_snapshot_preview1.fd_write`, which
forwards one entry per nonempty iovec for descriptors 1 and 2 to
`owner.output`; the loader copies the bytes before the import returns. Entries
from one call are adjacent; C chunk boundaries are not a contract. C stdin
(`fd_read`) fails with `ENOSYS`, without prompting. No user sink or unrelated
notification runs during an internal coroutine transfer, including a collector
finalizer's cleanup. `safe()` means that the contained C entry has released its
owner. Every sink call starts either from the operation's final flush, after
its whole logical operation retires, or during a drive while the drive is
parked on a relinquish gate ([output, disposal, and
observation](#output-disposal-and-observation)).

### JSPI coroutine contexts

The WebAssembly branch in `minicoro.h` (`#if defined(__wasm__)`) retains
minicoro's SELF/BACK routing, tag comparator, stacked-handler state
transitions, transfer storage, and native unwind protocol. `titan_mco_create`,
`titan_mco_transfer`, and `titan_mco_destroy` are `env` imports, and
`titan_mco_entry` carries `TITAN_WASM_EXPORT`. A context owns one disjoint
linear C stack and a JS record keyed by its allocation address. The record
holds saved SP, base/end bounds, one lifetime promise, a parked gate, and its
BACK identity. Promises do not replace Lua's transfer-uservalue roots.

`titan_mco_transfer` and `titan_mco_destroy` are explicit `WebAssembly.Suspending`
imports. First activation invokes the `WebAssembly.promising`-wrapped
`titan_mco_entry`; subsequent activation resolves the existing gate. Both sides
suspend, preserving the C-visible rule that `mco_resume` returns only when its
selected target yields or finishes. Tagged yield activates the selected
handler's BACK directly; intermediate stacked contexts remain parked. Before
every continuation runs, the factory checks the outgoing context's stack cookie
and saves SP and bounds (skipping cookie reads and writes when `low === 0`, the
main stack), then programs the destination bounds via `__set_stack_limits`
before restoring `__stack_pointer`. A normal retirement rejection restores
the context for unwinding; a terminal rejection must not re-enter the
compromised image. Engine stacks are separate from those linear allocations.
Inside a [synchronous C callback](browser-bridge.md#synchronous-c-callbacks),
or with no promising entry holding the owner, `titan_mco_transfer` and the
suspending path of `titan_mco_destroy` poison instead of switching; destroying
a never-started or finished context does not suspend and stays legal there.

A terminal transfer records its destination without parking the dead stack
or waking its resumer. `_mco_main` returns out of the engine invocation
first; only its lifetime fulfillment activates that destination. Thus a
resumer can immediately destroy a dead coroutine without freeing storage
that an engine activation still touches. Never-started destruction just
removes its record. Raw minicoro destruction of a live parked context rejects
its gate with a private retirement exception and awaits its engine lifetime
before returning to the C allocator. Only then is the C context pointer
cleared. A failed initialization has no context to retire, and repeated
uninitialization or destroy-after-uninit cannot retire one twice.
Titan abandoned-stack cleanup does not use that shortcut: its existing
floor/TRANSFER_UNWIND protocol runs defers, Lua close handlers and error
retirement to terminal completion first.

### The reentry guard

`TitanBrowser.enter(call, id, kind)` is the internal hook for each contained
C entry. It acquires the execution owner before invoking a promised Wasm
export, installs the pending `{id, kind}` record, and keeps the owner through
all internal microtasks, collector cleanup and terminal handoffs. Another
entry while the owner is held rejects with `TITAN_BROWSER_REENTRY`, `browser
instance is active; reentry is not allowed`; a blocked or poisoned owner
rejects with its saved terminal failure or `TITAN_BROWSER_DISPOSED`. No
lifetime counter refuses later entries: the loader's [logical
operations](#logical-operations-and-protected-entries) decide which entries a
public method contains. `titan_browser_entry_allowed(id, kind)` normalizes the
unsigned identity and admits the C preamble once, only for the pending
identity and kind; JSPI continuation wakes do not re-enter that preamble.

Initialization wraps the four promised state-entering exports
(`titan_browser_initialize`, `titan_browser_entry`, `titan_browser_invoke`,
and `titan_browser_close`) and the gate's `titan_browser_gate_guarded` with
`WebAssembly.promising` and this hook inside `titan-wasm-factory.mjs`. The
factory keeps `context.exports` mutable so test harnesses can inject allocation
and release faults at call time; `titan_mco_entry` always rejects outside
reentry. C-only state-neutral exports (`malloc`, `free`, the trace identity,
and the gate observer) remain synchronous, as does the no-switch
wrapper-release export.

`poison(cause)` permanently blocks admission and preserves the first fatal
error. Both halves of the bridge reject their parked gates: the factory owns
the coroutine gates and the loader owns the drive gate. A terminal transfer
or relinquish cannot park another stack. Merely dropping a pending promise
does not retire its JSPI stack, which can keep the entire realm alive.
Rejection unwinds the engine activation without calling C to free or reuse
compromised allocations. A custom suspending import can remain unresolved:
the runtime cannot settle a promise controlled by the embedder.

### The relinquish import

`titan_browser_relinquish(state, mode)` is the suspending import for a
[drive](browser-bridge.md#drive-interface-and-delivery). The factory half
poisons with
`TITAN_BROWSER_PROTOCOL` (`"Titan stack switch outside a promising entry or
inside a synchronous callback"`) when no promising entry holds the execution
owner, when a [synchronous C callback](browser-bridge.md#synchronous-c-callbacks)
runs (it then throws to the callback's caller), or when the main context is
not current (`TitanBrowser.current !== 0`). Otherwise it hands the call to
the loader owner. `titan.browser` has already required the owner's main
thread, an active drive and no delivery in progress, and the loader does not
test those again.

Outside [Window shutdown](#window-shutdown), the loader owner decides in
this order:

1. **Disposal.** Disposal is signalled once: the first relinquish after
   `dispose()` began (or a gate parked when it began) resolves `DISPOSING`
   after one turn.
2. **A turn.** `TURN = 0`, or any wait while an owner item is queued, parks a
   gate and schedules one turn-source macrotask.
3. **Nothing to wait for.** `WAIT = 1` with no loader wake source returns
   `IDLE` as a plain number, so JSPI does not suspend; the terminal
   `titan_mco_transfer` path already relies on that.
4. **A wait.** Any other wait parks a gate until a wake. `WAIT_HELD = 2`
   never returns `IDLE`: `titan.browser` passes it while the state has an
   open `BrowserPin`, a wake source that only Titan knows about.

A gate is created synchronously inside the import, so a wake can never fire
before it exists. Ordinary resumptions come from the turn source with
`DISPOSING` once disposal began and `RESUMED` otherwise.

Outside disposal, every branch that parks a gate also schedules both output
pumps on a microtask, so sinks run once the drive has suspended, never
inside the import, and only while that gate is still parked. A numeric
`IDLE` schedules none, so the coroutine switches of orphan unwinding that
may follow it never meet a sink.

The turn source is `setImmediate` where the host defines it (Node) and
otherwise one `MessageChannel` per instance, created on first use; neither
clamps nested delays the way `setTimeout` does. Its handler is a module-scope
function bound to the owner's detachable turn cell, which disposal clears
before closing the channel. Wakes coalesce into the one scheduled macrotask.
A poisoned owner rejects the parked gate with the saved failure.

## The loader

`titan-browser.mjs` is a compiler/SDK input, not a deployment import. Its
`create(factory, options)` implementation is enclosed in each generated image
by `build/browser.titan` (`Transaction:loader`) beside `titan-wasm-factory.mjs`;
the image exports default `create(options)` and named `compile(options)`. There is no public raw Wasm factory, instance,
memory view, or separate loader entry point outside a caller's `create({ imports })`
factory callback. The source has no Node-specific imports.

`create` validates `env` and builds its `NAME=value` string array once from the
object's own enumerable string-named properties. The owner keeps only that
snapshot in its private options, not the embedding's mutable environment
object. `createWasiImports` exposes that array through
`wasi_snapshot_preview1.environ_sizes_get` and `environ_get`, sizing and
writing UTF-8 bytes into `wasi-libc`'s environment. C `getenv` and Lua
`os.getenv` share that environment; C mutations stay in the instance. `TZ` does
not change host-derived local time.

User `create({ imports })` namespaces are validated for own module/name pairs
(rejecting any `wasi_snapshot_preview1.*`, `env.titan_browser_*`, or
`env.titan_mco_*` entry with `TypeError`) and copied into fresh null-prototype
maps before instantiation.

`BrowserOwner` owns persistent lifecycle and public admission. The frozen
public object exposes `initialize`, `run`, `call`, `callTask`, `notify`,
`drain`, `dispose`, and a read-only frozen trace snapshot. General entry
methods reserve logical
admission synchronously and return promises even for state, reentry, and
disposal errors. Only notification admission and logical release are
synchronous. A call's C buffers use the documented plain alloc/free exports;
current `HEAPU8`/`DataView` objects are derived after allocations, never kept
across memory growth.

Lifecycle is `created → initializing → ready ⇄ active → disposing → disposed`,
with a poisoned terminal state. Initialization creates and initializes Lua
without main and is memoized. Ordinary initializer errors retain their copied
completion for one later failed/status1 run result and never print twice.
Main alone is one-shot. Its defers run at return, but the state and callbacks
remain available until disposal or [Window shutdown](#window-shutdown).

`requireTrace` defaults to false. Its pre-Lua readiness check belongs to the
same memoized initialization and automatic `run` path. A refusal writes
`degraded browser trace: <reason>` and a newline to the stderr queue once and
saves a failed/status1 record with those message bytes and no trace. The first
`run` returns that saved result and consumes main's single attempt; the Module
remains disposable without ever creating Lua. The strict path waits for the
same load as the optional path; it does not fetch again.

### Logical operations and protected entries

The loader holds one logical operation from validation and marshaling through
all contained C entries and stream flush.
`TitanBrowser.enter` owns each promising C entry, including all private JSPI
and collector transfers. Its per-entry `entered` flag resets for the next
contained entry; no lifetime completion counter blocks later entries.

Every promising C entry receives the next nonzero instance-local uint64 BigInt
identity, and so does each item that a drive delivers. The admission import
normalizes Wasm's signed i64 presentation back to unsigned before comparison.
One allocator, `nextOperationId`, hands the identities out and keeps the
final one for close. When the others are used up it throws
`TITAN_BROWSER_STATE` without incrementing the counter. Admission itself does
not test for exhaustion, so a method that allocates no identity still works:
`notify` enqueues, and a `drain()` with nothing to deliver succeeds. A
delivered item takes its identity before its arguments are marshalled.
The pending record has that identity, the expected operation kind, and one
completion slot. The non-suspending completion import validates identity and
kind and copies all result/error/trace data while C owns it. Duplicate,
mismatched, or missing completion poisons the image. The export promise
acknowledges physical context retirement only; its numeric value is never
application status. Neither completion arrival nor an intermediate safe point
reopens public admission. Only a drive's parked relinquish gates start sinks
inside an operation ([drives](#drives-the-call-queue-and-wake-sources)).

Only close is reserved. Disposal's `async` shutdown is an ordinary `invoke`,
and its cleanup drive delivers items with ordinary identities, so no fixed
reservation could guarantee that cleanup completes. After exhaustion,
`retireOwner`'s shutdown attempt fails at allocation without entering Wasm;
close still runs with the reserved identity, and `dispose()` rejects with
that `TITAN_BROWSER_STATE` failure. Reaching that point takes 2^64 - 2
operations.

`invokeTarget` boxes the single decoded result as `{value}` inside `operate` so
that internal operation completion, `this.active` release, and `dispose()`
never await a `Promise` or thenable returned in a `BrowserHandle`. Public
`call` and wrapper `call` unwrap `.then(box => box.value)`, resolving to the
bare value (`null` for `is_nil()`, `BigInt` for `is_integer`, string for
`is_string`, `Uint8Array` for `is_bytes`, and the underlying value for
`is_handle`).

Callable wrappers have module-private WeakMap brands and state/slot/generation
records. `release()` marks the record released and removes it from the
callable table, which invalidates the wrapper for every later use. Then,
unless the instance is disposing or poisoned, it calls the synchronous export
`titan_browser_release_callable`. That call is not an operation: it has no
identity, no completion, and no notification error, and the loader ignores
the status it returns. [Synchronous wrapper
release](browser-bridge.md#synchronous-wrapper-release) describes the Titan
side, including the collector stop and what a refused release leaves behind.

A detached FIFO batch revalidates both its target and every branded argument
before any Wasm allocation. A released target drops the notification. A
released argument is a marshalling failure: a plain notification reports it
through `onNotificationError` without entering Lua, and a request event
becomes the request's failure event ([request
boundary](browser-bridge.md#request-boundary)). State-close notification
invalidates every callable, notification, request, and JS slot charged to that
state, including close-phase slots created without Lua finalizer registration.

`drain()` detaches one FIFO batch of notifications under one logical
admission; queued calls stay behind. Each callback has a unique protected
entry and original error completion; one failure does not suppress later
callbacks. Imports append to the next batch. `requestDrain` is coalesced only
after the whole logical operation, including sinks, retires, and announces
only queued notifications. `drain()` installs no scheduler or fairness
policy.

A host invocation in flight (a binding's synchronous call, a listener's
`subscribe`, a request `cancel` or `unregister`, or a sink call) increments
`inHost`. `admission()` rejects `TITAN_BROWSER_REENTRY` while `inHost > 0`
independently of an active operation, so a reverse entry from such code is
refused even on an idle instance. A general entry starts in a microtask after
the requesting method returns, never synchronously inside it.

### Drives, the call queue and wake sources

A drive is a span of one logical operation (its entry hosts the driver)
between `titan_browser_host_drive_begin` and `titan_browser_host_drive_end`.
The loader records the owner state token from `titan_browser_host_owner`.
`titan.browser` enforces drive ownership and order before reporting each
transition; the loader holds the drive's host gate without repeating those
checks.

- **Admission.** While a drive is active, `call()` and `callTask()` made with
  no host invocation in flight are queued as `{kind: 'call'}` items in the
  owner's FIFO, beside notifications and request events, and wake the driver;
  calls and notifications for another state reject or throw
  `TITAN_BROWSER_REENTRY`. Every other method keeps its admission. After an
  exit, every application method rejects (`notify` throws)
  `TITAN_BROWSER_EXITED`.
- **Delivery.** `host_batch` moves the owner's items present now into the
  current batch. `host_item` revalidates each item as `drain()` does, assigns
  it a fresh identity from the operation counter, marshals its arguments, and
  writes the delivery record. `host_settle` validates that identity and
  copies the completion as `receiveCompletion` does; it reports a
  notification's failure as a callback error, and it settles a plain call's
  promise there and then. `host_item_done` frees the item's allocations and
  unadopted temporaries.
  - *Items that cannot be marshalled.* A call's promise rejects with the
    marshalling error. A request's success event becomes its failure event,
    appended to the live queue. A request's failure event is reported through
    `onNotificationError` and handed to Titan as `UNDELIVERED`, with the
    target identity and nothing else, so that Titan can drop a one-shot's
    holds ([request holds](browser-bridge.md#request-holds)). A plain
    notification is reported and skipped.
  - *When the awaiting code runs.* A queued call's promise settles while the
    drive is still inside its turn. Its continuation runs at the next
    microtask checkpoint, which is never under a Wasm frame but can fall
    between two internal coroutine hops of the same turn. A call made from
    that continuation is queued for a later turn.
  - A call queued too late for the drive's last batch runs at the next safe
    point as an ordinary call.
- **Wake sources.** A waiting relinquish stays parked while the owner has a
  queued item, an open request or listener, an open `BrowserPin`, or an
  already scheduled wake; a JS call that might come later does not count. The
  loader knows all of these except the pins, which `titan.browser` counts and
  reports with the wait itself, as `WAIT_HELD`. In ordinary operation,
  enqueuing an owner item, `dispose()`, and `titan_browser_host_wake`
  schedule the coalesced macrotask that resolves the parked gate
  ([relinquish import](#the-relinquish-import)). `titan.browser` calls `wake` when the
  owner's last pin closes, so the gate resumes with `RESUMED` and the drive's
  next wait finds out whether a wake source remains.
- **Synchronous C callbacks.** A C callback that enters Titan through
  `titan_browser_call_sync` is not an operation and takes no admission.
  `callbackAdmit`, behind `titan_browser_host_callback`, admits it unless the
  instance is closing, exited or poisoned, during a drive or not.
  `callback_state` has already required an open, configured state.
  JavaScript reached from the callback
  gets ordinary admission: a binding the callback's Titan code calls counts
  in `inHost`, so reverse entries there reject `TITAN_BROWSER_REENTRY`, and an
  entry requested anywhere else starts in a microtask after the callback's
  synchronous chain returns.
- **Task-form calls.** `callTask` validates that the callable belongs to the
  owner state and that the owner registered `titan:driver`, then invokes the
  registered spawn callable with `[callable, settleFn, ...args]`, where
  `settleFn` is a loader function passed as a handle. It receives
  `("started", cancel)`, then one of `("succeeded", value)`,
  `("failed", message, trace)` or `("cancelled", reason)`. An `AbortSignal`
  listener, a module-scope function over a detachable cell, queues one
  notification of `cancel` with `String(signal.reason)`; settlement removes
  it and releases the cancel wrapper. On an idle instance the spawn entry
  itself drives, and its failure wins over a stored outcome. During a drive
  the spawn call is queued, and its promise settles in one of three ways:
  - a spawn entry that fails rejects the promise at once;
  - an outcome that arrived before the spawn entry returned settles the
    promise when that entry returns;
  - otherwise the call waits in `openTasks`, and its outcome settles the
    promise when it arrives.

  Plain calls never enter `openTasks`, and a relinquish settles nothing.
- **Exit.** `host_drive_end` with an exit status latches `exited`. `run()`
  then reports `exited` unless its completion failed, and a call or Task-form
  call whose own entry hosted the exiting drive rejects
  `TITAN_BROWSER_EXITED`. Among the calls queued into that drive, those that
  already settled keep their results, including a Task-form call whose Task
  finished before the exit. The rest reject `TITAN_BROWSER_EXITED`: calls
  that the drive never delivered, and Task-form calls whose Tasks had not
  finished.
- **Main failure.** `titan_browser_host_main_failed(state, message, length,
  trace, length)`, the import behind `browser.main_failed`, copies both byte
  ranges onto the active operation's token when that operation is `run` and
  the state is the owner, and ignores the call otherwise. `runResult` then
  resolves, in order: a failed completion as `failed`, the exit latch as
  `exited`, the mark as `failed` with status 1 and the copied message and
  trace, and otherwise `returned`. Every result carries `bytes` and `trace`,
  empty unless failed.
- **Disposal.** `dispose()` settles every unsettled queued call, including
  `openTasks`, with `TITAN_BROWSER_DISPOSED` and drops application notifications.
  A call that already settled keeps its result. With a drive active, or a
  registered `titan:driver` to clean up and no exit, it keeps the owner state's
  request events and lets new owner settlements keep queueing until the cleanup
  drive ends, deferring request cancellation to that point; `newRequest`
  still refuses new host work with `DISPOSED`. A parked drive is woken with
  the one-shot `DISPOSING`. `retireOwner` awaits the active operation; when
  no drive ran since disposal began, it invokes the registered shutdown
  callable under a `dispose` operation that defers its output to the final
  drain. Then it cancels every remaining request, awaits their terminal
  settlement, and runs the close entry as before.
- **Abort.** Poison rejects every unsettled call, including `openTasks`, the
  current batch and the item in delivery, with the saved failure. It rejects
  the drive gate before dropping the drive.

### Host owners and detachable continuations

Potentially throwing bridge imports catch at their own boundary and fill the
shared header's status/message/exact-thrown-handle response. Titan raises only
after normal import return. Trusted adoption, release, and state invalidation
remain nonthrowing. Binding call results marshal by runtime type into
`BrowserValue`; a returned Promise becomes `is_handle(BrowserHandle)` and the
bridge does not handle its rejection on the application's behalf.

Requests declare detachable or guaranteed-terminal retained ownership.
Listeners declare subscription/unregistration and enqueue synchronous events.
Cancellation closes application delivery, but ordinary disposal retains
ownership until actual terminal settlement. [Window shutdown](#window-shutdown)
can detach the local endpoint without settling the underlying host work.
Promise and listener continuations are module-scope functions capturing
only a narrow mailbox cell; detachment clears
the cell's sole link to the live owner. Late and duplicate settlements cannot
enter Lua. Disposal permits retirement, never application callbacks into a
released or closed state.

The request's state-owned slot is reserved before invoking a start or listen
source. An identity-allocation refusal therefore accepts no host work. Setup
failure releases the unreturned unit; an already accepted retained operation
still owns its terminal retirement even if cancellation reports an error. C
output needs no request unit.

The loader keeps no account of the callables that a request holds.
`titan.browser` owns those holds and decides when they drop ([request
holds](browser-bridge.md#request-holds)). The loader's part is to drop a
cancelled request's queued events, including the settlement of a one-shot
that settled before the cancel, and to hand an undeliverable failure event
back to a drive.

Every request has both a success target and a mandatory failure target.
One-shot `start` settlement enqueues one argument (the settled value marshalled
by runtime type, with `undefined` mapped to `is_nil`), `listen` emissions
enqueue each emitted argument by runtime type, and Promise rejection queues the
failure notification with `(is_string(message), is_handle(thrown))`, creating
`thrown`'s state-owned handle only on delivery. A success event that cannot
be marshalled, when it is queued or when it is delivered, queues that same
failure notification instead. `onNotificationError` is not a substitute for
the request's outcome. It receives
`{kind: 'callback' | 'cleanup', operation, error}` for errors that have no
other caller: a callback that raises, a failure event that cannot itself be
marshalled, and secondary cleanup failures. Public operation labels are
`initialize`, `run`, `call`, `callTask`, `drain`, `dispose`, and `notify`;
work-announcement failure uses `requestDrain`.

### Output, disposal, and observation

Each `OutputChannel` has a FIFO of copied C bytes and Titan write/end entries,
with at most one actual sink or end-hook invocation. The output import admits
each copied iovec synchronously and never invokes the sink. SDK output sources
admit an entry with its settlement promise through that same queue. A logical
operation flushes both streams after all its C entries retire; later entries
still run after a throw/rejection. During a drive, each parked relinquish
gate starts a single-runner pump without
awaiting it, so a slow or forever-pending sink never stalls the drive.
One invariant governs every sink
call: `OutputChannel.take`, the only place a chunk leaves the FIFO, gives the
final flush every chunk and gives a pump a chunk only while the drive is
parked on a relinquish gate. A runner whose sink call settles while the drive
is parked takes the next published chunk; one whose call settles while the
drive runs (a turn, an internal coroutine handoff) stops there, and the next
gate starts a runner again. A runner retires in the same step as its last
take, so the next gate either feeds it or starts another. Chunks admitted
after a gate therefore wait for the next gate or the final flush, never
only for a sink call to resolve. The operation's final flush awaits a running
pump, then flushes again and drains everything left, and the pump's failures
join that flush's. A sink call increments `inHost`.
Titan failure remains primary while both deliverable stream flushes are
attempted. An otherwise successful operation returns
its first cleanup failure; every secondary failure is reported once through
the tagged observer. A secondary sink failure during a failed operation stays
pending for disposal, while an unrelated or empty flush does not return it
again. Its observed bit tracks delivery, not consumption, so later disposal
cannot notify the same failure twice.

Titan entries and C entries have different completion owners:

1. A terminal stream rejects an admitted Titan entry with its disposal error;
   a C entry retains the existing `firstFailure` accounting.
2. A C sink failure keeps operation-level reporting and latches the first
   unconsumed error on that stream.
3. After a Titan entry's sink settles, its request rejects with the latched
   C error and clears it, otherwise with its own failure, otherwise resolves.
   Its own failure is never captured for the operation, recorded as
   `firstFailure`, or returned as a cleanup failure.
4. An end entry has no bytes. At the head of the same FIFO it calls the
   embedder's end hook under the same gate, or rejects with
   `TypeError('browser <stream> has no end hook')`. JavaScript owns no
   shutdown or EOF policy.

Disposal closes admission before awaiting any work, rejects queued Titan
entries, and interrupts an in-flight sink through a detachable gate. Its
Titan entry rejects through the normal settlement path, before retirement
waits for retained requests. A discarded queue counts only C bytes for the
existing `firstFailure` rule. The interrupted stream becomes terminal, so it
can never overlap the pending sink. Accepted C work retires, retained host
work settles, and close runs as the last legitimate owner-held promised entry.
The backend's permanent block is installed only after close, or immediately
on poison.
Capture the first failure where the action or sink fails, not
after awaiting both streams. Disposal cannot replace an already captured
failure while interrupting its flush. One shared interruption record is
reported once as cleanup even if both streams are interrupted. Only an
operation not yet failed rejects `DISPOSED`; disposal keeps its own output/error
outcome, including `DISPOSED` for undeliverable interrupted or discarded bytes.

Deliverable C finalizer bytes are moved into JS-only drain records containing
only sinks, copied bytes, failure status, and the notification observer.
No Titan entry reaches them: disposal's interrupt already rejected the queued
ones, and `newRequest` refuses SDK requests once disposal begins.
Their module-scope continuation reports secondary disposal failures without
capturing the owner. `retireOwner` clears Module, backend,
bindings, wrappers, and instance callbacks before its promise fulfills with
those records. A separate module-scope continuation waits for their drains;
an externally retained unresolved disposal promise cannot keep the image
alive through an async method frame.

Engine failure latches poison before `onEngineFailure({kind, cause})`.
Observer throws are contained without replacing the original trap/abort.
Later application methods reject the saved failure and disposal never enters
the broken Module. `trace` exposes only a fresh frozen `{state, reason}`, not
mutable trace internals. Before dropping Module, retirement saves that pure
data snapshot and aborts any pending optional download. Post-disposal
reads retain the last state and reason, even after poison or disposal
during `loading`. Late results cannot replace that snapshot.

### Window shutdown

A suspended JSPI activation can root its entire document. After a real
nonpersisted `pagehide`, another macrotask may never run. The loader therefore
settles its own gates during the event and the resulting microtasks, without
posting a turn. This shutdown path is separate from both ordinary disposal
and engine failure. See the [host contract](../language/browser-target.md#page-unload).

Only the Window that created the instance can trigger this path. The capture
listener requires a trusted `pagehide` with `persisted === false` and the
creating Window as `currentTarget`. The target can be its document rather
than the Window itself. The listener holds the owner weakly, survives
persisted events, and is removed on unload or owner retirement. Poison stops
turn delivery but keeps this listener so unload can still cancel host sources
on external targets. Node and Workers install no such listener. A `beforeunload` handler would also
destroy instances on cancelled navigations and before back/forward cache
restoration.

First close admission, stop the workers, detach the pagehide listener and turn
cell, close both channel ports, and clear the scheduled-turn flag. A pending
macrotask or an earlier `dispose()` must not prevent escalation. The following
table covers the state at the event, including the waits in `retireOwner`:

| Owner at `pagehide` | Action |
| --- | --- |
| Created, not started | No instance resources or listener yet. |
| Initializing, no usable module | Stop startup work and abandon synchronously; do not wait for a fetch or worker reply. |
| Ready or idle, nothing parked | Abandon synchronously: terminate any workers, cancel host work, and release the owner without scheduling async `close`. |
| Active, parked on a drive gate | Abandon synchronously: reject the drive and coroutine gates immediately so all stacks unwind in the single microtask turn without running cooperative cleanup. |
| Wasm on the stack: the drive calls a host function that removes its iframe | Start forced teardown internally and abandon synchronously; the interrupted drive sees `DISPOSED`. |
| Wasm on the stack: a synchronous callback removes its iframe while the drive is parked | Start forced teardown internally and abandon synchronously; the interrupted callback and parked drive both see `DISPOSED`. |
| Wasm on the stack: a synchronous callback nested in the drive's host call removes its iframe | Start forced teardown internally and abandon synchronously; the interrupted callback and drive see `DISPOSED`. |
| Active, no parked drive | Abandon synchronously rather than wait for delivery or start a new drive. |
| Idle, parked coroutine contexts and a registered driver | Abandon synchronously; reject all coroutine gates without entering the driver's shutdown callable. |
| Idle, parked coroutine contexts without a driver | Abandon synchronously; reject all coroutine gates even though there is no drive gate. |
| Disposing, awaiting an active operation, shutdown callable, retained requests, `close`, or worker retirement | Escalate worker termination and abandon synchronously if the hook is still installed; detach local request records and do not issue a second `close`. |
| Exited | Abandon synchronously to terminate any workers, cancel host work, and release the owner without scheduling async `close`. |
| Poisoned | Keep the original failure. Cancel host work, terminate workers, and release the owner without entering `close`; poison already rejected the runtime gates. |
| Disposed, including final JavaScript-only output drains | The listener is already removed. No further action; a drain can outlive the owner. |

The Window listener initiates teardown even if it runs inside a synchronous
callback. An application call to `dispose()` inside that same callback still
rejects with `TITAN_BROWSER_REENTRY`. Once unloading starts, `notify` silently
drops notifications just as it does during ordinary disposal. This allows a
later page handler to finish saving state.

Abandoning synchronously inside `pagehide` avoids relying on follow-up
microtask turns or multi-step async `retireOwner` chains after the event:
WebKit stops scheduling new microtasks for a detached iframe's document as
soon as `frame.remove()` returns, so either a cooperative coroutine transfer
or an async `close` would stall in a removed iframe. Rejecting all runtime
gates during `pagehide` lets every suspended JSPI stack unwind in the first
microtask turn without entering new guest work.

Abandonment blocks the backend and rejects all remaining runtime-owned gates.
It cancels sources, detaches mailboxes, invalidates handles and callable
owners, and drops queues, memory views, and reflection state without awaiting
retained requests. Releasing a local record does not assert that the host
work succeeded. Already running retirement must not close or release the same
resources again. A JavaScript-only drain after owner retirement is neither
force-settled nor guaranteed to finish.

The owner ends in `disposed` with its last frozen trace metadata available.
The loader observes internal rejections and distinguishes intentional
abandonment from a real fault, so it neither emits `unhandledrejection` for
rejected gates nor calls `onEngineFailure` for abandonment. The shared
disposal promise reports interrupted cleanup or possible storage loss
through the [loader error codes](../language/browser-target.md#error-codes-titanbrowsererror).

The browser toolchain implements `longjmp` with a typed Wasm exception.
In the inspected Titan runtime and standard-library image, the
`catch_all_ref` branches rethrow other exceptions with `throw_ref` rather
than running cleanup. Rejecting a gate does not run Titan cleanup as a normal
return would. User-supplied C or C++ objects can have their own cleanup
handlers that run during exception unwinding.

## The runner

`titan-browser-run` is a POSIX shell launcher. It resolves Node before loading
any SDK JavaScript: `TITAN_NODE` names one executable (a bare name is looked
up on `PATH`), otherwise `node` on `PATH`; it resolves the directory
physically and requires a major version of at least 26. Failures exit 75
with empty stdout:

```text
titan-browser-run: Node 26 or newer is required (node not found (TITAN_NODE unset; not on PATH))
titan-browser-run: Node 26 or newer is required (node not executable at "<path>")
titan-browser-run: Node 26 or newer is required ("<path>" reports <found>; expected Node 26 or newer)
```

where `<found>` is `unknown` without a parsable version. It then locates
`titan-browser-run.mjs` beside itself, never relative to the working directory
(`titan-browser-run: harness failure: runner assets are missing`), and execs
it. Native `titanc.exe` runs the same script with `sh.exe` and an argv
vector; it does not interpret the launcher path as a command.
The Windows shell launcher converts backslashes in its own path and in an
explicit `TITAN_NODE` before resolving their directories.

`titan-browser-run.mjs` parses `[--engine node|chromium] [--timeout MS]
[--grace MS] [--chrome PATH] [--cdp pipe|port] [--root DIR]
[--allow-degraded-trace] [--cross-origin-isolated] [--imports FILE]
[--processes FILE] [--bindings FILE]... [--import-map FILE] [--js-test] FILE
[-- ARG...]`. Defaults are Node, the CDP pipe, 30000 ms, and 1500 ms; the
timeout is a positive and the grace a nonnegative safe integer. `--imports
FILE` must name a regular `.mjs` file beneath `--root` (otherwise `--imports
must name a regular .mjs file beneath --root`; `--probe` refuses `--imports`),
whose default export is passed as `create({ imports })` for direct images (and
exposed as `context.imports` to `--js-test` harnesses) on both Node and
Chromium. `--processes FILE` likewise requires a regular `.mjs` file beneath
`--root` (`--processes must name a regular .mjs file beneath --root`; refused
with `--probe`) whose default export is a plain object mapping binary names to
virtual-process entries (`normalizeProcessesManifest` in
`titan-browser-page.mjs`), passed as `create({ processes })` for direct images
and exposed as `context.processes` to `--js-test` harnesses; module specifiers
resolve relative to `FILE` and are contained beneath `--root` (resolving
symlinks and dangling symlinks up to 40 hops on Node and checking the served
URL prefix on Chromium; escaping fails with `process path escapes --root`).
`--bindings FILE` is repeatable and requires a regular `.mjs` or `.js` file
beneath `--root` (refused with `--probe`); `execute()` in
`titan-browser-page.mjs` loads each module and passes the list to
`normalizeBindingsModules(loaded, env.host, { allowAmbient: true })` with a
runner-managed host `{ root, canvas, signal }` (cleaned up in `finally`),
forwarding the merged `bindings` and `reflection` to `create()` for direct
images and exposing them on `context.bindings` / `context.reflection` for
`--js-test`. `--import-map FILE` requires a regular `.json` file beneath
`--root` (refused with `--probe`); `loadImportMap` accepts only a plain JSON
object with a sole `"imports"` key mapping valid bare package specifiers
(`isValidBareSpecifier`, matching `dts/naming.lua`) to relative `.mjs` or `.js`
targets resolving beneath `--root`. On Chromium, the runner injects a
`<script type="importmap">` tag (escaping `<` as `\u003c`) ahead of the page
module script; on Node, `titan-browser-node-worker.mjs` installs a scoped
`node:module` `registerHooks` resolver around `execute()` and deregisters it in
`finally`. File and manifest validation errors for `--imports`, `--processes`,
`--bindings`, and `--import-map` are thrown after `parse()` and exit 75 with
`titan-browser-run: harness failure: <detail>` (without usage). CLI
option-parsing misuse prints `titan-browser-run: <detail>` and the usage to
stderr and exits 2; `--help` prints the usage and `--version` prints
`titan-browser-run: Titan 0.7.3 browser runner (Node 26+)`, both to stderr with
exit 0. `FILE` must be a
regular `.mjs` file beneath the root, which defaults to its directory. Stdout
carries only program bytes; every runner diagnostic goes to stderr. The module
exports `within(root, path)` and `Monitor` and guards its top-level `main()`
with a `realpath(process.argv[1])` check so that importing it from tests or
`spec/browser/playwright-run.mjs` does not run the CLI while direct invocation
(including through a symlink) works normally.

On Windows, Node spawns a native Titan helper for each engine, compiled by
`Makefile.win browser-sdk`. The helper attaches an unnamed, non-breakaway
Job Object atomically at `CreateProcessW` and owns its only handle. It
validates each inherited CRT slot and forwards the stdio table with only the
engine handles in the allowlist, preserving the worker IPC descriptor and
Chromium pipe descriptors 3/4. Two private slots carry the supervisor's
lifetime and the helper's post-drain acknowledgement; neither is inherited
by the engine.
The helper uses `CREATE_NO_WINDOW` for the engine. After launch it closes
its copies of the engine's stdin, stdout and protocol descriptors so their
owner can observe EOF without waiting for the engine to exit. It retains
stderr for its own diagnostics.
The launcher is installed as `bin/titan-browser-job.exe`; its provider is
`lib/titan/0.7/_titan_browser/windows_job.dll`, under a private module
namespace in the normal Windows native provider layout. The helper loads it
from the installed tree, then restores the supervisor's original
`TITAN_PATH_0_7` for the engine.
If Node disappears, the lifetime pipe closes; if the helper disappears,
Windows closes the job handle and kills its members. The runner removes a
Chromium profile only after the helper confirms no processes remain.
This preserves the existing `pipe` default and explicit loopback `port`
without silently switching transports. POSIX uses its existing group and
profile retirement rules.

**Probe.** `--probe` (with an optional `--chrome`) needs no file, SDK, or
browser launch. It prints exactly one LF-terminated JSON object:

```text
{"node":{"path":"<absolute>","version":"v26.x.y","ok":true,"reason":null},
 "chrome":{"path":"<absolute-or-null>","version":"<string-or-null>",
           "ok":<boolean>,"reason":"<string-or-null>"}}
```

Chrome selection is `--chrome`, then `TITAN_CHROME`, then `google-chrome`,
`google-chrome-stable`, `chromium`, `chromium-browser`, and
`chrome-headless-shell` on `PATH`. Windows first looks for `chrome.exe`
and uses the [regular Windows `PATH` search mode](windows-build.md#windows-executable-path-entries).
Chrome is usable when `--version` runs and
prints a recognized Google Chrome (for Testing), Chromium, or Chrome Headless
Shell banner with a four-part version; no fixed major is required. A failure
keeps the path and version found, with a reason such as `headless Chromium not
found; set TITAN_CHROME to a Chrome executable` or `unrecognized
Chrome/Chromium version banner`. A spawn or I/O failure is a harness failure,
never a fabricated capability record. The browser test harnesses
(`spec/browser/runner.test.mjs`, `spec/browser/vfs-durable.test.mjs`) invoke
this probe rather than implementing a second Node or Chrome resolver (`titanc`
itself never invokes Node or Chrome).

**Node engine.** The supervisor spawns a separate qualifying Node worker
(`titan-browser-node-worker.mjs`, run with `--expose-gc`) in its own process
group, with stdout and stderr pipes and a private IPC channel. The worker
imports the image, whose embedded loader is the only loader it uses, writes
the program's bytes to its pipes, and reports completion and failures only
over IPC, never on stdout.
The supervisor owns the wall-clock deadline and the grace period, so a busy
WebAssembly loop cannot prevent a timeout; it never infers success from the
worker's exit, and a worker that exits or disconnects before shutdown is a
harness failure. Output pipes are drained before the runner returns.

For a plain program, the supervisor declares stdout/stderr backings from
its own descriptors, not the worker's pipes: `isTTY` gives `"tty"`, otherwise
`fstat` gives `"file"` for a regular file or `"pipe"` for a FIFO or socket.
Other backings remain undeclared. The page code passes these two options to
`create`. Plain Chromium programs declare no backings; a `--js-test` driver
continues to own all its `create` options. Neither runner engine supplies
stdin, end hooks, or environment options.

**Chromium engine.** The supervisor serves the root under `/root/` and the
read-only SDK directory under `/sdk/` on `127.0.0.1` with an ephemeral port,
correct `.mjs` and `.wasm` types, no caching, and no path traversal or symlink
escape (only `GET` and `HEAD`). It launches the real executable in its own
process group with `--headless=new`, `--disable-gpu`,
`--disable-dev-shm-usage` (keeping shared-memory backing files off
size-limited `/dev/shm` mounts), `--no-first-run`,
`--no-default-browser-check`, the three background-throttling switches, and a
unique `--user-data-dir`, and with real-time timers. The default transport is
`--remote-debugging-pipe` with NUL-delimited CDP JSON written to the child's
fd 3 and read from fd 4; `--cdp port` uses `--remote-debugging-address=127.0.0.1
--remote-debugging-port=0`, reads the endpoint from the profile's
`DevToolsActivePort`, and connects with Node's built-in `WebSocket`. Chromium
creates that file before writing it, so empty or partial content is retried for
up to about one second; content that stays malformed is reported verbatim as a
JSON string. A missing file remains subject to the overall runner timeout.
Both transports use the same CDP commands; there is no npm dependency and no
hidden fallback. The page reports through a `Runtime.addBinding` binding as
base64-encoded JSON, so program bytes cross byte for byte and console text is
never parsed. GC
requests from host tests use `HeapProfiler.collectGarbage`. The runner logs
`Chromium <version>; executable "<path>"; CDP <pipe|port>; pid <pid>; profile
"<path>"` and, after cleanup, `cleanup: profile "<path>" removed`. On an early
Chromium exit or other Chromium harness failure (`Chromium exited before
shutdown`, `CDP pipe closed before shutdown`, `CDP WebSocket closed before
shutdown`), `close()` closes control fds 3 and 4 first and waits up to 1000 ms
for the child's stdio streams to close so that pipe EOF cannot hide the exit
status or final stderr bytes, and `reportFailure()` then logs `Chromium child
status: exit code=<code|null>, signal=<signal|null>` and `Chromium stderr
tail:` followed by the last 8 KiB of trimmed stderr (or `(empty)`). The
sandbox stays on; `TITAN_BROWSER_ROOT_NO_SANDBOX=1` adds `--no-sandbox` only
when the runner runs as root, for root containers such as local `act` runs.

On Linux the launch differs in two ways:

- **`chrome-headless-shell` gets `--disable-features=WebAssemblyTrapHandler`.**
  V8 normally lets an out-of-bounds Wasm access fault and turns the fault into a
  trap. In the headless shell (seen with 156.0.8078.80) that fault kills the page.
  With the feature off, V8 checks bounds in code, and the access traps as it does
  in full Chrome. The runner goes by the resolved file name, because both builds
  print the same version banner. Full Chrome keeps its trap handler. The checks
  cost time: a set of compute kernels took about 1.2 times as long on average, and
  up to 1.5 times. Use full Chrome to measure speed.
- **On Linux, Chromium starts with a soft core-file limit of 0 and an empty
  `coredump_filter`.** Chromium reports a crashed page only once its core dump is
  written. With `systemd-coredump`, the dump of a sandboxed page took 20 seconds or
  more, so the runner timed out instead of reporting the crash. The limit stops core
  files, but Linux ignores it when `core_pattern` names a handler. Fedora passes the
  limit on to `systemd-coredump`; Ubuntu 24.04 passes "unlimited". The empty filter
  leaves all memory out of the dump, so any handler finishes at once and the crash is
  reported in under a second.

**Status mapping.** A monitor classifies the run:

| Event | Exit | Diagnostic |
| --- | ---: | --- |
| Titan completion | `status & 255` | none (a host test's failure prints `JS test failed: <reason>`) |
| Abort before completion | 70 | `abort: <reason>` |
| Trap before completion | 71 | `trap: <reason>` |
| Wall-clock deadline | 72 | `timed out after <ms> ms` |
| Trap or abort during grace | 73 | `late engine failure: <reason> (<category>)` |
| Unhandled rejection, before completion or during grace | 74 | `unhandled rejection: <reason>` |
| Harness, protocol, or launch failure | 75 | `harness failure: <reason>` |
| Contained sink failure | 76 | `sink failure: <reason>` |

Every diagnostic starts with `titan-browser-run: `. The loader keeps the full
signed status; only the CLI masks it. Grace starts at the actual completion
control, which the page sends after the run settled and the instance was
disposed, never at console output, and a later trap or abort overrides the
completed result. Classification follows the evidence chain: a tagged original
trap (`TITAN_BROWSER_TRAP` anywhere in the `cause` chain) or an observed engine
trap (reported through `onEngineFailure` as `{type: "trap", reason}`) is a trap
even when an abort follows or precedes it; both observed traps and observed
aborts are recorded while a catching harness finishes (bounded by `--timeout`),
reporting 71 for a trap, 70 for an abort alone, or 73 for a late observation
after completion. An observed abort without a trap makes the run an abort,
including the factory's subsequent `RuntimeError`; and a bare `RuntimeError`
without abort evidence is a trap. Malformed, duplicate, or unknown controls, a
premature engine exit, a crashed page target, a missing or invalid image, and
an interrupted runner (`SIGINT`, `SIGTERM`) are harness failures. Timers longer
than Node's 32-bit limit are armed in bounded slices against a monotonic
deadline.

**Public image observation, trace readiness, and terminal cleanup.** Each
image's public default creator is wrapped once (`observeImage`, one cached
wrapper per imported creator, so repeated `image()` calls return the same
identity). No wrapper exposes the private Wasm factory or Module. The wrapper
passes `requireTrace: !allowDegradedTrace` to that public creator; the existing
owner checks readiness after the map/factory barrier and before entering Lua.
The runner observes an ordinary initialization failure and lets `run()` return
its saved failed/status1 result. `--js-test` images receive the same option;
there is no post-initialize facade or second admission state. A permitted
degraded embedding continues with the Lua-only marker, while a strict
pre-Lua failure has no invented Titan trace. Transport fixtures are not
compiler-built images and supply their own test-only creator.

The wrapper calls the supplied `onEngineFailure` observer and forwards abort
and trap observations in `finally`, after the loader has latched poison.
Handled completion-protocol errors remain local to their poisoned instance;
their observer still runs and later application methods reject the saved
failure. An uncaught operation rejection follows the normal harness-failure
path (75); an unhandled Promise rejection still follows the unhandled policy
(74). An abort or trap observation is evidence, not shutdown: before
completion the monitor records the reason and waits for the execution path's
terminal failure, which the page sends only after `dispose()` returns. A
deadline still yields 72 if disposal never finishes. Observations after
completion are late engine failures (73), and a later completion, including a
fulfilled host test, cannot erase an observed abort or trap.

**Process cleanup.** Cleanup runs in `finally` on every path, including spawn,
connect, and deadline failures. For Node, the runner asks the worker to shut
down and waits up to 500 ms. For Chromium, it sends `Browser.close` (bounded
to 500 ms) and waits up to 1500 ms for the leader to exit. Then each engine
retires its whole process group independently of whether the leader exited:
`SIGTERM` to the group, up to 500 ms, `SIGKILL` to the group, up to 1500 ms
(`owned process group <pid> survived SIGKILL`), then up to 1000 ms for the
leader (`engine leader <pid> did not exit`). A descendant can keep the group
alive without the leader or a profile argument, so leader exit never permits
skipping that escalation. For Chromium, the runner then scans `ps` for
processes whose arguments contain this run's exact `--user-data-dir`, sends
`SIGTERM` and then `SIGKILL` to those only (`Chromium profile processes
survived cleanup`), closes the CDP transport and the HTTP server, and removes
the profile directory. It never kills by executable name and never relies on
killing a launcher wrapper, which can leave a sandboxed browser running. A
cleanup failure becomes `harness failure: cleanup failed: <reason>` with exit
75, or only that diagnostic when another failure already owns the status.

**Host tests.** With `--js-test`, `FILE` is a JavaScript module exporting
`async run(context)`. The runner passes this shallow-frozen private context,
which is not a public bridge:

```javascript
{
  engine: "node" | "chromium", args: Object.freeze([...argsAfterDashDash]),
  image: async relativeMjs => ({create, locateFile}), // frozen, cached per path
  bytes: async relativeFile => Uint8Array,       // fresh owned bytes
  stdout: chunk => undefined, stderr: chunk => undefined, // raw runner sinks
  assert: (condition, message = "assertion failed") => undefined,
  equalBytes: (actual, expected, message = "byte mismatch") => undefined,
  tick: async () => undefined,                   // one macrotask boundary
  gc: async () => undefined                      // Node global.gc or CDP collection
}
```

Paths are slash-separated and relative to `--root`, never to the working
directory or the test file; absolute and escaping paths are rejected.
`image` returns the same observed public creator for the same path, which
supplies `requireTrace: !allowDegradedTrace` and the runner's engine-failure
observer, and maps `locateFile` to the sibling Wasm and map, including names
with literal `#` or `?`. The context has no separate loader entry point.
`gc` fails rather than pretending to collect. A fulfilled `undefined` is
host-test success (status 0), a thrown non-loader error is host-test failure
(status 1), a loader error keeps its category, and any other return value is a
harness failure.

**Playwright supervisor (`spec/browser/playwright-run.mjs`).** To run the same
portable `run(context)` host tests (or a standalone Titan image with `--image`)
across Playwright-managed `chromium`, `firefox`, and `webkit`
(`playwright@1.64.1`), `spec/browser/playwright-run.mjs` parses `--engine
chromium|firefox|webkit [--root DIR] [--sdk DIR] [--timeout MS] [--grace MS]
[--persistent-context DIR] [--allow-degraded-trace] [--image] FILE [-- ARG...]` (defaults: `timeout`
300000 ms, `grace` 1500 ms, `sdk` `<repo>/titan-runtime/browser/`), loads
`playwright` from `TITAN_PLAYWRIGHT_ROOT` and managed browsers from
`PLAYWRIGHT_BROWSERS_PATH`, and reuses `titan-browser-page.mjs`, the exported
`within` and `Monitor` from `titan-browser-run.mjs`, the loopback `/root/` and
`/sdk/` HTTP server, `page.exposeBinding('__titanRunner', ...)` (with
`page.requestGC()` for host-test collections), and bounded `browserServer`
retirement (`browserServer.close()`, escalating to `browserServer.kill()`). Its
own diagnostics start with `titan-playwright-run: `, while the shared `Monitor`
keeps the runner's `titan-browser-run: ` prefix; its unit suite is
`spec/browser/playwright-runner.test.mjs`. `--persistent-context DIR` launches
a persistent context with that profile directory instead of a browser
server; the directory must resolve beneath `--root`, and the caller owns and
removes it. It is repository test
infrastructure, not an installed SDK binary.

## The executing protocol runner

In Titan 0.7.0, `titanc` validates browser library archives structurally via
`objects.check_provider` without invoking Node during compilation or
publication. Live browser execution and protocol checks run in the repository
test suites (`scripts/check_browser_target.mjs`, `scripts/check_runtime_views.mjs`,
`spec/browser/trace.test.mjs`, `spec/browser/trace-adapter.test.mjs`, and
`titan-browser-run` / Playwright suites) under Node 26+ JSPI and Chromium.

**Archive-only consumers.** A consumer resolves a browser library from its
archive alone: `resolver/providers.titan` reads the archive's embedded `TTMD`
metadata, and the image links the archive directly into the Wasm reactor.

## The entry gate decision

JSPI supplies promise-based engine continuation switching, not a scheduler.
One instance owner spans a logical entry, including GC and cleanup. An
internal microtask transfer is not permission to admit an unrelated entry,
drain notifications or call a user sink. The coroutine's linear-stack size
still comes from the target descriptor, and application status still comes
only from Titan completion.

The authored entry-gate fixtures exercise parked mixed Lua/Titan/C frames,
tagged transfers, collection, post-resumption catch/defer, independent
instances and state close through production images. Direct general Module
exports return promises and reject reentry without touching C state. The
state-neutral observer stays callable. Timer/RAF responsiveness measures an
admitted entry containing real external waits; it does not turn internal
coroutine transfers into browser-turn scheduler checkpoints.

Bridge notifications and drives follow this rule. Notifications run under a
logical operation, and a drive keeps its entry's logical owner across
relinquish points: the loader delivers queued calls and notifications through
`deliver` inside the drive ([drives, the call queue and wake
sources](#drives-the-call-queue-and-wake-sources)) and never admits an entry
because no Wasm frame is live.

`entry_lifetimes.titan` and its test-owned C guard keep an independent Lua
state across three distinct promised C-entry lifetimes: park ordinary and
STACKED chains, resume them, then run allocation-triggered abandoned cleanup
and close the state. The JS fixture interleaves two instances and checks
entry ownership and sink fencing on every private hop. This exercises the
backend lifetime boundary without adding a repeatable public bridge API.


## Baseline

Release measurements are built and collected through
`spec/browser/build-records.lua` and `spec/fixtures/browser_records/collect.mjs`
(not a performance gate) using the ABI 3 JSPI backend with separate output
trees.

Durable structural observations from the baseline images: `.titan.meta`,
`.titan.source`, and `.titan.cprobe` are absent from linked `.wasm` binaries
(`wasm-ld --gc-sections` drops the unreferenced external metadata definitions;
probe payloads never reach an image), and linked Titan images never import
`dlopen`, `dlsym`, `dlerror`, or native backtrace symbols. The retired
pre-JSPI Asyncify benchmark tables live at the permalink in [retired evidence
records](benchmark-archives.md#retired-evidence-records); current JSPI
release-profile measurements are collected under [Records](#records).

## Records

The release profile's records are measurements, not gates; nothing fails on
their values. Two harnesses take them:

* `spec/fixtures/browser_delivery/hosted.mjs --records FILE`, in the
  `production` Playwright cells, one per engine, loads the complete
  application's page five times. It records startup (the first output, the
  WebAssembly instantiation, and the Wasm and trace fetches) and scheduler
  responsiveness: the frames the page draws during the Task phase, their
  largest gap, and the delay of clicks made meanwhile
  ([documentation checks](#documentation-checks)).
* `spec/fixtures/browser_records/collect.mjs`, in the `browser-packaging`
  job, measures the clean checkout's installation (the default `production`
  profile) under Node and in Playwright Chromium:
  * the sizes of the complete application's `app.wasm`, `app.mjs`,
    `app.wasm.trace.gz` and `app.wasm.map`: raw, gzip level 9 and brotli quality
    11, with Node's `zlib`;
  * startup under Node, in five fresh instances: from `create()` until
    `initialize()` resolves, for the application and for `records.mjs`, and
    until `records.mjs` first writes output;
  * memory: `records.mjs memory` prints the WebAssembly memory size
    (`__builtin_wasm_memory_size(0) * 65536`, which never shrinks, so its last
    value is the peak) and the usable bytes handed out by the allocator
    (`records_heap_used()` in `records_heap.c`, linked with
    `-Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc,--wrap=free` using
    `malloc_usable_size`). It prints them at start; after a warm-up batch of
    256 Tasks has finished and two collections; after each batch of 256 Tasks
    parked on channels of their
    own, until creating a Task fails; and after the parked Tasks finish and
    two collections. The bytes per Task come from the parked batches. A run
    that completes must have stopped at Titan's own `could not create
    coroutine: Out of memory`. An engine that fails first (status 70, 71 or
    75), as a [fatal engine allocation
    failure](../language/browser-target.md#limits) does, is recorded as that
    engine's limit with the last parked count;
  * recursion: the deepest depth that passes for plain recursion in `main`
    and in a new coroutine (`stack.mjs`, which imports neither `async` nor
    `io`, so `main` is not a Task and runs on the main stack), in `main`'s
    Task, and in `main`'s Task with a `timer.sleep(0)` at the deepest call
    (`records.mjs`). Every probe runs in a fresh engine. The depth doubles
    from 1000 until a run fails, then a bisection narrows it to within 1%.
    The failure is recorded by kind from the runner's status: the engine's
    call stack (75 with a call-stack message), an abort (70), a trap (71),
    or a Titan error (1). Any other status fails the step.

Recursion depth is engine-specific, so the `production` Firefox and WebKit
Playwright cells run the collector too, with `--engines` set to their engine
and `--measure memory,recursion`; together the jobs record memory and recursion
on all four engines.

`spec/browser/build-records.lua` builds `records.titan` and `stack.titan` from
`spec/fixtures/browser_records/` with the installation's `titanc`, under the
profile that its browser SDK recorded whatever `TITAN_BUILD_PROFILE` the
environment holds, and checks both images' imports against the `entry` class.
The collector runs Node images
through the SDK's `titan-browser-run` and the other engines through
`spec/browser/playwright-run.mjs`, and writes its JSON file with a Markdown
table beside it: `out/browser-records/packaging.json` in `browser-packaging`
and `records-<engine>.json` in the Playwright cells, where the hosted test
writes `playwright-<engine>.json`. Both jobs upload `out/browser-records/` as
`browser-records-*` artifacts.

## Host processes

The compiler process never loads a Wasm image or a browser archive. The
subprocesses of a browser invocation are `uname`, once during platform
initialization; `wasi-sdk` `clang` compile-only and preprocessing commands
(`-c`, `-E`, `-fsyntax-only`); the one `clang --version` and `wasm-opt --version`
queries; the archive tools' deterministic capability probes (which capture and
discard tool stderr/stdout) and `llvm-ar`/`llvm-ranlib` archive operations; the
compiler's own worker frontends; `clang` final links and `wasm-opt` passes for
images and protocol probes; and the runner, for `--probe` and for running a
protocol probe under Node. The native fresh-process provider validation, the
archive-backed native validation image, `_loadlib`, and the native runtime
build are never entered.

## Windows and other hosts

The driver admits `browser` on Linux, macOS, and Windows. A native host with
no OS label still receives `browser builds are supported from Linux, macOS
and Windows hosts (host is native)`. Browser compilation on Windows uses MSYS2
CLANG64 and the fork's browser Lua; `make install-browser` in the Lua
submodule works there with the pinned `wasi-sdk` 34 and Binaryen
`version_134.a`. The compiler does not enable native cross-compilation.

`Makefile.win` shares browser Lua/SDK staging, validation, and manifest
publication with `Makefile`. Its native runner helper and provider use the
ordinary Windows executable/DLL layout outside the browser asset directory.
The Wasm profile and verified SDK rules are the same on all three hosts;
Windows browser build and runner commands are supported from MSYS2 CLANG64.
Node timers on Windows follow the host timer granularity.

## Documentation checks

The browser chapter's opening and its complete application are executable.
`scripts/doc_check.lua` runs the fenced blocks that an HTML comment marker
(invisible in rendered Markdown) selects: `file=PATH` writes the block to a
workspace path, `run` and `setup=checkout` run an `sh` block, and
`expect=LABEL` records text for the caller to compare. Unmarked blocks,
including the long-running serve commands, never run, and a marker spelled
inside an unmarked block is text. An unknown or malformed marker, a marker
without a following fence, a `run` block that is not `sh`, and a file path
that is absolute or leaves the workspace are errors.

All marked blocks of the given documents become one `set -eu` script, so a
`cd` or `export` carries over to later blocks, and each document starts in
the workspace. File blocks become quoted heredocs that write the bytes as
shown. Command blocks get a fixed list of exact substitutions, each logged
when it applies: the documented clone command becomes `git -c
protocol.file.allow=always clone --recurse-submodules <checkout> titan` in the
`setup=checkout` block (Git 2.38 and newer refuse local submodule clones
otherwise), the documented `PREFIX` value becomes the job's prefix,
`/path/to/titan` becomes the source checkout, and `npm install --save-dev vite`
becomes a link to the pinned Vite installation. A command that needs a
substitution whose value was not given, a value that no block needs, and a
checkout block without the documented clone command are errors, so the check
fails when the chapter drifts from it. `section(text, heading)` keeps one
`##` section of a document, ending at the next `##` heading outside a fence,
and blanks the other lines, so a caller can check one section and its
diagnostics keep the document's line numbers.
`spec/compiler/titan/compiler_tests/doc_check_test.native.titan` tests the
grammar, section selection, the substitutions and the shell's persistence, runs
a clean checkout of a scratch Git repository, and plans the installation and
browser chapters as the clean-checkout job runs them.

`--clean-checkout` is the mode of the [`browser-packaging`
job](continuous-integration.md#browser-packaging-job). It takes a workspace
that must not exist yet and the checkout to clone, both absolute paths. The
checkout block clones that commit into `WORKSPACE/titan`, and the documented
`PREFIX` becomes `WORKSPACE/prefix`. After the document that holds the
checkout block, the script moves the clone to `WORKSPACE/titan-moved`, which
`/path/to/titan` names from then on, so the later documents run against an
installation whose source tree has moved: nothing installed may still point
into it. The shell starts without the variables that select a Titan
installation, profile or build mode, or Lua's module paths
(`doc_check.clean_variables`: `PREFIX`, `ROCKS_TREE`, `TITAN_ROOT`,
`TITAN_BUILD_PROFILE`, `OPENSSL_MODE`, `LUA_PATH`, and the like), so a job's
own settings, including those a workflow sets for all its jobs,
cannot stand in for a documented command. The script needs only Lua 5.4 or
newer, so a job can run it with its distribution's Lua before the clone has
built its own.

`scripts/check_browser_docs.lua` runs the opening section ("A first web
page") in a workspace with the installation's `bin` on `PATH` and no Titan
overrides (`TITAN_ROOT`, `TITAN_PATH_0_7`, `TITAN_TARGET`, and the extra-flag
variables are unset), as a reader's shell would be. It checks the `hello`
image's imports against the `entry` class, then
`spec/fixtures/browser_docs/docs.mjs` imports the image
in plain Node (ready and frozen trace, the documented output), and loads
`site/`, `site-assets/` (`locateFile`) and `vite-app/dist/` in Chromium, each
served by the documented `http-dev-server` on the first free port from 28500.
Every page must show the `expect=page` text; every response must be 200; the
Wasm must arrive once as `application/wasm`, the module as `text/javascript`
and the trace table once; nothing from the SDK is served; and Vite must emit
hashed `.wasm` and `.trace.gz` assets and no unhashed one. A copy of `site/`
without `hello.wasm.trace.gz` must end in `(failed, status 1)`, which shows that
the page's `requireTrace: true` would catch a deployment that drops the
table.

`doc/language/http-dev-server.titan` is a single-file native program on
`titan.http`. Its `Site` record holds the folder's canonical path. A request
path is split on `/` and each segment percent-decoded before it is checked,
so `%2e%2e`, an encoded `/` (`%2F`), a backslash and NUL are refused with 403
whatever their spelling. `Site:lookup` then checks that the path's canonical
form (`fs.realpath`) is the folder or lies below it before anything else,
including the redirect of a folder path without a trailing `/`, so a symbolic
link that leads outside is refused with 403 whether it names a file or a
folder. The redirect's location starts at the path's first name, so `//docs`
cannot become a protocol-relative `//docs/`. `fs.stat` returns nil only for a
missing file; lookup errors that mean no file is there (`ENOTDIR`, `ELOOP`,
`ENAMETOOLONG`) answer 404 and permission errors (`EACCES`, `EPERM`) 403, so
these requests get a response rather than ending their connection Task with
an error. A response to `HEAD` sets `Content-Length` and writes no body, as
`titan.http` requires. The native owner
`spec/fixtures/browser_docs/http_dev_server_test.titan` imports the server's
source (`import "http-dev-server.titan"`), serves a scratch folder on a
loopback port in its own Task, and checks content types, `HEAD`, methods,
directories, traversal, symbolic links and lookup errors through the public
HTTP client, plus `main`'s usage and busy-port statuses. Its unreadable-folder
case has nothing to check when the superuser runs it. The docs spec copies the
two files into one source tree and builds them with `--test`, so the
standard-library test tree never resolves modules from the manual.

The "A complete application" section documents `doc/language/browser-app/`:
`app.titan`, its page `index.html`, and `greeting.txt`.
`spec/browser/build-delivery.lua OUTPUT` runs that section's commands with
`doc_check` in the reader's shell: the installation's `bin` on `PATH`,
`PREFIX` naming it, `TITAN_BUILD_PROFILE` set to the profile that its browser
SDK recorded, and no Titan overrides. It builds the documented
`http-dev-server` natively under the same profile, checks the image's imports
against the `entry` class, and writes `delivery.json` with the profile and the
section's `expect=app` and `expect=app-errors` texts. With
`--built WORKSPACE`, it builds and runs nothing: the clean-checkout job has
already run the whole chapter there, so it checks the imports of the first
page's `out/hello.mjs` and of the application, then writes the same
`delivery.json` and copies the Node run's modules.
`spec/fixtures/browser_delivery/hosted.mjs` serves `browser-app/site` with
that server and loads the page in one Playwright engine, in a fresh context
with service workers blocked. The page's output element must hold the
`expect=app` text; its error element must start with the `expect=app-errors`
lines (the Titan frames without lines on WebKit) and continue only with
frames from `async.titan`, `coroutine.titan` and `runtime.browser.titan`
(`expectations.mjs`). The program's own frames are exact in both profiles:
no function on that call chain is inlined. The page must request exactly `/`,
`app.mjs`, `app.wasm`, `app.wasm.trace.gz`, `titan-protobuf.mjs` and
`greeting.txt`, each once and answered with 200, open no WebSocket, and
complete each fetched file in its own Resource Timing; Chromium reports a
fetch whose body is read through a stream reader, as `http.get` reads, as
`net::ERR_ABORTED` to Playwright even after the body completed, so only a
failure before the response counts. The trace table's `responseEnd` must
precede the first output, no resource may start once the caught error is
shown, and the page must draw at least one frame while the Tasks wait. An
init script, not the page, measures: the first output, the WebAssembly
instantiation, the Wasm and trace fetches, animation frames during the Task
phase, and the delay of clicks made then. With `--records FILE` the
test loads the page four more times and writes their medians and maxima;
the numbers never fail the test. `dod.test.mjs`, copied into the output with
`expectations.mjs`, runs the image under `titan-browser-run --engine node
--js-test` with the page's two bindings and the same server, and checks the
same texts.

## Offline `.d.ts` binding generator

User-facing CLI, annotation, and composition reference:
[Generating typed bindings from `.d.ts`](../language/browser-target.md#generating-typed-bindings-from-dts);
in-browser compiler integration: [Browser playground bundle](playground-bundle.md).

`titan-compiler/dts.lua` and the seven submodules under `titan-compiler/dts/` (`lexer.lua`, `parser.lua`, `jsdoc.lua`,
`naming.lua`, `lower.lua`, `emit_titan.lua`, `emit_js.lua`) form a decoupled,
pure-Lua compiler pipeline with zero host I/O. `dtsBundle` in
`scripts/dts_gen.mjs` joins them into one text, and `tools/dts_bundle.titan` runs
that text with the private LPegLabel engine as its only library beyond Lua's own.
Two programs do so: the playground's `titanc.wasm`
(`tools/playground_dts.browser.titan`), and `titan-dts-gen`
(`tools/dts_gen.titan`), which carries the text inside. `titan-dts-gen` is
static on Unix. On Windows, `titan-dts-gen.exe` is `tools/titanc_start.c` and
starts `titan-dts-gen-driver.exe`, which loads the installed `titan.dll`.

The language server calls the generator from its own Lua state, so the rock also
installs the same text as the Lua module `titan-compiler.dts`
(`share/lua/5.5/titan-compiler/dts.lua`). It keeps its globals to itself. It needs
Lua and the C module `titan_dts_lpeglabel` (`tools/dts_lpeglabel.c`), the vendored
LPegLabel with other registry names than in `titan.peg`: opening an engine resets
the stack limit and the pattern metatable under its names. Its callers use
`MAX_FILE_BYTES`, `MAX_PROJECT_BYTES`, `GENERATOR_TITAN_SENTINEL`,
`GENERATOR_JS_SENTINEL`, `output_paths_for`, `plan_project`, and `compile_project`.

### Linear-time and browser-Lua-safe invariants

Because `titanc.wasm` runs under browser Lua's `LUAI_MAXCCALLS = 100` ceiling
and processes untrusted `.d.ts` inputs, every stage enforces explicit budgets
and avoids quadratic backtracking:

- **Hard compiler budgets (`dts.lua` / `dts/lexer.lua` / `dts/lower.lua`):**
  `MAX_PROJECT_BYTES = 4 MiB`, `MAX_FILE_BYTES = 4 MiB`,
  `MAX_TOKENS = 500,000`, `MAX_AST_NODES = 250,000`, `MAX_DIAGNOSTICS = 64`,
  `MAX_NESTING_DEPTH = 64`, `MAX_INHERITANCE_DEPTH = 32`,
  `MAX_FLATTENED_MEMBERS_PER_TYPE = 2,048`, `MAX_TOTAL_EMITTED_DECLS = 16,384`,
  and `MAX_OUTPUT_BYTES = 8 MiB`.
- **Single-pass LPegLabel lexer (`dts/lexer.lua`):** Tokenizes with zero `Cmt`
  callbacks, zero Lua function captures inside `lpeg.match`, and zero recursive
  `V(...)` rules (avoiding recursive C/LPeg stack growth under browser Lua's
  `LUAI_MAXCCALLS = 100` ceiling). Tracks `(line, col)` inline in O(1) per
  token and precomputes an O(M) bracket-match table (`match_close`) in one pass.
- **Zero-backtracking parser (`dts/parser.lua`):** Advances monotonically over
  the flat token array, resolves `(...)` vs `(...) => R` in O(1) through
  `match_close[i]`, disambiguates object literals vs mapped types with 5-token
  O(1) lookahead, and parses unions (`|`), intersections (`&`), and postfix
  types iteratively within `MAX_NESTING_DEPTH = 64`.
- **JSDoc and naming (`dts/jsdoc.lua`, `dts/naming.lua`):** Single-pass linear
  scans (no backtracking `gsub`). `jsdoc.KNOWN_TITAN_TAGS` pins the 18 valid
  `@titan-*` directives and diagnoses unknown `@titan-*` tags immediately.
  `naming.to_snake_case` converts ASCII `camelCase` in O(L) bytes,
  `naming.is_valid_bare_specifier` enforces bare package specifiers, and the
  `Scope` collision tracker pre-reserves synthesized wrapper methods
  (`from_handle`, `borrow_handle`, `raw_handle`, `is_owned`, `close`) while
  citing both source locations on any collision.
- **Semantic lowering (`dts/lower.lua`):** Resolves cross-file ambient
  declarations, inheritance (`MAX_INHERITANCE_DEPTH = 32`), type aliases
  (`resolve_type_alias` with cycle detection and context-keyed memoization),
  and options records (`lower_options_symbol` enforcing `MAX_OPTIONS_DEPTH = 2`,
  `MAX_OPTIONS_PAIRS = 64`, `MAX_OPTIONS_KEY_BYTES = 256`) iteratively without
  unbounded recursion or outer-depth cache poisoning. `string_literal_union`
  payloads (`values` + canonical `values_key`) are immutable shared arrays
  copied in O(1) by `copy_type_ir` across alias chains. Callback transport
  validation (`validate_callback_param_transport`) runs at each use site so
  cached alias IR stays transport-agnostic and errors attribute to the calling
  declaration.
- **Streaming budgeted emitters (`dts.new_output_sink`, `dts/emit_titan.lua`, `dts/emit_js.lua`):**
  `dts.new_output_sink(max_bytes)` provides a transactional multi-stream sink
  (`begin_file`, `stream`, `write`, `line`, `write_escaped`, `abort`, `finish`)
  that charges every fragment against `max_bytes` before retaining it.
  `write_escaped` runs a zero-allocation exact escaped-length precheck
  (`titan_string_len`, `js_string_len`, `js_comment_line_len`,
  `sanitize_comment_line_len`) before allocating any escaped string so
  escape-heavy inputs abort immediately upon exceeding remaining budget.
  `emit_titan.lua` encodes control bytes as fixed-width `\xHH` and emits
  lint-clean `.browser.titan` wrappers prefixed with `-- Generated by titan-dts-gen`.
  `emit_js.lua` escapes `<`/`>`/`/`/`U+2028`/`U+2029` (structurally preventing
  `</script`/`<!--`/`-->`), prefixes output with `// Generated by titan-dts-gen`,
  and emits `createReflection`, `createGeneratedBindings`, `createGenerated`,
  `bindingsEnvelope`, `composeBindings`, and frozen `requested*`/`required*`
  host-approval metadata (with `options.allowAmbient` defaulting to `false`).

### CLI host safety (`tools/dts_gen.titan`)

`tools/dts_gen.titan` enforces bounded input reads (`MAX_FILE_BYTES`,
`MAX_PROJECT_BYTES`), canonicalizes `--out-dir` and every planned output path
before compilation and again once its directories exist (rejecting symlinked outputs,
path escapes, input overwrites, and physical destination aliases), classifies
existing files strictly by their line-1 generator sentinel (`"generated"` vs
`"user"`), checks byte-for-byte parity in `--check` mode without modifying disk,
and replaces outputs atomically via an exclusively created sibling file, Unix
`fs_fchmod` permission preservation, and `fs_rename`.

## Validation

Browser target verification in Titan 0.7.0 is split between the ABI 3
compiler/runtime Node JSPI harnesses, native/browser Titan `--test` suites,
and Playwright browser runs:

* **ABI 3 compiler & toolchain harnesses (`scripts/check_*.mjs`):**
  `scripts/check_target_pack.mjs`, `scripts/check_browser_target.mjs` (browser
  linking, `--ldflag` policy, archive validation, and execution),
  `scripts/check_browser_isolation.mjs`, `scripts/check_objects.mjs`,
  `scripts/check_runtime_views.mjs`, `scripts/check_runtime_protect.mjs`,
  `scripts/check_runtime_reflect.mjs`, and `scripts/check_compiler_host.mjs`,
  alongside `spec/browser/build-trace.lua`, `spec/browser/trace.test.mjs`,
  `spec/browser/trace-adapter.test.mjs`, `coroutine.tests`, and
  `spec/compiler/titan/compiler_tests/browsertrace_test.titan`.
* **Cold offline bootstrap & source-rock proofs:**
  `scripts/bootstrap_stage.mjs` and `scripts/pack_source_rocks.mjs` verify
  byte-identical browser SDK (`lib/titan-browser/0.7/`) and portable Wasm
  compiler outputs across bootstrap stages and offline
  `titan-browser-0.7.3-1.src.rock` installs.
* **Browser standard library & Playwright gates:**
  the 24-module browser standard library suites under `titan-browser-run`
  (`--engine node` and `--engine chromium`), the reviewed Wasm import
  allowlist (`scripts/browser_imports.lua`), the documentation gate
  (`scripts/doc_check.lua`), and the Playwright Chromium/Firefox/WebKit cells
  (`spec/browser/playwright-run.mjs`, covering `http`/`websocket`,
  `os-process`, `thread` under `--cross-origin-isolated`, storage/OPFS/SQLite,
  and browser traces).
* `spec/compiler/titan/compiler_tests/browser_runtime_gates_test.native.titan`,
  `browser_gates_test.native.titan`, `spec/browser/build-bridge.lua`,
  `spec/fixtures/browser_bridge/`, and the browser-only owner
  `spec/stdlib/titan/browser/` — the persistent bridge gate under Node and
  Chromium: the native `browser.tests` image with its independent-state C
  helper, the failed-initializer image, and the `browser.public_state_tests`
  image of public `lua.new` lifetimes, driven by `integration.mjs` through
  lifecycle, typed values, callbacks, notifications, requests, stdio, state
  close, public-state invalidation, and WeakRef collection, plus the
  unhandled-rejection (74) and poisoned-retirement (70) diagnostics, and, on
  Chromium, the DOM click counter of synchronous C callbacks (`create({ imports })`
  and `context.table`) and the async driver's responsiveness page test
  (`responsive.mjs`) ([browser bridge runtime](browser-bridge.md#test-layers)).
  `build-bridge.lua` also builds `images/os-process.mjs` (`os.browser_tests`,
  `entry,vfs,process`) and stages `spec/browser/os-process.test.mjs`, which
  `browser_runtime_gates_test.native.titan` (Node and Chromium) and
  `browser-playwright` (Chromium, Firefox, and WebKit, unisolated plus CSP
  `worker-src 'self'` and `worker-src 'none'`) run alongside the
  `titan-browser-process.mjs` unit tests in `spec/browser/vfs-unit.test.mjs`.
  `browser_gates_test.native.titan` also runs `environment.mjs` with the libc
  environment fixture under Node and Chromium, checking validation, empty
  defaults, UTF-8, mutation, and instance isolation.
* `scripts/check_browser_docs.lua` and `browser_gates_test.native.titan` with
  `scripts/doc_check.lua`, `spec/fixtures/browser_docs/docs.mjs`, and
  `spec/fixtures/browser_docs/http_dev_server_test.titan` — the browser
  chapter's opening run as documented ([documentation
  checks](#documentation-checks)): plain Node, plain HTTP, relocated assets
  through `locateFile`, and a Vite build, with no external Titan loader
  available, plus the loopback behavior of `http-dev-server.titan`.
  `spec/compiler/titan/compiler_tests/doc_check_test.native.titan` tests the
  runner's marker grammar, section selection and substitutions without
  `wasi-sdk` or Binaryen, and its clean-checkout clone and move on a scratch
  Git repository.
* `spec/browser/build-delivery.lua` with
  `spec/fixtures/browser_delivery/hosted.mjs`, `dod.test.mjs` and
  `expectations.mjs` — the chapter's complete application built by its
  documented commands and served by the documented server to Chromium,
  Firefox and WebKit in the Playwright cells, and run under Node, against
  the documented output and trace, with exact requests and their order
  ([documentation checks](#documentation-checks)). The `browser-packaging`
  job runs both chapters from a fresh clone through `doc_check.lua
  --clean-checkout` and the same tests on the result.
* `spec/browser/build-records.lua` with `spec/fixtures/browser_records/` —
  the release profile's [records](#records) in the `browser-packaging` job
  and the `production` Firefox and WebKit cells; they fail on harness errors
  and on a memory run that completes without Titan's allocation error, never
  on the measured values.
* `spec/browser/loader.test.mjs` with `spec/fixtures/browser_loader/` — the
  portable loader suite under both engines: byte fidelity, statuses, sinks,
  reentry, 50 collectable create, run, and dispose cycles, concurrent instances,
  lifecycle races, the optimized guard image (`optimized-guard.mjs`), the
  refusal of one `loader_app` module paired with another link's `.wasm`, and
  `import-tests.mjs` on the `--names` images (accepting import maps in object
  and function form, null-prototype maps, and foreign-realm maps, and refusing
  arrays, `Map`s, class instances, promises, reserved `wasi_snapshot_preview1.*`
  and `env.titan_{browser,mco}_*` names, and async functions with the documented
  messages).
* `spec/browser/runner.test.mjs` and `spec/browser/runner-fixtures.mjs` — the
  runner's resolver, probe, CLI (including `--imports`),
  `--allow-degraded-trace` and the default required-trace initialization
  failure for direct and `--js-test` images, a real-image case verifying
  that only `requireTrace` waits for a delayed `.wasm.trace.gz` (one lookup
  and fetch per image), disposal cancels an outstanding optional request,
  and a throwing trace locator degrades the trace (or fails `requireTrace`),
  exported `within`/`Monitor` helpers and symlink invocation, status
  categories, grace, abort and cleanup boundaries, process-group retirement,
  path containment, over Node and both Chromium transports, and, with fake
  images, the loader's protocol failure for a `.wasm` from another link or
  without its identity export, and its `TypeError` for a malformed image
  binding.
* `spec/browser/trace-adapter.test.mjs` and
  `spec/fixtures/browser_trace_adapter/{stacks.json,stacks-jspi-current.json,degraded.mjs,lifecycle.c,filter.c}`
  — Node unit tests for the V8, SpiderMonkey, and JavaScriptCore stack parsers
  (historical survey and current JSPI captures, saved-parent cutoff, V8
  title-line frame-shape filtering, and caller-owned capacity bounds),
  `Error.stackTraceLimit` and
  `Error.prepareStackTrace` descriptor preservation (absent, data, accessor,
  non-writable, and non-configurable descriptors without invoking getters or
  setters or constructing an `Error` on unsafe descriptors), lookup boundaries,
  gaps, indexes and names over tables that the compiler's writer derives from
  synthetic maps, refusal of damaged tables (short, magic, version, image,
  truncated, trailing, counts, bounds, a repeated row offset, a `.titan` row
  without a line, indexes, string offsets) and a table at
  an unaligned offset, gzip and decoded responses, symbolization of a single
  raw capture before and after the index arrives, degraded results, and the
  compiled `lifecycle.c` (preRun/export readiness) and `filter.c` (entry
  sentinels and registered names are kept, a symbol with no `.titan` basename
  is dropped) fixtures.
* `spec/browser/build-trace.lua`, `spec/browser/trace.test.mjs`,
  `spec/browser/playwright-run.mjs`, `spec/browser/playwright-runner.test.mjs`,
  and `spec/fixtures/browser_trace/` — the staged multi-engine browser trace
  gate (46 discovered native cases in `trace_cases` plus the `trace_uncaught`
  and `trace_async` programs, with positive `cases` rows and intentional
  `degradedCases` rows in `manifest.json`, which also records the installation
  `profile`; the degraded rows pair the runtime image with a
  missing, malformed (the image's own map under the table's name), truncated,
  or flipped-identity trace table, or another link's complete table) covering direct and `.browser.titan`
  contributor locations, deep recursion and engine truncation, mixed
  `Lua -> Titan -> Lua -> Titan` merge order, mixed and `pcall` recursion past
  the [browser C-call limit](#the-regression), all wrapper families, fresh
  raise versus bare rethrow, coroutine append across yield/resume, adjacent
  unmapped helpers, immediate literal calls, held-storage nested capture, merge
  `LUA_ERRMEM` recovery, post-suspension traces in `async` Tasks
  (`tasks.browser.titan`: after turn and wait relinquishes, in a
  delivered handler, through an `async.Error` handoff, rethrow and fresh raise
  across an await, coroutine append in a Task, and a cleanup during
  cancellation), entry traces (the `task_entries` row's failed Task-form call,
  and a call and a notification failing where a drive delivers them), a failed
  async bootstrap `main` Task, and WebKit reduced-fidelity rendering across
  Node, Chromium, Firefox, and WebKit. `build-trace.lua` links the test image
  with the `test` purpose and the uncaught and async images with `program`,
  the async image without `--no-uv-bootstrap`; every row is exact except a
  production program row, which follows the [ordered-subsequence
  contract](#test-images).

The browser gate suites need `wasi-sdk` 34, Binaryen `version_134.a`, and the
installed browser Lua; the image,
protocol, SDK, stdlib closure, entry and stdlib gate, bridge, fixture, budget,
and minicoro files also need Node 26+ and an installed browser SDK, and all of
them except the stdlib closure file also need a headless Chromium. The
documentation file's page case instead needs Node 26+, the browser SDK, and
the pinned Vite and Playwright installations named by `TITAN_VITE_ROOT` and
`TITAN_PLAYWRIGHT_ROOT`; `TITAN_REQUIRE_BROWSER_DEPLOYMENT=1` turns their
absence into a failure. Its `http-dev-server` case needs only the native
installation.
The ABI 3 browser gate suites under `spec/compiler/titan/compiler_tests/`
(`browser_toolchain_test.native.titan`, `browser_sdk_test.native.titan`,
`browser_providers_test.native.titan`, `browser_images_test.native.titan`,
`browser_incremental_closure_test.native.titan`,
`browser_stdlib_audit_test.native.titan`,
`browser_runtime_gates_test.native.titan`, `browser_gates_test.native.titan`,
and `minicoro_test.native.titan`) run via `make compiler-browser-gates-test`,
`make titan-stdlib-browser-test`, and `scripts/check_browser_docs.lua` in the
[`browser-gate`](continuous-integration.md#browser-toolchain-job),
[`test-linux-browser-gates`](continuous-integration.md#browser-toolchain-job), and
[`browser-playwright`](continuous-integration.md#browser-playwright-job) CI
jobs, honoring `TITAN_REQUIRE_BROWSER_TOOLCHAIN=1` and
`TITAN_REQUIRE_BROWSER_DEPLOYMENT=1`.
