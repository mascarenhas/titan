// Titan's browser virtual-process runtime (os.spawn). Embedded in `<stem>.mjs`
// only when the image imports `env.titan_browser_process_linked`, and wired as
// the image binding's `process` entry. Owns only host-only Web Worker /
// node:worker_threads Worker creation, MessageChannel pipe framing, serialized
// shared parent stdin (when linked), and the child Worker module harness;
// validation, signal tables, and captured stdin credit accounting remain in
// titan/os/{process,stdio}.browser.titan.

// Top-level detachable continuations and pure helpers deliberately live outside
// `titanBrowserProcess` so externally retained host stdin Promises or retry
// timers keep only a cleared cell, never a retired InputChannel or owner.
const _tbpTypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const _tbpTypedArrayTag = Object.getOwnPropertyDescriptor(_tbpTypedArrayProto, Symbol.toStringTag).get;
const _tbpTypedArrayLength = Object.getOwnPropertyDescriptor(_tbpTypedArrayProto, 'length').get;
const _tbpTypedArraySet = Uint8Array.prototype.set;
const _tbpTypedArraySubarray = Uint8Array.prototype.subarray;

function _tbpCopyUint8Array(value) {
  const copy = new Uint8Array(_tbpTypedArrayLength.call(value));
  _tbpTypedArraySet.call(copy, value);
  return copy;
}

function _tbpCopySlice(view, offset, n) {
  const copy = new Uint8Array(n);
  _tbpTypedArraySet.call(copy, new Uint8Array(view.buffer, view.byteOffset + offset, n));
  return copy;
}

function _tbpNormalizeExitCode(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value === 0 ? 0 : value;
  return null;
}

function _tbpInResolved(cell, value) {
  const target = cell.target;
  if (target) {
    cell.target = null;
    target.onResolved(value);
  }
}

function _tbpInRejected(cell, err) {
  const target = cell.target;
  if (target) {
    cell.target = null;
    target.onError(err);
  }
}

function _tbpInRetry(cell) {
  const target = cell.target;
  if (target) {
    cell.target = null;
    target.onRetry();
  }
}

function _tbpStripHash(rawUrl) {
  const parsed = new URL(rawUrl);
  parsed.hash = '';
  return parsed.href;
}

