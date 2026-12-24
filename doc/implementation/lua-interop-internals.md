# Lua interop internals

Titan compiles against the pinned **Lua 5.5.1** ABI so Lua code can `require`
Titan modules, call Titan functions, read/write Titan records and Arrays, and
pass Lua functions into Titan seamlessly. Related chapters:

- value representations and GC: [Values and GC](values-and-gc.md);
- error traces and pinning: [Error handling](error-handling.md#runtime-trace-model);
- standalone program startup: [Driver](driver.md#linking-a-standalone-program);
- user-facing contract: [Lua interop](../language/lua-interop.md).

---

## The two Lua-stack entries (`llvm/entries.titan`)

Every first-class Titan function, method, static, or lambda emits two
`lua_CFunction` wrappers alongside its native ABI 3 body
([Anatomy of a generated object](codegen-overview.md#anatomy-of-a-generated-object)):

- **`_titanentry_lua` (coercive Lua entry):** invoked when Lua calls a Titan
  function (or through a module table / record statics `__call`). Applies
  Lua-friendly dynamic coercions on arguments (for example integral floats
  accepted for `integer`, truthiness for `boolean`), calls the native body,
  and pushes results onto `L`.
- **`_titanentry_strict` (strict Titan entry):** invoked when Titan calls a
  callable value across an untyped `value` boundary or adjusted relay
  ([Closure adjustment wrappers](closure-adjustment-wrappers.md#source-lua-entry-and-target-strict-relay)).
  Enforces exact Titan runtime types (rejecting floats for `integer` and
  non-booleans for `boolean`).

Both wrappers carry `uwtable | noinline | nomerge` and read arguments from
`CallInfo.func` reloaded after any potentially stack-moving call:

- **The closure:** `titan_lua_entry_unwrap` follows the last capture of an
  adapter, which shares its source's Lua entry, to the closure with this native
  body. `titan_strict_entry_carrier` and `titan_strict_adapter_carrier` check the
  header of the closure that arrives as the hidden first argument. They only read
  the closure's own fields, never the manifest or the registry.
- **Arguments:** each parameter converts into its physical
  [`abi.Rep` carrier](values-and-gc.md#the-c-type-map), raising located
  declaration-site diagnostics (`titan_entry_wrong_type`,
  `titan_entry_nonintegral`) on mismatch.
- **Results:** fixed results push in order after `luaL_checkstack`; flexible
  return tails collect up to 200 trailing elements via `TitanVarg*`
  ([Flexible returns](flexible-returns.md#lua-stack-entries)) and variadic
  inputs collect extra stack arguments into a `TitanVarg*` descriptor
  ([Variadic parameters](variadic-parameters.md#lua-entry-vararg-collection)).
- **Indirect calls from Titan to Lua (`llvm/relays.titan`):** when a callable
  value is not a key-matched Titan closure, Titan calls it through `lua_callk`
  on the Lua stack ([Calling function values](codegen-overview.md#calling-function-values),
  [Choosing the Lua VM result request](flexible-returns.md#choosing-the-lua-vm-result-request)).

---

## Dynamic boundary conversion

`src/titan-compiler/llvm/values.titan` and `llvm/entries.titan` handle every
Lua ↔ Titan value conversion
([Type relations and boundaries](type-relations-and-boundaries.md#dynamic-coercion),
[Values and GC](values-and-gc.md#wrap-and-unwrap-at-the-boundary)):

- **Strings, Maps, Arrays, nominals:** share Lua 5.5.1's native `TString*`,
  `Table*`, and `Udata*` directly with zero copying. Dense Arrays enforce
  element types on Lua writes through their installed `.array.writer.<slot>`
  closure ([Dense Arrays](dense-arrays.md#representation-contract)).
- **Records, unions, and interfaces:** expose instance metatable `__index` /
  `__newindex` hooks (with `__call` installed on the **statics proxy**
  metatable for public constructors, not on nominal instances) via
  `titan_runtime_publish`, `record_install`, `union_install`, and
  `interface_install`
  ([Record constructors](record-constructors.md#lua-namespace-calls),
  [Interfaces](interfaces.md#four-dispatch-paths),
  [Unions](unions.md#generated-case-dispatch)).
- **Write barriers:** mutating traced fields or module variables from Lua
  enters generated `_set_<name>` accessors (`llvm/globals.titan`) that validate
  the incoming value before writing the UV slot and emit `titan_value_barrier`
  ([Values and GC](values-and-gc.md#5-write-barriers-back-for-userdata-and-tables-forward-for-closures)).

---

## Four shared-library loading paths

1. **Lua `require "mod"` via `titan_path.c`:** `luaopen_titan` installs
   Titan's package searcher, which locates `<mod>.so`/`.dll` (or its canonical
   prefix provider) along `TITAN_PATH_0_7` / `TITAN_PATH` / SDK fallback,
   verifies ABI `"3"`, and invokes `luaopen_<prefix>`.
2. **Titan `import "mod"` (dynamic native provider):** `<prefix>init` calls
   `titan_runtime_import`, loading and verifying the provider via `titan_path.c`
   and `TitanRuntimeModule` without polluting Lua's `package.loaded`.
3. **Standalone executable / static archive (`titan_linked_entries`):**
   `llvm/launcher.titan` registers every statically linked module via
   `titan_module_preload` and `titan_entry_catalog` so both Titan imports and
   Lua `require` resolve directly from the in-image catalog without `dlopen`
   ([Driver](driver.md#linking-a-standalone-program),
   [Static compiled modules](static-compiled-modules.md#three-way-validation)).
4. **Independent `lua.new()` states:** each new `lua_State` receives its own
   module activation table and preload snapshot; module state is strictly
   per-`lua_State` and never shared across states.

---

## The registry footprint

`titan-runtime/` keeps per-`lua_State` runtime state in Lua registry entries
using both dedicated string keys defined in `titan-runtime/titan.h`
(`TITAN_BT_STATE_KEY`, `TITAN_ENTRIES_KEY`, `TITAN_LINKED_MODULES_KEY`, etc.)
and private static C address keys:


- Canonical per-state module `Udata` cache (indexed by logical module name).
- Registered trace function display table and pinned error traceback slot.
- Private closure transfer entry index (weak module keys so failed
  initializers cannot pin memory).
- Active `titan_scope` publication table and `titan.browser` state record (on
  browser targets).

---

## Safety summary

- Lua callers can never forge a nominal metatable or bypass `const` module
  variables, `const` record fields, or `const {T}` frozen Arrays: metatables
  are protected and write accessors validate before mutating.
- Stack growth during Lua callbacks or metamethods never leaves dangling
  pointers: ABI 3 entries and runtime helpers rebase stack offsets via
  `savestack` / `restorestack` and reload `CallInfo.func`.
- Failed module initialization rolls back provisional activations cleanly via
  the to-be-closed activation guard below the module root in
  `titan_runtime_begin` / `titan_runtime_publish`.
