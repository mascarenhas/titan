# Interfaces

Interfaces provide nominal-declaration structural polymorphism: a `record` or
`union` satisfies an `interface` whenever it provides matching public fields
and methods without naming the interface in its declaration. In Titan 0.7.0,
interfaces are checked by `src/titan-compiler/checker/interfaces.titan`,
verified by `src/titan-compiler/verifier/witnesses.titan`, lowered through
`physical.titan`, and emitted by `src/titan-compiler/llvm/interfaces.titan`
and `llvm/adjustments.titan` over `titan-runtime/abi3_values.c`.

---

## Frontend representation

`syntax.DeclKind.interface_type(name, members, type_parameters)` holds
`syntax.InterfaceMember.field(name, annotation)` and
`syntax.InterfaceMember.method(name, signature, keyword)`. `checker` produces
a detached `types.Export.interface_type(owner, fields, methods, scheme)` and
records every checked `(concrete, interface)` satisfaction edge as an explicit
`types.Witness`.

---

## Direct structural satisfaction

`checker/interfaces.titan` verifies structural satisfaction at every
assignment, argument, return, or explicit cast (`x as I`), checking member
visibility at the use site (including private access where permitted inside
the declaring module or across direct `.titan` source imports; see
[Interfaces](../language/interfaces.md#structural-satisfaction-at-conversion-sites)):


- Interface fields are **always read-only**, written without a `const`
  keyword in the interface declaration, and **require a `const` field** on the
  satisfying concrete record (mutable record fields do not satisfy an
  interface field).
- Every interface method must exist on the concrete type with a compatible
  signature (parameter contravariance / result covariance / callable adjustment
  verified via `checker/relations.titan`).
- Generic interfaces and generic concrete nominals unify type arguments under
  erasure before producing the `types.Witness`.
- Distinct interfaces do not implicitly or explicitly convert to each other
  even if they declare identical members.

### Frozen conversion and adapter plans

Every implicit or explicit conversion between a concrete nominal and an
interface is elaborated once by the checker into explicit
`types.Adjustment.wrapper(actual, expected)` or
`types.Adjustment.unwrap(concrete)` nodes. Downstream `physical.titan` and
`llvm/adjustments.titan` never re-run structural type inference.

### Witnesses that generic code builds

A generic body can convert `Box<|U|>` to `Reads<|U|>` for its own parameter
`U`. The `types.Witness` keeps `U`, because plans find a pair by its applied
types, but there is no runtime schema for `U`. `physical.witness_crossings`
therefore tells `llvm/interfaces.titan` how each slot moves. A `Crossing` has
three steps, which `Image:boundary` runs in order:

1. **take:** from the giver's stored carrier to its applied type;
2. **plan:** the checker's adjustment, at the types that `U` erases to;
3. **store:** from the applied type to the taker's stored carrier.

The outer steps are
[relays](closure-adjustment-wrappers.md#callables-over-a-constrained-parameter),
present only for a callable whose two carriers a bound separates. Each is
planned from its own declaration, because the two can bound a parameter
differently or not at all. This also applies to a closed witness between
declarations with a constrained parameter.

A slot that both declarations type and store alike skips all three. A caller that
knows `U` then gets its own value back and not the bound's wrapper.

---

## Wrapper representation

An interface value is a Lua `Udata` (`abi.Rep.collectable()`,
`llvm/interfaces.titan:240–265`) whose metatable belongs to the declaring
interface's module (`titan.mt.<module>.<Interface>`):

- Traced user-value slots hold `uv[0]` = the **casting/witness-emitting
  module** `Udata` (not necessarily the interface's defining module; see
  `llvm/interfaces.titan:193–199,240–265`, `titan.c:3414–3432`), `uv[1]` = the
  wrapped concrete receiver `Udata`, followed by **boxed field snapshots**
  (`uv[2 ..]`) captured when wrapping (the wrapper's metatable belongs to the
  interface's declaring module).
- Native payload bytes hold the **method dispatch vector** (pointers to the
  witness entries for the interface's methods), not unboxed fields.
- `x is Concrete` tests the wrapped receiver's canonical metatable and returns
  a `boolean` (never throwing on mismatch); `x as Concrete`
  (`llvm/adjustments.titan:Image:unwrap`) checks the same metatable and raises
  a located type error on mismatch. Here `x` has the Interface's static type.

### Reading a concrete type

A `TValue` that must be a record or a union can hold a wrapper instead, usually
because [constrained generic code](generics.md#focused-cast-and-adapter-insertion)
stored it. `Image:nominal_object` (`llvm/values.titan`) handles both cases. It
compares the object's metatable with the expected one in line. Only if they
differ does it call `titan_wrapped_nominal` (`titan-runtime/abi3_values.c`), which
returns the object inside a wrapper or `NULL`. Four places use it:

| Place | Reads |
|---|---|
| `Image:checked` | `value` conversions and casts, Map values, generic fields and union parts, results of indirect calls, writes from Lua to fields and variables |
| `Flow:array_read` | Array elements |
| `Wrapper:input` | parameters of both Lua stack entries, and Array writes from Lua |
| `Flow:boxed_predicate` | `v is R` |

- **Authentication.** The helper requires `TITAN_BRAND` to be `TITAN_INTERFACE` in
  the object's metatable, by raw lookup. Lua code cannot name that key. It then requires
  userdata in `uv[0]` and `uv[1]`, and the expected metatable on `uv[1]`. The
  Interface itself does not matter. `titan_matches_nominal` stays exact, because
  `titan_interface_receiver` relies on it.
- **The other direction is unchanged.** `titan_interface_coerce` wraps only a
  record or a union, so an `I` wrapper never becomes a `J` wrapper.
- **`R?` holds the object.** `Image:checked` copies the input of an option of a
  nominal and boxes the object that it found. Otherwise the wrapper would remain
  in the option, and later reads of it are not checked.
- **Rooting.** The helper does not allocate. The object gets its own root when the
  result is published. Until then the wrapper keeps it alive: an argument stays in
  its Lua stack slot throughout the native call.
- **Errors.** A failed read reports the original value, so the message names the
  Interface.
- **Cost.** A bare object still costs one comparison. The worker marks the helper
  `cold` by name (`src/bridge/llvm_replay.c`). Otherwise LLVM treats both paths as
  equally likely, and loops over records keep registers free for the call.

The helper is an addition to ABI 3. Every executable and shared library carries its
own copy of the runtime, so images built by 0.7.0 or 0.7.1 work together with newer
ones and keep their exact checks. An object file that calls the helper must be
linked with a runtime archive that has it.

---

## ABI 3 witness registration and dispatch

`src/titan-compiler/llvm/interfaces.titan` separates interface ownership from
witness creation:

- **Declaring module:** allocates the interface's metatable slot
  (`interface_slots`, published under `titan.mt.<owner>` in `<prefix>symbols`),
  installs it during `<prefix>init` via `abi.Helper.interface_install()`, and
  emits three entry roles (`native`, `_titanentry_lua`, `_titanentry_strict`)
  plus a counted `TAK\1` key for each interface method.
- **Casting / consuming module:** binds imported interface metatables via
  `abi.Helper.bind_metatable(..., 5)`, emits static witness dispatch vectors
  (`Pair.entries`), method adapters (`Pair.adapters`), and snapshot wrapper
  factories (`Pair.create`), and registers witnesses during `<prefix>init` via
  `register_witnesses`.

### Four dispatch paths

1. **Direct Titan method call (`i:m(...)`):** `Image:invoke_interface` loads the
   method from the vector in the wrapper's payload, the casting module from
   `uv[0]` and the receiver from `uv[1]`, and calls the concrete method's native
   body (or adapter). It is all in line. The only check is that the payload has
   the size of the Interface's method vector. Witness tables are for conversions
   from `value` (`titan_interface_coerce`), not for calls. Objects compiled by
   0.7.0 to 0.7.2 call `titan_interface_method` instead, which does the same.
2. **Lua call on an interface value:** dispatches through the interface
   metatable's `__index` into the interface method's `_titanentry_lua` wrapper.
3. **Strict Titan call (through `value` or bound method):** dispatches through
   `_titanentry_strict` enforcing exact Titan parameter types.
4. **Bound method value (`i:m`):** creates a closure capturing the interface
   wrapper and dispatching through the interface's method trampolines
   ([Closures and captured variables](codegen-overview.md#closures-and-captured-variables)).

---

## Separate compilation and schema validation

`TTMD` public interfaces carry each exported interface's `owner`, `fields`,
`methods`, and `scheme`. When a consumer imports an interface from a compiled
provider, `llvm/provider.titan` validates the provider's `TAK\1` interface
member keys at module load time (`TitanRuntimeModule`), and `objects.lookup`
validates the `TTMD` schema before compilation so mismatched provider versions
fail deterministically at load time.
