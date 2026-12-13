# JavaScript bindings (`titan.browser`)

`titan.browser` is the browser-only bridge connecting WebAssembly programs
compiled with `--target browser` to host JavaScript values, callbacks,
reflection, bulk byte buffers, and DOM events. See
[WebAssembly and the Browser Target](browser-target.md) (its
[complete application](browser-target.md#a-complete-application) and
[`.d.ts` binding generator](browser-target.md#generating-typed-bindings-from-dts))
for image lifecycle, loader options, offline binding generation, and deployment.

- **Import:** `local browser = import "browser"` (Titan) · `require "titan.browser"` (Lua)
- **Targets:** Browser only (`--target browser`; depends only on `gc`, with no libuv requirement)

| Topic | Sections |
| --- | --- |
| Core bridge & marshalling | [Quick example](#quick-example), [Public surface and marshalling](#public-surface-and-marshalling), [Copying typed values](#copying-typed-values) |
| Handles, callables, errors & requests | [JavaScript values](#javascript-values), [Callables and pinning](#callables-and-pinning), [Errors](#errors), [Requests and listeners](#requests-and-listeners) |
| Structured values & reflection | [Safe integers](#safe-integers), [Outbound options bags](#outbound-options-bags), [Capability-attenuated reflection](#capability-attenuated-reflection) |
| Bulk buffers, async & DOM events | [Bulk byte transfer](#bulk-byte-transfer), [Promise async wrappers](#promise-async-wrappers), [Synchronous JavaScript callbacks](#synchronous-javascript-callbacks), [Coalescing DOM event adapters](#coalescing-dom-event-adapters), [Handle scopes](#handle-scopes) |
| Low-level runtime & C interop | [Reserved SDK bindings](#reserved-sdk-bindings), [Driver interface (low-level)](#driver-interface-low-level), [Synchronous C callbacks](#synchronous-c-callbacks), [State close and C SDK](#state-close-and-c-sdk) |

## Quick example

Look up explicit host bindings with `browser.binding`, call JavaScript with
`BrowserValue` arguments, and export a stateful Titan closure that JavaScript
invokes later:

```titan
local browser = import "browser"

local type Value = browser.BrowserValue

local function expect_integer(v: Value): integer
  case v
  when is_integer(n) then return n
  end
  raise "expected an integer BrowserValue"
end

function main(_args: {string}): integer
  local count = 0
  local set_text = browser.binding("set_text")
  defer set_text:close()
  local register = browser.binding("on_increment")
  defer register:close()

  set_text:call(Value.is_string("Count: 0"))

  local increment = function(...: Value): Value
    count = count + expect_integer(...[1])
    local label = browser.binding("set_text")
    defer label:close()
    label:call(Value.is_string("Count: " .. count))
    return Value.is_integer(count)
  end
  register:call(Value.is_callable(increment))
  return 0
end
```

The host page supplies `bindings` to `create(options)` and invokes the exported
callable as an async operation (general JavaScript calls into Titan always
return Promises, because allocation can run finalizers or coroutine cleanup):

```javascript
import create from "./out/counter.mjs";

const label = document.querySelector("#count");
let increment;
const instance = create({
  bindings: {
    set_text(text) { label.textContent = text; },
    on_increment(fn) { increment = fn; },
  },
});
try {
  await instance.run([]);
  await increment.call(1n); // Count: 1
  await increment.call(4n); // Count: 5
} finally {
  await instance.dispose();
}
```

Always await `instance.dispose()` in `finally` to release pinned handles and
run state finalizers.

## Public surface and marshalling

```text
record BrowserHandle
record BrowserRequest
record BrowserPin
record BrowserSyncCallback
record BrowserOptions
record HandleScope
record DomEventSpec
record DomEventConfig
record BrowserError
  const message: string
  const thrown: BrowserHandle
end

union BrowserValue
  is_nil()
  is_boolean(boolean)
  is_integer(integer)
  is_float(float)
  is_string(string)
  is_bytes(string)
  is_handle(BrowserHandle)
  is_callable(function (...: BrowserValue): BrowserValue)
  is_sync_callable(BrowserSyncCallback)
  is_options(BrowserOptions)
end

function binding(name: string): BrowserHandle
function BrowserHandle:call(...: BrowserValue): BrowserValue
function BrowserHandle:close()
function BrowserError:close()
```

Host bindings come strictly from `create({ bindings })`; names are looked up
literally rather than evaluated as global expressions, and methods needing a
specific `this` receiver must be bound by the host. `binding(name)` returns a
`BrowserHandle` for the exact supplied value (including `false`, `0`, `null`,
and `undefined`).

Values cross the JavaScript boundary as `BrowserValue` by runtime type:

| JavaScript | `BrowserValue` | JavaScript (returned) |
| --- | --- | --- |
| `undefined`, `null` | `is_nil()` | `null` |
| `boolean` | `is_boolean(boolean)` | `boolean` |
| `BigInt` (signed 64-bit, range checked) | `is_integer(integer)` | `BigInt` |
| `Number` | `is_float(float)` | `Number` (`NaN` and `-0` preserved) |
| `string` (well-formed UTF-16) | `is_string(string)` (UTF-8) | `string` (UTF-8 decoded) |
| `Uint8Array` | `is_bytes(string)` (copied) | `Uint8Array` (copied) |
| Titan async callable wrapper | `is_callable(fn)` (original function) | Same wrapper |
| `BrowserSyncCallback` wrapper (outbound) | `is_sync_callable(BrowserSyncCallback)` | Stable synchronous JS function |
| `BrowserOptions` bag (outbound only) | `is_options(BrowserOptions)` | Null-prototype plain JS object |
| Any other value (objects, Arrays, JS functions, Promises) | `is_handle(BrowserHandle)` | Underlying JS value |

Marshalling rules:

- `target:call(...)` returns one `BrowserValue`; inspect it with `case`.
- Integers cross strictly as signed 64-bit `BigInt` (even below 2^53: write
  `5n` in JavaScript). A JavaScript `Number` always arrives as `is_float`, and
  out-of-range `BigInt` values raise `TypeError`.
- `is_string` requires well-formed UTF-16 from JavaScript (`isWellFormed()`;
  lone surrogates raise `TypeError`) and valid UTF-8 from Titan.
- `is_bytes` copies arbitrary binary bytes (including empty buffers, embedded
  NULs, and non-UTF-8 bytes) to and from `Uint8Array`.
- `is_options` is outbound only: JavaScript objects returned to Titan always
  arrive as `is_handle`, never as `is_options`.
- A JavaScript `Promise` returned by a binding arrives as `is_handle`. Holding
  the handle does not observe rejections; attach rejection handling on the host
  side or pass it to [`await_promise`](#promise-async-wrappers) when needed.

## Copying typed values

Use [`protobuf.portable`](standard-library-protobuf.md#portable-codecs) when
JavaScript needs typed copies of Titan records, unions, and Arrays instead of
opaque handles. Pass `codec:describe()` and `codec:encode(...)` bytes to a
binding; the SDK's standalone `titan-protobuf.mjs` generates matching
JavaScript classes without loading Titan modules.

Save this program as `app.titan`:

```titan
local browser = import "browser"
local protobuf = import "protobuf"
local reflect = import "reflect"
local io = import "io"

local type Value = browser.BrowserValue

record Point
  x: float
  y: float
end

local codec = protobuf.portable({
  reflect.Type.is_named(reflect.NamedType("app.Point")),
  reflect.Type.is_string(),
}, nil, {"2"})

function main(_args: {string}): integer
  local target = browser.binding("publish")
  defer target:close()
  local result = target:call(Value.is_string(codec:describe()),
    Value.is_bytes(codec:encode(Point(1.0, 2.0), "origin")))
  case result
  when is_bytes(bytes) then
    local point: Point, label: string = codec:decode(bytes)
    io.print(point.x, point.y)
    io.print(label)
  else
    raise "publish must return encoded bytes"
  end
  return 0
end
```

Build and copy the peer from `$PREFIX`:

```sh
titanc --target browser --tree . -o out --exe out/app.mjs app
cp "$PREFIX/lib/titan-browser/0.6/titan-protobuf.mjs" .
```

Host page (`index.html`, served over HTTP to a JSPI-capable browser):

```html
<!doctype html>
<meta charset="utf-8">
<title>Copied Titan values</title>
<pre id="output"></pre>
<script type="module">
  import create from "./out/app.mjs";
  import { portable } from "./titan-protobuf.mjs";

  const output = document.getElementById("output");
  const text = new TextDecoder();
  let codec;
  const instance = create({
    stdout: chunk => { output.textContent += text.decode(chunk); },
    bindings: {
      publish(description, bytes) {
        codec ??= portable(description);
        const [point, label] = codec.decode(bytes);
        const Point = codec.types["app.Point"];
        if (!(point instanceof Point)) throw new TypeError("expected Point");
        return codec.encode(new Point(point.x + 1, point.y), label);
      },
    },
  });
  try { await instance.run([]); }
  finally { await instance.dispose(); }
</script>
```

`encode` takes one argument per declared root field and `decode` returns a
JavaScript Array in field order:

| Titan value / declared type | JavaScript representation |
| --- | --- |
| `nil` or absent Option | `null` |
| `boolean` | `boolean` |
| `integer` | Signed 64-bit `BigInt` |
| `float` | `Number` (`NaN` and `-0` preserved) |
| Unmarked `string` | `Uint8Array` |
| `string` marked in `text` | `string` (strict UTF-8/UTF-16 checked) |
| Array | `Array` (holes decode as `null`; `const` Arrays are `Object.freeze`'d) |
| Public record | Instance of `codec.types[qualifiedName]` |
| Public union variant | Instance of `codec.types[qualifiedName].variants[variantName]` |

Record and variant constructors take fields or parts in declaration order
(missing arguments default to `null`; extra arguments throw `TypeError` with
code `type_mismatch`). Plain objects are not accepted as nominals; subclasses
of generated classes encode as their base nominal. Share class tables across
codecs by passing `first.types` as the second argument to
`portable(description, first.types)` when descriptions match identically.

Send live JavaScript handles or Titan callables as separate `is_handle` /
`is_callable` arguments alongside `is_bytes(bytes)` rather than inside encoded
data.

### Copy errors

`titan-protobuf.mjs` throws `TypeError` with `code` (`invalid_utf8`,
`type_mismatch`, `integer_range`, `missing_field`, `unknown_type`,
`unknown_variant`, `cycle`, `limit_exceeded`, `malformed_wire`,
`invalid_description`) and a JSON-style `path` (for example `$[1]["label"]`).
The JavaScript peer accepts canonical Titan output and strictly rejects
protobuf groups, mismatched wire types in repeated scalars, and invalid UTF-8
in dynamic nominal names.

Peer errors thrown in a binding reach Titan as catchable `BrowserError` values
(keeping `code` and `path` on `thrown`), and Titan codec errors reject the
JavaScript call with `TITAN_BROWSER_TITAN` (with [protobuf error
paths](standard-library-protobuf.md#errors)) without poisoning the instance.

## JavaScript values

Each `BrowserHandle` owns one state-local JavaScript reference. Call
`handle:close()` explicitly with `defer` (closing an already-closed handle is a
no-op); unreachable handles also release via a reachability finalizer, and
state close retires all remaining handles.

A closed handle cannot be called or passed as an argument, handles from another
instance or Lua state are rejected, and slot reuse never revives a closed
handle. `null` and `undefined` returned by `binding(name)` or thrown as
exceptions are ordinary live handles.

## Callables and pinning

A Titan `function(...: BrowserValue): BrowserValue` crosses to JavaScript via
`BrowserValue.is_callable(fn)` (or as `start`, `listen`, `invoke_async`,
`call_async`, `await_promise`, `listen_dom_events`, `listen_raf`, or
`listen_resize` callbacks). Each exported function receives one pin slot and
one JavaScript wrapper per Lua state (`w1 === w2`), and passing that wrapper
back to Titan recovers the original function—preserving shared mutable capture
cells without copying.

A callable stays pinned while any holder is active:

| Holder | Released when |
| --- | --- |
| JavaScript wrapper | `wrapper.release()` is called (synchronously via `release_callable`) |
| One-shot request (`start`, `invoke_async`, `call_async`, `await_promise`) | `completion`/`failure` returns or raises, or the request cancels/closes |
| Listener (`listen`, `listen_dom_events`, `listen_raf`, `listen_resize`) | The request cancels or closes (including automatic close on `AbortSignal` termination) |
| [`BrowserPin`](#synchronous-c-callbacks) | The pin closes or is collected |

[`BrowserSyncCallback`](#synchronous-javascript-callbacks) allocates its own
explicit-lifetime synchronous slot and is never shared with `is_callable` pins.

State close releases all remaining holds. `wrapper.release()` invalidates the
wrapper immediately and drops its hold synchronously via the bridge's
`release_callable` entry without disturbing other holders; exporting the same
function again creates a fresh wrapper. If a binding call fails during argument
marshalling before entering JavaScript, provisional pins created for that call
roll back automatically.

Because JavaScript and Lua garbage collectors do not trace across heaps, break
cross-heap reference cycles explicitly with `wrapper.release()`, `handle:close()`,
or `instance.dispose()`.

Calling `instance.call(wrapper, ...args)` or `wrapper.call(...args)` resolves
to the single decoded `BrowserValue` (adopting any returned Promise/thenable
handle, while bridge admission and `dispose()` depend only on the Wasm call's
return). A Titan raise rejects the Promise with `TITAN_BROWSER_TITAN`, the
error message, and the captured Titan traceback.

## Errors

`BrowserError` carries read-only `message: string` and `thrown: BrowserHandle`
retaining the exact thrown JavaScript value (`Error`, string, `null`,
`undefined`, etc.). Call `failure:close()` when finished with `thrown`:

```titan
local browser = import "browser"

function try_announce(message: string): boolean
  local target = browser.binding("announce")
  defer target:close()
  do
    target:call(browser.BrowserValue.is_string(message))
  catch
    if error is browser.BrowserError then
      local failure: browser.BrowserError = error
      failure:close()
      return false
    end
    raise
  end
  return true
end
```

If handle creation itself fails (such as out of memory or handle-identity
exhaustion), Titan raises a plain diagnostic string and keeps the instance
usable. Uncaught Titan raises reject JavaScript calls with
`TITAN_BROWSER_TITAN` ([loader API](browser-target.md#the-loader-api)). Traps,
aborts, and protocol errors poison the instance instead.

Calling `instance.call()`, `callTask()`, or `drain()` synchronously inside an
active binding import returns a rejected `TITAN_BROWSER_REENTRY` Promise.
Outside any import while a drive is active, calls queue for the driver
([calls during a drive](browser-target.md#calls-during-a-drive)).

## Requests and listeners

```text
function BrowserHandle:start(
    completion: function(...: BrowserValue): BrowserValue,
    failure: function(...: BrowserValue): BrowserValue,
    ...: BrowserValue): BrowserRequest
function BrowserHandle:listen(
    completion: function(...: BrowserValue): BrowserValue,
    failure: function(...: BrowserValue): BrowserValue,
    ...: BrowserValue): BrowserRequest
function BrowserRequest:cancel()
function BrowserRequest:close()
function failure_text(message: BrowserValue, thrown: BrowserValue): string?
```

`start` and `listen` invoke the host binding synchronously and pin `completion`
and `failure` until the request retires:

- **`start` (one-shot):** The binding returns either
  `{ kind: "detachable", promise, cancel? }` (for work that may stay pending
  past disposal) or `{ kind: "retained", promise, cancel? }` (for work
  guaranteed to settle that requires retained ownership until settlement).
  `completion` receives the single settled `BrowserValue`; `failure` receives
  `(is_string(message), is_handle(thrown))`.
- **`listen` (multi-event):** The binding returns
  `{ kind: "listener", subscribe(emit): unregister }`. Each `emit(...args)`
  enqueues arguments for `completion` in FIFO order without entering Titan
  inline; `unregister` is idempotent. Cancelling or closing a listener inside a
  callback suppresses remaining events in the current batch.
- **Marshalling failures and `failure_text`:** Unmarshallable settlement or
  emission values route to `failure` with the marshalling `TypeError` as
  `thrown`. `failure_text(message, thrown)` closes `thrown` if it is a handle
  and returns `message` if it is a string (otherwise `nil`). Exceptions thrown
  by `completion`/`failure` themselves route to `onNotificationError`.

On an idle instance, `instance.drain()` delivers one FIFO batch; during an
active drive, the driver delivers queued events between turns. After
`instance.dispose()` begins, in-flight events keep delivering while Runtime
cleanup runs, while new `start`/`listen` calls raise `BrowserError` with
`"browser state is closing"`. [Page unload](browser-target.md#page-unload)
can cut cleanup short without waiting for retained work to settle.

## Safe integers

JavaScript APIs such as Canvas, WebGL, and DOM attributes expect IEEE-754
`Number` values rather than `BigInt`. `BrowserValue.safe_int` and
`BrowserValue:as_safe_int` convert integers within the exact IEEE-754 safe
integer range `[-9007199254740991, 9007199254740991]` (`±(2^53 - 1)`):

```text
function BrowserValue.safe_int(n: integer): BrowserValue
function BrowserValue:as_safe_int(): integer?
```

- `BrowserValue.safe_int(n)` raises if `n` lies outside `±(2^53 - 1)` and
  otherwise returns `BrowserValue.is_float(n as float)`, which marshals as a
  JavaScript `Number` without precision loss.
- `v:as_safe_int()` returns the exact `integer` when `v` is `is_integer(n)`
  within `±(2^53 - 1)` or `is_float(x)` where `x` is finite, integral, and
  within `±(2^53 - 1)`; otherwise it returns `nil` (for non-numeric values,
  fractional floats, `NaN`, infinities, and out-of-range numbers).

## Outbound options bags

`BrowserOptions` builds a validated, outbound-only plain JavaScript object for
dictionary arguments (such as WebIDL option bags) without allocating temporary
JS handles.

```text
function BrowserOptions.new(): BrowserOptions
function BrowserOptions:set(key: string, val: BrowserValue): BrowserOptions
function BrowserOptions:set_null(key: string): BrowserOptions
function BrowserOptions:set_boolean(key: string, val: boolean): BrowserOptions
function BrowserOptions:set_integer(key: string, val: integer): BrowserOptions
function BrowserOptions:set_safe_int(key: string, val: integer): BrowserOptions
function BrowserOptions:set_float(key: string, val: float): BrowserOptions
function BrowserOptions:set_string(key: string, val: string): BrowserOptions
function BrowserOptions:set_bytes(key: string, val: string): BrowserOptions
function BrowserOptions:set_handle(key: string, val: BrowserHandle): BrowserOptions
function BrowserOptions:set_options(key: string, val: BrowserOptions): BrowserOptions
function BrowserOptions:set_opt_boolean(key: string, val: boolean?): BrowserOptions
function BrowserOptions:set_opt_integer(key: string, val: integer?): BrowserOptions
function BrowserOptions:set_opt_safe_int(key: string, val: integer?): BrowserOptions
function BrowserOptions:set_opt_float(key: string, val: float?): BrowserOptions
function BrowserOptions:set_opt_string(key: string, val: string?): BrowserOptions
function BrowserOptions:set_opt_bytes(key: string, val: string?): BrowserOptions
function BrowserOptions:set_opt_handle(key: string, val: BrowserHandle?): BrowserOptions
function BrowserOptions:set_opt_options(key: string, val: BrowserOptions?): BrowserOptions
function BrowserOptions:len(): integer
```

Every setter returns `self` for chaining. `set_null(key)` emits an own property
whose value is JavaScript `null`; the `set_opt_*` helpers omit `key` completely
when `val` is `nil`. `len()` returns the count of top-level entries.

### Bounded options bags

`BrowserOptions:set` enforces fixed structural bounds before modifying the bag
(if validation or allocation raises, the bag remains unchanged):

- **Keys:** Valid UTF-8, at most **256** UTF-8 bytes, never `"__proto__"`, and
  never duplicated within the same bag.
- **Total pairs:** At most **64** total key-value entries across a bag and its
  nested child bags.
- **Nesting depth:** At most **2** levels. A top-level bag may contain flat
  depth-1 child bags via `set_options` or `set_opt_options`, and child bags are
  shallow-snapshotted on insertion so later mutations to the child do not alter
  the parent. Inserting a bag into itself or inserting a bag that already holds
  a nested bag raises.
- **Values:** Callables (`is_callable` and `is_sync_callable`) are rejected, and
  `is_string` values must be valid UTF-8. Handle liveness and Lua-state
  ownership for `is_handle` entries are checked when the bag is marshalled to
  JavaScript.

On the JavaScript side, the loader decodes an options bag into a null-prototype
plain object (`Object.create(null)`) with own enumerable data properties.

## Capability-attenuated reflection

`BrowserHandle` exposes eight synchronous reflection operations that run
against JavaScript objects, constructors, and 1-hop property paths without
hand-written per-method JS glue:

```text
function BrowserHandle:get(member: string): BrowserValue
function BrowserHandle:set(member: string, val: BrowserValue)
function BrowserHandle:invoke(member: string, ...: BrowserValue): BrowserValue
function BrowserHandle:construct(...: BrowserValue): BrowserHandle
function BrowserHandle:instance_of(ctor: BrowserHandle): boolean
function BrowserHandle:get_path(first: string, second: string): BrowserValue
function BrowserHandle:set_path(first: string, second: string, val: BrowserValue)
function BrowserHandle:invoke_path(first: string, second: string, ...: BrowserValue): BrowserValue
```

- `get`, `set`, and `invoke` read, write, or invoke a manifest-authorized
  member on `self`.
- `construct(...)` invokes a constructor handle authorized for `construct` and
  returns the new `BrowserHandle`.
- `instance_of(ctor)` evaluates `self instanceof ctor` when `self` carries
  reflection capability and `ctor` is authorized for `instanceof`.
- `get_path`, `set_path`, and `invoke_path` execute a 1-hop operation
  (`self[first][second]`, `self[first][second] = val`, or
  `self[first][second](...)`) without allocating an intermediate `BrowserHandle`;
  both hops must be authorized by the reflection manifest.

Reflection is **closed by default** and **manifest-only** (there is no
unrestricted mode). Calling any reflection method on an instance created
without `create({ reflection })` raises a capability error. Most projects
generate the exact least-privilege manifest automatically with
[`titan-dts-gen`](browser-target.md#generating-typed-bindings-from-dts).

### Reflection manifest schema

Pass `reflection` to `create({ reflection })` as either a single version-1
manifest object or a non-empty array of version-1 manifests (compiled and
merged once in `create()`; unknown keys or conflicting policies throw
`TypeError` synchronously):

| Top-level key | Type | Purpose |
| --- | --- | --- |
| `version` | `1` (required) | Schema version; must equal `1`. |
| `brands` | `Array<Brand>` | Prototype, constructor, target, or nominal brand rules. |
| `bindingCaps` | `{ [name]: { nominalBrand?, caps?, construct?, awaitPolicy? } }` | Initial capabilities, nominal brand tag, constructor opt-out (`construct: false`), and `awaitPolicy` granted to `browser.binding(name)`. |
| `bindingPolicies` | `{ [name]: BindingPolicy }` | Argument validation (`argBrands`, `argCaps`, `acceptsOpaque`) and return egress policy (`returnCaps`, `resultBrand`, `callableReturn`, `passableFnReturn`, `opaqueReturn`, `declassifyReturn`, `awaitPolicy`) for synchronous `binding:call(...)`. |
| `bindingsAsync` | `{ [name]: AsyncBindingPolicy }` | Promise ownership (`ownership: "detachable" | "retained"`), `AbortSignal` wiring (`signalArg`, `signalProp`), and shared argument/return egress policy for `binding:call_async(...)`. |

Shared security predicates (`acceptsOpaque`, `returnCaps`, `resultBrand`,
`callableReturn`, `passableFnReturn`, `opaqueReturn`, `awaitPolicy`,
`argBrands`, `argCaps`) are normalized across `bindingPolicies` and
`bindingsAsync` so synchronous and asynchronous calls on the same binding
enforce identical authority.

Each entry in `brands` specifies an optional `id` string, **exactly one**
anchor, and instance operation arrays (`get`, `set`, `invoke`, `invokeAsync`):

| Brand anchor | Accepted value | Extra brand fields |
| --- | --- | --- |
| `ctor` | JavaScript constructor function (forbidden: `Object`, `Function`, `Proxy`, `Reflect`, `eval`, `AsyncFunction`, `GeneratorFunction`, `AsyncGeneratorFunction`, or any constructor whose `.prototype` is missing, `Object.prototype`, or `Function.prototype`). Registers instance rules on `ctor.prototype`. | `construct` (`boolean` or policy object), `instanceof` (`boolean`), `call` (`boolean`), `staticGet`, `staticSet`, `staticInvoke`, `staticInvokeAsync` |
| `prototype` | Prototype object (never `Object.prototype` or `Function.prototype`). | None |
| `target` | One specific object or function identity (never `globalThis` or a forbidden constructor). | None |
| `nominal` | Non-empty brand name string attached via `resultBrand` or `bindingCaps[name].nominalBrand`; dispatches own data properties and own methods only. | None |

Each entry in `get`, `set`, `invoke`, `invokeAsync` (and their `static*`
equivalents) is either a member name string or a descriptor object
`{ name, ... }`. Forbidden member names (`__proto__`, `prototype`,
`constructor`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`,
`__lookupSetter__`) are rejected at manifest compile time and at runtime.

| Descriptor option | Applies to | Purpose |
| --- | --- | --- |
| `resultBrand`, `returnCaps`, `awaitPolicy` | Member, `construct`, `bindingPolicies`, `bindingsAsync` | Grant nominal brand tag, named capabilities, or nested `Promise` fulfillment egress policy. |
| `callableReturn`, `passableFnReturn` | Member, `bindingPolicies`, `bindingsAsync` | Grant callable/passable-function rights on returned function handles (not allowed on `construct`). |
| `opaqueReturn` | Member, `construct`, `bindingPolicies`, `bindingsAsync` | Return a zero-capability opaque handle (mutually exclusive with `returnCaps`, `resultBrand`, `callableReturn`, `passableFnReturn`, and `declassifyReturn`). |
| `declassifyReturn` | `bindingPolicies` only | Mutually exclusive with `opaqueReturn`; grants reflection (plus callable and passable-function rights when the value is a function) along with any configured `returnCaps`, `resultBrand`, and `awaitPolicy` to an object or function returned by that binding. |
| `acceptsOpaque` | `bindingPolicies`, `bindingsAsync` | Permit passing opaque handles as arguments to that binding. |
| `argBrands` | Member, `construct`, `bindingPolicies`, `bindingsAsync` | Maps non-negative argument index strings (`"0"`, `"1"`, …) to a brand name string or `{ anyOf: string[], nullable?: boolean, optional?: boolean }`. |
| `argCaps` | Member, `construct`, `bindingPolicies`, `bindingsAsync` | Maps non-negative argument index strings to arrays of required capability names. |
| `own` | `invoke`, `invokeAsync` | Permit dispatching an own data function on the target. |
| `createOwn` | `set` | Allow defining a new own data property on an extensible object. |
| `accessor` | `get`, `set` | Required (`true`) to invoke an own accessor on a `target` anchor. |
| `optional` | `get` | Allow a missing own data property to return `undefined` (`is_nil()`) provided no prototype up to depth 32 shadows it. |
| `ownership`, `signalArg`, `signalProp` | `invokeAsync`, `staticInvokeAsync`, `bindingsAsync` | Set Promise ownership (`"detachable"` default, or `"retained"`) and `AbortController` signal injection (`signalArg` index or `null`, `signalProp` default `"signal"`). |

Manifest-grantable capability names (`returnCaps`, `argCaps`, `bindingCaps.caps`):

| Capability | Authorizes |
| --- | --- |
| `bufferRead` | `typed_array_byte_length`, `typed_array_length`, `typed_array_read_bytes`, `typed_array_subarray` |
| `bufferWrite` | `typed_array_write_bytes`, `typed_array_write_byte_range`, `typed_array_write_owned_*` |
| `domObserve` | `listen_dom_events`, `listen_resize` |
| `domPrevent` | `prevent_default`, `prevent_codes`, `stop_propagation` in `listen_dom_events` |
| `domExtract` | `ignore_selector`, `match_selector`, `extract_attr` in `listen_dom_events` |
| `construct` | `BrowserHandle:construct`, `BrowserHandle:instance_of` |
| `await` | `BrowserHandle:await_promise` |

**Default capabilities (without vs. with `create({ reflection })`):**

- **Without `reflection`:** Non-function handles obtained directly from
  `browser.binding(name)` automatically receive argument-passing, `await`,
  `bufferRead`, `bufferWrite`, `domObserve`, `domPrevent`, and `domExtract`
  rights; function bindings receive call, argument-passing, function-passing,
  and `await` rights. Handles returned by calls or request settlements receive
  only argument-passing and `await` rights (plus call/function-passing for
  functions), and handles created by `typed_array_alloc` / `typed_array_from_*`
  receive argument-passing, `bufferRead`, and `bufferWrite`. Consequently,
  without a reflection manifest, `listen_dom_events` and `listen_resize` work
  only on targets obtained directly from `browser.binding(name)`, not on
  elements returned from a binding call.
- **With `reflection`:** Handles from `browser.binding(name)` receive
  argument-passing and reflection rights (plus call and function-passing for
  functions, and `construct` for manifest-authorized constructors unless
  `bindingCaps[name].construct === false`), together with any capabilities
  explicitly listed in `bindingCaps[name].caps`.

Prototype-anchored methods and accessors are pinned at manifest compile time
and checked for prototype-chain shadowing before every invocation.

## Bulk byte transfer

`titan.browser` separates bulk byte transfer into two modes so numeric arrays,
pixel buffers, and blobs cross the Wasm/JS boundary without extra copies or
dangling Wasm memory views.

### Mode 1: Retained TypedArrays

Mode 1 allocates JS-owned `TypedArray` handles whose backing `ArrayBuffer`
survives Wasm `memory.grow()` and Lua GC:

```text
const TYPED_U8: integer = 1          -- Uint8Array
const TYPED_U8_CLAMPED: integer = 2  -- Uint8ClampedArray
const TYPED_I8: integer = 3          -- Int8Array
const TYPED_I16: integer = 4         -- Int16Array
const TYPED_U16: integer = 5         -- Uint16Array
const TYPED_I32: integer = 6         -- Int32Array
const TYPED_U32: integer = 7         -- Uint32Array
const TYPED_F32: integer = 8         -- Float32Array
const TYPED_F64: integer = 9         -- Float64Array

function typed_array_alloc(kind: integer, elem_count: integer): BrowserHandle
function typed_array_from_bytes(kind: integer, bytes: string): BrowserHandle
function typed_array_from_owned_u8(kind: integer, src: owned unsigned char[],
    byte_offset: integer?, byte_length: integer?): BrowserHandle
function typed_array_from_owned_f32(src: owned float[],
    src_offset: integer?, count: integer?): BrowserHandle
function typed_array_byte_length(handle: BrowserHandle): integer
function typed_array_length(handle: BrowserHandle): integer
function typed_array_read_bytes(handle: BrowserHandle,
    byte_offset: integer?, byte_length: integer?): string
function typed_array_subarray(handle: BrowserHandle,
    begin: integer, finish: integer?): BrowserHandle
function typed_array_write_bytes(dst: BrowserHandle, elem_offset: integer, src: string)
function typed_array_write_byte_range(dst: BrowserHandle, byte_offset: integer, src: string)
function typed_array_write_owned_u8(dst: BrowserHandle, elem_offset: integer,
    src: owned unsigned char[], src_offset: integer?, count: integer?)
function typed_array_write_owned_i8(dst: BrowserHandle, elem_offset: integer,
    src: owned signed char[], src_offset: integer?, count: integer?)
function typed_array_write_owned_i16(dst: BrowserHandle, elem_offset: integer,
    src: owned short[], src_offset: integer?, count: integer?)
function typed_array_write_owned_u16(dst: BrowserHandle, elem_offset: integer,
    src: owned unsigned short[], src_offset: integer?, count: integer?)
function typed_array_write_owned_i32(dst: BrowserHandle, elem_offset: integer,
    src: owned int[], src_offset: integer?, count: integer?)
function typed_array_write_owned_u32(dst: BrowserHandle, elem_offset: integer,
    src: owned unsigned int[], src_offset: integer?, count: integer?)
function typed_array_write_owned_f32(dst: BrowserHandle, elem_offset: integer,
    src: owned float[], src_offset: integer?, count: integer?)
function typed_array_write_owned_f64(dst: BrowserHandle, elem_offset: integer,
    src: owned double[], src_offset: integer?, count: integer?)
```

- Fresh handles from `typed_array_alloc` and `typed_array_from_*` carry both
  `bufferRead` and `bufferWrite` capabilities (plus reflection capability when
  reflection is active).
- Read helpers (`typed_array_byte_length`, `typed_array_length`,
  `typed_array_read_bytes`, `typed_array_subarray`) require `bufferRead`,
  reject detached buffers and views backed by Wasm linear memory, and preserve
  capabilities on `typed_array_subarray` without ever minting write access on a
  read-only handle.
- Write helpers require `bufferWrite`. `typed_array_write_bytes` writes at
  element index `elem_offset` and requires `#src` to be an exact multiple of
  the destination element width; `typed_array_write_byte_range` writes at raw
  `byte_offset`; each `typed_array_write_owned_*` checks that `dst` has the
  expected `TypedArray` kind and copies little-endian bytes bit-for-bit.

### Mode 2: Zero-copy leaf browser sinks

Mode 2 feeds Titan `string`, counted `owned` C-array slices, or raw C pointers
directly to browser leaf sinks without creating an intermediate JS `TypedArray`
handle:

```text
function blob_from_bytes(src: string, mime_type: string?): BrowserHandle
function blob_from_owned_u8(src: owned unsigned char[],
    byte_offset: integer?, byte_length: integer?, mime_type: string?): BrowserHandle
function image_data_from_rgba(width: integer, height: integer, rgba: string): BrowserHandle
function image_data_from_owned_rgba(width: integer, height: integer,
    src: owned unsigned char[], byte_offset: integer?): BrowserHandle
function webgl_buffer_sub_data(gl: BrowserHandle, target: integer,
    dst_byte_offset: integer, src: string)
function webgl_buffer_sub_data_f32(gl: BrowserHandle, target: integer,
    dst_byte_offset: integer, src: owned float[],
    src_offset: integer?, count: integer?)
function webgl_tex_sub_image_2d(gl: BrowserHandle, target: integer, level: integer,
    xoffset: integer, yoffset: integer, width: integer, height: integer,
    format: integer, pixel_type: integer, src: string)
function webgl_tex_sub_image_2d_u8(gl: BrowserHandle, target: integer, level: integer,
    xoffset: integer, yoffset: integer, width: integer, height: integer,
    format: integer, pixel_type: integer, src: owned unsigned char[],
    byte_offset: integer?, byte_length: integer?)
function webgl_tex_sub_image_2d_f32(gl: BrowserHandle, target: integer, level: integer,
    xoffset: integer, yoffset: integer, width: integer, height: integer,
    format: integer, pixel_type: integer, src: owned float[],
    src_offset: integer?, count: integer?)
function webgl_read_pixels_u8(gl: BrowserHandle, x: integer, y: integer,
    width: integer, height: integer, format: integer, pixel_type: integer,
    dst: owned unsigned char[], byte_offset: integer?, byte_length: integer?)
function canvas_put_image_data_u8(ctx2d: BrowserHandle,
    src: owned unsigned char[], width: integer, height: integer,
    dx: integer, dy: integer, dirty_x: integer?, dirty_y: integer?,
    dirty_width: integer?, dirty_height: integer?)
function webgl_buffer_sub_data_ptr(gl: BrowserHandle, target: integer,
    dst_byte_offset: integer, src: foreign const *void, byte_length: integer)
function webgl_tex_sub_image_2d_ptr(gl: BrowserHandle, target: integer,
    level: integer, xoffset: integer, yoffset: integer, width: integer,
    height: integer, format: integer, pixel_type: integer,
    src: foreign const *void, byte_length: integer)
function webgl_buffer_data_ptr(gl: BrowserHandle, target: integer,
    src: foreign const *void, byte_length: integer, usage: integer)
function webgl_tex_image_2d_ptr(gl: BrowserHandle, target: integer,
    level: integer, internal_format: integer, width: integer, height: integer,
    format: integer, pixel_type: integer, src: foreign const *void,
    byte_length: integer)
function webgl_read_pixels_ptr(gl: BrowserHandle, x: integer, y: integer,
    width: integer, height: integer, format: integer, pixel_type: integer,
    dst: foreign *void, byte_length: integer)
function canvas_put_image_data_ptr(ctx2d: BrowserHandle,
    src: foreign const *void, byte_length: integer, width: integer,
    height: integer, dx: integer, dy: integer, dirty_x: integer?,
    dirty_y: integer?, dirty_width: integer?, dirty_height: integer?)
```

- **`Blob` sinks and `directBlobBorrow`:** By default (`create({ directBlobBorrow: false })`),
  `blob_from_bytes` and `blob_from_owned_u8` copy bytes into a fresh
  `ArrayBuffer` before calling `new Blob(...)` so non-WebIDL hosts (such as
  Node) never retain a view into Wasm memory. When a native WebIDL browser host
  explicitly passes `create({ directBlobBorrow: true })` and Wasm memory is a
  non-shared `ArrayBuffer`, the sink constructs `Blob` directly from a
  transient `Uint8Array` view. `titan-browser-run --engine chromium` defaults
  `directBlobBorrow` to `true` unless overridden; Node runs keep `false`.
- **`ImageData` sinks:** Require positive 32-bit `width` and `height` with
  exact RGBA byte length `width * height * 4` (for `image_data_from_rgba`) or
  at least `width * height * 4` bytes from `byte_offset` (for
  `image_data_from_owned_rgba`).
- **WebGL sinks:** Each operation requires an operation-specific reflection
  manifest `invoke` grant on `gl` (`"bufferSubData"`, `"bufferData"`,
  `"texSubImage2D"`, `"texImage2D"`, or `"readPixels"`, pinning the native
  WebGL1/WebGL2 method unshadowed and with no `argBrands` or `argCaps` on that
  rule—drawing grants do not authorize readback). Counted/raw wrapper
  availability differs by sink: `bufferSubData` provides `string`, `owned float[]`,
  and `_ptr`; `texSubImage2D` provides `string`, `owned unsigned char[]`,
  `owned float[]`, and `_ptr`; `readPixels` provides `owned unsigned char[]`
  and `_ptr`; and `bufferData` and `texImage2D` are `_ptr`-only. Pixel uploads
  and readback (`texSubImage2D`, `texImage2D`, `readPixels`) validate
  pixel-type alignment before creating a transient view over Wasm memory. For a
  `width` × `height` rectangle with row stride `s` and `bpp` bytes per pixel,
  supply `(height - 1) * s + width * bpp` bytes; that span is exact only while
  `UNPACK_SKIP_ROWS`, `UNPACK_SKIP_PIXELS`, `PACK_SKIP_ROWS`, and
  `PACK_SKIP_PIXELS` are `0` and no `PIXEL_UNPACK_BUFFER` / `PIXEL_PACK_BUFFER`
  is bound (the sink neither sets nor inspects pixel-store state). In
  `webgl_buffer_data_ptr`, any `byte_length == 0` invokes
  `gl.bufferData(target, 0, usage)` (zero-byte buffer allocation); in
  `webgl_tex_image_2d_ptr`, passing `src == nil` with `byte_length == 0` passes
  `null` pixels to allocate texture storage without initial data. For `_ptr`
  sinks, the caller guarantees `[ptr, ptr + byte_length)` lies inside one live
  (and writable, for readback) allocation; `nil` requires `byte_length == 0`.
- **Canvas 2D `putImageData` sinks:** `canvas_put_image_data_u8` (counted
  `owned unsigned char[]`) and `canvas_put_image_data_ptr` (raw pointer)
  require the same strict reflection manifest `invoke: "putImageData"` grant on
  a `CanvasRenderingContext2D` or `OffscreenCanvasRenderingContext2D` handle
  (pinned unshadowed native method, no `argBrands`/`argCaps`), exact RGBA byte
  length `4 * width * height`, signed 32-bit `dx`/`dy`/`dirty_x`/`dirty_y`
  coordinates, and non-negative 31-bit `dirty_width`/`dirty_height` dimensions
  (either all four dirty-rectangle parameters or none). They raise when Wasm
  linear memory is shared (`SharedArrayBuffer`), because `ImageData` cannot
  wrap shared memory.

## Promise async wrappers

Three methods turn reflection-authorized Promise-returning methods,
Promise-returning bindings, and existing JavaScript `Promise` handles into
tracked one-shot `BrowserRequest`s:

```text
function BrowserHandle:invoke_async(
    member: string,
    completion: function (...: BrowserValue): BrowserValue,
    failure: function (...: BrowserValue): BrowserValue,
    ...: BrowserValue): BrowserRequest
function BrowserHandle:call_async(
    completion: function (...: BrowserValue): BrowserValue,
    failure: function (...: BrowserValue): BrowserValue,
    ...: BrowserValue): BrowserRequest
function BrowserHandle:await_promise(
    completion: function (...: BrowserValue): BrowserValue,
    failure: function (...: BrowserValue): BrowserValue): BrowserRequest
```

- **`invoke_async(member, completion, failure, ...)`** invokes a member
  authorized in the reflection manifest's `invokeAsync` or `staticInvokeAsync`
  list and attaches fulfillment/rejection delivery to `completion`/`failure`.
- **`call_async(completion, failure, ...)`** calls an authorized
  Promise-returning function handle using any manifest `bindingsAsync` policy.
- **Ownership (`detachable` vs `retained`):** Both `invoke_async` and
  `call_async` default to `detachable` ownership unless the manifest rule
  declares `ownership: "retained"`.
- **`AbortSignal` wiring:** When the manifest rule declares `signalArg` (and
  optional `signalProp`, default `"signal"`), the host creates an
  `AbortController`, injects `controller.signal` into the options bag at
  argument position `signalArg` (allocating a plain object if the argument is
  omitted or `nil`, or adding `signalProp` if not already set on a passed
  `BrowserOptions` bag), and aborts the controller if `request:cancel()` or
  `dispose()` cancels the request.
- **`await_promise(completion, failure)`** awaits an existing native JavaScript
  `Promise` handle as a detachable one-shot request. When reflection is active,
  the handle must carry the `await` capability; fulfillment marshals through
  the handle's `awaitPolicy` if present, or argument-passing-only egress for
  objects (no reflection or buffer capabilities) and no rights for functions
  otherwise.

## Synchronous JavaScript callbacks

Ordinary `BrowserValue.is_callable` wrappers always return JavaScript Promises.
When a browser API requires a synchronous JavaScript callback (such as
`Array.prototype.sort`, a custom element callback, or a synchronous visitor),
pin a restricted non-yielding callable with `browser.sync_callback`:

```text
record BrowserSyncCallback

function sync_callback(
    callback: function (...: BrowserValue): BrowserValue): BrowserSyncCallback
function BrowserSyncCallback:is_open(): boolean
function BrowserSyncCallback:close()
```

Pass a live handle to JavaScript with `BrowserValue.is_sync_callable(cb)`:

- **Explicit lifetime:** Each `sync_callback(fn)` allocates a dedicated
  synchronous callback slot (separate from `is_callable` pins) and exposes one
  stable frozen JavaScript function until `cb:close()` is called. Always close
  explicitly with `defer cb:close()` or a [`HandleScope`](#handle-scopes);
  `cb:close()` invalidates the JavaScript wrapper synchronously (subsequent JS
  calls throw `TITAN_BROWSER_HANDLE`) and is idempotent. While any owner-state
  `BrowserSyncCallback` is open, [`relinquish(true)`](#driver-interface-low-level)
  waits rather than returning `RELINQUISH_IDLE`.
- **No suspension and reentry limits:** Invoking the JavaScript wrapper enters
  `titan_browser_call_sync` on a reusable callback thread in no-switch mode.
  Coroutine switches and `async` waits raise, calling
  `initialize`/`run`/`call`/`callTask`/`drain` while a sync callback is active
  rejects with `TITAN_BROWSER_REENTRY`, and synchronous callback nesting is
  capped at **16** levels.
- **Errors and return values:** A Titan `raise` inside the callback throws a
  JavaScript error to the caller without poisoning the instance; a Wasm trap
  poisons the instance. Calling a closed handle, or calling after disposal,
  exit, or poison, fails before entering Wasm.

## Coalescing DOM event adapters

Three high-level adapters wrap reserved SDK sources (`titan:dom_events`,
`titan:raf`, `titan:resize`) so high-frequency DOM, animation-frame, and resize
notifications coalesce in JavaScript and arrive as flat scalar tuples without
re-entering Wasm on every dispatch:

```text
record DomEventSpec
  const type: string
  const coalesce: string?          -- "none", "replace", or "accumulate"
  const passive: boolean?
  const capture: boolean?
  const prevent_default: boolean?
  const prevent_codes: string?     -- comma-separated KeyboardEvent.code list
  const stop_propagation: boolean?
  const ignore_selector: string?   -- CSS selector via closest()
  const ignore_skips_emit: boolean?
  const match_selector: string?    -- CSS selector via closest() for delegation
  const extract_attr: string?      -- attribute extracted from matched element
end

record DomEventConfig
  const max_queue: integer?        -- [1, 4096], default 256
  const signal: BrowserHandle?     -- optional AbortSignal handle
end

function listen_dom_events(
    target: BrowserHandle,
    specs: {DomEventSpec},
    on_event: function (...: BrowserValue): BrowserValue,
    on_error: function (...: BrowserValue): BrowserValue,
    config: DomEventConfig?): BrowserRequest

function listen_raf(
    on_frame: function (float, integer): (),
    on_error: (function (string, BrowserHandle, boolean): ())?,
    signal: BrowserHandle?): BrowserRequest

function listen_resize(
    target: BrowserHandle,
    on_resize: function (float, float, float, float, float): (),
    on_error: (function (string, BrowserHandle, boolean): ())?,
    box: string?,
    signal: BrowserHandle?): BrowserRequest
```

- **`listen_dom_events(target, specs, on_event, on_error, config?)`** attaches
  between **1** and **32** `DomEventSpec` entries to an `EventTarget` handle.
  `target` must carry `domObserve` capability, plus `domPrevent` whenever any
  spec sets `prevent_default`, `prevent_codes`, or `stop_propagation`, and
  `domExtract` whenever any spec sets `ignore_selector`, `match_selector`, or
  `extract_attr`. CSS selectors are validated eagerly before any listener
  attaches.
  - **Coalescing defaults:** `"replace"` for `pointermove`, `mousemove`,
    `touchmove`, and `scroll`; `"accumulate"` for `wheel` (only valid on
    `wheel`; sums `deltaX`/`deltaY`/`deltaZ` and event count while `deltaMode`
    matches); `"none"` for all other events.
  - **Passive and filtering rules:** `passive = true` cannot combine with
    `prevent_default` or `prevent_codes` (omitting `passive` defaults to
    `false` when preventing default). `ignore_skips_emit` defaults to `true`.
  - **Queue overflow and abort termination:** `on_error` receives
    `(message, thrown_handle, is_terminal)`. Discrete events exceeding
    `max_queue` (default `256`, ceiling `4096`) emit a non-terminal
    `TITAN_BROWSER_OVERFLOW` failure (`is_terminal == false`). When
    `config.signal` aborts, the host detaches listeners, delivers one terminal
    failure (`is_terminal == true`), and the wrapper closes the `BrowserRequest`
    automatically; if `signal` is already aborted, the returned request is
    already closed.
- **`listen_raf(on_frame, on_error?, signal?)`** subscribes to coalescing
  `requestAnimationFrame` callbacks delivering `(timestamp: float, skipped_count: integer)`.
- **`listen_resize(target, on_resize, on_error?, box?, signal?)`** subscribes
  to coalescing `ResizeObserver` snapshots on an `Element` handle carrying
  `domObserve`, delivering `(content_width, content_height, border_width, border_height, device_pixel_ratio)`.
  `box`, when supplied, must be `"content-box"`, `"border-box"`, or
  `"device-pixel-content-box"`.

Per-family ordered `BrowserValue` tuple payloads delivered to `listen_dom_events`'s
`on_event: function (...: BrowserValue): BrowserValue` (each slot is a
`BrowserValue` variant—there is no separate `detail` record):

| Family | Event types | Tuple payloads (`BrowserValue` order) |
| --- | --- | --- |
| Keyboard | `keydown`, `keyup` | `(type, timeStamp, defaultPrevented, code, key, repeat, shiftKey, ctrlKey, altKey, metaKey, isComposing)` |
| Pointer / Mouse | `pointerdown`, `pointermove`, `pointerup`, `pointercancel`, `pointerenter`, `pointerleave`, `pointerover`, `pointerout`, `gotpointercapture`, `lostpointercapture`, `mousemove`, `mousedown`, `mouseup`, `click`, `dblclick`, `contextmenu` | `(type, timeStamp, defaultPrevented, clientX, clientY, button, buttons, pointerId, pointerType, shiftKey, ctrlKey, altKey, metaKey, matchedAttr)` |
| Wheel | `wheel` | `(type, timeStamp, defaultPrevented, deltaX, deltaY, deltaZ, deltaMode, clientX, clientY, shiftKey, ctrlKey, altKey, metaKey, count)` |
| Input | `input`, `change` | `(type, timeStamp, defaultPrevented, value, checked, inputType, matchedAttr, data, isComposing)` |
| Before input (IME) | `beforeinput` | `(type, timeStamp, defaultPrevented, matchedAttr, data, inputType, isComposing)` |
| Composition (IME) | `compositionstart`, `compositionupdate`, `compositionend` | `(type, timeStamp, defaultPrevented, matchedAttr, data)` |
| Visibility | `visibilitychange` | `(type, timeStamp, defaultPrevented, hidden, visibilityState)` |
| Other | Any other DOM event | `(type, timeStamp, defaultPrevented, matchedAttr)` |

IME payloads are strictly append-only (`beforeinput` and `composition*` keep `matchedAttr` in slot 4): `isComposing` arrives as `BrowserValue.is_boolean` (defaulting to `false` when absent; slot 11 on keyboard, slot 9 on `input`/`change`, slot 7 on `beforeinput`), `inputType` arrives as `BrowserValue.is_string` (defaulting to `""` when absent; slot 6 on `beforeinput`), and `data` arrives as `BrowserValue.is_string` when `ev.data` is a string or `BrowserValue.is_nil` otherwise (slot 8 on `input`/`change`, slot 5 on `beforeinput` and `composition*`).

```titan
local browser = import "browser"
local type Value = browser.BrowserValue

function attach_controls(
    canvas: browser.BrowserHandle,
    signal: browser.BrowserHandle,
    on_tick: function(float, integer): ()): (browser.BrowserRequest, browser.BrowserRequest)
  local input = browser.listen_dom_events(
      canvas,
      {
        browser.DomEventSpec { type = "pointermove", coalesce = "replace" },
        browser.DomEventSpec {
          type = "keydown",
          prevent_codes = "Space,ArrowUp,ArrowDown",
        },
      },
      function(...: Value): Value
        -- Handle per-family scalar tuple.
        return Value.is_nil()
      end,
      function(...: Value): Value
        if #... >= 2 then
          browser.failure_text(...[1], ...[2])
        end
        return Value.is_nil()
      end,
      browser.DomEventConfig { max_queue = 128, signal = signal })
  local raf = browser.listen_raf(on_tick, nil, signal)
  return input, raf
end
```

## Handle scopes

`HandleScope` is a pure-Titan LIFO cleanup owner for heterogeneous
`BrowserHandle`, `BrowserRequest`, `BrowserSyncCallback`, and synchronous
domain cleanup closures:

```text
record HandleScope

function HandleScope.new(initial_capacity: integer?): HandleScope
function HandleScope:reserve(additional: integer)
function HandleScope:acquire_handle(factory: function (): BrowserHandle): BrowserHandle
function HandleScope:acquire_request(factory: function (): BrowserRequest): BrowserRequest
function HandleScope:acquire_sync_callback(
    callback: function (...: BrowserValue): BrowserValue): BrowserSyncCallback
function HandleScope:track_handle(handle: BrowserHandle): BrowserHandle
function HandleScope:track_request(request: BrowserRequest): BrowserRequest
function HandleScope:track_sync_callback(cb: BrowserSyncCallback): BrowserSyncCallback
function HandleScope:track_cleanup(cleanup: function (): ())
function HandleScope:detach_handle(handle: BrowserHandle): boolean
function HandleScope:detach_request(request: BrowserRequest): boolean
function HandleScope:detach_sync_callback(cb: BrowserSyncCallback): boolean
function HandleScope:detach_all()
function HandleScope:move_to(target: HandleScope)
function HandleScope:move_handle_to(handle: BrowserHandle, target: HandleScope): boolean
function HandleScope:move_request_to(request: BrowserRequest, target: HandleScope): boolean
function HandleScope:move_sync_callback_to(
    cb: BrowserSyncCallback, target: HandleScope): boolean
function HandleScope:len(): integer
function HandleScope:is_closed(): boolean
function HandleScope:close()
```

- Pair `local scope = browser.HandleScope()` with `defer scope:close()`.
- Prefer `acquire_handle`, `acquire_request`, and `acquire_sync_callback` over
  `track_*`: they pre-reserve slot headroom before invoking `factory` or
  `sync_callback` so adoption cannot fail with out-of-memory after host
  acquisition, and immediately close the newly acquired resource if the scope
  closed during acquisition.
- `track_handle`, `track_request`, and `track_sync_callback` close the passed
  resource before re-raising if the scope is closed/closing or headroom
  reservation fails. `track_cleanup` accepts only synchronous (non-yielding)
  closures and raises without invoking `cleanup` on failure.
- `detach_*` removes the most recently tracked occurrence without closing it
  (returning `true` if found); `move_to` and `move_*_to` pre-reserve headroom
  on `target` before mutating `self` so failed transfers leave `self` intact.
- `close()` runs all tracked cleanups synchronously in LIFO order, continues
  closing remaining entries if an earlier cleanup raises, and re-raises the
  first error with its original traceback. `close()` is idempotent once closed
  and raises if called reentrantly while already closing.

```titan
local browser = import "browser"
local type Value = browser.BrowserValue

function draw_box(canvas: browser.BrowserHandle, x: float, y: float)
  local scope = browser.HandleScope()
  defer scope:close()

  local opts = browser.BrowserOptions()
  opts:set_boolean("alpha", false)
  local ctx = scope:acquire_handle(function(): browser.BrowserHandle
    local result = canvas:invoke("getContext", Value.is_string("2d"),
        Value.is_options(opts))
    case result
    when is_handle(h) then return h
    end
    raise "expected 2D context handle"
  end)
  ctx:set("fillStyle", Value.is_string("#336699"))
  ctx:invoke("fillRect", Value.is_float(x), Value.is_float(y),
      Value.is_float(80.0), Value.is_float(40.0))
end
```

## Reserved SDK bindings

Binding names starting with `titan:` are reserved for the browser SDK (passing
a `titan:` key in `create({ bindings })` throws `TypeError`). Application code
should use [`timer`](standard-library-timer.md#on-the-browser),
[`os`](standard-library-os.md#browser-parent-streams),
[`http`](standard-library-http.md#on-the-browser),
[`websocket`](standard-library-websocket.md#on-the-browser), and
[`thread`](standard-library-thread.md#on-the-browser) directly.

| Name | Form | Behavior |
| --- | --- | --- |
| `titan:timeout` | `start(ok, fail, is_float(ms))` | Detachable host timer (`0..2,147,483,647` ms); completes with `is_nil()`. |
| `titan:interval` | `listen(tick, fail, is_float(ms))` | Host interval (`1..2,147,483,647` ms); emits no arguments per tick. |
| `titan:driver` | reserved | Registers the owner state's `async` Task entry points. |
| `titan:stdout`, `titan:stderr` | `start(ok, fail, is_bytes(data)?)` | Retained FIFO output request; omitting `data` invokes `stdoutEnd`/`stderrEnd`. |
| `titan:stdin` | `start(ok, fail)` | Detachable read from `create({ stdin })`; completes with chunk or `is_nil()`. |
| `titan:stdio` | `call(is_string(name))` | Returns declared `stdinKind`/`stdoutKind`/`stderrKind`, or `is_nil()`. |
| `titan:fetch` | `call` (`has-cache`, `new`, `close`); `start` (`open`, `read`) | Host `fetch` session with `AbortController`, NUL-delimited header pack, and streamed body chunks. |
| `titan:websocket` | `listen` (`connect`); `call` (`take`, `buffered`, `send`, `close`) | Host `WebSocket` lifecycle (`open`, `text`, `binary`, `close`), message extraction, and send/close. |
| `titan:dom_events` | `listen(on_event, on_error, target, config?, ...specs)` | Coalescing / bounded-discrete DOM `EventTarget` listener backing [`listen_dom_events`](#coalescing-dom-event-adapters). |
| `titan:raf` | `listen(on_frame, on_error, options?)` | Coalescing `requestAnimationFrame` listener backing [`listen_raf`](#coalescing-dom-event-adapters). |
| `titan:resize` | `listen(on_resize, on_error, target, options?)` | Coalescing `ResizeObserver` listener backing [`listen_resize`](#coalescing-dom-event-adapters). |
| `titan:process` | `start` (`create`); `listen` (`attach`); `call` (`write`, `in_eof`, `credit`, `rclose`, `is_running`, `kill`, `abort`) | Browser virtual-process runtime (`create({ processes })`), present only when the image links `os.spawn` or `lua`. |
| `titan:thread` | `call` (`set_spawn_env`); `start` (`wait_send`, `wait_recv`, `wait_finish`, `wait_retire`); `listen` (`cancel`) | Browser thread runtime (`SharedArrayBuffer` WaitHub and spawn environment handoff, authenticated by per-instance 128-bit capability key), present only when the image links `titan.thread`. |

Output requests have no host cancellation: cancelling or closing withdraws
callbacks without cancelling already-admitted bytes
([loader API](browser-target.md#the-loader-api)).

## Driver interface (low-level)

These primitives implement the browser event-loop drive used by `titan.async`:

```text
const RELINQUISH_RESUMED: integer = 0
const RELINQUISH_IDLE: integer = 1
const RELINQUISH_DISPOSING: integer = 2

function is_owner(): boolean
function drive_begin()
function drive_end(exit_code: integer?)
function relinquish(wait: boolean): integer
function deliver()
function wake()
function main_failed(message: string, trace: string)
```

- `is_owner()` is `true` only in the launcher's primary Lua state.
- `drive_begin()` starts the sole active drive on the owner state's main thread
  (queuing external JS calls while active).
- `deliver()` runs one FIFO batch of queued notifications, request events, and
  queued JS calls outside any Task.
- `relinquish(wait)` yields control to the host event loop via a macrotask
  (`setImmediate` / `MessageChannel`) and flushes buffered output. With
  `wait = false`, it resumes after one macrotask (`RELINQUISH_RESUMED`). With
  `wait = true`, it returns `RELINQUISH_IDLE` immediately when no wake source
  exists (no queued item, open request/listener, open `BrowserPin`, open
  `BrowserSyncCallback`, or pending wake); otherwise it sleeps until woken.
  Once `dispose()` starts, resumed relinquishes return `RELINQUISH_DISPOSING`.
  During [page unload](browser-target.md#page-unload), the loader can wake a
  parked drive once without a macrotask and then abandon it if it parks again.
- `drive_end(exit_code)` ends the drive; a non-nil `exit_code` latches exit
  status on the instance ([loader exit](browser-target.md#exit)).
- `wake()` wakes a waiting drive safely from any state or handler.
- `main_failed(message, trace)` records a failed main Task for `run()`.

```titan
local browser = import "browser"

function drive_until(done: function(): boolean)
  browser.drive_begin()
  defer browser.drive_end(nil)
  while not done() do
    browser.deliver()
    if done() or browser.relinquish(true) ~= browser.RELINQUISH_RESUMED then
      return
    end
  end
end
```

## Synchronous C callbacks

Host WebAssembly imports (supplied through `create({ imports })`) can invoke C
function pointers synchronously from JavaScript via `context.table`. Pin a
Titan callable with `browser.pin` and invoke it from C via
`titan_browser_call_sync`:

```text
record BrowserPin

function pin(callback: function(...: BrowserValue): BrowserValue): BrowserPin
function BrowserPin:identity(): (integer, integer, integer)
function BrowserPin:close()
```

```c
/* titan/browser.h */
typedef struct titan_browser_identity {
  uint32_t state, slot, generation;
} titan_browser_identity;

typedef struct titan_browser_sync_result {   /* caller zero-initializes */
  uint32_t status;                           /* titan_browser_status */
  uint32_t reserved;
  titan_browser_value value;                 /* TITAN_BROWSER_OK result */
  const unsigned char *message;              /* malloc-owned on error */
  uint32_t message_length;
  const unsigned char *trace;                /* malloc-owned on TITAN_ERROR */
  uint32_t trace_length;
} titan_browser_sync_result;

int titan_browser_call_sync(const titan_browser_identity *callable, uint32_t argc,
    const titan_browser_value *args, titan_browser_sync_result *result);
```

- `pin(fn)` adds a hold to `fn`'s pin slot and exposes `(state, slot, generation)`
  through `identity()`. Keep both the `BrowserPin` and the C
  `titan_browser_identity` storage rooted until the C callback is unregistered,
  then unregister before calling `pin:close()` (after close, `identity()`
  reports slot `0`). While any owner-state `BrowserPin` is open,
  `relinquish(true)` waits rather than returning `RELINQUISH_IDLE`.
- `titan_browser_call_sync` runs the pinned function on a dedicated reusable
  callback Lua thread with `args` decoded by runtime type (handle arguments are
  borrowed) and stores the status in `result->status`:
  - `TITAN_BROWSER_OK`: `result->value` carries the result (`free` any returned
    `STRING`/`BYTES` buffer).
  - `TITAN_BROWSER_TITAN_ERROR`: the function raised (or the pin was released),
    populating `message` and `trace`; the instance stays usable.
  - `TITAN_BROWSER_STATE`: refused (closed/disposing/exited/poisoned state or
    excessive callback nesting) with `message`.
  - `TITAN_BROWSER_MEMORY`: allocation failure (`message`, `trace`, and `value`
    empty).
  Always `free(result->message)`, `free(result->trace)`, and any `STRING`/`BYTES`
  result buffer.
- Synchronous callbacks cannot suspend: `coroutine.yield`/`resume` and `async`
  waits raise, `coroutine.running()` is `nil`, and Tasks resumed by a callback
  wait for the drive ([coroutines](coroutines.md), [async I/O](async-io.md)).
  Calls use the interrupted linear stack ([limits](browser-target.md#limits)),
  and unwinding out of `titan_browser_call_sync` via a JS/Wasm exception
  poisons the instance ([synchronous callbacks](browser-target.md#synchronous-c-callbacks)).

This complete browser module wires two HTML buttons through a tiny C import
header (`click_host.h`), using a [`foreign function`](foreign-functions.md)
callback with a [zeroed local](foreign-functions.md#zeroed-locals) result
struct:

```c
/* click_host.h */
#include <stdbool.h>
#include "titan/browser.h"

typedef bool (*click_callback)(void *userdata);

TITAN_WASM_IMPORT("set_click_callback")
int set_click_callback(const char *selector, void *userdata, click_callback cb);
```

```titan
local browser = import "browser"
foreign import "click_host.h"
foreign import "stdio.h"
foreign import "stdlib.h"
foreign import "titan/browser.h"
foreign import "titan/ffi.h"

local type Value = browser.BrowserValue

local count = 0

local function show()
  local label = browser.binding("show")
  defer label:close()
  label:call(Value.is_integer(count))
end

local function increment(...: Value): Value
  count = count + 1
  show()
  return Value.is_nil()
end

local function reset(...: Value): Value
  count = 0
  show()
  return Value.is_nil()
end

local record Listener
  selector: string
  pin: browser.BrowserPin
  identity: owned *titan_browser_identity
end

local listeners: {Listener} = {}

local foreign function counter_click(identity: *void): bool
  local result = foreign titan_browser_sync_result.new()
  local status = ffi.titan_browser_call_sync(
    identity as const *titan_browser_identity, 0, nil, result)
  if status ~= ffi.TITAN_BROWSER_OK then
    if result.message ~= nil then
      ffi.fprintf(ffi.stderr, "click handler failed: %.*s\n",
        result.message_length as int, result.message as const *char)
    end
  end
  ffi.free(ffi.lmacro_unconst(result.message))
  ffi.free(ffi.lmacro_unconst(result.trace))
  return false
end

local function listen(selector: string, handler: function(...: Value): Value)
  local pin = browser.pin(handler)
  local identity: owned *titan_browser_identity = foreign titan_browser_identity.new()
  local state, slot, generation = pin:identity()
  identity.state = state
  identity.slot = slot
  identity.generation = generation
  local index = #listeners + 1
  listeners[index] = Listener { selector = selector, pin = pin, identity = identity }
  if ffi.set_click_callback(selector, identity, counter_click) ~= 0 then
    listeners[index] = nil
    pin:close()
    raise "cannot listen for clicks on " .. selector
  end
end

local function stop(...: Value): Value
  for index = #listeners, 1, -1 do
    local listener = listeners[index]
    ffi.set_click_callback(listener.selector, nil, nil)
    listener.pin:close()
    listeners[index] = nil
  end
  return Value.is_nil()
end

function main(_args: {string}): integer
  listen("#increment", increment)
  listen("#reset", reset)
  show()
  local ready = browser.binding("ready")
  defer ready:close()
  ready:call(Value.is_callable(stop))
  return 0
catch
  stop()
  raise
end
```

On the host page, pass `imports` to `create` to attach DOM click listeners and
invoke the C function pointer through `context.table`:

```javascript
const registered = new Map();
const instance = create({
  bindings: { show, ready },
  imports: (context) => ({
    env: {
      set_click_callback(selectorPtr, userdata, fnPtr) {
        const selector = context.readCString(selectorPtr);
        const element = document.querySelector(selector);
        if (!element) return -1;
        const prev = registered.get(selector);
        if (prev) {
          element.removeEventListener("click", prev);
          registered.delete(selector);
        }
        if (fnPtr !== 0) {
          const fn = context.table.get(fnPtr);
          const onClick = () => fn(userdata);
          element.addEventListener("click", onClick);
          registered.set(selector, onClick);
        }
        return 0;
      },
    },
  }),
});
```

Host page wiring:

```javascript
import create from "./counter.mjs";

const label = document.querySelector("#count");
let stop;
const instance = create({
  bindings: {
    show: count => { label.textContent = String(count); },
    ready: callable => { stop = callable; },
  },
});
try {
  await instance.run([]);
  document.querySelector("#increment").click();
  console.log(label.textContent); // "1"
} finally {
  if (stop) await instance.call(stop);
  await instance.dispose();
}
```

## State close and C SDK

### State close

`titan.browser` registers a state-lifetime record when initialized. On explicit
close, GC close, or later close of a detached state, that record invalidates
all handles, callables, and queued notifications once—after finalizers of
objects created after `titan.browser` initialized. During close, synchronous
binding calls, output admission, idempotent `close()`, and `wrapper.release()`
stay valid until invalidation, while new requests, listeners, and reverse calls
are refused.

### C SDK and bridge entries

The installed `titan/browser.h` header declares the wasm32 bridge boundary.
`titan.browser` exports five C-ABI foreign entries used by the loader, standard
library trampolines, and synchronous C callbacks:

```text
foreign function call_sync(raw_identity: const *void,
                           raw_argc: unsigned int,
                           raw_args: const *void,
                           raw_result: *void): int
foreign function invoke(raw_id: unsigned long long,
                        raw_token: unsigned int,
                        raw_slot: unsigned int,
                        raw_generation: unsigned int,
                        raw_argc: unsigned int,
                        raw_args: const *void): int
foreign function release_callable(raw_token: unsigned int,
                                  raw_slot: unsigned int,
                                  raw_generation: unsigned int): int
foreign function callback_enter(raw_state: unsigned int,
                                raw_frame: *void): int
foreign function callback_leave(raw_frame: *void)
```

- `call_sync` backs `titan_browser_call_sync` for synchronous C callbacks from
  authored C code and host WebAssembly imports.
- `invoke` is the loader's entry for invoking a pinned callable from JavaScript
  (`instance.call` / `wrapper.call` / notification delivery).
- `release_callable` is the loader's synchronous trampoline for
  `wrapper.release()`: it enters a callback thread for `(raw_token, raw_slot, raw_generation)`
  with garbage collection paused, drops the JavaScript wrapper's hold on that
  callable pin, and returns a `titan_browser_status` integer without emitting
  an async completion.
- `callback_enter` and `callback_leave` bracket hand-written standard-library
  callback trampolines.

Independent states created with
[`lua.new()`](standard-library-lua.md#independent-lua-states) or C load
`titan.browser` normally without special bootstrap steps. See
[Browser bridge implementation](../implementation/browser-bridge.md) for layout
and ownership internals.
