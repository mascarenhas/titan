# Dense Arrays

Titan Arrays (`{T}`, `const {T}`, `const? {T}`) combine a Lua-visible proxy
object with dense contiguous element storage and write-checked Lua interop.
In Titan 0.7.0, dense Arrays are implemented across `titan-runtime/titan.c`,
`titan-runtime/abi3_values.c`, `src/titan-compiler/checker/linear.titan`,
`src/titan-compiler/llvm/arrays.titan`, and `llvm/run_sinks.titan`.

---

## Representation contract

- **Backing & proxy (`titan-runtime/titan.c`: `titan_array_new_impl`,
  `titan_array_get`, `titan_array_initialize_metatable`):** every
  Titan Array exposes a Lua-visible proxy `Udata` (supporting `#a`, `a[i]`,
  `a[i] = v`, and `ipairs`, which stops at the first `nil` hole; there is no
  `__pairs` hook) paired with dense Lua backing storage (`titan_array_proxy`,
  `titan_array_push_backing`, `titan_vector_backing`).
- **Qualifier states (`types.Qualifier`):**
  - `mutable()` (`0`): mutable `{T}`, carrying a barriered per-element-type
    Lua writer closure (`llvm/arrays.titan:Image:array_writers`) installed in
    the defining module so Lua writes `a[i] = v` enforce the Array's element
    type dynamically.
  - `immutable()` (`1`): frozen `const {T}`, rejecting all element and length
    mutations from both Titan and Lua.
  - `view()` (`2`): read-only `const? {T}` compile-time view over either a
    mutable or frozen Array with zero copy.
- **Holes and bounds (`titan_array_get`, `titan_array_set_stack`):** **holes are
  allowed**. Assigning a non-nil value at a positive index beyond `len + 1`
  grows storage and leaves intervening `nil` holes; reading a missing/out-of-range
  slot returns `nil` (which then fails if projected into a required non-optional
  element type); out-of-range `nil` writes can be no-ops.

---

## Exact and generic call paths

- **Allocation (`llvm/arrays.titan:Flow:make_vector`):** allocates a dense
  Array via `abi.Helper.array_new()`, passing the defining module's writer
  closure slot (for mutable Arrays) or `-1` (for frozen Arrays).
- **Writer closures (`Image:array_writer_bodies`):** each distinct element
  storage key (`abi.storage_key(item)`) in a module gets one internal
  `.array.writer.<slot>` `lua_CFunction` that validates incoming Lua values
  with `Wrapper:input` and stores them (pushing nested Array backings via
  `titan_array_push_backing`). Generated Protobuf/transfer decoders also
  register any scalar-array writers they construct (`Image:codec_writer`).
- **Dynamic boundary checks (`Image:check_array`):** converts `value` to an
  Array via `titan_vector_backing(L, value, qualifier)`, checking proxy
  identity and mutability (`mutable` vs `immutable` vs `view`) before
  returning the backing pointer.
