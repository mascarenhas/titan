// Shared host harness for spec/browser/thread.test.mjs (runs in Node and in browser pages).
const live = new Set();

function failure(error) {
  return {
    name: error?.name ?? typeof error,
    code: error?.code ?? null,
    message: String(error?.message ?? error),
  };
}

export async function runScenario(url, args = [], opts = {}) {
  const blobUrls = [];
  let locateFile;
  let stdout = '';
  let stderr = '';
  const outDec = new TextDecoder();
  const errDec = new TextDecoder();
  let hook = null;
  const prevHook = globalThis.__titanThreadTestHook;
  globalThis.__titanThreadTestHook = h => {
    if (!h.isWorker) hook = h;
  };
  let instance;
  let forcePromise = null;
  let result = null;
  let error = null;
  let statsBeforeDispose = null;
  let stressResult = null;
  let disposal = null;
  let precompiledLocated = [];
  let boundaryChan = 0;
  let dynamicNotifies = 0;
  let leasesBeforeRecv = 0;
  const origNotify = Atomics.notify;
  let notifyWrapped = false;
  const restoreNotify = () => {
    if (notifyWrapped) {
      Atomics.notify = origNotify;
      notifyWrapped = false;
    }
  };
  const expectThrows = (fn, label) => {
    let threw = false;
    try { fn(); } catch { threw = true; }
    if (!threw) throw new Error(`expected throw: ${label}`);
  };

  try {
    let moduleUrl = url;
    if (opts.asBlob) {
      const fetchBlob = async (src, type) => {
        const res = await fetch(src);
        if (!res.ok) throw new Error(`fetch ${src}: HTTP ${res.status}`);
        const blobUrl = URL.createObjectURL(new Blob([await res.arrayBuffer()], {type}));
        blobUrls.push(blobUrl);
        return blobUrl;
      };
      const base = url.replace(/\.mjs$/, '');
      moduleUrl = await fetchBlob(url, 'text/javascript');
      const wasmUrl = await fetchBlob(`${base}.wasm`, 'application/wasm');
      const traceUrl = await fetchBlob(`${base}.wasm.trace.gz`, 'application/octet-stream');
      locateFile = name => (name.endsWith('.wasm.trace.gz') ? traceUrl : wasmUrl);
    }
    const {default: create, compile} = await import(moduleUrl);
    let precompiled = null;
    if (opts.precompiled) {
      precompiled = await compile(locateFile ? {locateFile} : {});
      if (!(precompiled.wasmModule instanceof WebAssembly.Module) || !(precompiled.traceBytes instanceof Uint8Array)) {
        throw new Error('compile() did not return { wasmModule, traceBytes } for thread image');
      }
      const prevLocate = locateFile;
      locateFile = (name, dir) => {
        precompiledLocated.push(name);
        if (name.endsWith('.wasm.trace.gz') || (name.endsWith('.wasm') && !name.endsWith('.sqlite3.wasm'))) {
          throw new Error(`precompiled thread image must not locate ${name}`);
        }
        return prevLocate ? prevLocate(name, dir) : new URL(name, dir).href;
      };
    }
    let imports;
    if (opts.loadImportsFrom) {
      imports = (await import(opts.loadImportsFrom)).default;
    }
    const bindings = {
      trigger(name) {
        if (name === 'stall_alloc') {
          hook?.setSpinTimeoutMs(25);
          hook?.stallAllocLock();
        } else if (name === 'stall_alloc_no_timeout_change') {
          hook?.stallAllocLock();
        } else if (name === 'kill_worker') {
          hook?.killAnyWorker();
        } else if (name === 'inject_oom_1') {
          hook?.injectOom(1);
        } else if (name === 'inject_child_dispose_err') {
          hook?.setNextChildFault('dispose');
        } else if (name === 'inject_child_oom_complete') {
          hook?.setNextChildFault('oom_complete');
        } else if (name === 'inject_child_fail_bootstrap') {
          hook?.setNextChildFault('fail_take_entry');
        } else if (name === 'tamper_nonce') {
          hook?.tamperNextStart(payload => {
            const bad = new Uint8Array(payload.nonce);
            bad[0] ^= 0xff;
            payload.nonce = bad;
          });
        } else if (name === 'tamper_post_throw') {
          hook?.tamperNextStart(() => {
            throw new Error('simulated-postMessage-throw');
          });
        } else if (name === 'test_binding_boundary_live') {
          const key = hook.getCapKey();
          const fn = hook.getBinding();
          const offsets = hook.stats().channelLeaseOffsets;
          if (!offsets || offsets.length === 0) throw new Error('missing live channel lease');
          boundaryChan = offsets[offsets.length - 1];
          const wrongKey = new Uint8Array(16);
          wrongKey[0] = key[0] ^ 0xff;
          expectThrows(() => fn(wrongKey, 'wait_send', boundaryChan), 'wrong capKey');
          expectThrows(() => fn(key, 'bogus_op', boundaryChan), 'unknown command');
          expectThrows(() => fn(key, 'wait_send', -1), 'negative offset');
          expectThrows(() => fn(key, 'wait_send', 0x100000000), 'u32 overflow');
          expectThrows(() => fn(key, 'wait_send', boundaryChan + 0x100000000), 'wrapped offset');
          expectThrows(() => fn(key, 'wait_send', boundaryChan + 0.5), 'fractional offset');
          expectThrows(() => fn(key, 'wait_send', boundaryChan + 4096), 'unowned offset');
          expectThrows(() => fn(key, 'wait_finish', boundaryChan), 'channel used as wait_finish');
          expectThrows(() => fn(key, 'wait_retire', boundaryChan), 'channel used as wait_retire');
          expectThrows(() => fn(key, 'cancel', boundaryChan), 'channel used as cancel');
          const rs = fn(key, 'wait_send', boundaryChan);
          rs?.cancel?.();
          const rr = fn(key, 'wait_recv', boundaryChan);
          rr?.cancel?.();
        } else if (name === 'test_binding_boundary_rx_only') {
          const key = hook.getCapKey();
          const fn = hook.getBinding();
          expectThrows(() => fn(key, 'wait_send', boundaryChan), 'wait_send after Sender closed');
          const rr = fn(key, 'wait_recv', boundaryChan);
          rr?.cancel?.();
        } else if (name === 'test_binding_boundary_closed') {
          const key = hook.getCapKey();
          const fn = hook.getBinding();
          expectThrows(() => fn(key, 'wait_send', boundaryChan), 'wait_send on closed channel');
          expectThrows(() => fn(key, 'wait_recv', boundaryChan), 'wait_recv on closed channel');
        } else if (name === 'waithub_stress_100k') {
          const key = hook.getCapKey();
          const fn = hook.getBinding();
          const offsets = hook.stats().channelLeaseOffsets;
          if (!offsets || offsets.length === 0) throw new Error('missing channel for WaitHub stress');
          const ch = offsets[offsets.length - 1];
          const before = hook.stats().physicalWaits;
          const cycles = 100000;
          for (let i = 0; i < cycles; i++) {
            const req = fn(key, 'wait_recv', ch);
            req?.cancel?.();
          }
          const after = hook.stats();
          stressResult = {
            cycles,
            addedPhysicalWaits: after.physicalWaits - before,
            activeHubs: after.activeHubs,
            totalSubscribers: after.totalSubscribers,
          };
        } else if (name === 'arm_poison_channel_unlock' || name === 'arm_poison_channel_unlock_recv') {
          dynamicNotifies = 0;
          leasesBeforeRecv = hook.stats().channelLeases;
          if (!notifyWrapped) {
            notifyWrapped = true;
            Atomics.notify = (arr, idx, count) => {
              // Index 2 is SUPER_POISON_SEQ_IDX (fixed superblock poison word).
              if (idx !== 2) dynamicNotifies++;
              return origNotify.call(Atomics, arr, idx, count);
            };
          }
          hook.poisonBeforeNextUnlock('channel');
        } else if (name === 'assert_zero_dynamic_notify') {
          restoreNotify();
          if (dynamicNotifies !== 0) {
            throw new Error(`expected 0 dynamic Atomics.notify after unlock poison, got ${dynamicNotifies}`);
          }
        } else if (name === 'assert_zero_dynamic_notify_and_no_lease_adopt') {
          restoreNotify();
          if (dynamicNotifies !== 0) {
            throw new Error(`expected 0 dynamic Atomics.notify after unlock poison, got ${dynamicNotifies}`);
          }
          const afterLeases = hook.stats().channelLeases;
          if (afterLeases !== leasesBeforeRecv) {
            throw new Error(`try_recv adopted leases after unlock poison: before=${leasesBeforeRecv} after=${afterLeases}`);
          }
        } else if (name === 'assert_zero_workers') {
          const w = hook.stats().workers;
          if (w !== 0) throw new Error(`expected 0 live workers, got ${w}`);
        } else if (name === 'ready_for_force') {
          forcePromise = new Promise(resolve => setTimeout(resolve, 10)).then(() =>
            instance.dispose({force: true}).then(() => null, cause => failure(cause)));
        }
        return null;
      },
    };
    const createOpts = {
      requireTrace: opts.requireTrace,
      stdout: bytes => { stdout += outDec.decode(bytes, {stream: true}); },
      stderr: bytes => { stderr += errDec.decode(bytes, {stream: true}); },
      bindings,
      ...(precompiled ? {wasmModule: precompiled.wasmModule, traceBytes: precompiled.traceBytes} : {}),
      ...(locateFile ? {locateFile} : {}),
      ...(imports ? {imports} : {}),
      ...(opts.importsModule ? {importsModule: opts.importsModule} : {}),
    };
    instance = create(createOpts);
    live.add(instance);
    try {
      result = await instance.run(args);
    } catch (cause) {
      error = failure(cause);
    }
    if (hook) statsBeforeDispose = hook.stats();
    if (forcePromise) {
      disposal = await forcePromise;
    } else {
      try {
        await instance.dispose();
      } catch (cause) {
        disposal = failure(cause);
      }
    }
  } finally {
    restoreNotify();
    globalThis.__titanThreadTestHook = prevHook;
    if (instance) live.delete(instance);
    for (const blobUrl of blobUrls) URL.revokeObjectURL(blobUrl);
  }
  return {
    kind: result?.kind ?? null,
    status: result?.status ?? null,
    bytes: result?.bytes ? new TextDecoder().decode(result.bytes) : '',
    trace: result?.trace ? new TextDecoder().decode(result.trace) : '',
    stdout,
    stderr,
    error,
    disposal,
    stats: statsBeforeDispose,
    stress: stressResult,
    precompiledLocated,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
  };
}

export async function forceDisposeAll() {
  const items = [...live];
  live.clear();
  for (const instance of items) {
    try { await instance.dispose({force: true}); } catch { /* ignore */ }
  }
  return items.length;
}
