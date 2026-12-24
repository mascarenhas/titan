# Values and garbage collection

Every ordinary Titan value lives on **Lua 5.5.1**'s heap and obeys Lua's
generational/incremental garbage collector. In Titan 0.7.0, value
representations and GC invariants are enforced jointly by:

- `src/titan-compiler/abi/abi.titan` (physical `abi.Rep` carriers),
- `src/titan-compiler/physical.titan` (root slot assignment, home placement,
  and barrier placement on physical `tir.TirModule`),
- `src/titan-compiler/verifier/` (`memory.titan`, `storage.titan`,
  `placement.titan` — static verification of every GC root, barrier, and
  non-moving boundary before LLVM emission),
- `src/titan-compiler/llvm/{values,memory,protection,entries,body}.titan`, and
- `titan-runtime/abi3_values.{h,c}` and `titan-runtime/titan.{h,c}`.

---

## The C-type map

`abi/abi.titan` maps each Titan type to its ABI 3 physical representation
(`abi.Rep`):

| Titan type | `abi.Rep` | Lua 5.5.1 runtime representation |
| --- | --- | --- |
| `nil`, `boolean` | `i32` | `0` / `0` or `1` (`LUA_TNIL`, `LUA_VFALSE`/`LUA_VTRUE` when boxed) |
| `integer` | `i64` | `lua_Integer` (`LUA_VNUMINT`) |
| `float` | `f64` | `lua_Number` (`LUA_VNUMFLT`) |
| `string` | `collectable` (`ptr`) | `TString *` (`LUA_TSTRING`) |
| `{T}` (Array), `{K:V}` (Map) | `collectable` (`ptr`) | `Table *` (`LUA_TTABLE`; dense Array proxy/backing) |
| `record`, `union`, `interface`, `owned<\|T\|>` | `collectable` (`ptr`) | `Udata *` (`LUA_TUSERDATA`) |
| `value`, callable, generic parameter, boxed `T?` | `boxed` (`TValue`) | Aligned `TValue` snapshot (`target.tpk` `runtime_layout`) |
| Native C option (`foreign` scalar/enum `?`) | `pointer` | Aligned `{ present, value }` native snapshot |
| Direct C scalar / pointer / aggregate | `i32`/`i64`/`f64`/`pointer` | Native C representation (unboxed; never traced by Lua GC unless `pack:lobject.h` `Udata*`/`TValue`) |

---

## Wrap and unwrap at the boundary

`src/titan-compiler/llvm/values.titan` (`Image:box`, `Image:boxed`,
`Image:copy`, `Image:require`) and `llvm/entries.titan` convert between
unboxed physical carriers and Lua `TValue` slots at dynamic boundaries
(`value`, `T?`, Lua entries, Map keys/values, and generic erasure):

