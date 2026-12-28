# Repository development workflow

This chapter covers Linux and macOS setup, command selection, and artifact
ownership. Use [Windows builds](windows-build.md) for native CLANG64/UCRT
commands, [build responsibilities](build-script-audit.md) for recipe ownership,
and [continuous integration](continuous-integration.md) for hosted and VM gates.
Compiler flags, provider protocols, installation layout, and environment
variables are specified in the [driver chapter](driver.md).

## Prepare an isolated installation

The compiler and generated code require the pinned Lua 5.5.1 fork and matching
internal headers/archive. Initialize its submodule, choose an absolute prefix,
and put that prefix's tools first on `PATH`:

```sh
git submodule update --init --recursive
export PREFIX="/tmp/titan-$USER-test"
export PATH="$PREFIX/bin:$PATH"
export TITAN_BUILD_PROFILE=validation
make lua
make luarocks
```

For Titan 0.7.4 (ABI 3), release installations come from the two offline
source rocks packed by `scripts/pack_source_rocks.mjs` (`titan-0.7.4-1.src.rock`
and `titan-browser-0.7.4-1.src.rock`, built via `scripts/abi3.mk` against
LLVM/Clang 23.1, LLD, Node 26 with JSPI, CMake, `pkg-config`, and OpenSSL 3+,
plus `wasi-sdk` 34 and Binaryen 134 for `titan-browser`). Full 7-stage offline
self-hosting verification runs out-of-tree via:

```sh
node scripts/bootstrap_stage.mjs full /tmp/titan-070-proof /path/to/distfiles
```

The first two stages install Titan 0.6.7, which needs Binaryen 133. Set
`BOOTSTRAP_WASM_OPT` to its `wasm-opt`;
`node scripts/browser_toolchain.mjs DIRECTORY bootstrap-binaryen` downloads it and
prints the setting. The other stages use Binaryen 134 from `WASM_OPT`,
`BINARYEN_ROOT`, or `PATH`.

Self-hosted compiler unit suites live under `spec/compiler/titan/compiler_tests/`
and run via `titanc --test` on both native and `--target browser`
(`titan-browser-run`), alongside the live end-to-end verification harnesses
(`scripts/check_*.mjs`).

