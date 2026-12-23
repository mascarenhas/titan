# FFI internals

In Titan 0.7.0, `foreign import "stdio.h"` is driven directly by **Clang 23.1**
rather than a Lua C parser or on-disk `.ffi.h` / `.titan.h` headers. The FFI
subsystem has four cleanly separated layers:

1. **Detached C type model (`src/titan-compiler/cmodel.titan`):** immutable,
   target-exact `CType`, `Prototype`, `CRecordLayout`, `FieldStep`, `CField`,
   `Origin`, `TypeDef`, `Header`, `Environment`, `Unit`, `Query`,
   `Observation`, `Answer`, `Queries`, and `Adapter` descriptors with
   normalized structural equality (`CType:same`). No live Clang AST or host
   `sizeof` ever crosses into the compiler.
2. **Clang query worker (`src/titan-compiler/clang/` ↔ `src/bridge/query.cpp`,
   `src/bridge/query_main.cpp`):**
   - `clang.open(pack, tools)` speaks the **`TCQ\6`** binary framing protocol
     to `libexec/titan/0.7/query` (or the `compiler.clang` browser host binding
     in the portable Wasm compiler, with a 16 MiB reply bound).
   - Queries run in one ordered Clang 23.1 translation unit compiled in `-std=c99`
     mode against the active `target.tpk` triple, CPU/features, sysroot, pack
     includes, `-I`/`-D` flags, and source-relative quoted header lookup.
   - The worker records every virtual filesystem file read (with SHA-256
     digest) and every negative include-path miss as `cmodel.Observation` rows
     for `--incremental` certification, evaluates constant object-like macros
     via Clang's `EvaluateAsRValue`, resolves enum underlying carriers, and
     extracts struct/union/bit-field layouts and calling conventions.
3. **Checker C slices (`src/titan-compiler/checker/c_*.titan`, `foreign.titan`,
   `raw.titan`, `state_scopes.titan`, `adapters.titan`):** typecheck C types,
   calls, casts, operators, struct/union literals, `owned` storage, `foreign
   function` bodies, and `in` state scopes against `cmodel.Answer` data.
4. **C-ABI adapters (`src/titan-compiler/llvm/adapters.titan` ↔
   `src/bridge/clang.cpp`):** for C calls, by-value C aggregates, variadics,
   macro/expression accesses, and `foreign function` C-ABI shims whose exact
   platform C calling convention belongs to Clang, `llvm/adapters.titan`
   encodes compact binary structural witnesses (`c_adapter`, `c_prototype`,
   `c_type`, `Worker:clang_unit`) and sends them alongside the `TLB\1` stream
   over **`TLE\2`**. `src/bridge/clang.cpp:522–535` compiles those adapter
   shims and links them directly into the LLVM module **before** object
   emission (`llvm/worker.titan:62` returns an empty companions list; ABI 3
   does not emit a separate adapter `.o` file per translation unit).

---

## Stored query answers

A long-lived host can keep C answers between runs. `clang/answer.titan` encodes
one `cmodel.Answer` and restores it without loss:

```titan
function clang.encode_answer(destination: target.TargetSpec, questions: const {cmodel.Query},
                             answer: cmodel.Answer): diagnostic.Result<|string|>
function clang.decode_answer(destination: target.TargetSpec, questions: const {cmodel.Query},
                             bytes: string): diagnostic.Result<|cmodel.Answer|>
```

- **Format:** `TCA\1`, a SHA-256 of the rest, the target's ABI key, the origin
  roots, then the answer as `TCQ\6` encodes it. The same `Reader` in
  `clang/decode.titan` reads both, with the same limits. A change to that
  encoding must also change `answer_format`.
- **Refusals:** truncated or altered bytes, another format or target, and an
  answer to different questions each return one `foreign` issue. The encoder
  refuses facts that the format would lose or change. It does not repeat the
  protocol's other checks, because a query service has already made them: an
  answer built by hand that breaks one is refused by `decode_answer`.
- **What the caller must key:** the bytes don't identify the
  `cmodel.Environment` or the questions' spans. Store an answer under its
  environment and questions, and before using it check that every
  `Observation` still holds: a resolved header has the same digest, and a
  missing one is still missing.

---

## Ordered C environments and virtual `.ffi.h` origins

`cmodel.Environment` collects a module's ordered `cmodel.Header` directives
(each written with a quoted Titan string such as `foreign import "stdio.h"` or
`foreign import "local.h"`, plus ordered source-module C `type` aliases as
`cmodel.TypeDef` entries) together with its `-D` defines,
`-I` include roots, and logical root-map `key`:

