// The fixture observes only the public instance and host-source lifetimes.
export function failure(cause) {
  return {code: cause?.code ?? null, name: cause?.name ?? typeof cause,
    message: String(cause?.message ?? cause)};
}

export async function start(url, mode = 'timer', options = {}, record = () => {}, created = () => {}) {
  const {default: create} = await import(url);
  const notes = [], failures = [];
  let resolveReady, echo, callback, resolveRetained;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const note = value => { notes.push(value); record(value); };
  const instance = create({traceBytes: null, ...options, stdout() {}, stderr() {},
    onEngineFailure(event) { failures.push(failure(event.cause)); note(`engine:${event.cause?.code}`); },
    bindings: {
      report(value) { note(value); if (value === 'ready') resolveReady(); },
      publish(value) { if (typeof value === 'function') callback = value; else echo = value; },
      retained() {
        return {kind: 'retained', promise: new Promise(resolve => { resolveRetained = resolve; }),
          cancel() { note('retained-cancel'); }};
      },
    },
  });
  created(instance);
  const beforeTrace = instance.trace;
  let outcome;
  const running = instance.run([mode]).then(result => {
    outcome = {kind: result.kind, status: result.status}; note(`run:${result.kind}`);
  }, cause => { outcome = failure(cause); note(`run:${outcome.code}`); });
  await Promise.race([ready, running.then(() => {
    if (!notes.includes('ready')) throw new Error(`image returned before ready: ${JSON.stringify(outcome)}`);
  })]);
  // Ready was emitted inside Wasm; leave its import and reach the parked gate.
  await new Promise(resolve => setTimeout(resolve, 0));
  return {
    instance, notes, failures, running, beforeTrace,
    get echo() { return echo; },
    get outcome() { return outcome; },
    invokeSync() { if (!callback) throw new Error('fixture did not publish a sync callback'); return callback(); },
    settleRetained() { resolveRetained?.(null); },
    async afterLoss() {
      const check = async action => {
        try { await action(); return null; } catch (cause) { return failure(cause).code; }
      };
      const codes = [];
      for (const action of [() => instance.call(echo, 1n), () => instance.callTask(echo, [1n]),
        () => instance.drain()]) codes.push(await check(action));
      instance.notify(echo, 1n); // Fire-and-forget stays a silent drop during and after teardown.
      const disposal = instance.dispose();
      const stable = disposal === instance.dispose({force: true});
      const disposed = await check(() => disposal);
      // Abandonment may reject disposal before the active JSPI entry unwinds.
      await running;
      return {codes, disposal: disposed, stable, trace: instance.trace,
        failures: [...failures], notes: [...notes], outcome};
    },
  };
}

export function instrumentWindow() {
  const listeners = new Set();
  const add = globalThis.addEventListener, remove = globalThis.removeEventListener;
  const NativeChannel = globalThis.MessageChannel;
  let created = 0, closed = 0, holdTurns = false;
  globalThis.addEventListener = function (name, callback, options) {
    if (name === 'pagehide') listeners.add(callback);
    return add.call(this, name, callback, options);
  };
  globalThis.removeEventListener = function (name, callback, options) {
    if (name === 'pagehide') listeners.delete(callback);
    return remove.call(this, name, callback, options);
  };
  globalThis.MessageChannel = class extends NativeChannel {
    constructor() {
      super(); created++;
      const post = this.port2.postMessage;
      this.port2.postMessage = function (value, ...rest) {
        if (holdTurns && value === undefined) return;
        return post.call(this, value, ...rest);
      };
      for (const port of [this.port1, this.port2]) {
        const close = port.close;
        let done = false;
        port.close = function () {
          if (!done) { done = true; closed++; }
          return close.call(this);
        };
      }
    }
  };
  return {snapshot: () => ({listeners: listeners.size, created, closed}),
    holdTurns() { holdTurns = true; }, restore() {
    globalThis.addEventListener = add;
    globalThis.removeEventListener = remove;
    globalThis.MessageChannel = NativeChannel;
  }};
}
