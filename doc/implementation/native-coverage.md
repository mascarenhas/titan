# Native source coverage

Titan 0.7.0 implements native executable-line source coverage directly in the
self-hosted ABI 3 LLVM compiler and runtime (`src/titan-compiler/build/coverage.titan`,
`src/titan-compiler/llvm/{body,provider,launcher}.titan`, `src/bridge/llvm_ops.h`,
and `src/bridge/llvm_replay.c`). It requires **no `gcov`, no `gcovr`, and no
Python** at compile time or run time.

---

## Direct execution and reports

1. **Module selection (`build/coverage.titan:select_coverage`):**
   - `coverage_selected` (`build/coverage.titan:96–100`) **always excludes**
     modules defining top-level `test_*` functions and synthetic runners
     (`titan.test.runner`, `titan.coverage.runner`), even when matched by an
     explicit `--coverage-module GLOB` pattern. Among remaining modules,
     `--coverage-module` selects by `*`/`?` whole-name glob; when omitted, all
     non-installed source modules are selected. An empty selection fails with
     `CoverageSelection`.
   - `--coverage` is rejected on `--target browser` (`CoverageTarget`) and
     requires a test executable, standalone executable, or `-c` compile-only
     invocation (`InvalidProduct`).
2. **Separate `.coverage/` object routing:** `coverage_object_stem` routes
   instrumented object files into a `.coverage/` subdirectory beside each
   module's ordinary output stem so plain and coverage-instrumented `.o` files
   can coexist cleanly in one `--output` tree without invalidating incremental
   caches.
3. **Relaxed-atomic LLVM counters:**
   - Lowering records executable source sites (`tir.CoverageSite`) and emits
     `coverage_hit(site)` instructions.
   - `llvm/provider.titan` allocates an internal `i64` counter array
     (`self:counters(#ir.coverage)`) for each instrumented module, and
     `llvm/body.titan` lowers `coverage_hit(site)` to `TLB_ATOMIC_INC`
     (`src/bridge/llvm_ops.h`: monotonic `atomicrmw add i64 1`) so concurrent
     worker threads increment counters safely without locks or lost hits.
   - Each instrumented module exports `<prefix>coverage_read(lua_State*)`, which
     returns a Lua table snapshot of `{ files, file_ids, lines, counts }`
     (replaying the module's recorded source file paths and 1-based line
     numbers).
4. **Launcher registration and built-in pure-Titan reporter:**
   - `llvm/launcher.titan` generates an internal `titan_coverage_open` entry
     listing every covered module's `<prefix>coverage_read` function and
     preloads it under `"titan:coverage/native"`.
   - `build/coverage.titan` emits a pure-Titan reporter directly into
     `titan.test.runner` (for `--test`) or a synthetic `titan.coverage.runner`
     wrapper (for standalone `--exe`) using ordinary `titan.fs`, `titan.os`,
     `titan.async`, `titan.path`, and `titan.string`.
   - Coverage reports are written **only when the test runner or standalone
     `main` exits with status `0`** (`build/coverage.titan:395`,
     `build/test.titan:123`; nonzero exits skip report emission). On exit
     status `0`, the reporter snapshots every registered reader, aggregates
     counts per canonical source file and line in bytewise sorted order, always
     writes `coverage.gcov` to `--coverage-output`, prints the executable-line
     summary to stdout, and writes any requested `--coverage-format`
     companions: `coverage.info` (`lcov`), `coverage.xml` (`cobertura`), and
     `coverage.html` (`html`), relativizing paths against `--coverage-root`.

---

## Repository integration and verification

- **CLI options:** `--coverage`, `--coverage-module`, `--coverage-format`
  (`html`, `lcov`, `cobertura`), `--coverage-root`, and `--coverage-output`
  (see [Native source coverage](../language/toolchain.md#native-source-coverage)).
  Legacy 0.6 switches (`--coverage-backend`, `--coverage-gcov`,
  `--coverage-gcovr`) are retired and rejected as unknown options.
- **Make targets:** `make titan-native-coverage` (`titan-native-coverage-build`
  + `titan-native-coverage-run`) builds the native stdlib test aggregate with
  `--coverage --coverage-module 'titan.*'` into `out/coverage/` and writes
  reports to `out/coverage/report` (`TITAN_COVERAGE_FORMATS ?= lcov`, also
  wired in `Makefile.win` and `.github/workflows/ci.yml` `test-linux-stdlib`).
- **CLI harness:** `scripts/check_coverage_cli.mjs` (run under
  `make compiler-cli-test TITAN_CLI_SHARD=toolchain`) verifies module glob
  selection, `.coverage/` isolation, all report formats (`gcov`, `lcov`,
  `cobertura`, `html`), standalone and `--test` runners, and rejection of
  browser/invalid combinations.
- **Historical archives:** pre-0.7 coverage baselines remain archived in
  [Benchmark and evidence archives](benchmark-archives.md).
