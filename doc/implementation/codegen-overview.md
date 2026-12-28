# Code generator: overview

In Titan 0.7.0, code generation is a multi-stage **LLVM 23.1 (ABI 3)**
pipeline implemented in Titan under `src/titan-compiler/` and paired with a
small C/C++ LLVM/Clang replay bridge in `src/bridge/`:

```
checker.CheckedModule
  │  lower.build (src/titan-compiler/lower/)
  ▼
semantic tir.TirModule  ──►  verifier.semantic (src/titan-compiler/verifier/)
  │  physical.lower (src/titan-compiler/physical.titan, src/titan-compiler/abi/)
  ▼
physical tir.TirModule  ──►  verifier.physical  ──►  verifier.VerifiedModule
  │  llvm.open + Emitter:emit (src/titan-compiler/llvm/)
  ▼
TLB\1 binary command stream framed over TLE\2
  │  src/bridge/llvm_replay.c (+ src/bridge/clang.cpp for C-ABI adapters)
  ▼
native ELF / Mach-O / COFF or WebAssembly .o (public TTMD emitted; private source record via objects.seal)
```

No LLVM C++ object ever crosses into Titan code, and no C source file is
generated for ordinary Titan modules. Only C-FFI boundaries whose exact
platform C calling convention belongs to Clang (by-value C structs/unions,
variadic C calls, compound-literal macros, and exported `foreign function`
wrappers) emit small companion C adapter translation units compiled by
`src/bridge/clang.cpp` over `TLE\2`.

---

## Compiled module ABI

ABI 3 (`TITAN_BUILD_ABI3`, ABI version string `"3"`) is defined jointly by:

- `src/titan-compiler/abi/` (`abi.titan`, `helpers.titan`, `keys.titan`,
  `layout.titan`, `raw.titan`): physical representations (`abi.Rep`), calling
  convention plans, runtime helper signatures, and canonical erased `TAK\1`
  structural keys.
- `src/titan-compiler/target.titan` and `src/bridge/target_layout.c`: exact
  Lua 5.5.1 structure sizes and field offsets (`lua_State`, `CallInfo`,
  `StkIdRel`, `StackValue`, `TValue`, `Udata`, `TString`, `Table`) probed by
  Clang and sealed into `target.tpk`.
- `titan-runtime/abi3_entry.{h,c}`, `titan-runtime/abi3_values.{h,c}`, and
  `titan-runtime/abi3_codecs.c`: the C runtime entry, module activation,
  value/nominal/scope helpers, and wire-codec primitives.

### Upgrading the pinned Lua

Because LLVM-emitted instructions load Lua 5.5.1 fields at exact offsets from
`target.tpk`'s `runtime_layout`, every compiled provider is bound to the exact
Lua 5.5.1 target pack that built it (`TargetSpec.abi_key`). Upgrading the
pinned Lua version requires updating `lua-5.5.1/`, regenerating `target.tpk`
(`scripts/target_pack.mjs`), and rebuilding all providers.

---

## Anatomy of a generated object

`src/titan-compiler/llvm/provider.titan` emits one LLVM module and one `.o`
file per compiled Titan module (any Clang C-ABI adapters produced by
`llvm/adapters.titan` / `src/bridge/clang.cpp:522–535` are linked directly
into that LLVM module before object emission; `llvm/worker.titan:62` returns
an empty companions list). A module with logical name `a.b` uses mangled
prefix `a_b_` (dots and hyphens replaced by `_`).

### Generated names

- **Public Titan function / method / static bodies:** named via
  `cmodel.public_entry(module, qualified_name)` (internal linkage for lambdas:
  `<prefix>lambda_<ordinal>_titan`).
