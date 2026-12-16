# Reflection library implementation

The public API is documented in the
[reflection standard-library chapter](../language/standard-library-reflect.md).
`titan.reflect` is a flat Titan standard module using the pinned Lua 5.5
runtime. The compiler emits its discoverable metadata in ordinary nominal
metatables and callable closures.

`Value` stores pure container, callable, thread, and owned-storage metadata as
named union parts. `RecordValue`, `InterfaceValue`, and `UnionValue` remain
records because they own typed accessor methods. `Type` similarly stores pure
Array, Map, and scalar/pointer C metadata as named parts. Nominal descriptors
shared by `NominalType`, callable/owned descriptors reused in `Value`, resolver
owners, and retained recursive C aggregates remain records. The retained
object or callable is named `value`; a corresponding descriptor is `type`.

## ABI 3 reflection arenas

The ABI 3 target runtime reads immutable `TitanReflectionModule` records from
the active provider. The declarations are in the installed `titan/ffi.h`;
`titan.c` owns the checked accessors. This is a native image interface, **not**
a compiler file format. None of the records refer to `.titan.meta`,
`.titan.source`, a Lua expression, an AST, or the protobuf decoder. The
generated-C hydration protocol described below belongs to the ABI 2 library;
it is not a fallback reader for ABI 3.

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

