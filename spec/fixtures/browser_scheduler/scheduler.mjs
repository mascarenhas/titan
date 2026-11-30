import {decode, encode, observe, rejection, settledMarker, thrown, until, watchTimers} from './support.mjs';

// Harness for the async scheduler owner (spec/stdlib/titan/async/browser_tests):
// its bindings, a macrotask ticker, and the drives it disposes or that exit.
function join(chunks) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

// Shared spy: count pending timers and manually fire held long-delay chunks.
let timers;

// One macrotask on the driver's turn source: setImmediate where the host has
// it (Node), otherwise a MessageChannel message.
function nextTurn(callback) {
  if (typeof setImmediate === 'function') { setImmediate(callback); return; }
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); callback(); };
  channel.port2.postMessage(null);
}

// The driver's turns. The loader schedules each one on its turn source:
// setImmediate(turnFired, cell) where the host has setImmediate (Node),
// otherwise postMessage(undefined) on its instance's MessageChannel. The
// harness's own macrotasks pass no cell and post null, so they never count.
let driverTurns = 0;

function watchTurns() {
  if (typeof setImmediate === 'function') {
    const saved = setImmediate;
    globalThis.setImmediate = (callback, ...args) => {
      if (args.length !== 0) driverTurns++;
      return saved(callback, ...args);
    };
    return () => { globalThis.setImmediate = saved; };
  }
  const saved = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...args) {
    if (message === undefined) driverTurns++;
    return saved.call(this, message, ...args);
  };
  return () => { MessagePort.prototype.postMessage = saved; };
}

function makeHost(context, image) {
  const host = {callables: new Map(), notes: [], stdout: [], stderr: [], notificationErrors: [],
    ticks: 0, disposing: undefined, cancels: [], settled: [], marked: false, controls: undefined};
  // Host work that records its cancellation and its settlement, which comes
  // after `ms` milliseconds even when cancelled.
  const work = (kind, name, ms) => ({kind,
    promise: new Promise(resolve => { setTimeout(() => { host.settled.push(name); resolve(null); }, Number(ms)); }),
    cancel() { host.cancels.push(name); }});
  // A self-renewing MessageChannel ticker: it runs only while Wasm has given
  // the event loop back, so it counts the macrotasks between turns.
  const channel = new MessageChannel();
  let ticking = true;
  channel.port1.onmessage = () => {
    host.ticks++;
    if (ticking) channel.port2.postMessage(null);
  };
  channel.port2.postMessage(null);
  host.bindings = {
    __miniDriver(controls) { host.controls = controls; },
    publish(name, callable) { host.callables.set(name, callable); },
    note(text) { host.notes.push(text); },
    macrotasks() { return BigInt(host.ticks); },
    echo_integer(value) { return value; },
    delay(ms, value) {
      return {kind: 'detachable', promise: new Promise(resolve => { setTimeout(() => resolve(value), Number(ms)); })};
    },
    released_settlement(value) {
      const promise = Promise.resolve(value);
      // The first microtask queues release after requestFulfilled snapshots it,
      // but before the driver can enter its next host turn.
      queueMicrotask(() => queueMicrotask(() => value.release()));
      return {kind: 'detachable', promise};
    },
    never() { return {kind: 'detachable', promise: new Promise(() => {})}; },
    held(ms) { return work('retained', 'held', ms); },
    late(ms) { return work('detachable', 'late', ms); },
    ticks(count) {
      return {kind: 'listener', subscribe(emit) {
        let emitted = 0;
        const timer = setInterval(() => {
          emitted++;
          emit(BigInt(emitted));
          if (emitted >= Number(count)) clearInterval(timer);
        }, 1);
        return () => clearInterval(timer);
      }};
    },
    dispose_now() { host.disposing = observe(host.instance.dispose()); },
    host_timers(delay) { return BigInt(timers.count(Number(delay))); },
    fire_host_timer(delay) { return timers.fire(Number(delay)); },
    arm_marker() { host.marked = false; nextTurn(() => { host.marked = true; }); },
    marked() { return host.marked; },
    queue_owner_notification() { host.instance.notify(host.fn('public_owner_notification')); },
  };
  host.instance = image.create({locateFile: image.locateFile, imports: context.imports, bindings: host.bindings,
    stdout(bytes) { host.stdout.push(bytes.slice()); },
    stderr(bytes) { host.stderr.push(bytes.slice()); },
    onNotificationError(event) { host.notificationErrors.push(event); }});
  host.fn = name => {
    const callable = host.callables.get(name);
    context.assert(callable, `the scheduler owner did not publish ${name}`);
    return callable;
  };
  host.call = (name, ...args) => observe(host.instance.call(host.fn(name), ...args));
  host.task = (name, args = [], options = {}) => observe(host.instance.callTask(host.fn(name), args, options));
  host.close = async () => {
    ticking = false;
    channel.port1.onmessage = null;
    channel.port1.close();
    await host.instance.dispose().catch(() => {});
  };
  return host;
}