- **Entry wrappers:** internal `<stem>_titanentry_lua` and
  `<stem>_titanentry_strict`, paired with a counted `TAK\1` callable key
  `<stem>_key`. A private function has them only if it [can become a
  value](#private-functions-without-entries).
- **Outlined protected bodies:** `<ordinary>__protected_<ordinal>` emitted by
  `llvm/protection.titan` for `catch` / `defer` / `in` regions.
- **Module protocol exports:** public `<prefix>abi`, `<prefix>abi_value`,
  `<prefix>types`, `<prefix>layouts`, `<prefix>runtime`, `<prefix>init`,
  `<prefix>symbols`, and `luaopen_<stem>`, plus hidden `<prefix>source_owner`
  used as the process-wide physical module identity token for `in <token>`
  state scopes.

### Private functions without entries

Lua, closures, reflection and transfers reach a function through its entry
wrappers. A private function that is only called directly needs none, so
`Image:provider` (`llvm/provider.titan`) emits its body and its traceback name and
leaves out the wrappers, the closure, and the rows for reflection and transfer.
Those rows come from one list, so they stay in step.

A private function keeps its entries if any of these holds:

- a body of the module, after optimization, reads it as a value or binds it as a
  method (`Image:value_functions`);
- it constructs a variant of a private union, which `titan.reflect` can call. The
  public `new` of a private record keeps its entries too, although reflection does
  not list it today;
- another module of the build imports the source (`import "m.titan"`), because that
  module may use any private function as a value.

The build finds source importers in its resolved import graph (the generated test or
coverage runner does not count, because it calls only public functions) and passes the answer
to `llvm.emit_in_build`. `llvm.emit_lowered` has no graph, so it keeps every entry.
The answer is part of the [object
recipe](incremental-compilation.md#configuration-toolchain-and-target-pack-certificates).

### Storage and visibility

Module-private helpers, entry wrappers, string pools (`.titan.pool`, up to
65,535 counted literals), reflection tables, codec vectors, and transfer
manifests have internal linkage and are reached only through the module's
`TitanRuntimeModule` descriptor and `<prefix>symbols` resolver. Externally
visible symbols include the seven protocol exports (`_abi`, `_abi_value`,
`_types`, `_layouts`, `_runtime`, `_init`, `_symbols`), `luaopen_<stem>`,
public Titan native bodies (`<prefix>ℳ_<name>_titan`), the `<prefix>ttmd`
public metadata symbol, and public `foreign function` C-ABI exports.

### Mixed-source line attribution

`llvm/llvm.titan` attaches DWARF `DISubprogram` and `DILocation` records
directly from each `source.Span` (`span.file.display_path`, line, column) as
commands stream through `TLB\1` into `src/bridge/llvm_replay.c`. For multi-file
folder modules, every contributor file carries its own `DIFile` scope, and
`llvm/provider.titan` registers each native function and raw function display
name via `abi.Helper.trace_function()` so `libbacktrace` (native) and
`browsertrace` (`.wasm.trace.gz` on browser) attribute frames to exact
`.titan` files and lines.

---

## The Titan native function and its calling convention

`src/titan-compiler/abi/abi.titan` classifies every Titan type into a physical
representation `abi.Rep`:

| Titan type | `abi.Rep` | Pass / return convention |
| --- | --- | --- |
| `nil`, `boolean` | `i32` | Direct scalar (`i1` normalized to `i32` at block/call boundaries) |
| `integer` | `i64` | Direct 64-bit signed integer |
| `float` | `f64` | Direct IEEE-754 double |
| `string`, `{T}`, `{K:V}`, nominal (`record`/`union`/`interface`), `owned` | `collectable` (`ptr`) | Direct pointer to GC object (`TString*`, `Table*`, `Udata*`) |
| `value`, callable, generic parameter, boxed option `T?` | `boxed` (`TValue`) | Indirect via caller-allocated rooted `TValue` slot |
| Native C option (`foreign` scalar/enum `?`) | `pointer` | Indirect via caller-allocated native option snapshot |
| Direct C scalar (`bool`, `char`, `<=32b` int, `float`) | `i32` | Direct (`float` bitcast to `i32` with no NaN quieting) |
| Direct C 64-bit integer / `double` | `i64` / `f64` | Direct |
| Direct C pointer (except `pack:lobject.h` `Udata*`) | `pointer` | Direct pointer (`pack:lobject.h` `Udata*` → `collectable`) |
| C aggregate, `long double`, `pack:lobject.h` `TValue` | `pointer` / `boxed` | Indirect aligned snapshot |

Every Titan native function receives a flattened hidden prefix before its
erased user parameters:

```
(L: ptr, callee_module: collectable, callee_closure_or_null: collectable,
 [receiver], erased_inputs..., [vararg_desc, vararg_start],
 [first_indirect_dest], extra_result_dests_2..n, [flex_dest, wanted])
   -> first_direct_result | void
```

- The first fixed result returns directly when its `abi.Rep` is direct;
  otherwise it writes through `first_indirect_dest`.
- Fixed results `2..n` write through caller-supplied destination slots.
- Open/flexible tails write through `(flex_dest, wanted)`.
- Functions with protected regions (`#ir.regions > 0`) receive `uwtable` and
  protect cleanup through outlined helpers (`llvm/protection.titan`).

---

## Three entry roles per first-class Titan function

Every first-class Titan function (top-level function, method, static, or
lambda) compiles into three cooperating entries (`src/titan-compiler/llvm/entries.titan`):

1. **Native body (`<body_name>` or `<prefix>lambda_<n>_titan`):** takes the
   unboxed ABI 3 physical calling convention above; used for direct static and
   same-module/resolved-provider calls.
2. **Coercive Lua entry (`_titanentry_lua`, `lua_CFunction`):** installed as
   the Lua-callable closure entry when Lua calls Titan. Validates tags and
   performs Lua-interop coercions (for example integral float → `integer`,
   truthy/falsy → `boolean`), then calls the native body and pushes results
   onto `L`.
3. **Strict Titan entry (`_titanentry_strict`, `lua_CFunction`):** invoked for
   indirect calls through `value` or strict dynamic boundaries. Enforces exact
   Titan types (rejecting floats for `integer` and non-booleans for `boolean`,
   and [looking through Interface wrappers](interfaces.md#reading-a-concrete-type)
   for a record or a union) before calling the native body.

Both `_titanentry_lua` and `_titanentry_strict` carry `uwtable | noinline | nomerge`
so backtraces identify the exact entry boundary.

### Calling function values

`src/titan-compiler/llvm/closures.titan` lowers indirect calls through Titan
function values:

- A Titan closure (`CClosure`) carries its module object, counted `TAK\1`
  callable key, native body pointer, and strict entry pointer in reserved
  closure upvalues (`titan-runtime/abi3_values.c`).
- When a call site's expected `TAK\1` key matches the closure's key (fast
  path), the call dispatches directly to the native body pointer without
  boxing arguments onto the Lua stack. A module emits one key per signature
  (`Image:call_type`) and shares it among its functions, lambdas, bound methods,
  relays and call sites. `Image:dispatch` therefore first compares the address of
  the key in line. `titan_callable_mode` compares the bytes if it differs, which
  is usual for a closure of another module. A method's own closure is separate,
  because its key also names the receiver.
- When calling a foreign Lua function, an adjusted wrapper, or a mismatched
  closure, execution falls back through the Lua stack (`lua_callk`) or
  target-tagged adjustment wrapper (see
  [Closure adjustment wrappers](closure-adjustment-wrappers.md)).

---

## Closures and captured variables

`src/titan-compiler/llvm/closures.titan` and `llvm/captures.titan` implement
lexical closures over Lua `CClosure` objects:

- Immutable (`const`) captures whose binding is never reassigned are stored
  directly in closure upvalues.
- Mutable captured bindings (`StorageClass.captured_cell()`) are allocated in
  single-slot capture boxes anchored in Lua GC roots so outer scopes and inner
  closures share updates safely across garbage collections.
- Reading a capture or a box does not check it (`Image:captured`). Compiled code
  wrote the value with `Image:box_capture`, at the same type. A
  [transfer](transfer-library.md#abi-3-closure-authority) checks the captures
  that it restores.
- Top-level functions with zero captures are materialized once during module
  initialization via `abi.Helper.restore_empty()` and stored in the module's
  user-value slots (`lua_setiuservalue`).

### Cross-state closure transfer metadata

When a module defines transferable closures, `llvm/closures.titan` emits a
`TitanTransferModule` descriptor exposed through `<prefix>symbols` under
`__titan_transfer_manifest`. Each transferable definition owns one 7-field
`TitanTransferEntry` (`titan-runtime/transfer.h`):

- `native`, `strict`, `coercive` function pointers,
- `capture_count`,
- `callable_key` (`const TitanStringConst *` pointing to the immutable `TAK\1` key),
- `project` and `restore` callbacks for snapshotting and rehydrating captures
  in a destination `lua_State` (see [Transfer library](transfer-library.md)).

---

## The module protocol

Every compiled Titan module exports a fixed C-level protocol (`llvm/provider.titan`
and `titan-runtime/abi3_entry.c`):

- `<prefix>abi` / `<prefix>abi_value`: returns ABI version `"3"`.
- `<prefix>types` / `<prefix>layouts`: returns the module's serialized `TTMD`
  public interface blob.
- `<prefix>runtime`: returns the module's static `TitanRuntimeModule` struct
  (`name`, `abi_key`, `init`, `member_count`/`members` sorted by name then
  kind with counted `TAK\1` keys, `schema_count`/`schemas`, and `transfer`
  `TitanTransferModule`).
- `<prefix>symbols(const char *name)`: image-local resolver returning pointers
  for `<prefix>abi`, `<prefix>abi_value`, `<prefix>runtime`, `<prefix>init`,
  public native bodies, raw function entries, `__titan_reflection`
  (`TitanReflectionModule`), `__titan_codecs` (`TitanCodecModule`), and
  `__titan_transfer_manifest` (`TitanTransferModule`).
- `<prefix>init(lua_State *L)`: initializes and caches the per-`lua_State`
  module `Udata`:
  1. Calls `titan_runtime_begin(L, view, resolver, payload_size, slots, &fresh)`.
     If the module is already initialized in `L`, returns the cached owner
     immediately.
  2. Otherwise binds imported modules (`titan_runtime_import` /
     `titan_source_import`), installs module variable storage, initializes
     interfaces/witnesses, binds raw imports and imported record/union
     metatables, initializes the string pool (`titan_init_string_pool`),
     registers trace function display names, installs top-level closures,
     installs own record/union metatables and statics, and installs array
     writers.
  3. On `--target browser`, emits link-gated marker calls to
     `env.titan_browser_vfs_linked` (when importing `titan.lua` or calling
     `titan.os.cwd`/`chdir`) and `env.titan_browser_process_linked` (when
     importing `titan.lua` or calling `titan.os.spawn`).
  4. Calls `titan_runtime_publish(L, view, module)` to elect the canonical
     per-state winner and install Lua `__index`/`__newindex` accessors.
  5. If this activation won publication (`published == module`) and the module
     has a root `do ... end` initializer, runs `<prefix>initialize(L, module, NULL)`.
- `luaopen_<stem>(lua_State *L)`: Lua `require` entry point delegating to
  `titan_runtime_open`.

### Lua entries and ABI, type, and layout metadata

`llvm/reflection.titan`, `llvm/reflection_rows.titan`, `llvm/reflection_c.titan`,
and `llvm/union_reflection.titan` emit static, read-only `TitanReflectionModule`
arenas (`__titan_reflection`) describing every record, union, interface, field,
variant, and C enum (`TITAN_TYPE_C_ENUM = 25u`) with zero `luaL_loadbufferx`
evaluation at runtime. `llvm/codecs.titan` emits companion `TitanCodecModule`
tables (`__titan_codecs`) paired with the exact same arena pointer.

---

## Static vs dynamic dependency wiring

`llvm/imports.titan` and `llvm/launcher.titan` separate static linking from
dynamic provider loading.

### The linked provider set

For standalone executables, `llvm/launcher.titan` emits a lexicographically
sorted `titan_linked_entries` table passed to `titan_entry_catalog` and
registers every statically linked module via
`titan_module_preload(L, name, len, luaopen_<stem>, <stem>_symbols)`.

- **Static imports:** resolve directly through the image's preloaded resolver
  table without touching `dlopen` or `TITAN_PATH_0_7`.
- **Dynamic imports (native only):** call `titan_runtime_import` to load the
  provider DSO through `titan_path.c`, verify its `TitanRuntimeModule` ABI 3
  version and every consumer-used `TAK\1` member key, and cache resolved slots
  in the importing module's `Udata` (see
  [Binary compatibility](binary-compatibility.md)).
- **Canonical-first ordinary imports vs. same-image `.titan` source imports:**
  in ABI 3, ordinary non-`.titan` imports (`import "p"`)—even when co-linked in
  the same image—never depend on private layout slots of a co-linked copy:
  every call and slot binds dynamically through `TitanRuntimeImport` (carrying
  `TitanRuntimeRequirement` rows) with full runtime compatibility checks
  against the canonical `Udata *owner` (binding safely when an already-canonical
  provider is compatible, and rejecting an incompatible one with
  `"incompatible member ..."`). By contrast, explicit `.titan` source imports
  (`import "p.titan"`) invoke `titan_source_import`, which copies the
  `TitanRuntimeImport` and sets `edge->direct` to the module's hidden
  `<prefix>source_owner()` result, enforcing exact physical provider identity
  via `edge->direct != module` (`titan.c`) and refusing cross-DSO private reuse
  with `"source import '...' found canonical module state from a different
  physical provider"` (`dli_fbase` / `HMODULE` only verify whether a guessed
  resolver belongs to the same image before falling back to disk search).

---

## User-value allocation

Each Titan module `Udata` allocates a fixed array of traced Lua user-value
slots (`slots` passed to `titan_runtime_begin`) plus a native byte payload
(`payload_size`):

- Traced slots hold: module variables (including scalars, stored boxed via
  `llvm/globals.titan`), top-level function closures, imported module `Udata`
  references, record/union/interface metatables and statics tables, string
  literal pool table (`pool_slot`), and array writer closures.
- Native payload bytes hold `TitanModuleData` plus resolved imported module
  and member pointers (`llvm/imports.titan`); atomic raw function binding cells
  (`TitanRuntimeRequirement.raw_binding`) are image-local globals.

- Nominal `record` and `union` instances likewise allocate Lua `Udata` with
  traced user-value slots for GC-managed fields and a trailing native byte
  block for unboxed scalar/C fields (see
  [Native nominal storage](nominal-storage.md)).
