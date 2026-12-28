# Incremental compilation

Incremental compilation (`titanc --incremental`) reuses previously compiled
ABI 3 object files and final linked products only when a cryptographic
certificate proves that every input, dependency interface, observed C header,
and target-pack invariant matches the current build. All certification logic
lives in `src/titan-compiler/build/certificates.titan`,
`src/titan-compiler/objects/seal.titan`, `src/titan-compiler/objects/lookup.titan`,
`src/titan-compiler/build/c_sources.native.titan`, and
`src/titan-compiler/build/link_cert.native.titan`.

There are **no** sidecar `.cache` databases, Lua preamble-probe caches, or
timestamp-based reuse heuristics in Titan 0.7.0: every object file carries its
own self-contained metadata and source certificate sections, and every reuse
decision checks exact SHA-256 content digests.

---

## Build and validation ownership

Incremental certification is strictly scoped to a single `build.run`
invocation holding `.titan-build.lock`:

- `resolver` and `checker` always read and typecheck the current source graph
  cleanly so every dependency interface, contextual owner, C header
  observation, and obligation set is known before any object is restored.
- `build/certificates.titan` computes the exact object recipe (`titan.object.3.4`)
  from the checked graph and attempts `Job:restore` against `<output>/<stem>.o`
  (and any declared companion C-ABI adapter `.o` files).
- On a hit, `lower`, `physical`, and `llvm` (`TLB\1` / `TLE\2`) are skipped
  for that module, and the restored object bytes feed directly into the final
  link key (`titan.link.3.2`).
- Before publishing any output, `Job:revalidate` re-reads every source file,
  provider, observed C header, support object, and `-X` payload from disk to
  abort (`ChangedInput`) if any input changed concurrently during the build.

---

## Trusted source record

Every compiled object carries two `TTMD` protobuf containers
(`src/titan-compiler/metadata/framing.titan`):

- **Public interface storage** (emitted directly by the LLVM backend in
  `llvm/provider.titan:Image:accessors` / `src/bridge/llvm_replay.c` —
  `.titan.meta` on ELF, `__TEXT,__titanmeta` on Mach-O, `.ttmeta` on COFF,
  and a named data segment on Wasm): `TTMD` kind `1`, format `2`, ABI `3` —
  the module's public `types.InterfaceSnapshot`, exported link inputs, and
  target fingerprint.
- **Private source-record section** (appended by `objects.seal` unless
  `--no-source-records` is set, and stripped by `objects.for_link` before
  linking/archiving — `.titan.source` on ELF, `__TITAN,__src` on Mach-O,
  `.ttsrc` on COFF, and a `.titan.source` custom section on Wasm): `TTMD` kind
  `2`, format `4`, ABI `3` — a

  `metadata.SourceRecord` containing:
  - Module name and 32-byte `recipe` SHA-256 digest (`titan.object.3.4`).
  - Every contributing source file's canonical path and SHA-256 digest
    (`metadata.Input`).
  - Direct dependency rows (`metadata.Dependency`: module name,
    `source_required` flag, public `interface_digest`, private `copies_digest`
    for direct `.titan` source imports, and `requires_digest`).
  - Private source-collaboration declarations (`entries(checked)`), observed C
    headers (`checked.observations`), any optional `ObjectSet` companion
    filenames and SHA-256 digests (empty in ABI 3's single-object emitter,
    where Clang adapters link into the LLVM module prior to object emission),
    discovered public `test_*` functions, and ordered `cmodel.Header`
    directives.

A source record is treated strictly as a **cache hint**, never as import
authority. `Job:restore` calls `objects.companions` to check for any recorded
companion entries beside the primary `.o`, then passes the `backend.ObjectSet`
to `objects.restore`, which verifies the container's SHA-256 envelope
checksum, target-pack `TargetSpec`, any companion digests, and schema
invariants before returning `saved`.

---

## Certificate canonicalization and domains

All certificate digests in `src/titan-compiler/build/certificates.titan` use
length-delimited binary framing (`<I8` byte count followed by raw bytes) over
disjoint domain tags so keys containing embedded NUL bytes or list boundaries
can never collide:

| Domain tag | Scope |
| --- | --- |
| `"titan.object.3.4"` | Per-module object recipe (`Job:recipe`) |
| `"titan.interface.3.1"` | Declared public interface digest (`semantic_key`) |
| `"titan.requirements.3.1"` | Transitive obligation list for a module (`obligations:for_module`) |
| `"titan.link.3.2"` | Path-independent whole-image link key (`Job:begin_link_key`) |
| `"titan.link.target.3.1"` | Local canonical destination identity for `.titan-links/` (`TLC\1`) |

### Configuration, toolchain, and target-pack certificates

Rather than hashing individual compiler flags and host C probe outputs
separately, Titan 0.7.0 seals the entire target configuration—triple, CPU,
features, data layout, build profile (`production`/`validation`), Lua 5.5.1
struct layouts (`src/bridge/target_layout.c`), sysroot/header digests, and
startup/runtime archives—into the 32-byte `TargetPack.build_key` at pack build
time (`scripts/target_pack.mjs`).

