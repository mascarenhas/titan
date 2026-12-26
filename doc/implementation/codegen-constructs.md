# Code generator: constructs

In Titan 0.7.0, statements, expressions, operators, Maps, Arrays, records,
unions, and loops lower through three clean phases:

1. **Semantic lowering (`src/titan-compiler/lower/`):** turns
   `checker.CheckedModule` into SSA semantic `tir.TirModule` (`statements.titan`,
   `expressions.titan`, `operators.titan`, `loops.titan`, `iterator.titan`,
   `cases.titan`, `memory.titan`, `runs.titan`, `immediate.titan`,
   `recovery.titan`, `scopes.titan`, `foreign.titan`, `closures.titan`).
2. **Physical lowering (`src/titan-compiler/physical.titan`):** erases generics,
   assigns `abi.Rep` carriers, inserts GC root slots and write barriers, lowers
   outlined protection regions, and seals physical `tir.TirModule` verified by
   `verifier.physical`.
3. **LLVM emission (`src/titan-compiler/llvm/`):** emits `TLB\1` replay
   commands (`body.titan`, `operators.titan`, `c_operators.titan`,
   `arrays.titan`, `records.titan`, `unions.titan`, `interfaces.titan`,
   `casts.titan`, `projections.titan`, `run_sinks.titan`, `tails.titan`,
   `memory.titan`, `values.titan`, `globals.titan`).

---

## Locals and assignment

`checker.StorageClass` classifies every binding before lowering begins:

- `local_value()`: pure SSA value in `lower` when never reassigned across a
  protected boundary or captured; otherwise backed by a `tir.Home`.
- `captured_cell()`: mutable captured binding shared with inner closures
  (`llvm/captures.titan`, `llvm/body.titan:325–357`)—single-slot GC-traced
  capture cells for Titan values (`titan_value_barrier` on write), or untraced
  native cells for mutable raw C captures.
- `stable()`: address-taken or pinned local (`tir.HomeKind.stable_local()`).
- `recovery()`: local live across or mutated inside a protected `catch` /
  `defer` boundary (`tir.HomeKind.recovery_field()`), stored in a rooted Lua
  stack slot (if GC-traced) or an aligned `Activation` slot (if scalar/native)
  so `longjmp` recovery reads committed values.
- `loop_control()`: numeric `for` index (`lower/loops.titan`), keeping step
  and limit values immutable across iterations.
- `foreign_auto()`: stack-allocated C aggregate or fixed array local
  (`tir.HomeKind.foreign_auto()`).

