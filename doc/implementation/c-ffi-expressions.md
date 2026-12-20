# C FFI declarations, conversions, and expressions

This chapter covers the C-type and C-expression layer on top of the
[`foreign import` pipeline](ffi-internals.md): source-visible tag-only
aggregates, exact C declarators, the target arithmetic profile, session-scoped
compiler probes, contextual object-pointer conversions, target-directed C
allocation and its recovery storage, typed object macros, macro-field
projections, and C-mode operators. It is the implementation counterpart of the
language chapter [Calling C: The Foreign Function Interface](../language/ffi.md#c-operators-constants-and-expressions).

The central boundary is intentional:

* the Titan checker decides which source constructs are semantically eligible;
* the configured C compiler validates exact target C constructs;
* generated code consumes checker-recorded traits and does not rediscover C
  compatibility or promotions.

Compiler acceptance is evidence that a construct compiles in the active header
and target context. It is not evidence of representation compatibility,
inheritance, lifetime safety, or defined run-time behavior.

## C tag identity and publication

### Raw canonical names

`ctypes.lua` uses internal keys such as `struct@Item` and
`union@Cell` for canonical file-scope aggregates. Those keys are not source
syntax and are never emitted into C. They distinguish the tag namespace from
ordinary identifiers and from real typedef spellings.

The complete `TypeList` carries two pieces of registrar metadata before
best-effort declaration conversion:

* `typedef_names[name]` records every syntactic file-scope typedef name,
  including one whose target the converter cannot support;
* `file_scope_tags[name]` records the tag kind, canonical raw key, and
  declaration/definition provenance for named file-scope
  `struct`/`union`/`enum` declarations and references.

Collecting this metadata first makes alias publication independent of
declaration order. A real `typedef Item` always reserves the Titan spelling
`foreign Item`; a tag-only fallback never shadows it merely because the tag was
converted first.

For an eligible named `struct` or `union` with no same-name real typedef, the
checker publishes the canonical `Type.CStruct`/`Type.CUnion` directly in the
synthetic `Type.CModule.type_members` table. It does not create
`Type.CTypedef("Item", ...)`, add a header declaration, or register a bare
ordinary C identifier. `cdeclarator` therefore renders the type as
`struct Item` or `union Item`, exactly as the header requires.

Anonymous aggregates and enum tags receive no source alias. An incomplete
file-scope tag does receive an alias for pointer-only use; layout sinks consult
visibility and completeness separately.

Member selectors, named argument labels, and foreign type names use
`lexer.ANYNAME`, which accepts keyword spellings such as `when`, `repeat`, and
`type`. The same token serves the ordinary Titan grammar positions that admit
keyword names. A keyword-spelled member of a qualified type name is marked
`_contextual_c_name` by `defs.qualifiedtype` (`parser.lua`);
`checker/type_syntax.lua` rejects that name unless the qualifier is a C module
("Titan keyword '%s' is only contextual for a C type"), and
`checker/variables.lua` applies the same rule to dotted access on a non-C
receiver. Otherwise the checker resolves the receiver or type namespace
normally, and the coder emits the accepted C member spelling unchanged.

### One tag namespace per C scope

C shares one tag namespace among `struct`, `union`, and `enum` within a scope.
The registrar sees the complete ordered module header translation unit. Include
guards and macro state determine which declarations enter that unit; different
kind reuse is diagnosed in its actual C scope. Same-kind declarations reuse one
canonical `Type.CStruct`/`Type.CUnion`, and a definition completes that owner.

A parameter declaration can introduce a prototype-local tag. `ctypes.lua`
retains the prototype scope identity and binds a reference to an already visible
file-scope tag when appropriate. A later file-scope tag stays distinct from an
earlier prototype-local tag. Aggregate-member callback declarators likewise
retain their own prototype scopes. The checker does not reconcile independent
header snapshots or equate these tags by spelling.

### Complete-object sinks

The module's complete C environment is established before module-variable
initializers, signatures, and bodies are checked. A definition from any of its
ordered headers is therefore available throughout `ffi`; ordinary Titan import
aliases and variables retain their existing initializer frontiers.

The checker centralizes the complete-C-object predicate and applies it wherever
layout is required: by-value parameters/results/locals/casts, automatic object
construction, fixed-array elements, allocation, `sizeof`/`alignof`, and aggregate
field access. Typedefs and array elements are resolved recursively. Pointers to
incomplete objects remain valid. Flexible-array-member structs are complete for
`sizeof`/`alignof` and have the dedicated scalar `foreign T.new(count)` allocation path;
they remain ineligible for `T.new_array`.

### Separate type/value lookup

`Type.CModule` retains `members` and `type_members` for the imported C graph.
`Ast.TypeForeignName` selects primitive, imported, or authored foreign typedef
names independently of lexical term lookup. Ordinary `Ast.TypeName` and
`Ast.TypeQualName` resolve only the Titan type namespace.

`Ast.ExpForeignType(type)` is the receiver for the dedicated
`foreign T.new()`, `.new_array(n)`, `.sizeof`, and `.alignof` expressions.
The checker exposes a syntax-bound pseudo declaration only for these
operations; ordinary `ffi.member` lookup never manufactures a type namespace.
Thus `ffi.stat(...)` and `foreign stat.new()` coexist without parent-sensitive
collision resolution. Real aggregate fields named `new` remain fields.

The target profile's authoritative `size_t` type stays on each layout
pseudo-declaration. Code generation uses the shared checked numeric conversion
before producing Titan `integer`; restricted foreign bodies retain native
`size_t` directly.

Portable primitive/pointer/callback graphs can occur directly in compiled
Titan signatures. Authored foreign aliases are actual header typedefs and stay
source-only, just like imported header typedefs. Titan owned aliases use
`Ast.TypeOwned` and keep their normal public embedded-type eligibility checks.

## Exact C declarators

`titan-compiler/cdeclarator.lua` is the single renderer for C declarations,
type names, and parameter adjustment:

```text
render_type_name(type)
render_declaration(type, name)
adjust_parameter_type(type)
```

The renderer recursively places the name inside pointer, array, and function
declarators. It handles direct and nested arrays, pointers to arrays, function
pointers, abstract cast names, pointee/pointer qualifiers, aggregate tag
spellings, and real typedef names. Examples include:

```c
T object[3];
T (*pointer)[3];
int (*callback)(uv_handle_t *, int);
```

Raw arrays are declarations rather than cast type names. Array and function
parameters undergo C parameter adjustment. A real `CTypedef` preserves its
source spelling even while semantic helpers inspect its resolved target and
embedded qualifiers.

Code generation and `cprobe` use this same module. A probe cannot validate one
approximate declaration while the coder emits another.

Headers occasionally define a function-like macro with the same spelling as a
typedef or struct/union tag (for example `#define Foo(x) ...` alongside
`typedef struct Foo Foo;`). Because the C preprocessor invokes a function-like
macro only when its name is immediately followed by `(`, `shield_named_base` in
`cdeclarator.lua` wraps any named non-keyword base specifier preceding a
parenthesized declarator in `__typeof__(T)` (leaving the name followed by `)`).
C keywords and compiler-reserved builtin spellings (`keyword_type_specifiers`)
are left unshielded. Because generated `.ffi.h` headers are parsed back by
Titan's own C99 parser on explicit source imports, `c-parser/c99.lua` accepts
`typeofSpecifier <- "__typeof__" _ "(" _ specifierQualifier+ ")" _` directly in
`typeSpecifier`.

## Target arithmetic profile

`titan-compiler/csemantics.lua` is pure target-C reasoning. It never asks the
Lua process that runs Titan for its integer sizes or signedness.

`cdriver.target_profile_inputs` acquires the configured compiler's predefined
macros and the active prefix's `lua_Integer`, `lua_Number`, `size_t` and
`ptrdiff_t` spellings; `csemantics.build_profile` turns them into one profile,
which is injected into `cprobe.Service`. The direct-checker fallback performs
the same acquisition before constructing its private service. The service
validates and owns a copy for target-C reasoning. It records:

* `CHAR_BIT`, primitive storage widths, signedness, rank, precision, minima,
  and maxima;
* `FLT_RADIX` plus the mantissa precision, maximum exponent/range, and
  precedence of `float`, `double`, and `long double`;
* the actual `lua_Integer` and `lua_Number` spellings/types and their
  corresponding numeric traits.

The same effective compiler prefix and target-selecting flags used for
generated objects feed macro discovery. `TITAN_EXTRA_CFLAGS`, architecture
flags, and the configured SDK cannot describe a different target from the one
used by the profile.

Completed header entries preserve only the predefined names consumed by the
profile builder and their direct alias dependencies. Replacement strings and
function-like rejection markers suffice for that interpretation; unrelated
macros and token sidecars remain outside the profile facts. The configured
carrier typedefs and signed-minimum expressions retain their original types
and exact integer token spellings.

`csemantics` supplies typedef/qualification-aware classification, integer
promotion, usual arithmetic conversion, bounded integer object-macro
expression evaluation, array decay, complete-object checks, and symmetric
pointer common-type rules. `coder._numeric_trait` (`coder/numerics.lua`) and
the integer-range containment query expose the same target facts to checked
numeric lowering. Canonical C scalar descriptors retain those traits as
checker-local metadata; they do not participate in structural type identity
or serialized module metadata. Unknown extension ranks or precision are
rejected where a result type cannot be proven.

## Compile probes and semantic-result caching

### Ownership and lifetime

`titan-compiler/cprobe.lua` owns compile-only target validation. One lazily
created `Service` belongs to the resolver for a complete public `titanc`
invocation, including source dependencies. It contains the effective compiler
argv, language/compile/CPP flags, ordered include directories, target profile,
runner, private workspace, source-result cache, and verbose state.

Each checked Titan module obtains a `ModuleContext` for its generated
`A.ffi.h`. That descriptor carries the ordered explicit-source dependency
headers followed by the module's direct foreign directives. Candidate probes
use this combined environment for the current consumer.

`titanc`, the filesystem loader, table loader, and child compiler paths thread
the service through `checker.check`. A direct external `checker.check` without
an injected service creates and closes a fresh one using the current
checker configuration. Embeddings must supply explicit `compiler_include_dirs`
(or a toolchain's `include_dirs`); the C parser and probe service do not discover
an SDK by walking up from their Lua modules. Driver-backed helpers use
`driver.foreign_include_dirs()` so preprocessing and compilation select the
same configured installation. An explicit empty array means no fixed SDK roots.
Rich result tables remain resolver-local and do not
survive `driver.configure_foreign_c`; a production service may additionally use
the analysis-local and persistent semantic-result caches below.

The resolver closes the service on success, reported type errors, codegen
errors, and exceptional exits. Tests inject both runner and workspace
providers to prove lifecycle and cleanup without depending on a real compiler.

### Header and toolchain fidelity

`titan-compiler/ffiheaders.lua` renders each module's `A.ffi.h` with explicit
source dependencies first and local foreign directives afterward. Folder
modules use the selected main's directives followed by the selected
contributors in bytewise order of their logical filenames. The C driver
preprocesses and parses that actual
header once. Include guards, macro definitions and undefinitions, ordinary
redeclarations, and C tag scopes therefore act on one ordered translation unit.

Quoted author headers are resolved relative to the canonical Titan source
directory and retain their absolute quoted spelling. Nested quoted includes
then begin at the physical author header's directory. Angle headers keep their
angle spelling. Recursive checking materializes a validated, deterministic
logical tree of actual generated `.ffi.h` files; probes use that same tree.
There is no forwarding include, symlink, or independently reconstructed
per-type origin list.

`cpreamble.fixed_includes` supplies the preceding standard, Lua, and Titan
headers used by probes and generated module C. The C driver's declaration parse
starts at `A.ffi.h`; it does not synthesize that runtime prefix. Include
directories, language mode, parsed compiler command, and target flags are shared
with generated compilation. They configure execution without adding separate
probe-cache identity beyond the literal text emitted into the probe.

SDK staging waits for its native header producers. Bundled OpenSSL's public
include directory combines ordinary source headers with generated configured
headers; copying only its build directory loses required public includes.
The default system OpenSSL mode removes only that bundled directory on
reinstall. The SDK always installs the public libuv, llhttp, and SQLite headers.

Each uncached candidate first validates its baseline translation unit. The
checker also validates the module's combined C environment after extraction,
so the configured C compiler rejects invalid declarations that the best-effort
parser may have accepted. A completed rejection makes the header context
invalid. Spawn, interruption, workspace, object-read, and cleanup failures are
infrastructure failures and supply no semantic verdict. Ordinary declaration
compatibility follows the combined parse and the actual C compiler; no
per-header pair probes or source-provenance exception reconcile snapshots.

The final object-like macro definition set is an unordered map. `cdefines`
projects its supported members into the TypeList in `util.bytewise_less` order.
This canonicalizes map-origin projections without changing syntactic C source
order. Macro state from an earlier header participates directly in later
conditional preprocessing and declaration extraction.

### Analysis-local and persistent semantic results

The cache is source-to-result memoization. Render the complete C probe, then
compute `SHA256(source)` over those exact bytes before preprocessing. That
same digest indexes service-local memory, analysis-local memory, and disk.
Literal include directives participate; the included files' contents do not.
The generated header tree's digest appears as a comment in the raw probe
source beside its stable logical include path, so a changed generated bundle
changes that source. Author
header content is still outside this source-only key. Compiler commands, flags, target profiles, source-directory metadata, and
semantic descriptors do not add anything to the key. Generated helper names
must likewise be independent of those external inputs.

A result records acceptance or a completed compiler rejection with its exit
status and stable diagnostics. A baseline is an ordinary source-keyed probe and
uses the same result path as a candidate. Each uncached candidate is compiled
individually, so a rejection already belongs to the exact question asked.
Infrastructure failures, including unavailable or interrupted compilers,
workspace failures, and cleanup failures, remain retryable.

The persistent directory is `<prefix>/var/cache/titan-probes/<VERSION>`
(`cprobe_cache.VERSION`, currently 2; `driver.PROBE_CACHE_DIRECTORY`). The
prefix is `TITAN_PREFIX`, otherwise `driver.TITAN_ROOT`, the [compiler
root](driver.md#the-compiler-root). Each source has one bounded record
at `<digest>.result` for either outcome, with one exception: a
`compiler_rejection` during the header-baseline stage (`stage == "baseline"`)
is cached in-process only (`"process_only"` in `Service:_publish_result`) and
is not persisted to disk. Because a failed header baseline typically reflects
omitted `-D`/`-I` flags on one ad-hoc CLI invocation, keeping it process-local
prevents poisoning later runs while keeping the `SHA256(source)` cache key
unchanged. Accepted probes and non-baseline candidate rejections persist as
usual. An accepted enum-carrier query also stores its typed selection result:
match count and carrier identifier (the identifier sum when several match).
Readers reject malformed, truncated, trailing, oversized, or impossible typed
results and treat cache I/O failures as misses. Private source/object paths in
diagnostics are normalized before storing or returning them. Oversized
diagnostics may be reused in memory but are not persisted.

Both outcomes are published by complete-file replacement. Publication failure
does not change the compiler verdict. Within one service or analysis, the
first completed result for a source wins; a lookup that yields rechecks memory
before using a disk result or launching a compiler. Independent processes need
no cache lock because readers see complete records and invalid data is a miss.

The cache deliberately does not detect changes to headers or compiler policy.
A programmer who suspects stale acceptance or rejection clears the directory
or uses `TITAN_PROBE_CACHE_DISABLE=1` to bypass persistent reuse. Final generated
C is compiled normally. Header preprocessing and analysis snapshot validation
retain their own dependency tracking independently of this result cache.
Service-local and analysis-local memory remain enabled when persistent reuse
is disabled. Compiler specs that reuse header pathnames for different fixtures
disable persistent reuse for this reason.

An embedding may give `cprobe.Service` a
`persistent_cache_trace(stage, hit, key, path, module_name)` callback. Titan
invokes it once for each enabled persistent lookup, before either the
cached-semantic return or the ordinary probe path. All arguments are scalars,
the callback is protected, and it is independent of verbose evidence: enabling
cache telemetry does not retain probe sources or commands and never prints
them. The driver adapts it to the resolver-level `c_probe_cache_trace`
callback (`driver.lua`).

Two optional structured observers provide terminal accounting without source
or command retention. `semantic_trace(event)` emits one logical result per
request with its source digest, probe kind, header label, semantic outcome, cache
tier (`service`, `analysis`, `persistent`, or `compiler`), repeat flag, and
publication outcome. `execution_trace(event)` emits one event per physical
compiler launch with its source digest, probe kind, header label,
outcome, persistent-lookup/publication state, `batch_kind` (`single` for a
synchronous launch, `speculative` for a flushed batch member), and optional
nonnegative child wall time supplied by the compiler-I/O strategy. Observer
exceptions are ignored and neither stream writes to stdout. A batch member's
semantic event is emitted when its batch flushes, in request order.

The default workspace provider (`default_temp_provider` in `cprobe.lua`)
reserves a private directory through the compiler I/O strategy's `tmpname`,
writes deterministic collision-free sources, and invokes a non-linking compiler
mode. Production uses `-c source.c -o private.o`; an explicitly configured and
separately established service may opt into `-fsyntax-only`.
Arguments are already parsed and individually shell-quoted; `LANG=C` and
`LC_ALL=C` make diagnostics stable. Missing/interrupted compilers are
infrastructure failures. Candidate source/object/diagnostic artifacts are
removed after each run and the directory is removed on every close path.

Ordinary diagnostics show the first useful compiler line. Verbose mode also
prints the full command, source, cache result, status, and captured diagnostic.
Deferred command/result events are printed at the batch flush, and an
authoritative recheck prints its cache/result/run events again, so verbose
event timing and multiplicity can depend on the job count.

### Speculative batched acceptance probes

Most probe misses only accept or reject a construct whose Titan result the
checker already computed. During `checkbodies`, a check whose resolver allows
batching defers those misses into one `ProbeBatch` per checker invocation
and continues as if the probe had passed. The batch is flushed at the
checker's body barrier ([Checker](checker.md#speculative-probe-barrier-and-authoritative-recheck)).

Eligibility is per call site. `c_operator` (`checker/calls.lua`
`finish_c_operator`) and `unsafe_object_pointer`
(`checker/type_syntax.lua` `_unsafe_c_pointer_conversion`) consume only
acceptance and the source key, so their kinds are deferrable. The two
extent validations, the automatic FAM extent and the fixed nominal C array
extent in `checker/c_types.lua`, opt in with
`validate_declaration_compatibilities(candidates, { deferrable = true })`.
Enum-carrier selection and the enumerator range check inside the enum-support
sequence choose checker state and stay synchronous, as do baselines,
target-profile acquisition and every probe made during top-level checking.

`Service:_run_source` defers only after the unchanged synchronous steps:
render and hash the complete source at the call site from the context's
immutable preamble and generated-header descriptor; look up memory, analysis
and disk results; and, for a candidate miss, validate the context baseline.
A hit or a failed baseline therefore returns exactly as before. A deferred
request keeps its rendered source, key, cache path, kind and context; it is
never rendered again. Any question-free request of a pending key joins that
request, even from a call site that did not opt into deferral. Pending dedup
is separate from the completed `result_cache` and observes the same
memory-hit verbose event as the synchronous path. The call receives a
success result carrying the real key.

`ProbeBatch:flush` prepares each unique request with the synchronous path's
`_prepare_execution` (workspace or staged generated-header workspace,
numbered names, written source, argv), passes all argv arrays to the I/O
strategy's optional `run_batch(commands, { jobs = N })`, and finishes each with
`_finish_execution`: runner-result normalization, private-path diagnostic
normalization and per-probe artifact removal. Every prepared probe is
finished before `_publish_result` stores any verdict, and it stores only real
success and compiler rejection in memory, analysis and disk tiers.
Assumed success, infrastructure failures, malformed results and
cancellation are never published. A result container that is not a table, or
an entry that raises when read, answers no command: that probe still
finishes, as an infrastructure failure. One cleanup boundary covers
preparation, `run_batch`, finishing and publication. An error raised anywhere
in it, such as a strategy cancellation during dispatch, artifact removal or
cache publication, first retries the finishing of every unfinished prepared
probe (a probe whose cleanup raises again stays in the service workspace for
`Service:close`) and is then rethrown unchanged. Staged generated headers
belong to the service until `Service:close`, so they outlive every reaped
child.

Every nonpublishable occurrence of the pass is retained in
`ProbeBatch.outcomes` under its requesting source key, in occurrence order.
A candidate whose nested baseline gate fails owns that failure as its own
outcome; the nested call neither records nor consumes the separate ordered
history of explicit `validate_baseline()` calls. When a flush reports a
failure the checker rechecks with a batch whose `answers` are those outcomes.
Before any cache lookup, `_run_source` consumes each recorded outcome once
for that source. Replaying a candidate's baseline-gate failure also consumes
its dependency: no baseline failure is left to shift onto a later uncached
distinct-key request. Direct baseline validations retain their own order.
Once a source's recorded outcomes are exhausted, ordinary memory, analysis
and disk lookup resumes; a completed cache hit still answers before checking
the baseline, and a miss validates its baseline and retries synchronously.
Thus an earlier failure survives a same-source success published later,
pending-deduplicated extra uses retry as on the synchronous path, and
completed semantic verdicts are never compiled twice.

Batching requires `Service:batching()`: the runner is the I/O strategy
itself, the service `jobs` cap is above one, and the strategy provides
`run_batch`. The stock `run_batch` of `compiler_io.new_sync()`, implemented
over the shared native scheduler in `jobs.lua`, launches its own processes,
so it counts only while the strategy's resolved `run` is the stock one too.
The driver's output-root wrapper, which overrides only `tmpname`, therefore
still batches, while a strategy that overrides `run` on its instance or
behind its metatable keeps its synchronous runner calls, cancellation and
answers unless it also supplies its own `run_batch`. Strategies without it,
injected custom runners, `jobs = 1`, analysis and completion checks keep
calling the runner synchronously. The compiler I/O contract describes the
[optional probe-batch capability](driver.md#optional-probe-batch-capability);
no new strategy method is required.

`run_batch` reaps every launched child on every exit
([Driver](driver.md#parallel-generated-c-compilation)). On POSIX it also
returns borrowed jobserver tokens and captures INT/TERM/HUP. Windows uses
only the local cap, with neither POSIX signal capture nor borrowed tokens.
A caught POSIX signal comes back to `flush` as a signal number, which it records on the
service at once, so the signal survives even if finishing or publication then
raises. After per-probe cleanup the flush raises
`C probe batch interrupted by signal N` (or the strategy's own error), so
checking never continues under a returning signal handler. The check unwinds
to the service's owner:
`driver.close_resolver_context` closes the resolver's C header bundle and
then the service, whose `Service:close` removes its workspaces and staged
headers and only then delivers the signal with `jobs.propagate`. `titanc`
closes its resolver from a to-be-closed variable on that unwinding error, so
a terminating signal ends the process only after its probe and header
temporaries are gone. With default actions TERM/HUP terminate at that point;
SIGINT instead exits `titanc` with status 1 and
`C probe batch interrupted by signal 2`.

## Contextual object-pointer conversion

Pointer conversion is an expression adjustment owned by the checker because
it needs a destination, source node, use-site diagnostic, header context, and
service. It returns a concrete coercion or written-cast plan; it is not part of
the symmetric `types.consistent` relation and cannot be lifted through a
container or callable shape.

The adjustment ladder is:

1. existing Titan/FFI boundaries (`value`, `TValue`, `Udata`, owned storage,
   string pointers, nil/boolean/numeric coercions);
2. exact C equality, typedef resolution, values of one type under different
   top-level qualifiers (`Conversion.foreign`, which the verifier and the LLVM
   lowering pass through unchanged), qualification-compatible pointers, array
   decay, and object-pointer/`void *`;
3. exact local/formal address conversion;
4. host-validated unsafe object-pointer conversion;
5. a directional error.

Arrays decay before unsafe probing and emit the array expression rather than
`&array`. For a by-value local aggregate targeting an unrelated object pointer,
steps 3 and 4 compose as
`address_then_unsafe_object_pointer`; the coder emits `(Target *)&local`.

Exact pointer-local output parameters use the existing `mutable_c_address`
plan before unsafe reinterpretation. Its endpoint check compares the local's
complete pointer type with the target's pointee, including nested qualifiers;
`const char *` storage can become `const char **` without qualifier loss. This
does not turn pointer-to-`void *` into address-taking. The checker marks the
local as assigned/address-taken and rejects an exact output-storage request
from a const or captured binding or a temporary. Both ordinary and raw-foreign
lowering emit the address of the original local, never the address of a copied
argument temporary.
Written pointer casts bypass this address selection and retain the existing
pointer-value conversion. Mutation analysis follows the actual address plan,
so an explicit `raw as foreign *(*void)` does not mark `raw` as mutated by the callee.

Before probing, recursive qualifier analysis rejects reachable `const` or
`volatile` loss. Qualifiers attached through typedefs and array element types
participate. Object/function-pointer category crossings are rejected. A
category-safe object-pointer candidate then compiles an explicit directional
cast using `cdeclarator`.

The checker records an implicit `Ast.ExpCast` trait:

```lua
node._c_conversion = {
    kind = "unsafe_object_pointer",
    source = resolved_source,
    target = resolved_target,
    probe_key = key,
}
```

For a written cast, the same table is also the
`WrittenCastPlan.conversion`; the two fields refer to the identical
probe-bearing object. The coder validates every named safe pointer operation
against its exact endpoint predicate and accepts an unrelated object-pointer
conversion only under this checked annotation. A type-only candidate or an
unsafe endpoint pair mislabeled as a safe pointer operation is an internal
plan error, not lowering authority.

The same adjustment path is used for locals, assignment, returns, direct/named
C calls, C function-pointer calls, fixed and typed C-vararg arguments, fields,
and explicit casts. A successful use-site conversion does not alter structural
gradual consistency and does not become a callable-component adjustment.

Titan records and unions are nominal GC objects, not C aggregate layouts. The
explicit GC-identity path may expose either one's rooted `Udata *` as C
`void *`, and `is` uses the corresponding non-raising identity predicate.
There is no conversion between a Titan union and `Type.CUnion` (nor between a
Titan record and `Type.CStruct`); C aggregate casts remain governed solely by
the C-type rules in this chapter.

Mutable-address call analysis unwraps the recorded cast while retaining whether
it formed an address or array decay. The direct source declaration is added to
the call's `_c_mutated_decls`, marks address-taken/assigned state, and feeds the
try-spill analysis below.

## `foreign bool`, `string` pointers, integer constants, and temporary owners

Four checker/coder rules tighten C-boundary ergonomics and memory safety while
keeping `TITAN_ABI_VERSION = "2"` unchanged:

* **`foreign bool` ↔ `boolean` bridging.** `types.lua`, `checker/common.lua`,
  `checker/expressions.lua`, and `coder/{values,numerics,calls,declarations,interfaces,nativeoption}.lua`
  bridge C99 `_Bool` directly with Titan `boolean` in both directions and give
  `_Bool` C truthiness in `if`, `while`, `repeat`, `not`, `and`, and `or`
  (in `and`/`or`, bare `foreign bool` normalizes to Titan `boolean` except as
  the matching RHS of an `(foreign bool)?` left operand—so `opt or raw` has
  type `foreign bool` and `opt and raw` has type `(foreign bool)?`—while
  boolean context forces `boolean`; `nativeoption.lua` tests present-and-true).
  All other C integers and floats stay Titan numbers (always truthy; diagnosed
  by the promoted `c-number-condition` lint rule in `linter.lua`). At erased
  Lua boundaries (`value`, Lua call results, callable adapters),
  `coder._box_erased` boxes `_Bool` as a Lua `boolean`, while typed container
  carriers (`{foreign bool}` Arrays and `{K: foreign bool}` Maps) store integer
  `0`/`1` slots (`coder/values.lua`: the `0.6.5` Array writer normalizes Lua
  `boolean` writes into integer `0`/`1`, which Lua reads back as integers;
  `{K: foreign bool}` Maps alias ordinary Lua tables, so Lua writes of
  `true`/`false` are validated on typed Titan read rather than rewritten).
  `coder/numerics.lua` unboxers accept both Lua `boolean` and legacy integer
  `0`/`1` (with ordinary non-strict exact-float handling) regardless of
  provenance. Because `0.6.4` providers expect integer `0`/`1`, crossing an
  erased boundary to `0.6.4` fails observably: `0.6.4` raises when unboxing a
  `0.6.5` scalar `boolean` or reading a Lua-written `boolean` from a typed
  Map, and `0.6.4`'s Array writer rejects `boolean` writes into `{foreign bool}`.
* **Const-only implicit `string` → C pointer coercion.** Implicitly coercing a
  Titan `string` to a C pointer (`types.lua`, `checker/common.lua`) requires a
  `const`-qualified `char`, `signed char`, `unsigned char`, or `void` pointee
  (including typedefs). An explicit written `as` cast (`written == true`)
  permits a mutable pointee as an explicit non-mutating assertion without
  making the string's bytes writable or transferring ownership.
* **Value-checked C integer constant conversions.** `checker._c_integer_constant_proof`
  (`checker/c_types.lua`) recognizes imported `ffi.NAME` integer macros and
  enumerators with a target-proven decimal value (`_c_integer_constant`;
  `foreigntypes.lua` marks an enumerator only when its exact value fits both
  target C `int` and `lua_Integer`), parenthesized proofs, and `|`/`&`/`~`
  folds of non-negative proofs via `csemantics.evaluate_constant_binary`
  (casts are never peeled). `checker._c_constant_sink` acts as a fallback only
  when ordinary assignment adjustment does not already accept the pair—except
  for C bit-field stores in ordinary Titan code, where it runs *before* the
  identity fast path whenever the source is a proven constant. If a proven
  value fits `checker._c_integer_sink_range` (target numeric trait, matching
  enum enumerator or probed enum carrier, or `csemantics.bit_field_range` using
  `field.bitfield` and `field.explicit_signed`), it inserts an implicit
  `c_numeric` conversion requiring no runtime range check; a misfit is a
  compile error. Plain `int` bit-fields use the conservative signed/unsigned
  intersection (rejecting ambiguous sign-bit values unless cast); storing a
  proven C constant into a bit-field of symbolic or unproved width requires an
  explicit `as`, while ordinary non-constant typed stores keep their existing
  rules.
* **Escaping temporary `Type.COwned` rejection.** Persistent/escaping sinks
  (record, union, array, and map literals; non-fused nominal constructor calls;
  assignments; declarations without hidden frame-owner `owned_borrow` lowering;
  returns; and open tails) reject implicit decay of an unrooted temporary
  `Type.COwned` rvalue (`foreign T.new()`, `new_array()`, calls returning
  `owned`, or `and`/`or` containing one) to a borrowed `Type.CPointer` or
  `Option(Type.CPointer)`. Non-escaping call arguments (`allow_temporary_c_owner`),
  comparisons, `owned_borrow` locals, and fused nominal constructors remain
  accepted.

## Counted pointer-to-string conversion

The optional `length` expression on `Ast.ExpCast` and `Ast.ExpIs` represents
`pointer as string(length)` and its predicate. The parser consumes its
parentheses without newline sensitivity, at the existing cast precedence.
The target can be a transparent string alias; semantic checking rejects
other targets, pointer categories outside the existing character/`void`
pointer domain, and non-integer counts. A foreign function body has no
counted cast: its grammar rejects the parenthesis (`ForeignCountedCast`).

`check_explicit_cast_relation` checks both operands and records an explicit
`counted_pointer_to_string` conversion. Its `length_type` retains the native
count representation, and `size_type` comes from the active C profile's
authoritative `size_t` entry. It is not a host-width approximation or an
implicit conversion chain. The coder validates this plan before lowering.

`coder._code_counted_string` materializes the pointer first, then the count.
The cast uses the shared checked native numeric conversion in boundary mode,
including for C-integer-to-C-integer counts: this is not a wrapping written
C numeric cast. It then rejects a count at or above
`MAX_SIZE - sizeof(TString)` and a nonzero count with a NULL pointer. The
existing `makestring` path calls `luaS_newlstr`, with `""` as the source for
zero length so no NULL address reaches a C copy operation.

The new `TString` is published into its scanned temporary before
`luaC_checkGC`. This preserves the allocation/publication/poll order of a Lua
counted-string push, without a byte-copy stack transaction, and allows tight
copy loops to service GC debt before their next Titan function entry. The
result is then available to its ordinary destination. C-argument lowering
retains this operation, then uses `nativetoforeignexp` to borrow `getstr`
bytes rather than passing a `TString *`. Variadic arguments have no parameter
target but require the same conversion, both for direct C calls and calls
through C function pointers. An uncounted string cast likewise completes its
normal copy, projection and NULL check before that byte borrow.

The predicate uses the same native range predicate in boundary mode. A
short-circuit expression tests the converted count against the Lua size bound
and the zero-or-non-NULL condition. It never dereferences the pointer, copies
bytes, allocates, or predicts allocation exhaustion; operand evaluation keeps
its ordinary effects and errors.

The length is an evaluated child, not metadata. Initializer dependency and
callable-exposure checking, generic lowering, call-effect ordering, and the
read/write/try-spill walker visit it after the pointer. Ordinary variable
checking establishes its captures. Structural completion, binary-use and
linear walks include it as a public AST field.


## Target-directed automatic aggregates and fixed arrays

`Ast.TypeCArray` represents unsized foreign arrays. At a direct initialized
local sink, `foreign T[]` is an uncounted borrowed pointer view. There is no
written `T[N]` source form; fixed C arrays, incomplete or non-assignable C
aggregates (with flexible array members or `const` members), and `const` locals
still require an initializer (assignable complete C structs and unions may omit
an initializer in ordinary Titan functions under
[definite-assignment tracking](checker.md#definite-assignment)). Foreign
function bodies accept the automatic plans below, continue to require
initializers for all non-pointer locals, and reject every plan that needs an
owner, because they have no Lua allocation or root context
([foreign-body storage](foreign-functions.md#allocation-and-recovery-storage)).

### Selection at the direct declaration sink

`Checker.CPseudoNew`, built by `c_pseudo_member` (`checker/c_types.lua`), is a
syntax-bound callee descriptor, not a `Type.Function`. While `StatDecl` checks
its expression list, the result-demand callback attaches the destination
declaration as `allocation_decl` (`checker/statements.lua`).
`checker._plan_c_allocation` then freezes one `kind = "c_allocation"` plan
(`payload_type`, `result_type`, `storage`, `array`, `fam`, `count_expression`,
`array_count_literal` or `fam_count_literal`, `fam_field`) on the call and, for
automatic or hidden-owner storage, on the declaration as `_c_allocation_plan`.
An allocation passed directly to a nominal constructor is planned by
`plan_nominal_c_allocation` instead; see [nominal storage](nominal-storage.md).

Planning happens before inference and sink coercion. Code generation switches
only on the recorded plan and never rediscovers stack versus owner storage from
endpoint types. A module initializer, return, argument, assignment to an
existing variable, nested expression, or discarded call has no direct
declaration sink and keeps the ordinary owned result.

For a complete, eligible struct or union `T`, `.new()` selects:

| Direct local sink | Plan/result |
| --- | --- |
| inferred, or explicitly `T` | `automatic_object`, a zeroed C `T` local |
| `owned *T` | `owned`, a zeroed Lua userdata owner |
| compatible `foreign *T` | `owned_borrow`, a pointer into a hidden owner rooted for the generated frame |
| any non-direct-local context | ordinary `owned *T` |

For a non-FAM element type `T`, `.new_array(count)` selects:

| Direct local sink/count | Plan/result |
| --- | --- |
| inferred, positive integer literal or eligible integer macro `N` | `automatic_array`, zeroed `T[N]` |
| written `foreign T[]` or `foreign *T`, positive literal or eligible macro | `automatic_array_borrow`, pointer over zeroed `T[N]` backing |
| written `foreign T[]` or `foreign *T`, dynamic or zero count | `owned_borrow`, pointer into hidden counted-owner backing |
| written `owned T[]` | `owned` for every count |
| inferred dynamic/zero count or non-direct-local context | ordinary `owned T[]` |

Automatic selection is aggregate-specific; a scalar, pointer, or enum
pseudo-allocation never becomes an automatic scalar. Completeness, nested-owner
and transitive GC-bearing-storage checks (`types.c_automatic_gc_bearing`) are
closed eligibility gates: `TValue`, `Udata *` and other recognized GC-bearing
fields are rejected because Lua does not trace C automatic storage. A C array
typedef cannot become owned storage or use `.new()`, but positive-literal
`.new_array(N)` may use it as an element when the sink selects nested fixed
automatic storage. Whole-array assignment, return and capture remain rejected,
and there is no automatic-allocation size threshold.

A constant count is an integer literal AST or a proven object-like integer
macro. `foreigntypes.convert` retains a successfully evaluated macro's exact
target-profile decimal value as the namespace member's `_c_integer_constant`,
and the converted-foreign cache preserves it. Values outside the supported
extent representation are rejected; macros that denote C variables carry no
constant. There is no host arithmetic evaluation or general constant folder,
and Titan bindings never qualify.

Lifetimes: automatic storage has ordinary block lifetime and no escape
analysis, so a pointer to it can dangle after its block. A pointer into a hidden
owner loses ownership when the generated frame stops rooting the owner. The
borrowed `foreign T[]` view lowers to a raw pointer, so `#` and counted bounds
checks are unavailable through it.

`coder._automatic_allocation_storage` (`coder/statements.lua`) renders real
declaration-owned storage rather than an expression temporary: `{0}` for an
object or fixed array, a separate fixed backing plus one pointer-view
declaration for `automatic_array_borrow`, and the aligned union backing below
for a FAM. It takes the plan and the C names of the home, and has two callers:
`coder._codeautomaticallocationdecl` for an ordinary local, which adds the
recovery storage (volatile home or spill copy), and the foreign-body
declaration lowering (`foreign_raw_stat_dispatch`, `coder/declarations.lua`),
which has none. In an ordinary function this keeps address-taking, C
out-parameter mutation, block lifetime, defer-tail predeclaration, and
try-spill analysis attached to the actual `Ast.Decl`. For
`automatic_array_borrow` the emitter owns both declarations, so generic local
lowering must not redeclare the view; defer-tail predeclaration places backing
and view together in the enclosing cleanup scope and suppresses both at the
original statement.

The language promises zero bytes, and `= {0}` alone does not give them: it
initializes only the first member of a union, and GCC 15 and later leave the
union's other bytes as they were. The compiler's type graph does not record
anonymous members, so it cannot prove that a struct holds no union. The
renderer therefore follows the initializer of every aggregate payload with a
`memset` of the object (a scalar or pointer element array needs none), and the
FAM union declares its byte array first, so that `{0}` reaches the whole
extent.

### Flexible-array-member provenance

For a complete `struct T` whose final field is a flexible array member
`E field[]`, `c_pseudo_member` gives `.new` a one-count arity and makes
`.new_array` unavailable. A nonnegative constant count (an integer literal,
possibly parenthesized, or a proven C integer constant) at an inferred or
by-value direct local selects `automatic_fam`; an explicit owner, explicit
`foreign *T`, dynamic count, or non-local expression selects one owner (with a
borrowed pointer for the raw-pointer sink).

The target C compiler remains the layout authority. Both paths use the exact
extent

```text
max(sizeof(T), offsetof(T, field) + count * sizeof(E))
```

and zero all of it. Before recording `CStorage.automatic_fam(count)`,
`State:flexible_extent` (`checker/c_memory.titan`) proves
`count <= (((size_t)-1 - offsetof(T, field)) / sizeof(E))` from the field's
layout offset and the configured target's `size_t` traits, so the constant
bounds provenance and the generated backing extent agree without host layout
guesses. The automatic form is a union of an unsigned-byte member of the
complete constant extent, declared first, and a `T` for alignment. The owned form evaluates
the count once, rejects a negative value, checks addition and multiplication
overflow, allocates exactly that many payload bytes, and stores the logical
count in one private integer user value. `Udata.len` stays the byte extent, so
padding is never mistaken for an element count.

`State:flexible` recognizes the provenance: a field read of the flexible member
whose object is an `owned *T`, or a local binding recorded in
`State.flexible_counts` when it was declared from an `automatic_fam`
allocation. Direct `owner.field[i]` and `automatic.field[i]` are 0-based and
index with `IndexBounds.flexible(field, count)`, where `count` is the constant
for an automatic object and absent for an owner, whose stored count bounds the
access. `#automatic.field` folds to the constant count and `#owner.field` is a
`length` of the owner. The flexible member of a const automatic local is const
inline storage, like its fixed members. Any other path to the field (a copy of
the local, a raw `T *`, a C variable, a call result) has no provenance, and
indexing it reports `UnknownCLength`. Titan does not model a collection of
variably extended `T` objects.

### Copies to owners

`State:owned_copy` (`checker/c_memory.titan`) runs in `State:adjust` before
ordinary matching. It turns a struct or union value whose normalized type is
the owner's payload into `ExpressionKind.own_c(input, nil)`, and a fixed
`T[N]` array into `own_c(input, N)` for an `owned T[]`. A read of an automatic
flexible-member local carries its literal count from `flexible_counts`. These
are allocating direct conversions, not structural subtyping or lifted
conversions, so an Option or a multiple-result projection does not copy.

Lowering (`Builder:copy_source`) reads a value or fixed array as `c_bytes`
does, but takes the local's storage address for a counted flexible source,
because a by-value read holds only the fixed part. `tir.Op.own_c` is a
construction: `Graph:owned_copy` checks the payload, the extent, or the
flexible member and its address, and `Flow:own_c` allocates the owner with
`titan_owned_new`, which stores the count user value, then copies `sizeof T`,
`count * sizeof E`, or `max(sizeof T, offsetof + count * sizeof E)` bytes.

### Longjmp-safe aggregate spills

`try`/`catch` uses C `setjmp`/`longjmp`, so an automatic object modified after
`setjmp` is indeterminate after recovery unless it is read from volatile
storage. The spill analysis, GC-slot reloads and the volatile home for
address-exposed scalars are documented in
[setjmp-sensitive local/parameter spills](error-handling.md#setjmp-sensitive-localparameter-spills).
This section covers the C-storage specifics.

The write analysis traces C field and index lvalues to their inline root
declaration. It consumes `_c_mutated_decls` from foreign calls, including
direct, nested and field-array decay, and
`coder._titan_call_mutable_out_decls` from ordinary Titan calls. A tracked
mutable address counts as a possible in-call write even if the callee raises.
Const and captured bindings retain their existing mutable-address rejection.

A recovery-sensitive address-exposed declaration uses its actual volatile C
object, with the same declaration escape barrier as scalar homes. Structs and
unions keep their exact layout. Fixed and nested arrays remain real arrays,
including typedef extents; only true array parameters undergo C's parameter
adjustment. An automatic FAM gives its full-extent aligned union backing a
volatile object type, while its existing typed pointer view is unqualified.
Its retained writes rely on the declaration escape barrier and supported
nonlocal-exit toolchain contract, not on volatile lvalue accesses through that
view. Call lowering removes only implementation qualifiers from checked
outgoing pointer types. No allocation, boxing, aggregate snapshot or cleanup
forwarding shim is added.

The live object is authoritative on both normal and nonlocal exits. A raising
callee's completed writes are not rolled back: no byte snapshot is committed
around such a call or restored on error.

Exact `TValue` and `Udata *` are GC-bearing direct-C values rather than ordinary
PODs. Their C homes are stable too, while their existing Lua slots remain the
traced owners. Normal calls publish updated roots; every error landing commits
the current home **before** `luaD_closeprotected`, `titan_unwind_close` or an
unwind guard can run a close/finalizer/collector. These commits cannot allocate.
See [mutable GC out-parameters](values-and-gc.md#mutable-gc-out-parameters).
Automatic aggregates and arrays still reject embedded GC-bearing storage; the
GC homes add no untraced aggregate representation.

Non-address-exposed automatic aggregates retain volatile byte spills.
`coder._aggregate_spill_copy` commits their object representation after
completed direct writes and restores it on recovery. An automatic FAM's
`_c_backing_storage` supplies the address and full extended byte extent.

Boundaries of the guarantee:

- Raw aliases whose target Titan does not track, and asynchronous C writes,
  remain outside the synchronous mutable-out analysis. Foreign callers and
  callees retain their lifetime, rooting and ABI obligations.
- Pointer/owned dereferences stop inline-root tracking. GC-owned nominal
  fields and externally owned memory are not automatic byte-spill storage.
- An `automatic_array_borrow` declaration preserves its pointer value, using a
  canonical home if that pointer object's mutable address is exposed. Its
  backing bytes are never snapshotted, and capturing the pointer does not
  extend their block lifetime.
- Raw foreign function bodies cannot establish Titan recovery boundaries and
  do not gain a spill protocol.
- The supported GCC/Clang qualifier and optimizer contract, including its
  ISO-C caveat, is described in
  [error handling](error-handling.md#setjmp-sensitive-localparameter-spills).

## C operator traits

The checker dispatches C operator mode before every Titan-special numeric or
comparison path. For arithmetic, bitwise and shift operators,
`check_c_binary_operator` (`checker/calls.lua`) first classifies a numeric literal
opposite a C arithmetic operand. Comparisons, pointer offsets, explicit casts,
and non-literal Titan operands retain `lua_Integer`/`lua_Number` participation.
Parenthesized numerals remain the same AST node; unary `-` and `~` are
reclassified from the numeral outward through the ordinary C unary traits.

The parser preserves the validated numeric token in `ExpInteger._numeral` or
`ExpFloat._numeral`, independently of the Lua value and its integer/float tag.
This retains hexadecimal radix and exact magnitudes even when Lua wraps a
hexadecimal integer or rounds a decimal numeral to floating point.
`classify_c_numeric_literal` normalizes leading-zero decimal spellings, obtains
`cdefines.integer_literal_metadata`, and reuses
`csemantics.classify_integer_literal` with the target profile. Floating numerals
select target `double`. The same helper classifies foreign-body numerals;
foreign numeric-`for` literal bounds use their declared C control type.
An explicit foreign control annotation is resolved before bare literal bounds
are checked, so a fitting magnitude such as `ULLONG_MAX` is not first rejected
by the default signed decimal candidates. Operators and unary expressions do
not inherit that control context. After checking, bare literal bounds are
retagged with the declared control type.

Foreign numeric visitors also receive the ordinary sink's expected type.
`try_contextual_c_numeric_literal` accepts an integer only when its exact
decimal singleton range fits a non-enum C integer target, using the same
classifier with the widest unsigned candidate to obtain its magnitude.
This includes a signed minimum written under unary `-` and `_Bool` values
0 and 1. A floating literal, including under unary `-`, uses its finite
`double` value and the target profile's radix, precision, and maximum exponent
for the fit decision. It is emitted as the unsuffixed double constant converted
to the target, not reparsed with an `L` suffix. A failed fit leaves the C99 type
and normal mismatch handling in place. Binary operators do not pass their
expected result type to either operand.

A contextual signed literal owns its complete expression and does not retain
a promoted unary trait at its root. Its source children remain typed.
Negative integer emission subtracts one from the unsigned magnitude before
forming the signed result, avoiding an out-of-range positive signed constant
for the target's signed minimum.

Each classified numeral carries `_c_literal`, a C expression explicitly cast
to its classified primitive or contextual type. Integer magnitudes are emitted
as exact decimal digits with a signed or unsigned `long long` suffix.
Floating literals use `util.c_float_literal` to render the lexer's double
value with an exact round trip, including `HUGE_VAL` for infinity, rather than
re-emitting an out-of-range source token. Both ordinary and raw foreign-body
literal lowering consume this expression and cast it to the contextual type.

The checker then evaluates category rules, array decay, promotions, symmetric
pointer common types, and the result type through `csemantics`. It asks `cprobe`
to compile the lowered expression, including the classified literal spelling
in `lhs_literal` or `rhs_literal` rather than replacing that operand with an
unrelated external variable. Unary literal traits are validated the same way.

An accepted AST node carries the complete lowering contract:

```lua
node._c_operator = {
    cop = "!=",
    lhs_target = ...,
    rhs_target = ...,
    lhs_decay = false,
    lhs_literal = ...,
    rhs_literal = ...,
    rhs_decay = false,
    result = ...,
    probe_key = ...,
}
```

The coder does not recompute conversions. It evaluates operands once into
ordered temporaries, applies the trait's casts/decays, and emits the recorded C
operator (`~=` becomes `!=`; binary Titan `~` becomes `^`). This branch runs
before `intop`, Lua floor division/modulo, normalized shifts, `pow`, numeric
comparison helpers, and divide-by-zero guards.

“C behavior” here includes ordinary integer promotion and usual-arithmetic
integer conversion: signed/unsigned integer results retain C semantics rather
than becoming Titan boundary checks. A trait that converts an integer operand
to a floating type is different because an out-of-range C cast would not be a
sound boundary. The coder uses the shared target-profile numeric predicate
and performs that cast only after containment is proved or checked.

Unsupported C combinations stop with C-specific diagnostics rather than
falling into Titan lowering. Bit-field operands are rejected before promotion;
an explicit cast to an ordinary integer removes the width-dependent bit-field
category.

Pointer subtraction converts the C result to Titan `integer`. Unrelated object
pointers share a qualification-union `void *` common type for equality only;
ordering requires qualification-compatible object-pointer types, while
subtraction and pointer arithmetic additionally require complete non-void
pointees.

A trait's `result` is the type an ordinary function sees. The checker records
the target profile's authoritative `ptrdiff_t` type on the subtraction trait
as `result_source`, and in an ordinary function the coder feeds that exact
source through the shared checked numeric conversion to `lua_Integer`. In a
[foreign body](foreign-functions.md#one-checker-a-restricted-context)
`finish_c_operator` gives the node the operator's C99 result type instead:
the trait's `result_source` for a pointer difference, and the target's `int`
(`foreign_c_int_type`) for a relational or equality operator, whose `result`
is `boolean`. The raw-C lowering emits the C operator as it is.

## Preprocessor raw arguments

The hand-written preprocessor maintains raw and prescanned macro arguments
independently:

* ordinary parameter occurrences use a separately expanded copy;
* `#` and `##` use raw preprocessing tokens;
* empty paste operands become placemarkers;
* paste is validated as exactly one preprocessing token and rescanned.

Per-token side metadata records whether real whitespace preceded the token and
its raw spelling. Stringification trims the argument edges, inserts one space
only where whitespace/comments existed, retains adjacency, preserves digraph
spellings, and escapes backslashes/quotes. Macro substitution propagates that
metadata, including through a generated nested call. Deleting an empty macro
preserves whitespace before the invocation but not whitespace consumed inside
an empty function-like call.

The C99 preprocessing grammar canonicalizes digraphs as one token; the raw
spelling lives only in the side metadata, so a digraph is never duplicated as
raw and canonical tokens.

## Typed object macros and field projections

`cdefines.lua` classifies supported object-like macros after recursively
expanding their replacement tokens in the importing header's preprocessor
context. The existing integer-constant path remains target-profile aware, and
the bounded best-effort expression path retains typed dereferenced accessors
such as `errno`'s `*accessor()` expansion. A second path accepts a fully
expanded replacement whose outer expression is a C cast to a supported scalar
type: integer, floating, object pointer, or function pointer. The cast target
goes through the ordinary C-type converter and becomes the foreign member's
static type.

The expansion is evidence for typing only. The member retains its public macro
name, and `codeforeignvar` emits that spelling rather than copying the expanded
tokens. The generated compiler therefore performs the authoritative expansion
under the translation unit's real header state.

An object-like macro whose fully expanded replacement is a bare identifier
aliases the parsed declaration it names. Parentheses are removed by the C
expression grammar, so `name`, `(name)`, and `((name))` take the same path in
`cdefines.register_define`, after the cast and dotted-path forms:

* **Self-reference.** When the identifier is the macro's own name, as in
  `wasi-libc` / musl's `extern FILE *const stdout; #define stdout (stdout)` or
  glibc's bare `#define stdout stdout`, the existing declaration is kept as it
  is, with no copy and no second ordered `TypeList` entry.
* **Alias.** Otherwise the macro gets a shallow copy of the target
  declaration with only its public name changed, the convention already used
  for ordinary function aliases. Token types, pointer qualifiers, declarator
  base and operators, array bounds, callback signatures, parameter names, and
  declaration provenance are preserved, and nested declaration data stays
  shared read-only. Ordinary objects (table-valued types), functions, and
  callback objects (`functionptr`) all qualify; there is no stream-name
  special case.
* **Expression leaves.** In the best-effort expression typer, an identifier
  that names a declared object supplies that declaration's type; an unknown
  identifier supplies no type rather than a fictitious `int`, so an
  unsupported expression cannot overwrite a known pointer declaration. A
  derived pointee type is a fresh array; shared declaration tokens are never
  mutated.

A bare identifier with no visible declaration publishes nothing, so a
renaming macro visible while unrelated headers are processed waits for the
import that declares its target. The existing typedef-shadowing and
macro-only-type-alias rules and the provisional enum-alias handling are
unchanged, and arbitrary expressions and function-like macros remain
unsupported. `c-parser/cdefines.lua` belongs to the compiler inventory, so the
change of inference invalidates compiler and worker certificates through the
existing inventory rule; C-probe results stay keyed by their exact source, and
generated FFI headers and nominal C identities are unaffected.

Identifier aliases do not extend call-expression macro support. UCRT's
`#define stdout (__acrt_iob_func(1))` gets the accessor's pointer return type at
raw extraction, but its replacement contains an integer literal, so finalization
sends it through the target integer-constant evaluator. The evaluator rejects
the call, and no foreign member is published. A supported call replacement
without integer literals keeps its best-effort return type. An indexed-call
replacement such as `(&__iob_func()[1])` is outside the best-effort expression
typer and publishes nothing. The declared accessor functions remain ordinary
callable foreign members; direct calls do not pass through macro constant
evaluation.

A separate macro path in `c-parser/cdefines.lua` and `titan-compiler/foreigntypes.lua`
recognizes C99 compound-literal object macros (`#define RED ((Color){ 230, 41, 55, 255 })`,
parsed as `op = "litstruct"`). Both the initializer and the converted type must
qualify: `cdefines.lua` requires side-effect-free, object-free constant
initializers (excluding string literals, non-arithmetic casts, and unsupported
`sizeof` forms), and `foreigntypes.lua` requires a complete, recursively
pointer-free C struct or union with no flexible array member (rejecting root
scalars/arrays and incomplete, pointer-containing, or FAM shapes). Accepted
macros become read-only aggregate rvalues (`_macro_aggregate = true`).
Initializer-intake rejection reasons are stored in the raw extracted header
graph (`_macro_aggregate_rejection`), and `foreigncache.lua` persists both
intake and converted-type rejection reasons in `macro_aggregate_rejections`
(`C_HEADER_CACHE_VERSION = 9` / `ffi-conversion-v9`), so warm restored caches
emit identical diagnostics to cold runs without retaining
`foreign_macro_definitions`.

A separate object-macro form contains only a dotted identifier replacement,
such as `implementation.member`. `cdefines.classify_expanded_field_macro`
classifies every final object macro after the combined module header has been
preprocessed and stores the result in `TypeList.field_macro_classes`. Field lookup uses the
saved pure path or unsupported marker and expanded spelling. A later header
redefinition or `#undef` has already affected this final classification, so it
cannot leave a stale projection at an earlier initializer. Empty object macros
remain terminal unsupported tokens; function-like and undefined macros leave
ordinary field lookup available. No raw macro environment is needed at lookup.

When the final expansion is a pure dotted path, the checker resolves it against
the expression's actual aggregate type before physical field lookup, matching
C preprocessing precedence. The result keeps the projected physical field's
type and lvalue/mutation properties, but the coder emits the public source
spelling so the host header performs the same projection. An active
object-like macro with any unsupported final expansion is terminal; falling
back to a physical same-named field would disagree with generated C. Existing
contextual address coercion remains limited to eligible locals and does not
acquire a special subobject exception.

Field projection deliberately stops at pure identifier paths: calls, indexing,
operators, casts, and other replacement forms do not become projected fields.
That does not categorically reject every call-containing value macro: the
existing typed dereferenced-accessor form remains supported. Function-like
macros remain unavailable, while other object-like forms beyond recognized
existing integer/accessor expressions, fully expanded outer casts to supported
scalar types, bare declared identifiers, and pure dotted projections are not
generally supported. Macro
classification uses the same final macro environment as combined declaration
extraction. A header may establish macro state used by a later directive, and a
later definition, redefinition, or undefinition controls the final supported
macro binding throughout the module.


## C struct literals

`foreign T { field = expr, ... }` (`Ast.ExpForeignLiteral`) constructs a
by-value C struct or union in both ordinary Titan code and restricted
`foreign function` bodies (named `field = expr` entries separated by `,` or `;`
with an optional trailing separator; no written dotted designators).
`titan-compiler/checker/c_literals.lua` and
`titan-compiler/coder/c_literals.lua` own checking, C rvalue lifetime rules,
and lowering:

* **Eligibility, field resolution, and conflict checking.** `T` must be a
  visible, complete C struct or union with no flexible array member, and
  initializing an array-typed field directly is rejected. Each written field
  resolves through the same lookup as `o.f` (including active dotted
  field-macro projections and flattened anonymous structs/unions).
  `checker._c_literal_slot_path` builds the physical slot path from `T` to the
  member, retaining both named hops (`_macro_projection`) and anonymous hops
  (`field.anon_path`) tagged with `owner_union`. `checker._c_literal_conflict`
  (shared with `checker/completion.lua`) rejects duplicate members, overlapping
  prefix paths, and multiple initializers selecting members of the same C union.
* **Evaluation order and `const` members.** `coder._code_c_literal` (and
  `coder._foreign_raw_c_literal` in `foreign function` bodies) evaluates each
  field expression once in written order into a typed temporary before building
  the aggregate with one C99 designated initializer (`{0}` when empty).
  Designators emit the public member spelling (`"." .. cfield.name`) rather
  than the pre-expanded physical path so self-ending field macros expand once
  during C preprocessing. Because every aggregate temporary and local is
  declared with its initializer, structs with `const` members initialize cleanly.
* **The C rvalue category.** `checker._c_rvalue_origin` tracks temporary C
  aggregates—struct literals (`kind = "literal"`), compound-literal macro
  constants (`kind = "macro"`), and by-value C call results—through member,
  element, and identity-cast projections. A pointer value *loaded out of* a
  field of a temporary stops the walk because it points to independently lived
  storage, whereas an interior address (embedded field or fixed-array element)
  keeps the temporary origin. `check_c_assignment_storage` rejects direct
  mutation of a literal or compound-literal macro, and
  `checker._reject_c_rvalue_address` rejects retaining the address of a
  temporary (including through `Option` pointers, explicit casts, and
  probe-backed pointer reinterpretations) everywhere except a `const`-pointee
  non-storing call argument or equality operand (`call_scoped = true`), where
  the temporary remains live until the call returns.

## Enum carrier selection

One compiler query selects a carrier for an exact enum use surface. The checker
first filters the eleven ordinary C integer candidates by complete-range
containment in the target `lua_Integer`. The query declares that exact enum
object once and applies `__builtin_types_compatible_p` to its pointer type and
each eligible primitive pointer type, preserving pointee qualification.

The query emits a used, byte-aligned 12-byte constant payload in `.titan.cprobe`
(ELF/COFF) or `__DATA,__titancprobe` (Mach-O): the eight magic bytes
`TITENUM\0`, version 1, payload length 12, match count, and carrier identifier
sum (`render_enum_selection_source` and `decode_enum_selection_object` in
`cprobe.lua`). This is an object-producing
compile; it does not link or execute target code. The shared bounded object
reader locates one initialized, uncompressed, relocation-free section and
rejects objects larger than 16 MiB before reading them. Invalid or missing
payloads are retryable infrastructure failures and are not cached. Clang marks
only this inert serialized array `no_sanitize("address")` to prevent ASan global
redzones from changing its exact size; runtime instrumentation remains enabled.

Exactly one match selects its carrier. Zero and multiple matches are valid
completed query answers and yield the checker's unsupported/ambiguous carrier
diagnostic. Cache answers are checked against the exact eligible candidate set
before reuse. Stable IDs are `char`, `signed char`, `unsigned char`, `short`,
`unsigned short`, `int`, `unsigned int`, `long`, `unsigned long`, `long long`,
and `unsigned long long`, numbered 1 through 11. Independent enumerator value
range validation remains unchanged; `__int128` is not a candidate.

## Ownership map

| Module | Owns |
| --- | --- |
| `c-parser/cpp.lua` | preprocessing, raw/prescanned macro forms, captured compiler execution |
| `c-parser/c99.lua` | preprocessing-token and C99 declaration grammar |
| `c-parser/ctypes.lua` | `TypeList`, file/prototype tag metadata and scopes |
| `c-parser/cdefines.lua` | target-neutral object-macro expression/cast metadata, identifier-macro declaration aliases, and extracted classification of final field macros |
| `titan-compiler/cdefinitioncache.lua` | closed header/FFI declaration projection and reconstruction without parser/CPP state |
| `titan-compiler/foreigntypes.lua` | ordered canonical C-type conversion, tag binding, target-profile macro-expression finalization, and macro cast-target conversion |
| `titan-compiler/cdeclarator.lua` | exact C declarations/type names/parameter adjustment |
| `titan-compiler/ffiheaders.lua` | deterministic module `.ffi.h` descriptors and physical checking trees |
| `titan-compiler/cpreamble.lua` | fixed generated/probe prefix around the module C environment |
| `titan-compiler/csemantics.lua` | target profile interpretation, C categories/promotions/result types |
| `titan-compiler/cprobe.lua` | session/workspace/header contexts, baselines, candidate probes and caches |
| `titan-compiler/checker/` (`c_types.lua`, `c_literals.lua`, `type_syntax.lua`, `variables.lua`, `expressions.lua`) | source eligibility, contextual adjustments, C struct literals and rvalue lifetimes, value-checked C integer constants, allocation plans, lazy macro-field projection, traits, completeness and mutation analysis |
| `titan-compiler/coder/` (`calls.lua`, `c_literals.lua`, `expressions.lua`, `statements.lua`, `flow.lua`, `numerics.lua`) | ordered lowering, C99 designated initializers, public macro spelling, automatic storage, and volatile aggregate spills |

## Tests

Pure ownership lives in `spec/cpp_spec.lua`, `spec/ctypes_spec.lua`,
`spec/cdeclarator_spec.lua`, `spec/csemantics_spec.lua`,
`spec/cprobe_spec.lua`, and the existing `cdriver`/`foreigntypes`/`symtab`
specs. Checker-only behavior is split into topical C FFI tag, target-profile,
pointer-conversion, stack-object, and operator specs. Coder specs compile and
execute exact declarators, automatic storage, longjmp spills, pointer casts,
typed object macros, macro-projected field lvalues, and C operator results.

Real-header/tag and libuv-shaped conversions remain compiler tests rather than
stdlib integration tests. Libuv/process/DNS behavior stays under
`spec/stdlib/` without LuaCov.

Identifier-macro aliases are covered at each layer: `spec/cdefines_spec.lua`
checks exact declaration identity and metadata for pointer, array, callback,
and function aliases in bare and parenthesized forms; `spec/cdriver_spec.lua`
preprocesses a real `FILE *const` self-reference and transitive aliases and
restores them from a persisted extracted graph; `spec/coder/c_ffi_spec.lua`
compiles and runs modules that read stream, array, function, and callback
aliases and calls `fwrite` with the host's `stdout` and `stderr`; and
`spec/coder/browser_toolchain_spec.lua` compiles `fwrite` to `ffi.stdout` and
`ffi.stderr` with the real `wasi-sdk` headers.
