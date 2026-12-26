# Selective binary dependency verification

Replacing a dynamically linked provider (`.so` / `.dll`) without recompiling
its consumers is safe only when every member, nominal layout, and closed-union
invariant the consumer actually relies on remains ABI-compatible. In Titan
0.7.0, selective binary verification is built directly into ABI 3's
`TitanRuntimeModule` / `TitanRuntimeImport` descriptors (`titan-runtime/titan.h`,
`titan.c`, `abi3_values.c`) and canonical erased **`TAK\1`** structural keys
(`src/titan-compiler/abi/keys.titan`).

---

## ABI 3 runtime views

Every compiled ABI 3 module exports a read-only `TitanRuntimeModule` descriptor
through `<prefix>runtime` (`titan-runtime/titan.h:1155–1183`), never referencing
compiler-only `TTMD` blobs at runtime:

- **`TitanRuntimeModule`:** `name`, 32-byte `abi_key`, `init` pointer, sorted
  `members` (`TitanRuntimeMember[]`), sorted `schemas` (`TitanRuntimeSchema[]`),
  and `transfer` (`TitanTransferModule *`).
- **`TitanRuntimeMember`:** `name`, counted erased `TAK\1` `key`, `kind`
  (function, variable, nominal, raw), `flags` (const/mutability/visibility),
  0-based `slot`, `native` function pointer (or accessor), optional `schema`,
  and structural `callable_key` (without parameter names).
- **`TitanRuntimeImport` & `TitanRuntimeRequirement`:** each consumer emits
  one `TitanRuntimeImport` per imported module containing ONLY the
  `TitanRuntimeRequirement` rows that consumer actually uses (`name`, expected
  `TAK\1` `key`, `kind`, `flags`, and image-local `void **raw_binding` cell for
  imported `foreign function` symbols).

`abi/keys.titan` distinguishes two `TAK\1` key families:

- **Structural callable keys (`abi.callable_key`):** encode the erased
  signature and receiver **without** parameter names (used for first-class
  function-value dispatch and closure adjustment).
- **Runtime export and requirement keys (`abi.export_key` / `declaration_key`
  in `abi/keys.titan:222–234`):** encode the erased signature **and** formal
  value parameter names (because Titan supports named call arguments against
  exported declarations). Renaming a formal parameter of a relied-on exported
  function therefore **breaks** DSO compatibility and is rejected at load
  time, whereas erasing an identical generic signature (for example replacing
  `identity<|T|>(item: T): T` with `identity(item: value): value` keeping the
  same parameter name `item`), adding unrelated new exports, replacing a type
  spelling with an identical transparent alias, or changing private
  implementation details preserves the consumer's `TAK\1` keys and loads
  cleanly without recompilation.

---

## Construction and closed-union proofs

`checker/dependencies.titan` and `checker/initializers.titan` record exact
structural requirements whenever a consumer relies on more than a single
member signature:

- **Record literal / field layout dependencies:** if a consumer reads/writes
  public fields or constructs a record directly, its `TitanRuntimeRequirement`
  and `TitanRuntimeSchema` checks verify that every referenced public field
  exists at a compatible type, mutability, and storage kind (traced vs. native
  offset/size), while allowing private fields appended after the public prefix
  to change independently when the consumer only calls constructors or methods.
- **Run-time checks on unnamed nominals:** a consumer requires the shape of
  every nominal that its generated code checks, even one it never names. A
  closure value or a first-class generic instantiation checks its whole
  signature in its Lua and strict entries (`State:require_signature`). A spread
  checks each element. An Interface witness checks erased generic fields as it
  snapshots them, and its method adapters check arguments and results. An
  Interface downcast needs the Interface itself.
- **Closed-union `case` proofs:** `checker/unions.titan` sets
  `uses_inventory = true` only when a `case` matches all declared variants
  (`complete = matched == total`) **and** `exits:stronger_than(unmatched)`
  (that is, the closed match actually strengthens termination or definite
  assignment—for example, an independently returning `else` arm can eliminate
  the closed-count obligation). When `uses_inventory` is recorded, the
  requirement key binds the union's closed variant count so adding a new
  variant in a replacement DSO is rejected at load time instead of reaching
  an `unreachable` unmatched path.


---

## Generated exports and runtime verification

When a consumer initializes (`<prefix>init` → `titan_runtime_import` or
`titan_source_import` in `titan-runtime/titan.c` / `abi3_values.c`):

1. **ABI and target-pack gate:** verifies the loaded provider reports ABI
   version `"3"` (`<prefix>abi_value`) and matches the consumer's `abi_key`
   ([Configuration, toolchain, and target-pack certificates](incremental-compilation.md#configuration-toolchain-and-target-pack-certificates)).
2. **Canonical election & same-image source check:** for ordinary non-`.titan`
   imports (`edge->direct == NULL`), resolves or initializes the canonical
   per-state `Udata *owner` (even when a co-linked copy exists in the same
   image). For explicit `.titan` source imports, `titan_source_import` sets
   `edge->direct` to the hidden `<prefix>source_owner()` result and rejects any
   canonical owner from another physical provider (`edge->direct != module`).
3. **Validate-all-before-write:** checks **every** `TitanRuntimeRequirement`
   row against the provider's sorted `TitanRuntimeModule.members` (comparing
   exact counted `TAK\1` `key`, `kind`, and `flags`) before writing any binding
   slot or atomic `raw_binding` pointer. Any mismatch raises `"incompatible
   member ..."` cleanly without leaving partially bound module state.
4. **Provider-owned slots:** consumers read the provider's live `member->slot`
   and `member->native` at load time rather than baking provider slot ordinals
   into consumer machine code, so reordering unrelated private slots in a
   replacement DSO never breaks existing consumers.

A consumer can hold copies of small provider functions. It uses a copy only if the
provider it was bound to still has the same body, and [calls the
provider](driver.md#bodies-from-other-modules) otherwise, so a replacement can
change a body, or drop a dependency, without recompiling its consumers. The same
holds for bodies that came from a library's `.ttin` file: the file matters only
while a consumer is compiled, and is never read when it runs.