function notes(host) { return host.notes.join('|'); }

// The Titan cases: scheduler gate items 1-5, 7, 8, ownership, the timer
// cases and the synchronous-callback cases.
async function gate(context, image) {
  const host = makeHost(context, image);
  try {
    const result = await host.instance.run([]);
    // The runner report is the evidence of the owner's inventory tests.
    context.stdout(join(host.stdout));
    const out = decode(join(host.stdout)), err = decode(join(host.stderr));
    context.assert(result.kind === 'returned' && result.status === 0, `scheduler gate failed:\n${out}${err}`);
    const passed = out.match(/\[  PASSED  \] (\d+) tests?\./);
    context.assert(passed && Number(passed[1]) === 22, `the gate did not pass its twenty-two cases:\n${out}`);
    context.assert(err.includes('uncaught error in async Task: ordinary Task failure'),
      `an ordinary Task failure was not reported on stderr:\n${err}`);
    context.assert(host.notificationErrors.length === 1 &&
      host.notificationErrors[0].kind === 'callback' &&
      host.notificationErrors[0].operation === 'run' &&
      host.notificationErrors[0].error.message === 'injected delivery allocation failure',
      'the drive double fault did not report exactly one callback error');
    return Number(passed[1]);
  } finally { await host.close(); }
}

// Task-form calls on idle and driving instances.
async function entries(context, image) {
  const host = makeHost(context, image);
  try {
    await host.instance.initialize();
    context.assert(await host.task('echo', [5n]) === 5n, 'an idle Task-form call');
    context.assert(await host.fn('echo').callTask([6n]) === 6n, 'a wrapper Task-form call');
    const failed = await rejection(context, host.task('fail', ['boom']), 'TITAN');
    context.assert(decode(failed.bytes) === 'boom' && failed.status === 1 && failed.trace.length > 0,
      'a failed Task-form call lost its bytes, status or trace');
    context.assert(await host.task('nap', [10n]) === 'woke', 'a Task-form call waiting on a host request');
    const early = {why: 'pre-aborted'};
    const pre = new AbortController();
    pre.abort(early);
    const refused = await rejection(context, host.task('hold', [], {signal: pre.signal}), 'CANCELLED');
    context.assert(refused.reason === early && !host.notes.includes('holding'), 'a pre-aborted Task-form call started');
    const controller = new AbortController();
    const holding = host.task('hold', [], {signal: controller.signal});
    await until(context, () => host.notes.includes('holding'), 'hold did not start');
    context.assert(await host.call('echo', 7n) === 7n, 'a call queued during the drive');
    context.assert(await host.task('echo', [8n]) === 8n, 'a Task-form call joining the drive');
    const reason = {why: 'aborted while holding'};
    controller.abort(reason);
    const cancelled = await rejection(context, holding, 'CANCELLED');
    context.assert(cancelled.reason === reason, 'AbortSignal cancellation lost its reason');
    return host.notes.length;
  } finally { await host.close(); }
}