Every object recipe (`titan.object.3.4`) hashes the build's `opt.Policy:key()`,
`pack.build_key` and any exported `types.LinkGroup` (`--export-lib` /
`--export-framework`) first, so changing the [optimizer
policy](driver.md#titans-optimizer), switching target packs, switching between
`production` and `validation`, or updating Lua/runtime headers invalidates all
cached objects automatically.

The recipe also records whether another module of the build imports this one's
source, because its private functions then need [entries for
Lua](codegen-overview.md#private-functions-without-entries). Adding the first such
importer or removing the last one recompiles the module, whether the earlier object
came from `-c`, an ordinary build or an incremental one. With the optimizer on, the
modules that could copy bodies from it are recompiled too, because their keys
include its key.

### Bodies copied from other modules

The optimizer can [copy small functions](driver.md#bodies-from-other-modules) from
other modules of the build. If a module requires a public function whose signature
has only scalars and records (`opt.may_copy`), its recipe also hashes the key of
that function's module (`titan.bodies.1`), which in turn covers what that module
could copy. Editing such a module therefore recompiles its possible users even if
no copied body changed. The key never depends on which objects were reused, and a
reused module's bodies are derived again from its source, so an incremental build
produces the same objects as a clean one. Without the optimizer, keys do not change.

For a module of an installed library, the recipe hashes its part of the library's
[`.ttin` file](driver.md#bodies-from-other-modules) (`titan.bodies.library.1`), the
interfaces of the modules it imports, and in turn what those offer. It counts only
if the build accepted the file, so adding, removing or damaging a file, or running
into a limit, recompiles exactly the modules that could have copied from it. An
incremental library build writes the same `.ttin` files as a clean one, and the
final-link record covers them.

### Compiler-owned root relocation

Because `pack.build_key` depends on sealed asset digests rather than the
installed prefix path, and because `cmodel.Environment.key` hashes ordered
logical include-root roles rather than host mount points, cached metadata stays
independent of where the compiler or target pack is installed. Local object
restoration (`Job:restore`) still verifies exact local file paths and byte
digests for the current build's source files and observed headers.

---

## Semantic C header identity summary

Modules that use `foreign import` do **not** scan `-I` directory trees or keep
a separate global C probe cache. Instead, `src/bridge/query.cpp` records every
virtual filesystem read and every negative include-path miss performed while
Clang 23.1 evaluates the module's ordered `cmodel.Unit`, returning them as
`checked.observations` (`const {cmodel.Observation}`).

`Job:recipe` hashes `self:foreign_key(hash, item.checked)` (the foreign config
include/define key, ordered `cmodel.Header` list, and every observation's
digest/miss record), and `Job:restore` additionally checks
`observations_match(saved.source_record.headers, item.checked.observations)`.
Editing a transitive header, introducing a shadowing header earlier on `-I`, or
changing `-D` macros immediately changes either `observations` or the Clang
answer and misses the cache cleanly.

---

## Interface digests, contextual owners, and bindings

To prevent stale objects when an upstream module changes without forcing
unnecessary rebuilds of unrelated code, `Job:recipe` hashes four distinct
dependency facets:

1. **Direct imports (`declared_interface().imports`):** for each direct import,
   hashes its public `semantic_key` (`titan.interface.3.1` over
   `metadata.declared_inventory`, which uses declared—not erased—member keys
   via `abi.declared_export_key`), its transitive obligations
   (`titan.requirements.3.1`), and—only when `dep.source_required` is true for
   an explicit `.titan` source import—its private collaboration digest
   (`private_key`).
2. **Contextual owners (`contextual_owners`):** every non-direct module
   referenced through `checked.requirements` (transitive callables, variables,
   record/union/interface shapes, aliases, raw functions) or
   `checked:imported_layouts()` is sorted deterministically and contributes its
   public `interface_digest` and `requires_digest`.
3. **Imported native layouts (`layouts_key`):** hashes every `types.Layout`
   consumed by the module (`uv_count`, byte `size`, `alignment`, and every
   traced slot or native field offset/size/alignment).
4. **Own interface check on restore:** `Job:restore` verifies that
   `saved.source_record.recipe == recipe.key`, that exported link inputs match,
   and that `semantic_key(saved.view) == self:projection(name).interface_digest`.

---

## Fresh verification contexts


Titan 0.7.0 does **not** use a persistent cross-invocation digest database on
disk (no `.titan/cache` index file). Every `build.run` starts from a fresh
in-memory `Job` (`projections`, `by_name`, `providers`), reads live source and
provider bytes via `resolver.Files`, and validates candidate `.o` / `.native/`
`TNC\1` / `.titan-links/` `TLC\1` artifacts directly from their embedded
self-verifying binary containers:

- **Titan objects (`.o`):** restored via `objects.companions` +
  `objects.restore` against `titan.object.3.4`.

- **`--c-source` objects (`<output>/.native/`):** restored via `TNC\1`
  certificates verified against parsed `-MD`/`-MP` prerequisites, target pack
  `build_key`, and probed Clang identity.
- **Final links (`<output>/.titan-links/`):** restored via `TLC\1` certificates
  verified against `titan.link.3.2`, local target ID, tool identities, and
  exact output file SHA-256 digests.

### Persistent digest cache

As noted above, Titan 0.7.0 replaced the 0.6 sidecar digest cache with
self-contained object sections (`.titan.source` / `.ttsrc`), `.native/`
`TNC\1` records, and `.titan-links/` `TLC\1` records so moving or deleting an
output file can never desynchronize an external cache database.