The complete inventory of metatable keys, and which nominal kinds carry each,
is in [discoverable runtime type information](lua-interop-internals.md#discoverable-runtime-type-information).
Reflection reads the per-state `TITAN_METATABLES_KEY` table (FQTN to canonical
metatable) once during module initialization (`init_metatable_by_name`); lookup
does not load additional modules. For the active metatable, the hydration
context (`titan/reflect.titan` `hydrate_type`) reads:

| Key | Reflection use |
| --- | --- |
| `TITAN_BRAND` | `inspect` dispatch for userdata; `is_titan_closure` compares closure upvalue 3 with it |
| `TITAN_MT_TYPE` | serialized schema (`types.serialize_semantic`) evaluated by `hydrate_type` |
| `TITAN_MT_MEMBERMAP` | field accessors cached in `FieldType`; method closures for `Method` descriptors |
| `TITAN_MT_STATICS` | constructor and static-function closures for `StaticMethod` and `Variant` descriptors |
| `TITAN_MT_MOD` | declaring module owner for accessor calls and construction |
| `TITAN_MT_PAYLOAD` | union payload reader cached in `UnionType` ([union payloads](#union-payloads)); element `sizeof(T)` integer on counted primitive `owned T[]` metatables |
| `TITAN_MT_PROJECT`, `TITAN_MT_CONSTRUCT` | storage projector and default constructor ([native projections](#native-projections-and-default-construction)) |
| `TITAN_MT_PUBLIC` | `is_public` of record and union descriptors |

Reflection does not read `TITAN_MT_CODEC`.

Record and Interface field entries in the member map are lightuserdata
addresses of generated native accessors. Method entries remain Lua-callable C
closures. Union member maps contain methods only. The module owner is read
directly from `TITAN_MT_MOD`, independently of the `__index` closure's upvalue
layout.

Nominal `TITAN_MT_TYPE` tags (`types.serialize_semantic`, a wrapper over
`types.serialize`) serialize the declared type, preserving generic
binders and parameters for reflection hydration. Generated accessors still
use the erased runtime type, and callable identity tags and compiled-provider
export metadata retain their existing representations. Every specialization
continues to share its declaration's runtime nominal identity.

`types.serialize` omits local members. Public record fields retain their
original logical indices, including gaps left by private fields. Public union
variants retain their runtime tags, which form a dense zero-based public range;
private variants follow that range regardless of interleaved source declarations.
Hydration preserves a dense Array of visible descriptors. Record field ordinals
are distinct from logical field indices, and private active union tags have no
public descriptor.

## Descriptor hydration

Compiler descriptor constructors represent ordinary absence with Lua `nil`.
Hydration callbacks therefore accept typed optional tails, names, owners, and
constraints directly; they do not translate `false` into absence. Dense fixed
parameter/result lists remain required lists, including empty ones. Array
constness arrives as `{tag="no"}`, `{tag="yes"}`, or `{tag="maybe"}` and maps
to the public `ArrayTypeConstness` union. Heterogeneous C extent expressions
retain `value` because their payloads can be numbers, strings, or expression
tables.

`hydrate_type` evaluates the compiler-produced descriptor expression through
an audited `luaL_loadbufferx` transaction with an explicit constructor
environment and text-only mode. The saved stack top is restored on every
path, and the loaded callable is copied into traced Titan storage before
invocation. The only Titan module reflection imports is `iteration`, so
`titan.lua` and other state-transfer clients can use reflection without an
import cycle.
This is an internal decoder for trusted compiler metadata, not a public
source-evaluation API.
Its constructors match serializer spellings such as `Record`, `Field`,
`Function`, `Nominal`, and `COwned`.

The active nominal metatable supplies its member map, statics, and module
owner. For a record or Interface, a `Field` constructor caches the typed
native accessor and a traced module value in private const fields of
`FieldType`. Union parts use serialized `Field` metadata too, but have no
field accessor; hydration must not treat a same-named union method as one.
The `Variant` constructor projects the ordered fields into `VariantPartType`
records containing only name and type, then publishes `VariantType.parts`. A `Method`,
`StaticMethod`, or `Variant` constructor resolves its callable from the owning
member/static table. Fields and variants retain declaration order; record and
union method/static maps become sorted Arrays. Interface methods arrive as a
positional list and retain that order.

The hydration context is saved and restored around each operation, including
failure, so nested work cannot replace its caller's active owner tables.
Completed descriptors are cached by metatable. Successful nominal lookups are
also cached by qualified name, and `NamedType:resolve()` keeps a third
state-local `resolved_named_types` Map from that name to the `Type.is_record`,
`is_union`, or `is_interface` wrapper it built. The name is the erased base
name every generic application shares. Only successful lookups are stored;
an unknown name returns a fresh `Type.is_value()` and consults the registry
again next time, matching `find_nominal`'s retryable misses. The cache saves
one userdata allocation per resolved named field in protobuf and transfer's
reflective paths. It is not an identity contract: no library code compares or
keys `Type` values by identity, and native tests assert resolution kinds and
names, never wrapper identity.

`find_owned_foreign_array(registry_key: string): OwnedForeignArrayType?`
performs a direct `LUA_REGISTRYINDEX` lookup for `registry_key` (`lua_rawget`
with `lua_checkstack(L, 2)` and a deferred `lua_settop`), verifies that the
entry is a table with `mt[TITAN_BRAND] == TITAN_OWNED`, and delegates to
`get_or_hydrate_from_metatable(mt)` (reusing `mt_cache`), returning the
descriptor only when hydration yields `Type.is_owned_foreign_array`. It queries
existing registry entries only: it never imports modules, inserts registry
entries, or hydrates descriptors from wire data.

Record and union hydration retain the generated projector, constructor, and
declaring module owner. Existing serialized total field/variant counts are
compared with the visible descriptor count to compute `all_public`;
`TITAN_MT_PUBLIC` independently supplies `is_public`.

### Generic erasure and named boundaries

Generic binder/scope metadata does not introduce another public descriptor
family. `Parameter` yields `Type.is_value()` when unconstrained and the
serialized erased constraint when constrained. That constraint is the outer
nominal Interface reference, represented by `Type.is_named`; it is not
resolved while hydrating the parameter. `FunctionScheme` yields its erased
function signature. Nominal application arguments do not create separate
runtime descriptor identities.

This retains structural Array, Map, and callable shapes while erasing their
parameter leaves. Option hydration collapses a `value` base to `is_value` and
nested Options to one Option, matching the runtime carrier; other Option bases
retain their descriptor. `NamedType:resolve()` performs a later nominal
registry lookup. It does not recursively expand the descriptor graph.

### Recursive C declarations

The serializer uses `CNamed` to refer back to a C struct, union, or typedef
already encountered in the current declaration graph. `CTypedef` metadata also
carries an optional `origin: string?` (populated from
`types.c_declaration_origin`) exposed as the fourth part of
`Type.is_foreign_typedef` (`init_hydration_env`). Hydration represents
`CNamed` references as `Type.is_foreign_named(ForeignNamedType)` and records
each completed C declaration in a per-hydration table. A `ForeignNamedType`
retains that table privately alongside its public qualified `name`, so later
inspection or collection cannot replace the reference's resolution context.

`ForeignNamedType:resolve()` looks up one retained declaration and raises
`unknown foreign type <name>` if absent. It does not recursively follow the
result's pointer, aggregate, or typedef members. `Type:resolve()` delegates
for `is_named` and `is_foreign_named` receivers and otherwise returns its
receiver. C backreferences are a separate serializer mechanism from generic
erasure: they do not eagerly resolve generic constraints or restore erased
type arguments.

## Generated field accessors

Each public record or Interface field has one native accessor, emitted by
`coderecorddec` (records) and `coder._codeinterfacedec` (Interfaces) in
`coder/module.lua`. Its common protocol returns void and accepts the current Lua state, declaring module
userdata, receiver userdata, a pointer to one `TValue` input/output slot, and
a read/write flag. The pointer is stored in the member map as lightuserdata
and recovered as the exact foreign function-pointer type during hydration.

The generated body knows the field's type and physical slot:

- A read uses the compiler's normal boxing operation, including fields whose
  storage omits a complete boxed tag.
- A write to a mutable record field completes its checker-owned dynamic
  boundary conversion before mutation, then applies the Lua GC write barrier
  only if the selected slot is traced.
- A const record field or Interface field rejects the write mode.

Ordinary Lua member access and reflection use the same generated field
conversion behavior. Reflection selects a cached `FieldType` by public
descriptor ordinal and calls its accessor directly; it does not repeat a
name lookup, invoke `__index`/`__newindex`, or write raw payload bits as if
every field were a `TValue`.

`RecordValue:get` and `set` validate `1 <= i <= n_fields`; the generated
accessor enforces constness on writes. `InterfaceValue:get` applies the
same ordinal/bounds rules to captured fields. The corresponding `.value` keeps
the receiver reachable; the private module value in `FieldType` keeps the
declaring owner reachable. A local `TValue` supplies the accessor's input or
output and the module value is unboxed only for the native call.

Conversion may allocate, particularly when constructing an Interface wrapper.
Keep source and destination roots valid across those conversions, publish
boxed output promptly, and do not retain a movable Lua stack pointer across
an allocating call. A failed conversion must leave the old field intact.

## Native projections and default construction

`coder/reflection.lua` generates storage projectors and constructors using the
same `_nominal_plan`, `_nominal_member`, and `_nominal_store` operations
(`coder/nominal.lua`) as ordinary nominal construction. Their metatable protocol
is part of the runtime ABI ([binary compatibility](binary-compatibility.md));
compiler, runtime, and providers must be rebuilt together.

Each projector receives the rooted nominal owner and a public field ordinal
or active part ordinal. Ordinary fields use normal boxing. Direct C integers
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

Each generated union publishes a typed reader at `TITAN_MT_PAYLOAD`, cached
in a private const field of `UnionType`. Its void-returning protocol accepts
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

An Interface wrapper (`coder/interfaces.lua`) keeps the concrete owner module in
C user value `uv[0]` and its concrete receiver in `uv[1]`; captured field `i`
is at `uv[2 + i]`. Field access uses generated accessors
to box those snapshots correctly; `.wrapped` exposes the concrete receiver
as a value, while `.value` remains the Interface method receiver.

## Function inspection

A Titan function is a branded C closure with five upvalues
(`coder/generate.lua`): the module (index 0), a lightuserdata pointing at the
serialized function-type descriptor string (1), the native entry address (2),
`TITAN_BRAND` (3), and the strict entry (4). `is_titan_closure` requires at
least five upvalues and the brand in slot 3. `cl->f` is the Lua C entry. Hydration produces a `FunctionType`; a generic
function's descriptor is interpreted through the same erasure rules.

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
publication, and ABI compatibility belong in the existing compiler/packaging
Busted layers. Keep those implementation assertions out of the native public
API suite.