A bare Git checkout contains only `bootstrap/s1/` (not `bootstrap/verified/` or
`distfiles/`), so running `make all` or `luarocks make titan-0.7.4-1.rockspec`
without a verified seed and `SEED_SHA256` fails with `Missing seed lock`. To
build from a bare checkout on Linux x64, run `make bootstrap-distfiles`, run
`make bootstrap-full` into an external workspace outside the checkout, copy and
verify `bootstrap/verified/`, export `SEED_SHA256`, and run `make all install`
(and `make browser-sdk install-browser-sdk` for the browser SDK), as shown in
[From a Git checkout](../language/installation.md#from-a-git-checkout).
For release installs on Linux, macOS, or Windows, install the packed
`titan-0.7.4-1.src.rock` and `titan-browser-0.7.4-1.src.rock` archives, which
embed the verified bundle and pinned `SEED_SHA256` lock.

Use a distinct prefix and source copy for each concurrent repository build. A
worktree isolates checkout artifacts, including authored runtime/native
dependency builds; an isolated prefix also separates installed compiler
snapshots, native SDKs, and providers. Standalone Titan compilations can share
sources with separate `--output` directories, as described below. Installed
SDKs are consumer inputs, not scratch directories. Prefer `/tmp` prefixes for
throwaway verification over checkout-local `.lua` or `lua_modules` trees.

This example prepares a validation SDK. Use a separate prefix and select
`production` for ordinary release/install work rather than changing the profile
of this installation in place.

Lua and LuaRocks preparation, `LUA_PLATFORM` and the Readline requirement are
described in [build and installation
responsibilities](build-script-audit.md#lua-and-native-dependencies). Native
dependency preparation and the `luv` rock that development scripts use need CMake, Perl,
tar, curl or wget, and sha256sum or shasum. `CC`, `AR`, and `RANLIB` may be
command strings; pass the same selected tools through Make, LuaRocks,
installation checks, and consumer builds.

`PREFIX` owns Lua and LuaRocks; `ROCKS_TREE` owns the Titan rock, SDK, and
standard provider and defaults to `PREFIX`. The supported developer layout sets
them equal. Unix supports separate destinations; Windows requires the same
physical prefix.

A warm `make lua` or `make luarocks` checks only for its installed program, not
source, tool or flag fingerprints. Clean upstream objects and remove or replace
that program when intentionally changing native inputs. Build recipes never
patch the fork's source. Its executable-relative Lua search paths do not
relocate all LuaRocks configuration or third-party launchers; replace an old
project-tree installation rather than trying to migrate it. See
[Lua installation](driver.md#lua-installation-and-executable-relative-search-paths).

## Choose the matching profile and command

Unset ordinary build/install invocations select `production`. The repository
test goals (`Makefile` `TITAN_TEST_GOALS`) select `validation`, and without an
explicit `PREFIX` a validation invocation uses the checkout's `.lua-validation`
prefix instead of the prefix discovered on `PATH`. Keep production and
validation prefixes separate rather than republishing another profile into an
active SDK. Each installed pack records its profile in
`lib/titan/0.7/build-profile` (and `lib/titan-browser/0.7/build-profile` for
browser SDKs); inspect it when recording evidence. Per-component optimization
levels, including the sanitizer domains, are specified in [build
profiles](../language/toolchain.md#build-profiles); test-harness flag overrides are in the
[test-runner profile contract](test-runner.md#validation-profile-and-isolated-sdks).

Distinct `--output` roots can separate generated Titan objects, but
repository Make builds default to one `out/` tree, and authored runtime and
native dependency builds share their checkout locations. Serialize builds that
share those inputs or use private source copies. Within one checkout,
`titanc --incremental` certifies compiler, profile, flag, SDK header, and
interface changes for `stdlib`, `titan-stdlib-test-build`, child C fixtures,
and `titan-native-coverage-build`, while libbacktrace, libuv, and the pure-C
test host child rebuild once when their configuration stamps change
([configuration
stamps](build-script-audit.md#native-dependency-configuration-stamps)); the
authored runtime objects (`titan-runtime/`) and the remaining native trees
(LPegLabel, llhttp, SQLite, and bundled OpenSSL) still require the clean steps
below when changing tools, flags, profile, or OpenSSL mode.

Run full validation without ambient `ROCKS_TREE`, `TITAN_ROOT`, `TITANC`,
`TITAN_PATH_0_7`, `TITAN_PATH`, `TITAN_TARGET`, `TITAN_TARGET_PACK`, or
`TITAN_BROWSER_SDK`. These alter SDK/pack/provider selection, the run-time SDK
fallback, or target source selection. Make unsets `LUA_PATH`, `LUA_CPATH`, and
their Lua 5.5 variants for its test and compiler invocations; it also unsets
`TITAN_TARGET` for those invocations. Clear them for manual prefix-tool
invocations too, especially after a shell used `luarocks init`. Native ABI 3
builds follow the active `target.tpk` pack and explicit CLI flags rather than
removed 0.6 `TITAN_EXTRA_*` overrides; other explicit build-policy inputs are
caller-owned.

That rule is about inherited user settings. Make deliberately sets
`TITAN_ROOT` itself for the test suites' compiler and run commands, to the
installation that `TEST_TITANC --print-root` selects
([native SDK selection](test-runner.md#native-sdk-selection)). That pin keeps
the suite on its own SDK; it does not make an ambient `TITAN_ROOT` safe to carry
into a canonical run.

Lua's internal assertions are a diagnostic configuration. In a separate source
copy and prefix, add `-DLUAI_ASSERT` to `LUA_MYCFLAGS` (keeping the profile's
host flags, for example `-O2 -fno-lto -DLUAI_ASSERT` under validation; the
fork's Unix targets add `-fPIC` themselves) and, to check Titan's own uses of
Lua internals too, pass `-DLUAI_ASSERT` when building the target pack runtime
and via `-D LUAI_ASSERT` for test builds.
Lua's `api_check` then also becomes an assertion, so it reports any public Lua
C API call that pushes past its frame's reserved stack top; generated and
runtime code that writes the stack through Lua internals is not checked.

| Command, from the repository root | Purpose |
| --- | --- |
| `make test` / `make rock-test` | Run the full local ABI 3 verification suite against the prepared SDK (zero Busted, zero Python): `compiler-lint`, `compiler-test`, `compiler-posix-test`, `compiler-host-test` (Linux), `titan-stdlib-lint`, `titan-stdlib-test`, plus browser lint/tests/FFI/gates when the browser SDK is installed. |
| `make compiler-lint` / `make compiler-browser-lint` | Strict all-rules lint across all 28 compiler modules, `tools/`, and `spec/compiler/titan/` for native and `--target browser`. |
| `make compiler-test-inventory` | Verify every module under `spec/compiler/titan/` is assigned to a partition in `spec/support/compiler_test_modules.mk` (0 dropped). |
| `make compiler-test` / `make compiler-posix-test` / `make compiler-host-test` | Build and run the portable, POSIX, and Linux-host native ABI 3 compiler test executables (`TITAN_FILTER` filters cases). |
| `make compiler-browser-test` / `make compiler-browser-gates-test` | Build and run the portable compiler tests under Node 26 JSPI (`titan-browser-run`) and the browser-SDK/WASI/DTS/Chrome compiler gates. |
| `make compiler-ffi-test` | Run `scripts/check_frontend_ffi.mjs` (checker + `--tir`, all 4 host × target cells) and `scripts/check_clang_bridge.mjs`. |
| `make compiler-cli-test [TITAN_CLI_SHARD=all\|batches\|toolchain\|browser]` | Run the migrated M4 ABI 3 CLI harnesses (`all` or one CI shard; skips #19 `check_playground_sdk.mjs` unless `TITAN_WASM_LLVM_WORKER` is set, or fails under `TITAN_REQUIRE_PLAYGROUND_SDK=1`). |
| `make runtime-check` / `make sanitizer-test` | Run ABI 3 C runtime, reflection, target-pack, and Clang bridge verifiers, or the ASan+UBSan-instrumented runtime suites. |
| `make titan-stdlib-test` | Build the aggregate native stdlib suite, then run it with `titan-stdlib-test-run-parallel`, or with `titan-stdlib-test-run` when `TITAN_FILTER` is set. |
| `make titan-stdlib-test-build` | Build the native test aggregate and its fixtures in one `TITAN_JOBS` pool. |
| `make titan-stdlib-test-run-parallel TITAN_TEST_JOBS=4` | Run the existing aggregate as `TITAN_TEST_JOBS` (default four) owner groups, then the timing-guarded owners alone, and audit the union ([parallel runs](test-runner.md#parallel-native-aggregate-runs)). Rejects `TITAN_FILTER`. |
| `make titan-stdlib-test-run` | One serial process over the existing aggregate (`TITAN_FILTER='^ssl[.]tests[.]'` filters execution without recompiling). |
| `TMPDIR=/tmp/run-a make titan-stdlib-test-run TITAN_FILTER='^uv[.]' TITAN_TEST_RUN_LOG=/tmp/run-a/stdout.log` | Unix: one of several concurrent filtered executions of the same built aggregate; give each its own log and `TMPDIR` ([concurrent runs](test-runner.md#concurrent-filtered-runs)). |
| `make titan-native-coverage` | Build and run the native stdlib suite with ABI 3 built-in LLVM counter coverage (`TITAN_COVERAGE_FORMATS=lcov` by default; zero gcov/gcovr/Python). |
| `make browser-stdlib-audit` | Run `compiler_tests.browser_stdlib_audit_test` to audit native-vs-browser `titan.a` `TTMD` member names/statuses/test associations, excluded symbols, and synthetic import-allowlist rows. |
| `make titan-stdlib-browser-test` | Build all browser-portable stdlib owners into one `--target browser --test` image, check closure and import allowlist via `scripts/check_browser_gate.lua`, run `browser-stdlib-audit`, and run under `TITAN_BROWSER_TEST_ENGINES` (default `node chromium`). |
| `make titan-stdlib-lint` / `make titan-stdlib-browser-lint` | Lint the native or browser standard library and `spec/stdlib/titan` roots with `TITAN_LINT_FLAGS` (`--lint-enable=all --lint-deny=warnings --lint-deny=hints`); browser lint verifies full coverage via `scripts/check_browser_gate.lua lint-roots`. |
| `make bootstrap-full` / `make bootstrap-check` / `make pack-source-rocks` | Run or verify the offline 7-stage ABI 3 fixed-point bootstrap proof and pack/audit `titan-0.7.4-1.src.rock` and `titan-browser-0.7.4-1.src.rock`. |
| `make playground-sdk` / `make playground-provider` | Build the offline ABI 3 browser playground bundle (requires a **validation** browser SDK, `WASI_SDK_PATH`, and `TITAN_WASM_LLVM_WORKER` or `TITAN_WASM_LLVM_BUILD` unless staged in the SDK) or an extra lock-authenticated provider package. |
| `lua -E spec/browser/build-delivery.lua OUT`, then `"$TITAN_NODE" spec/fixtures/browser_delivery/hosted.mjs --engine chromium --root OUT` | Build the browser chapter's complete application by its documented commands, then load it with `http-dev-server` in Playwright or under Node (`titan-browser-run --engine node --root OUT --js-test OUT/dod.test.mjs`). |
| `lua scripts/doc_check.lua --clean-checkout --workspace WS --checkout "$PWD" --vite-root DIR doc/language/installation.md doc/language/browser-target.md` | Clean-checkout documentation gate: clone committed `HEAD`, install into `WS/prefix`, then run both chapters' marked commands. Needs `wasi-sdk` 34, Binaryen `version_134.a`, Node 26, Lua 5.4+, and absolute paths (`WS` must not exist). |
| `lua -E spec/browser/build-records.lua OUT`, then `"$TITAN_NODE" spec/fixtures/browser_records/collect.mjs --sdk "$PREFIX/lib/titan-browser/0.7" --images OUT --app APP --engines node,chromium --out FILE` | Collect the [records](browser-target.md#records) for an installation (`--measure` selects a subset of sizes, startup, memory, and recursion). |
| `make all` / `make install` / `make install-local` | Build and/or publish the native ABI 3 SDK (`scripts/abi3.mk`). |
| `make browser-sdk` / `make install-browser-sdk` / `make install-browser-sdk-local` | Build and/or publish the browser ABI 3 SDK (`scripts/browser.mk` + `scripts/abi3.mk`). |
| `make clean` / `make distclean` | Remove generated ABI 3 outputs / also remove Lua build outputs and LuaRocks source tree. |

Leaf build/run targets require a prepared matching ABI 3 SDK (`make all install`
and, for browser targets, `make browser-sdk install-browser-sdk`). Every
compiler and stdlib test target compiles and runs directly through the
installed ABI 3 `titanc` binary with zero Busted and zero LuaCov dependencies.
The native stdlib owner groups are described in
[parallel native aggregate runs](test-runner.md#parallel-native-aggregate-runs),
and the Make job-pool rules in
[Make job pool and titanc recipes](build-script-audit.md#make-job-pool-and-titanc-recipes).
GNU Make before 4.2, including macOS's stock 3.81, cannot show `make -j1`, so
there builds stay serial (`TITAN_JOBS=1`) unless `TITAN_JOBS` is set in the
environment or on the command line. Put GNU Make 4.2 or later first on `PATH`,
or set `TITAN_JOBS`, for the four-job default; sharing a parent Make pool
across processes on macOS requires GNU Make 4.4 or later's FIFO jobserver.

Because `titanc --incremental` certifies source objects, `--c-source` helpers,
and final links by content and semantic interface digests rather than installed
file timestamps or inodes, republishing an identical SDK (`make all install
PREFIX="$PREFIX" SEED_SHA256="$SEED_SHA256"` or reinstalling an identical
packed `titan-0.7.4-1.src.rock`, which refreshes mtimes and inodes) followed by
`make titan-stdlib-test-build` or `make titan-native-coverage-build` reuses
every certified module object, `--c-source` object, and final link without
recompiling or relinking.

`titanc` accepts dotted module names, not file paths. Use its
[CLI reference](driver.md#the-titanc-command-line) for provider/standalone
selection, `--tree`, `--output`, incremental object reuse, `-c`, and test mode.
Source-rock `all` uses the in-tree compiler and its support module; ordinary
`stdlib` uses the installed compiler unless `STDLIB_USE_INSTALLED_RUNTIME=0`.
Packaging, binary rocks, third-party module publication (`titan-install`), and
uninstall are documented in [build and installation
responsibilities](build-script-audit.md#installation-and-publication).

## Run focused ABI 3 compiler tests from checkout sources

For focused compiler edits against an installed ABI 3 SDK, build and run the
relevant `spec/compiler/titan/compiler_tests/` suite directly through the
installed `titanc` binary (zero Busted):

```sh
make compiler-test PREFIX="$PREFIX" TITAN_FILTER='^compiler_tests[.]parser_test[.]'
make compiler-browser-test PREFIX="$PREFIX" TITAN_FILTER='^compiler_tests[.]parser_test[.]'
```

`--tree src;spec/compiler/titan` compiles the edited checkout compiler sources
directly against the prepared SDK without rebuilding the full rock until
end-to-end driver/SDK changes need `make all install`.

## Route generated output explicitly

`titanc --output DIRECTORY` keeps compiled objects, `--c-source`
nodes (`.native/`), final-link certificates and synthetic sources
(`.titan-links/`), providers, and programs below that directory while
preserving their source-root hierarchy, and serializes concurrent invocations
sharing the directory with `<output>/.titan-build.lock`. `--tree` still selects
sources; `--output` changes neither source identity nor provider/Lua search
paths. Omitting it preserves the legacy source-adjacent generation behavior.
See [output-directory routing](output-directory.md) for the exact mapping.

Repository Make builds default to `TITAN_OUTPUT_DIR=out`: the standard-provider
pair stages there, native tests use `out/tests` (with child-only C
fixture objects certified under `out/tests/native/<helper>.o`), and native
coverage uses `out/coverage` with reports in `out/coverage/report`. Within an
output tree, `titanc --incremental` certifies compiler, flag, profile, header,
and dependency-interface changes automatically. Authored runtime C objects,
native dependency archives, and SDK probe caches retain their own locations and
ownership, so changing only the output directory does not isolate all
repository build inputs.

## Preserve fixture and shared-output ownership

All test paths are relative to the repository-root CWD. Self-hosted compiler
tests live under `spec/compiler/titan/compiler_tests/` and run in isolated
in-memory sessions (`driver.open`, `resolver.Memory`) or temporary output
directories without process-global compiler state.

Compiler fixtures remove only their exact artifacts, including the paired
`.a` from a no-main compile. Treat `titan-runtime/libtitan.a`, the standard
stage's `out/titan.so`/`out/titan.a`, canonical installed providers,
and native dependency archives as shared Make-owned state. Helpers must not
invalidate them to force a rebuild. `make clean` removes the selected
`TITAN_OUTPUT_DIR` as an owned output tree. The bounded cleanup rules for
`out/tests`, stale object outputs, synthetic test suffixes, and

interrupted root fixtures are in the
[test-runner chapter](test-runner.md#platform-portability-and-complete-execution).
Never replace these with broad archive, Lua, or `spec/**/*.c` deletion globs.

Parser/checker assertions use `restrict` plus `assert_is_subset` so unrelated
AST decorations do not break expectations. Checked ASTs are self-referential;
unlimited luassert `TableFormatLevel` can hang failure printing. Change and
restore printing depth within setup/teardown rather than leaking collection-time
global settings. DSO-only regressions must exclude both source and archive
fallbacks and assert dynamic selection; preprocessor recursion regressions keep
their instruction-count bound. Regression placement is indexed in
[test layers](test-runner.md#regression-placement).

## Check bundled dependencies and development rocks

Before cutting a release or during routine maintenance, check bundled/vendored
standard-library dependencies and the rocks of development scripts against upstream:

```sh
lua scripts/check_bundled_deps.lua
lua scripts/check_bundled_deps.lua --offline   # local cross-file pin parity only
```

The script reads pins directly from `Makefile`, `Makefile.win`,
`vendor/windows-native/dependencies.tsv`, `vendor/libbacktrace/dependencies.tsv`,
`vendor/lpeglabel/UPSTREAM.md`, `vendor/uwasi/UPSTREAM.md`,
`scripts/build_uwasi_bundle.mjs`, and `titan-<ver>-<rev>.rockspec`.
It checks `libuv`, `llhttp`, `sqlite3`, `libbacktrace`, `lpeglabel`, `uwasi`,
the optional bundled `openssl` pin (tracking the latest stable `4.*` release),
and `luafilesystem` and `luv` against the LuaRocks 5.5 manifest. A rockspec that
depends on a rock other than Titan's own is an error. `minicoro` is
intentionally excluded because it is substantially modified in-tree rather than
tracked as an upstream bundle. A weekly scheduled workflow
(`.github/workflows/bundled-deps.yml`) runs the same check and maintains one
rolling tracking issue when updates are available.
