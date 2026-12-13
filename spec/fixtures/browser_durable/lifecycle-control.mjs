import {start, failure, instrumentWindow} from './lifecycle-host.mjs';

const observer = instrumentWindow();
const errors = [];
addEventListener('unhandledrejection', event => errors.push(failure(event.reason)));
const image = new URL('../images/lifecycle.mjs', location.href).href;
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
function bounded(promise, detail = () => '') {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lifecycle control step did not settle: ${detail()}`)), 5000);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

globalThis.titanLifecycle = {
  async spa() {
    const before = observer.snapshot(), rounds = [];
    for (let i = 0; i < 4; ++i) {
      const scenario = await start(image);
      const running = observer.snapshot();
      const promise = scenario.instance.dispose();
      const stable = promise === scenario.instance.dispose({force: true});
      await promise; await scenario.running;
      rounds.push({running, after: observer.snapshot(), stable, outcome: scenario.outcome,
        cleanups: scenario.notes.filter(note => note === 'cleanup').length, failures: scenario.failures});
    }
    await pause();
    return {before, rounds, errors: [...errors]};
  },
  async frame(mode, poison = false) {
    const frame = document.createElement('iframe');
    frame.src = `lifecycle.html?mode=${mode}&trial=iframe-${mode}`;
    await new Promise((resolve, reject) => {
      frame.onload = resolve; frame.onerror = reject; document.body.append(frame);
    });
    const child = frame.contentWindow.titanLifecycle;
    await bounded(child.ready(), () => `${mode} ready`);
    const before = child.snapshot();
    let synthetic, stack;
    if (['in-drive', 'parked-callback', 'nested-callback'].includes(mode)) {
      stack = await bounded(child.removeFromStack(), () => `${mode} removal`);
      if (frame.isConnected) throw new Error(`${mode} did not remove its iframe`);
    } else {
      synthetic = await bounded(child.synthetic(), () => `${mode} synthetic ${JSON.stringify(child.snapshot())}`);
      if (poison) await bounded(child.trap());
      frame.remove();
    }
    const removed = child.snapshot();
    const after = await bounded(child.afterLoss(), () => `${mode} afterLoss ${JSON.stringify(child.snapshot())}`);
    await pause();
    return {before, synthetic, stack, removed, after, errors: [...errors]};
  },
  async multiple() {
    return Promise.all(Array.from({length: 3}, () => this.frame('retained')));
  },
  async worker() {
    const worker = new Worker(new URL('lifecycle-worker.mjs', location.href), {type: 'module'});
    try {
      return await bounded(new Promise((resolve, reject) => {
        worker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data);
        worker.onerror = event => reject(new Error(event.message));
        worker.postMessage(image);
      }));
    } finally { worker.terminate(); }
  },
};