- Direct `.titan` source imports propagate their ordered C headers into the
  importing module's `cmodel.Environment` while retaining each directive's
  `origin` file for quoted `#include` resolution.
- `Environment:unit(pack, tools)` synthesizes an in-memory `cmodel.Unit`
  whose virtual filename is `<module>.ffi.h`. No `.ffi.h` or `.titan.h` file
  is ever written to disk.
- `cmodel.Environment.key` hashes logical include-root roles and target ABI
  rather than physical mount paths, keeping metadata relocatable.

### Header support files

Because `src/bridge/query.cpp` and `src/bridge/clang.cpp` consume in-memory
`cmodel.Unit` buffers directly, Titan 0.7.0 emits zero generated `.ffi.h` or
`.titan.h` support headers on disk. Pack C headers (`titan.h`, `titan/ffi.h`, `titan/scope.h`, `titan/browser.h`,
and pinned Lua 5.5.1 / dependency headers) live under
`<root>/lib/titan/0.7/include/{runtime,lua,deps}` (and
`<root>/lib/titan-browser/0.7/include/{runtime,lua}` for browser) and are
passed as `-isystem` directories from `target.tpk`.

---

## Forward and reverse C-ABI adapters

`cmodel.Adapter` has two variants (`src/titan-compiler/cmodel.titan:461–464`,
emitted via `src/titan-compiler/llvm/adapters.titan`):

- **`Adapter.forward(symbol, callee, proto, extras)`:** bridges from LLVM-emitted
  Titan code into an external C function, function pointer, or function-like
  macro. `src/bridge/clang.cpp` emits a C-ABI shim (linked into the LLVM
  module before object emission) taking aligned pointer snapshots for
  indirect/aggregate parameters and results, and calling the real C callee
  with the platform's exact C ABI (SysV AMD64, Win64, AAPCS64, or
  `wasm32-wasip1`), including variadic `extras` promotions and calling
  convention attributes (`stdcall`, `fastcall`, `vectorcall`, `win64`, `sysv64`,
  `regparm`, `no_caller_saved_registers`, `cmse_nonsecure_call`).
- **`Adapter.reverse(symbol, implementation, proto, public)`:** bridges from
  external C callers into an LLVM-emitted `foreign function` body (`public = true`
  for public exports, `false` for local raw functions).

- **Named C expression accesses (`llvm.Access`):** reads or takes the address
  of C globals or object-like/lvalue macros through typed adapter helpers.

Simple direct scalar/pointer C calls that need no Clang struct/variadic
lowering are called directly from LLVM IR without generating an adapter shim.

---

## Platform constraints and failure modes

- **Target mismatch:** `clang/clang.titan:Client:resolve` rejects requests
  whose `TargetSpec` (`abi_key`, `triple`, `data_layout`) differs from the
  opened `TargetPack` (`ClangTarget`).
- **Browser target environment scrubbing:** when `pack.spec.object_format` is
  `wasm()`, `Client:resolve` passes `clean_env = true` to `bridge.exchange`,
  scrubbing ambient host `CPATH`/`C_INCLUDE_PATH`/`CCC_OVERRIDE_OPTIONS` so
  host system headers never leak into `wasm32-wasip1` C-FFI queries.
- **Size and nesting bounds:** `cmodel.declarator` and `llvm/adapters.titan`
  cap C type nesting at `48`, C prototypes at `65,535` parameters, and
  `TCQ\6` / `clang_unit` frames at `16 MiB`.
- **Missing query service:** attempting to typecheck a module with
  `foreign import` when `queries == nil` fails cleanly with `MissingQueries`
  rather than silently degrading C types.
- **Exported scope storage:** `State:public_type` (`checker/records.titan`)
  refuses a public record field, union part, or function that holds a
  `titan_scope` by value (`PrivateCType`), because importers cannot lay it out.
  A `local` field, a pointer, an `owned *titan_scope`, and a
  `titan_scope_token` still export. So does a header aggregate that contains a
  scope, since its importers include the header.
- **C aggregates in logical operators:** a struct or union has no truth value,
  so `State:condition` refuses one where a boolean is required
  (`ConditionType`). `and` with a left side that can be falsy yields `nil`, so
  `State:logical` also refuses a struct, union, or fixed array on its right
  (`LogicalType`). An array without an extent is a pointer and stays valid.
- **Cross-module C type identity:** `cmodel.Origin` tags every `struct`,
  `union`, `enum`, and `typedef` with its logical root-map role and relative
  header path (for example `pack:lobject.h` for Lua's `TValue`/`Udata` vs. a
  user's unrelated `struct TValue`), preventing accidental aliasing.