Multiple assignment evaluates every right-hand side and every target base
(container/index) before storing results, anchoring intermediate GC references
in rooted stack slots across any allocating evaluation
([Values and GC](values-and-gc.md#2-home-roots-shadow-slots-and-borrowed-c-copies)).

---

## Operators and conversions

- **Titan arithmetic, bitwise, relational, and logical ops
  (`lower/operators.titan`, `llvm/operators.titan`):** integer division `//`,
  modulo `%`, shift `<<`/`>>`, and power `^` preserve exact Lua 5.5 semantics
  (floor division, zero-division errors, wrap-around two's-complement
  arithmetic via LLVM `add`/`sub`/`mul`). Logical `and`/`or` short-circuit in
  CFG blocks without evaluating the right operand eagerly.
- **String concatenation (`..`):** lowers to `titan-runtime` string buffer /
  concatenation helpers, anchoring both operands in GC roots.
- **Explicit and implicit conversions (`llvm/casts.titan`, `llvm/values.titan`):**
  every checker-elaborated `types.Conversion` (`identity`, `strict`, `dynamic`,
  `test`, numeric widen/narrow, `is` type tests, `as` checked casts) lowers
  directly to LLVM tag checks, runtime helpers, or nominal metatable
  comparisons. A `float` narrowed to C `float` must be finite and within
  `±FLT_MAX` before rounding; `Image:fits_f32` tests that with two ordered
  comparisons, which are false for a NaN.
- **C operators (`llvm/c_operators.titan`):** lower target-exact integer
  promotion, usual arithmetic conversions, pointer arithmetic (`GEP` over
  probed `cmodel` element sizes), bit-field extract/insert, and address-of
  (`&`) / dereference (`*`).
- **C indexing (`llvm/memory.titan:Flow:c_index`):** compares the base with
  `NULL` and, when the extent is known, the index with the count, in line. The
  failing branch calls `titan_c_index_check`, which repeats the test and raises
  the matching error. LLVM can then hoist a test whose operands do not change
  in a loop.

---

### Equality

With `--opt`, `Flow:compare` decides `==` and `~=` in line, without boxing, if both
operands have the same base type and their carriers settle the answer:

- `boolean`, `integer` and `float` compare as numbers. Floats use the ordered
  comparison, so NaN differs from itself and the two zeros are equal.
- Records, unions, Interfaces, Arrays and owned C storage compare by address. The
  carrier of an Array is its backing Table, and each proxy has exactly one.
- `string` (`Image:text_equal`): the same address is equal, and two different short
  strings are not. All other pairs call `titan_value_equal`. One long string is
  enough for that: an external string has the long variant whatever its length, so
  it can equal a short one.

If either operand is an Option, `Flow:compare_items` compares presence first, then
what the two hold. C operands take the same path in every build.

All other operands are boxed, except in a comparison with `nil`: those of type
`value`, type parameters, callables, an `integer?` against a `float?`, and Maps. If
both operands are plain Maps, or one is a Map and the other a `value`,
`titan_map_equal` runs their `__eq` metamethod. Behind an Option, a Map is compared
raw.

## Maps and Arrays

- **Dense Arrays (`llvm/arrays.titan`):** read/write through the dense-array
  proxy representation backed by `titan-runtime/titan.c` and
  `titan-runtime/abi3_values.c` (see [Dense Arrays](dense-arrays.md)). Slice
  and spread operations lower through `lower/runs.titan` and
  `llvm/run_sinks.titan`.
- **Maps (`llvm/operators.titan`, `llvm/values.titan`):** allocate Lua `Table`
  instances via `lua_createtable`, perform writes through `titan_map_store`
  (which runs `luaC_barrierback` when storing collectable values), and read as
  described below.

### Map reads

`Flow:map_value` first looks where the key most likely is, without boxing it:

- **`integer` key (`Flow:array_probe`):** the slot is the key minus 1, unsigned.
  A slot below `Table.asize` whose tag is not nil is a hit. The comparison comes
  before any read of `Table.array`, which is null if the Table has no array part.
- **`string` key (`Flow:string_probe`):** a short string is a hit if it is the key
  of the node in its main position and the value there is not nil. Short strings
  are unique, so comparing addresses is enough.

Everything else calls `titan_map_lookup`: other key types, long strings, keys in
the hash part that are integers or not in their main position, and absent keys,
which may have an `__index` metamethod. A hit and a call leave the same snapshot,
and the same `Image:checked` converts it to the Map's value type.

The target pack does not describe the fields of Lua's `NodeKey`.
`Image:node_key` computes the offsets of the key and its tag from the layouts of
`Node`, `TValue`, `int` and `Value`. Assertions in `titan-runtime/abi3_values.c`
compare the result with the C layout on every target.

### Length


- On `string`, `#s` reads the `TString` in line (`Image:text_length`). The byte
  `shrlen` is the length of a short string and is negative for a long one, whose
  length is in `u.lnglen`.
- On `{T}` (dense Array), `#a` reads the dense Array length directly.
- On `{K:V}` (Map), `#m` invokes the Lua table length helper (`luaH_getn` /
  `__len` metamethod when present), ensuring exact Lua 5.5 parity even on
  tables with metamethods.

---

## Records, interfaces, and unions

- **Records (`llvm/records.titan`, `llvm/placement.titan`):** allocate a
  module-canonical `Udata` via `titan_new_nominal_udata`, initialize traced
  user-value slots and native payload bytes at `abi/layout.titan`-computed
  offsets, and emit write barriers on traced field mutation.
- **Interfaces (`llvm/interfaces.titan`, `llvm/adjustments.titan`):** wrap
  concrete nominal receivers in witness-bearing interface values using static
  method/field dispatch tables registered in `<prefix>init`
  (`register_witnesses`).

### Unions and `case`

`lower/cases.titan` and `llvm/unions.titan` lower union construction and
`case ... when ...` matching:

- Union values store a 0-based `unsigned int` variant tag (public variants
  first) at payload byte `0`, sized to the exact extent of the active variant
  (see [Unions](unions.md) and [Native nominal storage](nominal-storage.md)).
- `case` switches directly on the `unsigned int` variant tag via LLVM
  `switch`, binding unpacked variant parts into SSA values or carried
  `tir.Home` slots (when crossing a protected region). The unmatched path
  becomes `unreachable` only for a closed exhaustive `case` with no continuing
  alternate (`lower/cases.titan`); otherwise unmatched variants branch to
  `else` or continue cleanly to the join block.


---

## Control flow and loops

- **`if` / `elseif` / `else`, `while`, `repeat ... until`, numeric `for`
  (`lower/loops.titan`):** lower to structured CFG blocks with `i1` branch
  conditions normalized to `i32` only at value boundaries. Loops whose
  body can leave garbage emit `titan_gc_poll` on the backedge so they
  cannot starve Lua's incremental/generational collector
  ([Values and GC](values-and-gc.md#4-luac_checkgc-at-entry-and-at-allocating-loop-tails)).

### The generic `for ... in`

`checker/loops.titan` elaborates every `for ... in` loop into an immutable
`checker.IteratorPlan` (`values`, `slots`, `signature`, `state`/`initial`/
`next_control` adjustments, `bindings`, and optional `close: ClosePlan`).
`lower/iterator.titan` lowers the plan into:

1. Left-to-right evaluation of the iterator expression list into rooted slots
   `(iterator, invariant_state, control, optional_to_be_closed)`.
2. When `plan.close` is present, wrapping the loop body in a protected cleanup
   region that invokes the close metamethod/callable on normal completion,
   `break`, `return`, or raised error.
3. Calling the iterator on each step (via direct native call when statically
   known, or via `llvm/relays.titan`), exiting when the first returned control
   value is `nil`, and applying each binding's elaborated `types.Adjustment`.
