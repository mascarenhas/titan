# `defer`

`defer` registers cleanup code that runs in LIFO order whenever the enclosing
block exits—whether by falling off the end, `return`, `break`, or a raised
error. In Titan 0.7.0, `defer` is lowered completely in the frontend into the
same `StatementKind.protected` / `tir.Region` outlined-protection machinery
used by `catch` ([Error handling](error-handling.md#code-generator-overview)).

---

## Parser lowering

`src/titan-compiler/parser/statements.titan` parses `defer <call>` and
`defer do ... end` into `syntax.StmtKind.deferred(cleanup: Block)` nodes
preserving exact `source.Span` locations for every expression inside the
cleanup block.

During statement checking (`src/titan-compiler/checker/statements.titan`),
a block containing one or more `defer` statements desugars each `defer` in
place into a nested `StatementKind.protected(suffix, nil, cleanup)`:

- Everything *before* `defer` runs normally outside the protected region; if
  an earlier statement raises an error, the later `defer` has not executed and
  its cleanup does not run.
- Everything *after* `defer` up to the end of the enclosing block becomes the
  protected `body` (`suffix`), with `cleanup` attached as its `finally` block.
- Multiple `defer` statements in the same block therefore nest naturally in
  LIFO order: the most recently executed `defer` wraps the tightest suffix and
  unwinds first.

---

## Checker rules

`checker/statements.titan` and `checker/recovery.titan` enforce:

- `return` and any `break` that leaves the `defer` cleanup body are forbidden
  (preventing a cleanup block from silently hijacking or discarding an active
  unwind or outer return); a `break` targeting an inner loop declared inside
  the cleanup body itself is legal.

- Variables initialized before the `defer` are visible inside the cleanup body;
  `lower/recovery.titan:Builder:storage_in` walks nested `defer` suffixes
  iteratively (avoiding deep recursion on long chains of `defer` statements)
  and promotes any variable referenced across the protected boundary to a
  `tir.Home` in `Activation` or a rooted Lua stack slot
  ([`setjmp`-sensitive spills](error-handling.md#setjmp-sensitive-localparameter-spills)).
- Defers inside a `do ... catch ... end` body run *before* the `catch` handler
  executes; defers registered inside a `catch` handler run when the handler
  exits.

---

## Code generation and unwinding

Because `checker` lowers `defer` directly into `StatementKind.protected`,
`lower/recovery.titan`, `physical.titan`, and `llvm/protection.titan` require
zero `defer`-specific IR instructions:

- The suffix after `defer` runs inside an outlined `<ordinary>__protected_<n>`
  helper called through `titan-runtime`'s protected guard.
- Every exit path (`fallthrough`, `return`, `break`, `propagate`, `unwind`)
  saves its `tir.Action` selector (and any fixed return values) in the
  caller-owned `Activation`, runs the cleanup outline, and resumes the saved
  exit ([Unwinding through `finally`](error-handling.md#unwinding-through-finally)).
- If a `defer` cleanup raises an error while unwinding, the new error
  supersedes the pending exit action and propagates to the next enclosing
  protected region.
