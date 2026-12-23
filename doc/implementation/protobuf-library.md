# Protocol Buffers library

The public contract is [Protocol Buffers standard
library](../language/standard-library-protobuf.md). The logical `titan.protobuf`
module has six source contributors in `titan/protobuf/`: `protobuf.titan` owns
the ordinary public API, resource-codec registry and shared scalar/type helpers,
`encoder.titan` owns graph traversal, `decoder.titan` owns wire parsing and
reconstruction, `portable.titan` owns copied-data codecs, `trace.titan` locates
failed traversals, and `schema.titan` owns proto3 declarations. `native.h` holds
the reflective decoder's directory entry and includes the SDK header
`titan-runtime/transfer.h`, which owns the shared buffer and the generated-codec
runtime. The module imports `reflect`, `string` and `gc`; it does not depend on
the asynchronous runtime, `titan.transfer` or the independent-state wrapper.

## Reflection boundary

The codec uses `RecordType` and `UnionType` descriptors, including nominal
visibility and complete-member visibility flags. Those flags prevent a public
descriptor's omission of private members from being mistaken for permission to
copy a partial object. The checks apply to every encountered nominal, including
local types with public members.

`RecordValue:project` and `UnionValue:project` retain ordinary Titan values and
project native C values through compiler-generated typed member expressions.
Foreign structs and fixed arrays become ordinal const Arrays; full-width
integer bits, floating values, and pointer addresses retain their native
meaning. The codec never interprets userdata offsets, copies struct padding,
or follows a pointer. Long doubles project as exact C hexadecimal strings.

`RecordType:construct` and `UnionType:construct` reconstruct fresh storage using
the same projection protocol. This is reflected default construction, not a
call to a potentially user-defined `new`. It initializes const fields, validates
native assignments and extents, and roots the incomplete destination while
allocating conversions run. Existing ordinary reflection get/set rules remain
unchanged. See [reflection implementation](standard-library-reflect.md).

### Inspected structural-root collaboration

The ordinary compiled API includes narrowly typed collaboration entries used by
`titan.transfer`:

```text
init_heap_buffer(buf: foreign *void, prefix_size: integer): boolean
serialize_inspected_record_to_buffer(buf: foreign *void,
                                     candidate: reflect.RecordValue,
                                     context: value)
serialize_inspected_union_to_buffer(buf: foreign *void,
                                    candidate: reflect.UnionValue,
                                    context: value)
deserialize_nominal_buffer_with_context(data: foreign const *void,
                                        length: integer,
                                        nominal: reflect.NominalType?,
                                        name: string, is_union: boolean,
                                        context: value): value
serialize_fields_to_buffer_with_context(buf: foreign *void,
                                        fields: const {reflect.Type},
                                        context: value, ...: value)
deserialize_fields_buffer_with_context(data: foreign const *void,
                                       length: integer,
                                       fields: const {reflect.Type},
                                       context: value): (...: value)
serialize_array_to_buffer_with_context(buf: foreign *void,
                                       candidate: value,
                                       context: value)
serialize_array_with_context(candidate: value, context: value): string
deserialize_array_buffer_with_context(data: foreign const *void,
                                      length: integer,
                                      context: value): value
transcode_array_transfer_wire(
    data: foreign const *void, length: integer,
    translate_closure: ClosureEntryTranslator,
    to_wire: boolean): (string, boolean)
serialize_owned_foreign_array_to_buffer(buf: foreign *void,
                                        candidate: value): string
serialize_owned_foreign_array(candidate: value): (string, string)
deserialize_owned_foreign_array_buffer_with_context(
    type_data: foreign const *void, type_length: integer,
    data: foreign const *void, data_length: integer, context: value): value
validate_owned_foreign_array_transfer_wire(
    type_data: foreign const *void, type_length: integer,
    data: foreign const *void, data_length: integer, to_wire: boolean)

record ResourceCodec
  const identity: value
  const descriptor: reflect.RecordType
  const encode: function (value, value): (integer)
  const decode: function (value, foreign const *void, integer): (value)
end
set_packet_context_provider(provider: function (boolean): (value))
register_resource_codec(
    candidate: value, descriptor: reflect.RecordType,
    encode: function (value, value): (integer),
    decode: function (value, foreign const *void, integer): (value))
find_resource_codec(candidate: value): ResourceCodec?
find_resource_codec_by_name(name: string): ResourceCodec?
foreign function write_resource_index_bytes(dst: *void, index: unsigned int)
foreign function write_resource_index(raw_buf: *void, index: unsigned int): int
```

`init_heap_buffer` initializes `buf` via `titan_protobuf_buf_init(pbuf, nil, 0,
0, nil, protobuf_canonical_heap_grow)` *before* validating `prefix_size >= 0`
and target `size_t` representability (`sizeof(size_t) < 8` caps `prefix_size`
at `(1 << (size_bytes * 8)) - 1`, rejecting `>= 2^32` on Wasm32), then reserves
and zeroes `prefix_size` bytes when positive. Any failure returns `false` with
zero allocation and a defined, empty, `titan_protobuf_buf_free_heap`-safe
buffer. `protobuf_canonical_heap_grow` is a single non-inline `local foreign
function` owned by `titan.protobuf` that forwards to `ffi.titan_protobuf_heap_grow`;
because it has one canonical function-pointer address across translation units
and DSOs, `is_trusted_buffer(buf)` (`buf == nil or buf.grow == nil or buf.grow
== protobuf_canonical_heap_grow`) cleanly separates fixed and canonical heap
buffers from any external or caller-decorated `grow` callback without reading
`buf.context`. Internal protobuf, portable, trace, and `titan.transfer` heap
buffers all initialize through `init_heap_buffer`.

To keep `buf->grow` invariant across every generated borrow without adding
per-field checks, `encoder.titan` (`Encoder:hook_field`), `protobuf.titan`
(`encode_resource_field`, both via `buffer_grow_changed`), and
`titan-runtime/transfer.h` (`titan_codec_encode_handoff` around
`titan_codec_call`) snapshot `buf->grow` before invoking a user hook or
resource callback and raise `"protobuf: buffer grow callback changed during encode"`
immediately if the callback replaced it.

`buf` must point to a live, initialized `titan_protobuf_buffer`. Each
inspected-root helper records its starting length, creates one `Encoder`
carrying `context`, appends the already-inspected root at depth 1, and checks
the appended message size. Its `context` has a deliberate ambient fallback: when
the caller passes `nil`, the helper substitutes `packet_context(true)`, the exact
top encode scope of the current execution (or `nil` when there is none), which
is what lets the public `serialize_to_buffer` pass no context. The caller
retains buffer ownership and must provide its normal native-buffer cleanup;
these entries neither initialize nor finalize that storage.

