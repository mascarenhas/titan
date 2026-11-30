// Titan's browser virtual-process runtime (os.spawn). Embedded in `<stem>.mjs`
// only when the image imports `env.titan_browser_process_linked`, and wired as
// the image binding's `process` entry. Owns only host-only Web Worker /
// node:worker_threads Worker creation, MessageChannel pipe framing, and the
// child Worker module harness; validation, signal tables, and parent stdin
// credit accounting remain in titan/os/{process,stdio}.browser.titan.

export function titanBrowserProcess(owner, rawProcesses, image) {
  const WINDOW_BYTES = 65536, WINDOW_FRAMES = 256, CHUNK_BYTES = 16384;
  const MODE_CAPTURE = 1, MODE_PARENT = 2, MODE_MERGED = 3;
  const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
  const nodeUrl = threads ? globalThis.process.getBuiltinModule('node:url') : null;
  const decoder = new TextDecoder();
  const registry = new Map();
  const liveProcesses = new Set();
  const terminating = new Set();

  const resolveSpecifier = (specifier, name) => {
    if (specifier instanceof URL) return specifier.href;
    if (typeof specifier !== 'string' || !specifier || specifier.includes('\0')) {
      throw new TypeError(`browser process "${name}" module specifier must be a non-empty string or URL without NUL`);
    }
    if (threads && specifier.startsWith('/')) return nodeUrl.pathToFileURL(specifier).href;
    const base = (!threads && globalThis.document?.baseURI) || image.moduleUrl;
    try { return new URL(specifier, base).href; }
    catch (cause) { throw new TypeError(`browser process "${name}" has invalid URL ${JSON.stringify(specifier)}: ${cause.message}`); }
  };

  if (rawProcesses !== undefined) {
    if (rawProcesses === null || typeof rawProcesses !== 'object' || Array.isArray(rawProcesses)) {
      throw new TypeError('browser processes must be an object');
    }
    for (const [name, entry] of Object.entries(rawProcesses)) {
      if (!name || name.includes('\0')) {
        throw new TypeError('browser process name must be a non-empty string without NUL');
      }
      if (typeof entry === 'function') {
        throw new TypeError(`browser process "${name}" cannot be a raw function; Worker processes require a module URL, { module, export }, or { worker } factory`);
      }
      if (typeof entry === 'string' || entry instanceof URL) {
        registry.set(name, { kind: 'module', url: resolveSpecifier(entry, name), exportName: 'default' });
      } else if (entry !== null && typeof entry === 'object') {
        if (entry.worker !== undefined) {
          if (typeof entry.worker !== 'function') {
            throw new TypeError(`browser process "${name}".worker must be a function returning a Worker`);
          }
          const url = entry.module !== undefined ? resolveSpecifier(entry.module, name) : null;
          const exportName = entry.export === undefined ? 'default' : entry.export;
          if (typeof exportName !== 'string' || !exportName) {
            throw new TypeError(`browser process "${name}".export must be a non-empty string`);
          }
          registry.set(name, { kind: 'worker', factory: entry.worker, url, exportName });
        } else if (entry.module !== undefined) {
          const exportName = entry.export === undefined ? 'default' : entry.export;
          if (typeof exportName !== 'string' || !exportName) {
            throw new TypeError(`browser process "${name}".export must be a non-empty string`);
          }
          registry.set(name, { kind: 'module', url: resolveSpecifier(entry.module, name), exportName });
        } else {
          throw new TypeError(`browser process "${name}" must be a module URL, { module, export }, or { worker } factory`);
        }
      } else {
        throw new TypeError(`browser process "${name}" must be a module URL, { module, export }, or { worker } factory`);
      }
    }
  }

  const copyChunkSlice = (chunk, offset, n) => {
    const copy = new Uint8Array(n);
    copy.set(new Uint8Array(chunk.buffer, chunk.byteOffset + offset, n));
    return copy;
  };

  const unpackStrings = bytes => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(0, true);
    const out = [];
    let pos = 4;
    for (let i = 0; i < count; i++) {
      const len = view.getUint32(pos, true);
      pos += 4;
      out.push(decoder.decode(bytes.subarray(pos, pos + len)));
      pos += len;
    }
    return out;
  };

  const buildEnvObject = entries => {
    const env = Object.create(null);
    for (const item of entries) {
      const eq = item.indexOf('=');
      if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
    }
    return env;
  };

  class ProcessEntry {
    constructor(worker, port, mode, isModuleWorker) {
      this.worker = worker;
      this.port = port;
      this.mode = mode;
      this.isModuleWorker = isModuleWorker;
      this.emit = null;
      this.pendingEvents = [];
      this.terminal = false;
      this.workerTerminated = false;
      this.stdinClosed = false;
      this.stdinByteCredit = mode[0] === MODE_PARENT ? 0 : WINDOW_BYTES;
      this.stdinFrameCredit = mode[0] === MODE_PARENT ? 0 : WINDOW_FRAMES;
      this.parentStdinPumping = false;
      this.stdinPending = null;
      this.stdinPendingOffset = 0;
      this.parentOutPending = 0;
      this.deferredExit = null;
      this.outEof = { 1: false, 2: false };
      this.rclosed = { 1: false, 2: false };
      this.startupResolve = null;
      this.startupReject = null;
      this.startupCleanup = null;
      this.cspError = null;
      liveProcesses.add(this);
      const onPortMessage = msg => this.handleMessage(msg);
      if (threads) port.on('message', onPortMessage);
      else port.onmessage = ev => onPortMessage(ev.data);
      if (typeof worker.on === 'function') {
        worker.on('error', err => this.onStartupOrExit(1, err instanceof Error ? err.message : String(err)));
        worker.on('exit', code => this.onStartupOrExit(code || 1, `worker exited with code ${code}`));
      } else {
        worker.addEventListener('error', ev => {
          if (this.startupReject) ev.preventDefault?.();
          this.onStartupOrExit(1, ev?.message || 'worker creation blocked');
        });
      }
    }

    post(msg, transfer) {
      if (this.terminal) return false;
      try {
        if (transfer && transfer.length) this.port.postMessage(msg, transfer);
        else this.port.postMessage(msg);
        return true;
      } catch {
        return false;
      }
    }

    deliver(...args) {
      if (this.emit) this.emit(...args);
      else this.pendingEvents.push(args);
    }

    attach(emit) {
      this.emit = emit;
      if (this.pendingEvents.length) {
        const queued = this.pendingEvents;
        this.pendingEvents = [];
        for (const args of queued) emit(...args);
      }
      if (this.terminal) this.emit = null;
    }

    detach() {
      this.emit = null;
    }

    handleMessage(msg) {
      if (!msg || typeof msg !== 'object' || this.terminal) return;
      if (msg.t === 'ready') {
        const resolve = this.startupResolve;
        this.startupResolve = this.startupReject = null;
        this.startupCleanup?.();
        this.startupCleanup = null;
        if (resolve) resolve(this);
        return;
      }
      if (msg.t === 'data') {
        const s = msg.s;
        if (s !== 1 && s !== 2) return;
        const b = msg.b instanceof Uint8Array ? msg.b : new Uint8Array(msg.b);
        if (this.mode[s] === MODE_PARENT) {
          const channel = s === 1 ? owner.out : owner.err;
          this.parentOutPending++;
          const req = channel.write(b);
          if (owner.pumpable(owner.active)) channel.pump(owner.active);
          req.promise.then(() => {
            this.parentOutPending--;
            if (!this.terminal && !this.outEof[s] && !this.rclosed[s] && b.byteLength > 0) {
              this.post({ t: 'credit', s, bytes: b.byteLength, frames: 1 });
            }
            this.maybeFlushDeferredExit();
          }, () => {
            this.parentOutPending--;
            if (!this.terminal && !this.rclosed[s]) {
              this.rclosed[s] = true;
              this.post({ t: 'rclose', s });
            }
            this.maybeFlushDeferredExit();
          });
          return;
        }
        if (this.rclosed[s]) return;
        this.deliver('data', BigInt(s), b);
      } else if (msg.t === 'credit' && msg.s === 0) {
        const bytes = Number(msg.bytes) | 0;
        const frames = Number(msg.frames) | 0;
        if (this.mode[0] === MODE_PARENT) {
          this.stdinByteCredit += bytes;
          this.stdinFrameCredit += frames;
          this.pumpParentStdin();
        } else {
          this.deliver('credit', BigInt(bytes), BigInt(frames));
        }
      } else if (msg.t === 'in_closed') {
        this.stdinClosed = true;
        if (this.mode[0] === MODE_CAPTURE) this.deliver('in_closed');
      } else if (msg.t === 'out_eof') {
        const s = msg.s;
        if (s !== 1 && s !== 2) return;
        this.outEof[s] = true;
        if (this.mode[s] !== MODE_PARENT) this.deliver('out_eof', BigInt(s));
      } else if (msg.t === 'exit') {
        if (this.deferredExit) return;
        this.post({ t: 'exit_ack' });
        const code = Number(msg.code) | 0;
        const sig = typeof msg.sig === 'string' ? msg.sig : null;
        const num = Number(msg.num) | 0;
        if (this.parentOutPending > 0) {
          this.deferredExit = { code, sig, num };
        } else {
          this.latchTerminal(code, sig, num, false);
        }
      }
    }

    maybeFlushDeferredExit() {
      if (this.deferredExit && this.parentOutPending === 0 && !this.terminal) {
        const { code, sig, num } = this.deferredExit;
        this.deferredExit = null;
        this.latchTerminal(code, sig, num, false);
      }
    }

    onStartupOrExit(code, detail) {
      if (this.startupReject) {
        const reject = this.startupReject;
        this.startupResolve = this.startupReject = null;
        this.startupCleanup?.();
        this.startupCleanup = null;
        const isCsp = Boolean(this.cspError) || (!threads && this.isModuleWorker);
        const message = this.cspError || detail || 'worker failed to start';
        this.hardKill();
        reject(new Error(`${isCsp ? 'EACCES' : 'EIO'}:${message}`));
        return;
      }
      if (this.terminal || this.deferredExit) return;
      this.latchTerminal(code, null, 0, true);
    }

    hardKill() {
      if (this.startupReject) {
        const reject = this.startupReject;
        this.startupResolve = this.startupReject = null;
        this.startupCleanup?.();
        this.startupCleanup = null;
        reject(new Error('EIO:process aborted before startup'));
      }
      if (this.terminal) return;
      this.latchTerminal(0, 'kill', 9, true);
    }

    latchTerminal(code, sig, num, forced) {
      if (this.terminal) return;
      this.terminal = true;
      this.deferredExit = null;
      this.stdinClosed = true;
      liveProcesses.delete(this);
      try {
        if (!threads) this.port.onmessage = null;
        this.port.close();
      } catch { /* Port already closed. */ }
      if (forced) this.terminateWorker();
      this.deliver('exit', BigInt(code), sig, BigInt(num));
      this.emit = null;
    }

    terminateWorker() {
      if (this.workerTerminated) return;
      this.workerTerminated = true;
      try {
        const result = this.worker.terminate();
        if (result && typeof result.then === 'function') {
          const tracked = Promise.resolve(result).catch(() => {}).finally(() => terminating.delete(tracked));
          terminating.add(tracked);
        }
      } catch { /* Worker already terminated. */ }
    }

    async pumpParentStdin() {
      if (this.parentStdinPumping || this.terminal || this.stdinClosed) return;
      if (!owner.options?.stdin) {
        this.stdinClosed = true;
        this.post({ t: 'in_eof' });
        return;
      }
      this.parentStdinPumping = true;
      try {
        while (!this.terminal && !this.stdinClosed) {
          if (this.stdinPending) {
            while (this.stdinPendingOffset < this.stdinPending.byteLength && !this.terminal && !this.stdinClosed) {
              if (this.stdinByteCredit === 0 || this.stdinFrameCredit === 0) return;
              const n = Math.min(this.stdinPending.byteLength - this.stdinPendingOffset, this.stdinByteCredit, CHUNK_BYTES);
              const copy = copyChunkSlice(this.stdinPending, this.stdinPendingOffset, n);
              this.stdinByteCredit -= n;
              this.stdinFrameCredit -= 1;
              this.stdinPendingOffset += n;
              this.post({ t: 'data', s: 0, b: copy }, [copy.buffer]);
            }
            if (this.stdinPendingOffset >= this.stdinPending.byteLength) {
              this.stdinPending = null;
              this.stdinPendingOffset = 0;
            }
            continue;
          }
          if (this.stdinByteCredit === 0 || this.stdinFrameCredit === 0) return;
          let raw;
          try {
            const stdinFn = owner.options?.stdin;
            if (!stdinFn) { raw = null; }
            else {
              owner.inHost++;
              try { raw = stdinFn(); }
              finally { owner.inHost--; }
              raw = await raw;
            }
          } catch {
            this.stdinClosed = true;
            this.post({ t: 'in_eof' });
            return;
          }
          if (this.terminal || this.stdinClosed) return;
          if (raw === null || raw === undefined) {
            this.stdinClosed = true;
            this.post({ t: 'in_eof' });
            return;
          }
          const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          if (bytes.byteLength === 0) continue;
          this.stdinPending = bytes;
          this.stdinPendingOffset = 0;
        }
      } finally {
        this.parentStdinPumping = false;
      }
    }
  }

  async function createProcess(file, stdinMode, stdoutMode, stderrMode, cwd, packedArgs, packedEnv) {
    const entry = registry.get(file);
    if (!entry) throw new Error(`ENOENT:no such file or directory: ${file}`);
    const mode = [Number(stdinMode), Number(stdoutMode), Number(stderrMode)];
    const args = [file, ...unpackStrings(packedArgs)];
    const env = buildEnvObject(unpackStrings(packedEnv));
    const isModuleWorker = entry.kind === 'module';
    let worker;
    try {
      worker = entry.kind === 'worker' ? entry.factory() :
        threads ? new threads.Worker(new URL(image.moduleUrl), { workerData: { titanOsProcess: true } }) :
        new Worker(new URL('#titan-os-process', image.moduleUrl), { type: 'module' });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (cause?.name === 'SecurityError' || /content security policy|csp|worker-src/i.test(message)) {
        throw new Error(`EACCES:${message}`);
      }
      throw new Error(`EIO:${message}`);
    }
    if (!worker || typeof worker.postMessage !== 'function' || typeof worker.terminate !== 'function') {
      throw new Error('EIO:browser process worker factory must return a Worker');
    }
    const channel = threads ? new threads.MessageChannel() : new MessageChannel();
    const proc = new ProcessEntry(worker, channel.port1, mode, isModuleWorker);
    const init = { t: 'init', port: channel.port2, args, env, cwd, mode };
    if (entry.url) {
      init.module = entry.url;
      init.exportName = entry.exportName;
    }
    let startup = null;
    if (isModuleWorker) {
      startup = new Promise((resolve, reject) => {
        proc.startupResolve = resolve;
        proc.startupReject = reject;
      });
      if (!threads && typeof globalThis.addEventListener === 'function') {
        const onCsp = ev => {
          if (ev.effectiveDirective === 'worker-src' || ev.violatedDirective?.startsWith('worker-src') ||
              ev.effectiveDirective === 'script-src') {
            proc.cspError = `Content Security Policy blocked worker (${ev.effectiveDirective || ev.violatedDirective})`;
          }
        };
        globalThis.addEventListener('securitypolicyviolation', onCsp);
        proc.startupCleanup = () => globalThis.removeEventListener('securitypolicyviolation', onCsp);
      }
    }
    try {
      worker.postMessage(init, [channel.port2]);
    } catch (cause) {
      proc.hardKill();
      try { channel.port2.close(); } catch { /* Ignore port close error. */ }
      throw new Error(`EIO:${cause instanceof Error ? cause.message : String(cause)}`);
    }
    return startup ? await startup : proc;
  }

  function binding(op, a, b, c, d, e, f, g) {
    if (op === 'create') return { kind: 'retained', promise: createProcess(a, b, c, d, e, f, g) };
    if (op === 'attach') {
      return {
        kind: 'listener',
        subscribe(emit) {
          a.attach(emit);
          return () => a.detach();
        },
      };
    }
    if (op === 'abort') {
      a.hardKill();
      return;
    }
    if (op === 'write') {
      if (a.terminal || a.stdinClosed) return false;
      const copy = copyChunkSlice(b, 0, b.byteLength);
      return a.post({ t: 'data', s: 0, b: copy }, [copy.buffer]);
    }
    if (op === 'in_eof') {
      if (!a.terminal && !a.stdinClosed) {
        a.stdinClosed = true;
        a.post({ t: 'in_eof' });
      }
      return;
    }
    if (op === 'credit') {
      const s = Number(b);
      if (!a.terminal && !a.outEof[s] && !a.rclosed[s]) {
        a.post({ t: 'credit', s, bytes: Number(c), frames: Number(d) });
      }
      return;
    }
    if (op === 'rclose') {
      const s = Number(b);
      const merged = Boolean(c);
      if (!a.terminal) {
        if (!a.rclosed[s]) {
          a.rclosed[s] = true;
          a.post({ t: 'rclose', s });
        }
        if (merged && !a.rclosed[2]) {
          a.rclosed[2] = true;
          a.post({ t: 'rclose', s: 2 });
        }
      }
      return;
    }
    if (op === 'kill') {
      const name = b, num = Number(c);
      if (num === 9) {
        a.hardKill();
        return;
      }
      if (!a.terminal && !a.deferredExit) a.post({ t: 'sig', name, num });
      return;
    }
    throw new TypeError(`unknown titan:process op ${op}`);
  }

  return {
    binding,
    imports: () => ({ titan_browser_process_linked: () => 1 }),
    terminateAll() {
      for (const proc of [...liveProcesses]) proc.hardKill();
      return Promise.all([...terminating]);
    },
  };
}

