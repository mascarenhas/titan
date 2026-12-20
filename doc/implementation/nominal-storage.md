# Native nominal storage

Every Titan `record` and `union` instance is a single Lua 5.5.1 full userdata
(`Udata`) divided into two contiguous regions:

1. **Traced user-value slots (`Udata.uv[0 .. uv_count - 1]`):** hold every
   GC-managed field (`string`, `{T}`, `{K:V}`, `record`, `union`, `interface`,
   `owned`, `value`, callable, boxed `T?`, generic parameter, or `pack:lobject.h`
   `Udata*`/`TValue`) so Lua's generational GC traverses them directly with
   zero custom C mark hooks.
2. **Native byte payload (`Udata` trailing bytes, `size` bytes at `alignment`):**
   holds unboxed scalar and embedded C fields (`integer`, `float`, `boolean`,
   `nil`, C scalars, C pointers, C fixed arrays, embedded C structs/unions,
   `titan_scope`, and—for `union`s—the leading integer variant tag) with zero
   boxing overhead.

In Titan 0.7.0, nominal layout calculation is owned by
`src/titan-compiler/abi/layout.titan` (consumed during `physical.titan`
lowering and verified in `metadata/validate.titan`), and emission lives in
`src/titan-compiler/llvm/{records,unions,placement,memory}.titan`.

---

## Layout calculation (`src/titan-compiler/abi/layout.titan`)

`abi/layout.titan` computes `types.Layout(owner, uv_count, size, alignment,
fields)` exclusively from target-probed facts in `target.TargetSpec.runtime_layout`
(`lua_Integer`, `lua_Number`, `int`, `size_t`, `_Bool`, `char`, `float`,
`double`, `long double`, `UValue`, `TValue`) and Clang-probed
`cmodel.CRecordLayout` extents—never host `sizeof` or `alignof`:

- **Public prefix rule:** public fields are laid out in declaration order
  before any `local` fields so external binary consumers reading public fields
  observe stable offsets/slots when private fields change (validated by
  `TitanRuntimeModule` at load time).
- **Traced vs. native classification:** each field produces either
  `types.Storage.traced(slot)` (0-based UV index) or
  `types.Storage.native(offset, size, alignment)` (0-based byte offset inside
  the `Udata` native payload, aligned via `aligned(offset, alignment, limit)`).
- **C storage safety (`Plan:c_extent`):** rejects incomplete C structs,
  flexible array members, C arrays containing traced Lua objects, or nesting
  deeper than 128 (`LayoutError`) before any code is emitted.

---

## Direct fresh constructor storage

When allocating a new `record` (`llvm/records.titan`, `llvm/placement.titan`)
or `union` (`llvm/unions.titan`):

- `titan_new_nominal_udata(L, size, nuv, metatable, base_off, slot_depth,
  union_tag)` (`titan-runtime/titan.h:1087`) allocates the `Udata` once with
  exact `nuv` (guarded by compile-time layout limits and asserted in
  `titan_new_nominal_udata`), `size`, and optional `union_tag`, anchoring it
  on `L` at `base_off`/`slot_depth`.
- Traced fields write directly into `Udata.uv[slot]` (with `titan_value_barrier`
  when mutating an existing instance); native scalar and embedded C fields
  write directly into `payload + offset` via LLVM loads/stores or `memcpy`,
  never allocating temporary heap boxes.
- For `union`s, each constructed instance has the **exact extent of the active
  variant** (`abi.variant_layout`, never a max envelope across variants): byte
  `0` of the native payload holds the `unsigned int` variant tag (0-based,
  public variants first), followed by that variant's erased native payload
  fields and exact `uv_count` traced slots.

---

## Native owners and callback access

Embedded C fields inside a `record` (including `titan_scope`, libuv handles,
or C structs passed by pointer to C libraries) live at a fixed byte offset
inside the owning `Udata`'s native payload (`llvm/scopes.titan:Flow:scope_address`):

- Because Lua never moves a `Udata` once allocated, obtaining a pointer to an
  embedded C field produces a stable native address for as long as the owning
  `Udata` remains reachable from a real Lua-visible owner root (such as a
  rooted stack slot, module/registry reference, or Lua-rooted handle table—a
  retained C pointer alone does not keep a `Udata` alive across GC).

- Passing an embedded C field pointer into a C function or callback never
  exposes `Udata` internals outside the declaring module; `titan.reflect`
  projects public native fields using the read-only `TitanReflectionModule`
  field offset metadata (`llvm/reflection.titan`).
