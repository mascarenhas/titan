# C FFI declarations and expressions

In Titan 0.7.0, C FFI typechecking and lowering are driven by **Clang 23.1**
answers decoded into `src/titan-compiler/cmodel.titan`, checked by the
`src/titan-compiler/checker/c_*.titan` slices (`c_aliases`, `c_calls`,
`c_constants`, `c_extent`, `c_memory`, `c_operators`, `c_storage`, `c_types`,
`c_values`, `foreign`, `adapters`), lowered in `lower/foreign.titan`, and
emitted in `llvm/foreign.titan`, `llvm/c_operators.titan`, and
`llvm/adapters.titan` (paired with `src/bridge/clang.cpp`).

No C preprocessor heuristics, Lua C parser, or speculative probe-compilation
loops remain: Clang 23.1 evaluates the exact target translation unit once per
needed batch over `TCQ\6`.

---

## C operator traits

`checker/c_operators.titan` and `cmodel.titan` apply exact ISO C / target-ABI
operator rules using Clang-probed integer widths, signedness, and struct/array
layouts:

- Integer promotions promote `c_bool`, `plain_char`, and sub-`int` integers to
  target `int` or `unsigned int` using the target's probed `int` bit width.
- Usual arithmetic conversions select the target-exact common `CType` without
  assuming host `sizeof(long)` (handling LP64 Linux/macOS, LLP64 Windows, and
  ILP32 `wasm32-wasip1` identically from `cmodel` answers).
- Pointer arithmetic scales by the pointee's Clang-probed `size`, rejects
  incomplete pointees and `void *` arithmetic, and handles pointer-difference
  results as target `ptrdiff_t`.
- Bit-field loads and stores (`cmodel.FieldStep`) use exact Clang-probed bit
  offsets, bit widths, and signedness (`llvm/c_operators.titan`), never
  guessing compiler packing rules.

---

## Enum carrier selection

Clang 23.1 resolves every C `enum` tag's underlying integer carrier type
(signedness and exact bit width under the active target ABI) directly inside
`src/bridge/query.cpp` and attaches it to `cmodel.CType.tag(..., carrier)`.
Downstream passes (`abi/abi.titan`, `checker/c_constants.titan`,
`llvm/reflection_c.titan`) read `carrier:ty()` directly without running
separate probe compilations, and reflection represents C enums with
`TITAN_TYPE_C_ENUM = 25u`.

---

## C struct literals

`foreign T { field = expr, ... }` (`syntax.ExprKind.c_literal`) is checked by
`checker/c_values.titan` against `cmodel.CRecordLayout`:

- Every named field must exist on `T` (duplicate fields are rejected), and
  unmentioned fields are zero-initialized.
