// Standalone bundler-style Worker fixture speaking the single-port Titan
// virtual-process MessageChannel protocol directly (for `{ worker: () => Worker }`).
const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function run(init, closeWorker) {
  const port = init.port;
  const chunks = [];
  const finish = () => {
    const body = chunks.map(c => decoder.decode(c)).join('');
    const bytes = encoder.encode(`worker:${init.args.join(':')}:${body}`);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    port.postMessage({ t: 'data', s: 1, b: copy }, [copy.buffer]);
    port.postMessage({ t: 'out_eof', s: 1 });
    port.postMessage({ t: 'out_eof', s: 2 });
    port.postMessage({ t: 'exit', code: 5, sig: null, num: 0 });
  };
  const onMsg = msg => {
    if (!msg) return;
    if (msg.t === 'data' && msg.s === 0) {
      chunks.push(msg.b);
      port.postMessage({ t: 'credit', s: 0, bytes: msg.b.byteLength, frames: 1 });
    } else if (msg.t === 'in_eof') {
      finish();
    } else if (msg.t === 'exit_ack') {
      port.close();
      closeWorker();
    }
  };
  if (threads) port.on('message', onMsg);
  else port.onmessage = ev => onMsg(ev.data);
  port.postMessage({ t: 'ready' });
}

if (threads) {
  threads.parentPort.once('message', msg => {
    if (msg?.t === 'init') {
      run(msg, () => {
        try { threads.parentPort.close(); } catch { /* Ignore. */ }
        globalThis.process.exit(0);
      });
    }
  });
} else {
  globalThis.addEventListener('message', function onInit(ev) {
    if (ev.data?.t === 'init') {
      globalThis.removeEventListener('message', onInit);
      run(ev.data, () => globalThis.close());
    }
  });
}
