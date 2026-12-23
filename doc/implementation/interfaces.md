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
  a located type error on mismatch.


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

1. **Direct Titan method call (`i:m(...)`):** loads the witness dispatch entry
   from the interface wrapper and invokes the concrete method's native body (or
   adapter) directly with the unwrapped receiver.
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