export function titanBrowserProcess(owner, rawProcesses, image) {
  const CHUNK_BYTES = 16384;
  const MODE_CAPTURE = 1, MODE_PARENT = 2;
  const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
  const nodeUrl = threads ? globalThis.process.getBuiltinModule('node:url') : null;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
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

  const parseExportName = (entry, name) => {
    const exportName = entry.export === undefined ? 'default' : entry.export;
    if (typeof exportName !== 'string' || !exportName) {
      throw new TypeError(`browser process "${name}".export must be a non-empty string`);
    }
    return exportName;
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
      } else if (entry !== null && typeof entry === 'object' &&
          (entry.worker !== undefined || entry.module !== undefined)) {
        if (entry.worker !== undefined && typeof entry.worker !== 'function') {
          throw new TypeError(`browser process "${name}".worker must be a function returning a Worker`);
        }
        const url = entry.module !== undefined ? resolveSpecifier(entry.module, name) : null;
        const exportName = parseExportName(entry, name);
        registry.set(name, entry.worker !== undefined
          ? { kind: 'worker', factory: entry.worker, url, exportName }
          : { kind: 'module', url, exportName });
      } else {
        throw new TypeError(`browser process "${name}" must be a module URL, { module, export }, or { worker } factory`);
      }
    }
  }

  const unpackStrings = (bytes, label) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(0, true);
    const out = [];
    let pos = 4;
    for (let i = 0; i < count; i++) {
      const len = view.getUint32(pos, true);
      pos += 4;
      try {
        out.push(decoder.decode(bytes.subarray(pos, pos + len)));
      } catch {
        throw new Error(`EINVAL:invalid UTF-8 in process ${label}`);
      }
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

  // Single serialized owner for shared parent stdin (os.stdin + inherited child
  // in_pull). Preserves unread suffixes across consumers and retired requesters,
  // serializes host options.stdin() pulls, and detaches pending Promises on dispose.
  class InputChannel {
    constructor() {
      this.remainder = null;
      this.waiters = [];
      this.activeCell = null;
      this.retryCell = null;
      this.retryTimer = null;
      this.disposed = false;
    }

    dropCancelled() {
      while (this.waiters.length > 0 && this.waiters[0].cancelled) this.waiters.shift();
    }

    read(maxBytes, allowEmpty) {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      const waiter = { maxBytes, allowEmpty, resolve, reject, cancelled: false };
      this.waiters.push(waiter);
      this.pump();
      return {
        promise,
        cancel: () => {
          waiter.cancelled = true;
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
        },
      };
    }

    pump() {
      this.dropCancelled();
      while (!this.disposed && this.waiters.length > 0) {
        const head = this.waiters[0];
        if (this.remainder !== null && this.remainder.byteLength > 0) {
          this.waiters.shift();
          const rem = this.remainder;
          const n = Math.min(rem.byteLength, head.maxBytes);
          const full = n === rem.byteLength;
          const standalone = full && rem.byteOffset === 0 && rem.buffer.byteLength === n;
          const out = head.allowEmpty
            ? (full ? rem : _tbpTypedArraySubarray.call(rem, 0, n))
            : (standalone ? rem : _tbpCopySlice(rem, 0, n));
          this.remainder = full ? null : _tbpTypedArraySubarray.call(rem, n);
          head.resolve(out);
          this.dropCancelled();
          continue;
        }
        if (this.activeCell !== null || this.retryTimer !== null) return;
        const stdinFn = owner.options?.stdin;
        if (!stdinFn) {
          this.waiters.shift();
          head.resolve(null);
          this.dropCancelled();
          continue;
        }
        const cell = { target: this };
        this.activeCell = cell;
        let raw;
        try {
          owner.inHost++;
          try { raw = stdinFn(); }
          finally { owner.inHost--; }
        } catch (err) {
          cell.target = null;
          this.activeCell = null;
          this.onError(err);
          return;
        }
        Promise.resolve(raw).then(
          _tbpInResolved.bind(undefined, cell),
          _tbpInRejected.bind(undefined, cell));
        return;
      }
    }

    onResolved(raw) {
      this.activeCell = null;
      if (this.disposed) return;
      this.dropCancelled();
      if (raw === null || raw === undefined) {
        if (this.waiters.length > 0) {
          const head = this.waiters.shift();
          head.resolve(null);
          this.pump();
        }
        return;
      }
      let isU8 = false;
      try { isU8 = _tbpTypedArrayTag.call(raw) === 'Uint8Array'; }
      catch { isU8 = false; }
      if (!isU8) {
        if (this.waiters.length > 0) {
          const head = this.waiters.shift();
          if (head.allowEmpty) head.resolve(raw);
          else head.reject(new TypeError('stdin source returned a value that is not bytes'));
          this.pump();
        }
        return;
      }
      let bytes;
      try {
        bytes = _tbpCopyUint8Array(raw);
      } catch (err) {
        this.onError(err);
        return;
      }
      if (bytes.byteLength === 0) {
        if (this.waiters.length > 0 && this.waiters[0].allowEmpty) {
          const head = this.waiters.shift();
          head.resolve(bytes);
          this.pump();
        } else if (this.waiters.length > 0) {
          const retryCell = { target: this };
          this.retryCell = retryCell;
          this.retryTimer = setTimeout(_tbpInRetry.bind(undefined, retryCell), 0);
        }
        return;
      }
      this.remainder = bytes;
      this.pump();
    }

    onRetry() {
      this.retryCell = null;
      this.retryTimer = null;
      this.pump();
    }

    onError(err) {
      this.activeCell = null;
      if (this.disposed) return;
      this.dropCancelled();
      if (this.waiters.length > 0) {
        const head = this.waiters.shift();
        head.reject(err);
      }
      this.pump();
    }

    dispose() {
      this.disposed = true;
      this.remainder = null;
      if (this.activeCell) {
        this.activeCell.target = null;
        this.activeCell = null;
      }
      if (this.retryCell) {
        this.retryCell.target = null;
        this.retryCell = null;
      }
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      for (const waiter of this.waiters) waiter.cancelled = true;
      this.waiters.length = 0;
    }
  }

  const stdinChannel = new InputChannel();

  class ProcessEntry {
    constructor(worker, port, mode) {
      this.worker = worker;
      this.port = port;
      this.mode = mode;
      this.attached = false;
      this.emit = null;
      this.pendingEvents = [];
      this.elected = null;
      this.published = false;
      this.workerTerminated = false;
      this.stdinClosed = false;
      this.stdinDemands = 0;
      this.stdinPull = null;
      this.parentOutPending = 0;
      this.outEof = { 1: false, 2: false };
      this.rclosed = { 1: false, 2: false };
      this.startup = null;
      liveProcesses.add(this);
      const onPortMessage = msg => this.handleMessage(msg);
      if (threads) port.on('message', onPortMessage);
      else port.onmessage = ev => onPortMessage(ev.data);
      if (typeof worker.on === 'function') {
        worker.on('error', err => this.onWorkerErrorOrExit(1, err instanceof Error ? err.message : String(err)));
        worker.on('exit', code => this.onWorkerErrorOrExit(code || 1, `worker exited with code ${code}`));
      } else {
        worker.addEventListener('error', ev => {
          if (this.startup) ev.preventDefault?.();
          this.onWorkerErrorOrExit(1, ev?.message || 'worker failed to start');
        });
      }
    }

    armStartup(resolve, reject, detachCsp, getCsp, canCorrelateCsp) {
      this.startup = { resolve, reject, detachCsp, getCsp, canCorrelateCsp, errorTimer: null };
    }

    clearStartup() {
      const st = this.startup;
      if (!st) return null;
      this.startup = null;
      clearTimeout(st.errorTimer);
      st.detachCsp();
      return st;
    }

    resolveStartup() {
      const st = this.clearStartup();
      if (st) st.resolve(this);
    }

    noteCsp(message) {
      const st = this.startup;
      if (st && st.errorTimer !== null) this.failStartup(true, message);
    }

    failStartup(isCsp, detail) {
      const st = this.clearStartup();
      if (!st) return;
      this.abortBeforeStartup();
      st.reject(new Error(`${isCsp ? 'EACCES' : 'EIO'}:${detail}`));
    }

    abortBeforeStartup() {
      if (!this.elected) this.elected = { code: 0n, sig: 'kill', num: 9n };
      this.published = true;
      this.stdinClosed = true;
      this.detachStdin();
      liveProcesses.delete(this);
      this.closePort();
      this.terminateWorker();
    }

    closePort() {
      try {
        if (!threads) this.port.onmessage = null;
        this.port.close();
      } catch { /* Port already closed. */ }
    }

    detachStdin() {
      this.stdinDemands = 0;
      if (this.stdinPull !== null) {
        this.stdinPull.cancel();
        this.stdinPull = null;
      }
    }

    post(msg, transfer) {
      if (this.elected) return false;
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
      this.attached = true;
      this.emit = emit;
      if (this.pendingEvents.length) {
        const queued = this.pendingEvents;
        this.pendingEvents = [];
        for (const args of queued) emit(...args);
      }
      if (this.published) this.emit = null;
    }

    detach() {
      this.emit = null;
    }

    handleMessage(msg) {
      if (!msg || typeof msg !== 'object' || this.elected) return;
      if (msg.t === 'ready') {
        this.resolveStartup();
        return;
      }
      // Any valid protocol frame from a custom { worker } also confirms startup.
      if (this.startup && (msg.t === 'data' || msg.t === 'credit' || msg.t === 'in_pull' ||
          msg.t === 'in_closed' || msg.t === 'out_eof' || msg.t === 'exit')) {
        this.resolveStartup();
      }
      if (msg.t === 'data') {
        const s = msg.s;
        if (s !== 1 && s !== 2) return;
        const b = msg.b instanceof Uint8Array ? msg.b : new Uint8Array(msg.b);
        if (this.mode[s] === MODE_PARENT) {
          const byteLength = b.byteLength;
          const channel = s === 1 ? owner.out : owner.err;
          this.parentOutPending++;
          const req = channel.write(b);
          if (owner.pumpable(owner.active)) channel.pump(owner.active);
          req.promise.then(() => {
            this.parentOutPending--;
            if (!this.elected && !this.outEof[s] && !this.rclosed[s] && byteLength > 0) {
              this.post({ t: 'credit', s, bytes: byteLength, frames: 1 });
            }
            if (this.elected && !this.published && this.parentOutPending === 0) this.publishTerminal();
          }, () => {
            this.parentOutPending--;
            if (!this.elected && !this.rclosed[s]) {
              this.rclosed[s] = true;
              this.post({ t: 'rclose', s });
            }
            if (this.elected && !this.published && this.parentOutPending === 0) this.publishTerminal();
          });
          return;
        }
        if (this.rclosed[s]) return;
        this.deliver('data', BigInt(s), b);
      } else if (msg.t === 'credit' && msg.s === 0) {
        if (this.mode[0] === MODE_CAPTURE) {
          this.deliver('credit', BigInt(Number(msg.bytes) | 0), BigInt(Number(msg.frames) | 0));
        }
      } else if (msg.t === 'in_pull') {
        if (this.mode[0] === MODE_PARENT && !this.stdinClosed) {
          this.stdinDemands++;
          this.serviceParentStdin();
        }
      } else if (msg.t === 'in_closed') {
        this.stdinClosed = true;
        this.detachStdin();
        if (this.mode[0] === MODE_CAPTURE) this.deliver('in_closed');
      } else if (msg.t === 'out_eof') {
        const s = msg.s;
        if (s !== 1 && s !== 2) return;
        this.outEof[s] = true;
        if (this.mode[s] !== MODE_PARENT) this.deliver('out_eof', BigInt(s));
      } else if (msg.t === 'exit') {
        const normalized = _tbpNormalizeExitCode(msg.code);
        const code = BigInt(normalized === null ? 1 : normalized);
        const sig = typeof msg.sig === 'string' ? msg.sig : null;
        const num = typeof msg.num === 'number' && Number.isInteger(msg.num) &&
          msg.num >= 0 && msg.num <= 64 ? BigInt(msg.num) : 0n;
        this.post({ t: 'exit_ack' });
        this.electTerminal(code, sig, num, false);
      }
    }

    onWorkerErrorOrExit(code, detail) {
      if (this.startup) {
        const csp = this.startup.getCsp();
        if (csp) {
          this.failStartup(true, csp);
          return;
        }
        if (this.startup.canCorrelateCsp && this.startup.errorTimer === null) {
          // Allow a same-turn correlated securitypolicyviolation task to arrive.
          this.startup.errorTimer = setTimeout(() => {
            if (!this.startup) return;
            const lateCsp = this.startup.getCsp();
            this.failStartup(Boolean(lateCsp), lateCsp || detail || 'worker failed to start');
          }, 0);
          return;
        }
        this.failStartup(false, detail || 'worker failed to start');
        return;
      }
      if (this.elected) return;
      const normalized = _tbpNormalizeExitCode(code);
      this.electTerminal(BigInt(normalized === null || normalized === 0 ? 1 : normalized), null, 0n, true);
    }

    hardKill(forcePublish = false) {
      if (this.startup) {
        this.failStartup(false, 'process aborted before startup');
        return false;
      }
      if (this.elected) {
        this.terminateWorker();
        if (forcePublish) this.publishTerminal();
        return false;
      }
      this.electTerminal(0n, 'kill', 9n, true);
      if (forcePublish) this.publishTerminal();
      return true;
    }

    electTerminal(code, sig, num, terminateNow) {
      if (this.elected) return false;
      this.elected = { code, sig, num };
      this.stdinClosed = true;
      this.detachStdin();
      if (terminateNow) this.terminateWorker();
      if (this.parentOutPending === 0) this.publishTerminal();
      return true;
    }

    publishTerminal() {
      if (this.published || !this.elected) return;
      this.published = true;
      liveProcesses.delete(this);
      this.closePort();
      const { code, sig, num } = this.elected;
      this.deliver('exit', code, sig, num);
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

    serviceParentStdin() {
      if (this.elected || this.stdinClosed || this.stdinDemands <= 0 || this.stdinPull !== null) return;
      const req = stdinChannel.read(CHUNK_BYTES, false);
      this.stdinPull = req;
      req.promise.then(chunk => {
        if (this.stdinPull !== req) return;
        this.stdinPull = null;
        if (this.elected || this.stdinClosed) return;
        if (chunk === null) {
          this.stdinClosed = true;
          this.post({ t: 'in_eof' });
          return;
        }
        this.stdinDemands--;
        this.post({ t: 'data', s: 0, b: chunk }, [chunk.buffer]);
        this.serviceParentStdin();
      }, () => {
        if (this.stdinPull !== req) return;
        this.stdinPull = null;
        if (!this.elected && !this.stdinClosed) {
          this.stdinClosed = true;
          this.post({ t: 'in_eof' });
        }
      });
    }
  }

  async function createProcess(file, stdinMode, stdoutMode, stderrMode, cwd, packedArgs, packedEnv, onCreated) {
    const entry = registry.get(file);
    if (!entry) throw new Error(`ENOENT:no such file or directory: ${file}`);
    const mode = [Number(stdinMode), Number(stdoutMode), Number(stderrMode)];
    const args = [file, ...unpackStrings(packedArgs, 'arguments')];
    const env = buildEnvObject(unpackStrings(packedEnv, 'environment'));

    // Strictly attributable CSP correlation applies only when this host knows
    // the Worker's bootstrap URL (entry.kind === 'module'). Opaque { worker }
    // factories report synchronous SecurityError as EACCES and unattributable
    // async worker errors conservatively as EIO.
    const expectedUrl = entry.kind === 'module' ? _tbpStripHash(image.moduleUrl) : null;
    const canCorrelateCsp = Boolean(expectedUrl && !threads && typeof globalThis.addEventListener === 'function');
    let cspError = null;
    let onCspDetected = null;
    const onCsp = ev => {
      if (ev.disposition && ev.disposition !== 'enforce') return;
      const eff = ev.effectiveDirective || '';
      const vio = ev.violatedDirective || '';
      const isWorkerDirective = eff === 'worker-src' || eff === 'child-src' ||
        vio.startsWith('worker-src') || vio.startsWith('child-src');
      if (!isWorkerDirective) return;
      const blocked = ev.blockedURI || '';
      if (!blocked || blocked === 'inline' || blocked === 'eval') return;
      try {
        const parsed = new URL(blocked, expectedUrl);
        if (_tbpStripHash(parsed.href) !== expectedUrl) return;
      } catch { return; }
      cspError = `Content Security Policy blocked worker (${eff || vio})`;
      onCspDetected?.(cspError);
    };
    if (canCorrelateCsp) globalThis.addEventListener('securitypolicyviolation', onCsp);
    const detachCsp = () => {
      if (canCorrelateCsp) globalThis.removeEventListener('securitypolicyviolation', onCsp);
    };

    let worker;
    try {
      worker = entry.kind === 'worker' ? entry.factory() :
        threads ? new threads.Worker(new URL(image.moduleUrl), { workerData: { titanOsProcess: true } }) :
        new Worker(new URL('#titan-os-process', image.moduleUrl), { type: 'module' });
    } catch (cause) {
      detachCsp();
      const message = cspError || (cause instanceof Error ? cause.message : String(cause));
      if (cspError || cause?.name === 'SecurityError') {
        throw new Error(`EACCES:${message}`);
      }
      throw new Error(`EIO:${message}`);
    }
    if (!worker || typeof worker.postMessage !== 'function' || typeof worker.terminate !== 'function') {
      detachCsp();
      throw new Error('EIO:browser process worker factory must return a Worker');
    }
    const channel = threads ? new threads.MessageChannel() : new MessageChannel();
    const proc = new ProcessEntry(worker, channel.port1, mode);
    const init = { t: 'init', port: channel.port2, args, env, cwd, mode };
    if (entry.url) {
      init.module = entry.url;
      init.exportName = entry.exportName;
    }
    try {
      worker.postMessage(init, [channel.port2]);
    } catch (cause) {
      detachCsp();
      proc.abortBeforeStartup();
      try { channel.port2.close(); } catch { /* Ignore port close error. */ }
      throw new Error(`EIO:${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const startup = new Promise((resolve, reject) => {
      proc.armStartup(resolve, reject, detachCsp, () => cspError, canCorrelateCsp);
      onCspDetected = msg => proc.noteCsp(msg);
    });
    onCreated(proc);
    return await startup;
  }

  function binding(op, a, b, c, d, e, f, g) {
    if (op === 'create') {
      let created = null, cancelled = false;
      const promise = createProcess(a, b, c, d, e, f, g, proc => {
        created = proc;
        if (cancelled) proc.hardKill(true);
      });
      return {
        kind: 'detachable',
        promise,
        cancel() {
          cancelled = true;
          if (created && !created.attached) created.hardKill(true);
        },
      };
    }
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
      a.hardKill(true);
      return;
    }
    if (op === 'write') {
      if (a.elected || a.stdinClosed) return false;
      // titan-browser.mjs bytesAt() already delivers an owned standalone Uint8Array.
      const owned = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength
        ? b : _tbpCopySlice(b, 0, b.byteLength);
      return a.post({ t: 'data', s: 0, b: owned }, [owned.buffer]);
    }
    if (op === 'in_eof') {
      if (!a.elected && !a.stdinClosed) {
        a.stdinClosed = true;
        a.post({ t: 'in_eof' });
      }
      return;
    }
    if (op === 'credit') {
      const s = Number(b);
      if (!a.elected && !a.outEof[s] && !a.rclosed[s]) {
        a.post({ t: 'credit', s, bytes: Number(c), frames: Number(d) });
      }
      return;
    }
    if (op === 'rclose') {
      const s = Number(b);
      const merged = Boolean(c);
      if (!a.elected) {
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
    if (op === 'is_running') {
      return a.elected === null;
    }
    if (op === 'kill') {
      if (a.elected) return false;
      const name = b, num = Number(c);
      if (num === 9) {
        a.hardKill(true);
        return true;
      }
      a.post({ t: 'sig', name, num });
      return true;
    }
    throw new TypeError(`unknown titan:process op ${op}`);
  }

  return {
    binding,
    stdinSource() {
      const req = stdinChannel.read(Infinity, true);
      return { kind: 'detachable', promise: req.promise, cancel: req.cancel };
    },
    imports: () => ({ titan_browser_process_linked: () => 1 }),
    terminateAll() {
      stdinChannel.dispose();
      for (const proc of [...liveProcesses]) proc.hardKill(true);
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
  const toBytes = chunk => {
    if (chunk instanceof Uint8Array) return chunk;
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (typeof chunk === 'string') return encoder.encode(chunk);
    throw new TypeError('process pipe write requires a Uint8Array, ArrayBufferView, ArrayBuffer, or string');
  };

  async function runHarness(init, closeWorker) {
    const port = init.port;
    const mode = init.mode || [1, 1, 1];
    const inQueue = [];
    let inEof = false, inClosed = false, waitingPull = null;
    let exiting = false, ackResolve = null;
    const ackPromise = new Promise(resolve => { ackResolve = resolve; });

    const makeSink = (streamId, endpointCount) => ({
      streamId,
      openEndpoints: endpointCount,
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
      endEndpoint() {
        if (this.openEndpoints > 0) {
          this.openEndpoints--;
          if (this.openEndpoints === 0) this.closeTransport();
        }
      },
      closeTransport() {
        if (this.transportClosed) return;
        this.transportClosed = true;
        this.wake();
        port.postMessage({ t: 'out_eof', s: this.streamId });
      },
      async write(rawChunk, endpoint) {
        const view = toBytes(rawChunk);
        if (endpoint.aborted) throw endpoint.reason;
        if (this.peerClosed || this.transportClosed) throw makeEpipe();
        const total = view.byteLength;
        if (total === 0) return;
        let offset = 0;
        while (offset < total) {
          while ((this.byteCredit === 0 || this.frameCredit === 0) &&
                 !this.peerClosed && !this.transportClosed && !endpoint.aborted) {
            await new Promise(resolve => this.waiters.push(resolve));
          }
          if (endpoint.aborted) throw endpoint.reason;
          if (this.peerClosed || this.transportClosed) throw makeEpipe();
          const n = Math.min(total - offset, this.byteCredit, CHUNK_BYTES);
          const copy = _tbpCopySlice(view, offset, n);
          this.byteCredit -= n;
          this.frameCredit -= 1;
          offset += n;
          port.postMessage({ t: 'data', s: this.streamId, b: copy }, [copy.buffer]);
        }
      },
    });

    const makeWritable = sink => {
      const endpoint = { ended: false, aborted: false, reason: null };
      const endOnce = () => {
        if (endpoint.ended) return;
        endpoint.ended = true;
        sink.endEndpoint();
      };
      const abortOnce = reason => {
        if (!endpoint.aborted) {
          endpoint.aborted = true;
          endpoint.reason = reason === undefined ? makeEpipe() : reason;
        }
        endOnce();
        sink.wake();
      };
      return new WritableStream({
        start(controller) {
          controller.signal?.addEventListener('abort', () => abortOnce(controller.signal.reason), { once: true });
        },
        write(chunk) {
          if (endpoint.aborted) return Promise.reject(endpoint.reason);
          if (endpoint.ended) return Promise.reject(makeEpipe());
          return sink.write(chunk, endpoint);
        },
        close() { endOnce(); },
        abort(reason) { abortOnce(reason); },
      });
    };

    const merged = mode[1] === MODE_MERGED;
    const stdoutSink = makeSink(1, merged ? 2 : 1);
    const stderrSink = merged ? stdoutSink : makeSink(2, 1);

    const abortController = new AbortController();
    const signalHandlers = [];
    let lastSignal = null, abortErr = null;
    const onSignal = handler => {
      if (typeof handler !== 'function') throw new TypeError('onSignal handler must be a function');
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
        const err = Object.assign(new Error(`terminated by signal ${msg.name}`), {
          name: 'AbortError', signal: msg.name, signalNumber: msg.num,
        });
        const active = [...signalHandlers];
        lastSignal = { name: msg.name, num: msg.num, handled: active.length > 0 };
        for (const fn of active) {
          try { fn(msg.name, msg.num); } catch { /* Guest handler errors do not stop abort. */ }
        }
        if (!abortController.signal.aborted) {
          abortErr = err;
          abortController.abort(err);
        }
      } else if (msg.t === 'exit_ack') {
        ackResolve?.();
      }
    };
    if (isNodeWorker) port.on('message', onPortMessage);
    else port.onmessage = ev => onPortMessage(ev.data);
    port.postMessage({ t: 'ready' });

    const stdin = new ReadableStream({
      async pull(controller) {
        if (inQueue.length === 0 && !inEof && !inClosed) {
          if (mode[0] === MODE_PARENT) port.postMessage({ t: 'in_pull' });
          while (inQueue.length === 0 && !inEof && !inClosed) {
            await new Promise(resolve => { waitingPull = resolve; });
          }
        }
        if (inClosed) {
          try { controller.close(); } catch { /* Already closed. */ }
          return;
        }
        if (inQueue.length > 0) {
          const chunk = inQueue.shift();
          controller.enqueue(chunk);
          if (mode[0] !== MODE_PARENT && !inEof && !inClosed && chunk.byteLength > 0) {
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

    const stdout = makeWritable(stdoutSink);
    const stderr = makeWritable(stderrSink);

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
        if (lastSignal && !lastSignal.handled) {
          exitCode = 0; exitSig = lastSignal.name; exitNum = lastSignal.num;
        } else {
          exitCode = 0;
        }
      } else {
        const normalized = _tbpNormalizeExitCode(returned);
        exitCode = normalized === null ? 1 : normalized;
      }
    } catch (err) {
      if (abortErr !== null && err === abortErr) {
        exitCode = 0; exitSig = abortErr.signal; exitNum = abortErr.signalNumber;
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
