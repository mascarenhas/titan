# Record constructors

Calling a record type (`Point(1, 2)` or `Point{ x = 1, y = 2 }`) constructs a
new instance using either the default field constructor or an explicit
`function Point.new(...)` override. In Titan 0.7.0, record construction is
handled by `src/titan-compiler/checker/records.titan`, `checker/calls.titan`,
`llvm/records.titan`, `llvm/provider.titan`, and `titan-runtime/abi3_values.c`.

---

## Declaration staging and call lowering

`checker/records.titan` stages record declarations before checking function
bodies:

1. **Default constructor:** every `record` with no `local` fields automatically
   exposes a default constructor taking its declared fields in order (usable
   both positionally `Rec(a, b)` and with named arguments `Rec{ a = 1, b = 2 }`).
   A record with `local` fields allows raw literal construction only inside its
   own declaring module (or across direct `.titan` source imports).
2. **`Rec.new` override:** defining `function Rec.new(...): Rec` (static
   method on `Rec`) replaces the public call-expression target `Rec(...)` while
   keeping `return { f = ... }` raw literal construction available inside the
   declaring module (`checker/records.titan`).
3. **Call lowering:** `checker/calls.titan` desugars `Rec(...)` directly into
   either a raw record allocation or a call to `Rec.new`, so downstream
   `lower`, `physical`, and `llvm` treat constructor calls uniformly as
   allocation or ordinary static calls.

---

## Lua namespace calls

In `llvm/provider.titan` and `titan-runtime/abi3_values.c`:

- Each record installs a canonical metatable (`mt`) and a statics namespace
  table (`statics`) via `abi.Helper.record_install()`.
- `finish_nominal` (`titan-runtime/abi3_values.c:800–826`) links the two
  tables bidirectionally: it sets the **proxy metatable's** `TITAN_MT_STATICS`
  entry to the instance metatable and the **instance metatable's**
  corresponding entry to the proxy, while the proxy metatable's `__call`
  dispatches `m.Rec(...)` from Lua through the record's public constructor
  (either the compiler-generated default constructor `_titanentry_lua` or the
  user's `Rec.new` override).
- Calling a record constructor from Lua applies coercive `_titanentry_lua`
  argument checks and returns the allocated `Udata`.

---

## Semantic metadata and separate providers

`types.Export.record_type(owner, fields, literal, constructor, scheme)`
serializes into `TTMD` public interfaces (`src/titan-compiler/metadata/`):

- `literal` and `constructor` are separate: `literal` records whether raw
  record-literal construction is permitted publicly (blocked when a record has
  `local` fields), while `constructor` records the optional public callable
  constructor (a public `Rec.new` override can coexist with `local` fields).

- `TitanReflectionModule` (`llvm/reflection.titan`) records the public
  constructor metadata (`public_constructor`) for `titan.reflect` runtime
  construction without evaluating Lua chunks.
- `TitanRuntimeModule` verifies record field layouts and constructor `TAK\1`
  keys at dynamic provider load time (see
  [Binary compatibility](binary-compatibility.md)).
