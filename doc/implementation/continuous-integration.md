# Continuous integration and platform validation

The executable definitions are `.github/workflows/ci.yml`,
`.github/workflows/macos.yml`, `.github/workflows/windows.yml`, and
`.github/workflows/bundled-deps.yml`. Every Titan 0.7.3 CI lane builds and
verifies the self-hosted ABI 3 compiler using **LLVM/Clang 23.1**, **LLD**,
**Node 26.15.0 (JSPI)**, **Lua 5.5.1**, and **zero Python** (plus `wasi-sdk`
34 and Binaryen `version_134.a` for browser targets), qualifying
`{Linux x64, macOS arm64, Windows x64 CLANG64} × {native, browser}` with zero
Busted and zero LuaCov dependencies.

Local setup and commands are in [repository workflow](repository-workflow.md);
test implementation and native coverage are in [test runner](test-runner.md)
and [native coverage](native-coverage.md). Generated artifacts follow the
repository's [output routing](repository-workflow.md#route-generated-output-explicitly).

---

## Linux job graph and concurrency

`.github/workflows/ci.yml` runs on pushes (`master`, `main`, `wip/**`) and pull
requests with `TITAN_BUILD_PROFILE=validation` and `TITAN_JOBS=4` on standard
GitHub-hosted `ubuntu-24.04` runners:

| Job | Needs | Timeout | Purpose |
| --- | --- | ---: | --- |
| `bootstrap-seed` | — | 90 min | Restores or runs the offline 7-stage ABI 3 fixed-point bootstrap (`scripts/bootstrap_stage.mjs full`), verifies `bootstrap/verified/` against `SEED_SHA256`, and uploads `bootstrap-verified` (seed + `distfiles`). |
| `build-sdk` | `bootstrap-seed` | 45 min | Builds Lua 5.5.1, LuaRocks 3.13.0, the Lua rocks that scripts and tests use (`luafilesystem`, `luv`), and sequentially builds/publishes the native and browser ABI 3 SDKs (`make all install browser-sdk install-browser-sdk`), uploading `linux-abi3-sdk.tar.gz`. |
| `build-wasm-llvm` | — | 90 min | Restores or cross-compiles the minimal `wasm32-wasip1` LLVM 23.1.7 + `lldWasm` archive tree, links and audits `llvm-worker.wasm` (`scripts/playground_llvm_worker.mjs`), and uploads `playground-llvm-worker`. |
| `test-linux-compiler` | `bootstrap-seed`, `build-sdk` | 60 min | Dual-host strict compiler lint (`compiler-lint`, `compiler-browser-lint`), `compiler-test-inventory` (0 dropped), `compiler-test`, and `compiler-browser-test` (Node 26 JSPI with exact-ID parity against `native.ids`). |
| `test-linux-compiler-host` | `bootstrap-seed`, `build-sdk` | 90 min | Runs `compiler-posix-test`, `compiler-host-test` (with `DISTFILES`), `compiler-ffi-test` (`check_frontend_ffi.mjs` + `check_clang_bridge.mjs`), and `runtime-check`. |
| `test-linux-compiler-cli` (matrix: `batches`, `toolchain`, `browser`) | `bootstrap-seed`, `build-sdk`, `build-wasm-llvm` | 60 min | Runs the 19 migrated M4 ABI 3 CLI harnesses via `make compiler-cli-test TITAN_CLI_SHARD=<shard>` (using `playground-llvm-worker` on the `browser` shard for playground end-to-end checks). |
| `test-linux-stdlib` | `build-sdk` | 60 min | Runs `make titan-stdlib-lint` and `make titan-stdlib-test` (parallel native aggregate). |
| `test-linux-coverage` | `build-sdk` | 60 min | Runs `make titan-native-coverage TITAN_COVERAGE_FORMATS=lcov` (built-in ABI 3 native source coverage, zero gcovr/Python). |
| `browser-gate` | `bootstrap-seed`, `build-sdk` | 60 min | Runs `titan-stdlib-browser-lint`, `titan-stdlib-browser-test` (Node 26 + Chrome for Testing headless shell `156.0.8078.80`, closure + `check_browser_gate.lua imports` + `browser-stdlib-audit`), runner/loader/VFS suites, and `sqlite3-sources`. |
| `test-linux-browser-gates` | `build-sdk` | 90 min | Runs `make compiler-browser-gates-test` (browser-SDK, WASI, DTS, minicoro, and TCQ6 compiler gate suites against Node 26 + Chrome for Testing headless shell `156.0.8078.80`). |
| `browser-playwright` (matrix: `chromium`, `firefox`, `webkit`) | `build-sdk` | 60 min | Builds ABI 3 trace, bridge, net, and thread fixtures and executes live Playwright trace, degraded-mode, bridge, durable storage, net, and thread gates per engine. |
| `sanitizer` | `build-sdk` | 30 min | Runs `make sanitizer-test` (ASan + UBSan instrumented C runtime views/reflection/closures/protection, dense Array, and minicoro suites). |
| `packaging-smoke` | `bootstrap-seed` | 45 min | Packs (`node scripts/pack_source_rocks.mjs pack`), audits, offline-installs, relocates, and uninstalls both `titan-0.7.3-1.src.rock` and `titan-browser-0.7.3-1.src.rock`. |
| `macos` | `bootstrap-seed` | 120 min | Reusable `.github/workflows/macos.yml` (`macos-15` arm64, native + browser). |
| `windows` | `bootstrap-seed` | 180 min | Reusable `.github/workflows/windows.yml` (`windows-latest` MSYS2 CLANG64 x64, native 5-DLL + browser). |

