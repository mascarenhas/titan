# Named arguments

Named calls (`f{ b = expr1, a = expr2 }` or `Rec{ y = 1, x = 2 }`) bind
arguments by parameter name while evaluating every argument expression in
**written source order**. In Titan 0.7.0, named arguments are parsed in
`src/titan-compiler/parser/expressions.titan`, resolved in
`src/titan-compiler/checker/calls.titan`, and lowered into ordinary positional
calls before reaching `lower`, `physical`, or `llvm`.

---

## Syntax and declaration parameter names

- `syntax.ExprKind.named_call(callee: Expr, arguments: const {NamedArgument}, opener: source.Span)`
  records each `NamedArgument(name: Identifier, expression: Expr)` in exact
  written source order.
- Parameter names live only on declarations (`types.Callable` / `types.Export`
  in `src/titan-compiler/types.titan`), never on structural `types.Signature`
  function types. Consequently, parameter names affect named-call resolution
  and `TTMD` public interfaces, but never affect structural function-type
  equality, closure adjustment, or `TAK\1` runtime callable keys
  ([Flexible returns: serialization](flexible-returns.md#serialization-and-abi-boundary)).

---

## Checker elaboration

`src/titan-compiler/checker/calls.titan` resolves every `named_call` completely
at check time:

1. **Eligibility:** requires a statically known declaration carrying parameter
   names (a top-level function, record/union method or static, union variant
   constructor, record constructor, or interface method). First-class function
   values (`types.Type.callable`) carry no parameter names and reject named
   calls.
2. **Matching and validation:** checks for duplicate argument names, unknown
   parameter names (formatting `available_parameters` lazily on error only),
   and missing required parameters. Omitted trailing or middle parameters are
   permitted when their declared type accepts `nil` (optional `T?` or `value`),
   in which case the checker synthesizes an explicit `nil` argument.
3. **Source-order normalization:** when written argument order differs from
   declaration parameter order, `checker` preserves exact left-to-right
   evaluation order by recording the evaluation sequence on the elaborated
   call plan so `lower/expressions.titan` evaluates every argument expression
   in source order into SSA values / rooted temporary slots
   ([Values and GC](values-and-gc.md#calls-c-only-inputs-immediate-result-roots-and-vm-transport))
   before passing them positionally to the callee.

Because named calls normalize completely to positional calls during lowering,
native bodies, `_titanentry_lua`, `_titanentry_strict`, and `TAK\1` keys carry
zero named-argument runtime overhead.