- Nested sub-aggregates initialize in place, while direct array-field
  initialization in a C aggregate literal is rejected statically (see
  [C struct and union literals](../language/ffi.md#c-struct-and-union-literals));
  `const`-qualified fields are permitted during literal construction even
  though subsequent mutation is rejected.
- `llvm/memory.titan` zero-initializes the target `alloca` / storage slot and
  writes each explicit field at its Clang-probed byte/bit offset.

---

## Contextual object-pointer conversion

When a C pointer parameter or assignment expects a `T *` (or `const T *`) and
receives an `owned *T`, `owned T[]`, or fixed C array value,
`checker/c_storage.titan` and `checker/c_calls.titan` apply contextual pointer
decay:

- An `owned *T` or `owned T[]` borrows its underlying C storage pointer
  (`Flow:borrow`) while keeping the `owned` `Udata` rooted in a Lua stack slot
  across the C call so GC cannot free the backing allocation before the call
  returns.
- A temporary `owned` created inline in a call argument stays anchored for the
  full call duration and is released only after the call completes.
- Lowering records every traced owner a C value borrows (`Builder.borrows`, a
  list per value in `lower/memory.titan`). A struct literal, an rvalue
  reference, a field read, a conversion and C pointer arithmetic inherit the
  owners of their inputs (`Builder:inherit_owners`), so a literal borrows
  through all of its fields.
  A C callee gets `keep_alive` for each owner after it returns
  (`Builder:keep_owner`). A value stored past its statement roots its owners
  in slots that stay live for the rest of the frame
  (`Builder:retain_owners`), as 0.6 kept borrowed temporaries in frame slots.
  Such a value is a declaration, an assignment (including a C store), a
  record, union, array or Map element (fused constructors included), the
  source of an owned copy, an argument to a Titan callee, the iteration
  state or first control of a `for ... in`, or an `and`/`or` operand; a
  logical operand roots in its own branch, because the selected result
  cannot name owners defined on one branch only.
- Values of one C type under different top-level qualifiers convert via
  `Conversion.foreign`, which the verifier and LLVM lowering pass through
  unchanged as a value copy.
- An uncounted `foreign T[]` (`cmodel.CType.array(item, nil)`) is a borrowed
  element pointer with a pointer carrier, so every pointer rule takes it:
  `pointer_view_item` in `checker/c_operators.titan` admits it to pointer
  conversions, `value` boxing and casts, `lua_compatible` admits it to
  `foreign TValue`, and the checker, lowering (`known_truth`), verifier, LLVM
  (including `Flow:boxed_predicate` for `v is foreign T[]`) and linter test it
  for `NULL` as they test a pointer. A const binding of a view does not make
  its elements const, so it decays to `T *` in C varargs. A fixed `T[N]` keeps
  its storage rules: a pointer never converts to it, and a local `foreign T[]`
  without an initializer has no storage.
- **Implicit** string-to-pointer conversion permits only `const`-qualified
  character pointers (rejecting implicit decay to mutable `char *` so Lua's
  immutable interned `TString` bytes are not accidentally mutated); an
  explicit cast (`s as foreign *char`) is permitted as a non-mutating
  assertion (see [FFI string conversions](../language/ffi.md)).

---

## Counted pointer-to-string conversion

`ptr as string(count)` (`syntax.ExprKind.cast` with explicit `count: Expr?`)
is checked by `checker/casts.titan` and lowered in `llvm/casts.titan`:

- Requires a C pointer source and an integer byte count (rejecting negative
  counts at runtime).
- Calls `titan_byte_copy` (`titan-runtime/abi3_values.c:334–345`, backed by
  `luaS_newlstr`) to copy exactly `count` bytes (preserving embedded NUL
  bytes) into an anchored Lua `TString`.
- Plain `ptr as string` (without a count) copies a NUL-terminated C string via
  `titan_byte_copy` (`luaS_new`, rejecting `NULL`).

---

## Target-directed automatic aggregates and fixed arrays

Automatic C struct, union, and fixed-size array locals
(`StorageClass.foreign_auto()`) are allocated directly on the LLVM function's
stack (`alloca` aligned to `cmodel.CRecordLayout.alignment`,
`llvm/memory.titan`), never boxed on the Lua heap unless explicitly wrapped in
`owned *T` / `owned T[]` or converted at a dynamic boundary.

### Flexible array members and copies to owners

For a complete `struct T` ending in a flexible array member `E field[]`,
`foreign T.new(count)` accepts a nonnegative constant count (integer literal or
proven C integer constant) at an inferred or by-value direct local as
`CStorage.automatic_fam(count)` and selects an `owned *T` allocation otherwise:

- Before recording `CStorage.automatic_fam(count)`, `State:flexible_extent`
  (`checker/c_memory.titan`) proves
  `count <= (((size_t)-1 - offsetof(T, field)) / sizeof(E))` from the field's
  Clang-probed offset and target `size_t` traits.
- `State:flexible` recognizes provenance only on an `owned *T` object or a
  local recorded in `State.flexible_counts` from an `automatic_fam`
  declaration, indexing with `IndexBounds.flexible(field, count)` (constant
  `count` for automatic locals, runtime stored count user value for owners).
  Any other path (a copy of the local, a raw `T *`, a C global, or a call
  result) erases provenance.
- Implicit copies to owners (`struct`/`union` → `owned *T`, fixed `T[N]` →
  `owned T[]`, and counted `automatic_fam` locals keeping their count) lower
  through `Builder:copy_source` into `tir.Op.own_c` (`Graph:owned_copy` in
  `verifier/`, `Flow:own_c` calling `titan_owned_new` in `llvm/`).

### Longjmp-safe aggregate spills

When a C aggregate, fixed array, or native C option local is live across a
protected `catch` / `defer` / `in` region, `lower/recovery.titan` assigns it a
`tir.HomeKind.foreign_auto()` or `recovery_field()` home inside the
caller-owned `Activation` struct (`llvm/protection.titan`). Because the
outlined protected body accesses that slot by pointer into the parent's
activation frame rather than an SSA register, a Lua `longjmp` cannot lose
committed writes to the aggregate.

---

## Batched Clang queries and cached answers

In Titan 0.7.0, speculative multi-process C compilation probes do not exist.
Instead, `checker/modules.titan:check` batches all pending `cmodel.Query` items
for a module into one `clang/clang.titan:Client:resolve` call over `TCQ\6`.

Every round starts a fresh check, and `State:headers` gives it the answers so
far. If the module already has an error by then, such as a duplicate declaration,
a bad import, or a duplicate C alias, `State:headers` returns false and the check
asks no questions. The same error would stop every later round before its answers
were loaded. Only the errors found up to that point are reported.

### Speculative batched acceptance probes

Because Clang 23.1 parses the module's ordered `cmodel.Unit` in a single
in-memory translation unit (`src/bridge/query.cpp`), macro evaluation
(`EvaluateAsRValue`), expression/dotted-field probes (including structured
`cmodel.BlockedFieldKind` diagnostics for missing segments, non-aggregates,
incomplete owners, or unsupported blocked field macros), enum carriers,
typedefs, and record layouts are all resolved in one round trip per fixed-point
iteration (typically 1–2 round trips per module) with zero temporary `.c`/`.o`
files on disk.

### Analysis-local and persistent semantic results

`cmodel.Answer` and `cmodel.Observation` belong to the checking pass that
requested them:

- During editor analysis (`driver.Session:analyze`), `resolver/catalog.titan`
  captures the exact `cmodel.Answer` into the generation snapshot so subsequent
  `Session:complete` (`checker.observe`) probes replay C members and fields
  with zero Clang invocations.
- During incremental builds (`build/certificates.titan`), `checked.observations`
  (every file read + SHA-256 digest and every negative include-path miss) are
  sealed into `.titan.source` (`TTMD` kind 2 format 4) and rechecked on restore.
