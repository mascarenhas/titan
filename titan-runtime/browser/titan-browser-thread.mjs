// Titan's browser thread runtime (SharedArrayBuffer arena, Web Worker
// supervisor, WaitHub, RetirementGate, and env.titan_browser_thread_* host
// imports). A linked image module embeds this file only when its post-wasm-opt
// import section contains env.titan_browser_thread_* imports, binding
// `titanBrowserThreads` as `image.threads` alongside `image.moduleUrl` and
// calling `titanBrowserThreads.boot?.(create)`.

const THREAD_MAGIC = 0x54544831; // "TTH1"
const WIRE_MAGIC = 0x54575002; // "TWP\x02"
const INITIAL_ARENA_BYTES = 262144;
const MAX_ARENA_CANDIDATES = [256 * 1048576, 128 * 1048576, 64 * 1048576, 32 * 1048576];
const ARENA_START = 256;
const SIZE_CLASSES = 25; // 16 B .. 256 MiB
const DEFAULT_SPIN_TIMEOUT_MS = 250;

// Fixed superblock i32/u32 indices (never dynamically allocated or freed).
const SUPER_MAGIC_IDX = 0;
const SUPER_POISON_CODE_IDX = 1;
const SUPER_POISON_SEQ_IDX = 2;
const SUPER_ALLOC_LOCK_IDX = 3;
const SUPER_BUMP_OFF_IDX = 4;
const SUPER_COMMITTED_IDX = 5;
const SUPER_MAX_BYTES_IDX = 6;
const SUPER_NEXT_WORKER_IDX = 7;
const SUPER_FREE_HEAD_BASE = 8; // 8..32 (bytes 32..131)
const SUPER_SHA256_BYTE_OFF = 160; // 32 bytes (160..191)
const SUPER_NONCE_BYTE_OFF = 192; // 8 bytes (192..199)

// F2 poison reason codes.
const POISON_SPIN_TIMEOUT = 1;
const POISON_WORKER_LOSS = 2;
const POISON_FORCE_DISPOSE = 3;
const POISON_HOST_FAULT = 4;

// Return codes shared with titan/thread/thread.browser.h.
const RC_OK = 0;
const RC_BUSY = 1;
const RC_CLOSED = 2;
const RC_OOM = 3;
const RC_POISONED = 4;
const RC_NEED_CAP = 5;
const RC_SPAWN_FAILED = 6;
const RC_NEED_IMPORTS_MODULE = 7;
const RC_RETIRE_ABANDONED = -1073741824; // Opt-in sentinel passed to ExternalWait:allow_terminal_abandonment.
const TRACE_OOM_BIT = 1; // reason_kind flag bit on STATUS_FAILED for guest pack_trace_report_alloc OOM.

// ChannelHeader word offsets (64 B = 16 u32 words).
const CH_LOCK = 0;
const CH_CLOSED = 1;
const CH_SENDERS = 2;
const CH_RECEIVERS = 3;
const CH_WAITER_PINS = 4;
const CH_CAPACITY = 5;
const CH_HEAD = 6;
const CH_TAIL = 7;
const CH_COUNT = 8;
const CH_OVERFLOW_SEQ = 9;
const CH_UNDERFLOW_SEQ = 10;
const CH_RING_OFF = 11;

// ThreadControl word offsets (64 B = 16 u32 words).
const CT_LOCK = 0;
const CT_REFCOUNT = 1;
const CT_STATUS_KIND = 2;
const CT_FLAGS = 3;
const CT_STATUS_SEQ = 4;
const CT_RETIRE_SEQ = 5;
const CT_CANCEL_SEQ = 6;
const CT_ENTRY_OFF = 7;
const CT_ENTRY_LEN = 8;
const CT_RESULT_OFF = 9;
const CT_RESULT_LEN = 10;
const CT_CANCEL_OFF = 11;
const CT_CANCEL_LEN = 12;
const CT_REASON_KINDS = 13;
const CT_TRACE_OFF = 14;
const CT_TRACE_LEN = 15;

// ThreadControl flags bits.
const FLAG_FINISHED = 1;
const FLAG_OBSERVED = 2;
const FLAG_ABANDONED = 4;
const FLAG_CANCEL_REQUESTED = 8;
const FLAG_RETIRED = 16;
const FLAG_ENTRY_TAKEN = 32;
const FLAG_OUTCOME_OOM = 64;
const FLAG_TRACE_OOM = 128;

// Thread status kinds.
const STATUS_RUNNING = 0;
const STATUS_SUCCEEDED = 1;
const STATUS_FAILED = 2;
const STATUS_CANCELLED = 3;

// titan_browser_thread_status actions.
const ACT_POLL = 0;
const ACT_OBSERVE = 1;
const ACT_POLL_RETIRE = 2;
const ACT_REGISTER_RETIRE = 3;
const ACT_UNREGISTER_RETIRE = 4;
const ACT_IS_POISONED = 5;
const ACT_GET_CAP_KEY = 6;

const threadUtf8Encoder = new TextEncoder();
const threadUtf8Decoder = new TextDecoder();

// Single pending handoff from bootWorker(create) into titanBrowserThreads(owner, image).
let pendingWorkerBoot = null;

class BootRejectedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BootRejectedError';
  }
}

