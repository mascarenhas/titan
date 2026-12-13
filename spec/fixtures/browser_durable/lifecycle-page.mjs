import {start, failure, instrumentWindow} from './lifecycle-host.mjs';

const params = new URL(location.href).searchParams;
const trial = params.get('trial') ?? 'lifecycle';
const mode = params.get('mode') ?? 'timer';
const hook = params.get('hook') ?? 'auto';
const cycleKey = `titan-lifecycle:${trial}`;
const cycle = Number(sessionStorage.getItem(cycleKey) ?? 0);
const nonce = Math.random();
const errors = [], shown = [];
let scenario, instance, refusal, callbackError;
let notified = false;
const observer = instrumentWindow();
function record(value) {
  try { navigator.sendBeacon('/lifecycle-event', JSON.stringify({trial, cycle, value})); }
  catch { /* Firefox throws NS_ERROR_CONTENT_BLOCKED on sendBeacon from a detached iframe. */ }
}
addEventListener('unhandledrejection', event => {
  errors.push(failure(event.reason)); record(`unhandled:${event.reason?.code}`);
});
addEventListener('pageshow', event => shown.push(event.persisted));
addEventListener('error', event => errors.push(failure(event.error ?? event.message)));
// The negative control is a real host that suppresses later capture listeners.
// It is intentionally not an option or a switch in the shipped loader.
if (hook === 'suppressed') addEventListener('pagehide', event => {
  if (event.isTrusted && !event.persisted) {
    record('suppressed'); event.stopImmediatePropagation();
  }
}, true);
else if (hook === 'normal' || hook === 'force') addEventListener('pagehide', event => {
  if (event.isTrusted && !event.persisted && instance) {
    const disposal = instance.dispose(hook === 'force' ? {force: true} : undefined);
    disposal.then(() => record('explicit:clean'), cause => record(`explicit:${cause.code}`));
  }
}, true);

const sentinel = document.createElement('div');
for (let i = 0; i < 300; ++i) {
  const item = document.createElement('span'); item.textContent = `page-loss sentinel ${i}`; sentinel.append(item);
}
document.body.append(sentinel);

const NativeWorker = globalThis.Worker;
let workers = 0, terminated = 0, pendingSync = false;
if (mode === 'write') globalThis.Worker = class extends NativeWorker {
  constructor(...args) {
    super(...args); workers++;
    const post = this.postMessage, terminate = this.terminate;
    this.terminate = function () { terminated++; return terminate.call(this); };
    this.postMessage = function (message, ...rest) {
      const result = post.call(this, message, ...rest);
      if (message?.type === 'sync' && pendingSync && cycle < 3) {
        pendingSync = false;
        record('pending-sync');
        // The real worker accepted the write; navigate before its reply task.
        queueMicrotask(() => {
          sessionStorage.setItem(cycleKey, String(cycle + 1)); location.reload();
        });
      }
      return result;
    };
  }
};

const url = new URL(mode === 'coroutine' ? '../images/lifecycle-coroutine.mjs' : '../images/lifecycle.mjs', location.href).href;
const options = mode === 'write' ? {vfs: {mounts: {'/data': {backend: 'opfs',
  directory: `titan-loss-${trial}-${cycle}`}}}} : {};
function invokeSync() {
  try { scenario.invokeSync(); }
  catch (cause) { callbackError = cause.code ?? cause.message; }
}
const loaded = start(url, mode === 'coroutine' ? 'idle' : mode, options, value => {
  record(value);
  if (value === 'ready' && mode === 'write') pendingSync = true;
  if (value === 'invoke-callback') invokeSync();
  if (value === 'remove') {
    // Public disposal must still refuse synchronous callback reentry even
    // though the immediately following browser-generated pagehide cannot.
    if (mode !== 'in-drive') {
      refusal = instance.dispose({force: true});
      refusal.catch(() => {});
    }
    frameElement.remove();
  }
}, value => { instance = value; }).then(value => {
  scenario = value;
  // Register after the loader hook: on a poisoned instance, notify before
  // the hook runs must still report the original engine failure.
  addEventListener('pagehide', event => {
    if (event.isTrusted && !event.persisted) {
      instance.notify(scenario.echo, 1n);
      notified = true;
    }
  });
  return true;
});
loaded.catch(cause => { errors.push(failure(cause)); record(`start:${cause.code ?? cause.message}`); });

globalThis.titanLifecycle = {
  ready: () => loaded,
  snapshot: () => ({cycle, nonce, shown: [...shown], notes: scenario ? [...scenario.notes] : [],
    outcome: scenario?.outcome, trace: scenario?.instance.trace, errors: [...errors],
    instrumentation: observer.snapshot(), workers, terminated}),
  async ping() { await loaded; return scenario.instance.call(scenario.echo, 42n).then(Number); },
  async synthetic() {
    await loaded;
    dispatchEvent(new PageTransitionEvent('pagehide', {persisted: false}));
    dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}));
    return this.ping();
  },
  async dispose(force = false) {
    await loaded;
    const promise = scenario.instance.dispose(force ? {force: true} : undefined);
    const stable = promise === scenario.instance.dispose();
    try { await promise; return {stable, error: null, instrumentation: observer.snapshot()}; }
    catch (cause) { return {stable, error: failure(cause), instrumentation: observer.snapshot()}; }
  },
  async trap() {
    await loaded;
    try { scenario.invokeSync(); } catch (cause) { record(`trap:${cause.code}`); }
    await scenario.running;
    return {outcome: scenario.outcome, failures: scenario.failures, errors: [...errors]};
  },
  // Synchronous hooks so a parent page can observe post-removal settlement
  // from its own live realm even in engines (WebKit) that stop child-realm
  // microtask scheduling immediately after frame.remove().
  triggerStackRemoval() {
    if (mode === 'parked-callback') {
      invokeSync();
      return {pending: null, refusal, callbackError};
    }
    return {pending: scenario.instance.call(scenario.echo, 42n), getRefusal: () => refusal,
      getCallbackError: () => callbackError};
  },
  handles() {
    return {instance: scenario.instance, echo: scenario.echo, running: scenario.running,
      notes: scenario.notes, failures: scenario.failures,
      getOutcome: () => scenario.outcome, getNotified: () => notified,
      getErrors: () => [...errors], snapshot: () => observer.snapshot()};
  },
  async beginDispose() {
    await loaded;
    // Retain a scheduled wake without delivering it: the unload hook must not
    // rely on either the stale turn flag or a second dispose call taking work.
    observer.holdTurns();
    scenario.instance.dispose().catch(cause => record(`early:${cause.code}`));
    return true;
  },
};
