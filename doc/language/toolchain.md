# The `titanc` toolchain, linking, and coverage

`titanc` is Titan 0.7.3's self-hosted compiler (ABI 3). It compiles dotted
Titan module names directly to LLVM IR and object files through LLVM 23.1,
queries C headers and compiles `--c-source` helpers through Clang 23.1, and
links standalone executables, test runners, or library providers with LLD
(and Binaryen `wasm-opt` on `--target browser`).

## Command-line options

`titanc` takes zero or more dotted logical module names (for example
`app.main`, never file paths) and compiles them from the source tree. At
least one module name is required unless you pass `-h` / `--help`,
`-V` / `--version`, `--print-root`, `--check-provider`, `--test-dir`, or
`-c --c-source`.

Running bare `titanc` with no arguments or passing invalid or conflicting
options prints the error message to stderr followed by a usage line pointing
to `titanc --help` (exiting with status `1` or `2`, depending on the error).
Compilation, module-resolution, and build failures omit the usage hint.

### Help, version, and option parsing

| Option | Meaning |
| --- | --- |
| `-h`, `--help` | Print grouped usage and option descriptions to stdout and exit `0`. Short-circuits as soon as parsed, before inspecting the target, SDK (`TITAN_ROOT`), `TITAN_JOBS`, or remaining arguments. Treated as ordinary text after `--` or when consumed as another option's value (for example `--exe --help`). |
| `-V`, `--version` | Print `titanc <TITAN_VERSION> (ABI <TITAN_ABI_VERSION>)` to stdout and exit `0`. Short-circuits as soon as parsed, and is treated as ordinary text after `--` or as another option's value. Lowercase `-v` remains `--verbose`. |
| `--` | Stop option parsing; treat all remaining arguments as positional module names (or file paths under `--check-provider`). |

### Core build and target options