// Disposal while relinquished, mid-turn, with an orphaned cleanup wait, with
// no drive at all, and with host work that outlives cancellation.
async function disposal(context, image) {
  const summary = {};
  let host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const parked = host.call('park', 200n);
    await until(context, () => host.notes.includes('park parked'), 'park did not park');
    // From here the drive takes the queued entries' wake, then the
    // settlement's.
    const turns = driverTurns;
    const queuedCall = host.call('echo', 1n);
    const queuedTask = host.task('hold');
    const started = Date.now();
    const disposing = host.instance.dispose();
    await rejection(context, queuedCall, 'DISPOSED');
    await rejection(context, queuedTask, 'DISPOSED');
    await rejection(context, parked, 'DISPOSED');
    await disposing;
    summary.parkedMs = Date.now() - started;
    summary.parkedTurns = driverTurns - turns;
    context.assert(notes(host) === 'park parked|park cleanup instance disposed|' +
      'park new work: browser state is closing|park sleep: cancelled|park cleanup got 200',
      `park notes: ${notes(host)}`);
    context.assert(summary.parkedMs >= 150, `disposal did not wait for the cleanup's host request: ${summary.parkedMs} ms`);
    // Design 10.1 (FD-H1): the drive parks on the cleanup's request instead
    // of taking turns until it settles.
    context.assert(summary.parkedTurns <= 3,
      `disposal took ${summary.parkedTurns} driver turns while its cleanup waited`);
  } finally { await host.close(); }

  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    await rejection(context, host.call('dispose_mid_turn'), 'DISPOSED');
    context.assert(host.disposing, 'dispose_now did not run');
    await host.disposing;
    context.assert(notes(host) === 'peer parked|after dispose request|peer cleanup instance disposed',
      `mid-turn notes: ${notes(host)}`);
  } finally { await host.close(); }

  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const orphaned = host.call('orphan');
    await until(context, () => host.notes.includes('orphan parked'), 'orphan did not park');
    const disposing = host.instance.dispose();
    await rejection(context, orphaned, 'DISPOSED');
    await disposing;
    context.assert(notes(host) === 'orphan parked|orphan cleanup', `orphan notes: ${notes(host)}`);
  } finally { await host.close(); }

  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    await host.call('park_idle', 50n);
    const turns = driverTurns;
    await host.instance.dispose();
    summary.idleTurns = driverTurns - turns;
    context.assert(notes(host) === 'idle cleanup instance disposed|' +
      'idle new work: browser state is closing|idle sleep: cancelled|idle cleanup got 50',
      `shutdown notes: ${notes(host)}`);
    // The cleanup drive that dispose() starts parks the same way.
    context.assert(summary.idleTurns <= 3,
      `the cleanup drive took ${summary.idleTurns} driver turns while its cleanup waited`);
  } finally { await host.close(); }

  // The retained request keeps dispose() pending until it settles; the
  // detachable one's late settlement is dropped.
  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const retiring = host.call('retire', 250n, 500n);
    await until(context, () => host.notes.includes('late parked'), 'retire did not park');
    const disposing = host.instance.dispose(), marker = settledMarker(disposing);
    await rejection(context, retiring, 'DISPOSED');
    context.assert([...host.cancels].sort().join() === 'held,late', `cancelled host work: ${host.cancels}`);
    context.assert(!marker.settled, 'dispose() settled before its retained request');
    await disposing;
    context.assert(host.settled.join() === 'held', `host work settled before dispose() resolved: ${host.settled}`);
    await eventually(context, () => host.settled.length === 2, 'the detachable request never settled');
    await context.tick();
    context.assert(host.notificationErrors.length === 0, 'a settlement after disposal reached the state');
    context.assert([...host.notes].sort().join('|') === 'held cleanup instance disposed|held parked|' +
      'late cleanup instance disposed|late parked', `retire notes: ${notes(host)}`);
  } finally { await host.close(); }
  for (const settleChunk of [false, true]) {
    host = makeHost(context, image);
    try {
      await host.instance.initialize();
      const ticking = host.task('long_ticker_wait');
      await until(context, () => timers.count(2147483647) === 1, 'the long ticker never armed before disposal');
      context.assert(timers.fire(2147483647), 'the first long ticker chunk was not held');
      const lastChunk = 852516353; // 3000000000 - 2147483647
      await until(context, () => timers.count(lastChunk) === 1, 'the long ticker never armed its last chunk');
      // A settled chunk survives retainOwnerWork and fails to re-arm during
      // disposal delivery; its Titan callback must catch that failure.
      if (settleChunk) context.assert(timers.fire(lastChunk), 'the final long ticker chunk was not held');
      const disposing = host.instance.dispose();
      await rejection(context, ticking, 'DISPOSED');
      await disposing;
      context.assert(timers.held.size === 0, 'disposing a long ticker left its chunk armed');
      context.assert(host.notificationErrors.length === 0, 'disposing a long ticker reported a notification error');
    } finally { await host.close(); }
  }
  return summary;
}