// Worker half: runs only when the linked `<stem>.mjs` is spawned as a virtual
// process Worker (Node workerData.titanOsProcess or browser #titan-os-process).
(() => {
  const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
  const isNodeWorker = Boolean(threads && !threads.isMainThread && threads.workerData?.titanOsProcess === true);
  const isBrowserWorker = !threads && typeof WorkerGlobalScope === 'function' &&
    globalThis instanceof WorkerGlobalScope && globalThis.location?.hash === '#titan-os-process';
  if (!isNodeWorker && !isBrowserWorker) return;

  const WINDOW_BYTES = 65536, WINDOW_FRAMES = 256, CHUNK_BYTES = 16384;
  const MODE_PARENT = 2, MODE_MERGED = 3;
  const encoder = new TextEncoder();

  const makeEpipe = () => Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
  const copySlice = (view, offset, n) => {
    const copy = new Uint8Array(n);
    copy.set(new Uint8Array(view.buffer, view.byteOffset + offset, n));
    return copy;
  };
  const toBytes = chunk => {
    if (chunk instanceof Uint8Array) return chunk;
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (typeof chunk === 'string') return encoder.encode(chunk);
    throw new TypeError('process pipe write requires a Uint8Array, ArrayBufferView, ArrayBuffer, or string');
  };

  async function runHarness(init, closeWorker) {
    const port = init.port;
    port.postMessage({ t: 'ready' });
    const mode = init.mode || [1, 1, 1];
    const inQueue = [];
    let inEof = false, inClosed = false, waitingPull = null, startedParentPull = false;
    let exiting = false, ackResolve = null;
    const ackPromise = new Promise(resolve => { ackResolve = resolve; });

    const makeSink = streamId => {
      const sink = {
        streamId,
        byteCredit: WINDOW_BYTES,
        frameCredit: WINDOW_FRAMES,
        peerClosed: false,
        transportClosed: false,
        waiters: [],
        wake() {
          const list = this.waiters.splice(0);
          for (const resolve of list) resolve();
        },
        credit(bytes, frames) {
          this.byteCredit += bytes;
          this.frameCredit += frames;
          this.wake();
        },
        rclose() {
          this.peerClosed = true;
          this.wake();
        },
        closeTransport() {
          if (this.transportClosed) return;
          this.transportClosed = true;
          this.wake();
          port.postMessage({ t: 'out_eof', s: this.streamId });
        },
        async write(rawChunk) {
          const view = toBytes(rawChunk);
          if (this.peerClosed || this.transportClosed) throw makeEpipe();
          const total = view.byteLength;
          if (total === 0) return;
          let offset = 0;
          while (offset < total) {
            while ((this.byteCredit === 0 || this.frameCredit === 0) &&
                   !this.peerClosed && !this.transportClosed) {
              await new Promise(resolve => this.waiters.push(resolve));
            }
            if (this.peerClosed || this.transportClosed) throw makeEpipe();
            const n = Math.min(total - offset, this.byteCredit, CHUNK_BYTES);
            const copy = copySlice(view, offset, n);
            this.byteCredit -= n;
            this.frameCredit -= 1;
            offset += n;
            port.postMessage({ t: 'data', s: this.streamId, b: copy }, [copy.buffer]);
          }
        },
      };
      return sink;
    };

    const merged = mode[1] === MODE_MERGED;
    const stdoutSink = makeSink(1);
    const stderrSink = merged ? stdoutSink : makeSink(2);

    const abortController = new AbortController();
    const signalHandlers = [];
    let lastSignal = null, signalTrapped = false;
    const onSignal = handler => {
      if (typeof handler !== 'function') throw new TypeError('onSignal handler must be a function');
      signalTrapped = true;
      signalHandlers.push(handler);
      return () => {
        const index = signalHandlers.indexOf(handler);
        if (index !== -1) signalHandlers.splice(index, 1);
      };
    };

    const onPortMessage = msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'data' && msg.s === 0) {
        if (!inClosed) {
          inQueue.push(msg.b instanceof Uint8Array ? msg.b : new Uint8Array(msg.b));
          if (waitingPull) { const w = waitingPull; waitingPull = null; w(); }
        }
      } else if (msg.t === 'in_eof') {
        inEof = true;
        if (waitingPull) { const w = waitingPull; waitingPull = null; w(); }
      } else if (msg.t === 'credit') {
        if (msg.s === 1) stdoutSink.credit(msg.bytes, msg.frames);
        else if (msg.s === 2) stderrSink.credit(msg.bytes, msg.frames);
      } else if (msg.t === 'rclose') {
        if (msg.s === 1) stdoutSink.rclose();
        else if (msg.s === 2) stderrSink.rclose();
      } else if (msg.t === 'sig') {
        lastSignal = { name: msg.name, num: msg.num };
        const err = Object.assign(new Error(`terminated by signal ${msg.name}`), {
          name: 'AbortError', signal: msg.name, signalNumber: msg.num,
        });
        for (const fn of [...signalHandlers]) {
          try { fn(msg.name, msg.num); } catch { /* Guest handler errors do not stop abort. */ }
        }
        if (!abortController.signal.aborted) abortController.abort(err);
      } else if (msg.t === 'exit_ack') {
        ackResolve?.();
      }
    };
    if (isNodeWorker) port.on('message', onPortMessage);
    else port.onmessage = ev => onPortMessage(ev.data);

    const stdin = new ReadableStream({
      async pull(controller) {
        if (mode[0] === MODE_PARENT && !startedParentPull) {
          startedParentPull = true;
          port.postMessage({ t: 'credit', s: 0, bytes: WINDOW_BYTES, frames: WINDOW_FRAMES });
        }
        while (inQueue.length === 0 && !inEof && !inClosed) {
          await new Promise(resolve => { waitingPull = resolve; });
        }
        if (inClosed) {
          try { controller.close(); } catch { /* Already closed. */ }
          return;
        }
        if (inQueue.length > 0) {
          const chunk = inQueue.shift();
          controller.enqueue(chunk);
          if (!inEof && !inClosed && chunk.byteLength > 0) {
            port.postMessage({ t: 'credit', s: 0, bytes: chunk.byteLength, frames: 1 });
          }
          return;
        }
        controller.close();
      },
      cancel() {
        if (inClosed) return;
        inClosed = true;
        inQueue.length = 0;
        if (waitingPull) { const w = waitingPull; waitingPull = null; w(); }
        if (!inEof) port.postMessage({ t: 'in_closed' });
      },
    }, { highWaterMark: 0 });

    const stdout = new WritableStream({ write(chunk) { return stdoutSink.write(chunk); } });
    const stderr = new WritableStream({ write(chunk) { return stderrSink.write(chunk); } });

    const ctx = Object.freeze({
      args: Object.freeze([...(init.args || [])]),
      env: Object.freeze(Object.assign(Object.create(null), init.env || {})),
      cwd: init.cwd || '/',
      stdin,
      stdout,
      stderr,
      signal: abortController.signal,
      onSignal,
    });

    if (isNodeWorker) {
      globalThis.process.on('unhandledRejection', err => {
        if (exiting && err?.code === 'EPIPE') return;
        throw err;
      });
    } else {
      globalThis.addEventListener('unhandledrejection', ev => {
        if (exiting && ev.reason?.code === 'EPIPE') ev.preventDefault();
      });
    }

    let exitCode = 0, exitSig = null, exitNum = 0;
    try {
      const mod = await import(init.module);
      const fn = mod?.[init.exportName || 'default'];
      if (typeof fn !== 'function') throw new TypeError(`virtual binary export "${init.exportName || 'default'}" is not a function`);
      const returned = await fn(ctx);
      if (returned === undefined) {
        if (lastSignal && !signalTrapped) {
          exitCode = 0; exitSig = lastSignal.name; exitNum = lastSignal.num;
        } else {
          exitCode = 0;
        }
      } else if (typeof returned === 'number' && Number.isFinite(returned)) {
        exitCode = Math.trunc(returned);
      } else {
        exitCode = 1;
      }
    } catch (err) {
      if (lastSignal && (!signalTrapped || err?.name === 'AbortError' && err?.signal === lastSignal.name)) {
        exitCode = 0; exitSig = lastSignal.name; exitNum = lastSignal.num;
      } else {
        exitCode = 1;
      }
    }

    exiting = true;
    if (!inEof && !inClosed) {
      inClosed = true;
      inQueue.length = 0;
      if (waitingPull) { const w = waitingPull; waitingPull = null; w(); }
      port.postMessage({ t: 'in_closed' });
    }
    // Close transport directly regardless of locked WHATWG WritableStream writers.
    stdoutSink.closeTransport();
    if (!merged) stderrSink.closeTransport();
    port.postMessage({ t: 'exit', code: exitCode, sig: exitSig, num: exitNum });
    await ackPromise;
    try { port.close(); } catch { /* Port already closed. */ }
    closeWorker();
  }

  if (isNodeWorker) {
    threads.parentPort.once('message', msg => {
      if (msg?.t === 'init') {
        runHarness(msg, () => {
          try { threads.parentPort.close(); } catch { /* Ignore. */ }
          globalThis.process.exit(0);
        });
      }
    });
  } else {
    const onInit = ev => {
      if (ev.data?.t === 'init') {
        globalThis.removeEventListener('message', onInit);
        runHarness(ev.data, () => globalThis.close());
      }
    };
    globalThis.addEventListener('message', onInit);
  }
})();