- **Element reads and writes:** Titan code checks element types at use sites
  (so generic `{T}` views over erased arrays unbox safely on read). Compiled
  code opens most elements [in line](#inline-element-access) and calls
  `titan_vector_read` and `titan_vector_write` in
  `titan-runtime/abi3_values.c` for the rest. `titan_vector_write` delegates to
  `titan_array_set_stack`, which owns growth, trailing-`nil` shrinking, and the
  index errors.
- **Array literals (`Flow:array_init`):** an `integer`, `float` or `boolean`
  element is stored in line and sets the length. Every other element goes
  through `titan_vector_init`, which adds the write barrier and leaves the
  length alone for a `nil`.
- **Length:** Array `#a` loads the dense Array length directly without
  invoking Map `__len` metamethods
  ([Code generator: constructs](codegen-constructs.md#length)).
- **Freezing (`checker/linear.titan`, `llvm/adjustments.titan`):** linear-use
  analysis records the consumption proof on `array_freeze(in_place)`. With the
  proof, `Image:array_freeze` calls `titan_array_freeze`, which gives the
  existing proxy the `const` metatable and drops its writer: the backing Table
  and the proxy keep their identities, and nothing is allocated. Without it,
  `Image:array_copy` calls `titan_vector_copy`
  ([Const values](const-values.md#linear-freeze-checkerlineartitan)).

---

## Inline element access

A runtime call per element costs more than the element itself, and it hides
memory from LLVM, which then cannot move or combine the loads around it.
`llvm/arrays.titan` therefore opens the array part of the backing Table in line.
Titan index `k` is slot `k`, because slot 0 holds the proxy:

| Fact | Address |
|---|---|
| capacity, slot 0 included | `Table.asize` |
| length | the `unsigned int` at `Table.array` |
| tag of element `k` | `Table.array + sizeof(unsigned int) + k` |
| payload of element `k` | `Table.array - sizeof(Value) * (k + 1)` |

Offsets and sizes come from the sealed `runtime_layout` in `target.tpk`. The
address formulas repeat the `getArrTag`, `getArrVal` and `lenhint` macros of
`ltable.h`, and the barrier test repeats the mark bits of `lgc.h`.
`titan-runtime/titan.c` asserts all of them at compile time, comparing the macros
by the text of their expansion.

The element type decides how much is in line:

| Element type | Read | Write |
|---|---|---|
| `integer`, `float`, `boolean` | tag test | no barrier |
| `string` | tag test | barrier test |
| record or union | tag test, then metatable identity or a wrapper's object | barrier test |
| Array whose qualifier matches the outer Array's | tag test, then `Flow:guard_backing` | barrier test |
| Array with another qualifier, or a `const?` view | runtime | barrier test |
| Map, `value`, callable, Interface, C type | runtime | runtime |

**Reads (`Flow:array_read`).** One unsigned comparison with the capacity rejects
negative and out-of-range indexes. An out-of-range index, an empty slot, or slot
0 yields `nil` for `T?`. The proxy's tag is also the tag of a record or union, so
those types test for index 0 before they test the tag. If the metatable differs,
the element can still be an Interface wrapper around the right object
([Reading a concrete type](interfaces.md#reading-a-concrete-type)). When a
scalar, string, record or union element is missing or has the wrong type, the
failing path calls `titan_vector_read` to describe what it found and then raises
the error. That path never returns, so LLVM can still hoist the capacity and the
array pointer out of a loop. A loop over records reloads both anyway, because it
writes each element to a root slot on the Lua stack.

**Nested Arrays.** An Array element is stored as its backing Table. A `{value}`
Array can also hold plain Lua Tables, and a cast to `{{T}}` does not inspect
elements, so a read must prove that the Table is a backing.
`Flow:guard_backing` makes the tests of `titan_array_try_proxy` in this order: the
Table has a slot 0, that slot holds a userdata, the userdata has the metatable and
shape of an Array proxy, and it points back to the same Table. The outer Array
has already passed these tests. When both qualifiers are mutable or both are
`const`, its proxy supplies the expected metatable without a registry lookup. If a
test fails, the runtime repeats the read. It accepts an element stored as the
proxy itself, which a write through `{value}` produces.

**Writes (`Flow:array_store`).** An assignment supplies `T?`, and the inline path
handles a present value in two cases. At or below the length, it replaces an
element or fills a hole. Above the length but within the capacity, it also sets
the length to the index. A nested Array is stored as its backing Table on every
path. `titan_vector_write` handles the remaining cases:

- a `nil`, which can shrink the Array;
- an index beyond the capacity, or one that is not positive;
- a collectable value that needs a barrier, which means that the Array is black
  and the value is white (`luaC_barrierback`).

Nothing on the inline path allocates, so it neither roots the value nor polls the
collector.

---

## Failure and performance boundaries

- **Key & frozen-write errors:** non-positive or non-integer keys, reading a
  missing hole into a required element type, or writing to a `const {T}` Array
  raise clean Lua errors rather than silently corrupting backing storage.

- **Gradual Lua views:** writing an incompatible value into a mutable Titan
  Array from Lua is rejected by the Array's installed `.array.writer.<slot>`
  closure before mutating the backing table, preserving Titan's element-type
  invariant across the Lua boundary.
- **Spread sinks (`llvm/run_sinks.titan`):** trailing spreads such as
  `{ a, ...xs }` and `...arr[i, j]` stream directly into the dense Array
  backing without intermediate table allocations.