function nodeWorkerThreads() {
  return globalThis.process?.getBuiltinModule?.('node:worker_threads') ?? null;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function readU32LE(bytes, pos) {
  return (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0;
}

// Zero-allocation iterator over TWP\x02 attachment words (returns false if packet is not TWP\x02).
function forEachWireAttachment(bytes, offset, length, visit) {
  if (length < 40) return false;
  if (readU32LE(bytes, offset) !== WIRE_MAGIC) return false;
  const resCount = readU32LE(bytes, offset + 36);
  if (resCount === 0) return true;
  const payloadLen = readU32LE(bytes, offset + 24);
  const nameLen = readU32LE(bytes, offset + 28);
  const moduleLen = readU32LE(bytes, offset + 32);
  const bodyEnd = 40 + payloadLen + nameLen + moduleLen;
  const attOff = (bodyEnd + 3) & ~3;
  if (attOff + resCount * 4 > length) return false;
  for (let i = 0; i < resCount; i++) {
    const att = readU32LE(bytes, offset + attOff + i * 4);
    if (att !== 0) visit(att & ~1, att & 1);
  }
  return true;
}

// Split raw NUL-delimited byte buffer into WASI environ entries (each keeps its trailing NUL).
function splitRawEnvBytes(rawBytes) {
  if (!(rawBytes instanceof Uint8Array)) return undefined;
  const entries = [];
  let start = 0;
  for (let i = 0; i < rawBytes.length; i++) {
    if (rawBytes[i] === 0) {
      if (i > start) entries.push(rawBytes.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < rawBytes.length) {
    const entry = new Uint8Array(rawBytes.length - start + 1);
    entry.set(rawBytes.subarray(start), 0);
    entries.push(entry);
  }
  return entries;
}

// Build a minimal TWP\x02 string packet in JS (used only for supervisor/trap/dispose failures).
function buildStringWirePacket(text, imageTagBytes) {
  const payload = threadUtf8Encoder.encode(text);
  const total = (40 + payload.length + 3) & ~3;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, WIRE_MAGIC, true);
  buf[4] = 4; // TITAN_ASYNC_MESSAGE_STRING
  buf[5] = 0;
  view.setUint16(6, 0, true);
  buf.set(imageTagBytes.subarray(0, 8), 8);
  view.setUint32(24, payload.length, true);
  buf.set(payload, 40);
  return buf;
}

// Build a trace+stderr_report block: [u32 rawTraceLen][rawTrace][stderrReport].
function buildTraceBlock(traceText, reportText) {
  const tr = threadUtf8Encoder.encode(traceText || '');
  const rep = threadUtf8Encoder.encode(reportText || '');
  const buf = new Uint8Array(4 + tr.length + rep.length);
  new DataView(buf.buffer).setUint32(0, tr.length, true);
  buf.set(tr, 4);
  buf.set(rep, 4 + tr.length);
  return buf;
}

function sizeClassFor(minBytes) {
  const need = Math.max(16, minBytes >>> 0);
  let cls = 0;
  let size = 16;
  while (size < need && cls + 1 < SIZE_CLASSES) {
    cls++;
    size *= 2;
  }
  return size >= need ? cls : -1;
}

function allocateArenaSab() {
  for (const maxByteLength of MAX_ARENA_CANDIDATES) {
    try {
      return new SharedArrayBuffer(INITIAL_ARENA_BYTES, {maxByteLength});
    } catch { /* Probe smaller reservation. */ }
  }
  return new SharedArrayBuffer(INITIAL_ARENA_BYTES, {maxByteLength: INITIAL_ARENA_BYTES * 4});
}

function isExactU32(value) {
  if (typeof value === 'bigint') return value >= 0n && value <= 0xffffffffn;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function equalBytes16(a, b) {
  if (!(a instanceof Uint8Array) || a.length !== 16) return false;
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Single physical `.then` per (realm, futexByteOffset) + O(1) removable subscriber cells.
class WaitHub {
  constructor(runtime) {
    this.runtime = runtime;
    this.entries = new Map();
    this.poisonArmed = false;
    this.totalPhysicalWaits = 0;
  }

  armPoisonWatch() {
    if (this.poisonArmed || this.runtime.disposed || !this.runtime.i32) return;
    if (this.runtime.domainPoisoned()) return;
    this.poisonArmed = true;
    const seq = Atomics.load(this.runtime.i32, SUPER_POISON_SEQ_IDX);
    if (this.runtime.domainPoisoned()) {
      this.poisonArmed = false;
      return;
    }
    const w = Atomics.waitAsync(this.runtime.i32, SUPER_POISON_SEQ_IDX, seq);
    if (!w.async) {
      this.poisonArmed = false;
      this.runtime.domainPoisoned();
      return;
    }
    w.value.then(() => {
      this.poisonArmed = false;
      if (this.runtime.disposed) return;
      try {
        if (!this.runtime.domainPoisoned()) this.armPoisonWatch();
      } catch {
        this.runtime.abandonDomain(POISON_HOST_FAULT);
      }
    });
  }

  // Called under `target`'s SAB lock when the wait predicate is false.
  // Unlocks `target` and gates on unlock poison BEFORE calling Atomics.waitAsync.
  // Returns `{ kind: 'detachable', promise, cancel }`.
  armUnderLock(lockWordIdx, seqWordIdx, pinKind, targetOff, recheckPredicate) {
    const rt = this.runtime;
    return rt.runCriticalOwnership(() => {
      const seqByteOff = seqWordIdx * 4;
      const seq = Atomics.load(rt.i32, seqWordIdx);
      let entry = this.entries.get(seqByteOff);
      if (entry && entry.seq === seq && !entry.settled) {
        if (!rt.releaseLock(lockWordIdx)) {
          return {kind: 'detachable', promise: Promise.resolve(0n)};
        }
        const sub = this.addSubscriber(entry);
        if (rt.domainPoisoned() || recheckPredicate()) {
          this.settleSubscriber(entry, sub);
        }
        return this.requestFor(entry, sub);
      }
      // Pin target BEFORE releasing lock so it cannot be freed while waitAsync is live.
      rt.pinTargetLocked(pinKind, targetOff);
      if (!rt.releaseLock(lockWordIdx)) {
        return {kind: 'detachable', promise: Promise.resolve(0n)};
      }
      this.armPoisonWatch();
      if (rt.domainPoisoned()) {
        return {kind: 'detachable', promise: Promise.resolve(0n)};
      }
      rt.refreshViews();
      const w = Atomics.waitAsync(rt.i32, seqWordIdx, seq);
      if (!w.async) {
        if (!rt.domainPoisoned()) rt.unpinTarget(pinKind, targetOff);
        return {kind: 'detachable', promise: Promise.resolve(0n)};
      }
      entry = {seqByteOff, seq, pinKind, targetOff, subscribers: new Set(), settled: false, unpinned: false};
      this.entries.set(seqByteOff, entry);
      this.totalPhysicalWaits++;
      w.value.then(() => {
        entry.settled = true;
        if (this.entries.get(seqByteOff) === entry) this.entries.delete(seqByteOff);
        const subs = [...entry.subscribers];
        entry.subscribers.clear();
        if (!rt.disposed && !entry.unpinned && !rt.domainPoisoned()) {
          entry.unpinned = true;
          try {
            rt.runCriticalOwnership(() => rt.unpinTarget(pinKind, targetOff));
          } catch { /* abandonDomain already escalated in runCriticalOwnership. */ }
        }
        for (const s of subs) {
          if (!s.done) {
            s.done = true;
            s.resolve(0n);
          }
        }
      });
      const sub = this.addSubscriber(entry);
      if (rt.domainPoisoned() || recheckPredicate()) {
        this.settleSubscriber(entry, sub);
      }
      return this.requestFor(entry, sub);
    });
  }

  addSubscriber(entry) {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const sub = {promise, resolve, done: false};
    entry.subscribers.add(sub);
    return sub;
  }

  settleSubscriber(entry, sub) {
    if (sub.done) return;
    sub.done = true;
    entry.subscribers.delete(sub);
    sub.resolve(0n);
  }

  requestFor(entry, sub) {
    return {
      kind: 'detachable',
      promise: sub.promise,
      cancel: () => { this.settleSubscriber(entry, sub); },
    };
  }

  watchCallback(lockWordIdx, seqWordIdx, pinKind, targetOff, recheckPredicate, onWake) {
    const req = this.armUnderLock(lockWordIdx, seqWordIdx, pinKind, targetOff, recheckPredicate);
    let active = true;
    req.promise.then(() => {
      if (active) {
        active = false;
        try {
          onWake();
        } catch {
          this.runtime.abandonDomain(POISON_HOST_FAULT);
        }
      }
    });
    return () => {
      active = false;
      req.cancel?.();
    };
  }

  // Realm-local settlement on F2 poison: touches ZERO dynamic SAB words.
  settleAllPoisoned() {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      entry.settled = true;
      const subs = [...entry.subscribers];
      entry.subscribers.clear();
      for (const s of subs) {
        if (!s.done) {
          s.done = true;
          s.resolve(0n);
        }
      }
    }
  }

  stats() {
    let totalSubscribers = 0;
    for (const entry of this.entries.values()) totalSubscribers += entry.subscribers.size;
    return {
      physicalWaits: this.totalPhysicalWaits,
      activeHubs: this.entries.size,
      totalSubscribers,
    };
  }
}

class BrowserThreads {
  constructor(owner, image, boot) {
    this.owner = owner;
    this.image = image;
    this.isWorker = boot !== null;
    this.workerId = boot ? boot.workerId : 1;
    this.ownCtrl = boot ? boot.ctrl : 0;
    this.precompiledModule = boot ? boot.wasmModule : undefined;
    this.preloadedTrace = boot ? boot.traceBytes : undefined;
    this.rawEnvEntries = boot ? splitRawEnvBytes(boot.envBytes) : undefined;
    this.parentPort = boot ? boot.port : null;
    this.context = undefined;
    this.sab = boot ? boot.sab : null;
    this.i32 = null;
    this.u32 = null;
    this.u8 = null;
    this.imageShaBytes = hexToBytes(image.identity);
    this.nonce = null;
    this.capKey = new Uint8Array(16);
    crypto.getRandomValues(this.capKey);
    this.heldLockDepth = 0;
    this.spinTimeoutMs = DEFAULT_SPIN_TIMEOUT_MS;
    this.localPoisoned = false;
    this.poisonNotified = false;
    this.disposed = false;
    this.nextSpawnEnv = undefined;
    this.customImportsChecked = false;
    this.customImportsBlocked = false;
    // Realm-local F1 lease accounting (never traversed by another realm or after F2 poison).
    this.channelLeases = new Map(); // chanOff -> {s, r}
    this.controlLeases = new Map(); // ctrlOff -> count
    this.uncommittedBlocks = new Set(); // SAB offsets currently staged by this realm
    // Realm-local JS RetirementGate map (ctrlOff -> gate).
    this.retirementGates = new Map();
    // Root-only JS-local live worker registry & terminating worker promises.
    this.workers = new Map();
    this.terminating = new Set();
    this.terminatingCtrls = new Set();
    this.storageUrls = null;
    // Minimal deterministic D9 fault-injection primitives (no test logic shipped).
    this.oomInjectRemaining = 0;
    this.poisonBeforeUnlockKind = null;
    this.startTamper = null;
    this.nextChildFault = null;
    this.childFault = boot ? boot.childFault ?? null : null;
    this.waitHub = new WaitHub(this);

    if (boot) {
      // Authenticate SAB magic, poison word, local image.identity SHA-256, and 8-byte nonce
      // BEFORE admitting this Worker to any Wasm execution or dynamic SAB access.
      this.verifyWorkerSuperblock(boot.sab, boot.nonce);
      this.refreshViews();
    }
    this.installTestHook();
  }

  verifyWorkerSuperblock(sab, expectedNonce) {
    if (!(sab instanceof SharedArrayBuffer) || sab.byteLength < ARENA_START) {
      throw new BootRejectedError('invalid thread shared memory buffer');
    }
    if (!(expectedNonce instanceof Uint8Array) || expectedNonce.length !== 8) {
      throw new BootRejectedError('missing thread instance nonce');
    }
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);
    if (u32[SUPER_MAGIC_IDX] !== THREAD_MAGIC) {
      throw new BootRejectedError('invalid thread superblock magic');
    }
    if (Atomics.load(i32, SUPER_POISON_CODE_IDX) !== 0) {
      throw new BootRejectedError('thread shared memory domain is poisoned');
    }
    for (let i = 0; i < 32; i++) {
      if (u8[SUPER_SHA256_BYTE_OFF + i] !== this.imageShaBytes[i]) {
        throw new BootRejectedError('thread image identity mismatch');
      }
    }
    for (let i = 0; i < 8; i++) {
      if (u8[SUPER_NONCE_BYTE_OFF + i] !== expectedNonce[i]) {
        throw new BootRejectedError('thread instance nonce mismatch');
      }
    }
  }

  // Minimal deterministic D9 fault-injection hook (no test loops, assertions, or raw frees).
  installTestHook() {
    const hook = globalThis.__titanThreadTestHook;
    if (typeof hook !== 'function') return;
    hook({
      isWorker: this.isWorker,
      setSpinTimeoutMs: ms => { this.spinTimeoutMs = ms; },
      getSab: () => this.sab,
      getCapKey: () => this.capKey.slice(),
      getBinding: () => this.binding(),
      stats: () => ({
        ...this.waitHub.stats(),
        poisoned: this.domainPoisoned(),
        heldLockDepth: this.heldLockDepth,
        workers: this.workers.size,
        terminating: this.terminating.size,
        channelLeases: this.channelLeases.size,
        controlLeases: this.controlLeases.size,
        uncommittedBlocks: this.uncommittedBlocks.size,
        retirementGates: this.retirementGates.size,
        channelLeaseOffsets: [...this.channelLeases.keys()],
      }),
      forcePoison: (code = POISON_SPIN_TIMEOUT) => this.abandonDomain(code),
      injectOom: (count = 1) => { this.oomInjectRemaining = count; },
      poisonBeforeNextUnlock: (kind = 'channel') => { this.poisonBeforeUnlockKind = kind; },
      tamperNextStart: fn => { this.startTamper = fn; },
      setNextChildFault: fault => { this.nextChildFault = fault; },
      killAnyWorker: () => {
        for (const rec of this.workers.values()) {
          if (rec.started && !rec.retired) {
            rec.worker.terminate();
            if (!nodeWorkerThreads()) rec.onWorkerLoss?.();
            return true;
          }
        }
        return false;
      },
      stallAllocLock: () => {
        if (!this.sab || this.domainPoisoned()) return false;
        this.refreshViews();
        return Atomics.compareExchange(this.i32, SUPER_ALLOC_LOCK_IDX, 0, 0x3fffffff) === 0;
      },
    });
  }

  checkCapability() {
    const wt = nodeWorkerThreads();
    const ok = wt
      ? typeof SharedArrayBuffer === 'function' &&
        typeof SharedArrayBuffer.prototype?.grow === 'function' &&
        typeof Atomics?.waitAsync === 'function'
      : globalThis.crossOriginIsolated === true &&
        typeof SharedArrayBuffer === 'function' &&
        typeof SharedArrayBuffer.prototype?.grow === 'function' &&
        typeof Atomics?.waitAsync === 'function' &&
        typeof Worker === 'function';
    if (!ok) {
      throw this.owner.capabilityError(
        'Titan browser images linking titan.thread require crossOriginIsolated, ' +
        'growable SharedArrayBuffer, Atomics.waitAsync, and Web Workers ' +
        '(serve with Cross-Origin-Opener-Policy: same-origin and ' +
        'Cross-Origin-Embedder-Policy: require-corp, or omit titan.thread)');
    }
  }

  ensureArena() {
    if (this.sab) return;
    this.sab = allocateArenaSab();
    this.refreshViews();
    this.u32[SUPER_MAGIC_IDX] = THREAD_MAGIC;
    Atomics.store(this.i32, SUPER_POISON_CODE_IDX, 0);
    Atomics.store(this.i32, SUPER_POISON_SEQ_IDX, 0);
    Atomics.store(this.i32, SUPER_ALLOC_LOCK_IDX, 0);
    this.u32[SUPER_BUMP_OFF_IDX] = ARENA_START;
    this.u32[SUPER_COMMITTED_IDX] = this.sab.byteLength;
    this.u32[SUPER_MAX_BYTES_IDX] = this.sab.maxByteLength;
    Atomics.store(this.i32, SUPER_NEXT_WORKER_IDX, 2);
    this.u8.set(this.imageShaBytes, SUPER_SHA256_BYTE_OFF);
    this.nonce = new Uint8Array(8);
    crypto.getRandomValues(this.nonce);
    this.u8.set(this.nonce, SUPER_NONCE_BYTE_OFF);
    if (this.image.storage) {
      const {locateFile} = this.owner.options;
      const {directory, worker, sqlite} = this.image;
      const base = globalThis.location?.href || this.image.moduleUrl;
      const resolveUrl = target => target ? new URL(String(locateFile(target, directory)), base).href : undefined;
      this.storageUrls = {
        worker: resolveUrl(worker),
        sqlite: sqlite ? resolveUrl(sqlite.wasm) : undefined,
      };
    }
    this.waitHub.armPoisonWatch();
  }

  refreshViews() {
    if (!this.sab) return;
    if (!this.u8 || this.u8.byteLength !== this.sab.byteLength) {
      this.i32 = new Int32Array(this.sab);
      this.u32 = new Uint32Array(this.sab);
      this.u8 = new Uint8Array(this.sab);
    }
  }

  domainPoisoned() {
    if (this.localPoisoned) return true;
    if (!this.i32) return false;
    const code = Atomics.load(this.i32, SUPER_POISON_CODE_IDX);
    if (code !== 0) {
      this.abandonDomain(code);
      return true;
    }
    return false;
  }

  // Unified, idempotent F2 fatal domain abandonment (never traverses/reclaims dynamic SAB state).
  abandonDomain(reasonCode) {
    this.localPoisoned = true;
    if (this.i32) {
      Atomics.compareExchange(this.i32, SUPER_POISON_CODE_IDX, 0, reasonCode || POISON_SPIN_TIMEOUT);
      Atomics.add(this.i32, SUPER_POISON_SEQ_IDX, 1);
      Atomics.notify(this.i32, SUPER_POISON_SEQ_IDX, Infinity);
    }
    if (this.isWorker) {
      try { this.parentPort?.postMessage({type: 'poison', reasonCode: reasonCode || POISON_SPIN_TIMEOUT}); }
      catch { /* ignore */ }
    } else if (this.workers.size > 0) {
      const live = [...this.workers.values()];
      this.workers.clear();
      for (const rec of live) {
        rec.terminating = true;
        try { rec.port.postMessage({type: 'poison', reasonCode: reasonCode || POISON_SPIN_TIMEOUT}); }
        catch { /* ignore */ }
        try { rec.port.close(); } catch { /* ignore */ }
        let p = null;
        try { p = rec.worker.terminate(); } catch { /* ignore */ }
        if (p && typeof p.then === 'function') {
          this.terminating.add(p);
          this.terminatingCtrls.add(rec.ctrl);
          p.finally(() => {
            this.terminating.delete(p);
            this.terminatingCtrls.delete(rec.ctrl);
            this.markGateAbandoned(rec.ctrl);
          });
        } else {
          this.markGateAbandoned(rec.ctrl);
        }
      }
    }
    this.onPoisonObserved();
  }

  onPoisonObserved() {
    this.localPoisoned = true;
    if (this.poisonNotified) return;
    this.poisonNotified = true;
    this.waitHub.settleAllPoisoned();
    for (const gate of this.retirementGates.values()) {
      gate.poisoned = true;
      gate.stopWatch?.();
      gate.stopWatch = null;
      if (!this.terminatingCtrls.has(gate.ctrl)) {
        this.markGateAbandoned(gate.ctrl);
      }
    }
  }

  markGateAbandoned(ctrl) {
    const gate = this.retirementGates.get(ctrl);
    if (!gate) return;
    gate.abandoned = true;
    gate.poisoned = true;
    gate.stopWatch?.();
    gate.stopWatch = null;
    if (gate.target && gate.wakeGate && !gate.wakeGate.cancelled && !gate.fired) {
      gate.fired = true;
      this.owner.enqueueOwnerPin(gate.target, gate.wakeGate);
    }
  }

  onPoison() {
    if (!this.isWorker) this.terminateAll();
  }

  terminateAll() {
    if (this.sab || this.workers.size > 0) {
      this.abandonDomain(POISON_FORCE_DISPOSE);
    }
  }

  acquireLock(lockWordIdx) {
    if (this.domainPoisoned()) return false;
    this.refreshViews();
    if (Atomics.compareExchange(this.i32, lockWordIdx, 0, this.workerId) === 0) {
      if (this.domainPoisoned()) return false;
      this.heldLockDepth++;
      this.refreshViews();
      return true;
    }
    const deadline = performance.now() + this.spinTimeoutMs;
    let steps = 0;
    while (true) {
      if (this.domainPoisoned()) return false;
      if (Atomics.compareExchange(this.i32, lockWordIdx, 0, this.workerId) === 0) {
        if (this.domainPoisoned()) return false;
        this.heldLockDepth++;
        this.refreshViews();
        return true;
      }
      if ((++steps & 1023) === 0 && performance.now() >= deadline) {
        this.abandonDomain(POISON_SPIN_TIMEOUT);
        return false;
      }
    }
  }

  // Returns true iff domain is unpoisoned at unlock; false if poison was observed (and abandoned).
  // Callers MUST gate every post-unlock dynamic notify, copy, lease mutation, or RC_OK on true.
  releaseLock(lockWordIdx) {
    this.heldLockDepth--;
    if (this.poisonBeforeUnlockKind &&
        (this.poisonBeforeUnlockKind === 'any' ||
         (this.poisonBeforeUnlockKind === 'channel' && lockWordIdx !== SUPER_ALLOC_LOCK_IDX))) {
      this.poisonBeforeUnlockKind = null;
      Atomics.compareExchange(this.i32, SUPER_POISON_CODE_IDX, 0, POISON_SPIN_TIMEOUT);
    }
    if (this.domainPoisoned()) return false;
    Atomics.store(this.i32, lockWordIdx, 0);
    return true;
  }

  // Centralized poison-aware lock boundary: escalates any exception under lock to F2 and
  // enforces the post-unlock poison gate before returning {ok: true, value}.
  withLock(lockWordIdx, fn) {
    if (!this.acquireLock(lockWordIdx)) return {ok: false, value: undefined};
    let value;
    try {
      value = fn();
    } catch (cause) {
      this.abandonDomain(POISON_HOST_FAULT);
      throw cause;
    }
    if (!this.releaseLock(lockWordIdx)) return {ok: false, value: undefined};
    return {ok: true, value};
  }

  // Centralized irreversible ownership-handoff boundary (imports, supervisor, WaitHub, teardown):
  // any unexpected exception during an unlinked-packet / lease / worklist transition escalates
  // immediately to F2 before unwinding so partial adoption can never leak or be misclassified F1.
  runCriticalOwnership(fn) {
    try {
      return fn();
    } catch (cause) {
      this.abandonDomain(POISON_HOST_FAULT);
      throw cause;
    }
  }

  // Centralized Wasm import boundary: when poisonCode !== null, guarantees no poisoned call
  // can ever return a success/busy code once domainPoisoned() is observed.
  guardedHost(fn, poisonCode = RC_POISONED) {
    const depthBefore = this.heldLockDepth;
    try {
      const rc = fn();
      if (poisonCode !== null && this.domainPoisoned()) return poisonCode;
      return rc;
    } catch (cause) {
      if (this.heldLockDepth !== depthBefore) this.abandonDomain(POISON_HOST_FAULT);
      throw cause;
    }
  }

  // Sticky non-wrapping monotonic worker ID allocation.
  allocateWorkerId() {
    while (true) {
      const cur = Atomics.load(this.i32, SUPER_NEXT_WORKER_IDX);
      if (cur < 2 || cur >= 0x3fffffff) return 0;
      if (Atomics.compareExchange(this.i32, SUPER_NEXT_WORKER_IDX, cur, cur + 1) === cur) {
        return cur;
      }
    }
  }

  allocBlock(minBytes) {
    if (this.oomInjectRemaining > 0) {
      this.oomInjectRemaining--;
      return 0;
    }
    const cls = sizeClassFor(minBytes);
    if (cls < 0) return 0;
    const r = this.withLock(SUPER_ALLOC_LOCK_IDX, () => {
      const headIdx = SUPER_FREE_HEAD_BASE + cls;
      const freePtr = this.u32[headIdx];
      if (freePtr !== 0) {
        this.u32[headIdx] = this.u32[freePtr >>> 2];
        this.u32[freePtr >>> 2] = 0;
        return freePtr;
      }
      const payloadSize = 16 << cls;
      const totalSize = 8 + payloadSize;
      const bump = this.u32[SUPER_BUMP_OFF_IDX];
      const nextBump = bump + totalSize;
      let committed = this.u32[SUPER_COMMITTED_IDX];
      if (nextBump > committed) {
        const maxBytes = this.u32[SUPER_MAX_BYTES_IDX];
        if (nextBump > maxBytes) return 0;
        const aligned = (nextBump + 65535) & ~65535;
        const target = Math.min(maxBytes, Math.max(aligned, committed * 2));
        try {
          this.sab.grow(target);
        } catch {
          return 0;
        }
        committed = this.sab.byteLength;
        this.refreshViews();
        this.u32[SUPER_COMMITTED_IDX] = committed;
      }
      this.u32[SUPER_BUMP_OFF_IDX] = nextBump;
      this.u32[bump >>> 2] = cls;
      return bump + 8;
    });
    return r.ok ? r.value : 0;
  }

  stageBlock(minBytes) {
    const ptr = this.allocBlock(minBytes);
    if (ptr) this.uncommittedBlocks.add(ptr);
    return ptr;
  }

  commitStagedBlock(ptr) {
    if (ptr) this.uncommittedBlocks.delete(ptr);
  }

  unstageAndFreeBlock(ptr) {
    if (!ptr) return;
    this.uncommittedBlocks.delete(ptr);
    this.freeBlock(ptr);
  }

  freeBlock(ptr) {
    if (!ptr || this.domainPoisoned()) return;
    this.withLock(SUPER_ALLOC_LOCK_IDX, () => {
      const cls = this.u32[(ptr - 8) >>> 2];
      if (cls < SIZE_CLASSES) {
        const headIdx = SUPER_FREE_HEAD_BASE + cls;
        this.u32[ptr >>> 2] = this.u32[headIdx];
        this.u32[headIdx] = ptr;
      }
    });
  }

  adjustChannelLease(chan, kind, delta) {
    let rec = this.channelLeases.get(chan);
    if (!rec) {
      if (delta <= 0) return;
      rec = {s: 0, r: 0};
      this.channelLeases.set(chan, rec);
    }
    if (kind === 0) rec.s += delta;
    else rec.r += delta;
    if (rec.s <= 0 && rec.r <= 0) this.channelLeases.delete(chan);
  }

  adjustWireAttachmentLeases(bytes, offset, length, delta) {
    forEachWireAttachment(bytes, offset, length, (ch, kind) => {
      this.adjustChannelLease(ch, kind, delta);
    });
  }

  adjustControlLease(ctrl, delta) {
    const next = (this.controlLeases.get(ctrl) ?? 0) + delta;
    if (next <= 0) this.controlLeases.delete(ctrl);
    else this.controlLeases.set(ctrl, next);
  }

  collectPacketAttachmentsAndFree(pktOff, pktLen, pending) {
    if (!pktOff || this.domainPoisoned()) return;
    this.refreshViews();
    forEachWireAttachment(this.u8, pktOff, pktLen, (ch, kind) => {
      pending.push(ch, kind);
    });
    this.freeBlock(pktOff);
  }

  // Strictly iterative channel release + last-Receiver drain across arbitrarily deep chains.
  processChannelReleases(pending) {
    this.runCriticalOwnership(() => {
      let cursor = 0;
      while (cursor < pending.length && !this.domainPoisoned()) {
        const ch = pending[cursor++];
        const kind = pending[cursor++];
        if (!ch) continue;
        const base = ch >>> 2;
        if (kind === 0) {
          const r = this.withLock(base + CH_LOCK, () => {
            let notifyClosed = false;
            if (this.u32[base + CH_SENDERS] > 0) {
              this.u32[base + CH_SENDERS]--;
              if (this.u32[base + CH_SENDERS] === 0 && this.u32[base + CH_CLOSED] === 0) {
                this.u32[base + CH_CLOSED] = 1;
                Atomics.add(this.i32, base + CH_OVERFLOW_SEQ, 1);
                Atomics.add(this.i32, base + CH_UNDERFLOW_SEQ, 1);
                notifyClosed = true;
              }
            }
            const unref = this.u32[base + CH_SENDERS] === 0 &&
              this.u32[base + CH_RECEIVERS] === 0 && this.u32[base + CH_WAITER_PINS] === 0;
            const ring = unref ? this.u32[base + CH_RING_OFF] : 0;
            return {notifyClosed, unref, ring};
          });
          if (!r.ok) return;
          if (r.value.notifyClosed) {
            Atomics.notify(this.i32, base + CH_OVERFLOW_SEQ, Infinity);
            Atomics.notify(this.i32, base + CH_UNDERFLOW_SEQ, Infinity);
          }
          if (r.value.unref) {
            this.freeBlock(r.value.ring);
            this.freeBlock(ch);
          }
          continue;
        }
        const r1 = this.withLock(base + CH_LOCK, () => {
          const rx = this.u32[base + CH_RECEIVERS];
          if (rx === 0) return 'none';
          if (rx > 1) {
            this.u32[base + CH_RECEIVERS] = rx - 1;
            return 'decremented';
          }
          // Last Receiver: keep CH_RECEIVERS === 1 pinned while draining iteratively into `pending`.
          this.u32[base + CH_CLOSED] = 2;
          Atomics.add(this.i32, base + CH_OVERFLOW_SEQ, 1);
          Atomics.add(this.i32, base + CH_UNDERFLOW_SEQ, 1);
          return 'drain';
        });
        if (!r1.ok) return;
        if (r1.value !== 'drain') continue;
        Atomics.notify(this.i32, base + CH_OVERFLOW_SEQ, Infinity);
        Atomics.notify(this.i32, base + CH_UNDERFLOW_SEQ, Infinity);
        this.drainChannelInto(ch, pending);
        if (this.domainPoisoned()) return;
        const r2 = this.withLock(base + CH_LOCK, () => {
          if (this.u32[base + CH_RECEIVERS] > 0) this.u32[base + CH_RECEIVERS]--;
          const unref = this.u32[base + CH_SENDERS] === 0 &&
            this.u32[base + CH_RECEIVERS] === 0 && this.u32[base + CH_WAITER_PINS] === 0;
          return {unref, ring: unref ? this.u32[base + CH_RING_OFF] : 0};
        });
        if (!r2.ok) return;
        if (r2.value.unref) {
          this.freeBlock(r2.value.ring);
          this.freeBlock(ch);
        }
      }
    });
  }

  drainChannelInto(ch, pending) {
    this.runCriticalOwnership(() => {
      const base = ch >>> 2;
      while (!this.domainPoisoned()) {
        const r = this.withLock(base + CH_LOCK, () => {
          const count = this.u32[base + CH_COUNT];
          if (count === 0) {
            this.u32[base + CH_HEAD] = 0;
            this.u32[base + CH_TAIL] = 0;
            return null;
          }
          const head = this.u32[base + CH_HEAD];
          const cap = this.u32[base + CH_CAPACITY];
          const ringIdx = (this.u32[base + CH_RING_OFF] >>> 2) + head * 2;
          const pktOff = this.u32[ringIdx];
          const pktLen = this.u32[ringIdx + 1];
          this.u32[ringIdx] = 0;
          this.u32[ringIdx + 1] = 0;
          this.u32[base + CH_HEAD] = (head + 1) % cap;
          this.u32[base + CH_COUNT] = count - 1;
          return {pktOff, pktLen};
        });
        if (!r.ok || !r.value) return;
        if (r.value.pktOff !== 0) {
          this.collectPacketAttachmentsAndFree(r.value.pktOff, r.value.pktLen, pending);
        }
      }
    });
  }

  drainChannel(ch) {
    this.runCriticalOwnership(() => {
      const pending = [];
      this.drainChannelInto(ch, pending);
      if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
    });
  }

  releaseChannelRef(ch, kind) {
    if (!ch || this.domainPoisoned()) return;
    this.processChannelReleases([ch, kind]);
  }

  emitUnobservedStderr(reportBytes) {
    if (!reportBytes || reportBytes.length === 0) return;
    if (this.isWorker) {
      try { this.parentPort?.postMessage({type: 'stderr_unobserved', bytes: reportBytes}); }
      catch { /* ignore */ }
    } else if (!this.owner.terminal) {
      this.owner.err.admit(reportBytes);
    }
  }

  destroyControlUnreferenced(ctrl, entryOff, entryLen, cancelOff, cancelLen, resOff, resLen, trOff, trLen, statusKind, observed) {
    this.runCriticalOwnership(() => {
      const pending = [];
      if (entryOff) this.collectPacketAttachmentsAndFree(entryOff, entryLen, pending);
      if (cancelOff) this.collectPacketAttachmentsAndFree(cancelOff, cancelLen, pending);
      if (resOff) this.collectPacketAttachmentsAndFree(resOff, resLen, pending);
      if (trOff) {
        if (statusKind === STATUS_FAILED && !observed && trLen > 4 && !this.domainPoisoned()) {
          this.refreshViews();
          const rawTraceLen = readU32LE(this.u8, trOff);
          const repStart = 4 + rawTraceLen;
          if (repStart < trLen) {
            this.emitUnobservedStderr(this.u8.slice(trOff + repStart, trOff + trLen));
          }
        }
        this.freeBlock(trOff);
      }
      this.freeBlock(ctrl);
      if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
    });
  }

  releaseControlRef(ctrl, abandon) {
    if (!ctrl || this.domainPoisoned()) return;
    this.runCriticalOwnership(() => {
      const base = ctrl >>> 2;
      const r = this.withLock(base + CT_LOCK, () => {
        let entryOff = 0, entryLen = 0, cancelOff = 0, cancelLen = 0, resOff = 0, resLen = 0, trOff = 0, trLen = 0;
        if (abandon) {
          this.u32[base + CT_FLAGS] |= FLAG_ABANDONED;
          if ((this.u32[base + CT_FLAGS] & FLAG_FINISHED) !== 0) {
            entryOff = this.u32[base + CT_ENTRY_OFF]; entryLen = this.u32[base + CT_ENTRY_LEN];
            this.u32[base + CT_ENTRY_OFF] = 0; this.u32[base + CT_ENTRY_LEN] = 0;
            cancelOff = this.u32[base + CT_CANCEL_OFF]; cancelLen = this.u32[base + CT_CANCEL_LEN];
            this.u32[base + CT_CANCEL_OFF] = 0; this.u32[base + CT_CANCEL_LEN] = 0;
          }
          resOff = this.u32[base + CT_RESULT_OFF]; resLen = this.u32[base + CT_RESULT_LEN];
          this.u32[base + CT_RESULT_OFF] = 0; this.u32[base + CT_RESULT_LEN] = 0;
        }
        if (this.u32[base + CT_REFCOUNT] > 0) this.u32[base + CT_REFCOUNT]--;
        const destroy = this.u32[base + CT_REFCOUNT] === 0;
        const statusKind = this.u32[base + CT_STATUS_KIND];
        const observed = (this.u32[base + CT_FLAGS] & FLAG_OBSERVED) !== 0;
        if (destroy) {
          if (!entryOff) { entryOff = this.u32[base + CT_ENTRY_OFF]; entryLen = this.u32[base + CT_ENTRY_LEN]; }
          if (!cancelOff) { cancelOff = this.u32[base + CT_CANCEL_OFF]; cancelLen = this.u32[base + CT_CANCEL_LEN]; }
          if (!resOff) { resOff = this.u32[base + CT_RESULT_OFF]; resLen = this.u32[base + CT_RESULT_LEN]; }
          trOff = this.u32[base + CT_TRACE_OFF]; trLen = this.u32[base + CT_TRACE_LEN];
        }
        return {entryOff, entryLen, cancelOff, cancelLen, resOff, resLen, trOff, trLen, destroy, statusKind, observed};
      });
      if (!r.ok) return;
      const v = r.value;
      if (v.destroy) {
        this.destroyControlUnreferenced(ctrl, v.entryOff, v.entryLen, v.cancelOff, v.cancelLen,
          v.resOff, v.resLen, v.trOff, v.trLen, v.statusKind, v.observed);
      } else {
        const pending = [];
        if (v.entryOff) this.collectPacketAttachmentsAndFree(v.entryOff, v.entryLen, pending);
        if (v.cancelOff) this.collectPacketAttachmentsAndFree(v.cancelOff, v.cancelLen, pending);
        if (v.resOff) this.collectPacketAttachmentsAndFree(v.resOff, v.resLen, pending);
        if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
      }
    });
  }

  pinTargetLocked(pinKind, targetOff) {
    const base = targetOff >>> 2;
    if (pinKind === 0) this.u32[base + CH_WAITER_PINS]++;
    else this.u32[base + CT_REFCOUNT]++;
  }

  unpinTarget(pinKind, targetOff) {
    if (this.domainPoisoned()) return;
    if (pinKind === 0) {
      const base = targetOff >>> 2;
      const r = this.withLock(base + CH_LOCK, () => {
        if (this.u32[base + CH_WAITER_PINS] > 0) this.u32[base + CH_WAITER_PINS]--;
        const unref = this.u32[base + CH_SENDERS] === 0 &&
          this.u32[base + CH_RECEIVERS] === 0 && this.u32[base + CH_WAITER_PINS] === 0;
        return {unref, ring: unref ? this.u32[base + CH_RING_OFF] : 0};
      });
      if (!r.ok) return;
      if (r.value.unref) {
        this.freeBlock(r.value.ring);
        this.freeBlock(targetOff);
      }
    } else {
      this.releaseControlRef(targetOff, false);
    }
  }

  // F1 cleanup ONLY: invoked inside a live Worker's own supervisor at heldLockDepth === 0.
  releaseLocalLeases() {
    if (this.heldLockDepth !== 0 || this.domainPoisoned()) return;
    this.runCriticalOwnership(() => {
      if (this.uncommittedBlocks.size > 0) {
        const blocks = [...this.uncommittedBlocks];
        this.uncommittedBlocks.clear();
        for (const ptr of blocks) {
          if (!this.domainPoisoned()) this.freeBlock(ptr);
        }
      }
      const pending = [];
      const chans = [...this.channelLeases.entries()];
      this.channelLeases.clear();
      for (const [ch, counts] of chans) {
        for (let i = 0; i < counts.s; i++) pending.push(ch, 0);
        for (let i = 0; i < counts.r; i++) pending.push(ch, 1);
      }
      if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
      const ctrls = [...this.controlLeases.entries()];
      this.controlLeases.clear();
      for (const [ctrl, count] of ctrls) {
        for (let i = 0; i < count && !this.domainPoisoned(); i++) this.releaseControlRef(ctrl, true);
      }
    });
  }

  recordChildFailure(ctrl, messageText, traceText, setFinished = false, setRetired = false, overrideSuccess = false) {
    if (this.domainPoisoned()) return;
    const pkt = buildStringWirePacket(messageText || 'child thread failed', this.imageShaBytes);
    const report = `uncaught error in thread: ${messageText || 'child thread failed'}\n` +
      (traceText ? `stack traceback:\n${traceText}\n` : '');
    const traceBlk = buildTraceBlock(traceText || '', report);
    let pktOff = this.stageBlock(pkt.length);
    let trOff = 0;
    try {
      if (pktOff) {
        this.refreshViews();
        this.u8.set(pkt, pktOff);
      }
      trOff = this.stageBlock(traceBlk.length);
      if (trOff) {
        this.refreshViews();
        this.u8.set(traceBlk, trOff);
      }
      const base = ctrl >>> 2;
      const r = this.withLock(base + CT_LOCK, () => {
        const entryOff = this.u32[base + CT_ENTRY_OFF], entryLen = this.u32[base + CT_ENTRY_LEN];
        const cancelOff = this.u32[base + CT_CANCEL_OFF], cancelLen = this.u32[base + CT_CANCEL_LEN];
        this.u32[base + CT_ENTRY_OFF] = 0; this.u32[base + CT_ENTRY_LEN] = 0;
        this.u32[base + CT_CANCEL_OFF] = 0; this.u32[base + CT_CANCEL_LEN] = 0;
        let oldResOff = 0, oldResLen = 0;
        const curKind = this.u32[base + CT_STATUS_KIND];
        if (curKind === STATUS_RUNNING || (overrideSuccess && curKind === STATUS_SUCCEEDED)) {
          if (curKind === STATUS_SUCCEEDED) {
            oldResOff = this.u32[base + CT_RESULT_OFF];
            oldResLen = this.u32[base + CT_RESULT_LEN];
            this.u32[base + CT_RESULT_OFF] = 0;
            this.u32[base + CT_RESULT_LEN] = 0;
          }
          this.u32[base + CT_STATUS_KIND] = STATUS_FAILED;
          const flags = this.u32[base + CT_FLAGS];
          if ((flags & FLAG_ABANDONED) === 0) {
            if (pktOff) {
              this.u32[base + CT_RESULT_OFF] = pktOff;
              this.u32[base + CT_RESULT_LEN] = pkt.length;
              this.commitStagedBlock(pktOff);
              pktOff = 0;
            } else {
              this.u32[base + CT_FLAGS] |= FLAG_OUTCOME_OOM;
            }
          }
          if ((flags & FLAG_ABANDONED) === 0 || (flags & FLAG_OBSERVED) === 0) {
            if (trOff) {
              this.u32[base + CT_TRACE_OFF] = trOff;
              this.u32[base + CT_TRACE_LEN] = traceBlk.length;
              this.commitStagedBlock(trOff);
              trOff = 0;
            } else {
              this.u32[base + CT_FLAGS] |= FLAG_TRACE_OOM;
            }
          }
        }
        if (setFinished) this.u32[base + CT_FLAGS] |= FLAG_FINISHED;
        if (setRetired) this.u32[base + CT_FLAGS] |= FLAG_RETIRED;
        if (setFinished) Atomics.add(this.i32, base + CT_STATUS_SEQ, 1);
        Atomics.add(this.i32, base + CT_CANCEL_SEQ, 1);
        if (setRetired) Atomics.add(this.i32, base + CT_RETIRE_SEQ, 1);
        return {entryOff, entryLen, cancelOff, cancelLen, oldResOff, oldResLen};
      });
      if (!r.ok) return;
      this.runCriticalOwnership(() => {
        if (setFinished) Atomics.notify(this.i32, base + CT_STATUS_SEQ, Infinity);
        Atomics.notify(this.i32, base + CT_CANCEL_SEQ, Infinity);
        if (setRetired) Atomics.notify(this.i32, base + CT_RETIRE_SEQ, Infinity);
        const v = r.value;
        const pending = [];
        if (v.entryOff) this.collectPacketAttachmentsAndFree(v.entryOff, v.entryLen, pending);
        if (v.cancelOff) this.collectPacketAttachmentsAndFree(v.cancelOff, v.cancelLen, pending);
        if (v.oldResOff) this.collectPacketAttachmentsAndFree(v.oldResOff, v.oldResLen, pending);
        if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
      });
    } finally {
      if (pktOff) this.unstageAndFreeBlock(pktOff);
      if (trOff) this.unstageAndFreeBlock(trOff);
    }
  }

  // Publish FLAG_FINISHED strictly after child lua_close() + F1 lease release.
  finishChildControl(ctrl, disposeErr = null) {
    if (this.heldLockDepth !== 0 || this.domainPoisoned()) return;
    if (disposeErr) {
      const msg = disposeErr?.message || String(disposeErr);
      this.recordChildFailure(ctrl, `child thread cleanup failed: ${msg}`, '', true, false, true);
      return;
    }
    const base = ctrl >>> 2;
    const r = this.withLock(base + CT_LOCK, () => {
      if (this.u32[base + CT_STATUS_KIND] === STATUS_RUNNING) return null;
      const entryOff = this.u32[base + CT_ENTRY_OFF], entryLen = this.u32[base + CT_ENTRY_LEN];
      const cancelOff = this.u32[base + CT_CANCEL_OFF], cancelLen = this.u32[base + CT_CANCEL_LEN];
      this.u32[base + CT_ENTRY_OFF] = 0; this.u32[base + CT_ENTRY_LEN] = 0;
      this.u32[base + CT_CANCEL_OFF] = 0; this.u32[base + CT_CANCEL_LEN] = 0;
      this.u32[base + CT_FLAGS] |= FLAG_FINISHED;
      Atomics.add(this.i32, base + CT_STATUS_SEQ, 1);
      Atomics.add(this.i32, base + CT_CANCEL_SEQ, 1);
      return {entryOff, entryLen, cancelOff, cancelLen};
    });
    if (!r.ok) return;
    if (r.value) {
      this.runCriticalOwnership(() => {
        Atomics.notify(this.i32, base + CT_STATUS_SEQ, Infinity);
        Atomics.notify(this.i32, base + CT_CANCEL_SEQ, Infinity);
        const pending = [];
        if (r.value.entryOff) this.collectPacketAttachmentsAndFree(r.value.entryOff, r.value.entryLen, pending);
        if (r.value.cancelOff) this.collectPacketAttachmentsAndFree(r.value.cancelOff, r.value.cancelLen, pending);
        if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
      });
      return;
    }
    this.recordChildFailure(ctrl, 'child thread exited without recording a status', '', true, false, false);
  }

  hasBlockedCustomImports() {
    if (!this.customImportsChecked) {
      this.customImportsChecked = true;
      if (this.owner.options.importsModule !== undefined) {
        this.customImportsBlocked = false;
      } else if (this.context?.wasmModule) {
        const list = WebAssembly.Module.imports(this.context.wasmModule);
        this.customImportsBlocked = list.some(item =>
          item.module !== 'wasi_snapshot_preview1' &&
          !(item.module === 'env' && /^titan_(browser|mco)_/.test(item.name)));
      }
    }
    return this.customImportsBlocked;
  }

  initGate(ctrl) {
    const prev = this.retirementGates.get(ctrl);
    if (prev) {
      if (prev.wakeGate) prev.wakeGate.cancelled = true;
      prev.stopWatch?.();
    }
    const gate = {ctrl, retired: false, abandoned: this.domainPoisoned(),
      poisoned: this.domainPoisoned(), target: null, wakeGate: null, fired: false, stopWatch: null};
    this.retirementGates.set(ctrl, gate);
    return gate;
  }

  ensureGate(ctrl) {
    let gate = this.retirementGates.get(ctrl);
    if (!gate) {
      gate = {ctrl, retired: false, abandoned: this.domainPoisoned(),
        poisoned: this.domainPoisoned(), target: null, wakeGate: null, fired: false, stopWatch: null};
      this.retirementGates.set(ctrl, gate);
    }
    return gate;
  }

  markGateRetired(ctrl) {
    const gate = this.retirementGates.get(ctrl);
    if (!gate) return;
    gate.retired = true;
    gate.stopWatch?.();
    gate.stopWatch = null;
    if (gate.target && gate.wakeGate && !gate.wakeGate.cancelled && !gate.fired) {
      gate.fired = true;
      this.owner.enqueueOwnerPin(gate.target, gate.wakeGate);
    }
  }

  // Workers admitted before the index is ready start immediately. Deliver
  // the owner's decoded bytes on their existing private ports, never a URL.
  publishTrace(traceBytes) {
    for (const rec of this.workers.values()) {
      if (rec.started && !rec.terminating && !rec.retired) {
        rec.port.postMessage({type: 'trace', traceBytes});
      }
    }
  }

  startWorker(ctrl, envBytes) {
    const wt = nodeWorkerThreads();
    const workerId = this.allocateWorkerId();
    if (!workerId) return false;
    let worker;
    try {
      worker = wt
        ? new wt.Worker(new URL(this.image.moduleUrl), {workerData: {__titanThreadWorker: true}})
        : new Worker(this.image.moduleUrl, {type: 'module', name: '__titan_thread_worker__'});
    } catch {
      return false;
    }
    const {port1, port2} = wt ? new wt.MessageChannel() : new MessageChannel();
    const rec = {
      workerId, ctrl, worker, port: port1,
      readyReceived: false, started: false, retired: false, terminating: false,
      onWorkerLoss: null,
    };
    this.workers.set(workerId, rec);
    this.waitHub.armPoisonWatch();

    const terminateWorker = () => {
      if (rec.terminating) return;
      rec.terminating = true;
      try { port1.close(); } catch { /* ignore */ }
      let p = null;
      try { p = worker.terminate(); } catch { /* ignore */ }
      if (p && typeof p.then === 'function') {
        this.terminating.add(p);
        p.finally(() => this.terminating.delete(p));
      }
    };

    const failPreAdmission = message => {
      if (rec.retired || this.domainPoisoned()) return;
      rec.retired = true;
      this.workers.delete(workerId);
      try { port1.postMessage({type: 'bye'}); } catch { /* ignore */ }
      terminateWorker();
      try {
        this.runCriticalOwnership(() => {
          this.recordChildFailure(ctrl, message || 'browser thread worker failed to start', '', true, true, false);
          if (!this.domainPoisoned()) {
            this.markGateRetired(ctrl);
            this.releaseControlRef(ctrl, false);
          }
        });
      } catch { /* Escalated to F2 in runCriticalOwnership. */ }
    };

    const onWorkerFailure = () => {
      if (rec.retired || rec.terminating || this.domainPoisoned()) return;
      if (!rec.started) {
        failPreAdmission('browser thread worker failed to start');
        return;
      }
      this.abandonDomain(POISON_WORKER_LOSS);
    };
    rec.onWorkerLoss = onWorkerFailure;

    const onBootstrapMessage = message => {
      if (message?.type !== 'ready' || rec.readyReceived) return;
      rec.readyReceived = true;
      if (rec.retired || rec.terminating || this.domainPoisoned()) {
        this.workers.delete(workerId);
        terminateWorker();
        return;
      }
      const startPayload = {
        type: 'start',
        workerId,
        ctrl,
        sab: this.sab,
        nonce: this.nonce,
        wasmModule: this.context.wasmModule,
        traceBytes: this.context.traceBytes ?? null,
        tracePending: this.context.trace.state === 'loading',
        requireTrace: this.owner.options.requireTrace,
        envBytes: envBytes ?? null,
        stdoutKind: this.owner.options.stdoutKind,
        stderrKind: this.owner.options.stderrKind,
        storageUrls: this.storageUrls,
        importsModule: this.owner.options.importsModule,
        port: port2,
      };
      if (this.nextChildFault) {
        startPayload.__testChildFault = this.nextChildFault;
        this.nextChildFault = null;
      }
      try {
        if (this.startTamper) {
          const tamper = this.startTamper;
          this.startTamper = null;
          tamper(startPayload, worker, port2);
        }
        worker.postMessage(startPayload, [port2]);
        rec.started = true;
      } catch (cause) {
        try { port2.close(); } catch { /* ignore */ }
        failPreAdmission(cause?.message || 'browser thread worker bootstrap failed');
      }
    };

    const onPortMessage = message => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'poison') {
        if (!this.disposed) this.abandonDomain(message.reasonCode || POISON_SPIN_TIMEOUT);
      } else if (message.type === 'boot_rejected') {
        failPreAdmission(typeof message.message === 'string' ? message.message : 'browser thread bootstrap rejected');
      } else if (message.type === 'out') {
        if (!this.owner.terminal && (!this.owner.closing || this.owner.retainOwnerWork)) {
          (message.stream === 2 ? this.owner.err : this.owner.out).admit(message.bytes);
        }
      } else if (message.type === 'stderr_unobserved') {
        this.emitUnobservedStderr(message.bytes);
      } else if (message.type === 'spawn') {
        if (!this.disposed && !this.domainPoisoned()) {
          if (!this.startWorker(message.ctrl, message.envBytes)) {
            try {
              this.runCriticalOwnership(() => {
                this.recordChildFailure(message.ctrl, 'browser thread worker failed to start', '', true, true, false);
                if (!this.domainPoisoned()) {
                  this.markGateRetired(message.ctrl);
                  this.releaseControlRef(message.ctrl, false);
                }
              });
            } catch { /* Escalated to F2. */ }
          }
        }
      } else if (message.type === 'retired') {
        if (rec.retired) return;
        rec.retired = true;
        this.workers.delete(workerId);
        if (!this.disposed && !this.domainPoisoned()) {
          try {
            this.runCriticalOwnership(() => {
              const base = ctrl >>> 2;
              const r = this.withLock(base + CT_LOCK, () => {
                this.u32[base + CT_FLAGS] |= FLAG_RETIRED;
                Atomics.add(this.i32, base + CT_RETIRE_SEQ, 1);
              });
              if (!r.ok) return;
              Atomics.notify(this.i32, base + CT_RETIRE_SEQ, Infinity);
              this.markGateRetired(ctrl);
              this.releaseControlRef(ctrl, false);
            });
          } catch { /* Escalated to F2. */ }
        }
        try { port1.postMessage({type: 'bye'}); } catch { /* ignore */ }
        terminateWorker();
      }
    };

    if (wt) {
      worker.on('message', onBootstrapMessage);
      worker.on('error', onWorkerFailure);
      worker.on('exit', onWorkerFailure);
      port1.onmessage = event => onPortMessage(event.data);
    } else {
      worker.onmessage = event => onBootstrapMessage(event.data);
      worker.onerror = onWorkerFailure;
      port1.onmessage = event => onPortMessage(event.data);
    }
    return true;
  }

  // Host Wasm imports for titan/thread/thread.browser.h (14 reviewed env.titan_browser_thread_* rows).
  imports(context) {
    this.context = context;
    if (!this.isWorker) this.ensureArena();
    const readU32Out = (ptr, value) => { if (ptr) context.HEAPU32[ptr >>> 2] = value >>> 0; };
    const guestSpanOk = (ptr, len) => len === 0 || (ptr + len <= context.HEAPU8.byteLength);
    const env = {
      titan_browser_thread_channel_create: (capacity, outChanPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const cap = capacity >>> 0;
        let ch = this.stageBlock(64);
        if (!ch) return this.domainPoisoned() ? RC_POISONED : RC_OOM;
        let ring = 0;
        try {
          ring = this.stageBlock(cap * 8);
          if (!ring) return this.domainPoisoned() ? RC_POISONED : RC_OOM;
          this.refreshViews();
          const base = ch >>> 2;
          this.u32.fill(0, base, base + 16);
          this.u32.fill(0, ring >>> 2, (ring >>> 2) + cap * 2);
          this.u32[base + CH_SENDERS] = 1;
          this.u32[base + CH_RECEIVERS] = 1;
          this.u32[base + CH_CAPACITY] = cap;
          this.u32[base + CH_RING_OFF] = ring;
          const committedCh = ch;
          this.runCriticalOwnership(() => {
            this.commitStagedBlock(ring);
            this.commitStagedBlock(ch);
            ch = 0;
            ring = 0;
            this.adjustChannelLease(committedCh, 0, 1);
            this.adjustChannelLease(committedCh, 1, 1);
            readU32Out(outChanPtr, committedCh);
          });
          return RC_OK;
        } finally {
          if (ring) this.unstageAndFreeBlock(ring);
          if (ch) this.unstageAndFreeBlock(ch);
        }
      }),

      titan_browser_thread_channel_retain: (chan, kind) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const ch = chan >>> 0;
        const base = ch >>> 2;
        const r = this.withLock(base + CH_LOCK, () => {
          if (kind === 0) this.u32[base + CH_SENDERS]++;
          else this.u32[base + CH_RECEIVERS]++;
        });
        if (!r.ok) return RC_POISONED;
        this.runCriticalOwnership(() => {
          this.adjustChannelLease(ch, kind === 0 ? 0 : 1, 1);
        });
        return RC_OK;
      }),

      titan_browser_thread_channel_release: (chan, kind, explicitClose) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const ch = chan >>> 0;
        const k = kind === 0 ? 0 : 1;
        if (explicitClose) {
          const base = ch >>> 2;
          const r = this.withLock(base + CH_LOCK, () => {
            if (k === 0) {
              if (this.u32[base + CH_CLOSED] === 0) {
                this.u32[base + CH_CLOSED] = 1;
                Atomics.add(this.i32, base + CH_OVERFLOW_SEQ, 1);
                Atomics.add(this.i32, base + CH_UNDERFLOW_SEQ, 1);
                return 'notify';
              }
              return 'noop';
            }
            this.u32[base + CH_CLOSED] = 2;
            Atomics.add(this.i32, base + CH_OVERFLOW_SEQ, 1);
            Atomics.add(this.i32, base + CH_UNDERFLOW_SEQ, 1);
            return 'drain';
          });
          if (!r.ok) return RC_POISONED;
          if (r.value === 'notify' || r.value === 'drain') {
            Atomics.notify(this.i32, base + CH_OVERFLOW_SEQ, Infinity);
            Atomics.notify(this.i32, base + CH_UNDERFLOW_SEQ, Infinity);
            if (r.value === 'drain') this.drainChannel(ch);
          }
          return RC_OK;
        }
        this.runCriticalOwnership(() => {
          this.adjustChannelLease(ch, k, -1);
          this.releaseChannelRef(ch, k);
        });
        return RC_OK;
      }),

      titan_browser_thread_channel_is_closed: chan => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const base = (chan >>> 0) >>> 2;
        const r = this.withLock(base + CH_LOCK, () => (this.u32[base + CH_CLOSED] !== 0 ? 1 : 0));
        return r.ok ? r.value : RC_POISONED;
      }),

      titan_browser_thread_channel_try_send: (chan, pktPtr, pktLen, outSeqPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const ch = chan >>> 0, ptr = pktPtr >>> 0, len = pktLen >>> 0;
        if (!guestSpanOk(ptr, len)) return RC_OOM;
        const guest = context.HEAPU8;
        let pktOff = this.stageBlock(len);
        if (!pktOff) return this.domainPoisoned() ? RC_POISONED : RC_OOM;
        try {
          this.refreshViews();
          this.u8.set(guest.subarray(ptr, ptr + len), pktOff);
          const base = ch >>> 2;
          const r = this.withLock(base + CH_LOCK, () => {
            if (this.u32[base + CH_CLOSED] !== 0) return {rc: RC_CLOSED};
            const count = this.u32[base + CH_COUNT];
            const cap = this.u32[base + CH_CAPACITY];
            if (count >= cap) {
              return {rc: RC_BUSY, seq: Atomics.load(this.i32, base + CH_OVERFLOW_SEQ)};
            }
            const tail = this.u32[base + CH_TAIL];
            const ringIdx = (this.u32[base + CH_RING_OFF] >>> 2) + tail * 2;
            this.u32[ringIdx] = pktOff;
            this.u32[ringIdx + 1] = len;
            this.u32[base + CH_TAIL] = (tail + 1) % cap;
            this.u32[base + CH_COUNT] = count + 1;
            this.commitStagedBlock(pktOff);
            pktOff = 0;
            Atomics.add(this.i32, base + CH_UNDERFLOW_SEQ, 1);
            return {rc: RC_OK};
          });
          if (!r.ok) return RC_POISONED;
          if (r.value.rc === RC_BUSY) {
            readU32Out(outSeqPtr, r.value.seq);
            return RC_BUSY;
          }
          if (r.value.rc !== RC_OK) return r.value.rc;
          this.runCriticalOwnership(() => {
            Atomics.notify(this.i32, base + CH_UNDERFLOW_SEQ, Infinity);
            this.adjustWireAttachmentLeases(guest, ptr, len, -1);
          });
          return RC_OK;
        } finally {
          if (pktOff) this.unstageAndFreeBlock(pktOff);
        }
      }),

      titan_browser_thread_channel_try_recv: (chan, bufPtr, bufCap, outNeededPtr, outSeqPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const ch = chan >>> 0, bPtr = bufPtr >>> 0, cap = bufCap >>> 0;
        const base = ch >>> 2;
        const r = this.withLock(base + CH_LOCK, () => {
          const closed = this.u32[base + CH_CLOSED];
          if (closed === 2) return {rc: RC_CLOSED};
          const count = this.u32[base + CH_COUNT];
          if (count === 0) {
            if (closed !== 0) return {rc: RC_CLOSED};
            return {rc: RC_BUSY, seq: Atomics.load(this.i32, base + CH_UNDERFLOW_SEQ)};
          }
          const head = this.u32[base + CH_HEAD];
          const ringIdx = (this.u32[base + CH_RING_OFF] >>> 2) + head * 2;
          const pktOff = this.u32[ringIdx];
          const pktLen = this.u32[ringIdx + 1];
          if (pktLen > cap) return {rc: RC_NEED_CAP, needed: pktLen};
          if (!guestSpanOk(bPtr, pktLen)) return {rc: RC_OOM};
          this.u32[ringIdx] = 0;
          this.u32[ringIdx + 1] = 0;
          this.u32[base + CH_HEAD] = (head + 1) % this.u32[base + CH_CAPACITY];
          this.u32[base + CH_COUNT] = count - 1;
          this.uncommittedBlocks.add(pktOff);
          Atomics.add(this.i32, base + CH_OVERFLOW_SEQ, 1);
          return {rc: RC_OK, pktOff, pktLen};
        });
        if (!r.ok) return RC_POISONED;
        if (r.value.rc === RC_BUSY) {
          readU32Out(outSeqPtr, r.value.seq);
          return RC_BUSY;
        }
        if (r.value.rc === RC_NEED_CAP) {
          readU32Out(outNeededPtr, r.value.needed);
          return RC_NEED_CAP;
        }
        if (r.value.rc !== RC_OK) return r.value.rc;
        const {pktOff, pktLen} = r.value;
        this.runCriticalOwnership(() => {
          Atomics.notify(this.i32, base + CH_OVERFLOW_SEQ, Infinity);
          this.refreshViews();
          context.HEAPU8.set(this.u8.subarray(pktOff, pktOff + pktLen), bPtr);
          this.adjustWireAttachmentLeases(this.u8, pktOff, pktLen, 1);
          this.unstageAndFreeBlock(pktOff);
          readU32Out(outNeededPtr, pktLen);
        });
        return RC_OK;
      }),

      titan_browser_thread_spawn: (pktPtr, pktLen, outCtrlPtr) => this.guardedHost(() => {
        const envBytes = this.nextSpawnEnv ?? null;
        this.nextSpawnEnv = undefined;
        if (this.domainPoisoned()) return RC_POISONED;
        if (this.hasBlockedCustomImports()) return RC_NEED_IMPORTS_MODULE;
        const ptr = pktPtr >>> 0, len = pktLen >>> 0;
        if (!guestSpanOk(ptr, len) || len < 40) return RC_OOM;
        const guest = context.HEAPU8;
        const initiallyObserved = (guest[ptr + 5] & 2) !== 0;
        let entryOff = this.stageBlock(len);
        if (!entryOff) return this.domainPoisoned() ? RC_POISONED : RC_OOM;
        let ctrl = 0;
        try {
          this.refreshViews();
          this.u8.set(guest.subarray(ptr, ptr + len), entryOff);
          ctrl = this.stageBlock(64);
          if (!ctrl) return this.domainPoisoned() ? RC_POISONED : RC_OOM;
          this.refreshViews();
          const base = ctrl >>> 2;
          this.u32.fill(0, base, base + 16);
          this.u32[base + CT_REFCOUNT] = 2;
          this.u32[base + CT_STATUS_KIND] = STATUS_RUNNING;
          this.u32[base + CT_FLAGS] = initiallyObserved ? FLAG_OBSERVED : 0;
          this.u32[base + CT_ENTRY_OFF] = entryOff;
          this.u32[base + CT_ENTRY_LEN] = len;
          const committedCtrl = ctrl;
          // Pre-commit boundary: entryOff and ctrl remain staged in try/finally until
          // AFTER postMessage / startWorker succeeds (never relinquished before throw!).
          if (this.isWorker) {
            try {
              this.parentPort.postMessage({type: 'spawn', ctrl: committedCtrl, envBytes});
            } catch {
              return RC_SPAWN_FAILED;
            }
          } else if (!this.startWorker(committedCtrl, envBytes)) {
            return RC_SPAWN_FAILED;
          }
          this.runCriticalOwnership(() => {
            this.commitStagedBlock(entryOff);
            this.commitStagedBlock(ctrl);
            entryOff = 0;
            ctrl = 0;
            this.adjustWireAttachmentLeases(guest, ptr, len, -1);
            this.adjustControlLease(committedCtrl, 1);
            this.initGate(committedCtrl);
            readU32Out(outCtrlPtr, committedCtrl);
          });
          return RC_OK;
        } finally {
          if (ctrl) this.unstageAndFreeBlock(ctrl);
          if (entryOff) this.unstageAndFreeBlock(entryOff);
        }
      }),

      titan_browser_thread_take_entry: (ctrl, bufPtr, bufCap, outNeededPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        if (this.childFault === 'fail_take_entry') { this.childFault = null; return -1; }
        const bPtr = bufPtr >>> 0, cap = bufCap >>> 0;
        const base = (ctrl >>> 0) >>> 2;
        const r = this.withLock(base + CT_LOCK, () => {
          const pktOff = this.u32[base + CT_ENTRY_OFF];
          const pktLen = this.u32[base + CT_ENTRY_LEN];
          if (!pktOff) return {rc: RC_BUSY};
          if (pktLen > cap) return {rc: RC_NEED_CAP, needed: pktLen};
          if (!guestSpanOk(bPtr, pktLen)) return {rc: RC_OOM};
          this.u32[base + CT_ENTRY_OFF] = 0;
          this.u32[base + CT_ENTRY_LEN] = 0;
          this.u32[base + CT_FLAGS] |= FLAG_ENTRY_TAKEN;
          this.uncommittedBlocks.add(pktOff);
          return {rc: RC_OK, pktOff, pktLen};
        });
        if (!r.ok) return RC_POISONED;
        if (r.value.rc === RC_NEED_CAP) {
          readU32Out(outNeededPtr, r.value.needed);
          return RC_NEED_CAP;
        }
        if (r.value.rc !== RC_OK) return r.value.rc;
        const {pktOff, pktLen} = r.value;
        this.runCriticalOwnership(() => {
          this.refreshViews();
          context.HEAPU8.set(this.u8.subarray(pktOff, pktOff + pktLen), bPtr);
          this.adjustWireAttachmentLeases(this.u8, pktOff, pktLen, 1);
          this.unstageAndFreeBlock(pktOff);
          readU32Out(outNeededPtr, pktLen);
        });
        return RC_OK;
      }),

      titan_browser_thread_complete: (ctrl, statusKind, pktPtr, pktLen, reasonKind, tracePtr, traceLen) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const sKind = statusKind >>> 0;
        const rKind = reasonKind >>> 0;
        const pPtr = pktPtr >>> 0, pLen = pktLen >>> 0;
        const tPtr = tracePtr >>> 0, tLen = traceLen >>> 0;
        const guest = context.HEAPU8;
        let resOff = 0;
        let trOff = 0;
        let pktOom = false;
        let traceOom = sKind === STATUS_FAILED && (rKind & TRACE_OOM_BIT) !== 0;
        try {
          if (this.childFault === 'oom_complete') {
            this.childFault = null;
            this.oomInjectRemaining = 1;
          }
          if (pLen > 0) {
            resOff = this.stageBlock(pLen);
            if (!resOff) {
              if (this.domainPoisoned()) return RC_POISONED;
              pktOom = true;
            } else {
              this.refreshViews();
              this.u8.set(guest.subarray(pPtr, pPtr + pLen), resOff);
            }
          }
          if (tLen > 0) {
            trOff = this.stageBlock(tLen);
            if (trOff) {
              this.refreshViews();
              this.u8.set(guest.subarray(tPtr, tPtr + tLen), trOff);
            } else {
              traceOom = true;
            }
          }
          const base = (ctrl >>> 0) >>> 2;
          const r = this.withLock(base + CT_LOCK, () => {
            const entryOff = this.u32[base + CT_ENTRY_OFF], entryLen = this.u32[base + CT_ENTRY_LEN];
            const cancelOff = this.u32[base + CT_CANCEL_OFF], cancelLen = this.u32[base + CT_CANCEL_LEN];
            this.u32[base + CT_ENTRY_OFF] = 0; this.u32[base + CT_ENTRY_LEN] = 0;
            this.u32[base + CT_CANCEL_OFF] = 0; this.u32[base + CT_CANCEL_LEN] = 0;
            const flags = this.u32[base + CT_FLAGS];
            if (this.u32[base + CT_STATUS_KIND] === STATUS_RUNNING) {
              if (pktOom) {
                if (sKind === STATUS_CANCELLED) {
                  this.u32[base + CT_STATUS_KIND] = STATUS_CANCELLED;
                  this.u32[base + CT_REASON_KINDS] &= 0xffff;
                } else {
                  this.u32[base + CT_STATUS_KIND] = STATUS_FAILED;
                  this.u32[base + CT_FLAGS] |= FLAG_OUTCOME_OOM;
                }
              } else {
                this.u32[base + CT_STATUS_KIND] = sKind;
                this.u32[base + CT_REASON_KINDS] =
                  (this.u32[base + CT_REASON_KINDS] & 0xffff) | ((rKind & 0xffff) << 16);
                if ((flags & FLAG_ABANDONED) === 0 && resOff) {
                  this.u32[base + CT_RESULT_OFF] = resOff;
                  this.u32[base + CT_RESULT_LEN] = pLen;
                  this.commitStagedBlock(resOff);
                  resOff = 0;
                }
              }
              if ((sKind === STATUS_FAILED || (pktOom && sKind === STATUS_SUCCEEDED)) &&
                  ((flags & FLAG_ABANDONED) === 0 || (flags & FLAG_OBSERVED) === 0)) {
                if (trOff) {
                  this.u32[base + CT_TRACE_OFF] = trOff;
                  this.u32[base + CT_TRACE_LEN] = tLen;
                  this.commitStagedBlock(trOff);
                  trOff = 0;
                } else if (traceOom) {
                  this.u32[base + CT_FLAGS] |= FLAG_TRACE_OOM;
                }
              }
            }
            // Defer FLAG_FINISHED + CT_STATUS_SEQ notify until finishChildControl() after lua_close().
            Atomics.add(this.i32, base + CT_CANCEL_SEQ, 1);
            return {entryOff, entryLen, cancelOff, cancelLen};
          });
          if (!r.ok) return RC_POISONED;
          this.runCriticalOwnership(() => {
            Atomics.notify(this.i32, base + CT_CANCEL_SEQ, Infinity);
            if (!pktOom && pLen > 0) {
              this.adjustWireAttachmentLeases(guest, pPtr, pLen, -1);
            }
            const pending = [];
            if (r.value.entryOff) this.collectPacketAttachmentsAndFree(r.value.entryOff, r.value.entryLen, pending);
            if (r.value.cancelOff) this.collectPacketAttachmentsAndFree(r.value.cancelOff, r.value.cancelLen, pending);
            if (resOff) {
              this.commitStagedBlock(resOff);
              this.collectPacketAttachmentsAndFree(resOff, pLen, pending);
              resOff = 0;
            }
            if (pending.length > 0 && !this.domainPoisoned()) this.processChannelReleases(pending);
          });
          return pktOom ? RC_OOM : RC_OK;
        } finally {
          if (resOff) this.unstageAndFreeBlock(resOff);
          if (trOff) this.unstageAndFreeBlock(trOff);
        }
      }),

      titan_browser_thread_status: (ctrl, action, p1, p2, p3, p4) => this.guardedHost(() => {
        const c = ctrl >>> 0;
        if (action === ACT_IS_POISONED) return this.domainPoisoned() ? 1 : 0;
        if (action === ACT_GET_CAP_KEY) {
          if (this.domainPoisoned()) return RC_POISONED;
          const outPtr = p1 >>> 0;
          if (!guestSpanOk(outPtr, 16)) return RC_OOM;
          context.HEAPU8.set(this.capKey, outPtr);
          return RC_OK;
        }
        if (action === ACT_UNREGISTER_RETIRE) {
          const gate = this.retirementGates.get(c);
          if (gate) {
            if (gate.wakeGate) gate.wakeGate.cancelled = true;
            gate.target = null;
            gate.wakeGate = null;
            gate.stopWatch?.();
            gate.stopWatch = null;
          }
          return 0;
        }
        if (action === ACT_POLL_RETIRE) {
          if (this.domainPoisoned()) {
            if (!this.isWorker && this.terminatingCtrls.has(c)) return 1;
            const gate = this.retirementGates.get(c);
            if (gate?.wakeGate) gate.wakeGate.cancelled = true;
            return RC_RETIRE_ABANDONED;
          }
          const gate = this.retirementGates.get(c);
          if (gate?.retired) {
            if (gate.wakeGate) gate.wakeGate.cancelled = true;
            return 0;
          }
          const base = c >>> 2;
          const r = this.withLock(base + CT_LOCK, () => {
            const flags = this.u32[base + CT_FLAGS];
            if ((flags & FLAG_RETIRED) !== 0) return 'retired';
            if (p1 !== 0 && (flags & (FLAG_FINISHED | FLAG_CANCEL_REQUESTED)) === 0 &&
                this.u32[base + CT_STATUS_KIND] === STATUS_RUNNING) {
              this.u32[base + CT_FLAGS] |= FLAG_CANCEL_REQUESTED;
              Atomics.add(this.i32, base + CT_CANCEL_SEQ, 1);
              return 'notify_cancel';
            }
            return 'pending';
          });
          if (!r.ok) {
            return (!this.isWorker && this.terminatingCtrls.has(c)) ? 1 : RC_RETIRE_ABANDONED;
          }
          if (r.value === 'retired') {
            if (gate) {
              gate.retired = true;
              if (gate.wakeGate) gate.wakeGate.cancelled = true;
            }
            return 0;
          }
          if (r.value === 'notify_cancel') {
            Atomics.notify(this.i32, base + CT_CANCEL_SEQ, Infinity);
          }
          return 1;
        }
        if (action === ACT_REGISTER_RETIRE) {
          const armPendingTermination = () => {
            const g = this.ensureGate(c);
            g.target = {state: p1 >>> 0, slot: p2 >>> 0, generation: p3 >>> 0};
            g.wakeGate = {state: p1 >>> 0, cancelled: false};
            g.fired = false;
            return 1;
          };
          if (this.domainPoisoned()) {
            return (!this.isWorker && this.terminatingCtrls.has(c)) ? armPendingTermination() : RC_RETIRE_ABANDONED;
          }
          this.waitHub.armPoisonWatch();
          if (this.domainPoisoned()) {
            return (!this.isWorker && this.terminatingCtrls.has(c)) ? armPendingTermination() : RC_RETIRE_ABANDONED;
          }
          const base = c >>> 2;
          if (!this.acquireLock(base + CT_LOCK)) {
            return (!this.isWorker && this.terminatingCtrls.has(c)) ? armPendingTermination() : RC_RETIRE_ABANDONED;
          }
          let isRetired = false;
          let gate;
          try {
            this.u32[base + CT_FLAGS] |= FLAG_OBSERVED;
            isRetired = (this.u32[base + CT_FLAGS] & FLAG_RETIRED) !== 0;
            gate = this.ensureGate(c);
            if (gate.retired || isRetired) {
              gate.retired = true;
            } else {
              gate.target = {state: p1 >>> 0, slot: p2 >>> 0, generation: p3 >>> 0};
              gate.wakeGate = {state: p1 >>> 0, cancelled: false};
              gate.fired = false;
            }
          } catch (cause) {
            this.abandonDomain(POISON_HOST_FAULT);
            throw cause;
          }
          if (gate.retired) {
            return this.releaseLock(base + CT_LOCK) ? 0
              : ((!this.isWorker && this.terminatingCtrls.has(c)) ? 1 : RC_RETIRE_ABANDONED);
          }
          if (this.isWorker) {
            gate.stopWatch?.();
            gate.stopWatch = this.waitHub.watchCallback(
              base + CT_LOCK, base + CT_RETIRE_SEQ, 1, c,
              () => this.checkControlRetired(c),
              () => {
                if (this.domainPoisoned()) return;
                if (this.checkControlRetired(c)) this.markGateRetired(c);
              });
            return this.domainPoisoned() ? RC_RETIRE_ABANDONED : 1;
          }
          return this.releaseLock(base + CT_LOCK) ? 1
            : ((!this.isWorker && this.terminatingCtrls.has(c)) ? 1 : RC_RETIRE_ABANDONED);
        }
        // ACT_POLL (0) or ACT_OBSERVE (1).
        if (this.domainPoisoned()) return RC_POISONED;
        const base = c >>> 2;
        const r = this.withLock(base + CT_LOCK, () => {
          if (action === ACT_OBSERVE) this.u32[base + CT_FLAGS] |= FLAG_OBSERVED;
          return {
            kind: this.u32[base + CT_STATUS_KIND],
            flags: this.u32[base + CT_FLAGS],
            rkind: (this.u32[base + CT_REASON_KINDS] >>> 16) & 0xffff,
            seq: Atomics.load(this.i32, base + CT_STATUS_SEQ),
          };
        });
        if (!r.ok) return RC_POISONED;
        readU32Out(p1, r.value.kind);
        readU32Out(p2, r.value.flags);
        readU32Out(p3, r.value.rkind);
        readU32Out(p4, r.value.seq);
        return RC_OK;
      }, null),

      titan_browser_thread_take_outcome: (ctrl, part, bufPtr, bufCap, outNeededPtr, outMetaPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const bPtr = bufPtr >>> 0, cap = bufCap >>> 0;
        const base = (ctrl >>> 0) >>> 2;
        if (part === 0) {
          const r = this.withLock(base + CT_LOCK, () => {
            this.u32[base + CT_FLAGS] |= FLAG_OBSERVED;
            const flags = this.u32[base + CT_FLAGS];
            const kind = this.u32[base + CT_STATUS_KIND];
            const rkind = (this.u32[base + CT_REASON_KINDS] >>> 16) & 0xffff;
            const oomBit = (flags & FLAG_OUTCOME_OOM) !== 0 ? 0x8000 : 0;
            const meta = kind | ((rkind | oomBit) << 16);
            const pktOff = this.u32[base + CT_RESULT_OFF];
            const pktLen = this.u32[base + CT_RESULT_LEN];
            if (!pktOff) return {rc: RC_OK, pktOff: 0, pktLen: 0, meta};
            if (pktLen > cap) return {rc: RC_NEED_CAP, needed: pktLen};
            if (!guestSpanOk(bPtr, pktLen)) return {rc: RC_OOM};
            this.u32[base + CT_RESULT_OFF] = 0;
            this.u32[base + CT_RESULT_LEN] = 0;
            this.uncommittedBlocks.add(pktOff);
            return {rc: RC_OK, pktOff, pktLen, meta};
          });
          if (!r.ok) return RC_POISONED;
          if (r.value.rc === RC_NEED_CAP) {
            readU32Out(outNeededPtr, r.value.needed);
            return RC_NEED_CAP;
          }
          if (r.value.rc !== RC_OK) return r.value.rc;
          if (!r.value.pktOff) {
            readU32Out(outNeededPtr, 0);
            readU32Out(outMetaPtr, r.value.meta);
            return RC_OK;
          }
          const {pktOff, pktLen, meta} = r.value;
          this.runCriticalOwnership(() => {
            this.refreshViews();
            context.HEAPU8.set(this.u8.subarray(pktOff, pktOff + pktLen), bPtr);
            this.adjustWireAttachmentLeases(this.u8, pktOff, pktLen, 1);
            this.unstageAndFreeBlock(pktOff);
            readU32Out(outNeededPtr, pktLen);
            readU32Out(outMetaPtr, meta);
          });
          return RC_OK;
        }
        // part === 1: raw traceback bytes (with host/guest OOM diagnostic marker).
        const r = this.withLock(base + CT_LOCK, () => {
          this.u32[base + CT_FLAGS] |= FLAG_OBSERVED;
          const flags = this.u32[base + CT_FLAGS];
          const trOff = this.u32[base + CT_TRACE_OFF];
          const trLen = this.u32[base + CT_TRACE_LEN];
          if (!trOff || trLen < 4) {
            return {rc: RC_OK, trOff: 0, traceOom: (flags & FLAG_TRACE_OOM) !== 0};
          }
          const rawTraceLen = readU32LE(this.u8, trOff);
          if (rawTraceLen > cap) return {rc: RC_NEED_CAP, needed: rawTraceLen};
          if (!guestSpanOk(bPtr, rawTraceLen)) return {rc: RC_OOM};
          this.u32[base + CT_TRACE_OFF] = 0;
          this.u32[base + CT_TRACE_LEN] = 0;
          this.uncommittedBlocks.add(trOff);
          return {rc: RC_OK, trOff, rawTraceLen};
        });
        if (!r.ok) return RC_POISONED;
        if (r.value.rc === RC_NEED_CAP) {
          readU32Out(outNeededPtr, r.value.needed);
          return RC_NEED_CAP;
        }
        if (r.value.rc !== RC_OK) return r.value.rc;
        if (!r.value.trOff) {
          if (r.value.traceOom) {
            const msg = threadUtf8Encoder.encode('[traceback omitted: out of memory]');
            if (msg.length > cap) {
              readU32Out(outNeededPtr, msg.length);
              return RC_NEED_CAP;
            }
            if (!guestSpanOk(bPtr, msg.length)) return RC_OOM;
            context.HEAPU8.set(msg, bPtr);
            readU32Out(outNeededPtr, msg.length);
            return RC_OK;
          }
          readU32Out(outNeededPtr, 0);
          return RC_OK;
        }
        const {trOff, rawTraceLen} = r.value;
        this.runCriticalOwnership(() => {
          this.refreshViews();
          if (rawTraceLen > 0) {
            context.HEAPU8.set(this.u8.subarray(trOff + 4, trOff + 4 + rawTraceLen), bPtr);
          }
          this.unstageAndFreeBlock(trOff);
          readU32Out(outNeededPtr, rawTraceLen);
        });
        return RC_OK;
      }),

      titan_browser_thread_cancel: (ctrl, pktPtr, pktLen, reasonKind) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const pPtr = pktPtr >>> 0, pLen = pktLen >>> 0;
        const guest = context.HEAPU8;
        let pktOff = 0;
        let pktOom = false;
        try {
          if (pLen > 0) {
            pktOff = this.stageBlock(pLen);
            if (!pktOff) {
              if (this.domainPoisoned()) return RC_POISONED;
              pktOom = true;
            } else {
              this.refreshViews();
              this.u8.set(guest.subarray(pPtr, pPtr + pLen), pktOff);
            }
          }
          const base = (ctrl >>> 0) >>> 2;
          const r = this.withLock(base + CT_LOCK, () => {
            const flags = this.u32[base + CT_FLAGS];
            if ((flags & (FLAG_FINISHED | FLAG_CANCEL_REQUESTED)) !== 0 ||
                this.u32[base + CT_STATUS_KIND] !== STATUS_RUNNING) {
              return RC_BUSY;
            }
            this.u32[base + CT_FLAGS] |= FLAG_CANCEL_REQUESTED;
            if (pktOom) {
              this.u32[base + CT_CANCEL_OFF] = 0;
              this.u32[base + CT_CANCEL_LEN] = 0;
              this.u32[base + CT_REASON_KINDS] &= 0xffff0000;
            } else {
              this.u32[base + CT_CANCEL_OFF] = pktOff;
              this.u32[base + CT_CANCEL_LEN] = pLen;
              this.commitStagedBlock(pktOff);
              pktOff = 0;
              this.u32[base + CT_REASON_KINDS] =
                (this.u32[base + CT_REASON_KINDS] & 0xffff0000) | ((reasonKind >>> 0) & 0xffff);
            }
            Atomics.add(this.i32, base + CT_CANCEL_SEQ, 1);
            return pktOom ? RC_OOM : RC_OK;
          });
          if (!r.ok) return RC_POISONED;
          if (r.value === RC_BUSY) return RC_BUSY;
          this.runCriticalOwnership(() => {
            Atomics.notify(this.i32, base + CT_CANCEL_SEQ, Infinity);
            if (!pktOom && pLen > 0) {
              this.adjustWireAttachmentLeases(guest, pPtr, pLen, -1);
            }
          });
          return r.value;
        } finally {
          if (pktOff) this.unstageAndFreeBlock(pktOff);
        }
      }),

      titan_browser_thread_take_cancel: (ctrl, bufPtr, bufCap, outNeededPtr, outReasonKindPtr) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const bPtr = bufPtr >>> 0, cap = bufCap >>> 0;
        const base = (ctrl >>> 0) >>> 2;
        const r = this.withLock(base + CT_LOCK, () => {
          const flags = this.u32[base + CT_FLAGS];
          if ((flags & FLAG_CANCEL_REQUESTED) === 0) return {rc: RC_BUSY};
          const rkind = this.u32[base + CT_REASON_KINDS] & 0xffff;
          const pktOff = this.u32[base + CT_CANCEL_OFF];
          const pktLen = this.u32[base + CT_CANCEL_LEN];
          if (!pktOff) return {rc: RC_OK, pktOff: 0, pktLen: 0, rkind};
          if (pktLen > cap) return {rc: RC_NEED_CAP, needed: pktLen};
          if (!guestSpanOk(bPtr, pktLen)) return {rc: RC_OOM};
          this.u32[base + CT_CANCEL_OFF] = 0;
          this.u32[base + CT_CANCEL_LEN] = 0;
          this.uncommittedBlocks.add(pktOff);
          return {rc: RC_OK, pktOff, pktLen, rkind};
        });
        if (!r.ok) return RC_POISONED;
        if (r.value.rc === RC_NEED_CAP) {
          readU32Out(outNeededPtr, r.value.needed);
          return RC_NEED_CAP;
        }
        if (r.value.rc !== RC_OK) return r.value.rc;
        if (!r.value.pktOff) {
          readU32Out(outNeededPtr, 0);
          readU32Out(outReasonKindPtr, r.value.rkind);
          return RC_OK;
        }
        const {pktOff, pktLen, rkind} = r.value;
        this.runCriticalOwnership(() => {
          this.refreshViews();
          context.HEAPU8.set(this.u8.subarray(pktOff, pktOff + pktLen), bPtr);
          this.adjustWireAttachmentLeases(this.u8, pktOff, pktLen, 1);
          this.unstageAndFreeBlock(pktOff);
          readU32Out(outNeededPtr, pktLen);
          readU32Out(outReasonKindPtr, rkind);
        });
        return RC_OK;
      }),

      titan_browser_thread_release: (ctrl, abandon) => this.guardedHost(() => {
        if (this.domainPoisoned()) return RC_POISONED;
        const c = ctrl >>> 0;
        this.runCriticalOwnership(() => {
          this.adjustControlLease(c, -1);
          this.retirementGates.delete(c);
          this.releaseControlRef(c, abandon !== 0);
        });
        return RC_OK;
      }),
    };
    return {env};
  }

  checkChannelPredicate(ch, isSend) {
    if (this.domainPoisoned()) return true;
    const base = ch >>> 2;
    const r = this.withLock(base + CH_LOCK, () => {
      const closed = this.u32[base + CH_CLOSED];
      return isSend ? (closed !== 0 || this.u32[base + CH_COUNT] < this.u32[base + CH_CAPACITY])
        : (closed !== 0 || this.u32[base + CH_COUNT] > 0);
    });
    return r.ok ? r.value : true;
  }

  checkControlFlag(ctrl, mask) {
    if (this.domainPoisoned()) return true;
    const base = ctrl >>> 2;
    const r = this.withLock(base + CT_LOCK, () => (this.u32[base + CT_FLAGS] & mask) !== 0);
    return r.ok ? r.value : true;
  }

  checkControlRetired(ctrl) {
    return this.checkControlFlag(ctrl, FLAG_RETIRED);
  }

  // SDK binding `titan:thread` authenticated by per-instance 128-bit `capKey` and
  // validated against exact non-wrapping u32 + kind-typed live realm leases.
  binding() {
    return (key, command, arg) => {
      if (!equalBytes16(key, this.capKey)) {
        throw new TypeError('unauthorized titan:thread capability');
      }
      if (command === 'set_spawn_env') {
        this.nextSpawnEnv = arg instanceof Uint8Array ? new Uint8Array(arg) : null;
        return null;
      }
      if (command !== 'wait_send' && command !== 'wait_recv' &&
          command !== 'wait_finish' && command !== 'wait_retire' && command !== 'cancel') {
        throw new TypeError(`unknown titan:thread op ${command}`);
      }
      if (!isExactU32(arg)) {
        throw new RangeError('invalid browser thread capability');
      }
      const target = Number(arg);
      const owned =
        command === 'wait_send' ? (this.channelLeases.get(target)?.s ?? 0) > 0 :
        command === 'wait_recv' ? (this.channelLeases.get(target)?.r ?? 0) > 0 :
        command === 'cancel' ? (this.isWorker && target === this.ownCtrl && target !== 0) :
        (this.controlLeases.get(target) ?? 0) > 0;
      if (!owned) {
        throw new RangeError('invalid browser thread capability');
      }
      if (this.domainPoisoned()) {
        return command === 'cancel'
          ? {kind: 'listener', subscribe: emit => { queueMicrotask(() => emit(0n)); return () => {}; }}
          : {kind: 'detachable', promise: Promise.resolve(0n)};
      }
      if (!this.sab || target < ARENA_START || (target & 3) !== 0 || target + 64 > this.sab.byteLength) {
        throw new RangeError('invalid browser thread capability');
      }
      if (command === 'wait_send' || command === 'wait_recv') {
        const isSend = command === 'wait_send';
        const base = target >>> 2;
        if (!this.acquireLock(base + CH_LOCK)) return {kind: 'detachable', promise: Promise.resolve(0n)};
        let ready = false;
        try {
          const closed = this.u32[base + CH_CLOSED];
          ready = isSend ? (closed !== 0 || this.u32[base + CH_COUNT] < this.u32[base + CH_CAPACITY])
            : (closed !== 0 || this.u32[base + CH_COUNT] > 0);
        } catch (cause) {
          this.abandonDomain(POISON_HOST_FAULT);
          throw cause;
        }
        if (ready) {
          this.releaseLock(base + CH_LOCK);
          return {kind: 'detachable', promise: Promise.resolve(0n)};
        }
        return this.waitHub.armUnderLock(
          base + CH_LOCK, base + (isSend ? CH_OVERFLOW_SEQ : CH_UNDERFLOW_SEQ), 0, target,
          () => this.checkChannelPredicate(target, isSend));
      }
      if (command === 'wait_finish' || command === 'wait_retire') {
        const isRetire = command === 'wait_retire';
        const mask = isRetire ? FLAG_RETIRED : FLAG_FINISHED;
        if (isRetire && this.retirementGates.get(target)?.retired) {
          return {kind: 'detachable', promise: Promise.resolve(0n)};
        }
        const base = target >>> 2;
        if (!this.acquireLock(base + CT_LOCK)) return {kind: 'detachable', promise: Promise.resolve(0n)};
        let ready = false;
        try {
          ready = (this.u32[base + CT_FLAGS] & mask) !== 0;
        } catch (cause) {
          this.abandonDomain(POISON_HOST_FAULT);
          throw cause;
        }
        if (ready) {
          this.releaseLock(base + CT_LOCK);
          return {kind: 'detachable', promise: Promise.resolve(0n)};
        }
        return this.waitHub.armUnderLock(
          base + CT_LOCK, base + (isRetire ? CT_RETIRE_SEQ : CT_STATUS_SEQ), 1, target,
          () => this.checkControlFlag(target, mask));
      }
      return {
        kind: 'listener',
        subscribe: emit => {
          let active = true;
          let stop = null;
          const fire = () => {
            if (!active) return;
            active = false;
            emit(0n);
          };
          const arm = () => {
            if (!active || this.domainPoisoned()) { fire(); return; }
            const base = target >>> 2;
            if (!this.acquireLock(base + CT_LOCK)) { fire(); return; }
            let flags = 0;
            try {
              flags = this.u32[base + CT_FLAGS];
            } catch (cause) {
              this.abandonDomain(POISON_HOST_FAULT);
              throw cause;
            }
            if ((flags & (FLAG_CANCEL_REQUESTED | FLAG_FINISHED)) !== 0) {
              if (!this.releaseLock(base + CT_LOCK) || (flags & FLAG_CANCEL_REQUESTED) !== 0) {
                queueMicrotask(fire);
              }
              return;
            }
            stop = this.waitHub.watchCallback(
              base + CT_LOCK, base + CT_CANCEL_SEQ, 1, target,
              () => this.checkControlFlag(target, FLAG_CANCEL_REQUESTED | FLAG_FINISHED),
              () => {
                if (!active) return;
                if (this.domainPoisoned() || this.checkControlFlag(target, FLAG_CANCEL_REQUESTED)) fire();
              });
          };
          arm();
          return () => {
            active = false;
            stop?.();
            stop = null;
          };
        },
      };
    };
  }

  closeState(state) {
    for (const gate of this.retirementGates.values()) {
      if (gate.wakeGate?.state === state) {
        gate.wakeGate.cancelled = true;
        gate.target = null;
        gate.wakeGate = null;
        gate.stopWatch?.();
        gate.stopWatch = null;
      }
    }
  }

  async dispose() {
    if (this.disposed) return;
    if (this.isWorker) {
      this.disposed = true;
      if (this.heldLockDepth === 0 && !this.domainPoisoned()) {
        try {
          this.runCriticalOwnership(() => {
            this.releaseLocalLeases();
            for (const entry of [...this.waitHub.entries.values()]) {
              if (!entry.unpinned && !this.domainPoisoned()) {
                entry.unpinned = true;
                this.unpinTarget(entry.pinKind, entry.targetOff);
              }
            }
          });
        } catch { /* Escalated to F2 in runCriticalOwnership. */ }
      }
      this.waitHub.settleAllPoisoned();
      return;
    }
    if (this.workers.size > 0) {
      this.abandonDomain(POISON_FORCE_DISPOSE);
    }
    if (this.terminating.size > 0) {
      await Promise.allSettled([...this.terminating]);
      this.terminating.clear();
      this.terminatingCtrls.clear();
    }
    this.disposed = true;
    this.waitHub.settleAllPoisoned();
    if (this.i32) {
      Atomics.add(this.i32, SUPER_POISON_SEQ_IDX, 1);
      Atomics.notify(this.i32, SUPER_POISON_SEQ_IDX, Infinity);
    }
    this.dropSab();
  }

  dropSab() {
    this.retirementGates.clear();
    this.channelLeases.clear();
    this.controlLeases.clear();
    this.uncommittedBlocks.clear();
    this.sab = this.i32 = this.u32 = this.u8 = null;
    this.precompiledModule = undefined;
    this.preloadedTrace = undefined;
    this.rawEnvEntries = undefined;
    this.context = undefined;
  }
}

