# Reflection library implementation

The public API is documented in the
[reflection standard-library chapter](../language/standard-library-reflect.md).
`titan.reflect` is a flat Titan standard module using the pinned Lua 5.5
runtime. Ordinary nominal metatables and closures identify the declaring
module. Its authenticated reflection arena describes their types.

`Value` stores pure container, callable, thread, and owned-storage metadata as
named union parts. `RecordValue`, `InterfaceValue`, and `UnionValue` remain
records because they own typed accessor methods. `Type` similarly stores pure
Array, Map, and scalar/pointer C metadata as named parts. Nominal descriptors
shared by `NominalType`, callable/owned descriptors reused in `Value`, resolver
owners, and retained recursive C aggregates remain records. The retained
object or callable is named `value`; a corresponding descriptor is `type`.

## ABI 3 reflection arenas

In Titan 0.7.0, the ABI 3 target runtime reads immutable
`TitanReflectionModule` arenas emitted by `src/titan-compiler/llvm/reflection.titan`
and exposed via `__titan_reflection` (`TITAN_REFLECTION_SYMBOL`) on the
provider's runtime resolver. The struct declarations live in the installed
`titan/ffi.h` (including `TITAN_TYPE_C_ENUM = 25u`), and `titan-runtime/titan.c`
owns the checked accessors. This is a target-native binary image interface —
**not** a compiler file format: it never reads `.titan.meta`/`.titan.source`,
never runs the protobuf decoder, and never evaluates Lua chunks via
`luaL_loadbufferx` (verified by wrapping `luaL_loadbufferx` with a failing
sentinel in `scripts/check_runtime_reflect.mjs`). The legacy ABI 2 string
protocol is not a fallback reader in ABI 3.

### Ownership and lookup

