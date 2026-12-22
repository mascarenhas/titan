# Immediately called lambda inlining

An immediately invoked function literal (`(function(...) ... end)(args...)`)
is inlined directly into its enclosing function without allocating a Lua
`CClosure` or pushing a second Lua activation frame. In Titan 0.7.0,
immediate-call inlining is implemented in `src/titan-compiler/lower/immediate.titan`,
carried through `physical.titan` (`tir.InlineFrame`), and verified by
`src/titan-compiler/verifier/`.

---

## Eligibility and logical frames

When a direct call's callee is a `checker.Closure` literal (not stored in a
variable or captured as a first-class function value), `lower/immediate.titan`
(`Builder:inline_call`) lowers it inline:

- **No second Lua activation:** the inlined body executes inside the caller's
  native function frame and shares the caller's `L` and module `Udata`.
- **Independent return and cleanup floor (`tir.InlineFrame`):** `Immediate`
  records `frame: tir.InlineFrame`, `floor: Boundary?` (the caller's current
  protected-region depth), `continuation: Draft` (the join block whose block
  parameters receive the inlined results), `mark: Anchor?` (temporary GC root
  anchor), and `wanted: integer` (the caller's demanded result count).
- **`return` inside the inlined lambda:** lowers via `Builder:finish_inline`
  to jump to `context.continuation` rather than returning from the enclosing
  function. If the `return` occurs inside a `catch` / `defer` region nested
  inside the lambda (`self.scope ~= context.floor`), `finish_inline` saves the
  returned values into `tir.HomeKind.recovery_field()` homes, emits
  `tir.Term.leave` through each inner protected region down to `context.floor`
  so inner `defer` cleanups run in order, reloads the saved values, and jumps
  to `continuation`.

---

## Parameters, captures, and storage

- Enclosing locals referenced inside the immediately called lambda are accessed
  directly as ordinary locals/homes of the enclosing function—no capture boxes
  or closure upvalues are allocated.
- `Builder:inline_call` runs `self:storage_in(closure.body, pending)` before
  binding the lambda's parameters so any parameter crossing a protected region
  inside the lambda is promoted to a recovery-safe `tir.Home`
  ([`setjmp`-sensitive spills](error-handling.md#setjmp-sensitive-localparameter-spills)).
- Temporary GC roots allocated inside the lambda are released back to
  `context.mark` on exit so inline calls inside loops do not grow the caller's
  root stack frame.

---

## Finite and open results

- **Finite result demand (`wanted`):** `join.parameters` receives the exact
  `wanted` fixed results; surplus results are dropped cleanly while missing
  results on a fallthrough path fill `nil` (or empty when `#sig.results == 0`).
- **Flexible / open result tail:** when the inlined lambda returns a flexible
  tail into an open caller sink, `frame.output` provides the caller's
  destination `tir.Home` (`self.flex`), and `Builder:inline_call` emits
  `tir.Op.flex_begin(self.flex)` cleanly on implicit fallthrough.
- **Always-raising lambdas:** when no path reaches `continuation`
  (`not context.reached`), `self.prune = true` marks the unreachable join block
  for dead-block pruning (`Builder:reachable`).
