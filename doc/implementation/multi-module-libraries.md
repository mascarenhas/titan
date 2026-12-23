# Multi-module libraries

Titan keeps **logical module identity** separate from the **physical native
provider** that carries its symbols. A no-`main` `titanc` invocation
compiles every owned authored source module independently (checking external
installed-source dependencies without compiling or linking them) and links
those owned objects into matching shared and static providers. For example:

```sh
titanc app.model app.view
```

produces `app.so` and `app.a`. Both native forms contain the modules' ordinary
`app_model_*` and `app_view_*` protocol symbols. They do not create a logical
`app` module or a combined module state, and library mode writes no Lua file:
Lua reaches each logical module through the [Titan package
searcher](driver.md#the-titan-package-searcher), which uses the same candidate
and claim rules as the compiler.

In Titan 0.7.0 (ABI 3), provider grouping, lookup, support-archive admission,
and whole-provider verification are implemented in
`src/titan-compiler/resolver/providers.titan`,
`src/titan-compiler/objects/provider.titan` (`objects.check_provider`, invoked
by `titanc --check-provider` during `titan-install`), and
`src/titan-compiler/build/support.titan` (`--provider-support` `TPS\x01`
manifests binding the standard provider's static native support objects such
as `libuv.a`, `libllhttp.a`, `libsqlite3.a`, and `liblpeglabel.a`). In
`scripts/abi3_base.mjs`, `libuv` is built with `-fvisibility=hidden` while
preserving `uv.h`'s `UV_EXTERN` default visibility, so `lib/titan/0.7/titan.so`
exports public `uv_*` APIs without leaking internal `uv__*` symbols, while
`lib/lua/5.5/titan.so` uses `scripts/titan_support_exports.map` to export only
`luaopen_titan`.

This chapter describes DSO provider lookup, grouping, and the dynamic
publication protocol. Archive `TTMD` metadata/resolution, `objects.check_provider`,
and provider sealing are in [Static compiled modules](static-compiled-modules.md).
Folder-source assembly remains a property of one logical module; see
[Folder modules](folder-modules.md). The language-level packaging rules are in
[Shared, static, and multi-module providers](../language/toolchain.md#shared-static-and-multi-module-providers).

## Provider selection for a library invocation

After resolution and exact `main` detection, library mode deduplicates the
requested CLI roots while preserving their first occurrence (`unique_roots`)
and takes their longest common sequence of complete dotted components
(`common_prefix` in `src/titan-compiler/build/plan.titan`). That prefix is the
physical provider name:

| Requested roots | Provider | Outputs |
| --- | --- | --- |
| `foo` | `foo` | `foo.so`, `foo.a` |
| `foo.bar` | `foo.bar` | `foo/bar.so`, `foo/bar.a` |
| `foo.left foo.right` | `foo` | `foo.so`, `foo.a` |
| `foo.bar.left foo.bar.right` | `foo.bar` | `foo/bar.so`, `foo/bar.a` |

The comparison is component-wise: `foo` and `foobar` have no common prefix.
Unrelated roots are rejected before code generation. Authored transitive source
dependencies from `--tree` do not influence the provider name, but their objects
are part of the link union and their `luaopen_*` entries are present in the
image; external installed-source dependencies are checked without entering the
library's link union. An unrelated transitive dependency is not independently
discoverable through Titan prefix lookup, at compile time or by the run-time
searcher, merely because its object is embedded: packaging it as a public Titan
binary requires naming it as a compatible requested root.

Standalone-program mode differs. When exactly one requested root has the
required `main(args: {string}): integer`, all source objects are linked into
that program and no provider prefix is derived.

## Compiled-module candidate search

For logical module `a.b.c`, `candidates` (`src/titan-compiler/resolver/providers.titan`)
returns (for extension `.so`, `.dll`, or `.a`):

```text
a.so
a/b.so
a/b/c.so
```

The exact location is therefore the final candidate. `tools/titanc.titan` first
expands the selected `TITAN_PATH_0_7`/`TITAN_PATH` with the [shared `;;` and
`!` grammar](driver.md#module-names-and-the-search-paths).
`Providers:find` then searches **root-major** through `Providers:pass` (`.dll`
on COFF/Windows, `.a` on Wasm/browser, and `.so` then `.a` on Unix ELF/Mach-O
unless `--static` selects `.a` only; see
[Static compiled modules](static-compiled-modules.md#resolver-state-and-format-passes)):
all shallow-to-exact candidates in the first path root, then all candidates in
the second root, and so on.

An occupied relative candidate shadows the same relative name in later roots.
`Providers:pass` marks `relative_path` occupied as soon as `files:inspect`
finds an existing file, before opening or inspecting metadata (a directory at a
candidate path fails with `ProviderKind`). A missing candidate remains
available in a later root. Consequently a local exact `./a/b/c.so` can still
beat a shallow installed `a.so`, while an earlier root's unrelated `a.so`
prevents a later root's `a.so` from being selected. Generated runtime imports
reproduce the same relative-path precedence without embedding an absolute
compiler-machine path, and the run-time
[Titan package searcher](driver.md#the-titan-package-searcher) applies the same
root-major, shadowing, and claim rules to `require`. Only the defaults differ:
the compiler searches `.;<root>/lib/titan/0.7`, while programs and Lua hosts
search `!;!/../lib/titan/0.7` and then the lazy SDK fallback.

### Claim and terminal-error states

In Titan 0.7.0, the compiler never `dlopen`s, `LoadLibrary`s, or executes
candidate providers during resolution. `Providers:image` reads the candidate's
bytes through `resolver.Files:read` (bounded by `max_provider_bytes` and
`max_job_bytes`), indexes its embedded `TTMD` metadata sections statically via
`objects.index` (`.titan.meta` on ELF, `__TEXT,__titanmeta` on Mach-O,
`.ttmeta` on COFF, and named data segments on Wasm), and caches the parsed
`objects.Index` and SHA-256 digest by normalized path. `Providers:claim` calls
`image.index:lookup(name)` and decodes the claimed `TTMD` envelope into an
immutable `types.InterfaceSnapshot` via `metadata.read_public` (or reuses a
validated snapshot via `Index:cached_view` in playground bundles):

* `Claim.absent()` on an **ancestor** candidate is a clean nonclaim so the
  search continues to deeper candidates;
* an exact candidate with `Claim.absent()` fails immediately with
  `MissingMarkers` (`exact compiled module has no claim for '…'`) instead of
  falling through to source;
* orphan claims, mangled-stem collisions, container-kind mismatches, invalid
  `TTMD` framing, ABI revision mismatches (expected ABI 3), target `abi_key`
  mismatches, or malformed interfaces are terminal failures;
* a valid `Claim.public(envelope)` claims the logical module and ends the
  search without scanning later roots.

Each logical module receives its own `resolver.Binding(name, provider)` entry
on `resolver.Graph.bindings`, where `resolver.Provider` holds the decoded
`types.InterfaceSnapshot`, the relocatable slash-normalized `relative_path`
(such as `"a/b.so"`), the host `canonical_path`, the SHA-256 `digest`, and
whether it is a shared provider. Several logical modules from one provider
share its cached `objects.Index` without re-reading the file. Physical
deployment paths are intentionally omitted from `TTMD` public interfaces.

## Runtime imports reuse canonical logical modules

`build/plan.titan` records each shared compiled dependency's relocatable
`provider.relative_path` on `backend.Module` (leaving it `nil` for statically
linked dependencies or forwarded external obligations, so the consuming
application's [linked provider set](codegen-overview.md#the-linked-provider-set)
supplies the selected owner; compiled modules never repeat candidate probing).
During module initialization, LLVM-emitted ABI 3 code binds each imported
module through `titan_runtime_import` (`titan-runtime/titan.c`), passing the
logical name, fallback relative provider filename, and compile-time
`TitanRuntimeImport` compatibility descriptor (`TAK\1` keys).

Registry-first selection, native preloads, the executable's linked provider
set, the `loadlib` fallback, and per-state bindings are described in
[Static vs dynamic dependency
wiring](codegen-overview.md#static-vs-dynamic-dependency-wiring); the
compatibility checks are in [Generated exports and runtime
verification](binary-compatibility.md#generated-exports-and-runtime-verification).
Candidate membership is a compiler concern. The relative file only makes the
fallback runtime load exact and relocatable; the logical registry owns
initialized module identity.

## One object set per logical module

Multi-module linking does not merge syntax trees or compiled modules.
`checker.check` checks each source module once and `llvm` emits one
[object set](codegen-overview.md#anatomy-of-a-generated-object) per logical
module (its primary object plus any C-ABI adapter companions). A folder module
is assembled into one `ModuleSyntax`, so it contributes one object set.

Library mode forms the union of every owned authored source module reachable
from all requested roots (stopping at external installed-source dependencies,
which are checked for their public interface and public nominal layouts without
entering the library's link union) and links each owned source module's objects
exactly once, in bytewise logical-name and part order. In a native build, a
compiled external dependency must supply a shared provider, which contributes
no object. Neither native nor browser library mode flattens another Titan
archive into the published provider: compiled browser archive dependencies
(including the SDK's `titan.a` and other installed browser providers) and
external installed sources stay external and are resolved once by downstream
programs, `--test` images, and browser protocol probes. Native `-X` objects and
archives keep command-line order; see [Native
composition](static-compiled-modules.md#native-composition).

Before code generation, `build/plan.titan` (`Job:plan`) and
`resolver/providers.titan` (`Providers:validate`) preflight every logical
module in the closure. `resolver/sources.titan` (`valid_name`) rejects the
reserved name `titan`, and `mangle` / `mangle_name` rejects distinct logical
names that map to one C symbol prefix (for example through dot/dash
replacement: `SymbolCollision`, `modules '…' and '…' have the same native symbol`).
Real collisions are therefore reported by name
instead of as an opaque duplicate-symbol linker error. The `ℳ`/`ℱ` separators
that keep module `a` function `b_c` distinct from module `a.b` function `c` are
described in [Anatomy of a generated
object](codegen-overview.md#anatomy-of-a-generated-object).


Both native provider forms contain independent copies of every logical
protocol:

* `<mangled>_abi`, semantic `<mangled>_types`, physical `<mangled>_layouts`,
  the separate `<mangled>_compatibility` projection, optional
  `<mangled>_source_requirements` (only when the module has non-empty folded
  external source obligations and dependencies stored in `TTMD` public
  interfaces decoded by `metadata.read_public` and verified by
  `objects.check_provider`);

* `<mangled>_init` and `luaopen_<mangled>`;
* a native export descriptor and per-state binding caches in the module payload;
* a distinct registry-owned module `Udata`, variables, canonical closures,
  record/union metatables, initializer, and nominal owners.

There is no provider initializer and a container need not provide a logical
module having the provider's own name. Requiring one logical child from the
DSO initializes only that child and its imports. Each Titan-generated object
also carries its one-key archive metadata section; the archive's validated
union is physical membership metadata, not a new run-time module table.
Layout strings are independent of semantic descriptors and analysis inventories;
paired archive/DSO publication compares both byte strings. The public-prefix
layout rules are in [Native nominal storage](nominal-storage.md).

## Validated publication

Both native forms go to one sibling staging directory; the contained DSO keeps
the public basename so its macOS dSYM agrees. The staged pair is validated
against itself and against an archive-backed image, then published as one
recoverable transaction. The [provider link
pipeline](static-compiled-modules.md#provider-link-pipeline) orders those links
and validations within the shared job budget; see also [Three-way
validation](static-compiled-modules.md#three-way-validation) and [Publication
and installation](static-compiled-modules.md#publication-and-installation).

The provider pair (plus the Darwin dSYM) is the whole published set.
`Transaction:library` (`src/titan-compiler/build/link.titan`) derives the
output stem `path.join(self.root, slash(common_prefix(roots)))` below the
output root (producing `.so` + `.a` on Unix, `.dll` on Windows, and `.a` on
browser). No Lua loader is planned, generated, validated for ownership,
retired, or published, so a published library is consumable from Lua exactly
where it is consumable from Titan: on the Titan path.

Lua code reaches a logical module with ordinary `require` once the state has
the Titan searcher. The searcher's runtime candidate probe uses
`dlopen(realpath, RTLD_LAZY | RTLD_LOCAL)` and promotes only a valid claim to
`RTLD_LAZY | RTLD_GLOBAL` before resolving `luaopen_<mangled>`, so the
provider's unresolved calls can later bind to dependencies that generated
imports load. `require` passes the requested name and the provider path to
that opener, and the generated [file-load name
guard](codegen-overview.md#lua-entries-and-abi-type-and-layout-metadata)
rejects a logical name that merely shares the mangled spelling. The loading paths and
caches are in [Four shared-library loading
paths](lua-interop-internals.md#four-shared-library-loading-paths).

The searcher is appended after Lua's own searchers. A Titan provider
directory must therefore not appear on `package.cpath`: Lua's all-in-one C
searcher would otherwise open `titan.so` for `require "titan.string"` and call
`luaopen_titan_string` itself, bypassing the ABI check and the lazy/global
promotion. Likewise, an old generated `<logical/path>.lua` file left on
`package.path` (`./?.lua` included) is found before the Titan searcher; delete
such files from pre-release output trees.

## Reserved `titan` and the standard-library image

The bare logical module name `titan` is reserved: `require "titan"` loads the
Lua support module from `lib/lua/5.5`, and the Titan searcher never resolves
that name. `titanc` therefore rejects a logical module named exactly `titan`
in the link union (`logical module 'titan' is reserved by Titan's native Lua
support module`). A **physical** provider prefix `titan` carries no support
entry and needs no special validation; the standard library is the canonical
provider with that prefix.

The production standard library is the canonical example. One compiler
invocation names all twenty-six logical roots (`Makefile` `STDLIB_ROOTS`):
`titan.coroutine`, `titan.uv`, `titan.async`, `titan.timer`, `titan.io`,
`titan.fs`, `titan.net`, `titan.ssl`, `titan.url`, `titan.http`,
`titan.websocket`, `titan.os`, `titan.path`, `titan.peg`, `titan.string`,
`titan.math`, `titan.lua`, `titan.iteration`, `titan.gc`, `titan.test`,
`titan.reflect`, `titan.sqlite3`, `titan.json`, `titan.protobuf`,
`titan.transfer`, and `titan.thread`. `titan.uv`, `titan.async`, `titan.http`,
`titan.websocket`, `titan.os`, `titan.peg`, `titan.string`, `titan.sqlite3`,
`titan.json`, `titan.lua`, `titan.protobuf`, and `titan.thread` are folder
ensembles; the others are flat sources. The mains of `titan.net`, `titan.ssl`,
and `titan.uv` are native-only variants
(`titan/net.native.titan`, `titan/uv/uv.native.titan`), so the browser target
omits them. `titan.fs` and `titan.timer` pair flat `.native.titan` and
`.browser.titan` variants; `titan.sqlite3`, `titan.os`, `titan.lua`,
`titan.http`, `titan.websocket`, and `titan.thread` compose shared and
target-specific contributors (browser `lua` shares `loading.titan` and omits
only `background.native.titan`; browser `os` omits host identity, clocks,
signals, and `popen`; browser `thread` shares `group.titan`). The complete
shared `titan.io` facade imports the selected `os` composition. Fourteen shared
roots including `io`, the target-specific compositions of `async`, `timer`,
`fs`, `sqlite3`, `os`, `lua`, `http`, `websocket`, and `thread`, and the
browser-only `titan.browser` form the twenty-four-module
[browser standard provider](browser-target.md#the-browser-standard-library).
The root order is not topological (`titan.async` precedes `titan.string`, which
it imports); recursive import loading resolves dependencies while the roots are
processed.
The invocation publishes root `titan.so` and `titan.a`:

```sh
titanc --output out --source-first --incremental <STDLIB_ROOTS> \
  -X lpeglabel-build/libtitan-lpeglabel.a \
     libuv-build/libuv.a llhttp-build/libtitan-llhttp.a \
     sqlite3-build/libtitan-sqlite3.a \
     openssl-build/libssl.a openssl-build/libcrypto.a  # OPENSSL_MODE=bundled
```

Internal standard imports are direct. The private namespaced five-member
LPegLabel archive is the first, metadata-free `-X` payload. The pinned libuv
payload follows it, then the private llhttp and SQLite archives, and finally
any bundled OpenSSL payload used directly by `titan.ssl`. The eight HTTP
callback definitions already live in the generated `titan.http` object; there
is no adapter object. Bundled archives are force-carried into the DSO and
flattened into the archive; system OpenSSL settings remain final-link inputs
and are never copied into `titan.a`. The provider carries no `ltitanlib.o`:
the DSO exports exactly the twenty-six logical Lua entries and no
`luaopen_titan`, both forms define the twenty-six logical protocols, and the
archive advertises exactly twenty-six metadata keys.
`OPENSSL_MODE` defaults to `system`, recording the system OpenSSL link inputs
in the provider's exported link metadata (`--export-lib`) and target-pack link
inputs so static consumers link them automatically (or pass additional library
flags with `-L`/`-l`/`--ldflag`). Foreign headers provide declarations, not
link directives, so a direct application FFI call such as `SHA256` needs those
system link inputs even when no TLS operation makes an OpenSSL reference
reachable from `titan.ssl`. The private LPegLabel archive and its headers
remain source-build inputs and are not installed in the compiler/runtime SDK.
Titan 0.7.0 emits no on-disk `.titan.h` or `.ffi.h` companions.

The canonical installed files are the provider pair, plus the DSO's macOS
dSYM, and the separately built support module:

```text
<root>/lib/titan/0.7/titan.so
<root>/lib/titan/0.7/titan.a
<root>/lib/titan/0.7/titan.so.dSYM          # macOS only
<root>/lib/titan/0.7/titan-compiler.so
<root>/lib/titan/0.7/titan-compiler.a
<root>/lib/titan/0.7/target.tpk
<root>/lib/titan/0.7/sdk-files
<root>/lib/lua/5.5/titan.so                 # support module, not a provider
```

The Make object graph, support module, LuaRocks install and
`post_install` copy, uninstall, and binary rock are described in [Build and
installation responsibilities](build-script-audit.md). Production library tests
treat the installed set as read-only; CI snapshots and restores it around
compiler groups (see [Continuous integration](continuous-integration.md)).
Windows builds a DLL-only form of the same image; see [Standard-provider build
and publication](windows-build.md#standard-provider-build-and-publication).

## ABI and test-only exact providers

The dynamic and static forms carry the same ABI marker and logical type
manifests, and a mismatched marker is terminal before metadata decoding or
native linking. What the ABI covers, and how `TITAN_PATH_0_7` and
`lib/titan/0.7` derive from series `0.7`, is in [Compiled-module
ABI](codegen-overview.md#compiled-module-abi). Exact-path test providers remain
valid as the final candidate in each format.

Production, installed, and native standard-library behavior tests all use the
combined image. There is no alternate exact-provider graph or source-rewritten
standard image; implementation mechanics are covered by the compiler and native
harness specs.
