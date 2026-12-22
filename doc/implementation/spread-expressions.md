# Spread expressions (`...expr`)

Spread expressions (`...subject`, `...subject[first, last]`,
`...subject[, last]`, `...subject[first,]`, `...[first, last]`) expand an
Array, an exact `{integer: T}` Map (or any of their Option types), or a
subrange of the current function's `...` into the **final** position of a
positional expression list (see [Spread expressions](../language/functions.md#spread-expressions)).
In Titan 0.7.0, spread expressions are parsed in `src/titan-compiler/parser/expressions.titan`,
checked in `src/titan-compiler/checker/{expressions,expansion}.titan`, lowered
in `src/titan-compiler/lower/runs.titan`, verified in `src/titan-compiler/verifier/runs.titan`,
and emitted in `src/titan-compiler/llvm/run_sinks.titan` and `llvm/tails.titan`.

---

## Parser and AST ownership

- `syntax.ExprKind.spread(subject: Expr)` parses prefix `...subject` (distinct
  from bare `...` `ExprKind.dots()` and `#...` `ExprKind.dots_count()`).
- `syntax.ExprKind.subset(receiver: Expr, first: Expr?, last: Expr?)` parses
  the comma-separated subrange form (`...subject[first, last]`,
  `...subject[, last]`, `...subject[first,]`, and `...[first, last]`). A
  subset index (`a[1, 2]`) is never valid standalone—it is accepted only as
  the subject of a trailing spread.

---

## Checker planning

`src/titan-compiler/checker/{expressions,expansion}.titan` validates and plans
every spread against the surrounding context's finite/open demand
([One finite/open result demand](flexible-returns.md#one-finiteopen-result-demand)):

- **Allowed subjects:** dense Arrays (`{T}`, `const {T}`, `const? {T}`),
  exact `{integer: V}` Maps, any of their Option types (`{T}?`, `{integer: V}?`,
  which insert a runtime nil guard before expanding), and variadic `...`
  subranges (`...[first, last]`). Other Map key types, `value`, and C arrays
  are rejected statically.
- **Allowed positions (final item only):** only the **last** positional item
  of a call argument list, `return` statement, `local` declaration,
  assignment, `for ... in` tuple, or Array literal (`{ a, ...xs }`) may
  expand—non-final spreads (`{ 1, ...a, 2 }`) and multiple spreads
  (`{ ...a, ...a }`) are rejected statically (at most 100 explicit
  expressions may precede a trailing spread).
- **Finite vs. open consumers:** a finite consumer inspects only the requested
  element positions (observing each as `T?`, filling `nil` for optional/`value`
  slots and raising for absent required slots). Open sinks preserve the full
  selected runtime range as `T`.

---

## Generated carrier and result run

`lower/runs.titan`, `llvm/run_sinks.titan`, and `titan-runtime/abi3_values.c`
(`titan_tail_extent`) lower spread-bearing expression lists into streaming
**run sinks** without building temporary Lua tables:

- **Array literal sink (`{ a, ...xs }`):** appends prefix items and then the
  trailing spread range directly into the target dense Array backing.
- **Bounds and Map semantics:** ranges are 1-based, closed, and inclusive,
  and are **not** clamped (`first > last` is empty; out-of-range variadic
  slices raise; Map spreads use ordinary `__len` and `__index` metamethods).
- **Call / return / declaration / assignment sink:** streams prefix items and
  the trailing spread directly into fixed destination slots and, for open
  tails, the `TitanVarg*` buffer (`llvm/tails.titan`), checking capacity
  against the 200-element tail ceiling before writing.

- **GC safety:** every GC-bearing element produced during run materialization
  is anchored in the caller's rooted stack frame before any subsequent
  allocating evaluation or adjustment
  ([Values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport)).
