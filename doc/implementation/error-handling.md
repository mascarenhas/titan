# Error handling, `raise`/`catch`, and tracebacks

Titan's `raise` / `catch` / `defer` exception model is implemented on top of
Lua 5.5.1's `longjmp` / Wasm-EH `exnref` error unwinding without emitting
`setjmp` directly inside LLVM-generated functions. In Titan 0.7.0:

- **Parser & AST:** `src/titan-compiler/parser/statements.titan` and
  `src/titan-compiler/syntax.titan` (`StmtKind.catch_block`,
  `StmtKind.deferred`, `StmtKind.raise_error`).
- **Checker:** `src/titan-compiler/checker/recovery.titan` and
  `checker/statements.titan` (`StatementKind.protected`, `StatementKind.raise_error`,
  `Handler`).
- **Semantic & physical lowering:** `src/titan-compiler/lower/recovery.titan`
  and `src/titan-compiler/physical.titan` (`tir.Region`, `tir.Action`,
  `tir.HomeKind.recovery_field()`).
- **LLVM outlined protection:** `src/titan-compiler/llvm/protection.titan`
  (`Activation`, `Outline`, `<ordinary>__protected_<ordinal>`).
- **Runtime & traces:** `titan-runtime/titan.c` (protected runner, `libbacktrace`
  unwinding, trace pinning), `titan-runtime/abi3_values.c`, and
  `src/titan-compiler/browsertrace/` (`.wasm.trace.gz`).

---

## Frontend representation

- `syntax.StmtKind.raise_error(payload: Expr?, trace: Expr?)`: explicit
  `raise expr`, optional re-raise with trace `raise expr, trace`, or bare
  `raise` inside a `catch` handler.
- `syntax.StmtKind.catch_block(body: Block, keyword: source.Span, handler: Block)`:
  block-level `do ... catch ... end` (and function-body `catch`).
- `syntax.StmtKind.deferred(cleanup: Block)`: `defer` statement lowered to
  protected cleanup in `checker/statements.titan` (see [Defer](defer.md)).

### Checker rules

`checker/recovery.titan` and `checker/statements.titan` validate:

- Bare `raise` (with no payload) is valid only lexically inside a `catch`
  handler (`re-raising` preserves the caught error and pinned trace).
- Inside a `catch` handler, implicit `error: value` and `traceback: string`
  bindings (`checker/recovery.titan:33–34`, `Handler.error_binding` and
  `Handler.trace_binding`) are in scope.
- `return` and `break` targeting an enclosing function or loop from inside a
  protected body or `catch` handler are tracked so enclosing `defer` / cleanup
  blocks run before leaving the region.
- `defer` cleanup blocks cannot execute `return` or a `break` that leaves the
  cleanup block (a `break` targeting an inner loop declared inside the cleanup
  block is legal).

---

## Code generator overview

`lower/recovery.titan` and `llvm/protection.titan` eliminate all direct
`setjmp` calls from LLVM-generated code by **outlining** every protected
region into a separate LLVM helper function called through `titan_protect`
(`titan-runtime/titan.c`).

### Outlined protection

Instead of emitting inline `setjmp` frames inside LLVM functions—where LLVM
optimizations can clobber register-allocated locals across a Lua `longjmp`—the
compiler splits each `tir.Region` into a parent call site and an outlined
`<ordinary>__protected_<ordinal>` helper invoked through `titan_protect`.
`titan_protect` installs its own `TITAN_SETJMP` guard (or Wasm `exnref`
try/catch via `lsetjmp`) inside compiled C runtime code and returns the
failure disposition to the parent LLVM function.

### Outlined protection frames

For every `tir.Region` in a function (`llvm/protection.titan`):

1. **Caller-owned `Activation` layout:** `Activation` is the LLVM layout plan
   for one caller-owned aligned stack buffer (conceptual byte offsets, not a
   literal C struct) holding:
   - the `module` and `closure` pointers,
   - the byte offset into `L->stack` for all rooted GC `tir.Home` slots,
   - the exit-route / `tir.Action` selector and fixed result slots, and
   - aligned 8-byte cells (or exact-sized C aggregate slots) for nontraced
     stable/recovery locals (`tir.HomeKind.recovery_field()`,
     `stable_local()`, `foreign_auto()`).
2. **Outlined body (`<ordinary>__protected_<ordinal>`):** receives
   `(L, activation_ptr)` and executes the protected block (and its optional
   cleanup outline). Parent and outline **never** exchange SSA registers: all
   shared state flows through the activation buffer (native cells) and
   `L->stack` offsets (GC-traced homes).
3. **Runtime guard (`titan-runtime/titan.c`):** `titan_protect`
   runs its own `TITAN_SETJMP` guard and returns cleanly to the parent LLVM
   function on error.

### `setjmp`-sensitive local/parameter spills

Because LLVM-emitted functions never invoke `setjmp` directly, LLVM's
optimizer cannot miscompile register-allocated locals across `setjmp`/`longjmp`.
Instead, `lower/recovery.titan:Builder:storage_in` runs a pre-pass over each
function before lowering: any local, parameter, `case` binding, or `for`
control variable declared before a protected region (or assigned across it) is
promoted via `Builder:carry` to a `tir.Home` in `Activation` (or rooted Lua
stack slot), guaranteeing that `catch` and `defer` handlers always observe
every committed write prior to the error.

