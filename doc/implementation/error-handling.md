# Error handling implementation

This chapter covers two related pieces of the implementation:

* unified Titan/Lua tracebacks, captured on the error path; and
* `raise`/`catch` and the internal `finally` that `defer` lowers to.

The surface language is documented in
[Errors and Resource Cleanup](../language/error-handling.md). This chapter is the canonical home for the trace
model, the error handler, trace pinning, the inline protected boundary, pending
`finally` actions, and scalar recovery storage across `setjmp`. The code lives
in `titan-runtime/titan.c` (`errorhandler` and the trace builder),
`titan-compiler/parser.lua`, the checker, and `titan-compiler/coder/statements.lua`
and `coder/flow.lua`. The `defer`-specific parser lowering is in
[Defer](defer.md).

## Runtime trace model

Every Lua-callable Titan entry wrapper ensures `errorhandler`
(`titan-runtime/titan.c`) is active as `L->errfunc` for the duration of the
call, reusing an outer Titan handler when one is already installed
(`titan_errfunc_is_errorhandler` in `titan-compiler/cpreamble.lua`). When Lua
raises an error, `luaG_errormsg` invokes that handler before the longjmp reaches
either a Lua `pcall` or Titan's inline protected boundary.

The handler stores the raw rendered traceback in
`registry[TITAN_BACKTRACE_KEY]`: frame lines only, with no error message, no
`stack traceback:` header, and no presentation tabs. The error value itself is
not wrapped. After the handler returns, Lua 5.5's `luaG_errormsg` replaces a nil
error object with `"<no error object>"` before throwing. Lua `pcall`, Titan's
catch-local `error`, and any re-raise observe that value; other values,
including false, remain unchanged.

Generated checked failures (`codethrow`, `titan-compiler/coder/values.lua`)
call `luaL_error` at the original Titan source line and then emit `abort()`.
Lua's public declaration returns `int`, so the C99 fallback makes the branch
terminal for the native compiler even without a nonreturning attribute. Lua
always raises first; the fallback is unreachable in normal execution. It
prevents optimized Option forces from retaining an impossible fallthrough with a
zero-initialized nominal result.

### Trace pinning

The registry also contains `TITAN_TRACE_PINNED`, a boolean pin flag. The
handler's rule is:

* if the pin is set, clear the pin and keep the existing traceback;
* otherwise, regenerate the traceback from the current stack.

This prevents stale-trace reuse while still letting an error keep a trace
captured elsewhere. Generated code has one owner of that protocol,
`raise_with_trace` (`titan-compiler/coder/statements.lua`): it copies the trace
string and the error value into C, writes the trace to `TITAN_BACKTRACE_KEY`,
sets the pin, places the error in the single top slot required by Lua's error
ABI, and calls `lua_error`. The handler sees the pin and preserves the given
trace. Three lowerings end there:

* a bare `raise` in a catch passes the catch-local `error` and `traceback`, so
  the original deep trace survives the shallower re-raise site;
* `raise <exp>, <trace>` passes its two operands. `coderaise` stores the error
  value in a traced slot before it evaluates the trace expression, which can
  clear the value's home and collect, and stores the trace in a traced slot
  too, because the registry write can allocate;