// until() with room for thousands of Task starts.
async function eventually(context, predicate, message) {
  for (let attempt = 0; attempt < 5000; attempt++) {
    if (predicate()) return;
    await context.tick();
  }
  context.assert(false, message);
}

// Thousands of Tasks parked on host requests: disposal cancels every one with
// "instance disposed". It returns before collection is checked, so no
// suspended frame of this function retains the instance.
async function prepareCrowd(context, image, count) {
  const host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const driving = host.call('crowd', BigInt(count));
    await eventually(context, () => host.notes.length > 0, 'the crowd did not park');
    const reference = new WeakRef(host.instance);
    const disposing = host.instance.dispose();
    await rejection(context, driving, 'DISPOSED');
    await disposing;
    context.assert(notes(host) === `crowd parked ${count}|crowd cleaned ${count}`, `crowd notes: ${notes(host)}`);
    return reference;
  } finally {
    await host.close();
    host.instance = undefined;
    host.callables.clear();
  }
}

// The disposed instance is collectable after thousands of Tasks.
async function crowd(context, image) {
  const count = 2000;
  const reference = await prepareCrowd(context, image, count);
  for (let attempt = 0; attempt < 40 && reference.deref() !== undefined; attempt++) {
    await context.tick(); await context.gc(); await context.tick();
  }
  context.assert(reference.deref() === undefined, `a disposed instance survived collection after ${count} Tasks`);
  return count;
}

// The exit latch with a running Runtime, and dispose() after an exit.
async function exits(context, image) {
  let host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const exiting = host.call('exit_drive', 3n);
    await until(context, () => host.notes.includes('exit peer parked'), 'exit_drive did not park its peer');
    const joined = host.task('hold');
    for (const promise of [exiting, joined]) {
      const error = await rejection(context, promise, 'EXITED');
      context.assert(error.status === 3, 'an exited rejection lost its status');
    }
    context.assert(host.notes.includes('exit peer cleanup program exit'), `exit notes: ${notes(host)}`);
    for (const promise of [host.call('echo', 1n), host.task('echo', [1n]), observe(host.instance.drain()),
        observe(host.instance.run([]))]) {
      const error = await rejection(context, promise, 'EXITED');
      context.assert(error.status === 3, 'a later entry lost the exit status');
    }
    thrown(context, () => host.instance.notify(host.fn('echo'), 1n), 'EXITED');
    await host.instance.dispose();
    context.assert(decode(join(host.stdout)).endsWith('exit finalizer\n'),
      `dispose() after the exit did not run the state's finalizers: ${decode(join(host.stdout))}`);
  } finally { await host.close(); }

  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const holding = host.task('hold');
    await until(context, () => host.notes.includes('holding'), 'hold did not start');
    const exiter = host.task('exit_task', [4n]);
    for (const promise of [holding, exiter]) {
      const error = await rejection(context, promise, 'EXITED');
      context.assert(error.status === 4, 'a Task-form exit lost its status');
    }
  } finally { await host.close(); }

  host = makeHost(context, image);
  try {
    await host.instance.initialize();
    const failed = await rejection(context, host.call('exit_and_fail'), 'TITAN');
    context.assert(decode(failed.bytes) === 'exit and fail', 'a failure in an exiting drive was not reported');
    const latched = await rejection(context, host.call('echo', 1n), 'EXITED');
    context.assert(latched.status === 5, 'the exit latch after a failed drive');
  } finally { await host.close(); }
}