- **Boxing (`Image:box`):** writes the payload and tag of a caller-allocated
  `TValue` snapshot in line (see [Inline value
  operations](#inline-value-operations)). Only a `Udata*` that may be `NULL`
  calls a helper, `titan_value_udata_pointer`. Native C options branch on
  presence to emit either nil or a boxed scalar.
- **Unboxing and guards (`Image:require`, `Wrapper:input`):** checks exact
  Lua tags (`lua_type`, `lua_isinteger`, nominal `Udata.metatable` identity
  against the module's canonical metatable slot) and raises located type
  errors via `abi.Helper.value_failure()` / `titan_entry_wrong_type`. A record
  or union can also arrive [inside an Interface
  wrapper](interfaces.md#reading-a-concrete-type).
- **Runtime type codes (`type_id`):** reflection and runtime schemas identify
  types via `TITAN_TYPE_*` constants (`1..25`, including `TITAN_TYPE_C_ENUM = 25`),
  never raw Lua internal tags or compiler-process pointers.

### Inline value operations

`src/titan-compiler/llvm/tagged.titan` emits the small operations on `TValue`,
`Udata` and `L->stack` as LLVM instructions instead of runtime calls: reading,
testing and writing a tag, copying a value, addressing a root slot
(`Image:stack_slot`), restoring `L->top` (`Image:close_values`), and finding an
Array's proxy or a userdata's payload. A call would hide the memory from LLVM
and make it reload everything afterwards.

- Offsets and sizes come from the sealed `runtime_layout` in `target.tpk`. Tag
  values are written in `tagged.titan`, and `titan-runtime/abi3_values.c`
  asserts each one against the pinned Lua headers with `_Static_assert`. Add
  the assertion in the same change as any new tag.
- `Image:copy_value` copies the payload and the tag, never a whole stack slot.
  The padding of a `StackValue` holds the `tbclist` delta.
- `Image:stack_slot` loads `L->stack` at every use. Never keep its result
  across a call.
- `Image:require` reports a copy of the rejected snapshot. Passing the snapshot
  itself to a call would keep it in memory on the path that succeeds.
- The equivalent `titan_value_*` functions stay in the runtime for hand-written
  C and for objects compiled by Titan 0.7.0.

---

## GC discipline: the invariants

Physical TIR verification (`src/titan-compiler/verifier/memory.titan`,
`verifier/placement.titan`) enforces five invariants across every emitted
function:

### 1. Stack-slot anchoring for freshly allocated objects

Every instruction that allocates a Lua GC object (`TString`, `Table`, `Udata`,
`CClosure`) anchors the returned collectable pointer into a live Lua stack
root slot before any subsequent potentially allocating instruction or call can
trigger a collection.

### 2. Home roots, shadow slots, and borrowed C copies

- **Traced homes (`tir.Home`):** GC-bearing locals, parameters live across
  calls, and recovery-carried variables reside in rooted Lua stack slots
  addressed **only by byte offset from `L->stack`** (never raw `TValue*`
  pointers cached across a call, because `luaD_growstack` reallocates
  `L->stack`). `llvm/entries.titan` reloads `CallInfo.func` after any
  potentially moving call. A boxed temporary whose type is not `abi.traced`,
  such as `float?`, holds nothing the collector needs and gets no slot.
- **Elided slots (`elide_roots` in `physical.titan`):** lowering gives every
  traced value a slot of its own, and every variable a second slot that keeps its
  value alive until the end of its scope. With `--opt`, lowering then removes
  slots that no safepoint needs. A safepoint is an operation that can collect or
  suspend according to `tir.effects`, or a `raise`. A slot goes away if it never
  holds a value at a safepoint. The slot of a value also goes away if the slot of
  a variable holds the same value at every safepoint where both are in use. The
  slot of a variable never depends on another slot, so two removals cannot justify
  each other. Functions with a protected region and scope adoptions keep all their
  slots. The verifier looks for the root of each live value on its own, and does
  not know which slots are gone.
- **Snapshot pointers (`Image:snapshot`):** `TValue` snapshots occupy native
  stack storage for non-moving reads, writes, and tag guards; any GC value
  surviving a call is anchored in a rooted stack slot via `titan_value_push` /
  rooted home stores.
- **Borrowed C copies:** C pointers borrowed from `owned *T` / `owned T[]` or
  `string` keep their owning `Udata*` / `TString*` rooted for the full
  duration of the C call.

### Calls: C-only inputs, immediate result roots, and VM transport


At every native, strict, coercive, or indirect call site:

- Caller-side GC arguments are already rooted before the call.
- Indirect return destinations (`first_indirect_dest`, `extra_result_dests_2..n`,
  and `flex_dest`) point to rooted stack slots or caller-owned snapshots so
  results returned by the callee are immediately visible to Lua's GC before
  the next evaluation step.
- When `llvm/entries.titan` converts an optional interface argument, it calls
  `luaL_checkstack` and pushes the projected wrapper onto `L` before
  converting subsequent arguments so the fresh wrapper cannot be collected
  mid-argument list.
- Outlined adoption bodies (`llvm/scopes.titan`) close their temporary root
  frame on exit via `Image:close_values`.

### 4. `luaC_checkGC` at entry and at allocating loop tails

Titan emits GC poll checks (`titan_gc_poll`) at function entry and on the
backedge of every loop whose body can leave garbage, so tight loops that
allocate strings, Arrays, Maps, or nominals step Lua 5.5.1's
incremental/generational collector regularly without unbounded heap growth.

Not every operation that may collect leaves garbage. A checked C index, an
integer division, a type check, or a scalar Array read allocates only to raise
an error, and an Array write only grows an Array that is still in use.
`tir.settled` lists these operations, and `Builder:emit` (`lower/lower.titan`)
does not poll a loop for them. A poll there would cost a call per iteration and
stop LLVM from hoisting loads out of the loop. Checks against an Interface, or
against a generic parameter that may erase to one, can build a wrapper and are
not on the list. The list changes only where polls go: `tir.effects` still
reports that these operations may collect, so rooting does not depend on it.

### 5. Write barriers: back for userdata and tables, forward for closures

Whenever Titan mutates a traced field inside an already-allocated GC object:

- **Tables (`Table*`, Maps and Arrays):** Map writes go through
  `titan_map_store` (which runs the barrier itself, or leaves it to `lua_rawset` or
  `luaV_finishset`). Compiled code stores most Array elements in line. A
  scalar needs no barrier. For a string, record, union or nested Array, the
  inline store first tests whether the Array is black and the value white, and
  if so calls `titan_vector_write` → `titan_array_set_stack` instead, which runs
  `luaC_barrierback`. Elements of other types always take that call. Array
  literals store their non-scalar elements through `titan_vector_init`, which
  runs the same barrier. See [Inline element
  access](dense-arrays.md#inline-element-access).
- **Nominals and module storage (`Udata*`):** traced user-value slot writes
  call `titan_value_barrier` (backed by `luaC_barrierback`).
- **Closures (`CClosure*`) and capture cells (`llvm/body.titan:325–357`):**
  mutable captured Titan bindings allocate single-slot traced capture cells
  (`titan_value_barrier` on write), whereas mutable raw C captures allocate
  untraced native C cells, distinct from uncaptured `StorageClass.stable()`
  locals and `StorageClass.recovery()` locals spilled into an `Activation`
  buffer.

---

## Mutable GC out-parameters

When a function passes a mutable GC-bearing destination slot across a call or
across a protected `catch`/`defer` boundary (`llvm/protection.titan`), the
slot lives in the caller's rooted Lua stack frame (addressed by `StkId` offset
inside the `Activation` environment), never in an unrooted C stack temporary.
`Activation` keeps `root_base` alongside the activation's native spill area so
both the parent function and any outlined `__protected_<n>` body read and
write the exact same rooted stack slots safely across stack growth and
`longjmp`.