### Unwinding through `finally`


When a protected region has a cleanup (`defer` or to-be-closed iterator
`ClosePlan`), `lower/recovery.titan` records a `tir.Action` selector in
`Activation` for every non-local exit crossing the boundary:

- Normal fallthrough, `return` (with return values stored into `Activation`'s
  result slots), `break` (to an outer loop target), error propagation
  (`Term.propagate(payload, trace)`), or coroutine abandonment (`Term.unwind()`).
- Before transferring control out of the region, the parent runs the cleanup
  outline; if cleanup completes normally, the parent dispatches on the saved
  `exit_route` / `tir.Action` selector to finish the return, break, or re-raise.
- If cleanup itself raises a new error, the new error replaces the pending
  action and unwinds to the next enclosing handler.

---

## Runtime trace model

`titan-runtime/titan.c` captures a unified Lua + Titan stack trace whenever an
error is raised:

- Every compiled module registers its native function symbols, display names
  (`module.func`, `module.Rec:method`, `anonymous function at file:line`), and
  entry addresses (`_titanentry_lua`, `_titanentry_strict`) during `<prefix>init`
  via `abi.Helper.trace_function()`.
- When an error is raised, the runtime walks Lua's `CallInfo` chain interleaved
  with native stack frames from the active trace backend, filtering internal
  runtime/trampoline frames and attributing each Titan frame to its original
  `.titan` file, line, and qualified function name.

### No collection between a raise and its landing

A C or Titan callee can write a new collectable value through the address of a
`foreign TValue` or `foreign *Udata` local and then raise. Until the landing
runs `Flow:sync_protect_mirrors` (`llvm/protection.titan`), which copies such
storage back to its rooted slots, nothing else may refer to that value. Three
steps in between allocate, and none of them may collect:

- **The error handler.** `errorhandler` runs its whole body
  (`titan_capture_error`) through `titan_uncollected`. That sets `GCSTPGC` in
  `g->gcstp`, which stops ordinary collections, and `g->gcstopem`, which stops
  emergency ones. It then calls the body with `luaD_rawrunprotected` and
  restores both fields whether the body returns or raises. The body includes the
  pin lookup, which interns its key. It also replaces a `nil` error object with
  `<no error object>`, because `luaG_errormsg` would otherwise allocate that
  string after the handler returns. Without `libbacktrace`, `errorhandler` first
  walks the native stack itself, so that the trace starts at its own frame. That
  allocates nothing in Lua.
- **The call to the error handler.** `precallC` allocates a `CallInfo` when the
  thread has no spare one, before the handler can stop anything. `titan_protect`
  therefore allocates a spare before it enters the body, and `luaE_shrinkCI`
  always keeps the first one. This covers a raise in the `CallInfo` that entered
  the protected region, which Titan and C calls share. A raise from a deeper Lua
  or C function call can still allocate one, but only an emergency collection
  can run there.
- **Pinning a trace.** `titan_recovery_raise` stores the trace and its pin for a
  bare `raise` or `raise err, trace`, also through `titan_uncollected`.

`titan_protect_snapshot` allocates nothing, and it runs after the copy. With
emergency collections off, a failed allocation is not retried: the error becomes
`not enough memory` and the landing still runs.

### Trace pinning

Once a traceback is captured for a raised error (or passed explicitly via
`raise err, trace`), `titan-runtime/titan.c` pins the formatted trace on the
error handling path so re-raising (`raise` with no arguments) or re-throwing
across coroutine/async/transfer boundaries preserves the original failure site
rather than overwriting it with the re-raise location.

---

## Trace backends

Titan 0.7.0 supports three trace backends sharing the same logical traceback
format:

1. **Native `libbacktrace` (default on Linux, macOS, and Windows CLANG64):**
   reads DWARF debug info embedded directly by LLVM 23.1 (`DISubprogram` /
   `DILocation` emitted from `source.Span` via `TLB\1` / `llvm_replay.c`) to
   resolve native PCs to exact `.titan` files and line numbers.
2. **No-libbacktrace fallback (`TITAN_NO_LIBBACKTRACE`):** lists the lines of
   `luaL_traceback`, then up to 255 native frames, innermost first. A native frame
   is a `backtrace_symbols` line, or on Windows only an address. The two lists are
   not interleaved, and nothing names `.titan` files or lines.
3. **Browser trace backend (`.wasm.trace.gz`):** resolves WebAssembly PCs
   against the deterministic gzip-compressed binary `TTRC\1` table emitted by
   pure-Titan `src/titan-compiler/browsertrace/`.

### Browser trace backend

On `--target browser`, `src/titan-compiler/browsertrace/` extracts DWARF v4
`.debug_line` from the post-`wasm-opt` WebAssembly binary, strips `.debug_*`
sections from the shipped `.wasm`, writes `<stem>.wasm.map` (`x_titan_*`), and
writes the deterministic gzip-compressed `TTRC\1` table `<stem>.wasm.trace.gz`
via `browsertrace/gzip.titan`. At runtime, `titan-wasm-factory.mjs` /
`titan-browser.mjs` loads `<stem>.wasm.trace.gz` in the background (or eagerly
under `requireTrace: true`) and symbolizes captured Wasm PCs into the same
unified Titan + Lua traceback format (see
[Browser target: trace table](browser-target.md#the-trace-table)).
