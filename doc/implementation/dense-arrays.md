# Dense Arrays

Titan Arrays (`{T}`, `const {T}`, `const? {T}`) combine a Lua-visible proxy
object with dense contiguous element storage and write-checked Lua interop.
In Titan 0.7.0, dense Arrays are implemented across `titan-runtime/titan.c`,
`titan-runtime/abi3_values.c`, `src/titan-compiler/checker/linear.titan`,
`src/titan-compiler/llvm/arrays.titan`, and `llvm/run_sinks.titan`.

---

## Representation contract

- **Backing & proxy (`titan-runtime/titan.c:240–294,308–335,409–423`):** every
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
- **Holes and bounds (`titan-runtime/titan.c:240–294,308–335`):** **holes are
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
  (so generic `{T}` views over erased arrays unbox safely on read), and routes
  mutations through dense Array runtime helpers in `titan-runtime/abi3_values.c`:
  `titan_vector_init` writes initialized slots directly with `luaC_barrierback`,
  and `titan_vector_write` delegates element stores through
  `titan_array_set_stack` (`abi3_values.c:829–850`).
- **Length:** Array `#a` reads the dense Array length directly without
  invoking Map `__len` metamethods
  ([Code generator: constructs](codegen-constructs.md#length)).
- **Freezing (`checker/linear.titan`, `llvm/adjustments.titan`):** linear-use
  analysis records the consumption proof on `array_freeze(in_place)`, and
  `llvm/adjustments.titan:41` lowers `array_freeze` via `Image:array_copy`
  (`titan_vector_copy` in `abi3_values.c:650`), preserving the `const {T}`
  immutability invariant without promising zero-copy in-place elision
  ([Const values](const-values.md#array-relations-and-linear-use-analysis)).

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