The provider's runtime resolver may return a pointer for `__titan_reflection`.
Activation checks that the arena names the very same transfer manifest as
the module, even for a module with no callables. It records the arena on
the [activation guard](transfer-library.md#abi-3-closure-authority), not in
a new module slot. The first lookup validates the local spans, ordinal and
type references, erased carriers, nominal and method ordering and C
backreferences. Only a successful validation is cached, in that Lua state.
The provider is native code: its actual arrays and code addresses must have
image lifetime and match the declared extents. These checks do not make
untrusted machine code safe to execute.

`titan_reflect_named` takes a counted qualified name. It consults the
already published module and searches its nominal table without importing
anything or caching a miss. `titan_reflect_metatable`, `titan_reflect_owned`
and `titan_reflect_callable` instead start from a live object. They also admit
a value while its owning initializer has the exact active guard. An escaped
closure or descriptor does not retain authority after an initializer fails.
The lookup and callback paths check ownership again; an arbitrary
`TITAN_MT_TYPE` value cannot authorize a cast. The nominal metatable must
match both its expected brand and its defining module's actual metatable
slot. A callable must match the authenticated entry, including its original
UV1 key pointer. Its reflection row has the same zero-based ordinal as the
entry, **not** the ordinal of a similarly named method or public export.

The returned `TitanReflectView` is borrowed. Retain the original value or
module while using the view. Keep inputs and results of native callbacks in
`TValue` snapshots outside the movable Lua stack; publish results into
traced storage before collection. Projectors and constructors may leave
temporary roots on the stack. Save the top and restore it after copying the
result, as for the generated-C callbacks.

### Descriptor evidence

Every string has a byte length. IDs and span starts are zero-based within
the arena; `TITAN_REFLECT_NONE` is distinct from an empty span or string.
The emitter interns identical names and canonical erased rows. Ordinary
type arguments refer to earlier rows through the reference table. An
application retains its arguments and its argument-free nominal carrier.
A parameter points to its binder's parameter row, including the original
name and optional Interface constraint. Phantom parameters remain present.
Erasing an unconstrained parameter yields `value`; erasing a constrained
one yields the constraint's erased Interface. An option over `value`
collapses to `value`. Mutable, const and view Arrays remain distinct.

A callable records its declaration and erased signatures independently of
its structural ABI key. Signatures keep the receiver separate, fixed inputs
and their names and omission policies in order, optional variadic input,
ordered fixed results and optional flexible output. A C variadic signature
uses a flag, not a Titan input type. Anonymous and adjusted callables need
no declaration name. Reflection of an adapter selects the target row, not
the signature of the source closure captured inside it.

Public member and field **ordinals** passed to the reader are one-based.
A record field retains its zero-based logical index, including private
gaps; the runtime calls the storage projector at `logical_index + 1`.
Record and union callables are sorted by name. Interface methods and field
snapshots keep declaration order. Variant tags form a dense public prefix
from zero. An active private variant still supplies its runtime tag, part
count and individual payloads (including nil), without exposing a private
constructor or variant descriptor. The payload callback uses selectors
`0` for tag, `-1` for arity, and positive ordinals for parts. Default record
construction requires all fields to be visible; union construction requires
a public tag. Both call the typed storage constructor, never a user-defined
`new`. A public static `new` is a separate callable whose signature is
checked by the library.

C records keep their logical origin, optional tag and typedef names,
qualifier lists, signedness and scalar facts, completeness, ordered fields,
bit widths and flexible-array evidence. An array extent is the destination
compiler's evaluated count, or `-1` for unsized. A named C backreference
resolves one step to the matching declaration; a pointer may close a
recursive struct, but a cycle of typedef aliases is invalid.

`TITAN_TYPE_C_ENUM` (25) references the existing foreign table, with a
declaration tag and origin but no field list, type arguments or extent.
A complete enum records the rank, bit width and signedness of its compatible
integer. The reader runs on the destination and checks that rank's C width:
a `long` has 64 bits on LP64 and 32 on wasm32 even when the compiler host
is the same. An opaque enum carries no integer facts. Neither kind lists
enumerators; an enumerator's expression type is separate compiler evidence.

Module-owned storage records preserve the element type, surface and destination
`sizeof`. Builtin counted arrays use the canonical builtin registry
metatable and its checked `TitanOwnedBuiltin` row; they have no duplicative
per-provider metatable or owner slot.

### Link boundaries and verification

A discoverable provider retains its independent arena even for a late
reflection lookup. In a closed image with no reflection users, omit the
resolver branch. Give the reflection-only bytes a separate, non-mergeable
pool so the linker can discard them along with the tables and reader.
Ordinary resolver string literals can otherwise retain the whole merged
ELF string section. Compiler metadata must disappear in **both** links.

`scripts/check_runtime_reflect.mjs` builds separate providers and consumers
on native Linux and wasm32, checks the marker bytes before and after
section GC and native ThinLTO, and runs the live reader under Node JSPI
and the native sanitizers. The clients open no Lua libraries and the link
wraps `luaL_loadbufferx` with a failing sentinel. The cases include a
zero-callable owner, failed activation, two independent Lua states,
callback-triggered stack growth and collection, malformed local graphs,
generic erasure, a hidden union payload, a gapful record, recursive C
declarations, an adjusted closure and distinct user and storage constructors.

## Metadata ownership

The Titan module imports `gc` for ephemerons and the SDK headers for typed
descriptor access. `Arena` retains the actual module as a traced `value`.
Only that owner grants the lifetime of the borrowed `TitanReflectionModule`
pointer. `lmacro_setuvalue` boxes the validated module with Lua's `setuvalue`
macro; no extra Lua stack slot or private registry root is needed.

The module-to-arena and metatable-to-descriptor Maps have weak keys with
ephemeron semantics. An unpublished initializer can inspect a value without
the cache holding that module alive if initialization fails. A live lookup
checks the actual metatable or callable **before** consulting those Maps.
The callback path rechecks the declaring owner, so even a retained descriptor
cannot resurrect a failed activation.

## Descriptor hydration

`Arena:descriptor` follows the checked erased ID, if present, and memoizes
each materialized type by its local index. Type construction uses explicit
counted strings and spans; embedded NULs are data. A nominal application
becomes a `NamedType` rather than recursively opening the nominal. The
reader does not evaluate a source expression or call a serializer. There
is no ambient “current” declaration, metatable or C declaration context.

`find_nominal` queries the published owner, then caches only successful
lookups by qualified name. `NamedType:resolve()` reuses the corresponding
`Type` wrapper and returns `Type.is_value()` for a miss without caching it.
A later module initialization can therefore turn a miss into a hit.
This is not a public identity guarantee for `Type` values.

`find_owned_foreign_array` uses the non-inserting registry lookup in
`transfer.h` and the same checked owned descriptor reader as `inspect`.
Unknown, unbranded and non-Array metatables yield nil. The builtin row
supplies the target's element spelling and size. Module-owned storage
uses its own arena's element type, preserving typedefs and qualifications.

### Generic erasure and named boundaries

The erased carrier of a constrained parameter is its outer Interface
nominal. An unconstrained parameter is `value`. Options collapse over
`value` or another Option; structural Array, Map and callable shapes keep
their individual erased children. These are emitter facts validated by
the runtime, not substitutions recomputed from user-facing type names.

### Recursive C declarations

`ForeignNamedType` retains its originating `Arena` and the target's
checked type ID. `:resolve()` follows that one edge. A pointer to the
current aggregate can therefore be represented without trying to finish
the same declaration recursively. An unrelated inspection or a collection
cannot replace the reference's target. The public name remains descriptive;
it is never used as a global lookup key. The existing `is_foreign_integer`
descriptor exposes a C enum's spelling and compatible scalar facts without
adding an alternative to the public `Type` union.

## Generated field accessors

Each public record or Interface field has one typed accessor in the arena.
`titan_reflect_field` resolves the actual receiver, checks its one-based
ordinal and the write policy, then calls the accessor with the Lua state,
declaring module userdata, receiver userdata, a `TValue` input/output
snapshot and a read/write flag.

The generated body knows the field's type and physical slot:

- A read uses the compiler's normal boxing operation, including fields whose
  storage omits a complete boxed tag.
- A write to a mutable record field completes its checker-owned dynamic
  boundary conversion before mutation, then applies the Lua GC write barrier
  only if the selected slot is traced.
- A const record field or Interface field rejects the write mode.

Ordinary Lua member access and reflection use the same generated field
conversion behavior. Reflection selects the field by public descriptor
ordinal and calls its accessor directly; it does not repeat a
name lookup, invoke `__index`/`__newindex`, or write raw payload bits as if
every field were a `TValue`.

`RecordValue:get` and `set` validate `1 <= i <= n_fields`; the generated
accessor enforces constness on writes. `InterfaceValue:get` applies the
same ordinal/bounds rules to captured fields. The corresponding `.value` keeps
the receiver reachable; the private module value in `FieldType` keeps the
declaring owner reachable. A local `TValue` supplies the accessor's input or
output, never a pointer to an unrooted Lua stack slot.

Conversion may allocate, particularly when constructing an Interface wrapper.
Keep source and destination roots valid across those conversions, publish
boxed output promptly, and do not retain a movable Lua stack pointer across
an allocating call. A failed conversion must leave the old field intact.

## Native projections and default construction

The emitter generates storage projectors and constructors from the same
physical field layout as ordinary nominal construction. Their arena protocol
is part of the runtime ABI ([binary compatibility](binary-compatibility.md));
compiler, runtime, and providers must be rebuilt together.

Each projector receives the rooted nominal owner and a one-based logical
field position or active part ordinal. Ordinary fields use normal boxing. Direct C integers
copy their complete uint64 bit pattern into a Lua integer; C float/double use
Lua numbers. Long doubles use bounded `%La` text and full-consumption `strtold`
on construction, rejecting overflow and underflow to zero. The runtime helpers
(`titan-runtime/titan.h` `titan_reflect_format_long_double` and its parser)
select MinGW's `__mingw_snprintf`/`__mingw_strtold` explicitly on Windows, since the
x86_64 UCRT printf family treats long double as double. Structs recurse
through typed C member expressions, including bitfields, and arrays through
their actual C extent. The compiler never emits a dump of aggregate padding.
Unsupported unions, flexible storage, or widths raise only when projected or
constructed, preserving the ability to reflect an otherwise unrelated field.

Aggregate projections allocate const Titan Arrays. Every intermediate Array
stays rooted on the Lua stack until installed in its parent; parents apply the
ordinary GC barrier. The native callbacks carry stack offsets across
allocation rather than movable stack addresses. The public Titan methods
save and defer restoration of the exact entry top, including failure.

Construction takes the rooted projection Array and allocates the final
userdata once, rooting it before any field conversion. It uses the existing
native nominal layout and store operations, including traced-slot barriers.
Owned foreign values occupy traced slots and follow ordinary boxing and
conversion, including optional absence; direct C provenance alone does not
select native payload access. The protobuf codec supports counted primitive
`owned T[]` arrays while separately rejecting `owned *T` pointers and
non-primitive `owned T[]` when encountered.
Ordinary fields retain their checker-owned dynamic conversion plans; native
projections use typed C writes with tag, range, and structure checks. Const
fields are initialized as part of creating the fresh value. No public `new`
call or mutation of an existing record is involved. A failed conversion leaves
only a rooted partial object that is discarded during stack restoration.
The input Array remains owned by the caller throughout the native callback.
For C structs, all bitfields are initialized together in a typed designated
initializer and checked for narrowing before the object is copied to fresh
storage. Non-bitfield members are then filled recursively. This supports
const and adjacent bitfields without taking their addresses or overwriting
an already initialized sibling. Pointer temporaries discard only a typedef's
top-level qualifiers; pointee qualifiers remain intact.

## Public record constructors

`RecordType:public_constructor()` scans the hydrated public `statics` for
`new`. It returns the existing `StaticFunctionType` descriptor only for fixed
inputs, no flexible results, and one `is_named` or `is_record` result with the
receiver's qualified name. It allocates no wrapper, resolves no module, and
never invokes the constructor. Missing or incompatible constructors return
nil. The rule is shared by JSON and portable protobuf; parameter-to-field
mapping remains the serializer's policy.

## Value classification

`inspect` dispatches on the Lua tag, then on a recognized userdata brand or
function representation. Numeric classification checks the actual integer
tag; a written `value is integer` test would also accept integral floats and
would lose that distinction.

Mutable and const Arrays expose their erased container views; Lua tables
become Map values. Unbranded or unrecognized full userdata remains an opaque
`Value.is_lua_userdata` variant. Lightuserdata becomes `is_raw_pointer`, and Lua threads
retain both their traced value and raw state address.

### Union payloads

Each generated union publishes a typed payload reader in its nominal row.
Its void-returning protocol accepts
the Lua state, union userdata, a `lua_Integer` selector, and a `TValue` output
pointer. Selector 0 returns the native tag; -1 returns the active variant's
logical arity; positive selectors read 1-based parts. The generated tag/part
switch boxes from the physical plan, including native numeric checks and
borrowed aggregate/array addresses. An invalid selector yields nil.

The switch covers private as well as public variants because either can occur
in a runtime value. The semantic descriptor still omits private names and
schemas. `UnionValue` retains the original value, borrowed userdata address,
reported tag, and logical `n_parts`; `get(i)` checks its ordinal bounds before
calling the reader. A nil part still counts, independently of whether it has a
traced slot. Reflection never derives tag or arity from UV count. See
[Native nominal storage](nominal-storage.md).

### Interface receivers

An Interface wrapper keeps the casting module in C user value `uv[0]`
and its concrete receiver in `uv[1]`; captured field `i`
is at `uv[2 + i]`. Field access uses generated accessors
to box those snapshots correctly; `.wrapped` exposes the concrete receiver
as a value, while `.value` remains the Interface method receiver.

## Function inspection

`titan_reflect_callable` authenticates the [closure
header](transfer-library.md#abi-3-closure-authority) and selects the
parallel callable row. The function type comes from its erased signature,
not the bytes at UV1. Inspecting an unbound method callable includes its
leading receiver. A `MethodType` instead lists just the declared parameters
and takes the receiver as the first argument of `.callable`. The native
entry comes from the authenticated transfer row; `cl->f` is the Lua entry.

Lua bytecode closures are inspected with `lua_getinfo(L, ">Su", ...)` for
source, line, and parameter information. Keep the temporary stack transaction
balanced on success and error and copy surviving values into traced Titan
state. Ordinary C closures and light C functions both produce
`Value.is_lua_c_function`.

The public `lua_entry`/`entry` parts are typed foreign Lua C function
pointers. `native_entry` is an untyped address. The retained `value` callable part
is the ordinary application invocation path.

## Owned C storage

The `TITAN_OWNED` brand selects an owned pointer or counted Array descriptor.
The value variant exposes `getudatamem(u)` as its payload address and `u->len` as
the storage size. Counted Arrays also carry their element count in C user value `uv[0]`. A traced `value` part retains the storage owner; its raw payload pointer alone
does not root it or acquire any external resource lifetime.

## Verification boundaries

Public classification, descriptors, member dispatch, field conversion,
visibility, and GC lifetime belong in the native tests under
`spec/stdlib/titan/reflect/`: `reflect.tests` runs on native targets and in
the [browser core stdlib suite](browser-target.md#test-owners-and-the-browser-suite),
and its three `lua.load` cases are in the native-only `reflect.lua_tests`,
which shares the owner's nominal fixtures through an owner-local source import.
Native-projection cases compare restored values against target-compiled
values, so they also check the browser's full-precision formatting. Exercise a
fresh collectable value after its maker returns, and use minor collections
against an aged receiver when checking a write barrier; a local constant
string plus a full collection is not a barrier oracle.

Generated accessor shape, compiler boundary-plan selection, metadata
publication, and ABI compatibility belong in the compiler and packaging test
suites under `spec/compiler/titan/compiler_tests/`. Keep those implementation
assertions out of the native public API suite.