function bootWorker(create) {
  const wt = nodeWorkerThreads();
  const isNodeChild = Boolean(wt && !wt.isMainThread && wt.workerData?.__titanThreadWorker === true);
  const isBrowserChild = !wt && typeof WorkerGlobalScope !== 'undefined' &&
    globalThis instanceof WorkerGlobalScope && globalThis.name === '__titan_thread_worker__';
  if (!isNodeChild && !isBrowserChild) return;

  const parent = isNodeChild ? wt.parentPort : globalThis;
  const onStart = async msg => {
    if (!msg || msg.type !== 'start') return;
    const {workerId, ctrl, sab, nonce, wasmModule, traceBytes, envBytes,
      stdoutKind, stderrKind, storageUrls, importsModule,
      __testChildFault: childFault, port} = msg;

    let childThreads = null;
    let receiveTrace;
    const preloadedTrace = msg.tracePending ? new Promise(resolve => { receiveTrace = resolve; }) : traceBytes;
    let retiredDone = false;
    const shutdownSelf = () => {
      if (retiredDone) return;
      retiredDone = true;
      try { port?.close(); } catch { /* ignore */ }
      if (isNodeChild) {
        try { wt.parentPort.close(); } catch { /* ignore */ }
      } else {
        globalThis.close();
      }
    };
    if (port) {
      port.onmessage = event => {
        const m = event.data;
        if (m?.type === 'poison') childThreads?.abandonDomain(m.reasonCode || POISON_SPIN_TIMEOUT);
        else if (m?.type === 'trace') receiveTrace?.(m.traceBytes);
        else if (m?.type === 'bye') shutdownSelf();
      };
    }

    const rejectBeforeAdmission = cause => {
      const message = cause?.message || String(cause);
      try { port?.postMessage({type: 'boot_rejected', workerId, ctrl, message}); }
      catch { shutdownSelf(); return; }
      setTimeout(shutdownSelf, 5000).unref?.();
    };

    let userImports;
    if (importsModule) {
      try {
        userImports = (await import(importsModule)).default;
      } catch (cause) {
        rejectBeforeAdmission(cause);
        return;
      }
    }

    const childOptions = {
      requireTrace: msg.requireTrace,
      stdout: chunk => {
        const copy = chunk.slice();
        port.postMessage({type: 'out', stream: 1, bytes: copy}, [copy.buffer]);
      },
      stderr: chunk => {
        const copy = chunk.slice();
        port.postMessage({type: 'out', stream: 2, bytes: copy}, [copy.buffer]);
      },
      stdoutKind,
      stderrKind,
      imports: userImports,
      importsModule,
      vfs: undefined,
    };
    childOptions.locateFile = name =>
      name.endsWith('.worker.mjs') && storageUrls?.worker ? storageUrls.worker :
      name.endsWith('.sqlite3.wasm') && storageUrls?.sqlite ? storageUrls.sqlite : name;

    let instance;
    pendingWorkerBoot = {
      workerId, ctrl, sab, nonce, wasmModule, traceBytes: preloadedTrace, envBytes, port,
      childFault,
      capture: rt => { childThreads = rt; },
    };
    try {
      instance = create(childOptions);
    } catch (cause) {
      childThreads?.dropSab();
      rejectBeforeAdmission(cause);
      return;
    } finally {
      pendingWorkerBoot = null;
    }

    try {
      const result = await childThreads.owner.runThread(ctrl);
      if (result.kind === 'failed') {
        childThreads.recordChildFailure(ctrl,
          threadUtf8Decoder.decode(result.bytes), threadUtf8Decoder.decode(result.trace),
          false, false, false);
      }
    } catch (cause) {
      try {
        childThreads?.recordChildFailure(ctrl, cause?.message || String(cause), '', false, false, false);
      } catch {
        childThreads?.abandonDomain(POISON_HOST_FAULT);
      }
    } finally {
      let disposeErr = null;
      try {
        await instance.dispose();
        if (childFault === 'dispose') disposeErr = new Error('simulated-dispose-err');
      } catch (cause) {
        disposeErr = cause;
      }
      try {
        childThreads?.finishChildControl(ctrl, disposeErr);
      } catch {
        childThreads?.abandonDomain(POISON_HOST_FAULT);
      }
      childThreads?.dropSab();
      try { port.postMessage({type: 'retired', workerId, ctrl}); } catch { shutdownSelf(); }
      setTimeout(shutdownSelf, 5000).unref?.();
    }
  };

  if (isNodeChild) {
    parent.once('message', onStart);
    parent.postMessage({type: 'ready'});
  } else {
    parent.onmessage = event => {
      parent.onmessage = null;
      onStart(event.data);
    };
    parent.postMessage({type: 'ready'});
  }
}

/** The image binding's `threads`: SharedArrayBuffer arena and Worker supervisor. */
export function titanBrowserThreads(owner, image) {
  const boot = pendingWorkerBoot;
  pendingWorkerBoot = null;
  const runtime = new BrowserThreads(owner, image, boot);
  boot?.capture?.(runtime);
  return runtime;
}
titanBrowserThreads.boot = bootWorker;