---

## Compiler producer and consumers

`bootstrap-seed` produces and caches the verified portable WebAssembly seed
(`bootstrap/verified/` + `distfiles/`), keyed on compiler, runtime, stdlib,
bootstrap, script, vendor, Lua, and rockspec inputs. `build-sdk` downloads that
artifact, prepares Lua 5.5.1 + LuaRocks 3.13.0, verifies the seed digest with
`scripts/seed_integrity.mjs`, builds and installs the native and browser ABI 3
SDKs sequentially (`make all`, `make install`, `make browser-sdk`,
`make install-browser-sdk`), checks `titanc --print-root`, and tars the prefix
preserving executable modes as `linux-abi3-sdk.tar.gz`.

Downstream Linux test jobs (`test-linux-compiler`, `test-linux-compiler-host`, `test-linux-compiler-cli`,
`test-linux-stdlib`, `test-linux-coverage`, `browser-gate`, `test-linux-browser-gates`, `browser-playwright`, `sanitizer`) unpack
`linux-abi3-sdk.tar.gz` into `$PREFIX` and verify `bin/titanc`, `bin/lua`, and
`lib/titan-browser/0.7/titan-browser-run` before running their dedicated Make
targets. No downstream Linux test job rebuilds the SDK from scratch.

---

## Browser CI jobs