`deserialize_nominal_buffer_with_context`,
`serialize_fields_to_buffer_with_context`,
`deserialize_fields_buffer_with_context`,
`serialize_array_to_buffer_with_context`, `serialize_array_with_context`,
`deserialize_array_buffer_with_context`, and
`deserialize_owned_foreign_array_buffer_with_context` have no such fallback.
They hand the caller's already-resolved encode or decode `context` to the
`Encoder` or `Message` verbatim, so an explicit `nil` carries no attachment,
claim, or module-loading authority: registered `ResourceCodec` callbacks raise
`transfer: resource attachment requires an encode scope` or
`transfer: resource claim requires a decode scope`, even when called from an
opaque `to_transfer_payload` / `from_transfer_payload` hook whose packet scope
is active for the same execution. Passing a non-nil non-`ResourceScope` token
(such as `transfer`'s flat-root `true` marker) authorizes on-demand
declaring-module loading (`context ~= nil`) while still rejecting resource
claims (`not (context is ResourceScope)`). The public
`deserialize_nominal_buffer`, `serialize_fields_to_buffer`, and
`deserialize_fields_buffer` wrappers resolve `packet_context(true)` /
`packet_context(false)` once and delegate to them, and `titan.transfer` passes
its already-resolved `ResourceScope` (or flat-root marker) directly.

Nominal roots likewise carry the descriptor the caller already found. The
`nominal` argument of `deserialize_nominal_buffer_with_context` is the caller's
`reflect.find_nominal(name)` result: `deserialize_nominal_buffer` and
`deserialize_nominal` look it up once themselves, and transfer's packet worker
passes the result of the lookup `initialize_nominal_raw` performs before or
after loading the declaring module. The shared slice raises the unknown-name
error for nil and the kind-mismatch error otherwise, then hands the record or
union descriptor to private `deserialize_record_buffer` /
`deserialize_union_buffer`. Those check the message size and require public
members. A descriptor whose name has a
[generated codec](#generated-nominal-codecs) (`find_named_codec`) then decodes
through it with the caller's context and holder; any other root slice is parsed
and decoded reflectively. These name-based roots therefore perform one registry
lookup and allocate no `reflect.Type` wrapper.

`deserialize(bytes, descriptor)` reaches the same helpers after `resolve_type`.
A `Type.is_record` / `is_union` descriptor dispatches directly. A
`Type.is_named` descriptor first checks `find_nominal` and then calls
`NamedType:resolve()`, whose state-local cache
([reflection](standard-library-reflect.md#descriptor-hydration)) allocates
that name's wrapper only on its first resolution in the state. Root errors keep
one order on every entry: descriptor or name resolution (unknown nominal,
cyclic alias), root-kind rejection (not a record or union, nominal kind
mismatch), then the 2 GiB size check, then the public-member check. For
`deserialize` this resolves the descriptor before the size check, so an input
over 2 GiB with an unknown or non-nominal root descriptor reports the
descriptor error.

`titan.protobuf` never imports `titan.transfer` or `titan.thread`. Instead,
`transfer` installs its `packet_context` resolver once via
`set_packet_context_provider` and mediates capability registration via
`transfer.register_resource` -> `protobuf.register_resource_codec`. That
resolver answers `nil` without resolving the current execution while no packet
frame is installed anywhere in the Lua state (`active_scope_count` in the
[transfer scope mechanics](transfer-library.md#scoped-resource-table-and-manual-resource-ownership)),
so a standalone `serialize`/`deserialize` costs one
provider call and one integer test rather than an execution lookup.
`record_identity` inspects a candidate userdata's metatable directly
(`TITAN_BRAND == TITAN_RECORD`) without Lua stack or heap allocation; all
erased applications of a generic record (`Sender<|integer|>`,
`Sender<|string|>`, `Sender<|value|>`) share one canonical metatable identity.
`nominal_table` uses `titan_reflect_named` to obtain the published owner's
checked metatable slot and caches only hits in traced `nominal_tables`.
`find_resource_codec_by_name(name)` uses that identity to read
`resource_codecs[identity]`. Modules loaded after `protobuf` and retried
initializations remain visible; a type name spelling alone grants no
capability. `write_resource_index_bytes` is the single C-only
four-byte little-endian index writer shared by `write_resource_index` (which
reserves and appends four bytes into an owned `titan_protobuf_buffer`) and
`transfer.attach_resource` (which builds the four-byte index string for opaque
hooks).

Outside a [portable codec](#portable-copied-data-policy),
`Encoder:record_value` and `union_value` enforce public nominal and complete
member visibility. Both contexts retain active-path cycle detection, the
[nesting limit](#nesting-limit), and normal field and variant traversal. The
inspected-root helpers check the 2 GiB message limit after encoding. Root
custom-hook and root resource-codec selection belong to `titan.transfer`;
ordinary `protobuf.serialize` keeps its structural public-data rules. See the
[owning API inventory](../language/standard-library-protobuf.md#api) and
[transfer classification](transfer-library.md#flat-packets-and-direct-classification).

## Nesting limit

One budget, `TITAN_CODEC_DEPTH_LIMIT`, bounds every codec path. It is
defined in `titan-runtime/transfer.h` as 128 on both native and browser
targets. `titan/protobuf/native.h` includes that header, so `protobuf.titan`
reads it as `ffi.TITAN_CODEC_DEPTH_LIMIT` through its existing import. The reflective
`require_depth` (used by the encoder, the decoder, and `schema`) and the
generated codecs' `titan_codec_depth` (also used when their field reader skips
a group) raise when a depth exceeds the budget, with `protobuf: nesting
exceeds <budget> levels` built from the macro in both. The budget is raw:
each record or union with fields probes them one level deeper, so 128 accepts
a 127-record chain at a nominal root, while a union whose selected variant has
no parts probes nothing deeper and is accepted at the budget itself. An
anonymous field root (`serialize_fields_to_buffer_with_context` and
`deserialize_fields_slice`, so also `PortableCodec`) starts its fields at
depth 2, so a chain in one of its fields holds at most 126 records and 127
raise; the SDK peer counts the same way. There is
no reflective-only limit and no separate `transfer` constant: `transfer`
encodes and decodes through these paths, so the one define bounds it too.
The boundary tests derive their depths and messages from the macro:
`encode_127_accepted`, `decode_128_rejected_by_both`, and
`partless_union_at_128` apply on both targets, and
`test_dynamic_public_view_limit_on_coroutine_stack` in `protobuf.portable_tests`
checks the anonymous-root maximum and its rejection one record deeper.

### Reflective frame budget

The same nesting boundary holds on a Task or coroutine stack, not just on the
main stack. Keep `decode_field` and `Encoder:field` thin: normalize the
descriptor, check depth and presence, and dispatch to the appropriate arm.
Each arm owns its temporaries. Unwrap Options in a loop at the same depth;
recursing through the dispatcher would retain a second frame for every
optional link.

Union selection and dynamic nominal identity lookup finish before child
traversal. Record codec lookup and constructor eligibility likewise finish
before reflective children. The record arm selects ordinary or public-view
field traversal directly; neither traversal forwards to the other. Portable
public-field constructor invocation runs after all child fields have decoded,
in its own short-lived frame. Conditional trace updates use small helpers
rather than adding temporary root slots to every retained traversal frame.

The native x86-64 validation (`-O0`) budget is a sum of at most 6 KiB of
compiled stack frame reservations per nesting level for each recursive shape.
At 128 levels this reserves at most 768 KiB of a 2 MiB coroutine stack,
leaving more than 1 MiB for the caller, raising, and failure-only replay.
The measured dispatcher reservations, in bytes, are:

| Dispatcher | Monolithic dispatch | Thin dispatch |
| --- | ---: | ---: |
| `decode_field` | 8656 | 1200 |
| `Encoder:field` | 6128 | 816 |

The complete retained chains include the arm and traversal functions, not
just the dispatcher. A dynamic nominal retains two dispatchers: one for the
`value` field and one for its nominal payload. The optional-record chain
retained two dispatchers with monolithic dispatch, but now retains only one.

| Shape | Monolithic decode | Thin decode | Monolithic encode | Thin encode |
| --- | ---: | ---: | ---: | ---: |
| Optional record | 19456 | 3360 | 14144 | 3392 |
| Union part | 13200 | 3264 | 8576 | 3520 |
| Array of Arrays | 10848 | 3424 | 8288 | 2912 |
| `value` holding a nominal | 23504 | 5808 | 16240 | 5664 |
| `value` holding a portable public-view record | 30224 | 6016 | 16240 | 5664 |

These are installed-provider C-body frame reservations, not a portable ABI
property. Coroutine tests exercise accepted values, innermost failures,
over-limit values and cycles on native and browser targets; the sanitizer
lane exercises the same boundary with its larger frames. The nesting budget
bounds the codec's traversal, not stack already consumed by its caller.

## Generated nominal codecs

The compiler emits a codec pair for every public record or union that the
reflective codec could encode (`src/titan-compiler/llvm/codecs.titan`,
`eligible` / `encodable`): every field or variant is public, no member is
named `to_transfer_payload` or `from_transfer_payload`, and every field or
part type is `nil`, a boolean, integer, float, string, `value` (including
erased generic parameters), record, union, Titan Array, a counted `owned T[]`
over a supported complete C primitive scalar (`profile`: 1–64-bit
`cmodel.CType.integer`, `plain_char`, `c_bool`, `f32`, or `f64`), or a foreign
integer, float, pointer, complete struct,
or fixed array, or an Option of one of those. Eligibility is per nominal, so
recursive declarations never depend on declaration order. A nominal with a
field the reflective codec always rejects (callables, Maps, Interfaces,
non-counted `owned *T`, non-primitive `owned T[]`, or union C types), private
members, or hooks stays entirely reflective, as does a nominal whose decoder
frame would exceed 64 directory entries: a record's fields, or one union
selector plus the largest variant's parts. Each entry is 32 bytes at up to
`TITAN_CODEC_DEPTH_LIMIT` nesting levels (128 on both native and browser
targets). The union selector validates the complete wire message but stores
only the one recognized occurrence; zero, repeated, replaced, or non-message
variants hand back to the reflective decoder after that validation. One shared
parts directory serves the selected variant, so variant count does not grow
that directory. Wider records or payloads stay reflective, whose per-level C
stack does not grow with field count.

The declaring module emits one `TitanTransferCodec` entry per codec
(`src/titan-compiler/llvm/codecs.titan`, `llvm/reflection_rows.titan`). In
ABI 3 (`TITAN_BUILD_ABI3`), the owner's optional `__titan_codecs`
(`TITAN_CODECS_SYMBOL`) resolver branch returns a `TitanCodecModule` pairing
the exact `TitanReflectionModule *arena`, its nominal count, and one entry
pointer per nominal in that arena's order. LLVM-emitted nominal callbacks
drive the nine C wire primitives in `titan-runtime/abi3_codecs.c`
(`titan_wire_enter`, `titan_wire_leave`, `titan_wire_begin`, `titan_wire_end`,
`titan_wire_depth`, `titan_wire_put`, `titan_wire_select`, `titan_wire_parse`,
and `titan_wire_get`), which bridge into
the shared buffer and reflective handoff runtime in `titan-runtime/transfer.h`.
A missing table or a null pointer in the vector selects reflection. A different
arena, mismatched count, wrong kind or name, missing callback, or a codec for a
nonpublic or partially visible declaration is an error. The initializer needs
no separate registration call: publication indexes each canonical metatable in
the private activation so `titan_generated_codec` runs in constant time;
`TITAN_MT_CODEC` remains defined in `titan/ffi.h`, but its lookup in
`titan-runtime/transfer.h` sits in the non-ABI 3 `#else` branch so no
metatable-supplied code address is ever followed under `TITAN_BUILD_ABI3`. During initialization the
owner can already use its metatables through the checked arena; a failed or
displaced initializer cannot keep that authority.

*(Historical ABI 2 note: the legacy generated-C provider bound the canonical
metatable under `TITAN_MT_CODEC`; in ABI 3 that `#else` branch is disabled.)*
These layouts and the inline codec runtime in `transfer.h` are
[generated-code ABI](codegen-overview.md#compiled-module-abi).
`find_generated_codec` reads the binding with raw table reads and returns nil
when the metatable also has a registered resource codec
(`transfer.h` `titan_codec_for_metatable`), so resource capabilities keep their
precedence. Erased generic applications share the one metatable and entry.

The entry's address is the nominal's codec identity tag. ABI 3 checks the
qualified name at registration, not on the published lookup path. In the
generated-C backend the entry is an element of the declaring module's
`TITAN_MODULE_PRIVATE const` `<prefix>\u2119_transfer_codecs` array, defined
once in the module's part 0 (internal linkage when the module is unsplit; an
unexported symbol shared by its parts when it is
emitted under [the object anatomy](codegen-overview.md#anatomy-of-a-generated-object)), not a

string literal, so the linker cannot merge it with another nominal's entry,
and each entry also points at its own distinct name. The address is defined
exactly once in each image that contains the declaring module, and no other
module names it: consumers learn it only from the canonical metatable binding
that the declaring module's initializer installs in each Lua state. Every
comparison therefore happens within one state, between entries that the
state's single canonical module instance published. This holds unchanged for
an archive member linked into an executable or DSO, a separately opened DSO,
and a Windows DLL. There are no cross-image data references, symbol
interposition, or `dllimport` thunks. Two images that both embed one module
carry two entries, but a state binds only its canonical instance's entry. A
generated field encoder or decoder needs no comparison. The static field type,
or the declared type's canonical metatable that the decoder is passed, fixes
the metatable whose bound entry it calls. The reflective `Encoder:field`, whose
descriptor and candidate can disagree (for example under `serialize_fields`),
selects a generated codec (`find_field_codec`) only when the candidate's
metatable is the canonical metatable registered under the descriptor's name:
one Map read and one pointer comparison, since that metatable binds the
nominal's sole entry. It then reads that entry once and requires the matching
record or union kind. Otherwise, including a matching nominal without a
generated codec or with a registered resource capability, it falls back to
reflection, which encodes a matching nominal and raises `protobuf: record type
mismatch`, `protobuf: union type mismatch`, `protobuf: expected a record`, or
`protobuf: expected a union` for a mismatch.

A generated codec *is* the reflective codec specialized to one storage plan,
sharing one root state with it (`TitanCodecState`): the buffer, the packet
context, the reflective `Encoder`'s active Map, a C-stack path of the open
generated frames, and one Lua stack slot holding the root's reusable
`Encoder`. It writes identical bytes and raises the same diagnostics before
failure-only position attribution; a generated subtree's position can be
abbreviated. All generated-codec entries (`serialize_generated`,
`serialize_generated_to_buffer`, `Encoder:record_field`, `Encoder:union_field`)
gate on `is_trusted_buffer(buf)` before entering generated code, so a buffer
carrying a custom `grow` callback routes through the ownership-safe reflective
encoder without adding checks inside generated frames, and
`titan_codec_put_nominal` remains zero-overhead.

Booleans, integers, floats, strings, their Options, nested records and unions,
the nil and scalar arms of `value` fields, hole-free scalar and homogeneous
dynamic Titan Arrays (`TITAN_CODEC_ARRAY_{DYNAMIC,BOOL,INT,FLOAT}` via
`titan_codec_try_put_packed_array_field`), eligible counted `owned T[]`
primitive arrays (`titan_codec_put_owned_c_field`), and fixed primitive
`foreign T[N]` arrays (`len >= 1`, via `titan_codec_put_c_array_field`) are
encoded natively. Nested nominals dispatch through their own bound codec after
the same registered-resource check by expected type. Owned and fixed primitive
C array helpers take a stack-allocated `TitanCodecCProfile` (`wire_family`,
`is_signed`, `is_bool`, `bits`, `elem_size`). Every other field—including a
`value` holding a nominal, Array, or `owned T[]`, or a scalar Array containing
holes or mixed elements—is handed to the reflective field codec through one
fixed Titan entry (`codec_handoff`), called through its native entry like any
first-class Titan call. `titan.protobuf`'s initializer, the sole producer
of `TitanCodecState.handoff`, authenticates the entry at initialization.
ABI 3 checks the actual binding again before each indirect call. Only after
the declaring owner's roster authorizes the key pointer does it compare
the counted key to
`TITAN_CODEC_HANDOFF_TYPE`, the exact type
`function (value, value, value, value): (value)`, and raises
`protobuf: invalid codec handoff` otherwise, so a changed handoff signature
fails module initialization.
`spec/compiler/titan/compiler_tests/execution/nom_codec_test.titan` and
`nominal_ir_test.titan` pin that spelling and the `TitanCodecHandoffEntry`
typedef to the compiler's own
function-type identity and native-entry signature. A generated codec compiled
against another `transfer.h` relies on the one-SDK rule. A registered resource
field runs the reflective resource branch with the carried context (resolved
from the current execution only when the root carried none). Any other field
runs `Encoder:field` with the field's hydrated descriptor on the state's
`Encoder`: the enclosing reflective `Encoder` when `Encoder:generated` entered
the codec, otherwise one created by the root's first such handoff and rooted in
the state's stack slot until the root returns. Each handoff sets that
`Encoder`'s `path` to the handing frame's path for the field. In the other
direction `Encoder:field` and `decode_field` check resources before calling a
generated record or union codec, if present. The encoder looks up the codec
before hooks, while the decoder checks hooks first; behavior is identical
because hooked nominals never receive a generated codec. These checks precede
value inspection. Cycle detection consults both the active Map and the path, so
cycles through mixed frames raise `protobuf: cyclic object graph` exactly as on
the reflective path, and depth is passed through both sides unchanged. An
encoding frame with any field that can reach the reflective codec (a handed-off
field, a `value`, a nested nominal, or a Titan Array (`types.Type.array`) that
may fall back on holes) pushes its record onto the Lua stack
(`encodes_reflectively`), so a hook
that drops the last reference to it and collects cannot free the record under
the frame. Generated nil result and reusable scratch slots are initialized
through `setnilvalue2s` before advancing the Lua stack top, following the
coder's stack-aware slot-initialization contract.

A `value` field is one nested `TitanValue` message (absent when nil) holding a
single arm: 1 boolean, 2 sint64, 3 double, 4 bytes, 5 a nominal as {1 module,
2 qualified name, 3 the bytes a field of that nominal type carries}, 6 a Titan
Array of `TitanValue` elements (`TitanValue_Array`, with packed scalar lanes
3/4/5), or 7 a `TitanValue_OwnedCArray` carrying `TitanValue_OwnedCArrayType`
(field 1) and packed `items = 1` bytes (field 2). The reflective
`Encoder:dynamic` and `decode_dynamic` own the arms; decoding selects the last
recognized arm, a message with none is nil, and Array constness is the observed
one. The nominal arm decodes through `decode_field` with the resolved record or
union descriptor, so hooks, registered resources, and generated codecs apply as
for a static field. Lookup uses the registered nominal; `titan.transfer`
installs `set_nominal_loader(initialize_nominal)` so a packet decode (or
transfer flat-root context, any non-nil `Message.context`) loads the named
module on demand, exactly as for a packet root, in any destination state. A
generated decoder reads one length-delimited `TitanValue` holding at most one
scalar arm natively and hands every other `TitanValue` to `decode_field`
through the frame's one-field `Message`; a generated encoder writes the nil and
scalar arms and hands a nominal, Array, or `owned T[]` to the state's `Encoder`.

The generated decoder mirrors `read_message_slice` and `decode_field`: it
validates the complete message first with the same pre-suffix error strings (keys,
varints, lengths, groups and their depth, wire kinds), recording the latest
occurrence of each declared field, then checks depth and decodes the declared
fields in order with the reflective missing-field, wire, and boolean checks.
Nested messages are parsed when their field is decoded. A field without a
native decoding (and a present `nil`-typed field, whose slice the reflective
decoder validates) runs `decode_field` with the field's hydrated descriptor on
a `Message` holding only that field's single latest occurrence (or none):
`decode_field` reads only the latest occurrence of its number, so it decodes
exactly as from the parsed message, and one such `Message` per decoding frame,
rooted in a frame stack slot, serves all of the frame's handed-off fields. A
repeated field, which merges, reparses the frame's message instead, as does a
union message with other than exactly one length-delimited recognized
occurrence for the whole union. An absent optional field is nil without a
handoff.

Scalar Titan Arrays, eligible counted `owned T[]` primitive arrays, and fixed
primitive `foreign T[N]` arrays also have generated decode fast paths backed by
fallback `_scratch` slots and per-field `_fast_done_k` flags
(`has_fallback_result`):

- When `entry->count == 1` and `entry->wire == 2`, a scalar Titan Array
  (`types.Type.array`) tries `titan_codec_try_get_packed_array`, allocates the
  single-resized Array into `_rec->uv[slot.uv].uv` with
  `luaC_barrierback(L, obj2gco(_rec), &_rec->uv[slot.uv].uv)` and
  `luaC_checkGC(L)`, pushes `nil` into `_scratch + k`, and sets
  `_fast_done_k = 1`.
- An eligible `owned T[]` (`types.Type.owned`) decodes via
  `titan_codec_decode_owned_c_data` into a fresh counted `Udata` tagged with
  the module's own cached metatable (`_mod->uv[mt_slot].uv`), installs it in
  `_rec->uv[slot.uv].uv` with `luaC_barrierback` and `luaC_checkGC`, pushes
  `nil` into `_scratch + k`, and sets `_fast_done_k = 1`.
- A fixed primitive C array (`cmodel.CType.array` with fixed count `N`)
  validates framing, exact count `N`, and numeric bounds before writing all
  `N` C scalars directly into the embedded member via
  `titan_codec_try_get_packed_c_array`, pushes `nil` into `_scratch + k`, and
  sets `_fast_done_k = 1`.
- Whenever fallback is needed (`entry->count != 1`, legacy `items = 1` wire,
  mixed/hole-bearing arrays, wrong fixed-array count, or malformed wire needing
  reflective error replay), `_fast_done_k` stays `0` and the generated decoder
  runs `titan_codec_decode_field` into `_scratch + k`.

Decoding allocates the destination with the reflective constructor's storage
steps (`luaS_newudata`, module metatable, zeroed payload), roots it before any
other allocation, stores traced fields with `luaC_barrierback`, and never calls
`new`. Reflectively decoded fields stay on the Lua stack until the frame has
decoded every field and are then stored in field order (`if (!_fast_done_k)`
for fields with a fast path) through `abi3_codecs.c` wire helpers, because
`decode_record` decodes every field before `construct` converts any: a later
malformed field therefore raises before an earlier field's conversion error,
and every field's hooks and resource claims run first, as on the reflective path.

Native string decoding publishes the new `TString` into the rooted record or
union and applies its backward barrier before `luaC_checkGC`. The scalar
string arm of `value` likewise pushes the result before polling. The
reflective decoder's counted pointer-to-string conversion also publishes its
new string before polling, without an extra byte copy. Deferring the poll to
the next entry would let a trimming allocator such as glibc's return its free
tail before each large string allocation, repeatedly releasing and faulting
the same pages.

Generated codecs serve `serialize_to_buffer` (before `reflect.inspect`, on
trusted buffers), the inspected-root entries, `deserialize`,
`deserialize_nominal*`, transfer packets, and every nested record or union
reached by either codec; a nominal with a codec always decodes through it. The
collaboration entry `serialize_generated_to_buffer` runs the supplied generated root even when
the diagnostic `use_generated_codecs(false)` disables ordinary generated
lookup. Native differential tests use that diagnostic as the reflective
oracle, comparing error messages up to the optional abbreviated suffix.

### ABI 3 codec handoff

The [ABI 3 runtime](binary-compatibility.md#abi-3-runtime-views) checks the
handoff's counted `TAK` key for four `value` inputs and one `value` result.
`titan_codec_call` snapshots the handle, item, packet context, and kept
value before passing their addresses to the native entry. In particular,
the item pointer can refer to a Lua stack that the call moves. The caller's
traced owners keep each snapshot live; the first indirect result has a
separate `TValue` destination. The generated-C runtime retains its own
by-value convention and checks its own textual tag.

## Error positions

Encoding and decoding locate failures only after the original traversal raises.
The execution roots have function-level `catch` clauses:
`encode_generated_root`, `encode_record_root`, `encode_union_root`,
`serialize_fields_to_buffer_with_context`,
`serialize_array_to_buffer_with_context`, `deserialize_record_buffer`,
`deserialize_union_buffer`, `deserialize_fields_slice`, and
`deserialize_array_slice` (`is_array_root`). Public entries that
forward to these roots, including `PortableCodec:encode` and `decode`, do not
add a second catch.

`locate_encoding` and `locate_decoding` ignore non-string errors and strings
without the reserved `protobuf: ` prefix. They install one module-local
`CodecTrace` for a synchronous replay, then clear it with `defer`. The trace
bypasses generated codecs until its trail has 16 segments. At that point a
nominal with a generated codec hands back to it; a nominal without one stays
reflective at every depth. `CODEC_TRACE_DEPTH_LIMIT` is the one named bound.
No generated-codec structure, function pointer or inline helper in
`transfer.h` changes.

The reflective frames append a quoted member or one-based index before
descending. They remove it only after a normal return, not with `defer`, so
an error leaves the trail. A generated hand-back freezes the trail, including
through reflective field handoffs below it. Normal return resumes recording
for following siblings. An error inside that subtree adds `...` to the
hand-back path. A `value` wrapper adds no segment.
Portable creation paths and runtime traces share `path_member` and
`path_index`, with the [JSON path spelling](../language/standard-library-protobuf.md#errors).

Trace mode retains structural checks but skips transfer-hook and resource
callbacks and public constructors. It never performs an ambient packet-context
lookup or calls the demand module loader. Decoding marks skipped values and
their enclosing frames incomplete: default storage construction still runs
for complete frames, but cannot receive a fabricated nil in place of an opaque
callback result. Following fields are still visited. Hook-validation failures
are not attributed.

The replay retains generated codecs below its 16-segment reflective prefix
instead of replacing the whole generated chain with reflective frames. This
keeps the replay's added reflective portion bounded. The worst-case
64-field, 128-level failure must raise without crashing in native, sanitizer
and browser validation: replay must not turn the first attempt's raised error
into a crash. These are codec bounds, not a guarantee about stack the caller
has already used.

The trace retains whether the first attempt used generated code. In
particular, a saved codec passed to `serialize_generated_to_buffer` can run
while ordinary generated lookup is disabled; its replay still hands back
below the bound. An ordinary reflective traversal with lookup disabled stays
reflective and retains its complete path.

Encoding replays into its own initialized heap buffer, acquired immediately
before a deferred `titan_protobuf_buf_free_heap`; it never writes into the
caller's buffer. Decoding retains the supplied context, string holder and raw
buffer borrow. The trace appends ` at <path>` only if the replay raises the
whole original message at a non-root position. A successful replay, a different
error or a diagnostic allocation failure leaves the original error and
traceback intact through bare `raise`; an attributed message preserves the
original traceback explicitly.

The prefix is a diagnostic namespace, not provenance. A transfer hook,
resource callback or public `new` that raises a message beginning with
`protobuf: ` can acquire a suffix naming a later position if the replay
reproduces that message there. Errors without the prefix and non-string errors
are unchanged. Callbacks are never repeated to obtain a position.

The successful traversal adds one protected region at its execution root and
nil checks in reflective frames and codec lookup. It allocates no trail,
formatted path or replay buffer and performs no second traversal.

## Encoding

The encoder keeps an active-path Map keyed by the original nominal or Array
value. A deferred removal accompanies every entry, so exceptions unwind the
cycle detector. Shared values outside the active path are encoded again. The
ordinary encoder does not prevalidate the entire declared type graph; it
resolves and checks descriptors as their values are visited. Union traversal
visits the active payload only; ordinary protobuf's all-public type flag still
rejects private variants anywhere on that nominal declaration. Portable codecs
instead validate the public schema at creation.

Where the declared type is a record or a union, the value can be an Interface
wrapper around one, stored by [constrained generic
code](generics.md#focused-cast-and-adapter-insertion). A generated
codec does not recognize the wrapper's metatable and hands the field to
`Encoder:field`. There `inspect_declared` removes one wrapper, before the hook
lookup, the comparison of nominal names and cycle detection, and the object is
then encoded reflectively. `Encoder:resource_field` does the same for a packet
resource. A bare object with a generated codec never gets that far, so it pays
nothing. In a slot with no declared type (`value`, an erased generic
parameter, or an Array that is itself the root of a transfer) the wrapper is the
value, and it is rejected.

All wire accumulation writes into a pluggable, expandable native buffer,
`titan_protobuf_buffer` (`data`, `length`, `capacity`, a `context` pointer and a
`grow` callback). The buffer, its writers and the fixed64/double readers live in
the SDK header `titan-runtime/transfer.h` because generated nominal codecs in
every module append through them.

`titan_protobuf_buf_reserve(buf, extra)` computes `needed = length + extra`
(failing if that overflows `SIZE_MAX`) and starts from `max(capacity, 64)`:

| Case | Requested capacity |
| --- | --- |
| bulk: `extra > 4 * max(capacity, 64)` | `needed + max(256, needed / 8)` (division rounds down); exactly `needed` if the slack would overflow |
| otherwise | the largest power of two no greater than `max(capacity, 64)`, doubled until `needed` fits; exactly `needed` if the next doubling would overflow |

The bulk slack absorbs proportional trailing fields, packet metadata and
attachment entries without retaining the next power-of-two block for one large
byte field: at most 12.5% of `needed` for requests of at least 2,048 bytes, and
256 bytes for smaller bulk requests. Growth after a bulk allocation rejoins the
power-of-two sequence instead of doubling an off-sequence capacity, so streams
of small writes stay amortized O(1). Later writes that together exceed the bulk
slack trigger a second payload-sized reallocation through normal growth. A NULL
`grow` fails the reservation; the heap grower `titan_protobuf_heap_grow` leaves
`data` and `capacity` unchanged when `realloc` fails.

Transfer's structural packets (`init_packet_buffer`,
[flat packets](transfer-library.md#flat-packets-and-direct-classification))
reserve the packet header plus at most 64 metadata bytes up front. On supported
targets that request stays below an empty buffer's 256-byte bulk threshold, so
it takes the doubling branch and never receives bulk slack. A 64 KiB top-level
byte field then causes one bulk growth after the small initial allocations, and
ordinary metadata and a one-endpoint attachment tail fit in its slack.

Callers allocate the buffer descriptor as GC-owned storage
(`owned *titan_protobuf_buffer = foreign titan_protobuf_buffer.new()`). The
descriptor's GC ownership is separate from its heap buffer: pair
`protobuf.init_heap_buffer(buf, 0)` with `defer ffi.titan_protobuf_buf_free_heap(buf)`
so `buf->data` is freed on normal exit or unwind. Initializing directly with the
C inline `titan_protobuf_buf_init_heap` installs the header's `static inline
titan_protobuf_heap_grow`, which `is_trusted_buffer` treats as an untrusted
custom `grow` callback and therefore encodes on the reflective path. This
storage choice is not a requirement of caught-error recovery: an automatic
descriptor passed through a tracked mutable address also retains the
serializer's completed writes.
String-returning entry points
use such a heap buffer outside the Lua GC and materialize the final Lua string
once at the root. Never keep an interior `data` pointer across a reservation.

No sizing pass replays a custom encoder. Nested length-delimited
messages reserve a one-byte length slot at `begin_nested` and patch or shift in
place at `end_nested`, avoiding intermediate per-message writers or string
allocations.
Varints use logical shifts on the 64-bit integer carrier, including unsigned bit
patterns represented by negative Titan integers. ZigZag preserves the complete
signed range. Fixed floating and pointer payloads write little-endian bytes
directly into the buffer. Foreign signedness and width checks run before
publication. Structs use member order; nested fixed arrays use their projected
values and target construction validates the actual C extent without evaluating
C expressions in Titan.

`find_transfer_hooks` memoizes the validated `(encode, decode)` pair of
`reflect.MethodType` and `reflect.StaticFunctionType` (or a negative sentinel)
per nominal record name (`descriptor.name`) in a module-local Map, and
`encode_transfer_payload` shares the module-local
`active_record_payloads` ephemeron Map so nested (`depth > 1`) and root hook
invocations enforce one reentrancy guard without permanently rooting abandoned
encoding graphs. Lexical removals restore that guard on normal and error exit.
Nested records (`depth > 1`) first check `find_resource_codec_by_name`. When a
registered `ResourceCodec` matches `expected.name`, `Encoder:field` calls
`encode_resource_field`, which checks `record_identity(candidate)` against
`codec.identity`, calls `codec.encode(self.context, candidate)` with the
packet's carried context, and writes the wire key, length 4 and the four-byte
little-endian slot index through `write_resource_index`, without
`reflect.inspect` or a four-byte Lua string. Generated codecs run the same
function for their resource fields. Other nested records that provide both
`to_transfer_payload` and `from_transfer_payload` encode as `optional bytes`
through their hooks instead of requiring public fields.

### Packed scalar Arrays and Lua 5.5 array lanes

A Titan Array's backing `Table *` stores its `Udata *` proxy at physical index
0, its logical length in `*lenhint(backing)`, and positive elements `1..len` in
Lua 5.5's split tag/value lanes (`*getArrTag(backing, i)` and
`*getArrVal(backing, i)`). `titan_codec_scan_packed_array` (`transfer.h`) walks
`*getArrTag` directly across `1..len` (`len < backing->asize`):

- Typed `{boolean}` / `{boolean?}` require `LUA_VFALSE`/`LUA_VTRUE` and typed
  `{integer}` / `{integer?}` require `LUA_VNUMINT` without coercion, while typed
  `{float}` / `{float?}` accept both `LUA_VNUMFLT` and `LUA_VNUMINT` (widening
  integers via `(double)i`); all three target field `packed = 3`.
- Dynamic `{value}` / erased `{T}` / root transferred Arrays classify from
  element 1 and require every remaining tag in `1..len` to match the same exact
  scalar lane without coercion (`packed_bool = 3`, `packed_int = 4`,
  `packed_float = 5` with strict `LUA_VNUMFLT`).
- Empty Arrays (`len == 0`) emit only `is_const = 2` (checked at `depth`,
  distinguishing absence from an empty container and never guessing a packed
  lane). Non-empty packed Arrays check `depth + 1 <= TITAN_CODEC_DEPTH_LIMIT`,
  reserve exact body bytes once, and write via
  `titan_codec_write_packed_array_body_unchecked`. When `!trusted_buf` in
  `titan_codec_try_put_packed_array_value`, the Array proxy is rooted on the
  Lua stack across the custom `grow` call and re-scanned afterward before any
  unchecked write (falling back to slot-1 if mutated past fit).
- Arrays containing interior `nil` holes, mixed types, or non-scalar elements
  fall back to `items = 1` slot messages, where nil slots produce empty element
  messages and `is_const = 2` preserves maybe-const state. Nil/optional omission
  and explicit scalar defaults match the presence markers in generated proto3
  schemas.

Decoding uses `titan_codec_try_get_packed_array` /
`titan_codec_try_get_packed_array_value` for single-resize bulk construction:
pass 1 validates wire framing, enforces `depth + 1` only when a packed field is
non-empty (`length > 0`), and counts elements inline (single-byte fast scan or
`titan_codec_varint` for booleans, `titan_codec_varint` for integers, 8-byte
stride for floats); pass 2 allocates one Array proxy and sizes its backing
`Table *` once (capped by `titan_codec_array_max_capacity()`) and populates
`*getArrTag`/`*getArrVal` directly. The standalone helpers
`titan_codec_validate_packed_bools` and `titan_codec_validate_packed_varints`
are instead used by the cross-worker transcode and owned-array wire validators
in `decoder.titan`. Legacy `items = 1` wire, interleaved packed/slot
occurrences, or errors requiring path attribution fall back to reflective
`decode_array`.

### Owned and fixed primitive C arrays

Counted `owned T[]` and fixed `foreign T[N]` arrays over supported complete C
primitive scalars share `types.c_primitive_scalar_info` (compiler),
`c_scalar_wire_info` (runtime), and `TitanCodecCProfile` (`transfer.h`). Fixed
primitive C arrays emit `packed = 3` (`Encoder:foreign_array` and
`titan_codec_put_c_array_field`) and verify exact length `N` on decode; counted
`owned T[]` arrays emit `items = 1` (`Encoder:owned_foreign_array_field`,
`serialize_owned_foreign_array_to_buffer`, and `titan_codec_put_owned_c_field`,
using `titan_codec_put_owned_c_data`, which re-measures integer varint lengths
after a custom `grow` callback and falls back to checked nested varint appends
if the payload grew past capacity). Static `owned char[]` and `foreign char[N]`
use `TITAN_CODEC_WIRE_SINT64` on every target.

Destination metatable identity and element byte size never come from wire bytes:

- **Builtins:** `titan_owned_find_builtin` (`transfer.h`) holds a closed
  14-entry `TitanOwnedBuiltin` table (`bool`, `char`, `signed char`,
  `unsigned char`, `short`, `unsigned short`, `int`, `unsigned int`, `long`,
  `unsigned long`, `long long`, `unsigned long long`, `float`, `double`).
  `titan_owned_builtin_metatable(L, b, create_if_missing)` always verifies any
  existing registry entry (`LUA_TTABLE`, `TITAN_BRAND == TITAN_OWNED`, exact
  `TITAN_MT_TYPE`, and `TITAN_MT_PAYLOAD == b->elem_size`), raising
  `"invalid Titan owned C metatable registry entry"` on tampering, and publishes
  a new metatable only when `create_if_missing != 0`.
  In ABI 3 the builtin `TITAN_MT_TYPE` is the exact closed surface name
  (`char`, `signed char`, `unsigned char`, etc.), not a Lua expression or
  a pointer into a particular image. Counted storage has exactly one
  integer UV. Check its count against the payload byte length *before*
  conversion to `size_t`; even on wasm32 the count is a Lua integer.
- **Typedefs & compiler `_init` verification:** `src/titan-compiler/cmodel.titan`
  records `cmodel.Origin` declaration scope (exposed on
  `reflect.Type.is_foreign_typedef.origin`), and `src/titan-compiler/llvm/reflection_c.titan` emits

  `[TITAN_MT_MOD]` on owned metatables and `[TITAN_MT_PAYLOAD] = (lua_Integer)sizeof(ctype)`
  **only** for counted owned arrays over supported complete primitive pointees
  (never `sizeof` on `owned *void`, incomplete aggregates, or function pointees).
  Module `_init` verifies `[TITAN_BRAND]`, `[TITAN_MT_TYPE]`, and
  `[TITAN_MT_PAYLOAD]` on any preexisting registry entry before adopting it.
  At decode time, `titan_registry_lookup_owned_mt` performs a pure non-inserting
  probe; `reflect.find_owned_foreign_array` + `classify_owned_mt_meta` verify
  authoritative positive `TITAN_MT_PAYLOAD` against the hydrated descriptor,
  stopping typedef-hop matching at recognized standard fixed-width/size aliases
  (`is_standard_fixed_alias`: `int8_t..int64_t`, `uint8_t..uint64_t`, `size_t`,
  `ptrdiff_t`, `intptr_t`, `uintptr_t`) so libc-internal intermediate aliases do
  not need to match across platforms.
- **Numeric bounds and `_Bool`:** `check_decoded_c_integer` (`protobuf.titan`)
  and `titan_codec_check_and_store_c_int` (`transfer.h`) range-check
  mathematical values across signed/unsigned wire families including at 64 bits
  (`uint64 >= 2^63` rejected for signed `int64_t`; negative `sint64 < 0`
  rejected for unsigned `uint64_t`). `_Bool` uses `sizeof(_Bool)` /
  `TITAN_MT_PAYLOAD` for byte stride and rejects values outside `{0, 1}` with
  `"protobuf: foreign boolean out of range"`.

### Cross-worker `was_policy` validation

`transcode_closure_wire` (`titan/protobuf/decoder.titan`) validates a closure
snapshot's `was_policy` (`{boolean}`) array across legacy `items = 1` slots,
packed `packed = 3` (wire `2` via `titan_codec_validate_packed_bools`), and
proto3 unpacked field `3` (wire `0`), enforcing `depth + 1` on non-empty packed
and slot entries, rejecting `nil` holes, and requiring exact `capture_count`
before Phase 2 confers packet resource-claim authority.

## Decoding

`WireReader` (`base`, `limit`, `position`) reads a `const uint8_t *` buffer
directly, validating each key and length before reading. A
varint has at most ten bytes and its tenth byte contains at most one payload
bit. Length-delimited fields must fit both the remaining source and the protobuf
size limit. Unknown groups are skipped with a bounded, matching start/end
field-number walk.

Each message owns a compact native directory of `titan_protobuf_field` entries.
An entry contains a field number, wire kind, integer bits or `(offset, length)`
slice, a previous-occurrence ordinal, and an index-chain ordinal; it contains
no GC pointers. The first entry lives inline in `Message`. Empty and
single-field messages allocate neither entry storage nor a lookup index. The
second entry allocates a counted `owned titan_protobuf_field[]` of capacity
four for entries after the inline first entry, doubling only when full. Growth
copies populated overflow entries, not wire bytes, and finishes before any
decoder borrows an entry address. There is no per-field record, Array
proxy/backing table, external malloc/free lifetime, or finalizer.

The first lookup in a multi-field message builds one zeroed, counted
`owned uint32_t[]` index. Its power-of-two capacity is at least twice the entry
count, and its size depends on the encountered field count, never the largest
numeric tag. Each bucket heads a chain of 1-based directory ordinals, with zero
as the empty sentinel. A chain links only the latest entry of each distinct
field number: insertion records the entry's preceding same-number occurrence
and lets the new entry take over that occurrence's chain position, so singular
scalars select only their final occurrence and repeated tags never lengthen a
chain. A probe visits only the distinct numbers sharing its bucket, so
adversarial tags cannot build open-addressing clusters across buckets.
Building the index takes expected linear time; later scalar lookups take
expected constant time. Ordered-only Array and union readers allocate no index.

Single-occurrence embedded messages and union variants parse child fields in
place. Repeated singular messages validate every matching occurrence's wire
kind, follow only same-number links, and concatenate slices in encounter order
before parsing the merged child. Merge scratch Arrays contain integer ordinals,
not wrappers for entries. Union traversal likewise keeps ordinals and discards
earlier chunks on a recognized variant change; unknown fields do not change the
selection. Array traversal retains wire order, slot positions, and the final
constness marker. Unknown-group contents are validated and skipped without
directory entries for their children.

The owning `Message` remains traced throughout entry and byte-slice use. Its
`holder` retains the backing string and is propagated to child slices: string
entry points pass their input as the root holder, and merged children hold
their concatenated merge string. A custom decoder that drops its caller's last
input reference therefore cannot free the bytes behind `Message.base`: the
holder keeps them for as long as the message is used, which can be longer
than the call whose input the caller roots
([values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport)).
Raw-buffer entry points pass no holder and retain their existing synchronous
caller-owned borrow contract. Neither an entry pointer nor `Message.base` owns
its bytes. Directory owners and holders therefore survive allocations,
reentrant custom decoders, and collection in a custom decoder without an
untraced owner hidden in native storage.

For allocation attribution, `Message:append`'s `self:entry(self.count)` call
runs once per wire-field directory entry, and `decode_field`'s
`require_depth(depth)` call runs once per decoded field, including recursive
Option dispatch.

Schema-directed decoding requires each non-optional field, validates the wire
kind, and constructs children before calling reflected construction for the
parent. When `decode_field` visits a record type with a registered
`ResourceCodec` (`find_resource_codec_by_name`), it validates wire kind `2` and
invokes `codec.decode(message.context, message.base + field.offset,
field.length)` directly on the borrowed wire slice using the carried
`Message.context`, without allocating a four-byte Lua string, calling a
reflected hook closure, or re-inspecting the constructed wrapper. No partially
constructed value is published after a failure. Type lookup uses the
destination state's initialized nominal registry; the nominal helper checks
both name and requested record/union kind and never guesses a module name.
Protobuf itself executes no module loader, with one exception: the nominal arm
of a `value` field names its declaring module, and while decoding with a
packet context (a non-nil `Message.context`) a missed name runs the loader
`titan.transfer` installed (`set_nominal_loader(initialize_nominal)`), then
looks the name up once more. Standalone decoding has no context and loads no
module, and `TransferValue:to_value` outside a packet loads only its root's
module (transfer's own step), never one named inside a `value`.

Every reconstruction builder (record fields, union parts, foreign-struct fields,
and foreign or const Array entries) is a fresh decoder-local Array, and every
const result is produced by a standalone `local frozen = ... as const {value}`
declaration. For records, unions, foreign structs, and foreign arrays the cast
operand is the builder local itself, which the checker's
[linear-use proof](const-values.md#array-relations-and-linear-use-analysis)
freezes in place. A const Array casts the result of a `decode_array_entries`
call instead; that function only returns its builder, so its declared result is
linear and the written cast of the call result also freezes in place. Neither
path allocates a shallow copy before `construct` or the parent field consumes
the Array. `decode_array` first selects the result shape from the declared
constness and, for a maybe-const Array, the final wire marker; a mutable result
returns the `decode_array_entries` builder unchanged. The element walk still
validates every marker occurrence at its wire position before any Array is
returned. Keep these casts out of call arguments and implicitly converted
returns, which would restore the copy.

The reader limits nesting and message size. Native reconstruction supplies the
final C range, qualifier, fixed-array extent, and construction checks. A decoded
pointer remains a borrowed address. No GC object from the source state enters
the destination heap.

### Metered compiler input

The compiler's metadata reader calls the compiled `titan.protobuf` provider
with a local, closed schema. The transport's `context` and the decoder's
`budget` are separate: supplying a packet context never enables metering,
and metered input has no packet authority.

```text
DecodeBudget.new(work: integer, elements: integer, allocation_bytes: integer,
                 max_depth: integer): DecodeBudget
DecodeBudget:charge(work: integer, bytes: integer)
deserialize_metered(bytes: string, descriptor: reflect.Type,
                    budget: DecodeBudget): value
```

One job shares the budget across the directory and its pages. The three
remaining counters are private; the depth ceiling is constant. Negative
limits fail construction. The compiler charges its own framing, checksums,
and graph materialization through `:charge` on that same budget. A charge
rejects negative amounts and checks both allowances before subtracting
either. Failure raises immediately and never refunds previous charges.

* **Work.** Prepay each message scan by its byte length, including unknown
  fields, groups, malformed input, and overwritten occurrences. Nested and
  merged slices pay for their own scans. Charge schema traversal, directory
  growth, index construction and each collision-chain probe, field and Array
  traversal, and byte copies separately. A long bucket chain cannot turn a
  small input into unbounded work.
* **Elements.** Debit each Array position before inserting it, in wire
  order, for legacy slots and packed and unpacked scalars. Reject a missing
  slot value before a trailing hole can disappear from the Array's length.
  A zero-length Array consumes no elements.
* **Allocation bytes.** Use conservative charges for decoder-owned storage,
  not a measurement of the Lua heap or allocator overhead. Charge native
  directory and index buffers at their new capacity times the entry width
  plus a header allowance, checking the product against the budget and
  `size_t`. Charge builders and fresh reflected instances before construction.
  Each Array position reserves 64 bytes for cumulative backing-store growth.
  A merge charges its ordinal scratch space, writer, chunk strings, contiguous
  buffer, and final string before their respective copies. Borrowed byte
  ranges retain their existing `holder` and need no byte copy.
* **Depth.** The configured ceiling applies to field traversal, Array
  elements, and nested groups. It cannot relax `TITAN_CODEC_DEPTH_LIMIT`.

Check all fields and all union arms, even absent or unselected ones, following
recursive nominal names once. Allow only public records and unions with all
members public, scalars, Options, and Arrays of fixed mutability. Refuse
transfer hooks, registered packet resources, `value`, foreign storage, and
other open or unsupported types. Reflected construction never invokes `new`.
The reader uses neither generated nominal dispatch nor the packed bulk
allocator, even in a nested field. It does not change `use_generated_codecs`
and does not replay failures to attribute paths. Normalization follows the
ordinary wire rules, including duplicate scalars and oneof merging; it does
not compare re-encoded bytes. The caller validates graph semantics separately.

## Anonymous root messages

`serialize_fields` accepts an ordered `const {reflect.Type}` descriptor and an
exact-arity variadic value run. It calls the same `Encoder:field` operation used
by reflected records, with the same declaration-order field numbers and root
depth. `deserialize_fields` parses one ordinary message and calls `decode_field`
for each declared type. Its explicit result range preserves the descriptor's
field count even when the final results are nil. Neither entry constructs a
nominal descriptor or changes the visibility checks on nested nominal values.

The descriptor remains in the hook's module; only bytes cross the state
boundary. Resource hooks describe pointer tokens, scalar state, and child
payload strings this way. Closure snapshots describe Arrays of converted
`TransferValue` policies and explicit-policy flags, passing the packet's
already-resolved `ResourceScope` to
`serialize_fields_to_buffer_with_context` and
`deserialize_fields_buffer_with_context`. Nested closures and custom
payloads are already byte strings, so this use does not introduce a recursive
native transfer representation or a separate field codec.

## Portable copied-data policy

`PortableCodec` owns the ordered root descriptors and a closed nominal-name
table. Creation walks public descriptors only, resolving named references
through `resolve_type`, and enters each accepted nominal before descending so
recursive types terminate. Each entry retains its resolved descriptor.
Private-field records additionally retain a compatible public constructor and
a public-field-ordinal to parameter-position mapping, when available. The
mapping is computed once at creation, not during each decode.

The creation walk excludes packet resources, foreign types, hooked records,
local nominals, Maps, Interfaces and functions. It accepts a public record's
public fields and a public union's public variants without requiring
`all_public`. Creation errors use JSON-style paths, with root-field indices,
quoted field/part names, and representative Array index 1.

The walk also collects each first-seen nominal name in a transient Array.
Creation sorts it in unsigned byte order with bottom-up mergesort and builds
the description with `string.writer()`. The codec retains only the finished
JSON string; `describe` returns that cached value. Root descriptors, public
record fields, public union variants and their named parts retain their wire
order. Options and Array constness are explicit wrappers, while nominal
references name entries in the closed table rather than recursively expanding
them. Name emission escapes JSON quotes, backslashes and control bytes without
adding a `json` import.

`portable_module` obtains the published nominal's checked reflection view
and copies the immutable transfer manifest's name into a Titan string.
The same manifest names a dynamic nominal's wire arm. The lookup neither
imports a module nor dereferences a resolver obtained from an arbitrary
userdata payload.

When `text` is nonempty, a temporary path Map records requested and resolved
positions. Description construction visits each canonical root, public field
and public variant part and resolves a marked position through its Option and
Array wrappers to a string. It rejects non-string positions immediately and
unresolved paths before returning the codec. The Map is not retained. Text
marks affect only the cached schema, never encoding, decoding or UTF-8
validation.

The traversal distinguishes a portable context:

- `Encoder:record_value` and `Encoder:union_value` skip their ordinary
  complete-public-visibility guards; the creation walk already checked the
  public schema. Private active union arms still raise.
- `Message:record_constructor` serves both the root `decode_record` and the
  field arm `Message:record_field`. It returns nil for an all-public record,
  which keeps direct default construction in `decode_record_fields`. For a
  record with local fields, `PortableCodec:record_constructor` returns the
  captured `PortableConstructor` or raises before any field is decoded.
  `PortableConstructor:decode_record` validates every public field, including
  discarded ones, and places mapped values in an argument Array in parameter
  order; `PortableConstructor:construct` then calls `new` with an explicit
  fixed arity, preserving nil positions.
- `decode_union` skips only its complete-public-visibility guard. Unknown
  ordinals retain ordinary wire rejection.
- `Encoder:begin_dynamic_nominal` requires a listed name, and
  `Message:dynamic_descriptor` obtains its descriptor from the closed table
  and returns before nominal lookup or demand loading.
- `Encoder:resource_field` and `Message:resource_field`, reached from the
  record arms of `Encoder:field` and `decode_field`, and the resource
  operations of `codec_handoff` reject packet resources before invoking either
  callback. The registry remains live, so registrations made after codec
  creation are rejected too.

Constructor compatibility comes from `RecordType:public_constructor` in
`reflect`, also used by `json`. Protobuf additionally requires each parameter
name to match a public field. An unavailable constructor makes that record
encode-only. Private-field records and private-variant unions have no generated
codec; generated parents hand them back to these reflective paths. Generated
nominal `value` arms and Arrays likewise preserve the closed-name check.
Every non-portable context follows its existing behavior unchanged.

`PortableCodec:encode` owns one heap buffer and immediately defers its release,
then calls `serialize_fields_to_buffer_with_context` with itself as context.
`decode` calls `deserialize_fields_slice` with that same context and the input
string as holder. Generated frames preserve the non-nil context and never
request lazy packet-context resolution. No transfer hook, resource callback,
new Lua C API call, or host-specific bridge is needed for this policy.

The wire mapping is unchanged for values accepted by both APIs: portable codecs
and ordinary anonymous messages produce identical bytes (including packed
scalar arrays), with the portable context relaxing only nominal public-view
policy and rejecting `TitanValue` arm 7 (`owned_c_array`) with
`"protobuf: owned foreign array is not portable"`.

The browser JavaScript peer (`titan-runtime/browser/titan-protobuf.mjs`) matches
the same packed scalar array encoding and decoding rules:

- On array encode, it preflights logical length and element values into one flat
  scratch array (`const snap = new Array(rawLen)`, leaving `undefined` for
  sparse holes and `null`/`undefined` entries rather than allocating per-element
  wrapper objects), emits `packed = 3` (or `packed_bool = 3` / `packed_int = 4`
  / `packed_float = 5` on `value` arrays) when non-empty, hole-free, and
  homogeneous, and falls back to `items = 1` slots otherwise.
- On decode, it accepts `items = 1`, packed wire, and proto3 unpacked scalar
  occurrences on packed field numbers, enforces `depth + 1` only on non-empty
  packed slices and present slots, and rejects `TitanValue` arm 7
  (`owned_c_array`) with `fail(path, 'non_portable_type', 'owned foreign array is not portable')`.

## Schema generation

The schema builder walks declared descriptors, separately from optimistic value
encoding. A nominal-name Map terminates recursive schema references. Nominal
identifiers use injective byte escaping, including underscores; structural
wrapper names derive from the owning field/part path. The encoder and schema
builder share field-number assignment, including the protobuf reserved range.

Every scalar field is proto3 `optional`; messages already carry presence. Union
variants are `oneof` members whose nested messages support empty and multipart
payloads. Titan Arrays emit `repeated <Slot> items = 1` and `optional bool
is_const = 2`, plus `repeated bool/sint64/double packed = 3` for typed scalar
Arrays or `packed_bool = 3` / `packed_int = 4` / `packed_float = 5` on
`TitanValue_Array`. Fixed C arrays emit `items = 1` plus `packed = 3` for
supported primitive scalars (`sint64` for signed integers and plain `char`,
`uint64` for unsigned integers, `float`, `double`). Counted `owned T[]`
primitive fields emit a nested message with `repeated <scalar> items = 1`, and
`TitanValue` includes arm 7 (`TitanValue_OwnedCArray owned_c_array = 7` with
`TitanValue_OwnedCArrayType` and `TitanValue_CTypedef`). Titan strings use
protobuf bytes so arbitrary byte sequences round-trip.

## Integration and verification

`titan.transfer` dispatches custom record hooks at a packet root before the
structural fallback; `titan.protobuf` dispatches them for nested record fields
as described under [Encoding](#encoding), and `serialize` keeps its public-field
policy at the root. Custom payloads and closure snapshots are immutable byte
strings before they enter the native transfer boundary.

The Unix and Windows standard providers include `titan.protobuf` and its Lua
entry, and its native tests are in the shared inventory. `titan.lua` and `titan.async`
depend on the codec through `titan.transfer`, so its loader
is available in independent-state preload snapshots and Receiver-only
applications. Explicit nominal carriers retain
their defining modules, nominal names, and bytes. Closure reconstruction uses
the codec to decode its snapshot against the receiving state's initialized types;
no operation reads another state's reflection descriptors.

Tests belong in `spec/stdlib/titan/protobuf/`: `protobuf.tests` and
`protobuf.portable_tests` import only the browser subset and run on both
targets, including raw index writers and portable codec policy, while
`protobuf.resource_tests` holds the `thread` endpoint cases. Same-instance
packet cases are in `transfer.tests`,
cross-state transfer lifecycle cases in the Lua/async/thread native owners,
and reflection/code-generation tests in their existing layers. Keep depth
cases derived from `ffi.TITAN_CODEC_DEPTH_LIMIT` and cover full-width
scalars, binary strings, custom constructors,
const fields, foreign aggregate projections, nil Array positions, graph
rejection, unknown fields, merge rules, malformed inputs, and schema/wire
agreement with an independent protobuf implementation. Foreign exportability
also needs a source-free compiled-consumer gate using the real declaring C
header.