| Option | Meaning |
| --- | --- |
| `<module>...` | Dotted logical module names to compile as build roots (resolved only from authored `--tree` roots, never the implicit SDK source fallback). |
| `-o`, `--output DIR` | Root directory for all generated files, created if missing. Required for `--target browser` and whenever a build selects an installed `.titan` source through the SDK fallback. |
| `--exe PATH` | Exact destination for a standalone or `--test` executable, relative to the current directory. |
| `-t`, `--tree PATH` | Authored source root directory or semicolon-separated list of roots (default: `.`). Repeatable; multiple occurrences concatenate in command-line order (preserving `;`-splitting inside each occurrence) for both builds and `--lint`. Positional roots and `--test-dir` use only these authored roots; ordinary imports search authored roots before the read-only implicit SDK root `<root>/lib/titan/0.7`. |
| `-T`, `--target TGT` | Compilation target: host OS (`linux`, `darwin`, `windows`) or `browser` (default: `TITAN_TARGET` or host OS). |
| `--target-pack DIR`, `--pack FILE` | Select a target-pack directory (`DIR/target.tpk`) or explicit `target.tpk` manifest file (overrides `TITAN_TARGET_PACK` and the installed pack under `<root>/lib/titan{,-browser}/0.7/target.tpk`). |
| `--binary-root PATH` | Prepend a semicolon-separated list of compiled-provider directories ahead of `TITAN_PATH_0_7` / `TITAN_PATH` and the SDK pack. Repeatable. |
| `--static` | Require archives for compiled dependencies of a Linux/macOS executable or test. Also valid with `-c`, even for roots without `main`. |
| `--source-first` | Prefer available `.titan` source dependencies over compiled providers, with compiled fallback on miss. |
| `--incremental` | Certify and reuse unchanged module objects, `--c-source` objects, and final links under `<output>/.titan-links/`. |
| `-c`, `--compile-only` | Emit owned objects only without linking. Plain non-`main`, non-`--test`, non-`--static` `-c` compiles as a prospective library (leaving installed fallback sources external). Rebuilds owned sources unless combined with `--incremental`. |
| `--no-source-records` | Omit the `.titan.source` private source record each module object normally carries. The build links and archives as usual, but its objects can never be reused or restored by a later build, so the option cannot be combined with `--incremental` or `-c`. Use it for a link-only library whose size matters, such as the [playground's browser provider](../implementation/playground-bundle.md#the-link-only-provider). |
| `--no-uv-bootstrap` | Call `main(args)` directly in standalone or `--test` executables even if `titan.uv` installs its bootstrap hook. |
| `--opt`, `--no-opt` | Turn Titan's own optimizer on or off; the last one given wins. By default it runs only in a `production` build without `--test` or `--coverage`. It folds constants and known branches, inlines small functions, also from other modules and from libraries that come with a [`.ttin` file](#output-directories), and removes repeated checks, unused work and temporary objects. It never changes what a program does, but a traceback can omit or merge inlined functions; use `--no-opt` when you need every frame. LLVM optimizes in either case. |
| `--emit-llvm` | Write textual LLVM IR (`.ll`) alongside compiled module objects (disables `--incremental` reuse for that invocation). |
| `--print-root` | Print the active Titan installation root to stdout and exit. Ignores `--target` and `TITAN_TARGET`. |

### Provider support and inspection options

| Option | Meaning |
| --- | --- |
| `--provider-support FILE` | Attach a sealed provider-support manifest (`.tps`) to a library provider build (used by SDK/provider builds; rejected outside library mode). |
| `--check-provider FILE...` | Validate compiled provider `.so`/`.a`/`.dll` files against the active `target.tpk` without building or executing target code. |
| `--provider-root DIR` | With `--check-provider`, validate provider files relative to `DIR`. |
| `--support-only` | With `--check-provider`, validate a Lua support module instead of a Titan provider. |
| `--planned-member FILE` | With `--check-provider`, verify archive member parity against a planned `.o` file. Repeatable. |

### Native compiler, linker, and C-source options

| Option | Meaning |
| --- | --- |
| `-I`, `--include-dir DIR` | Add an include directory for Clang C-FFI queries and `--c-source` files, searched before SDK headers. Repeatable, order preserved. |
| `-D`, `--define DEF` | Define a preprocessor macro `NAME[=VALUE]` for Clang C-FFI queries and `--c-source` files. Repeatable, order preserved. |
| `-L`, `--library-dir DIR` | Add a native library search directory for final links. Repeatable, order preserved. |
| `-l`, `--link LIB` | Link a native library (comma-separated lists allowed). Repeatable, order preserved without deduplication. |
| `--ldflag ARG` | Pass one linker argument (for example `--ldflag=-Wl,--as-needed`). Repeatable, order preserved. On `--target browser`, target-owned, LTO, debug, and optimization switches are rejected, and the browser-hosted compiler rejects all `--ldflag` arguments ([Browser link flags](browser-target.md#building-programs-tests-libraries-and-c-helpers)). |
| `--export-lib NAME` | Link system library `-lNAME` into a Linux/macOS provider and record it in provider `TTMD` metadata so static consumers link it automatically. Repeatable; order and repetition preserved. |
| `--export-framework NAME` | Link macOS framework `-framework NAME` into a macOS provider and record it for static consumers. Repeatable; order preserved. |
| `--c-source FILE` | Compile and certify an authored or generated C file under `<output>/.native/`, linked before `-X` payloads. Repeatable, order preserved. |
| `--print-c-objects` | With `-c` and at least one `--c-source`, print each certified object's absolute path on stdout in argument order. |
| `-X`, `--extra-object FILE...` | Carry native `.o` or `.a` payloads into linked library providers or final executables. Consumes every following non-option argument; repeatable. |

### Testing options

| Option | Meaning |
| --- | --- |
| `--test` | Source-prefer the dependency graph, discover public `test_*` functions, and link a test executable. |
| `--test-dir DIR` | With `--test`, discover test roots (`test`, `tests`, `spec`, `specs`, `*_test(s)`, `*_spec(s)`) below `DIR`. Repeatable. |
| `--test-exclude MOD` | With `--test` and `--test-dir`, exclude a discovered logical module. Repeatable. |

### Coverage options

| Option | Meaning |
| --- | --- |
| `--coverage` | Instrument selected native Titan modules with built-in relaxed-atomic LLVM line counters and emit reports on normal exit (rejected on `--target browser`). |
| `--coverage-module GLOB` | Select logical modules matching `GLOB` (`*`, `?`, repeatable); modules defining top-level `test_*` functions are always excluded even if matched. Defaults to all non-installed source modules without `test_*` functions. Requires `--coverage`. |
| `--coverage-format FMT` | Emit an additional report format alongside `coverage.gcov`: `html` (`coverage.html`), `lcov` (`coverage.info`), or `cobertura` (`coverage.xml`). Repeatable; requires `--coverage`. |
| `--coverage-root DIR` | Strip `DIR` when formatting relative source paths in LCOV, Cobertura, and HTML reports. Requires `--coverage`. |
| `--coverage-output DIR` | Directory where coverage reports are written. Requires `--coverage`. |

### Parallelism and output options

| Option | Meaning |
| --- | --- |
| `-j`, `--jobs N` | Cap concurrent module compilations within one `titanc` invocation (default: `TITAN_JOBS` or `4`). Must be a positive integer. |
| `-q`, `--quiet` | Hide build progress; stderr keeps diagnostics and native tool output. Cannot be combined with `-v` / `--verbose`. |
| `-v`, `--verbose` | Print `compiled`, `reused`, `checked`, and `published` module/output lines (and `checked <module>` under `--check-provider`) to stderr. Lowercase `-v` remains `--verbose`; use `-V` for `--version`. |

### Lint options

| Option | Meaning |
| --- | --- |
| `--lint` | Check the named modules (and `--test --test-dir` roots) and print [style diagnostics](#linting-with---lint) instead of building. |
| `--lint-enable RULE` | Turn on an opt-in rule; `--lint-enable=all` turns on every rule. Repeatable. |
| `--lint-allow RULE` | Turn a rule off. Repeatable. |
| `--lint-deny RULE` | Turn a rule on and make its diagnostics fail the run; `--lint-deny=warnings` or `--lint-deny=hints` fails every enabled rule of that severity. Repeatable. |
| `--lint-format FMT` | Diagnostic output: `human` (default) or `json`. |

### Options removed from Titan 0.6

Because Titan 0.7.0 compiles directly to LLVM IR instead of emitting C source
files, the following 0.6 C-emitter CLI switches and environment variables are
removed and rejected as unknown options if passed:

- **Removed CLI flags:** `--c-parts`, `--no-line-directives`, `--pretty-print`,
  `--print-ast`, `--cflag`, `-u` / `--lua`, `--coverage-backend`,
  `--coverage-gcov`, and `--coverage-gcovr`.
- **Removed environment variables:** `TITAN_EXTRA_CPPFLAGS`,
  `TITAN_EXTRA_CFLAGS`, `TITAN_EXTRA_LDFLAGS`, `TITAN_C_PARTS`,
  `TITAN_NO_LINE_DIRECTIVES`, `TITAN_PROBE_CACHE_DISABLE`, `TITAN_PREFIX`,
  `CLANG_FORMAT`, and `TITAN_RUNTIME_PREBUILT`.

Pass explicit `-I` / `-D` for C-FFI headers and `--c-source` files, and
`-L` / `-l` / `--ldflag` for final links instead.

### Incompatible option combinations

- `-q` and `-v` cannot be combined.
- `-c` rejects link-only options: `--exe`, `-l`, `-L`, `--ldflag`, `--export-lib`, `--export-framework`, `-X`, `--provider-support`, and `--no-uv-bootstrap`.
- `--exe` and `--no-uv-bootstrap` are valid only for standalone or `--test` executables.
- `--no-source-records` cannot be combined with `--incremental` or `-c`.
- `--print-root` cannot be combined with module names, `--lint`, `--check-provider`, or `--print-c-objects`.
- `--print-c-objects` requires `-c` and at least one `--c-source`.
- `--test-dir` requires `--test`; `--test-exclude` requires both `--test` and `--test-dir`.
- `--test` reserves `titan.test` and rejects it as an explicit root.
- `--export-lib`, `--export-framework`, and `--provider-support` require a library build and are rejected with `--exe`, `--test`, `-c`, `--no-uv-bootstrap`, or `--lint`. `--export-lib` and `--export-framework` are rejected on Windows and `--target browser`; `--export-framework` is supported only on macOS.
- `--provider-root`, `--support-only`, and `--planned-member` require `--check-provider`.
- `--coverage-module`, `--coverage-format`, `--coverage-root`, and `--coverage-output` require `--coverage`. `--coverage` requires a native target (rejected with `--target browser`) and links a test or standalone executable unless `-c` is given.
- `--lint` accepts only `-t`, `-T`, `--target-pack`, `--pack`, `--binary-root`, `-I`, `-D`, `-q`, `-v`, `--test`, `--test-dir`, `--test-exclude`, and the `--lint-*` options; every other build, link, output, or `--print-*` option is rejected. The `--lint-*` options require `--lint`.

### Selecting the target (`-T` / `--target` and `TITAN_TARGET`)

`--target` overrides `TITAN_TARGET`, including an explicit empty `--target ''`
that selects the host. Native compilation targets the host OS only; Linux,
macOS, and Windows hosts also support `browser` (see
[WebAssembly and the browser target](browser-target.md)).

| `-T` / `--target` or `TITAN_TARGET` | Effect |
| --- | --- |
| absent or empty | Select the host OS (`linux`, `darwin`, `windows`, or unlabeled native host). |
| host OS label | Same as absent. |
| `browser` | Build WebAssembly output with `wasi-sdk` and Binaryen. Requires `--output`. |
| another OS label | Error: native cross-compilation is not supported. |
| `native` | Error: `native` is a source-variant label (see [Modules](modules.md)), not a build target. |
| any other value | Error: unknown target. |

Target validation runs before source lookup. Only `titanc` reads
`TITAN_TARGET`; the language server selects targets from workspace
configuration.

## Linting with `--lint`

`titanc --lint` checks modules exactly as a build would (parsing, type
checking, and C-header analysis for `foreign import`) and then reports style
and correctness diagnostics. It generates no C, objects, providers, or
executables and takes no output locks; header analysis may still run cached C
preprocessor and probe commands.

```sh
titanc --lint -t src app.main app.store
titanc --lint --lint-enable=all --test --test-dir src/tests -t src app.main
titanc --lint --lint-deny=warnings --lint-format=json -t src app.main
```

Positional modules are dotted logical names resolved only from the `-t`
roots, never from the SDK source fallback, and `--test --test-dir` (with
`--test-exclude`) adds the [discovered test roots](#testing-options)
without building a runner. Imports resolve as usual, but only the requested
roots are linted; each diagnostic names the file (including a folder-module
contributor) that contains the construct. `-T`/`--target` selects the target's
source variants; `browser` needs the installed browser SDK. If any requested
module fails to resolve, parse, or type-check, `titanc` prints the compiler
errors, reports no lint diagnostics, and exits with status 1.

Diagnostics are sorted by file, line, column, and rule. The `human` format
prints `file:line:col: warning[rule]: message` (or `hint[rule]`); the `json`
format prints one document,
`{"version":1,"diagnostics":[{"file":…,"line":…,"col":…,"severity":"warning"|"hint","rule":…,"message":…,"denied":true|false}]}`.

Every rule has a fixed severity: the default rules report `warning`s, and the
opt-in rules report `hint`s only after `--lint-enable`. The rule options apply
strictly left to right: `--lint-enable` turns a rule on (keeping it denied if
it was), `--lint-allow` turns it off, `--lint-deny=RULE` turns it on and
denies it, and `--lint-deny=warnings` or `=hints` denies every rule of that
severity that is on at that point. An unknown rule name is an error. Individual
lines can also suppress named rules with
[in-source exceptions](#in-source-exceptions). `titanc --lint` exits with
status 1 when any invalid directive or denied diagnostic is reported, and with
status 0 otherwise, warnings included.

| Rule | Default | Reports |
| --- | --- | --- |
| `unused-local-binding` | warning | A local or loop variable that is never read or written; rename it to `_` (if it has a written initializer, the initializer still runs). |
| `unused-lambda-param` | warning | The only named parameter of a lambda when it is never used; rename it to `_`. |
| `prefer-record-call-shorthand` | warning | `Record.new(...)` where deleting `.new` gives the same call ([calling a record](records.md#calling-a-record)); keep any owner type arguments. |
| `c-number-condition` | warning | Testing a non-`_Bool` C numeric value as a condition (`if`, `while`, `repeat`, `not`, `and`, `or`), which is always truthy in Titan; compare explicitly with `~= 0`. |
| `unmatched-public-test-signature` | hint | A public `test_*` function in a module importing `test` that `--test` does not discover (it does not take exactly one `test.Context`). |
| `union-identity-equality` | hint | `==`/`~=` against a freshly constructed variant of an `async`, `uv`, HTTP mode, `reflect.Type`, or `websocket.MessageType` union: union equality is identity, so the result never changes. |
| `stdlib-import-spelling` | hint | `import "titan.<name>"` where the short standard-library spelling `"<name>"` exists. |
| `prefer-const-local-field` | hint | A non-const `local` field of any record, or any non-const field of a `local record` (other than inline C storage), that this module never assigns. |
| `prefer-const-local` | hint | A single-name local with a written initializer (excluding uninitialized and nil-defaulted declarations and inline C storage) that is read but never reassigned. |
| `boolean-option-silent-truthiness-local` | hint | An unannotated `local` or `const` initialized from a `boolean?`, which turns nil into false (preserving `const` vs `local` in the diagnostic and fix advice). |
| `tautological-boolean-test` | hint | `v is boolean` or `v is boolean?` where the written cast converts by Lua truthiness (so the test is unconditionally true); for `value`, suggests `v == true or v == false` (or `v == nil or v == true or v == false` for `boolean?`, binding complex expressions to a local first), for `boolean? is boolean` suggests `v ~= nil`, and for statically non-boolean types explains that the test always succeeds without suggesting an invalid comparison. |
| `falsy-ternary-branch` | hint | Unparenthesized `a and b or c` outside boolean conditions when `b` can statically be falsy (`false`, `nil`, `boolean`, `foreign bool`, `T?`, `value`, C pointer, or unconstrained type parameter), exempting non-`nil`-literal `T?` (for definitely-truthy `T`) when the `or` expression produces a non-optional definitely-truthy result (such as `(k <= #xs) and xs[k] or 0.0`); suggests `if ... then ... else ... end` (or `(a and b) or c` for boolean algebra). |
| `ephemeral-interface-map-key` | hint | Indexing a Map keyed by an Interface with a concrete value, which builds a new wrapper key each time. |
| `catch-reraise-resets-trace` | hint | `raise error` inside `catch`, which starts a new traceback (bare `raise` keeps it). |
| `extra-do-block-around-try` | hint | A `do ... catch ... end` that is a block's only statement, where the block could carry the `catch`. |
| `duplicate-record-literal-field` | hint | A record literal naming the same field twice. |
| `gc-finalizable-non-collectable-arg` | hint | `gc.finalizable` on a scalar, string, or raw C value, which always raises. |
| `gc-finalizable-captures-target` | hint | A finalizer lambda that captures its own target. |
| `race-any-unmanaged-losers` | hint | An inline `async.run*` argument to `async.race_*`/`any_*`, whose losing Task can never be cancelled. |
| `header-dependent-public-c-export` | hint | A public declaration whose type, including the public fields and variants of the records and unions it reaches, exposes a header-dependent C type, so importers need the same headers. |
| `dso-imported-record-literal` | hint | A raw record literal for a record from a compiled provider. |
| `dso-closed-union-case` | hint | An exhaustive `case` on a union from a compiled provider that relies on its current variant inventory for non-fallthrough or definite assignment (either without `else`, or with an `else` arm that can fall through without establishing the same termination or assignment facts). |

The last two matter when that provider is replaced independently of the code
that uses it ([Replacing shared-library dependencies](#replacing-shared-library-dependencies)).
As a conservative v1 exclusion, they and `header-dependent-public-c-export`
skip every module that defines a discovered `test_*` function, including a
module that mixes tests with production code; this does not mean such a
module has no importers.

### In-source exceptions

Suppress a named lint rule on a specific declaration or statement with a
short comment of the form:

```titan
local record Counter
  -- titan-lint: allow(prefer-const-local-field): mutated through Lua
  count: integer
  step: integer -- titan-lint: allow(prefer-const-local-field) -- assigned by tests
end
```

Multiple rule IDs are comma-separated inside `allow(...)`, and an optional
explanation follows `:` or `--`:

- **Placement.** A directive after code on the same line covers that line. A
  standalone directive covers the next code line, skipping blank lines,
  ordinary comments, and `---` documentation comment blocks; stacked standalone
  directives combine. Place standalone directives *above* `---` documentation
  comments, never inside them.
- **Strict validation.** Every directive must name valid rule IDs explicitly;
  group names `all`, `warnings`, and `hints` are rejected. `titanc --lint`
  exits with status 1 and reports
  `file:line:col: invalid titan-lint directive: ...` for syntax or rule-list
  errors—missing colons (`-- titan-lint allow(...)`), unknown verbs, unclosed
  parentheses, empty rule lists, unknown or duplicate rule IDs, unexpected
  trailing text, or empty reasons after `:` or `--`. It fails the same way for
  directives placed inside `---` documentation comments or left dangling before
  end of file or a block closer (`end`, `else`, `elseif`, `until`, `catch`,
  `when`). Ordinary comments that mention `titan-lint` without `titan-lint:` or
  `titan-lint allow(`, as well as directive text inside string literals or
  `--[[ ... ]]` long comments, are ignored.
- **Precedence with `--lint-deny`.** An in-source `allow(...)` drops matching
  diagnostics before reporting, counting, and `--lint-deny` checks, so an
  allowed line passes even under `--lint-deny=warnings`, `--lint-deny=hints`,
  or `--lint-deny=<rule>`.
- **Unused exceptions.** An `allow(...)` whose rule does not fire on that line
  never fails, so an exception for a rule that triggers only on another
  target's source variant or contributor remains safe across targets.

### Repository standard-library lint targets

In a Titan source checkout, two `Makefile` targets run `titanc --lint` over the
standard library and its test suites:

- `make titan-stdlib-lint` lints the native standard library in its build
  environment and all native test roots and helper modules under
  `spec/stdlib/titan`.
- `make titan-stdlib-browser-lint` lints the browser standard library, browser
  test owners, and helper modules under `--target browser` (requiring the
  installed browser SDK) and verifies that the native and browser lint roots
  cover every source under `spec/stdlib/titan`.

Both targets default `TITAN_LINT_FLAGS` to
`--lint-enable=all --lint-deny=warnings --lint-deny=hints`. Override
`TITAN_LINT_FLAGS` to replace the rule switches (for example,
`TITAN_LINT_FLAGS='--lint-enable=all --lint-format=json'`).

## Environment variables

### Titan variables

| Variable | Effect |
| --- | --- |
| `TITAN_ROOT` | Override the Titan SDK installation root for `titanc`, compiled programs, and Lua hosts. |
| `TITAN_PATH_0_7` | Semicolon-separated directories searched for compiled Titan providers (checked before `TITAN_PATH`). |
| `TITAN_PATH` | Fallback compiled-provider search path when `TITAN_PATH_0_7` is unset. |
| `TITANC` | Single program name or path executed with `--print-root` for the runtime SDK fallback when `TITAN_ROOT` is unset. |
| `TITAN_TARGET` | Default compilation target when `-T` / `--target` is omitted. |
| `TITAN_TARGET_PACK` | Path to a `target.tpk` manifest file (overridden by `--target-pack` or `--pack`). |
| `TITAN_BROWSER_SDK` | Override the browser SDK asset directory (default `<root>/lib/titan-browser/0.7`). |
| `TITAN_BUILD_PROFILE` | Build profile used when building an SDK (`production` default, or `validation`); consumer builds follow the active `target.tpk` pack's profile. |
| `TITAN_JOBS` | Default `--jobs` cap (fallback: `4`). |
| `TITAN_SYSTEM_INCLUDES` | Semicolon-separated absolute host system include directories for native packs without a sysroot (Linux native discovers default Clang system include directories automatically when unset). |
| `TITAN_NODE` | Node 26+ executable used for source-rock bootstrapping and `titan-browser-run`. |

### Toolchain variables

| Variable | Effect |
| --- | --- |
| `TITAN_CLANG`, `TITAN_LLD`, `TITAN_AR` | Override the Clang driver (`clang`), LLD linker (`ld.lld`), and archiver (`llvm-ar`) used for `--c-source`, linking, and archiving. On `--target browser` with `WASI_SDK_PATH` set, `$WASI_SDK_PATH/bin/{clang,wasm-ld}` take precedence over `TITAN_CLANG` and `TITAN_LLD` (`TITAN_AR` still overrides `llvm-ar`). |
| `TITAN_CLANG_RESOURCES` | Override the Clang resource directory (`clang -print-resource-dir`) passed to C-FFI queries and `--c-source` compiles. |
| `TITAN_LLVM_WORKER`, `TITAN_CLANG_WORKER` | Override the LLVM replay worker (`libexec/titan/0.7/llvm-worker`) and Clang FFI query worker (`libexec/titan/0.7/query`). |
| `WASI_SDK_PATH` | Active `wasi-sdk` 34 root (`$WASI_SDK_PATH/bin/clang`, `wasm-ld`, `llvm-ar`) for `--target browser`; when set, its `clang` and `wasm-ld` take precedence over `TITAN_CLANG` and `TITAN_LLD`. |
| `BINARYEN_ROOT`, `WASM_OPT` | Active Binaryen `version_134.a` root (`$BINARYEN_ROOT/bin/wasm-opt`) or explicit `wasm-opt` executable for `--target browser`. |
| `TITAN_OFFLINE` | `1` forbids installing `titan-browser` to [download](installation.md#the-browser-lua-and-sdk) a missing `wasi-sdk` or Binaryen. `titanc` never downloads anything. |


### Flag ordering

For C-FFI queries, `--c-source` compilation, and final links, `titanc`
assembles flags directly from the active `target.tpk` pack and explicit CLI
switches (never shell-tokenized `TITAN_EXTRA_*` strings):

1. Target-pack target triple, CPU/feature flags, sysroot, profile flags, and pack defines.
2. Command-line `-D` and `-I` switches in written order.
3. Target-pack and Clang resource `-isystem` directories, followed by host system includes (on native packs without a sysroot).
4. For final links: invocation inputs (Titan objects, `--c-source` objects, `-X` payloads), external provider and pack runtime archives, exported provider link inputs (`--export-lib` / `--export-framework`), command-line `-L`, `-l`, and `--ldflag` switches in written order, pack startup objects for programs, and pack link inputs last.

## Output directories

Pass `-o DIR` (or `--output DIR`) so generated files stay out of your source
tree and different configurations stay isolated:

```sh
titanc -o out/release app.main
titanc -o out/tests --test app.tests
./out/tests/app/tests
```

`DIR` is always a directory; `titanc` creates missing parent directories as
needed. Compiled object files mirror the source hierarchy relative to the
selected `--tree` root without writing into the source tree. Target variants
(`app/main.linux.titan`) always produce logically named outputs
(`out/app/main.o`, `out/app/main`), while diagnostics and tracebacks report
the actual source file.

Paths relative to `out/` on Linux and macOS:

| Source for `app.main` | Compiled object (plus `.ll` with `--emit-llvm`) | Library provider pair | Standalone program |
| --- | --- | --- | --- |
| Flat `app/main.titan` | `app/main.o` | `app/main.so`, `app/main.a` | `app/main` |
| Folder `app/main/main.titan` | `app/main/main.o` | `app/main.so`, `app/main.a` | `app/main__main` |

- The folder program's `__main` suffix avoids colliding with the `app/main/`
  source directory.
- On **Windows**, library builds emit one DLL (`app/main.dll`), and standalone
  or `--test` builds emit a single executable at
  `out/bin/<logical-module>.exe` (with `__main` for folder roots) linking all
  app-owned modules directly into the `.exe`—no per-app DLL is created (see
  [Windows](windows-build.md)).
- With Titan's optimizer (`--opt`, or a `production` SDK), a library build also
  writes `app/main.so.ttin` and `app/main.a.ttin` (`app/main.dll.ttin` on Windows,
  only `app/main.a.ttin` for the browser) if the library has small public functions
  that its users could inline. Ship each file next to its library. It is optional:
  programs work the same without it, and one that does not match its library is
  ignored.
- On **browser**, library builds emit `out/app/main.a` and no `.so`, and programs emit
  `out/app/main.mjs`, `out/app/main.wasm`, `out/app/main.wasm.trace.gz`, and
  `out/app/main.wasm.map` (see [Browser target](browser-target.md)).
- Omitting `-o` writes compiled objects beside each source file and places
  final outputs relative to the working directory. However, when a build
  actually selects an installed `.titan` source through the implicit SDK
  source fallback (`<root>/lib/titan/0.7`), `-o`/`--output` is required:
  `titanc` refuses (naming the logical module) rather than writing or locking
  in that implicit fallback root. Builds that do not select an installed
  source keep their existing behavior.

`--output` selects write locations only; it does not add `out` to provider
search paths. To consume a library built under `out`, pass `--binary-root out`
or add `out` to `TITAN_PATH_0_7` (or install it into the SDK with
`titan-install`; see
[Packaging and distributing modules with LuaRocks](modules.md#packaging-and-distributing-modules-with-luarocks)).

On POSIX hosts (Linux and macOS), `\` is an ordinary filename character rather
than a directory separator, and Titan's path handling never reinterprets it as
`/`. Output directories (`-o`/`--output`) and `--c-source` paths containing
literal backslashes work with Clang, including under `--incremental`.
Because Clang's POSIX Make dependency writer rewrites `\` to `/` in C
dependency reports, `--c-source` files whose transitive C headers contain
literal backslashes on POSIX run uncertified when dependency resolution is
ambiguous.

### Choosing the executable path (`--exe`)

`--exe PATH` sets the exact destination for a standalone or `--test`
executable, resolved relative to the current working directory (not relative
to `-o`). Passing `--exe` without a valid standalone or `--test` target
reports `--exe is only valid when compiling a standalone or test executable`
followed by the exact reason (a `main` with the wrong signature instead of
`({string}): integer`, a non-function `main`, or no root defining `main` when
`--test` was not passed):

```sh
titanc --incremental -o out --exe out/my-app app.main
titanc --incremental -o out --test --exe out/my-tests --test-dir tests
```

On Windows, `.exe` is appended case-insensitively if absent and the single
executable (carrying all app-owned modules) is written directly to `PATH` with
no companion application DLL.

### Compiler-managed state inside `-o`

| Path | Role |
| --- | --- |
| `out/.titan-build.lock` | Exclusive OS lock (`flock` / `LockFileEx`) serializing concurrent `titanc` runs on local filesystems. If `--exe` points outside `out`, that directory is locked too. |
| `out/.native/` | Compiled objects (`.o`), incremental certificates (`.cert`), and dependency files (`.d`) for `--c-source` files. Use `--print-c-objects` to obtain their paths. |
| `out/.titan-links/` | Per-target final-link certification records (`TLC\1`), binding canonical output inventories, exact SHA-256 output digests, target-pack/SDK assets, and local tool identities so app and test binaries share `out/`. |
| `out/.titan-target` | Target isolation marker written by `--target browser` (`browser`). Prevents mixing native and browser artifacts in one output root. |

For every module `<stem>`, `titanc` owns `<stem>.o` (plus any companion C-FFI
adapter object and optional `<stem>.ll` under `--emit-llvm`). Do not place
hand-written files at those names.

## Module lookup and the Titan path

### Source versus compiled lookup order

Explicit positional command-line roots—for a library, program, `-c`, explicit
`--test`, or `--exe` build—always resolve to source **only** under the authored
`--tree` roots (default `.`), never through the implicit installed source
fallback `<root>/lib/titan/0.7`. If a requested root exists only as installed
source, `titanc` rejects it and directs you to compile from a source checkout
with `--tree`. Explicit source imports (`import "pkg.mod.titan"`) also require
source. Ordinary `import` statements inside a valid authored root resolve in
this order:

| Mode | Search order |
| --- | --- |
| Default | 1. Shared providers (`.so`/`.dll`) on `--binary-root` / the Titan path -> 2. Static providers (`.a`, Unix executable builds only) on `--binary-root` / the Titan path -> 3. Source (folder then flat) on authored `--tree` roots, then read-only `<root>/lib/titan/0.7` |
| `--static` *(executables/`-c`, Unix only)* | 1. Static providers (`.a`) -> 2. Source on authored `--tree` roots, then read-only `<root>/lib/titan/0.7`; no shared-provider fallback (rejected on final no-main library outputs) |
| `--source-first` or `--test` | 1. Source on authored `--tree` roots, then read-only `<root>/lib/titan/0.7` -> 2. Compiled providers according to the selected mode |

Authored source roots come from `--tree` (default `.`). Passing `--tree`
replaces the default `.` without disabling the read-only implicit SDK fallback
`<root>/lib/titan/0.7` for ordinary imports. That fallback applies on both
native targets and `--target browser` (where `<root>/lib/titan/0.7` is searched
for `.titan` source only, selecting `.browser.titan` and shared `.titan`
variants normally; native compiled providers there are never eligible for
browser builds). `--test-dir` scans only the specified directory inside an
authored `--tree` root and never scans the installed SDK automatically.
Whenever a build selects an installed source through the fallback—even when a
library build only checks it—`-o`/`--output` is required so generated files land
in the caller's output directory by logical module name without writing or
locking inside the implicit SDK root. In a library build (including plain
non-`main`, non-`--test`, non-`--static` `-c`), an ordinary public `import`
selected from the implicit installed source fallback (including under
`--source-first`) is checked against its public interface and public layouts
and stays external rather than entering the library provider (explicit `.titan`
collaboration across that installed-source library boundary is rejected). Native
library providers carry only their authored `--tree` modules (plus explicit
non-Titan `-X` payloads); browser library archives likewise leave external
installed sources outside the archive while retaining browser's preexisting
separate archive composition for compiled browser dependencies.

When a consumer application or `--test` executable imports prebuilt libraries
whose reached logical members recorded dependencies from installed source,
`titanc` satisfies each module once through ordinary single-owner lookup for
the active target and build mode—with no redundant user `import`—either
compiling authored or installed source once into the application (requiring
`--output` for this lookup only when installed fallback source is selected or
on `--target browser`) or selecting a compatible standalone provider, canonical
common-prefix bundle, or already-carried archive/bundle member without
rebuilding the library. Explicit `.titan` imports remain strictly source-only;
unreached siblings impose no additional logical build demand. Missing owners,
malformed claimed providers, conflicting physical owners, and cross-boundary
cycles are diagnosed at build time, while ABI and used-interface compatibility
are also verified on binding/initialization when a shared provider is replaced
after linking. For the full per-target, upgrade, editor, and bare-Lua rules,
see [Source-only modules](modules.md#source-only-modules).

Within each compiled format, lookup is **path-root first, shallowest prefix to
exact module**. For logical module `a.b.c`, one directory is probed as:

```text
a.so       -> a/b.so       -> a/b/c.so
```

An earlier path root containing `a/b.so` shadows `a/b.so` in later roots even
if the earlier file does not contain `a.b.c`, while an unrelated ancestor file
still allows advancing to `a/b/c.so`. A candidate that claims `a.b.c` but has
corrupt, incomplete, or incompatible metadata is an error rather than a miss.

### The Titan path

A Titan path is a semicolon-separated list of directories (not `?` templates).
Titan checks `TITAN_PATH_0_7`, then `TITAN_PATH`, then the built-in default
(at compile time, `--binary-root` directories are prepended ahead of that
list). An explicitly empty variable searches nothing. Two tokens have special
meaning:

- `;;` inserts the default path at that position (`TITAN_PATH_0_7='out;;'`
  searches `out` first, then the defaults).
- `!` expands once to the directory of the running executable (following
  symlinks).

| Searcher | `!` resolves to | Default path |
| --- | --- | --- |
| `titanc` (compile time) | Directory of the `titanc-driver` executable | `.;<root>/lib/titan/0.7` |
| Standalone programs, Lua hosts, independent `lua.Lua` states (run time) | Directory of the running executable | `!;!/../lib/titan/0.7`, then SDK fallback |

The runtime default deliberately omits `.`: a program's working directory does
not supply compiled providers.

When a runtime search using the default path (or `;;`) misses every directory,
Titan attempts one **SDK fallback** per Lua state:

1. If `TITAN_ROOT` is set and non-empty, search `<TITAN_ROOT>/lib/titan/0.7`.
2. Otherwise run `<TITANC> --print-root` (default `titanc`, invoked directly
   without a shell and without `LUA_INIT`/`LUA_INIT_5_5`) and search
   `<printed root>/lib/titan/0.7`. On Windows, a bare `TITANC` name searches
   `PATH` only, never the current directory.

The fallback lets development executables built into `out/` find the installed
standard library when `titanc` is on `PATH`. Deployed applications should
place providers beside the executable or in `../lib/titan/0.7` (or build with
`--static`) rather than relying on the fallback.

## Shared, static, and multi-module providers

### Provider naming and grouping

When no requested root declares `function main(args: {string}): integer`,
`titanc` builds a library provider named from the **longest common sequence of
complete dotted components** across the requested roots:

| Requested roots | Provider | Outputs (Linux / macOS) |
| --- | --- | --- |
| `geom` | `geom` | `geom.so`, `geom.a` |
| `geom.point` | `geom.point` | `geom/point.so`, `geom/point.a` |
| `geom.shape geom.draw` | `geom` | `geom.so`, `geom.a` |
| `a.b.left a.b.right` | `a.b` | `a/b.so`, `a/b.a` |
| All 26 `titan.*` standard roots | `titan` | `titan.so`, `titan.a` |

Roots with no common component (for example `titanc client server`) fail before code
generation; compile unrelated libraries in separate invocations. Authored
transitive source dependencies from `--tree` are linked into the provider
without changing its name; external installed-source dependencies are checked
without being linked into the library provider.

Grouping modules into one physical provider does not merge them: each logical
module keeps its own exports, private state, initialization guard, nominal
identities, and `require` name. Loading `a.b.left` initializes only `a.b.left`
and its imports, not `a.b.right`.

The bare logical module name `titan` is reserved for the Lua support module
loaded by `require "titan"` (`lib/lua/5.5/titan.so` or `titan.dll`). A
physical provider named `titan` (such as the standard library's `titan.so` and
`titan.a`) is valid and holds `titan.*` modules, never a logical `titan`
module.

### Paired `.so` / `.a` outputs and `--static`

On Linux and macOS, library mode validates and publishes matching `.so` and
`.a` providers atomically—if linking or validation fails, previously published
files stay untouched. Static `.a` and shared `.so`/`.dll` providers are
self-describing: each module's object embeds a `TTMD` protobuf metadata
envelope (`.titan.meta` for its public interface, nominal layouts, and link
metadata; and `.titan.source` for incremental certification unless
`--no-source-records` is passed), so no sidecar file is needed.
On macOS, `titanc` can consume universal `x86_64`/`arm64` `.a` providers and
selects the active compiler's slice.

Build a library or canonical bundle by listing its source roots, for example
`titanc --tree src -o out pkg.left pkg.right`. The pair contains those
modules and their authored source helpers from `--tree`, not any selected
external compiled provider or external installed-source dependency. An external
installed-source dependency is checked against its public interface and left
external for the consuming application to compile once. An external compiled
dependency must have a shared provider to build a native pair; an archive alone
is not sufficient. `--static` is not a library-production mode.

A default application may still use an archive when no shared provider
claims its import, and compiles any source-only dependencies required by
reached members of its selected libraries once into the application (under
`--output` whenever an installed fallback source is selected). To link the
full Titan dependency closure of an executable or test on Linux and macOS, use
`titanc --static -o out app`. An application module compiled from source
(including a source-only dependency materialized for a prebuilt library)
satisfies any reached prebuilt member's import of that module. Otherwise every
reached compiled module, including a prebuilt library's private imports, must
have an archive. A missing archive is a build error, even if its shared
provider exists. Rebuild older archives that lack the import inventory. Dormant
siblings in a multi-module archive are not loaded or extracted, and impose no
source build, just because another member was selected.

Direct imports still require the exact physical owner. A prebuilt library's
external import (including an external source-only dependency compiled by the
application) can instead bind to the executable's linked copy after ABI and
used-declaration checks, without initializing modules early or exposing unused
modules to Lua `require`. Shared consumers of an external owner reuse the first
initialized compatible provider in the state; physical carrying conflicts still
fail. `--static` does not request the system linker's `-static` flag: system
libraries such as libc can remain dynamic.

The closure covers the executable's Titan `import` declarations, not
modules explicitly loaded at runtime. A plugin loaded through Lua
`require` can still load its own shared dependencies in a `--static`
executable.

Native payloads passed with `-X` are carried into both `.so` and `.a`
providers in command-line order (child archives are flattened into the
generated `.a`, and metadata-bearing Titan objects are rejected on `-X`).
Common final-link inputs—Titan's target-pack runtime and backtrace archives,
`liblua.a`, and plain `-L`/`-l`/`--ldflag` switches—are not copied into
package archives and are supplied once at final link. When a Linux or macOS provider
depends on system libraries or macOS frameworks that static consumers must also
link, pass `--export-lib NAME` (or `--export-framework NAME` on macOS) when
building the provider: `titanc` links them into the provider and records them
in its metadata so `--static` executables (and archive-consuming links) replay
those flags automatically in producer-grouped dependency order. In particular,
when Titan is installed in system-OpenSSL mode, a `--static` executable using
`titan.ssl` supplies the OpenSSL link flags at final link.

### Standalone executables

When exactly one requested source root declares the exact signature
`function main(args: {string}): integer`, `titanc` links a standalone
executable instead of a library provider. Declaring `main` in more than one
requested root is an error.

- `args[1]` through `args[#args]` hold user command-line arguments (the
  program name is excluded).
- The returned integer becomes the process exit status.
- An uncaught error prints the message and unified Titan/Lua traceback to
  stderr and exits non-zero.
- Modules linked from source or `.a` archives are embedded directly; modules
  selected from `.so`/`.dll` providers load dynamically along the runtime
  Titan path.
- Each initialized module registers its loader in `package.preload`, so Lua
  code running inside the program can `require` any initialized embedded
  module without loading another file.
- `--no-uv-bootstrap` runs `main(args)` directly instead of letting `titan.uv`
  wrap program entry.

### Loading compiled libraries from Lua

Lua reaches compiled Titan modules through Titan's package searcher. A plain
Lua host installs it once with `require "titan"`; standalone Titan programs
and `lua.Lua` states already have it installed:

```sh
TITAN_PATH_0_7='out;;' \
  lua -e 'require "titan"; local left = require("a.b.left"); print(left.version())'
```

Never add Titan provider directories (`lib/titan/0.7` or `out`) to
`package.cpath`: Lua's built-in C searchers run before Titan's searcher and
would open provider files without Titan's compatibility checks.

## Running with a stock Lua

On Linux and macOS, compiled Titan modules load in an unmodified stock Lua
5.5.1 interpreter (built with the default numeric configuration). Point
`LUA_CPATH_5_5` at Titan's support module and point `TITAN_PATH_0_7` (or
`TITAN_ROOT`) at the providers:

```sh
export LUA_CPATH_5_5="$ROCKS_TREE/lib/lua/5.5/?.so;;"
export TITAN_PATH_0_7="$ROCKS_TREE/lib/titan/0.7;;"
lua -e 'require "titan"; assert(require("titan.string"))'
```

Titan modules keep all mutable state per Lua state, so one loaded provider can
serve multiple independent Lua states in the same process. Modules remain tied
to Lua 5.5's exact internal layout; see [A stock Lua tree](installation.md#a-stock-lua-tree)
for linking against a stock Lua source tree and
[The Lua DLL and C helpers](windows-build.md#the-lua-dll-and-c-helpers) for
Windows.

## Replacing shared-library dependencies

A compiled consumer can load a newer replacement of a separate `.so` or `.dll`
provider without being rebuilt, provided the replacement keeps the exact
declarations that consumer relies on. Replacing source or `.a` dependencies on
disk has no effect on code already linked into a binary.

Within one Lua state, the first initialized provider for a logical module is
canonical. Later dynamic imports check their assumptions against that
initialized module rather than opening a second copy—so a dynamically loaded
plugin importing a module already embedded in its host uses the host's
instance. Checks run at load time; replacing a file on disk never hot-reloads
a running Lua state.
On Linux, macOS, and Windows, a standalone or `--test` executable can also
supply an application-linked copy (on Windows, from the application's provider
DLL behind the launcher) before a dynamic import opens a separate provider
file. Replacing a file on disk cannot replace that linked copy.

Source-only obligations follow two separate rebuild rules:

- **Editing an installed source-only module itself:** Compatible implementation
  or private-dependency edits require rebuilding only the consuming application;
  prebuilt libraries that depend on that source do not need rebuilding.
- **Changing a compiled library's source-only obligations:** If a compiled
  library is replaced with a build that adds, removes, or changes which
  source-only modules it requires—even with an unchanged public type
  interface—rebuild any compiled intermediate libraries that forward those
  obligations (`titanc --incremental` detects the change automatically).

| Declaration used by consumer | Must stay identical in replacement |
| --- | --- |
| Function | Erased parameter/result types, parameter names, variadic input, flexible return shape. |
| Public `foreign function` | Exact C parameter/result types and parameter names. |
| Module variable | Erased type and `const`/mutable status (declaration order may change). |
| Record | Nominal identity and the complete ordered list of public field names, erased types, and `const` status. |
| Union | Nominal identity and the complete ordered list of public variant names and named payload parts. |
| Interface | Nominal identity and every ordered field and method signature (including parameter names). |
| Concrete method or static function | Signature and parameter names, only if the consumer uses that member (including implicitly via an Interface conversion). |

Key rules for safe replacements:

- **Unused exports and declaration order:** Adding or removing unused exports
  or reordering functions and variables does not break consumers.
- **Erased runtime compatibility keys:** ABI 3 checks compare counted binary
  runtime keys (`TAK\1`) computed over erased parameter/result types and formal
  value parameter names. Type-parameter names (`T` vs `U`) may change—and an
  unconstrained generic such as `function identity<|T|>(item: T): T` can even
  be replaced by `function identity(item: value): value`—without breaking an
  unchanged dynamic consumer, while constraint changes (`<|T: View|>`) or
  value parameter renames fail load-time checks. (Compiler `TTMD` public
  interfaces retain all declared generic schemes and constraints for
  typechecking and `--incremental` certification.)
- **Private record fields and constructors:** Adding, removing, or changing
  `local` record fields is safe for consumers that only read/write public
  fields or call `Record(...)` / `Record.new(...)`. However, consumers that
  construct the record with a raw `{ ... }` literal, pass one of their own
  functions to the generated constructor inside a module-variable initializer,
  or fuse fresh native C storage into the record require the record to keep all
  fields public and keep the default generated `new`.
- **Private union variants and `case`:** Adding or reordering `local` variants
  preserves public tags and is safe unless the consumer relied on complete
  coverage of the closed union to prove non-fallthrough or definite assignment
  (for example, returning from or assigning a typed uninitialized local in
  every `when` arm without an `else`, or with a falling-through `else` that
  does not establish the same termination or assignment facts). Adding an
  explicit `else` that returns, raises, or loops forever (a `break`ing `else`
  still locks when every `when` arm returns)—or, when the `when` arms
  themselves can fall through, an `else` that assigns the required
  locals—avoids that dependency.
- **Type aliases:** Removing or retargeting a public alias referenced by a
  consumer fails load-time checks even if the new target has identical fields.

## Incremental and separate compilation

Passing `--incremental` reuses certified module objects (`.titan.source`
records inside `.o`), `--c-source` objects (`.cert` + `.d` under
`<output>/.native/`), and final links (`.titan-links/`) whenever every
observable input still matches. Unchanged owned modules are restored without
re-running LLVM codegen; only modules whose inputs changed compile across up
to `--jobs` concurrent tasks. In a library build with external installed
source-only dependencies, `titanc` checks those external sources in memory
while owned library objects and the final provider hit their certificates—no
orphan `.o` file is written for external installed sources.

| Invocation | Behavior |
| --- | --- |
| `titanc -o out app.base app.feature` | Compile all owned source modules afresh and link. |
| `titanc -o out --incremental app.base app.feature` | Reuse unchanged source objects (including roots), compile only misses, and reuse or relink the target. |
| `titanc -o out -c app.feature` | Rebuild every owned module in the closure to objects (leaving external installed sources unemitted for non-`main` library roots); skip linking. |
| `titanc -o out -c --incremental app.feature` | Certify and reuse unchanged owned objects (including roots); compile only misses. |
| `titanc -o out -c --incremental --c-source helper.c` | Certify or compile standalone C helper objects without Titan roots. |
| `titanc -o out -c --incremental --print-c-objects --c-source helper.c` | Same as above and print each certified object's absolute path on stdout. |

### What `--incremental` tracks

A cached module object is reused only when all of the following match:

- **Own sources:** flat vs folder layout, selected target variants, folder
  contributor membership, and file contents (touching timestamps without
  changing bytes stays a hit; switching to a byte-identical target variant
  rebuilds because the reported filename changes).
- **Target pack and build options:** active `target.tpk` build key (covering
  target ABI, profile, runtime archives, and compiler/LLVM worker settings),
  `-I`/`-D` foreign configuration, and `--test` mode.
- **Transitive C headers:** exact Clang query observations (resolved paths,
  content SHA-256 digests, and search-path shadowing misses) for every header
  reached by `foreign import`.
- **Dependencies:** public `TTMD` interface (and private interface for
  explicit `.titan` source imports), nominal layouts, resolved provider
  bindings of direct imports and contextually reached nominal owners, and
  external source-only obligations folded into a compiled module.
  Implementation-only edits inside a producer module—including compatible
  implementation edits inside an external installed source-only dependency—do
  not recompile its importers, whereas a change in a dependency's external
  source-only obligations invalidates compiled intermediates that forward them.
- **Final links (`out/.titan-links/`):** linked module objects, `--c-source`
  objects and their exact Clang tool identity, `-X` payloads, target-pack and
  browser SDK assets, local linker/archiver/optimizer tool identities,
  discovered test cases, and final output files and digests on disk. Pure
  relink changes reuse existing module objects without recompiling Titan
  sources. Links with opaque native flags (`-L`, `-l`, `--ldflag`),
  `--export-lib`/`--export-framework`, or opaque linker environment variables
  (`LIBRARY_PATH`, `COMPILER_PATH`, `LD_RUN_PATH`, `GCC_EXEC_PREFIX`,
  `DYLD_*`) bypass link-cache reuse conservatively.

Pass `-v` to inspect compiled, reused, checked, and published results on
stderr:

```text
reused app.model
compiled app.view
published out/app
```

On POSIX hosts, `--incremental` preserves exact certification for
`-o`/`--output` directories and `--c-source` inputs whose paths contain literal
backslashes. `titanc` also revalidates the resolved `--c-source` Clang tool
identity across preprocessing, compilation, and publication, aborting on
mid-build tool replacement instead of certifying mismatched objects.

### Single-invocation Make integration

Because `titanc --incremental` tracks the full import graph, C headers, flags,
and `--c-source` files itself, a `Makefile` does not need per-module `.o`
rules or header lists. Mark `titanc` recipes `.PHONY`:

```make
TITANC ?= titanc
TITAN_JOBS ?= 4
TITAN_FLAGS = --static --incremental --opt --output build -j $(TITAN_JOBS) \
  -I include --c-source src/native_helper.c

.PHONY: all app tests test clean
all: app

app:
	$(TITANC) $(TITAN_FLAGS) --exe build/app app.main

tests:
	$(TITANC) $(TITAN_FLAGS) --test --exe build/app-tests --test-dir tests

test: app tests
	./build/app-tests

clean:
	rm -rf build
```

Application and `--test` builds can share `build/`: unchanged production
modules without `test_` functions compile once, while each binary keeps its
own link certificate under `build/.titan-links/`. Both builds need the same
optimizer setting for that. With a production SDK, the default is `--opt` for an
application but `--no-opt` with `--test` or `--coverage`, and without an explicit
flag each switch between the two would compile the shared modules again. The
example passes `--opt` to both; use `--no-opt` if you prefer test tracebacks with
every frame. Under `make -j2 test`,
`build/.titan-build.lock` serializes the two `titanc` invocations cleanly. Keep
`TITANC` a single executable name or path (never a command with arguments)
because GNU Make exports it to recipes and Titan's runtime SDK fallback may
invoke it directly.

Tests that import a module's source (`import "app.model.titan"`) are an exception.
Such a module is compiled differently for them, so in a shared directory it is
compiled again whenever you switch between the application and its tests. With
`--opt`, so are modules that may contain copies of its functions. Give the tests
their own directory, such as `build/tests`, to avoid this.

If you need separate compile-only and link steps (for example to precompile
modules or inspect certified `--c-source` object paths), pair `-c --incremental`
with a final `--incremental` link passing link-only flags (`--exe`, `-L`, `-l`,
`--ldflag`, `-X`, `--no-uv-bootstrap`):

```sh
titanc -o out --static -c --incremental app.helper
titanc -o out --static -c --incremental app.main
titanc -o out --static --incremental --exe out/bin/app app.main
```

Compile-only builds with a `main` root, `--test`, or `--static` use prospective
executable composition (compiling required source dependencies as for the
corresponding executable—under `--output` when an installed fallback is
selected—and with `-c --static` checking the complete import closure even for a
helper without `main`). Plain `-c` on non-`main` roots without `--test` or
`--static` uses prospective library composition: it emits only owned library
objects, leaves external installed fallback sources unemitted, and enforces the
library explicit-`.titan` boundary, so a subsequent `--incremental` library
link reuses those objects directly. None of these `-c` modes publishes a final
provider or executable; pass the same provider-selection and compile options in
both steps, including `--static` and `--test` when applicable.

## Build profiles, parallelism, and build output

### Build profiles

`TITAN_BUILD_PROFILE` selects the build profile sealed into a `target.tpk`
installation (`production` by default, or `validation`):

| Profile | LLVM & C compilation | Debug info | Typical use |
| --- | --- | --- | --- |
| `production` (default) | LLVM `default<O2>` (and `-O2` for `--c-source`) | DWARF 4 line info | Everyday builds and releases (keeps full Titan backtraces with compact binaries) |
| `validation` | LLVM `default<O0>` (and `-O0 -g` for `--c-source`) | Full DWARF 4 line info without inlining | Debugging, sanitizers, and compiler/stdlib test runs |

Use separate SDK prefixes when maintaining both profiles side by side, or
select an alternate pack explicitly with `--target-pack DIR`. On
`--target browser`, `production` also runs Binaryen `wasm-opt -O2 --stack-check`
(skipping inlining/duplicate-function passes on `--test` images), whereas
`validation` runs `wasm-opt --stack-check --coalesce-locals` without `-O2`,
which saves engine stack and keeps every frame; see
[Browser build profiles](browser-target.md#build-profiles).

### Parallelism

`-j N` / `--jobs N` / `TITAN_JOBS` (default `4`) caps concurrent module
compilations within one `titanc` invocation. Generated code, object bytes,
and diagnostic order never depend on `N`.

### Build output

`titanc` writes progress, diagnostics, usage errors, and verbose events to
stderr, keeping stdout clean for `-h` / `--help`, `-V` / `--version`,
`--print-root`, `--print-c-objects`, and `--lint` reports.

| Mode | Selection | Stderr output |
| --- | --- | --- |
| Live | Default when stderr is a TTY, `TERM` is not `dumb`, and `MAKEFLAGS` does not advertise a GNU Make jobserver | Interactive spinner and status rows showing per-module phases (`checking`, `lowering`, `compiling`) and link phases (`linking`, `optimizing`), or what the build does between modules, using UTF-8 glyphs on UTF-8 Unix locales (ASCII on Windows or non-UTF-8 locales) and ANSI color unless `NO_COLOR` is nonempty. |
| Plain | Default when stderr is not a TTY, `TERM=dumb`, under a GNU Make jobserver, or with `-v` / `--verbose` | Line-oriented progress (`-v` adds `compiled`, `reused`, `checked`, and `published` lines). |
| Quiet | `-q` / `--quiet` | Diagnostics and native tool output only. |

## Native source coverage

Titan 0.7.0 includes built-in native source-line coverage directly in the LLVM
compiler and runtime—requiring **no `gcov`, no `gcovr`, and no Python**.

Pass `--coverage` on a native `--test` or `--exe` build (or `-c` for separate
`.coverage/` object files):

```sh
# Assumes app.tests imports at least one non-test app.* module (for example app.core)
titanc --test --incremental --coverage \
  --coverage-module 'app.*' \
  --coverage-root "$PWD" \
  --coverage-output out/coverage/report \
  --coverage-format lcov --coverage-format html \
  -o out/coverage --exe out/coverage/app_tests app.tests
./out/coverage/app_tests
```

- **Instrumented modules:** `--coverage-module GLOB` selects logical module
  names with `*` and `?` (repeatable). Modules defining top-level `test_*`
  functions and synthetic runner modules (`titan.test.runner`,
  `titan.coverage.runner`) are **always excluded**, even when matched by an
  explicit `--coverage-module` glob (so `app.tests` in the example above must
  import at least one matching non-test `app.*` module, or selection fails as
  empty). When `--coverage-module` is omitted, Titan instruments every
  non-installed source module in the build graph without `test_*` functions.
- **Separate objects:** coverage-instrumented objects are written under a
  `.coverage/` sibling directory so plain and instrumented builds never collide
  in the same `--output` tree.
- **Reports:** coverage reports are emitted **only when the test or program
  exits with status `0`** (nonzero exits return immediately without writing
  reports). On exit status `0`, Titan writes `coverage.gcov` to
  `--coverage-output` (printing the covered/executable line summary to stdout)
  and emits any requested `--coverage-format` companions: `coverage.info`
  (`lcov`), `coverage.xml` (`cobertura`), and `coverage.html` (`html`). Legacy
  `--coverage-backend`, `--coverage-gcov`, and `--coverage-gcovr` flags are
  removed.
- **Browser target:** `--coverage` is native-only and rejected with
  `--target browser`.

For compiler internals, record formats, and build-coordinator architecture,
see [Driver and toolchain](../implementation/driver.md),
[Incremental compilation](../implementation/incremental-compilation.md),
[Binary compatibility](../implementation/binary-compatibility.md), and
[Native coverage](../implementation/native-coverage.md).