* a finally's pending raise passes the error and trace it saved before the
  cleanup ran ([pending actions](#pending-actions-for-finally)).

A fresh `raise <exp>` leaves the pin clear, so the handler captures a new trace
at the new raise site. No `.titan` source writes either registry key: a module
that carries an error and its trace across a boundary (`coroutine`,
`async.Error:raise`, `uv`'s loop rethrow, `thread.Error:raise`) uses
`raise <exp>, <trace>`.

When a boundary catches an error for a `catch` or `finally`, it snapshots the
trace into a reserved stack slot and then clears both the trace slot and the
pin. A fully handled catch therefore leaves `titan.backtrace()` as `nil`; the
handled trace is available only through the catch-local `traceback`.

Recovery must not allocate, because an allocation failure there would raise a
secondary `LUA_ERRMEM` that skips `catch` or `finally` cleanup. Snapshot and
clear therefore access `G(L)->l_registry` through Lua's internal table machinery
(`titan_registry_get_string` and `titan_registry_set_string`), without the Lua
stack, `L->top` changes, or string interning. The keys `TITAN_BACKTRACE_KEY` and
`TITAN_TRACE_PINNED` and the empty-trace fallback `""` are pre-interned
`TString`s held in compiler-private module user values. `recovery_string`
(`coder/statements.lua`) requests a slot only when generated recovery or
re-raise code needs it, and `coder.generate` (`coder/generate.lua`) fills each
one with a back barrier during module initialization, before dependencies are
initialized or any generated code runs; see
[user-value allocation](codegen-overview.md#user-value-allocation) for the slot
order. `luaH_getstr`, the rooted `""` fallback, and short-string `nil` clears in
`luaH_psetshortstr`/`luaH_finishset` never allocate, even after an emergency
collection has swept dead nil-valued registry keys. The lookup tag is checked
before its result: an absent trace (such as `LUA_ERRMEM` raised directly by
`luaD_throw` without calling `L->errfunc`) falls back to the rooted empty
string. A non-nil re-raise insertion can still grow the registry hash when no
free node exists, but only after the enclosing cleanup has already run.
Intervening Lua-frame `__close` handlers can allocate; `luaD_closeprotected`
runs them under its own protection.

Coroutines hand over one more trace, for uncaught errors in a dead coroutine,
through `titan.coroutine`'s module variable `pending_append_trace`, not through
the registry. The coroutine entry stages its own trace there; the
`resume`/`error` side then raises and catches the same payload to capture the
propagation trace in the caller, appends it to the staged trace, and raises
the original payload again with the combined string as its trace
(`raise error, inner .. "\n" .. traceback`). The final handler therefore
preserves the combined trace instead of only the shallow propagation site. The
code is in `titan/coroutine.titan` (see [Coroutines](coroutines.md)). The
non-raising `Coroutine:transfer` instead clears the slot and returns the staged
trace as an ordinary string; the async driver appends its own propagation trace
only for a Task failure that it reports
([coroutine entry](coroutines.md#entry-function)).

### libbacktrace and frame merging

The trace is a single innermost-to-outer stack built from two sources:

* Lua `CallInfo` frames, read with `lua_getstack`/`lua_getinfo`, provide the
  Lua-level activations, including pure Lua functions and genuine Lua C
  functions such as `pcall` (shown as `[C]` from `ar.short_src`).
* libbacktrace provides native frames from compiled Titan code, including
  native-to-native calls that have no Lua `CallInfo` of their own.

Generated Lua entry wrappers contain `titanentry` in their C symbol name. Those
wrapper frames are sentinels, not user-visible frames. The native side drains a
run of Titan frames until the next entry-wrapper sentinel, emitting only the
native Titan function frames and using the sentinel to align that native run
with the corresponding Lua `CallInfo`.

The trace builder also identifies Titan entry-wrapper CallInfos by symbolizing
their `lua_CFunction` pointer and looking for the same `titanentry` tag. Those
CallInfos are hidden; genuine Lua C functions are shown. This keeps
`Lua -> Titan -> Lua -> Titan` chains interleaved in call order.

The native collector (`titan_bt_collect_cb`) keeps only frames whose debug
filename ends in `.titan` plus the entry-wrapper sentinels. It drops
`titan-runtime/*` frames, unsymbolized frames, and Lua core and standard-library
frames matched against a fixed list of Lua 5.5 source filenames
(`titan_is_lua_source`). Dropping the library files keeps a Lua C function such
as `pcall` from appearing twice, once as its `[C]` CallInfo and once as a native
frame. Source filenames accept both Windows path separators.

Alignment is greedy: at each C-level CallInfo the next sentinel-terminated
native Titan run is drained. Strictly alternating Lua/Titan chains align
exactly. In a `Titan -> Lua C function (e.g. pcall) -> Titan` chain an inner
native run can be spliced one C frame early, but no Lua or Titan frame is
dropped.

On macOS libbacktrace needs the `.dSYM` bundle that `driver.lua`
`run_dsymutil` produces after each final link; without it native Titan frames
are unsymbolized and dropped. With `TITAN_NO_LIBBACKTRACE` defined (for example
on musl/Alpine), `errorhandler` falls back to raw Lua traceback lines plus raw
`execinfo` C frames.

#### Trace backends

`titan.c` selects one trace backend at compile time; there is no vtable,
dynamic dispatch, or heap capture:

| Backend | Selected when | Shape |
| --- | --- | --- |
| libbacktrace | the default (`TITAN_HAVE_LIBBACKTRACE`) | the merged trace above |
| fallback | `TITAN_NO_LIBBACKTRACE` is defined | raw Lua lines, then raw native frames |
| browser | `TITAN_TARGET_BROWSER` is defined | the merged trace via `Error.stack` capture, trace-table symbolization, and registered entry wrappers |

The browser define takes precedence: the browser backend is selected by the
target define, never by `TITAN_NO_LIBBACKTRACE`, and needs neither
`backtrace.h` nor `execinfo.h`.

The merged backends implement a narrow private interface under the shared
merge (`titan_push_unified_trace` and `titan_drain_native_run`):

```c
typedef ... TitanTraceStorage;
typedef ... TitanTraceParent;
static size_t titan_trace_capture(lua_State *L, TitanTraceStorage *storage);
static int titan_trace_frame_is_entry(const TitanTraceStorage *storage, size_t i);
static int titan_trace_format_frame(lua_State *L,
    const TitanTraceStorage *storage, size_t i, TitanTraceParent *parent,
    char *out, size_t size);
static int titan_trace_cfunction_is_entry(lua_State *L, lua_CFunction fn);
void titan_invalidate_backtrace_state(lua_State *L);  /* exported */
```

* **libbacktrace.** `TitanTraceStorage` is the native frame stack, backed by
  the merge's on-stack `TITAN_MAX_NATIVE` (512) frame array. Capture calls
  `backtrace_full` with skip 1 at the historical call depth; frame and
  CallInfo entry tests symbolize for the `titanentry` tag; formatting
  produces the qualified Titan names; invalidation clears the registry-owned
  state, as described above.
* **Browser.** `TitanTraceStorage` is `{ int status; int truncated; }`, backed
  by the static image-local `titan_browser_trace_buffer` (6152 bytes) and
  `titan_browser_trace_in_use` guard in `titan.c`, so the merge puts no
  512 × 520-byte frame array on the browser or coroutine C stack. Capture
  invokes the synchronous JavaScript adapter to read and parse one
  `Error.stack` into compact 12-byte Wasm records and compacts them in place
  using the trace table, the `.titan` basename test, and
  `registry[TITAN_NAMES_KEY]`. `titan_trace_frame_is_entry` tests
  the compact record's `TITAN_BROWSER_TRACE_ENTRY` flag;
  `titan_trace_cfunction_is_entry` looks up the light C function in
  `registry[TITAN_ENTRIES_KEY]` without symbolizing a Wasm indirect
  function-table index as a code PC; `titan_trace_format_frame` resolves one
  record at a time into fixed caller buffers; and
  `titan_invalidate_backtrace_state` is a no-op because static browser images
  never `dlopen` providers.

The fallback stays outside this interface so that its raw capture keeps its
exact call depth: `errorhandler` itself calls `backtrace` (POSIX, then
`backtrace_symbols`) or `CaptureStackBackTrace(0, ...)` (Windows, rendered as
`[native address <pointer>]`) into its 255-entry `nbuf`, with the same
truncation. Both fallback branches root the `luaL_traceback` string on the
Lua stack below the `luaL_Buffer` before initializing it, because appending a
long Lua trace can grow the buffer's box, which must stay the topmost stack
value. The stored value is the Lua trace lines (header removed, presentation
tabs stripped) followed by the native frames.

Pinning and clearing, `TITAN_BACKTRACE_KEY`, bare rethrow, fresh raise,
coroutine trace append, and the standalone report format are the same for
every backend; only the frames differ.

#### Browser trace backend

The browser backend (`titan-runtime/titan.c`, private header
`titan-runtime/browser/titan-browser-trace.h`, and the trace subsystem inside
`titan-runtime/browser/titan-wasm-factory.mjs`) gives browser builds the same
unified trace merge as `libbacktrace` while keeping the native preprocessor
branches and call depths unchanged.

**Fixed C/JS adapter interface.** The runtime communicates with
`titan-wasm-factory.mjs` (`createTrace`) through two synchronous `env` imports
declared with `TITAN_WASM_IMPORT` and a fixed Wasm32 memory layout
(`titan-browser-trace.h`, private to `titan-runtime/` and not an installed FFI
header):

```c
#define TITAN_BROWSER_TRACE_CAPACITY 512u
#define TITAN_BROWSER_TRACE_HEADROOM 128u
#define TITAN_BROWSER_TRACE_FILE_BYTES 256u
#define TITAN_BROWSER_TRACE_SYMBOL_BYTES 256u
#define TITAN_BROWSER_TRACE_TRUNCATED 1u
#define TITAN_BROWSER_TRACE_HAS_PC 1u
#define TITAN_BROWSER_TRACE_HAS_FUNCTION_INDEX 2u
#define TITAN_BROWSER_TRACE_ENTRY 4u

/* Three uint32 words, little-endian Wasm memory, stride 12 bytes. */
typedef struct {
    uint32_t pc;             /* absolute module byte offset, or 0 */
    uint32_t function_index; /* module function index */
    uint32_t flags;
} TitanBrowserTraceRecord;

typedef struct {
    uint32_t count;          /* raw Wasm records, <= capacity */
    uint32_t flags;          /* bit 0: capture truncated */
    TitanBrowserTraceRecord records[TITAN_BROWSER_TRACE_CAPACITY];
} TitanBrowserTraceBuffer;

int titan_browser_trace_capture(TitanBrowserTraceBuffer *out, uint32_t capacity);
int titan_browser_trace_symbolize(const TitanBrowserTraceRecord *record,
    char *base, uint32_t base_bytes, char *symbol, uint32_t symbol_bytes,
    uint32_t *line);
```

* `titan_browser_trace_capture` (import signature `iii`) initializes `count`
  and `flags` before any work and returns `0` (`OK`), `1` (`TABLE_UNAVAILABLE`),
  or `2` (`CAPTURE_FAILED`). Status 1 preserves the raw records. The synchronous
  Lua merger emits the unavailable marker, while a retained record can be
  symbolized after the index arrives. A trace already rendered is immutable.
  Status 2 clears `count`; no JavaScript exception escapes into the Lua error
  handler. Header `flags` bit 0 is `TRUNCATED`; all
  other header bits are zero. Each written record represents one WebAssembly
  activation on the current synchronous stack, innermost to outermost, with
  record `flags` bit 0 (`HAS_PC`) and bit 1 (`HAS_FUNCTION_INDEX`) set
  independently; JavaScript frames are never written to `records`.
* `titan_browser_trace_symbolize` (import signature `iiiiiii`) writes
  NUL-terminated UTF-8 strings into the caller-provided `base` and `symbol`
  buffers (truncating cleanly on UTF-8 codepoint boundaries) and sets `*line =
  0` before work. It returns `0` (`UNKNOWN`), `1` (`RESOLVED`, a validated
  in-function mapped location with `*line > 0`), or `2`
  (`SYMBOLIZATION_FAILED`). `UNKNOWN` may still supply a verified function
  symbol and declaring `.titan` basename with `*line = 0` (for example on
  WebKit, where frames carry a function index without a PC, or for an unmapped
  instruction inside a known Titan function). It never calls `malloc` in Wasm
  memory and never replaces the active Lua error.

The adapter parses `Error.stack` directly without allocating in Wasm memory or
relying on any toolchain-specific stack helper or source-map loader.

**Off-stack storage, reentrancy guard, and protected merge.** Each Wasm
instance is single-threaded and owns one static `TitanBrowserTraceBuffer`
(`titan_browser_trace_buffer`, 6152 bytes), one static in-use flag
(`titan_browser_trace_in_use`), and fixed per-frame formatting buffers.
`errorhandler` checks `titan_trace_pinned(L)` before acquiring the buffer. If a
genuine nested trace attempt occurs while `titan_browser_trace_in_use` is
already held (for example across multiple Lua states in the same Wasm instance
or during a custom error path), it passes `capture_status = 2` to the merge and
neither touches `titan_browser_trace_buffer` nor releases the outer attempt's
guard; instead it takes the bounded Lua-only capture-failed fallback. Browser
trace generation (`titan_browser_trace_generate`: `luaL_Buffer` initialization,
`titan_push_unified_trace`, and `registry[TITAN_BACKTRACE_KEY]` publication)
runs inside `luaD_rawrunprotected`: on every return status the outer frame
releases `titan_browser_trace_in_use` (when `!nested`), restores `L->ci`,
`L->allowhook`, and `L->errfunc` following the `titan_unwind_clear_trace`
pattern, and rethrows any non-OK status (such as `LUA_ERRMEM` raised while
growing `luaL_Buffer`) with `luaD_throw`, preserving the native OOM outcome and
leaving the buffer ready for the next capture. While
JavaScript `Error` construction and stack-string parsing allocate in the
JavaScript heap and growing `luaL_Buffer` during the merge uses Lua's protected
allocator, C capture and per-frame symbolization write into preallocated scratch
storage and never call `malloc`.

**Synchronous capture transaction and descriptor preservation.** Capture
executes as one synchronous JavaScript transaction in `titan-wasm-factory.mjs`
(`createTrace`):

1. Read the own property descriptors of `Error.stackTraceLimit` and
   `Error.prepareStackTrace` with `Object.getOwnPropertyDescriptor`, recording
   when either property is absent. Never read either property through ordinary
   property access and never invoke a getter or setter.
2. Validate that the caller-supplied `capacity` (owned by the C header's
   `TITAN_BROWSER_TRACE_CAPACITY = 512`) is a positive `uint32_t` whose `8 +
   12 * capacity` bytes fit in the current Wasm heap, and configure
   `Error.stackTraceLimit` to at least `capacity + 128` (`640`, leaving `128`
   frames of JS headroom) via `Object.defineProperty`, keeping a larger
   existing finite numeric data-property value. A configurable descriptor
   (including an accessor) is replaced without invoking it; a
   non-configurable, writable data property has only its `value` updated;
   otherwise the descriptor is left untouched and capture runs under the
   engine's current limit.
3. Check `Error.prepareStackTrace`. If it is an accessor (even configurable) or
   a non-configurable, non-writable data property whose value is not
   `undefined`, reading `.stack` could execute host code: abort immediately
   with `CAPTURE_FAILED` without constructing or reading an `Error.stack`.
   Otherwise mask it via `Object.defineProperty` with a safe data descriptor
   whose value is `undefined`, without altering non-configurable attributes.
4. Construct one `new Error()` and read its `.stack` string once.
5. In `finally`, restore both original own descriptors independently with
   `Object.defineProperty`, or `delete` properties that were originally absent.
   Any restoration failure is recorded as `CAPTURE_FAILED` and never thrown.

**Engine stack formats, depth ceilings, and truncation.** The line parser
accepts the WebAssembly frame spellings established by the six-engine survey
([Browser target: stack survey](browser-target.md#webassembly-stack-survey)):

```text
V8 named:       at name (wasm://wasm/IMAGE:wasm-function[N]:0xPC)
V8 stripped:    at http://HOST/IMAGE.wasm:wasm-function[N]:0xPC
SpiderMonkey:   [name]@http://HOST/IMAGE.wasm:wasm-function[N]:0xPC
JSC named:      name@IMAGE.wasm:wasm-function[N]
JSC cold/none:  N@wasm-function[N]
```

The display prefix before `(` or `@` is never trusted for symbolization; the
parser extracts the bracketed decimal function index `N` (never treating JSC's
leading decimal number before `@` as a line) and, on V8 and SpiderMonkey, the
hexadecimal module-relative byte offset `0xPC`. SpiderMonkey may append saved
asynchronous ancestry after a JavaScript frame prefixed by an async cause and
`*`, such as `async*`, `promise callback*`, `VoidFunction*`, or
`setTimeout handler*`. The parser stops before that boundary, excluding both
the saved JavaScript and Wasm frames from capture. It recognizes Wasm frames
first, so an asterisk in an image name is not a boundary; asterisk-bearing URLs
are not cause prefixes either. Parent coroutine traces come exclusively from
the coroutine trace handoff (`pending_append_trace` in `titan.coroutine`).

Header flag `TRUNCATED` is set when more Wasm frames exist beyond `capacity`,
when the synchronous stack reaches the effective `stackTraceLimit` (counting
`at ` frame lines on V8-shaped stacks — so V8's `Error` title line never counts
even when its message contains `@` — and `@`-containing frame lines on
SpiderMonkey/JSC stacks, which have no title line and may include location-free
builtin frames such as `forEach@[native code]`, while excluding SpiderMonkey's
saved asynchronous ancestry), or when Firefox's engine ceiling is reached:

* **V8 (Node, Chromium, Chrome)** honors `Object.defineProperty` on
  `Error.stackTraceLimit` up to the 512-record capacity.
* **SpiderMonkey (Firefox)** enforces a 128-frame synchronous capture ceiling
  regardless of `Error.stackTraceLimit`; captures reaching that ceiling set
  `TRUNCATED`.
* **JavaScriptCore (Playwright WebKit and Safari)** uses the same 512-record
  capacity and effective host limit. Current WebKit captures exceed the
  100-frame ceiling of older surveyed releases; that historical ceiling is not
  inferred from the no-PC frame format. An absent `Error.stackTraceLimit` is
  temporarily installed for capture and removed again on restoration, just as
  on other engines. Any non-string or unreadable `.stack` still follows the
  `CAPTURE_FAILED` path; the engine name alone does not imply capture failure.

When the C merge falls back to Lua-only `CallInfo` enumeration (`st.status !=
0`, under `TABLE_UNAVAILABLE` or `CAPTURE_FAILED`), browser enumeration in
`titan_push_unified_trace` is bounded at `TITAN_BROWSER_TRACE_CAPACITY` (512)
`CallInfo` frames and sets `st.truncated = 1` if cut short.

**Eager trace loader and lookup validation.** During module startup,
`titan-wasm-factory.mjs` (`instantiate`) fetches `<stem>.wasm` and
`<stem>.wasm.trace.gz` concurrently through `owner.options.locateFile(name,
owner.image.directory)` (`fetch(path, {credentials: 'same-origin'})` in
browsers, or `fs.promises.readFile` via `process.getBuiltinModule('node:fs')`
for local paths and `file:` URLs in Node; if `locateFile` throws while
resolving the trace file, the error degrades the trace rather than failing
initialization). The runtime reads the
[trace table](browser-target.md#the-trace-table) that the compiler derived from
the post-`wasm-opt` DWARF `.debug_line` section and never reads `.wasm.map`.
The [background loader](browser-target.md#eager-trace-loader-and-trace-metadata)
inflates gzip bytes once, skips inflation for already-decoded bytes, and
calls `readTable` to check the header. The reader compares the table's
identity against the instantiated Wasm export
`readCString(exports.titan_browser_trace_identity())`, bounds every count,
body, row offset, basename index, and string offset, requires rows to ascend
and every `.titan` row to name a line. The table status on `context.trace`
changes from `loading` to `ready` or `degraded`. Only `requireTrace: true`
gates initialization on that result. A degraded load logs one warning prefixed with
`Titan browser trace: ` and never fetches or rereads on the error path.
The in-memory index keeps the table's bytes and its arrays in place: the
rows' `sources` (`Int16Array`, `-1` for a gap) and each defined body's
declaring basename index `first` (`Int16Array`), which is the body's first
`.titan` location:
[function-definition `#line` stamps](codegen-overview.md#mixed-source-line-attribution)
keep it from being a preceding contributor's trailing `#line`, and a C
source, such as runtime C that the optimizer inlined ahead of the first
statement, is never recorded. It decodes the delta arrays into absolute row
offsets `pcs` and 1-based `lines` and the bodies' half-open code ranges
`starts` and `ends` (all `Uint32Array`), decodes the basenames once, and
decodes a function name from the table's string bytes only when a frame needs
it. A line lookup (`lookup`) succeeds (`RESOLVED`, `line > 0`) only when:

1. `pc` lies within `[start, end)` of a defined function body `j`;
2. if `HAS_FUNCTION_INDEX` is set, `function_index` equals `imports + j`; and
3. the greatest row with `offset <= pc` lies inside `[start, end)` and names a
   `.titan` source rather than a gap.

Unlike naive source-map offset lookup that extends a preceding segment across
function boundaries and unmapped gaps, this check never attributes an unmapped
wrapper or a no-debug Lua C function to an adjacent Titan function's lines, and
never invents a line from a function index alone. If PC validation fails,
symbolization still retains a verified function name and declaring basename
with `line = 0` (`UNKNOWN`). A PC in C that was inlined into a Titan function
fails condition 3, so its frame has the declaring basename and no line, and no
frame names a C file (titan#382). Titan code inlined from another `.titan` file
keeps its own file and line.

**Per-frame classification, entry registration (`TITAN_ENTRIES_KEY`), and
rendering.** After `titan_browser_trace_capture` returns, `titan_trace_capture`
compacts the raw records in place. It keeps a record in three cases, tested in
this order, so that an entry sentinel or a registered Titan symbol is kept
whatever its location:

* **Entry sentinel:** the resolved C symbol contains `titanentry`
  (`TITAN_ENTRY_TAG`). The record is kept with `TITAN_BROWSER_TRACE_ENTRY` set,
  even when it has no mapped source line.
* **Registered Titan symbol:** the resolved C symbol is present in
  `registry[TITAN_NAMES_KEY]`.
* **Titan source frame:** a record whose resolved basename ends in `.titan`
  (covering `name.browser.titan` variants) is kept. The basename is the
  adapter's: that of the PC's `.titan` segment, or the body's declaring
  `.titan` file.
* **Dropped:** everything else, that is C and Lua functions and `dynCall_*`
  helpers that matched neither `titanentry` nor `TITAN_NAMES_KEY`. The adapter
  gives them no `.titan` basename, so the browser path needs no list of
  runtime or Lua source files; the native path, whose frames carry DWARF
  filenames, keeps that list (`titan_is_lua_source`). An unregistered C
  function is kept only if Titan code was inlined into it, in which case it is
  shown under that code's file. Arbitrary C symbols are not classified as
  Titan frames merely because their name contains `_titan`.

On native targets, `titan_cfunction_is_entry` symbolizes a `CallInfo`'s
`lua_CFunction` pointer through `libbacktrace`. In WebAssembly, a
`lua_CFunction` pointer is an index into the indirect function table (`__indirect_function_table`),
not a module code byte offset, and must never be cast to a PC or looked up in
the trace table. Instead, `titan.h` defines a browser-only registry key:

```c
#ifdef TITAN_TARGET_BROWSER
#define TITAN_ENTRIES_KEY "0c6fbc42-27b4-497f-a6f3-3c9e1f4d7b20"
#endif
```

For `--target browser`, each generated module's `_init` lazily creates
`registry[TITAN_ENTRIES_KEY]` (and publishes `registry[TITAN_NAMES_KEY]` at the
same early point, before dependency or user module initializers run) and
registers every actually emitted `titanentry` wrapper deduplicated by C symbol:

```c
lua_pushcfunction(L, WRAPPER_SYMBOL);
lua_pushboolean(L, 1);
lua_rawset(L, -3); /* entries[light C function] = true */
```

The coder records every generated `int(lua_State *)` Lua-callable `titanentry`
wrapper family (top-level `_titanentry_lua` and `_titanentry_strict`, nominal
statics `_titanentry_luastatic` and `_titanentry_strictstatic`, methods
`_titanentry_luamethod`, bound methods `_titanentry_boundlua` and
`_titanentry_boundstrict`, Interface wrappers `_titanentry_interfacelua`,
`_titanentry_interface_boundlua`, and `_titanentry_interface_boundstrict`,
lambda Lua and strict entries, and callable-adjustment strict adapters). The
tagged module initializer (`void(lua_State *, Udata *, CClosure *)`, called
directly while the `luaopen_*` `CallInfo` is active) is not a `lua_CFunction`
and is not registered in `registry[TITAN_ENTRIES_KEY]`: its native frame
remains an entry sentinel by its `titanentry` symbol name, and `luaopen_*`
remains a genuine C `CallInfo`, matching native classification. At trace time
`titan_trace_cfunction_is_entry` pushes `lua_tocfunction` as a light C function
and performs a non-allocating `lua_rawget` in `registry[TITAN_ENTRIES_KEY]`.
Compiled-module ABI versions remain unchanged.

During the merge, `titan_trace_format_frame` formats a resolved record (`line >
0`) as `<basename>:<line>: in <display name>` and an unlocated record (`line ==
0`, including all WebKit Titan frames) as `<basename>: in <display name>`,
calling `titan_qualified_name` to look up `<display name>` in the capturing
state's `registry[TITAN_NAMES_KEY]` and falling back to the raw C symbol (for
example, when a trace captured inside an independent auxiliary `lua_State` sees
outer physical stack frames from a parent runner module that was not
initialized in that auxiliary state) or `?` when no symbol or declaring
basename is known. When capture returned `TABLE_UNAVAILABLE` or
`CAPTURE_FAILED`, the trace emits one availability marker line —
`(native Titan frames unavailable: trace table not loaded)` or
`(native Titan frames unavailable: capture failed)` — and when `TRUNCATED` is
set (or bounded Lua-only fallback enumeration is cut short), it appends
`(...native frames truncated...)` once at the end of the trace.

#### Backtrace state invalidation

libbacktrace snapshots the process's loaded objects on its first symbol lookup,
so a newly mapped provider must invalidate it. Every generated module selects
`titan.o` from `libtitan.a` into its own image, so the cache cannot be a C
static: every runtime copy reads a registry-owned userdata at the versioned key
`TITAN_BT_SHARED_KEY` (disjoint from the legacy ABI-2 `TITAN_BT_STATE_KEY`
slot), whose payload points to a refcounted shared holder (`titan_bt_shared`).
Each registry userdata receives a fresh 1-entry metatable whose `__gc` is
`shared->cache_gc`, so both escaping native callbacks (`create_state` and
`cache_gc`) belong to the same owner image and no child ever inherits an
unpinned caller's metatable. Independent Lua states and OS worker threads
spawned via `lua.new()` inherit a reference to their parent's holder (through
`titan_backtrace_shared_handle` and `titan_backtrace_inherit`) only when that
owner image is OS-pinned (`GetModuleHandleExW(... | PIN)` on Windows; main
executable or `dlopen(..., RTLD_NOLOAD | RTLD_NODELETE)` on Unix, with link-map
base verification via `dlinfo` on Linux and `dladdr` + `dlopen(RTLD_NOLOAD)`
handle matching on macOS); unpinned transient holders never escape a state, and
`titan_state_closing` prevents acquiring new native holders once `lua_close`
begins. When `titan.lua` itself was loaded via Lua `_CLIBS` and creates a fresh
shared holder, pinning that `titan.lua` image makes it process-lifetime; all
other user/transient `_CLIBS` modules are never pinned and remain unloadable.
If promoting an already-warm local holder seeds any `TITAN_LIBS_KEY` handle not
yet recorded on that holder, promotion invalidates its snapshot once before
sharing it so unnotified permanent loads cannot be treated as already scanned.
Registry key strings are pre-pushed before borrowing any native holder so GC
reentry cannot free a borrowed holder, and `lua.new()` acquires the shared
handle immediately before the foreign child-open call. The final `lua_close`
frees the holder, its snapshot wrappers, and its permanent-image list cleanly.
Cold initialization pre-allocates the `titan_bt_snapshot` wrapper before
calling `create_state` (running `backtrace_create_state` and a warm
`backtrace_syminfo` under `init_lock`), embedding the snapshot's generation so
the lock-free fast path verifies `snap->generation == shared->generation` and
never consumes an already-invalidated snapshot or leaks an unpublished state on
OOM.

For bidirectional mixed-generation ABI-2 compatibility, each per-state
`titan_bt_cache` userdata has one uservalue slot (`uv[1]`) that strongly roots
the exact non-nil legacy value observed at `TITAN_BT_STATE_KEY` (preserving an
existing legacy userdata to avoid thrash, or arming `LUA_TBOOLEAN(true)` when
nil). Because `uv[1]` keeps any observed legacy userdata alive, an old ABI-2
opener clearing `TITAN_BT_STATE_KEY` to `nil`—even if an old ABI-2 trace then
refills it with a new userdata—is guaranteed to fail `lua_rawequal` against
`uv[1]`; the next v2 lookup or `lua.new()` inheritance detaches/replaces only
the stale v2 slot (preserving any fresh post-plugin legacy userdata) and
refreshes cleanly. Conversely, `titan_bt_invalidate_legacy_if_userdata` runs on
both permanent loads and family-known `titan_backtrace_on_open` calls (a zero-cost
no-op for all-v2 states where `TITAN_BT_STATE_KEY` is boolean `true`), turning a
matched legacy userdata into `true` + syncing `uv[1] = true` (invalidating the
per-state legacy cache after a sibling permanent load without dropping the warm
v2 family) or clearing a diverged legacy userdata to `nil` so both generations
refresh.

The cached snapshot is tracked and invalidated by actual OS image identity
(never by Lua's `":preload:"` marker):

* the run-time provider loader (`titan_path_open_global` in
  `titan-runtime/titan_path.c` and `titan_win_load_library` in
  `titan-runtime/titan_winloader.h`, shared by compiled imports' `loadlib` and
  the [Titan package searcher](driver.md#the-titan-package-searcher)) calls the
  inline `titan_bt_on_permanent_load` helper, which runs
  `titan_bt_invalidate_legacy_if_userdata`, records the permanent OS handle/base
  in the shared family, and bumps `generation` / clears `current` only when that
  image was not already known to the family (so fresh child states opening an
  already-loaded permanent provider do not discard a warm parent snapshot); and
* every generated `luaopen_*` (the postamble in `titan-compiler/coder/module.lua`)
  calls `titan_backtrace_on_open` with its own code address. Main-executable
  images, the holder's own image, and permanent providers already recorded in
  the family keep a valid shared holder warm after running
  `titan_bt_invalidate_legacy_if_userdata` (closing sibling permanent loads
  reopened via Lua's stock searcher); stale v2 caches fall through instead of
  returning warm; permanent providers recorded only in the state's
  `TITAN_LIBS_KEY` (such as loads from an older ABI-2 support module) record and
  refresh in place; any other image (Lua `searcher_C` or `package.loadlib`, even
  if placed into `package.preload`) detaches the opening Lua state from any
  shared holder and clears both slots so transient `_CLIBS` libraries stay
  isolated and unloadable.

`titan_path.c` and `titan_winloader.h` use the inline `titan_bt_on_permanent_load`
and `titan_bt_record_permanent_base` helpers directly rather than calling into
`titan.o`, because the support module that also links them does not link
`titan.o`.

The opaque state and its cache finalizer retain function pointers into the
holder's owner image. For shared holders that owner image is OS-pinned for
process lifetime; for state-local holders it stays mapped until that Lua state
closes. Titan never `dlclose`s permanent dependency handles during the process
lifetime.

Windows uses libbacktrace's PE/COFF reader and the LLVM static unwinder. The
Windows dependency patch relocates COFF symbols to each loaded image's actual
base, bounds symbol lookup to that image's extent, and disables the upstream DLL
notification callback, which retains transient callback data and parses images
under the loader lock. Titan's own load/open invalidation refreshes the
snapshot outside that boundary.

### Source lines and display names

Native frames point back to Titan source through the `#line` directives
described in [mixed-source line attribution](codegen-overview.md#mixed-source-line-attribution).
Those include the [function-definition
stamps](codegen-overview.md#mixed-source-line-attribution) that own a
function's signature, GC poll, stack reservation, and argument setup before its
first statement, so a frame whose program counter is still in that prologue
names the function's own declaring `.titan` file and definition line. The
debug-information level that keeps those line records is chosen by
[`driver.compile`](driver.md#compiling-one-module-drivercompile). The trace
builder never inspects variable locations. With line directives disabled, the
debug filename no longer ends in `.titan`, so logical tracebacks may omit
native Titan frames; an entry boundary can remain only as a hidden sentinel or
render as `[C]`.

libbacktrace and the browser trace backend report C symbol names, which cannot
contain Titan punctuation such as `.` or `:`. Each module `_init` contributes a
mapping from native C symbol name to display name in a shared registry table
under `TITAN_NAMES_KEY` (including source `foreign function` definitions with
Titan bodies on both native and browser targets, for both the out-of-line
`_foreign_func_name` and any local `_foreign_inline_name` helper, with `#line`
directives emitted on raw statements by `_foreign_raw_stat`). The runtime
formats frames with those display names:

* `<module>.<function>`
* `<module>.<record>:<method>`
* `<module>.<record>.<static>`
* `anonymous function at <file>.titan:<definition-line>`

Because `registry[TITAN_NAMES_KEY]` is per-`lua_State`, `titan_qualified_name`
(`titan.c`) resolves display names only for modules initialized in the state
capturing the trace; on both native and browser targets, a physical stack frame
from a module initialized only in an outer `lua_State` falls back to its raw C
symbol (or `?` when the symbol itself is unknown).

### Outlined protection frames

In ABI 3, a protected body runs in a distinct LLVM function while its
ordinary caller remains live. The callback keeps the original DWARF file
and line, with linkage name `<ordinary_native_symbol>__protected_<ordinal>`.
Ordinals are positive decimal integers local to the logical owner. Nested
regions all use the ordinary stem, not a chain of suffixes.

The merger filters runtime and interpreter frames before reducing a run.
It first tries the exact registration. Only a generated `_titan` stem
registered in this Lua state can identify an outline. A name that merely
resembles the suffix is not enough. The active outline contributes its
actual source position and the ordinary display name. The formatter then
returns zero for the immediately following administrative frame of that
owner. A skipped outer outline renews the match; a skipped ordinary parent
consumes it. A different symbol, a different known file, or a Lua entry
boundary ends the match. No pending match escapes the current trace.

For example, `foo__protected_2`, `foo__protected_1`, `foo`, `foo` in
innermost-first order display two activations: the first outline and the
outer recursive caller. `foo`, `foo__protected_1`, `foo` also display two,
with the inner direct call first. Function-index-only Wasm stacks follow
the same rule without inventing a line number. If the table has not
loaded, the usual unavailable-table fallback applies.

`node scripts/check_outlined_trace.mjs OUTPUT_DIR` exercises real LLVM
frames, Lua errors and nested jump boundaries on native and JSPI stacks,
with the source and linkage names set independently.

## Frontend representation

`catch`, `finally`, and `raise` are reserved words. `finally` has no surface
syntax; `Ast.StatTry`'s finally block exists only as the target of `defer`
lowering.

The grammar has no `try` keyword. The `block` production parses a statement
block and then optionally absorbs a `catch` trailer. `defs.trywrap`
(`titan-compiler/parser.lua`) returns the plain `Ast.StatBlock` when there is no
trailer and otherwise builds:

```lua
Ast.StatTry(loc, block, catchblock, nil)
```

`defer` statements lower to `Ast.StatTry(loc, tail, nil, finallyblock)`; see
[Defer](defer.md#parser-lowering).

`raise <exp>`, `raise <exp>, <trace>` and bare `raise` parse as
`Ast.StatRaise(loc, exp, trace)`. A nil `exp` means bare re-raise and a nil
`trace` means that the handler captures one. A comma needs a trace expression
after it (`ExpRaiseTrace`), and a trace needs an error value before it.

The catch clause body is a plain statement list, not a full trailer-consuming
block. Every `case` arm and its optional `else` consume the ordinary full
`block` production, so an arm can carry its own `catch` trailer or `defer`
statements and produces the same `Ast.StatTry` wrapper; there is no
case-specific error-handling form.

## Checker rules

`StatTry` checks its body, catch, and finally in sibling scopes. Catch-local
bindings are synthesized only in the catch scope:

* `error: value`
* `traceback: string`

They are read-only snapshots. The checker marks them as implicit catch locals
and rejects assignment to either name.

Body locals are deliberately invisible in catch/finally, because a body error
may happen before a given local declaration has executed. A `case` payload
binding is visible in that arm's protected body and its clauses; see
[Unions](unions.md#case-checking-and-control-flow).

The checker state counters are declared in `titan-compiler/checker/common.lua`
and saved and reset across nested function bodies
(`checker/declarations.lua`):

* `catch_depth`: bare `raise` is legal only while it is positive, so a lambda
  written inside a catch does not inherit re-raise permission.
* `in_finally`: `return` while positive is a compile-time error.
* `finally_loop_floor`: `break` inside a finally is an error unless its target
  loop was opened inside that finally.

`raise <exp>` checks the expression normally and coerces it to `value`. A
trace operand is checked as a `string` sink. Both forms are allowed in a
finally, because ordinary run-time errors can always occur during cleanup and
must override pending control flow. `StatRaise` is non-fallthrough.

The non-fallthrough rule for a try is:

```text
(finally exists and finally is non-fallthrough)
or
(body is non-fallthrough and (no catch or catch is non-fallthrough))
```

As with `StatBlock`, `StatIf`, and `StatCase`, `checkstat` records that result
on the node as `_always_returns` (and records `_no_fallthrough` whenever normal
fallthrough is unreachable). Statement-list code generation stops at
`is_terminator` (`Ast.StatBreak`, `_always_returns == true`, or
`_no_fallthrough == true`); see
[non-fallthrough analysis](checker.md#non-fallthrough-analysis).

## Outlined protection

The LLVM calling convention keeps `setjmp` inside the non-inlined runtime
function `titan_protect`. A parent passes a typed environment by address to
a nonescaping body, not a Lua closure. The helper links a fork-compatible
`lua_longjmp` while it calls that body. It restores the previous link and
C-call count on every exit, plus `ci`, hook state, and `errfunc` after a
jump. The return is `LUA_OK`, a Lua error status, or `TITAN_STATUS_UNWIND`
for abandonment. Only a boundary with pending cleanup carries the walker's
`TITAN_STATUS_FINALLY` marker.

The parent owns recovery homes and reserves Lua roots before entry. After a
jump, it rebases from `savestack` byte offsets and publishes mutable output
homes, including nil, before any collecting close. On an ordinary error,
`titan_protect_close` uses Lua's protected close loop, adding a fresh marked
boundary when cleanup is pending. `titan_protect_snapshot` positions the
final error, saves the error and trace into the two reserved slots, resets
the top, and clears the trace and pin without interning strings or allocating.

If a closer suspends and the coroutine is abandoned, the parent republishes
homes and calls `titan_protect_snapshot` with `TITAN_STATUS_UNWIND` to clear
only the dropped trace and pin. The open frames must stay rooted until
`titan_unwind_close` runs. The parent bypasses catches, runs the pending
cleanup once under an unmarked guard, reports cleanup failures, and resumes
`titan_unwind`. The coroutine floor and walker are shared with inline
protection. `scripts/check_runtime_protect.mjs` links an LLVM caller and
body with the runtime, Lua, and minicoro to exercise this sequence on native
and JSPI stacks.

## Code generator overview

`codetry` (`titan-compiler/coder/statements.lua`) emits catch/finally as
straight-line C inside the native function. It does not allocate thunks or
capture the body into a closure.

A `StatTry` body always gets an inline protected boundary, including
finally-only (`defer`) blocks. A catch gets its own boundary only when a
finally follows it, so an error raised by the catch still runs the finally. A
finally installs no boundary of its own.

The boundary uses Lua 5.5's `lua_longjmp` layout and `TITAN_SETJMP` selector,
vendored into `titan-runtime/titan.h` from `ldo.c`. `boundary_save` and
`boundary_recover_open` mirror the parts of `luaD_rawrunprotected` and
`luaD_pcall` that matter for generated code:

1. save `L->nCcalls`, `L->ci`, `L->allowhook`, `L->errfunc`, and the old top
   offset;
2. link a stack-allocated `lua_longjmp` into `L->errorJmp`;
3. run the protected body under `TITAN_SETJMP`;
4. restore `L->errorJmp` and `L->nCcalls` on every exit from the protected
   block;
5. on error, restore `ci` and `allowhook`, restore the saved `errfunc`, run
   `luaD_closeprotected` (for a try with a finally, under the re-armed boundary
   of [suspension during error recovery](#unwinding-through-finally)), move the
   error object to the saved top with `luaD_seterrorobj`, recompute `_base`
   from `_base_off`, snapshot the error and trace into reserved slots, clear the
   registry trace and pin, restore `L->top.p` to
   `_base + TITAN_RESERVED_NSLOTS`, and reload setjmp-sensitive spills.

The saved `errfunc` is restored before `luaD_closeprotected` because the
longjmp may have skipped an inner Titan Lua-entry wrapper before that wrapper
could restore its own message handler. A Lua `__close` metamethod that raises
during cleanup must be handled by a valid Titan error handler, not by a stale
stack slot belonging to the skipped entry.

The saved error object, saved traceback, pending raise object, and GC-typed
saved return values live in reserved Lua stack slots below the function's
steady-state top; stack slots are roots and need no write barrier. Non-GC
pending return values live in `volatile` C temporaries, because they can be
written before a finally runs and read after a longjmp out of that finally.

A flexible pending return additionally needs a saved actual count, typed
backing for the live tail, and traced slots for every GC-bearing saved element.
The transient `_flexout` descriptor is caller-owned C memory and is not a root;
the pending-action frame preserves the values independently while the finally
body allocates, calls, or raises.

### Pending actions for finally

A try with finally has a discriminator whose values are the Lua string
constants `PA_NONE`, `PA_RETURN`, `PA_BREAK`, `PA_RAISE`, and `PA_UNWIND`
(`"0"`..`"4"`) in `coder/statements.lua`, emitted as C integer literals.
`PA_UNWIND` belongs to [unwinding through finally](#unwinding-through-finally).

Body or catch fallthrough leaves `PA_NONE`. A `return` or `break` inside a
finally-protected body or catch does not use `longjmp`; it saves any return
values, records the pending action, restores any protected boundaries that the
generated `goto` is about to exit, and jumps to the finally label.

After the finally runs, `dispatch_after_finally` emits an if-chain over the
pending action. It is intentionally not a C `switch`, because the `PA_BREAK` arm
must emit a `goto` to the label after the target Titan loop, not a C `break`
that a `switch` could capture. If the finally itself raises, the longjmp skips
the dispatch and overrides the pending action.

Nested finally blocks chain inside-out. During a pending return or break, the
inner dispatch can copy saved return values into an outer finally frame or
route a break through the next enclosing finally before realizing the final
action.

For a flexible return, that inside-out copy carries both the count and the live
tail, respecting the inherited `_flexwant` budget. Normal completion
reconstructs the native output descriptor and resumes the pending return; a
raise from the finally abandons it. The flexible-tail frame owns bounded typed
backing and, for GC-bearing elements, a parallel traced stack range that stays
live throughout the finally body and any inside-out frame copy.

### Unwinding through finally

An abandoned suspended coroutine is unwound by its finalizer
([Coroutines](coroutines.md#unwinding-an-abandoned-coroutine)). For that walk,
`boundary_save` initializes the `lua_longjmp.status` of each boundary of a try
with a finally to `TITAN_STATUS_FINALLY` instead of `LUA_OK`. Those are the body
boundary and the catch boundary `<id>c`. Catch-only boundaries keep `LUA_OK`, and
the walker skips them. On the normal path the only change is the constant, which
`boundary_recover_open` also compares against.

When the walker lands with `TITAN_STATUS_UNWIND`, the recovery arm:

1. restores `ci`, `allowhook` and `errfunc`;
2. closes the Lua frames above the boundary with `titan_unwind_close`, so each
   `__close` gets no error value and each failure becomes one warning;
3. restores `_base`, the reserved top and the setjmp spills;
4. skips any catch and sets `PA_UNWIND`.

The finally body then runs under a guard. The guard reuses the try-scope
`_lj_<id>`, which is already unlinked, through another `TITAN_SETJMP` call
site. If an error escapes the body, `titan_unwind_guard_failed` restores the
boundary state, reports the error, closes the frames the body entered, and
continues the unwind. After a normal finish, the dispatch arm for `PA_UNWIND`
unlinks the guard and calls `titan_unwind`, which never returns.

`titan_unwind`, `titan_unwind_close`, `titan_unwind_report` and
`titan_unwind_guard_failed` are declared `TITAN_COLD`. This marks the unwind arm
of the recovery, the guard failure and the `PA_UNWIND` dispatch unlikely. An
optimized build may then place them outside the normal path's hot instruction
stream; GCC can split them into the function's `.cold` part in `.text.unlikely`.

**Suspension during error recovery.** A `__close` metamethod that the ordinary
error recovery calls may suspend the coroutine with a Titan `yield`: Lua's
`luaD_closeprotected` calls it through `luaD_callnoyield`, which refuses only a
Lua yield. While that close runs, the try's finally has not started yet. So for
a boundary of a try with a finally, the recovery re-arms the boundary first:

1. it keeps the caught status in a `volatile` local and relinks `_lj_<id>` with
   `TITAN_STATUS_FINALLY`;
2. it runs `luaD_closeprotected` under another `TITAN_SETJMP` call site on the
   same buffer, then unlinks the boundary again.

`luaD_closeprotected` catches every error raised by a `__close` itself, so only
the walker can jump to the re-armed boundary. That happens when the coroutine
is abandoned while suspended in the close. The jump arrives with
`TITAN_STATUS_UNWIND` and takes the landing above: the caught error is dropped,
the rest of the close method and the catch never run, and the pending finally
runs exactly once. Only on that jump, the re-arm's `TITAN_SETJMP` arm calls the
cold `titan_unwind_clear_trace`, which clears the registry trace and pin
(`TITAN_BACKTRACE_KEY`, `TITAN_TRACE_PINNED`) as a catch recovery does, so
`titan.backtrace()` does not keep the dropped error's trace. The arm is that one
call, so it adds almost no code to the function. If the coroutine is resumed instead, the close finishes and
the ordinary recovery continues. The coroutine floor re-arms itself the same way
around the close of an error that escaped the entry
([Coroutines](coroutines.md#unwinding-an-abandoned-coroutine)).

Every try with a finally declares its boundary locals at try scope, because the
guard must outlive `$CFINALLY` and `$DISPATCH`. The guard's close level is the
reserved top the landing established, `_base_off + TITAN_RESERVED_NSLOTS`
slots. `_base_off` is written once at function entry, so it is well defined
after the jump. The landings and the re-armed close read only what an error
landing reads, and no code of the enclosing function runs between the
re-arming `TITAN_SETJMP` and a jump to it (only `__close` methods do), so the
setjmp spill analysis below needs no change.

### Boundary restoration on generated `goto`

The main footgun is a `goto` to a finally label that exits the C lexical scope
of one or more inline boundaries. If `L->errorJmp` still points at a
stack-allocated `lua_longjmp` in a scope the goto has left, a later raise from
the finally would longjmp through a dangling pointer.

The coder keeps `ctx.protected_boundary_stack`. Each finally frame records the
stack depth at which it was opened. A return or break routed to that finally
calls `restore_boundaries_to`, which emits restoration for every boundary deeper
than that floor before the `goto`:

```c
L->errorJmp = _lj_N.previous;
L->nCcalls = _oldnC_N;
```

Restoration stops at the finally's floor, so outer still-active boundaries
remain installed and can catch or cascade a raise from the finally.

Loop breaks have a second restoration path. A loop that contains a try saves
its entry `errorJmp`/`nCcalls` (`_loop_errorjmp_<id>`); a direct break that
crosses a try boundary restores that loop-entry state before jumping to the
loop's after-label.

### setjmp-sensitive local/parameter spills

C's `setjmp` rule makes the value of a non-`volatile` automatic variable
indeterminate after a longjmp if it was changed between `setjmp` and the
longjmp and is then read. Titan does not make every local or parameter C auto
`volatile`. Instead, `analyze_try_spills` (`titan-compiler/coder/flow.lua`)
runs a small liveness pass over each function or lambda that contains a
`StatTry`, and `mark_spills` sets `_needs_spill` on a Decl only when all of these
are true:

* the Decl is a Titan local, parameter, or method `self` in the current
  generated C function;
* it is not boxed through a capture cell;
* it is assigned in a protected body whose error path can later read it from a
  catch, finally, or handled post-try path; or it is assigned in a catch that
  has its own protected boundary and its finally can read it. A contextual
  mutable C-address conversion counts as a possible write, including an
  ordinary Titan call that can raise and direct mutable array decay.

GC-typed Decls without a mutable C address use their reserved Lua slots as
stable recovery storage. Assignments keep the slot current, and recovery
reloads the C auto after `_base` and the reserved top have been restored.
Lua's GC is non-moving, so pointers to GC objects remain valid; only pointers
to Lua stack locations are recomputed from saved offsets such as `_base_off`.

Marked non-GC scalar Decls whose address is not exposed get a small C-stack
spill:

```c
lua_Integer _local_n_1;
volatile lua_Integer _spill_local_n_1;
```

`spill_update` refreshes the spill after assignments, and `spill_reload`
reloads the C auto from it in the recovery arm before catch, finally, or
post-try code can read it. `push_spillscope`/`pop_spillscope`
(`coder/statements.lua`) track lexical spill scopes, so a recovery boundary
reloads only spills whose Decls are currently in C scope. Non-address-exposed
C aggregates keep byte spills; see
[longjmp-safe aggregate spills](c-ffi-expressions.md#longjmp-safe-aggregate-spills).

An eligible direct-C local or parameter whose **mutable** address is taken
instead uses **one genuinely volatile automatic object** as its canonical
recovery home, plus a compiler escape barrier at its declaration:

```c
void *volatile _local_raw_1;
__asm__ __volatile__("" : : "r"(&(_local_raw_1)) : "memory");
```

`coder._decl_volatile_home` selects this home for a marked, address-taken,
unboxed direct-C Decl: integers, floating types, enums, pointers, structs,
unions, fixed arrays and automatic FAM backing, including typedef spellings.
`coder._local_cvardecl` qualifies locals and parameters, including lambda
parameters. Automatic arrays retain their real extent rather than undergoing
parameter adjustment. FAM storage gives its aligned backing union a volatile
object type for the C `setjmp` rule, but its existing typed pointer view is
unqualified. The declaration escape barrier and supported nonlocal-exit
toolchain contract preserve writes; the view does not make every FAM access
volatile. No second byte snapshot or recovery reload is emitted. Outgoing
pointer types remove only implementation qualifiers without changing the native
signature or ABI. `spill_decl_init` and `spill_decl_zero` emit the barrier.

Exact Lua `TValue` and `Udata *` out-parameters additionally retain their
existing traced Lua slots. A normal return publishes their current values
immediately. Every longjmp landing publishes the volatile C homes into those
slots **before** closing Lua frames, running `__close` or entering an unwind
helper that can collect. The publication restores the stack base and uses
nonallocating `setslot` stores; it never reloads an older root into the home.
This applies to the initial landing, the re-armed close landing and the unwind
finally guard. Defer-tail predeclarations zero these C homes and reserve their
root slots before an earlier landing can visit them. Foreign writers retain
their existing obligation to root fresh GC objects through the handoff; see
[mutable GC out-parameters](values-and-gc.md#mutable-gc-out-parameters).

Rules for changing this code:

* **Toolchain contract.** This is an implementation guarantee on the supported
  GCC and Clang toolchains (including Windows MSYS2 Clang), not a strictly
  conforming ISO C guarantee: ISO C 6.7.3p6 makes access to an object defined
  volatile through a non-volatile lvalue undefined, and the out-parameter API
  uses unqualified pointers. MSVC is not a supported generated-C toolchain.
* **Why the barrier exists.** Without it, GCC can delete an inlined unqualified
  store through the address when a later checked conversion raises through
  terminal `luaL_error`/`abort` and only nonlocal recovery reads the home.
  Volatility alone does not preserve that indirect store; the barrier's address
  operand and `"memory"` clobber keep the home escaped after inlining, within
  one translation unit or across units under Linux's default
  `-O3 -flto=auto -ffat-lto-objects`.
* **Inlining assumptions.** A function that contains a `catch` exposes a
  `returns_twice` call and stays out of line under
  [GCC's `setjmp` inlining restriction](https://gcc.gnu.org/onlinedocs/gcc/Inline.html)
  and [LLVM's `isInlineViable`](https://github.com/llvm/llvm-project/blob/llvmorg-22.1.8/llvm/lib/Analysis/InlineCost.cpp#L3346-L3350).
  The default Lua build has no LTO IR, so `lua_error` and its nonlocal exit stay
  opaque. Whole-program LTO that exposes Lua's error machinery, or new optimizer
  behavior, requires requalifying this design.
* **Cost and scope.** The escape barrier emits no instruction and runs once per
  declaration, including a redeclaring loop iteration. The home needs no heap
  allocation or per-call aggregate snapshot. GC out-parameters publish into
  already reserved root slots. This does not track retained raw aliases or
  asynchronous C writes.
* **Regressions.** `spec/fixtures/error_handling/scalar_recovery.titan` exercises
  an inlined checked-return failure with no normal-path read. The companion
  `aggregate_recovery.titan` covers structs, unions, arrays and FAMs, scalar
  kinds, parameters and lambdas, plus fresh `TValue`/`Udata *` publication and
  cleared old-root collection during a full GC in `__close`. The owning coder
  specs compile the native fixtures at `-O2` and `-O3`.

Recovery retains the actual writes of a callee that wrote through a tracked
mutable address and then raised; it never restores the caller's pre-call
bytes. An acquired resource therefore remains visible to its cleanup, and a
transferred resource cannot be restored for a second release. Locals without
an exposed mutable C address keep the spill/reload behavior described above.

The variadic descriptor structs follow the same rule. Their C-stack records
contain counts and pointers to GC objects or typed C arrays, not pointers to Lua
stack slots, so the descriptor being on the C stack is not a stack-relocation
hazard.

## ABI and search path

The inline boundary depends on the vendored `lua_longjmp` layout matching the
linked Lua build, and generated recovery depends on the runtime's registry keys
and `titan_registry_*` helpers, so this machinery is part of the
[compiled-module ABI](codegen-overview.md#compiled-module-abi). Errors raised by
adapters, guards, conversions, or downcasts use the same Titan error handler,
and all wrapper roots are ordinary Lua-traced values, so unwinding needs no
resource-specific cleanup path. ABI markers keep the unversioned `.` component
of the default binary [search path](driver.md#module-names-and-the-search-paths)
from silently loading stale build artifacts.

## Tests to keep close

* `spec/coder/backtrace_spec.lua`: unified trace order, source-line
  attribution, standalone top-level error handler.
* `spec/coder/so_trace_names_spec.lua`: dlopened module trace-name
  registration and libbacktrace state invalidation.
* `spec/coder/so_trace_names_stdlib_spec.lua`: cross-state shared libbacktrace
  holders, mixed ABI-2 bidirectional attribution, transient `_CLIBS` close
  isolation, permanent-provider reuse, and GC-reentry coverage under the
  installed `titan.lua` and `titan.transfer` modules (a stdlib compiler spec,
  run after the full provider is installed).
* `spec/checker/error_handling_spec.lua`: catch/finally scopes, bare raise
  legality, finally transfer bans, and non-fallthrough analysis.
* `spec/coder/error_handling_spec.lua`: catch, fresh raise versus re-raise,
  `raise <exp>, <trace>` (the given trace caught and uncaught, the one-shot
  pin, the value kept while the trace expression collects),
  trace clearing, pending actions, finally override, nested finally order,
  sustained-OOM catch/defer recovery across functions, closures, and module
  initializers, GC-valued pending returns (including flexible tails),
  standalone uncaught-error reporting, and the generated unwind boundaries
  (the finally marker and no unwind code in a catch-only try).
* `spec/coder/unwind_stdlib_spec.lua`: a grafted catch-plus-finally try
  unwound through its catch boundary under the installed `titan.coroutine`
  (a stdlib compiler spec, run after the full provider is installed).
* The `test_unwind_*` cases of the `coroutine.tests` folder module in
  `spec/stdlib/titan/coroutine/tests/`: `unwind_common.titan` holds the cases
  shared by every target; `unwind_test.native.titan` holds the host cases that
  need a child Lua state, `titan.async`, or `titan.string`, including a
  coroutine abandoned while suspended in an error-recovery `__close`, a
  failing finally inside an immediately invoked lambda, and a module
  initializer suspended inside `require`; and `close.browser.titan` proves
  that the browser's `lua_close` unwinds a retained suspended chain in an
  independently initialized child state.
* `spec/browser_trace_map_spec.lua`, `spec/coder/browser_trace_entries_spec.lua`,
  `spec/browser/trace-adapter.test.mjs`
  (`spec/fixtures/browser_trace_adapter/{stacks.json,degraded.mjs,lifecycle.c,filter.c}`),
  `spec/browser/build-trace.lua`, `spec/browser/trace.test.mjs`,
  `spec/browser/playwright-run.mjs` (`spec/fixtures/browser_trace/`), and
  `spec/coder/browser_fixtures_spec.lua`
  (`spec/fixtures/browser_runtime/{runtime_trace.titan,trace.c,trace.h}`):
  browser post-link source-map extensions, the trace table, and structural validation, browser
  `_init` entry-wrapper registration across all wrapper families with
  byte-identical native codegen, Node unit tests for the V8/SpiderMonkey/JSC
  stack parsers, `Error` descriptor preservation, trace-table reading and lookup validation, and
  compiled `lifecycle.c`/`filter.c` C-merge boundaries, and the end-to-end
  browser trace gate (46 native cases in `trace_cases` plus the
  `trace_uncaught` and `trace_async` programs, staged as 49 positive and 5
  `degradedCases` manifest rows:
  direct and `.browser.titan` contributor locations, mixed Lua/Titan merge
  order, catchable `C stack overflow` past the browser C-call limit,
  pin/rethrow/clear, coroutine append across yield/resume, post-suspension
  traces in `async` Tasks and across entries, a failed async bootstrap `main`
  Task, degraded/capture-failed/truncated markers, held-storage nested
  capture, and merge `LUA_ERRMEM` guard recovery) across Node, Chromium,
  Firefox, and WebKit. `spec/coder/browser_images_spec.lua` also builds
  `titan.c` natively with `TITAN_NO_LIBBACKTRACE` and checks the fallback's
  capture depth, frame order, count, and 255-frame truncation against an
  independent capture; the libbacktrace specs above are unchanged.
* `spec/coder/stack_relocation_spec.lua`: stack relocation through protected
  recovery.
* `spec/abi_spec.lua`: runtime/compiler ABI constants.
