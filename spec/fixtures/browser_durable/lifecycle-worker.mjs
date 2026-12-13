import {start, failure, instrumentWindow} from './lifecycle-host.mjs';

self.onmessage = async event => {
  const observer = instrumentWindow(), errors = [];
  addEventListener('unhandledrejection', event => errors.push(failure(event.reason)));
  try {
    const scenario = await start(event.data);
    const before = observer.snapshot();
    const promise = scenario.instance.dispose();
    const stable = promise === scenario.instance.dispose({force: true});
    await promise; await scenario.running;
    postMessage({before, after: observer.snapshot(), stable, errors, outcome: scenario.outcome,
      failures: scenario.failures, windowType: typeof window,
      cleanups: scenario.notes.filter(note => note === 'cleanup').length});
  } catch (cause) { postMessage({error: cause.stack ?? String(cause)}); }
  finally { observer.restore(); }
};
