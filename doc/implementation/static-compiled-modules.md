# Static compiled modules and ABI 3 metadata

In Titan 0.7.0, compiled objects (`.o`), static archives (`.a`), and shared
providers (`.so` / `.dll`) are self-describing binary containers carrying
`TTMD` protobuf metadata sections verified statically without loading target
code into the compiling process. The subsystem spans:

- `src/titan-compiler/metadata/` (`framing.titan`, `encode.titan`, `decode.titan`,
  `inventory.titan`, `schemes.titan`, `c_inputs.titan`, `graph.titan`,
  `pools.titan`, `publication.titan`, `validate.titan`, `metadata.titan`),
- `src/titan-compiler/metaread.titan` (metered protobuf decoder budget),
- `src/titan-compiler/objects/` (`objects.titan`, `elf.titan`, `macho.titan`,
  `coff.titan`, `wasm.titan`, `archive.titan`, `lookup.titan`, `seal.titan`,
  `provider.titan`),
- `src/titan-compiler/build/{exports,support,link,stage}.titan`, and
- `scripts/titan_install.lua` (`titanc --check-provider`).

---

## ABI 3 metadata envelopes

`src/titan-compiler/metadata/framing.titan` frames every serialized module
interface or incremental source record in a length-bounded, SHA-256-verified
**`TTMD`** binary envelope:

- **Header (48 bytes):** 4-byte magic `"TTMD"`, 1-byte `kind` (`1` = public
  interface, `2` = private source record), 1-byte `format_version` (`2` for
  public, `4` for private), 2-byte little-endian `abi_revision` (`3`), 4-byte
  total byte length, 4-byte protobuf directory length, and a 32-byte SHA-256
  checksum over header bytes `[0..16)` plus the directory and all section pages.
- **Directory (`metadata.Directory`):** carries `name`, series `"0.7"`,
  `triple`, 32-byte `abi_key`, optional `public_digest` / `object_digest`
  (required on kind `2`, forbidden on kind `1`), and ordered `PageRef` entries.
- **Paged sections:** Strings (section 2, 2048 rows/page), Owners, Types,
  Declarations, Layouts, Dependencies, Inventory (section 8), and Documents
  are split into bounded protobuf pages (max byte, page, and node caps checked
  under `metaread.Reader:charge` before materializing any graph).

### Generic and nominal wire shapes

`metadata/schemes.titan`, `metadata/encode.titan`, and `metadata/decode.titan`
encode generic `types.Scheme` binders, record/union/interface declarations,
zero-based `types.Field.logical_index` entries, `types.Layout` UV/native
offsets, and `types.Document` public docs into detached `types.InterfaceSnapshot`
graphs. Wire section 8 encodes **only** erased `metadata.inventory(view)`
(`metadata/encode.titan:276`), carrying sorted `RuntimeMember` rows with
erased `TAK\1` keys for runtime compatibility (`metadata.declared_inventory`
is computed in memory for compile-time projection and incremental
certification, not encoded in section 8).

### Raw declarations and scope origins

`metadata/c_inputs.titan` encodes public `foreign function` prototypes
(`cmodel.Prototype`), `cmodel.Origin` logical header provenance (for example
`pack:lobject.h` and `titan/scope.h` builtins), and C typedef/tag layouts into
the detached `TTMD` graph without embedding host paths or live Clang pointers.

### Exported links and restored source evidence

- **Exported link inputs (`types.LinkGroup`):** `--export-lib` and
  `--export-framework` declarations recorded in public `TTMD` so static
  consumers link transitive system libraries automatically (`build/exports.titan`).