// C-created and public lua.new children are refused during the owner's drive.
async function ownership(context, image) {
  for (const creator of ['make_child', 'make_public_child']) {
    const host = makeHost(context, image);
    try {
      await host.instance.initialize();
      await host.call(creator);
      context.assert(await host.call('child_echo', 3n) === 3n, `${creator}: idle child call`);
      context.assert(await host.task('echo', [1n]) === 1n, `${creator}: child replaced the owner driver`);
      let finishNap;
      host.bindings.delay = (_ms, value) => ({kind: 'detachable',
        promise: new Promise(resolve => { finishNap = () => resolve(value); })});
      const napping = host.task('nap', [40n]);
      await until(context, () => host.notes.includes('napping'), 'nap did not start');
      if (creator === 'make_public_child') {
        context.assert(await host.task('public_child_probe') === 42n,
          'public child refused or drove synchronous work inside an owner Task');
        context.assert(await host.task('echo', [2n]) === 2n,
          'the public child replaced the owner callTask entry');
        await until(context, () => host.notes.includes('public owner notification'),
          'the child consumed or lost the owner notification');
        context.assert(host.notes.filter(note => note === 'public owner notification').length === 1,
          'the owner notification was delivered more than once');
      }
      await rejection(context, host.call('child_echo', 1n), 'REENTRY');
      thrown(context, () => host.instance.notify(host.fn('child_echo'), 1n), 'REENTRY');
      context.assert(typeof finishNap === 'function', 'the owner host request was not pending');
      finishNap();
      context.assert(await napping === 'woke', `${creator}: drive stopped after child refusal`);
      context.assert(await host.call('child_echo', 2n) === 2n, `${creator}: child call after drive`);
      context.assert(host.notificationErrors.length === 0, `${creator}: notification failed`);
    } finally { await host.close(); }
  }
}

// T1-1: a sole synchronous host wake arriving while async.loop() is parked in
// WAIT_HELD with no other wake source must wake the driver on negative retire_fn,
// preserve the barrier across a stray wake between drives, and retry cleanly.
async function retirementWake(context, image) {
  const host = makeHost(context, image);
  let completed = false;
  try {
    await host.instance.initialize();
    context.assert(host.controls, 'scheduler controls were not published');
    const drive = host.call('retirement_park');
    await until(context, () => host.notes.some(n => n.startsWith('retirement-id:')) &&
      host.notes.includes('retirement-parked') && host.controls.snapshot().parked,
      'retirement_park never reached WAIT_HELD');
    const snap = host.controls.snapshot();
    const summary = `driving=${snap.driving} parked=${snap.parked} requests=${snap.requests} ` +
      `queue=${snap.queue} turnScheduled=${snap.turnScheduled}`;
    context.assert(snap.driving && snap.parked && snap.requests === 0 &&
      snap.queue === 0 && !snap.turnScheduled,
      `expected WAIT_HELD with no other wake source: ${summary}`);
    const idNote = host.notes.find(n => n.startsWith('retirement-id:'));
    const [, state, slot, generation] = idNote.split(':').map(Number);
    let watchdogFired = false;
    const watchdog = setTimeout(() => {
      watchdogFired = true;
      host.instance.dispose({force: true}).catch(() => {});
    }, 3000);
    const wakeStatus = host.controls.fire(state, slot, generation);
    context.assert(wakeStatus === 0, `sole retirement wake failed: ${wakeStatus}`);
    let outcome;
    try {
      outcome = await drive;
    } finally {
      clearTimeout(watchdog);
    }
    context.assert(!watchdogFired,
      'sole host wake during WAIT_HELD failed to wake relinquished loop');
    context.assert(outcome === 'op:-5:async.native_retirement.retire:finished=0:listeners=0:polls=2',
      `unexpected drive 1 outcome: ${outcome}`);
    const strayStatus = host.controls.fire(state, slot, generation);
    context.assert(strayStatus === 0, `stray retirement wake failed: ${strayStatus}`);
    const retry = await host.call('retirement_retry');
    context.assert(retry === 'ok:77:listeners=1:before=2:after=3',
      `unexpected drive 2 retry outcome: ${retry}`);
    context.assert(host.notificationErrors.length === 0,
      `retirementWake recorded notification errors: ${host.notificationErrors.length}`);
    completed = true;
  } finally {
    if (!completed) await host.instance.dispose({force: true}).catch(() => {});
    await host.close();
  }
}

export async function run(context) {
  context.assert(context.args.length === 1, 'pass the scheduler image');
  const image = await context.image(context.args[0]);
  timers = watchTimers();
  const restoreTurns = watchTurns();
  try {
    const report = {verdict: 'PASS'};
    report.gate = await gate(context, image);
    report.entries = await entries(context, image);
    report.disposal = await disposal(context, image);
    report.crowd = await crowd(context, image);
    await exits(context, image);
    await ownership(context, image);
    await retirementWake(context, image);
    context.stdout(encode('SCHEDULER ' + JSON.stringify(report) + '\n'));
  } finally { restoreTurns(); timers.restore(); }
}
