# Closure adjustment wrappers

A first-class Titan call uses the direct native fast path only when the
closure's counted `TAK\1` callable key matches the call site's expected
signature ([Calling function values](codegen-overview.md#calling-function-values)).
When a function value is converted to a compatible but non-identical function
type (for example widening `integer -> float`, wrapping a concrete receiver
into an interface, discarding surplus results, or filling absent trailing
options), Titan wraps the source callable in a **target-tagged adjustment
wrapper** so downstream callers can still invoke it safely.

In Titan 0.7.0, callable adjustment is planned in
`src/titan-compiler/checker/adapters.titan` and `checker/relations.titan`,
verified in `src/titan-compiler/verifier/adjustments.titan`, and emitted by
`src/titan-compiler/llvm/relays.titan` and `llvm/adjustments.titan`.

---

## Checker elaboration

### One frozen callable adapter plan

`checker/relations.titan` computes one immutable `types.Adjustment.callable(adapter)`
plan for every directional function-type conversion (`source_sig -> target_sig`),
recording:

- per-parameter reverse adjustments (`target_param -> source_param`),
- optional vararg tail element adjustments,
- per-result forward adjustments (`source_result -> target_result`), and
- `nil`-fill rules for surplus optional results or omitted trailing parameters.

Downstream passes (`physical.titan`, `llvm/adjustments.titan`) consume this
frozen `adapter` plan verbatim and never re-derive type compatibility.

### Relation contract (`nil_fill_result`)

When a target function type declares more fixed results than the source
function type (and every extra target result is optional or `value`), or when
a source function accepts trailing optional parameters omitted by the target
signature, `checker/adapters.titan:65–94` (`types.titan:362–377`) authorizes
the conversion with explicit `AdapterAction.fill_nil` steps and `Absence`
handling for tail absence. Returning a non-optional missing result is rejected
statically at check time.

---

## Wrapper layout

`llvm/relays.titan:Image:adjust_callable` emits an internal adapter carrying
a target-tagged **native body** and **strict relay** (`_titanentry_strict`)
stamped with the target signature's counted `TAK\1` callable key, backed by
`titan_adjust_callable` (`titan-runtime/abi3_values.c`):

- If `adapter.source:same(adapter.target)`, no wrapper is emitted (`return input`).
- At runtime, `titan_adjust_callable` checks the input closure's brand/key and,
  except for [relays across a constraint](#relays-that-accept-any-closure),
  leaves any nonmatching or unbranded input (such as a foreign Lua function or
  `__call` table) unchanged rather than wrapping it.
- For a matching Titan closure, the realized wrapper **reuses the source's
  coercive Lua entry** (`closure->f = source->f`, preserved across transfer by
  `titan_transfer_restore_adapter` in `titan-runtime/titan.c`) while
  stamping the target `TAK\1` key, target native body, and target strict relay.

### Source Lua entry and target strict relay

`llvm/relays.titan` keeps coercive Lua semantics and strict Titan semantics
cleanly separated:

- Calling an adjusted Titan closure from Lua enters the **source's** coercive
  Lua entry (`closure->f = source->f`), preserving the underlying function's
  Lua-side coercion contract.
- Calling an adjusted Titan closure from Titan enters either the target-tagged
  native body (when the call site's `TAK\1` key matches) or the target-tagged
  `_titanentry_strict` relay (when invoked through `value` or a different
  strict signature), converting parameters/results according to the frozen
  `adapter` plan before calling the underlying source.

### Callables over a constrained parameter

A parameter `T: I` erases to `I` in its declaration and to the concrete nominal
in an application, so a callable that mentions it has two carriers. For
`T = Impl`, `function (T): T` is `function (I): I` in generic code and
`function (Impl): Impl` in the caller's. Neither signature alone says which
witness joins them.

`physical.titan` keeps the application (`Applied`: schemes and type arguments)
next to the declared type wherever a callable crosses: arguments, results,
fields, union parts, vararg and flexible tails, and generic functions used as
values. `relay_component` then plans each constrained position as:

- `unwrap(Impl)` where the value leaves generic code, and
- `wrapper(Impl, I)` where it enters, naming the exact applied pair.

The verifier accepts these two component plans only in physical IR. The checker
still never lifts an Interface conversion into a callable.

A module needs the `(Impl, I)` witness even to **read** such a member, because
the callable's parameters travel into generic code.
`State:require_member` (`checker/interfaces.titan`) records that proof.

An optional callable is relayed only when a bound separates its carriers, whether
it crosses on its own or inside another callable. Otherwise it keeps its
identity, and the strict relay checks each call. Callables
inside Arrays and Maps are never relayed, since the container is shared.

A generic call's flexible results can feed a consumer that carries them
differently again, for example another generic call with another bound. The two
meet at the applied type between them. `Graph:supply` converts the elements to
that type and, if the consumer needs more, holds them in a tail buffer of it so
that each side's conversion is planned on its own. If the consumer takes the bound's
own Interface, the elements are already in that wrapper and pass unchanged.

#### Relays that accept any closure

A closure's key can differ from its static type, for example after an optional
callable went through unconstrained generic code. An ordinary relay leaves such a
closure alone, which is safe because a later call checks it. A relay across a
bound can't: the closure would be called with an Interface where it expects the
concrete value. `physical.crosses_bound` identifies these relays, and they go
through `titan_relay_callable` (`titan-runtime/abi3_values.c`) instead:

- A genuine Lua function passes unchanged.
- An input with the planned source key that is itself an adapter over a closure
  with the target key is the opposite relay, and the closure it wraps is
  returned. A callable that crosses back and forth in a loop keeps its identity
  and does not collect adapters.
- Any other closure that has the target key, or is an adapter over one that does,
  already takes the target's carriers and passes unchanged. Its adapter must stay:
  it can drop a result, omit a parameter or check an Interface.
- Every other Titan closure is wrapped. Alternating between constrained code and
  unconstrained generic code that returns a callable as an optional therefore
  still adds adapters. They occupy upvalues, so at Lua's limit of 255 the crossing
  raises.
- The wrapper (`Image:relay_call`) checks the source's key on each call. The
  planned key gives the direct native call. Any other goes through the closure's
  strict entry, with checked results, as an indirect call would.

`titan_adapter_origin` recognizes an adapter by its shape. It has the Lua entry
of the closure in its last capture and one upvalue more. Every other closure has
a Lua entry of its own, and all closures with that entry have the same number of
upvalues.

---

## Runtime eligibility and fallback

Because every Titan closure carries its exact `TAK\1` callable key in its
reserved upvalue, `Image:dispatch` (`llvm/closures.titan`) distinguishes three
cases for indirect calls and for relays that accept any closure:

- **Exact key match:** jumps straight to the closure's native body pointer
  with zero Lua-stack boxing. A closure made in the same module has the same key
  address, which is compared in line. Otherwise `titan_callable_mode` compares
  the bytes.
- **Mismatched Titan closure:** dispatches through that closure's strict
  trampoline (`_titanentry_strict`) on the Lua stack, enforcing strict Titan
  parameter checks and validating every returned value strictly.
- **Foreign Lua callable (`lua_CFunction`, Lua closure, or `__call` table):**
  dispatches through `lua_callk` on the Lua stack and validates every returned
  value strictly against the call site's expected types (`Image:require`).

An ordinary adapter needs none of this. Its source had the planned key when the
adapter was made, so its native body loads the source from the last capture and
calls it.

None of these paths looks up a manifest or a module activation. Closures are
trusted to have the upvalues that the runtime gave them. Lua code that changes
them with `debug.setupvalue` has undefined behavior, as in Lua itself. Only
[transfer](transfer-library.md#abi-3-closure-authority) and reflection resolve a
closure's manifest row.

---

## Roots, relocation, and errors

Every adjustment wrapper obeys ABI 3 GC and traceback invariants
([Values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport)):

- Wrapped source callables and intermediate converted GC values live in rooted
  Lua stack slots across all allocating conversions and calls.
- Boundary conversion failures inside an adapter report located diagnostics
  anchored to the conversion site (`span`) via `abi.Helper.value_failure()`.
- Because `L->stack` may reallocate during argument or result conversion,
  wrapper entries never hold raw `TValue*` pointers across calls.