- **Private source records (`metadata.SourceRecord`, kind `2`, format `4`):**
  appended by `objects.seal` unless `--no-source-records` is passed, binding
  `public_digest`, `object_digest`, `titan.object.3.4` `recipe`, source inputs,
  dependency digests, private collaboration declarations, `cmodel.Observation`
  header records, any optional `ObjectSet` companion digests (empty in ABI 3's
  single-object emitter), and discovered public `test_*`

  functions ([Incremental compilation](incremental-compilation.md#trusted-source-record)).

---

## ABI 3 container boundary

`src/titan-compiler/objects/` parses ELF (`elf.titan`), Mach-O (`macho.titan`),
COFF (`coff.titan`), relocatable WebAssembly (`wasm.titan`), and `ar` archives
(`archive.titan`) purely as bounded byte slices (`file_limit = 512 MiB`,
`count_limit = 4,000,000` rows, `name_limit = 64 MiB`), never mapping objects
as executable code:

| Format | Public `TTMD` (emitted by LLVM) | Private `TTMD` (appended by `objects.seal`, stripped by `objects.for_link`) |
| --- | --- | --- |
| ELF (Linux) | `.titan.meta` | `.titan.source` |
| Mach-O (macOS) | `__TEXT,__titanmeta` | `__TITAN,__src` |
| COFF (Windows) | `.ttmeta` | `.ttsrc` |
| Relocatable Wasm (Browser) | Named data segment | `.titan.source` custom section |

`objects.lookup(bytes, name, target, cancel)` returns `Claim.absent()` only
for a structurally valid candidate that does not claim `name`, or
`Claim.public(envelope)` for a validated match; malformed containers, duplicate
claims, or target/ABI mismatches fail cleanly.

### Checking complete providers

`objects.check_provider` (`src/titan-compiler/objects/provider.titan`, exposed
on the CLI via `titanc --check-provider`) validates complete library providers
(`.so`, `.a`, `.dll`, or browser `.a`) and support objects
(`ProviderPolicy.support()`, used for `--c-source`, `-X`, and
`--provider-support` `TPS\1`):

- Verifies target format, triple/ABI fingerprint, and absence of LLVM bitcode
  or forbidden `GOT.*` PIC imports on browser Wasm.
- For providers: checks every claimed module's `TTMD` public envelope, required
  protocol symbols (`_abi`, `_abi_value`, `_types`, `_layouts`, `_runtime`,
  `_init`, `_symbols`, `luaopen_<stem>`), and absence of private `.titan.source`
  records in published link outputs (`objects.for_link`).
- For support objects (`ProviderPolicy.support()`): verifies target match and
  refuses any embedded `.titan.meta` section so Titan modules cannot be
  smuggled past `--binary-root` lookup.

---

## Resolver state and format passes

`src/titan-compiler/resolver/providers.titan` searches configured binary roots
(`--binary-root`, `TITAN_PATH_0_7` / `TITAN_PATH`, and SDK roots) walking
exact module names and parent prefix candidates (`a/b/c`, `a/b`, `a`):

- **Native targets:** accept matching `.so`/`.a` pairs on Unix and `.dll` on
  Windows, rejecting browser Wasm archives.
- **Browser target (`--target browser`):** accepts only WebAssembly `.a`
  providers matching the browser `TargetSpec` and rejects native ELF/Mach-O/COFF
  binaries.

---

## Native composition

### Provider link pipeline

When building a library provider (`build/plan.titan`, `build/host.native.titan`),
`titanc` runs `objects.for_link` on every module object (stripping private
`.titan.source` sections), verifies any `--provider-support` (`TPS\1`) and
`-X` `.o` payloads, and links:

- Linux/macOS: `<prefix>.so` and `<prefix>.a` (recording `--export-lib` /
  `--export-framework` in public `TTMD`).
- Windows: `<prefix>.dll` (static providers are disallowed on COFF).
- Browser: `<prefix>.a` only.

### Three-way validation

At link time and load time, ABI 3 enforces consistency across three points:

1. **Compile-time `TTMD` validation (`objects.lookup` + `metadata.read_public`):**
   every imported provider's `TTMD` public interface matches the active
   `TargetSpec.abi_key` and schema.
2. **Pre-publication structural verification (`objects.check_provider`):**
   every published archive/DSO passes container, symbol, and target validation
   before renaming into place.
3. **Runtime activation verification (`titan_runtime_import` / `titan_runtime_open`):**
   every loaded provider verifies ABI `"3"`, `abi_key`, and every consumer-used
   `TAK\1` member key before writing any binding slot
   ([Binary compatibility](binary-compatibility.md#generated-exports-and-runtime-verification)).

### Publication and installation

`build/stage.titan` publishes providers via rollback-capable per-file renames
from `.titan-stage-*` under `.titan-build.lock`. Third-party module rocks
installed with `titan-install` (`scripts/titan_install.lua`) validate staged
native and browser providers via `titanc --check-provider -T <target>
--target-pack <dir>` before writing into `lib/titan/0.7/` or
`lib/titan-browser/0.7/` and record every installed path in `sdk-files` for
clean removal by `titan-uninstall`.

A provider can have a companion `<provider>.ttin` with [bodies that importers may
copy](driver.md#bodies-from-other-modules). It is a separate file that the provider
does not depend on: objects, archives, shared libraries and `target.tpk` never
contain or mention it.