Every job that needs `wasi-sdk` or Binaryen gets them from
`node scripts/browser_toolchain.mjs .browser-tools >> "$GITHUB_ENV"`, the code that
[an installation runs](browser-target.md#toolchain-pins-and-tool-location). The
cache key is the hash of `vendor/browser-toolchain/dependencies.tsv`, the only
place that holds a version, URL, or digest. `bootstrap-seed` also gets Binaryen
133, as `BOOTSTRAP_WASM_OPT`, for the two stages that run Titan 0.6.7.
`build-wasm-llvm` asks for `wasi-sdk` alone, and its cache key has only that
digest, so a new Binaryen does not rebuild LLVM.

### `browser-toolchain` job

Inside `ci.yml`, `browser-gate` owns the real-toolchain browser gate (`wasi-sdk`
34 + Binaryen `version_134.a` + Node 26 JSPI + Chrome for Testing headless shell):

- Runs `make titan-stdlib-browser-lint` (all-rules lint +
  `scripts/check_browser_gate.lua lint-roots` coverage proof).
- Extracts `sqlite3-sources`, builds the runner and portable loader fixtures,
  runs the runner, loader, and VFS suites, and builds/runs
  `spec/browser/trace-adapter.test.mjs`.

The parallel `test-linux-browser-gates` job runs
`make compiler-browser-gates-test` (all 15 browser-SDK, WASI, DTS, minicoro,
and `TCQ\6` compiler gate suites) against the same unpacked Linux ABI 3 SDK,
`wasi-sdk` 34, Binaryen `version_134.a`, Node 26 JSPI, and Chrome headless shell.

### `browser-stdlib` job

`browser-gate` executes `make titan-stdlib-browser-test` with
`TITAN_BROWSER_TEST_ENGINES="node chromium"`:

- Compiles all browser-portable stdlib test roots into one `--target browser --test`
  image (`out/browser-stdlib/images/stdlib.mjs`).
- Audits archive closure and host-import allowlists with
  `scripts/check_browser_gate.lua closure` and
  `scripts/check_browser_gate.lua imports entry,vfs,sqlite3,process`.
- Runs `make browser-stdlib-audit` (`browser_stdlib_audit_test.native.titan`)
  comparing installed native and browser `titan.a` `TTMD` inventories against
  `scripts/browser_stdlib_inventory.lua`.
- Runs the image under both Node 26 and Chrome headless shell via
  `titan-browser-run.mjs`.

### `browser-playwright` job

`browser-playwright` runs a 3-engine matrix (`chromium`, `firefox`, `webkit`)
using Playwright `1.64.1`, exercising the Playwright supervisor and building and
running live ABI 3 trace, degraded-mode, bridge, durable storage (OPFS/SQLite),
network (`http`/`websocket`), and Web Worker thread gates in every browser
engine.

### `browser-packaging` job

`packaging-smoke` packs both `titan-0.7.3-1.src.rock` and
`titan-browser-0.7.3-1.src.rock` via `node scripts/pack_source_rocks.mjs pack`
(also wrapped by `make pack-source-rocks`), audits their archives, performs
offline source-rock installation into a fresh prefix, verifies relocation and
`titanc --print-root`, and verifies clean uninstallation via `sdk-files`
receipts.

---

## Sanitizer ownership and failure diagnostics

The `sanitizer` job (`timeout-minutes: 30`) runs `make sanitizer-test` against
the unpacked Linux ABI 3 SDK with Clang 23 + `compiler-rt`, compiling and
running genuinely ASan+UBSan-instrumented C runtime suites covering runtime
views, reflection, closures, protection, dense Arrays, and minicoro
(`Makefile:649–675`, detecting leaks, out-of-bounds accesses, use-after-free,
and undefined behavior under `ASAN_OPTIONS` / `UBSAN_OPTIONS`; the C++ Clang
query bridge is tested separately under `compiler-ffi-test`, not
`sanitizer-test`).

---

## Hosted macOS and Windows

Both `.github/workflows/macos.yml` and `.github/workflows/windows.yml` are
invoked automatically from `ci.yml` via `workflow_call` once `bootstrap-seed`
publishes `bootstrap-verified` and `seed_sha256` (and also support manual
`workflow_dispatch`).

### macOS arm64 lane

`.github/workflows/macos.yml` runs on `macos-15` (arm64):

- Installs Homebrew `llvm` (23.1), `cmake`, `openssl@3`, Node `26.15.0` (JSPI),
  `wasi-sdk` 34 (`arm64-macos`), and Binaryen `version_134.a` (`arm64-macos`).
- Prepares Lua 5.5.1, LuaRocks 3.13.0, pinned external rocks, and verified
  distfiles (`make lua luarocks luarocks-deps distfiles`).
- Verifies `bootstrap/verified` against `SEED_SHA256`, sequentially builds and
  installs native and browser ABI 3 SDKs (`make all install browser-sdk
  install-browser-sdk`), and runs `compiler-lint`, `compiler-browser-lint`,
  `compiler-test`, `compiler-posix-test`, `compiler-browser-test`,
  `titan-stdlib-lint`, `titan-stdlib-test`, `titan-stdlib-browser-lint`, and
  `titan-stdlib-browser-test` (`TITAN_BROWSER_TEST_ENGINES=node`).

### Windows native lane

`.github/workflows/windows.yml` runs on `windows-latest` under **MSYS2 CLANG64**
(x64 UCRT, `diffutils` for `cmp`, and
`mingw-w64-clang-x86_64-{clang,lld,llvm,cmake,make,ninja,openssl,pkgconf}`):

- Exposes Node `26.15.0` (JSPI) on MSYS2 `PATH` and installs `wasi-sdk` 34
  (`x86_64-windows`) and Binaryen `version_134.a` (`x86_64-windows`) while
  keeping host CLANG64 `clang` first.
- Prepares Lua 5.5.1, LuaRocks, external rocks, and distfiles via
  `mingw32-make -f Makefile.win lua luarocks compiler-deps distfiles`.
- Verifies `SEED_SHA256`, sequentially builds and publishes the Windows 5-DLL
  native and browser ABI 3 SDKs (`mingw32-make -f Makefile.win all install
  browser-sdk install-browser-sdk`), checks `titanc.exe --print-root`, and runs
  `compiler-lint`, `compiler-browser-lint`, `compiler-test`,
  `titan-stdlib-test` (on local NTFS), `titan-stdlib-browser-lint`,
  `titan-stdlib-browser-test` (`TITAN_BROWSER_TEST_ENGINES=node`), plus the
  Windows browser runner, loader, and VFS suites.

---

## Bundled dependency audit

`.github/workflows/bundled-deps.yml` runs on pull requests touching dependency
manifests (`Makefile`, `Makefile.win`, `titan-*.rockspec`,
`vendor/**`, `scripts/check_bundled_deps.lua`, `scripts/bootstrap_inputs.tsv`,
`scripts/build_uwasi_bundle.mjs`) and on a weekly Monday schedule using only
`lua5.4` and `curl` (zero Python, zero LuaRocks/Busted). Offline runs execute
`lua5.4 scripts/check_bundled_deps.lua --offline --format json`, verifying
pin consistency and that the rockspecs need no rock but Titan's own; scheduled runs also check upstream
releases and sync the rolling tracking issue.
