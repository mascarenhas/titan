# Timer standard library

The `timer` module provides cooperative delays and recurring intervals for [`async.Task`](async-io.md#scheduling-and-driving-tasks) code, plus a portable monotonic clock. Import it in Titan with `local timer = import "timer"` or load it in Lua with `require "titan.timer"`.

**Target availability:** Native & Browser (full API on both targets; browser delays and tickers use JavaScript timers, and `monotonic_ns()` reads the host monotonic clock — see [On the browser](#on-the-browser)).

## Example

The program below runs a recurring `Ticker` alongside a delayed worker Task that closes the ticker after 50 ms. Because `timer` imports `async`, a standalone executable automatically runs `main` inside a root Task and drives the event loop.

```titan
local async = import "async"
local io = import "io"
local timer = import "timer"

function main(args: {string}): integer
  local ticker = timer.ticker(15)
  defer ticker:close()

  local stopper = async.run(function (): nil
    timer.sleep(50)
    ticker:close()
    return nil
  end)

  local ticks = 0
  while ticker:tick() do
    ticks = ticks + 1
  end

  async.join(stopper)
  io.print("ticks before stop: " .. ticks)
  return 0
end
```

## Core concepts

`sleep`, `yield`, `ticker`, and `Ticker` methods must be called from a running `async.Task`; calling them outside a Task raises. `monotonic_ns()` is synchronous, allocation-free, and non-yielding: it requires no running Task or Runtime and may be called outside a Task, inside `lua.new()` states, inside synchronous browser callbacks, inside worker threads, or from Lua (`require("titan.timer").monotonic_ns()`).

A `Ticker` belongs to the `async` Runtime that created it and satisfies the [`io.Closer`](standard-library-io.md#standard-implementations) Interface. Pair `timer.ticker(...)` immediately with `defer ticker:close()` so the underlying timer stops when the owning scope exits.

## One-shot delays

```text
function sleep(milliseconds: integer)
function yield()
```

`sleep(milliseconds)` suspends the current Task until at least `milliseconds` have elapsed. Passing a negative duration raises an `async.OperationError` (with `name == "EINVAL"` and `operation == "timer.sleep"`). `sleep(0)` is valid and yields until a callback on a later event-loop turn.

Pending Task cancellation is checked before validating the duration. Cancelling a Task waiting in `sleep` stops and closes its native timer, and both normal return and cancellation wait for the native close to finish.

`yield()` appends the current Task to the Runtime's bounded FIFO ready queue without setting a duration, behaving identically to `async.yield()`. Use `sleep` when you need a real delay.

```titan
local timer = import "timer"

function pause_and_yield()
  timer.sleep(10)
  timer.yield()
end
```

## Recurring tickers

```text
record Ticker
function ticker(milliseconds: integer): Ticker
function Ticker:tick(): boolean
function Ticker:close()
```

`ticker(milliseconds)` creates an opaque `Ticker` that fires at a fixed period. `milliseconds` must be strictly positive (`> 0`); zero or negative intervals raise.

- **`Ticker:tick()`** suspends until the next interval fires and returns `true`, or returns `false` once the ticker is closed. At most one Task may wait on a `Ticker` at a time; a second overlapping waiter raises, including while a queued tick is still being delivered to the first waiter. If one or more intervals fire while no Task is waiting, they coalesce into a single pending tick that the next `tick()` consumes immediately.
- **Cancellation:** Cancelling a Task waiting in `tick()` detaches that waiter without closing the `Ticker`, allowing another Task to wait on it later.
- **`Ticker:close()`** is idempotent. It stops and closes the native timer using cancellation-insensitive cleanup (so it is safe inside a cancelled Task's `defer`), wakes any waiting Task with `false`, and makes all subsequent `tick()` calls return `false`.

A live `Ticker` belongs to its creating Runtime and cannot be used from another Runtime. When a Runtime drains after its last Task finishes, any `Ticker` left open is closed automatically.

## Monotonic clock

```text
function monotonic_ns(): integer
```

`monotonic_ns()` returns a non-negative (`>= 0`) monotonic timestamp in nanoseconds from an unspecified origin.

- **Synchronous and Task-independent:** `monotonic_ns()` does not yield, does not check pending Task cancellation, and requires no running `async.Task` or `Runtime`.
- **Comparability and non-decreasing order:** The clock origin is unspecified, and readings are guaranteed comparable only within one process on native targets and within one realm on the browser; do not subtract raw timestamps taken in different processes, Web Workers, or `os.spawn` Workers. Consecutive calls on the same thread or realm are non-decreasing (`t2 >= t1`). Equal consecutive readings (`t2 == t1`) are valid under host clock tick granularity or browser timer coarsening; integer nanosecond units do not imply 1 ns hardware resolution.
- **Errors:** Raises `"cannot read monotonic clock"` if the platform clock fails or the timestamp exceeds `integer` range.

```titan
local io = import "io"
local timer = import "timer"

function measure_pause(): integer
  local started = timer.monotonic_ns()
  timer.sleep(10)
  local elapsed = timer.monotonic_ns() - started
  io.print("elapsed ns: " .. elapsed)
  return elapsed
end
```

## On the browser

`timer` is part of the [browser standard library](browser-target.md#the-browser-standard-library) with the same API and semantics, backed by JavaScript timers and the host monotonic clock owned by the browser SDK:

- **`sleep(milliseconds)`** waits at least the requested duration, subject to browser timer clamping and background-tab throttling. Because JavaScript timers cap single delays at 2,147,483,647 ms (about 24.8 days), longer delays chain multiple timers automatically. Cancelling an active sleep clears its JavaScript timer immediately.
- **Negative durations** raise `async.OperationError` with `name == "EINVAL"`, `operation == "timer.sleep"`, and the browser target's negated `EINVAL` `code`.
- **`sleep(0)` and `yield()`** do not schedule a JavaScript `setTimeout`; instead, the Task resumes on a later turn of the [browser driver](async-io.md#the-browser-target) after one macrotask, avoiding the 4 ms clamping applied to nested `setTimeout` calls.
- **`Ticker`** uses `setInterval` for periods up to 2,147,483,647 ms and chains one-shot timers for longer periods, preserving missed-interval coalescing. Open tickers close automatically when the Runtime finishes, after which `tick()` returns `false`.
- **`monotonic_ns()`** reads the host monotonic clock backed by JavaScript `performance.now()`. Timestamps are realm-local relative to each Worker or main-thread `performance.timeOrigin` (never subtract raw readings across Web Workers or `os.spawn` Workers) and reflect browser timer coarsening, so consecutive calls may tie. Unlike `sleep` and `Ticker`, `monotonic_ns()` works synchronously outside Tasks, inside `lua.new()` states, and inside synchronous callbacks.
- **Instance disposal:** Calling `dispose()` cancels every Task with `"instance disposed"`, causing a `sleep` inside Task cleanup to raise that cancellation. No new JavaScript timer starts after `dispose()`.
