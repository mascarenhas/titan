// Wave 1 browser primitives integration & security harness (Issue #468 §§3.1-3.6).
// Runs under both Node 26+ and Chromium (and Playwright Chromium/Firefox/WebKit).
const encode = text => new TextEncoder().encode(text);
const decode = bytes => new TextDecoder().decode(bytes);

// §4.3 zero-copy oracle: recording wrappers on the native leaves, installed
// at module evaluation, before any image (and its embedded loader) is
// imported, so the bridge captures them as its natives. While `sinkRecorder`
// names a Wasm memory, every leaf call with pixel or byte data records whether
// that data aliases the memory's current buffer.
const sinkRecords = [];
let sinkRecorder = null;
function recordSink(name, args) {
  if (!sinkRecorder) return;
  const data = name === 'putImageData' ? args[0]?.data : args.findLast(arg => ArrayBuffer.isView(arg));
  if (!data) return;
  const buffer = sinkRecorder.memory.buffer;
  sinkRecords.push({ name, aliased: data.buffer === buffer, byteOffset: data.byteOffset,
    byteLength: data.byteLength, memoryLength: buffer.byteLength,
    bytes: data.buffer === buffer ? new Uint8Array(buffer, data.byteOffset, data.byteLength).slice() : null });
}
for (const [proto, names] of [
  [globalThis.WebGLRenderingContext?.prototype, ['bufferSubData', 'texSubImage2D', 'bufferData', 'texImage2D', 'readPixels']],
  [globalThis.WebGL2RenderingContext?.prototype, ['bufferSubData', 'texSubImage2D', 'bufferData', 'texImage2D', 'readPixels']],
  [globalThis.CanvasRenderingContext2D?.prototype, ['putImageData']],
]) {
  for (const name of proto ? names : []) {
    const native = proto[name];
    proto[name] = function (...args) {
      recordSink(name, args);
      return native.apply(this, args);
    };
  }
}

function join(chunks) {
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function gate() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function expectRejection(context, promise, code) {
  context.assert(promise instanceof Promise, `expected Promise for ${code}`);
  let caught;
  try { await promise; } catch (err) { caught = err; }
  context.assert(caught !== undefined, `expected ${code} rejection`);
  const expected = code === 'TypeError' ? caught instanceof TypeError : caught.code === `TITAN_BROWSER_${code}`;
  context.assert(expected, `wrong rejection: expected ${code}, got ${caught?.code ?? caught?.name}: ${caught?.message}`);
  return caught;
}

function expectSyncThrow(context, fn, check, label) {
  let caught;
  try { fn(); } catch (err) { caught = err; }
  context.assert(caught !== undefined, `${label}: expected synchronous throw`);
  context.assert(check(caught), `${label}: unexpected error ${caught?.code ?? caught?.name}: ${caught?.message}`);
  return caught;
}

async function waitCollected(context, refs, label) {
  const deadline = Date.now() + 20000;
  for (let attempt = 0; attempt < 60; attempt++) {
    await context.tick();
    await context.gc();
    if (attempt > 0 && attempt % 3 === 0) {
      new Uint8Array(1 << 20);
    }
    await new Promise(resolve => setTimeout(resolve, attempt < 6 ? 10 : 50));
    if (refs.every(ref => ref.deref() === undefined)) return;
    if (Date.now() > deadline) break;
  }
  context.assert(false, `${label}: WeakRef targets survived GC`);
}

// Wraps create({ imports }) to capture the ImageContext and count REAL raw Wasm
// export / malloc / free / release_callable invocations (W1-C8 & W1-C9).
function createExportObserver(baseImports) {
  let ctx;
  const counts = { callSync: 0, malloc: 0, free: 0, releaseCallable: 0 };
  let installed = false;
  return {
    imports(c) {
      ctx = c;
      return baseImports(c);
    },
    attach() {
      if (installed) return;
      installed = true;
      const origCallSync = ctx.exports.titan_browser_call_sync;
      ctx.exports.titan_browser_call_sync = (...a) => { counts.callSync++; return origCallSync(...a); };
      const origMalloc = ctx.exports.malloc;
      ctx.exports.malloc = (...a) => { counts.malloc++; return origMalloc(...a); };
      const origFree = ctx.exports.free;
      ctx.exports.free = (...a) => { counts.free++; return origFree(...a); };
      const origRelease = ctx.exports.titan_browser_release_callable;
      ctx.exports.titan_browser_release_callable = (...a) => { counts.releaseCallable++; return origRelease(...a); };
    },
    reset() {
      counts.callSync = 0;
      counts.malloc = 0;
      counts.free = 0;
      counts.releaseCallable = 0;
    },
    counts,
    failNextCallableRecordAt(err) {
      const orig = ctx.bridge.callableRecordAt;
      ctx.bridge.callableRecordAt = function (...a) {
        ctx.bridge.callableRecordAt = orig;
        throw err;
      };
    },
    failNextReleaseWithThrow(err) {
      const orig = ctx.exports.titan_browser_release_callable;
      ctx.exports.titan_browser_release_callable = function () {
        ctx.exports.titan_browser_release_callable = orig;
        throw err;
      };
    },
  };
}

// ============================================================================
// Phase 1: Manifest & option validation at create() time
// ============================================================================

function verifyManifestValidation(context, image) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
  const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;

  class Sample {
    get ro() { return 1; }
    ok() { return 2; }
  }

  const badOptions = [
    ['string mode unrestricted-trusted', { reflection: 'unrestricted-trusted' }],
    ['wrong version', { reflection: { version: 2, brands: [] } }],
    ['unknown top-level key', { reflection: { version: 1, brands: [], extra: 1 } }],
    ['empty array reflection', { reflection: [] }],
    ['ctor Object', { reflection: { version: 1, brands: [{ ctor: Object }] } }],
    ['ctor Function', { reflection: { version: 1, brands: [{ ctor: Function }] } }],
    ['ctor Proxy', { reflection: { version: 1, brands: [{ ctor: Proxy }] } }],
    ['ctor Reflect', { reflection: { version: 1, brands: [{ ctor: Reflect }] } }],
    ['ctor eval', { reflection: { version: 1, brands: [{ ctor: eval }] } }],
    ['ctor AsyncFunction', { reflection: { version: 1, brands: [{ ctor: AsyncFunction }] } }],
    ['ctor GeneratorFunction', { reflection: { version: 1, brands: [{ ctor: GeneratorFunction }] } }],
    ['ctor AsyncGeneratorFunction', { reflection: { version: 1, brands: [{ ctor: AsyncGeneratorFunction }] } }],
    ['prototype Object.prototype', { reflection: { version: 1, brands: [{ prototype: Object.prototype }] } }],
    ['prototype Function.prototype', { reflection: { version: 1, brands: [{ prototype: Function.prototype }] } }],
    ['prototype null', { reflection: { version: 1, brands: [{ prototype: null }] } }],
    ['target globalThis', { reflection: { version: 1, brands: [{ target: globalThis }] } }],
    ['target Object', { reflection: { version: 1, brands: [{ target: Object }] } }],
    ['target Function', { reflection: { version: 1, brands: [{ target: Function }] } }],
    ['empty nominal', { reflection: { version: 1, brands: [{ nominal: '' }] } }],
    ['missing anchor', { reflection: { version: 1, brands: [{ get: ['x'] }] } }],
    ['duplicate anchors', { reflection: { version: 1, brands: [{ ctor: Sample, prototype: Sample.prototype }] } }],
    ['forbidden __proto__', { reflection: { version: 1, brands: [{ ctor: Sample, get: ['__proto__'] }] } }],
    ['forbidden constructor', { reflection: { version: 1, brands: [{ ctor: Sample, get: ['constructor'] }] } }],
    ['forbidden prototype', { reflection: { version: 1, brands: [{ ctor: Sample, get: ['prototype'] }] } }],
    ['forbidden __defineGetter__', { reflection: { version: 1, brands: [{ ctor: Sample, invoke: ['__defineGetter__'] }] } }],
    ['forbidden __lookupSetter__', { reflection: { version: 1, brands: [{ ctor: Sample, invoke: ['__lookupSetter__'] }] } }],
    ['getter-only in set', { reflection: { version: 1, brands: [{ ctor: Sample, set: ['ro'] }] } }],
    ['missing proto method in invoke', { reflection: { version: 1, brands: [{ ctor: Sample, invoke: ['nonexistent'] }] } }],
    ['unknown resultBrand', { reflection: { version: 1, brands: [{ ctor: Sample, invoke: [{ name: 'ok', resultBrand: 'Missing' }] }] } }],
    ['conflicting unioned manifests', { reflection: [
      { version: 1, brands: [{ nominal: 'A' }, { nominal: 'B' }, { ctor: Sample, invoke: [{ name: 'ok', resultBrand: 'A' }] }] },
      { version: 1, brands: [{ ctor: Sample, invoke: [{ name: 'ok', resultBrand: 'B' }] }] },
    ] }],
    ['non-boolean directBlobBorrow', { directBlobBorrow: 'yes' }],
  ];

  for (const [label, opts] of badOptions) {
    expectSyncThrow(
      context,
      () => image.create({ locateFile: image.locateFile, imports: context.imports, ...opts }),
      err => err instanceof TypeError,
      `manifest validation (${label})`
    );
  }
  return badOptions.length;
}

// ============================================================================
// Phase 2: Closed-by-default & Legacy Unmanifested Instance
// ============================================================================

async function runClosedAndLegacy(context, image) {
  const callbacks = new Map();
  const blobChecks = [];
  let controls;
  class SampleCtor {
    constructor(x) { this.x = x; this.child = { v: x, bump(d) { return this.v + d; } }; }
    add(d) { return this.x + d; }
    fetchValue() { return Promise.resolve(1n); }
  }
  const sampleObj = new SampleCtor(1n);
  const instance = image.create({
    locateFile: image.locateFile,
    imports: context.imports,
    directBlobBorrow: false,
    bindings: {
      __titanTest(c) { controls = c; },
      publish(name, cb) { callbacks.set(name, cb); },
      sample_obj: sampleObj,
      sample_ctor: SampleCtor,
      throw_fn() { throw x => x * 2n; },
      id_fn(x) { return x; },
      make_legacy_promise() { return Promise.resolve(123n); },
      check_blob_sync(blob, text, mime) { blobChecks.push({ blob, text, mime }); },
    },
  });
  try {
    await instance.initialize();
    context.assert(controls !== undefined, 'legacy instance did not publish fixture controls');
    context.assert((await instance.call(callbacks.get('run_closed_by_default'))) === true,
      'run_closed_by_default failed');
    context.assert((await instance.call(callbacks.get('run_legacy_unmanifested'))) === true,
      'run_legacy_unmanifested failed');
    context.assert(blobChecks.length === 1, 'expected legacy blob check');
    const { blob, text, mime } = blobChecks[0];
    context.assert(blob instanceof Blob && blob.type === mime, 'legacy blob type mismatch');
    context.assert(decode(new Uint8Array(await blob.arrayBuffer())) === text, 'legacy blob bytes mismatch');
  } finally {
    await instance.dispose();
  }
}

// ============================================================================
// Phase 3: Full Manifested Reflection + §§3.1-3.6 Suite
// ============================================================================

async function runManifestedSuite(context, image) {
  const callbacks = new Map();
  const stdout = [];
  const stderr = [];
  const notificationErrors = [];
  const blobQueue = [];
  const mutatedBlobs = [];
  const syncProbes = new Map();
  const abortSignals = new Map();
  const pendingGates = new Map();
  let controls;
  let hostInstance;
  let bothAsyncCb;
  let bothSyncCb;

  let shadowHits = 0;
  let hiddenAccessorHits = 0;
  let needsHitCalls = 0;
  let needsBufCalls = 0;
  let fakeThenCalled = 0;
  let customProxySymbolReads = 0;
  let brandedAsyncCalls = 0;
  let asyncPolicyCalls = 0;
  let emptyNameCalls = 0;
  let fakeFetchHits = 0;
  let fakeWsHits = 0;
  let w1C6KeptCallable = null;
  let foreignSyncFn = null;
  let foreignAsyncCb = null;
  let diagInspectorCalls = 0;
  const ordinaryDiagError = new Error('ordinary-diag-error-468');
  const wasmObs = createExportObserver(context.imports);

  class Vec {
    constructor(x) { this.x = x; this.hidden = 99n; }
    sum(d) { return this.x + d; }
  }
  const secretThrown = Object.freeze({ secret: 'opaque-468' });
  const secretOpaqueBytes = new Uint8Array([9, 8, 7, 6]);
  const settledTargetObj = new (class SettledObj {
    get label() { return 'settled-label'; }
  })();
  const diagHost = {
    throwForeignSync() { throw foreignSyncFn; },
    throwClosedSync() { throw bothSyncCb; },
    throwForeignAsync() { throw foreignAsyncCb; },
    throwOrdinaryError() { throw ordinaryDiagError; },
    rejectForeignSync() { return Promise.reject(foreignSyncFn); },
    rejectClosedSync() { return Promise.reject(bothSyncCb); },
    rejectForeignAsync() { return Promise.reject(foreignAsyncCb); },
    rejectOrdinaryError() { return Promise.reject(ordinaryDiagError); },
    makeRejectForeignSyncPromise() { return Promise.reject(foreignSyncFn); },
    makeRejectClosedSyncPromise() { return Promise.reject(bothSyncCb); },
    makeRejectForeignAsyncPromise() { return Promise.reject(foreignAsyncCb); },
    makeRejectOrdinaryPromise() { return Promise.reject(ordinaryDiagError); },
  };
  const fakeFetchSession = {
    controller: new AbortController(),
    res: { body: { getReader() { fakeFetchHits++; return null; } } },
    reader: { cancel() { fakeFetchHits++; return Promise.resolve(); } },
  };
  const fakeWsSocket = {
    readyState: 1,
    bufferedAmount: 12,
    send() { fakeWsHits++; },
    close() { fakeWsHits++; },
  };
  const fakeWsFrame = { bytes: new Uint8Array([1, 2, 3]) };
  class Base {
    static DEFAULT_STEP = 5n;
    static staticDouble(n) { return n * 2n; }
    constructor(n = 5n) {
      this._label = 'base-init';
      this._n = n;
      this.vec = new Vec(1n);
      const sv = new Vec(4n);
      sv.sum = () => { shadowHits++; return 0n; };
      this.shadowedVec = sv;
      this.hiddenVec = new Vec(2n);
      this.opaqueVec = new Vec(3n);
      this.readOnlyVal = 10n;
    }
    get label() { return this._label; }
    set label(v) { this._label = v; }
    get hiddenAccessor() { hiddenAccessorHits++; return 'secret'; }
    baseAdd(x) { return this._n + x; }
    customMul(x) { return this._n * x; }
    makeHit() { return { distance: 77n, secret: 'no' }; }
    getUnmarkedFn() { return () => 1n; }
    getCallableFn() { return x => x * 10n; }
    getPassableFn() { return () => 99n; }
    acceptFn(fn) { return fn(); }
    acceptOpts(o) { return o; }
    acceptAny(x) { return x; }
    needsHit(h) { needsHitCalls++; return h.distance; }
    getBoxCtor() { return Box; }
    getOpaqueBytes() { return secretOpaqueBytes; }
    echoOpaque(x) { return x; }
    getReadOnlyBuf() { return new Uint8Array([1, 2, 3, 4]); }
    getUntaggedBuf() { return new Float32Array([5, 6, 7, 8]); }
    needsReadableBuf(b) { needsBufCalls++; return BigInt(b.byteLength); }
    throwSecret() { throw secretThrown; }
  }
  class Box {
    constructor(v = 0n) { this.v = v; }
  }
  class Derived extends Base {
    constructor(n = 5n) { super(n); }
  }
  class MidShadow extends Base {
    get label() { shadowHits++; return 'mid'; }
    baseAdd() { shadowHits++; return 0n; }
  }
  class OwnDataBase {}
  class OwnDataSub extends OwnDataBase {
    set trappedField(_) { shadowHits++; }
  }

  const derivedInst = new Derived(5n);
  const shadowedInst = new Derived(5n);
  Object.defineProperty(shadowedInst, 'label', {
    get() { shadowHits++; return 'shadow'; },
    set() { shadowHits++; },
  });
  Object.defineProperty(shadowedInst, 'baseAdd', {
    value() { shadowHits++; return -1n; },
  });
  const midShadowInst = new MidShadow(5n);
  const ownDataInst = new OwnDataSub();

  const singletonRoot = {
    name: 'root-singleton',
    count: 0n,
    ping(d) { return this.count + d; },
  };

  let reentryErrorSeen = 0;
  const attemptReentry = () => {
    const p = hostInstance.call(callbacks.get('run_closed_by_default'));
    p.then(() => {}, err => { if (err?.code === 'TITAN_BROWSER_REENTRY') reentryErrorSeen++; });
    // Trigger synchronous hostOp reentry check by throwing only if promise wasn't rejected synchronously
    throw Object.assign(new Error('reentry attempted'), { code: 'TITAN_BROWSER_REENTRY' });
  };
  class ReentrantTarget {
    get trapGet() { return attemptReentry(); }
    set trapSet(_v) { attemptReentry(); }
    static [Symbol.hasInstance]() { return attemptReentry(); }
    constructor() { attemptReentry(); }
  }
  const reentrantObj = Object.create(ReentrantTarget.prototype);
  const proxyReentrantObj = new Proxy({ x: 1n }, {
    getOwnPropertyDescriptor(target, prop) {
      if (!hostInstance) return Reflect.getOwnPropertyDescriptor(target, prop);
      return attemptReentry();
    },
  });

  const userAbortController = new AbortController();
  const liveEventController = new AbortController();
  const observeOnlyTarget = new EventTarget();
  const eventTarget = new EventTarget();

  // Detached ArrayBuffer TypedArray
  const detachBacking = new ArrayBuffer(8);
  const detachedTa = new Uint8Array(detachBacking);
  structuredClone(detachBacking, { transfer: [detachBacking] });
  const proxyTa = new Proxy(new Uint8Array(4), {});

  // Async API object
  let syncThrowSignal;
  class SpeciesReentrantPromise extends Promise {
    static get [Symbol.species]() {
      return function (exec) {
        exec(() => {}, () => {});
        return attemptReentry();
      };
    }
  }
  const asyncApi = {
    resolveVal(n) { return Promise.resolve(n * 2n); },
    rejectVal() { return Promise.reject(new Error('async boom')); },
    returnThenable() { return { then(ok) { queueMicrotask(() => ok(99n)); } }; },
    returnImmediate() { return 'plain-immediate'; },
    returnThrowingThen() { return { get then() { throw new Error('then-getter-boom'); } }; },
    makeAwaitablePromise() { return Promise.resolve(settledTargetObj); },
    makeFakeThenable() { return { then() { fakeThenCalled++; } }; },
    makeProtoPromise() { return Object.create(Promise.prototype); },
    makeSpeciesReentrantPromise() { return SpeciesReentrantPromise.resolve(1n); },
    withSignal(tag, opts) {
      if (tag === 'omitted' || tag === 'nil') {
        context.assert(opts !== null && typeof opts === 'object' && Object.getPrototypeOf(opts) === null,
          `signalArg ${tag} did not synthesize null-prototype bag`);
        context.assert(opts.signal instanceof AbortSignal && !opts.signal.aborted,
          `signalArg ${tag} missing AbortSignal`);
        return Promise.resolve(true);
      }
      if (tag === 'bag') {
        context.assert(opts.mode === 'fast' && opts.signal instanceof AbortSignal,
          'signalArg fresh bag did not receive injected signal');
        return Promise.resolve(true);
      }
      if (tag === 'preserved') {
        context.assert(opts.signal === userAbortController.signal,
          'signalArg did not preserve caller-supplied signal');
        return Promise.resolve(true);
      }
      return Promise.resolve(false);
    },
    hangAbortable(tag, opts) {
      const g = gate();
      pendingGates.set(tag, g);
      const sig = opts?.signal;
      if (sig) {
        abortSignals.set(tag, sig);
        sig.addEventListener('abort', () => { g.reject(new Error(`aborted:${tag}`)); }, { once: true });
      }
      return g.promise;
    },
    syncThrowWithSignal(_cb, opts) {
      syncThrowSignal = opts?.signal;
      throw new Error('sync-throw-after-signal');
    },
  };

  // The descriptor check reenters Titan *before* Reflect.apply has copied
  // the arguments. Sharing the outer array with a nested invoke changes
  // what outer() actually receives, even when both calls succeed.
  class FrameReceiver {
    outer(a, b) {
      if (a === -1n && b === 17n) throw new Error('outer failed');
      return a * 100n + b;
    }
    inner(a, b = 1n) {
      if (a === -1n) throw new Error('inner failed');
      return a + b;
    }
    consume(value) { return value.sentinel === 42; }
    special() { return typeof document === 'object' ? document.all : Symbol.for('reflection-result'); }
    isSpecial(value) { return value === this.special(); }
  }
  const frameReceiver = new Proxy(new FrameReceiver(), {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'outer') {
        context.assert(syncProbes.get('beforeOuter')() === true, 'nested invocation failed');
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });

  let reentryCheckPromises = [];
  const syncHost = {
    testSort(cmp) {
      const arr = [5n, 1n, 4n, 2n, 3n];
      arr.sort(cmp);
      return arr.join(',') === '1,2,3,4,5';
    },
    checkSameIdentity(a, b) { return a === b; },
    registerBoth(asyncCb, syncCb) { bothAsyncCb = asyncCb; bothSyncCb = syncCb; },
    callOnce(fn, ...args) { return fn(...args); },
    testSelfClose(fn) {
      const r = fn();
      context.assert(r === 777n, `self-close first call returned ${r}`);
      wasmObs.reset();
      expectSyncThrow(context, () => fn(), err => err.code === 'TITAN_BROWSER_HANDLE', 'post self-close sync call');
      context.assert(wasmObs.counts.callSync === 0 && wasmObs.counts.malloc === 0,
        `closed sync callback entered Wasm/malloc: ${JSON.stringify(wasmObs.counts)}`);
      return true;
    },
    storeSyncProbe(name, fn) { syncProbes.set(name, fn); },
    probeReentryDuringCallback() {
      reentryCheckPromises = [
        expectRejection(context, hostInstance.initialize(), 'REENTRY'),
        expectRejection(context, hostInstance.call(callbacks.get('run_closed_by_default')), 'REENTRY'),
        expectRejection(context, hostInstance.callTask(callbacks.get('run_closed_by_default'), []), 'REENTRY'),
        expectRejection(context, hostInstance.drain(), 'REENTRY'),
        expectRejection(context, hostInstance.run([]), 'REENTRY'),
        expectRejection(context, hostInstance.dispose(), 'REENTRY'),
      ];
      return true;
    },
  };

  // Split into two manifests to test [genReflection, customReflection] unioning + post-create mutation immunity
  const genReflection = {
    version: 1,
    brands: [
      { nominal: 'HitResult', get: ['distance'] },
      { ctor: Vec, get: ['x'], set: ['x'], invoke: ['sum'] },
      { ctor: FrameReceiver, invoke: ['outer', 'inner', 'consume', 'special', 'isSpecial'] },
      {
        ctor: Base,
        construct: true,
        instanceof: true,
        staticGet: ['DEFAULT_STEP'],
        staticSet: ['DEFAULT_STEP'],
        staticInvoke: ['staticDouble'],
        get: [
          'label', 'readOnlyVal', 'vec', 'shadowedVec',
          { name: 'opaqueVec', opaqueReturn: true },
        ],
        set: ['label'],
        invoke: [
          'baseAdd',
          { name: 'makeHit', resultBrand: 'HitResult' },
          'getUnmarkedFn',
          { name: 'getCallableFn', callableReturn: true },
          { name: 'getPassableFn', passableFnReturn: true },
          'acceptFn',
          'acceptOpts',
          'acceptAny',
          { name: 'needsHit', argBrands: { 0: 'HitResult' } },
          { name: 'getBoxCtor', returnCaps: ['construct'] },
          { name: 'getOpaqueBytes', opaqueReturn: true },
          { name: 'echoOpaque', opaqueReturn: true },
          { name: 'getReadOnlyBuf', returnCaps: ['bufferRead'] },
          'getUntaggedBuf',
          { name: 'needsReadableBuf', argCaps: { 0: ['bufferRead'] } },
          'throwSecret',
        ],
      },
      { ctor: Box, construct: true, instanceof: true },
      { ctor: Derived, construct: true, instanceof: true },
      { ctor: MidShadow },
      { ctor: OwnDataBase, set: [{ name: 'trappedField', createOwn: true }] },
      { target: singletonRoot, get: ['name', 'count'], set: ['count'], invoke: ['ping'] },
      { ctor: ReentrantTarget, construct: true, instanceof: true, get: ['trapGet'], set: ['trapSet'] },
      { target: proxyReentrantObj, get: ['x'] },
      {
        target: asyncApi,
        invoke: [
          { name: 'makeAwaitablePromise', returnCaps: ['await'] },
          { name: 'makeFakeThenable', returnCaps: ['await'] },
          { name: 'makeProtoPromise', returnCaps: ['await'] },
          { name: 'makeSpeciesReentrantPromise', returnCaps: ['await'] },
        ],
        invokeAsync: [
          'resolveVal',
          'rejectVal',
          'returnThenable',
          'returnImmediate',
          'returnThrowingThen',
          { name: 'withSignal', ownership: 'detachable', signalArg: 1, signalProp: 'signal' },
          { name: 'hangAbortable', ownership: 'detachable', signalArg: 1, signalProp: 'signal' },
          { name: 'syncThrowWithSignal', ownership: 'detachable', signalArg: 1, signalProp: 'signal' },
        ],
      },
      {
        target: syncHost,
        invoke: ['testSort', 'checkSameIdentity', 'registerBoth', 'callOnce', 'testSelfClose', 'storeSyncProbe', 'probeReentryDuringCallback'],
      },
      {
        target: diagHost,
        invoke: [
          'throwForeignSync', 'throwClosedSync', 'throwForeignAsync', 'throwOrdinaryError',
          { name: 'makeRejectForeignSyncPromise', returnCaps: ['await'] },
          { name: 'makeRejectClosedSyncPromise', returnCaps: ['await'] },
          { name: 'makeRejectForeignAsyncPromise', returnCaps: ['await'] },
          { name: 'makeRejectOrdinaryPromise', returnCaps: ['await'] },
        ],
        invokeAsync: ['rejectForeignSync', 'rejectClosedSync', 'rejectForeignAsync', 'rejectOrdinaryError'],
      },
    ],
    bindingCaps: {
      no_construct_ctor: { construct: false },
      observe_only_target: { caps: ['domObserve'] },
      event_target: { caps: ['domObserve', 'domPrevent', 'domExtract'] },
      detached_ta: { caps: ['bufferRead', 'bufferWrite'] },
      proxy_ta: { caps: ['bufferRead', 'bufferWrite'] },
      wasm_memory_ta: { caps: ['bufferRead', 'bufferWrite'] },
    },
    bindingPolicies: {
      inspect_opaque_error: { acceptsOpaque: true },
      inspect_opaque_bytes: { acceptsOpaque: true },
      inspect_diag_cause: { acceptsOpaque: true },
      branded_async_target: { argBrands: { 0: 'HitResult' } },
      '': { argBrands: { 0: 'HitResult' } },
    },
    bindingsAsync: {
      async_only_policy_target: { ownership: 'detachable', argBrands: { 0: 'HitResult' } },
    },
  };

  const customReflection = {
    version: 1,
    brands: [
      { ctor: Base, invoke: ['customMul'] },
    ],
  };

  let wasmMemoryTa;
  const instance = hostInstance = image.create({
    locateFile: image.locateFile,
    imports: wasmObs.imports,
    stdout(chunk) { stdout.push(chunk.slice()); },
    stderr(chunk) { stderr.push(chunk.slice()); },
    onNotificationError(event) { notificationErrors.push(event); },
    reflection: [genReflection, customReflection],
    bindings: {
      __titanTest(c) {
        controls = c;
        wasmMemoryTa = new Uint8Array(c.weakTargets()[1].deref(), 0, 16);
      },
      publish(name, cb) { callbacks.set(name, cb); },
      sample_obj: singletonRoot,
      derived_inst: derivedInst,
      frame_receiver: frameReceiver,
      base_ctor: Base,
      derived_ctor: Derived,
      no_construct_ctor: Box,
      mid_shadow_ctor: MidShadow,
      singleton_root: singletonRoot,
      prim_number: 42,
      shadowed_inst: shadowedInst,
      mid_shadow_inst: midShadowInst,
      own_data_inst: ownDataInst,
      reentrant_obj: reentrantObj,
      reentrant_ctor: ReentrantTarget,
      proxy_reentrant_obj: proxyReentrantObj,
      id_fn(x) { return x; },
      return_raw_fn() { return () => 123n; },
      inspect_opaque_error(err) { return err === secretThrown; },
      observe_only_target: observeOnlyTarget,
      event_target: eventTarget,
      aborted_signal: AbortSignal.abort('pre-aborted'),
      live_signal: liveEventController.signal,
      custom_proxy_listener() {
        const inner = {
          kind: 'listener',
          subscribe(emit) {
            queueMicrotask(() => emit(555n));
            return () => {};
          },
        };
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (typeof prop === 'symbol') customProxySymbolReads++;
            return Reflect.get(target, prop, receiver);
          },
        });
      },
      verify_safe_int(val) {
        return typeof val === 'number' && Number.isSafeInteger(val) && Math.abs(val) === 9007199254740991;
      },
      verify_options_bag(obj) {
        context.assert(Object.getPrototypeOf(obj) === null, 'options bag must have null prototype');
        context.assert(!('omittedOpt' in obj) && !('toString' in obj) && !('constructor' in obj),
          'omitted keys or Object.prototype properties leaked into options bag');
        context.assert(('explicitNull' in obj) && obj.explicitNull === null, 'explicit null missing');
        context.assert(obj.flag === false && obj.big === 0n && obj.safe === 0 && obj.flt === 1.25 &&
          obj.empty === '' && obj.presentOpt === true && obj.raw instanceof Uint8Array &&
          obj.raw.length === 3 && obj.raw[0] === 1 && obj.raw[2] === 3,
          'options bag scalar values corrupted');
        context.assert(Object.getPrototypeOf(obj.nested) === null &&
          obj.nested.tag === 'v1' && obj.nested.n === 42 && !('mutated' in obj.nested),
          'nested child options bag did not preserve immutable snapshot');
        return true;
      },
      verify_oom_bag(obj, recoveredKey, expectedLen) {
        context.assert(Object.getPrototypeOf(obj) === null, 'post-OOM bag must have null prototype');
        context.assert(obj.keep === 'yes', 'post-OOM bag lost keep');
        for (let i = 1; i <= 8; i++) {
          context.assert(obj[`seed_${i}`] === BigInt(i), `post-OOM bag lost seed_${i}`);
        }
        context.assert(obj[recoveredKey] === 'recovered', `post-OOM bag missing ${recoveredKey}`);
        context.assert(Object.keys(obj).length === Number(expectedLen),
          `post-OOM bag key count mismatch: ${Object.keys(obj).length} vs ${expectedLen}`);
        return true;
      },
      branded_async_target(h) { brandedAsyncCalls++; return Promise.resolve(h.distance); },
      async_only_policy_target(h) { asyncPolicyCalls++; return Promise.resolve(h.distance); },
      ''(h) { emptyNameCalls++; return h.distance; },
      inspect_opaque_bytes(v) { return v === secretOpaqueBytes; },
      diag_host: diagHost,
      inspect_diag_cause(kindTag, received) {
        if (kindTag === 'foreign_sync') {
          context.assert(received !== foreignSyncFn, 'W1-C3 leaked foreign sync wrapper to diagnostic inspector!');
          context.assert(received instanceof Error && received.code === 'TITAN_BROWSER_HANDLE',
            `W1-C3 expected local TITAN_BROWSER_HANDLE Error for foreign_sync, got ${received?.code ?? typeof received}`);
        } else if (kindTag === 'closed_sync') {
          context.assert(received !== bothSyncCb, 'W1-C3 leaked closed sync wrapper to diagnostic inspector!');
          context.assert(received instanceof Error && received.code === 'TITAN_BROWSER_HANDLE',
            `W1-C3 expected local TITAN_BROWSER_HANDLE Error for closed_sync, got ${received?.code ?? typeof received}`);
        } else if (kindTag === 'foreign_async') {
          context.assert(received !== foreignAsyncCb, 'W1-C3 leaked foreign async wrapper to diagnostic inspector!');
          context.assert(received instanceof Error && received.code === 'TITAN_BROWSER_HANDLE',
            `W1-C3 expected local TITAN_BROWSER_HANDLE Error for foreign_async, got ${received?.code ?? typeof received}`);
        } else if (kindTag === 'ordinary') {
          context.assert(received === ordinaryDiagError,
            'W1-C3 did not preserve exact === identity of ordinary thrown/rejected Error!');
        } else {
          context.assert(false, `unknown diag kindTag ${kindTag}`);
        }
        diagInspectorCalls++;
        return true;
      },
      fake_fetch_session: fakeFetchSession,
      fake_ws_socket: fakeWsSocket,
      fake_ws_frame: fakeWsFrame,
      save_w1_c6_kept(cb) { w1C6KeptCallable = cb; },
      return_foreign_sync() { return foreignSyncFn; },
      return_closed_sync() { return bothSyncCb; },
      is_typed_array(v) { return v instanceof Uint8Array; },
      check_blob_async_queue(blob, expected, mime) { blobQueue.push({ blob, expected, mime }); },
      verify_f32_bits(f32) {
        context.assert(f32 instanceof Float32Array && f32.length === 4, 'expected Float32Array(4)');
        const bits = new Uint32Array(f32.buffer, f32.byteOffset, 4);
        context.assert(f32[0] === 1.5, 'f32[0]');
        context.assert(bits[1] === 0x80000000, `f32[1] -0.0 bit pattern lost: 0x${bits[1].toString(16)}`);
        context.assert(Number.isNaN(f32[2]), 'f32[2] NaN lost');
        context.assert(f32[3] === -42.25, 'f32[3]');
        return true;
      },
      check_f32_neighbors(f32) {
        return f32 instanceof Float32Array &&
          f32[0] === 1 && f32[1] === 2 && f32[2] === 3 &&
          f32[3] === 100 && f32[4] === 101 && f32[5] === 6;
      },
      proxy_ta: proxyTa,
      detached_ta: detachedTa,
      get wasm_memory_ta() { return wasmMemoryTa; },
      has_image_data() { return typeof ImageData === 'function'; },
      verify_image_data(img1, img2) {
        const expected = [255, 0, 128, 255, 10, 20, 30, 40];
        return img1 instanceof ImageData && img2 instanceof ImageData &&
          img1.width === 2 && img1.height === 1 &&
          expected.every((v, i) => img1.data[i] === v && img2.data[i] === v);
      },
      record_mutated_blobs(b1, b2) { mutatedBlobs.push(b1, b2); },
      async_api: asyncApi,
      unconfigured_async_fn(n) { return Promise.resolve(n * 2n); },
      verify_settled_obj(obj) { return obj === settledTargetObj; },
      user_abort_signal: userAbortController.signal,
      sync_host: syncHost,
      // Bindings needed by independent.browser.titan (for create_cross_child)
      state_close_handle: Object.freeze({ child: 'handle' }),
      state_close_request() { return { kind: 'detachable', promise: new Promise(() => {}) }; },
      state_close_observe() {},
      independent_close() {},
    },
  });

  // Mutate original manifest arrays AFTER create() to prove immutable snapshot!
  genReflection.brands.length = 0;
  customReflection.brands.length = 0;

  try {
    await instance.initialize();
    wasmObs.attach();
    context.assert(controls !== undefined, 'manifested instance did not publish fixture controls');
    // Run pure Titan unit tests via titan.test
    const testRun = await instance.run([]);
    const outText = decode(join(stdout));
    context.assert(testRun.kind === 'returned' && testRun.status === 0,
      `pure Titan unit tests failed:\n${outText}${decode(join(stderr))}`);
    context.assert(outText.includes('[  PASSED  ] 3 tests.'),
      `expected 3 passing Titan unit tests, got:\n${outText}`);

    // §3.1 Reflection & capability provenance
    const pathWatch = controls.watchStateLedger();
    context.assert((await instance.call(callbacks.get('run_reflection_suite'))) === true,
      'run_reflection_suite failed');
    pathWatch.restore();
    await context.tick();
    context.assert(shadowHits === 0, `shadowed property/method was invoked ${shadowHits} times`);
    context.assert(hiddenAccessorHits === 0, `hidden accessor was invoked ${hiddenAccessorHits} times`);
    context.assert(needsHitCalls === 1 && needsBufCalls === 1,
      `rejected argPolicy calls reached JS (needsHit=${needsHitCalls}, needsBuf=${needsBufCalls})`);
    context.assert(reentryErrorSeen >= 5, `expected >= 5 TITAN_BROWSER_REENTRY observations, got ${reentryErrorSeen}`);
    context.assert(await instance.call(callbacks.get('run_nested_invokes')) === true,
      'nested synchronous reflection failed');
    syncProbes.delete('beforeOuter');
    if (context.engine === 'node') {
      // The Node runner uses --expose-gc. Keep this instance live and don't
      // make another invoke of the same arity before observing collection.
      let collected = false;
      const registry = new FinalizationRegistry(() => { collected = true; });
      const token = {};
      async function submit() {
        const object = {sentinel: 42};
        registry.register(object, 0, token);
        context.assert(await instance.call(callbacks.get('consume_argument'), object) === true,
          'the argument did not reach the reflected method');
      }
      await submit();
      for (let i = 0; i < 30 && !collected; ++i) {
        await context.tick();
        await context.gc();
        await context.tick();
      }
      registry.unregister(token);
      context.assert(collected, 'a completed reflected invoke retained its handle argument');
    }
    // Callback argument ingress attenuation
    context.assert((await instance.call(
      callbacks.get('check_callback_arg_attenuation'),
      derivedInst, () => 1n, new Float32Array([1, 2]), Promise.resolve(1n)
    )) === true, 'check_callback_arg_attenuation failed');

    // Cross-state & forged 'request' slot check
    await instance.call(callbacks.get('create_cross_child'));
    try {
      const snapStates = controls.snapshot().states;
      const parentToken = snapStates[0].token;
      const childToken = snapStates.find(s => s.token !== parentToken && !s.closed)?.token;
      context.assert(childToken !== undefined, 'cross-state child token not found');
      // Start a temporary open listener on parent to get a live 'request' slot on parent state
      await instance.call(callbacks.get('setup_non_dom_events'), 'coalesce');
      const parentLedger = controls.stateLedger(parentToken);
      const reqSlot = parentLedger.slots.find(s => s.kind === 'request');
      context.assert(reqSlot !== undefined, 'parent request slot missing');
      context.assert((await instance.call(
        callbacks.get('run_cross_state_and_forged'),
        BigInt(parentToken), BigInt(childToken),
        BigInt(reqSlot.slot), BigInt(reqSlot.generation)
      )) === true, 'run_cross_state_and_forged failed');
      await instance.call(callbacks.get('close_non_dom_events'));
    } finally {
      await instance.call(callbacks.get('close_cross_child'));
    }

    // §3.2 Options bags & lazy rollback
    const parentToken = controls.snapshot().states[0].token;
    const callablesBeforeOpts = controls.stateLedger(parentToken).callables.length;
    context.assert((await instance.call(callbacks.get('run_options_and_rollback'))) === true,
      'run_options_and_rollback failed');
    context.assert(controls.stateLedger(parentToken).callables.length === callablesBeforeOpts,
      'failed options bag call leaked provisional is_callable pin');

    // §3.3 Bulk Byte Transfer (Mode 1 + Mode 2 + W1-D3 + W1-D2 mutated accessors)
    context.assert((await instance.call(callbacks.get('run_bytes_mode1'))) === true, 'run_bytes_mode1 failed');
    context.assert((await instance.call(callbacks.get('run_bytes_mode2_and_owned'))) === true,
      'run_bytes_mode2_and_owned failed');
    for (const item of blobQueue) {
      context.assert(item.blob instanceof Blob && item.blob.type === item.mime,
        `blob mime mismatch: ${item.blob?.type} vs ${item.mime}`);
      const got = decode(new Uint8Array(await item.blob.arrayBuffer()));
      context.assert(got === item.expected, `blob content mismatch: ${got} vs ${item.expected}`);
    }

    // W1-D2 mutated-accessor negative test (zero traps on Wasm-backed views!)
    const traps = [];
    const origCall = Function.prototype.call;
    const origDecode = TextDecoder.prototype.decode;
    const origArrIter = Array.prototype[Symbol.iterator];
    const origSubarray = Uint8Array.prototype.subarray;
    const taProto = Object.getPrototypeOf(Uint8Array.prototype);
    const origBufDesc = Object.getOwnPropertyDescriptor(taProto, 'buffer');
    const origOffDesc = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
    const origLenDesc = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
    const origImgDesc = typeof ImageData === 'function' ? Object.getOwnPropertyDescriptor(ImageData.prototype, 'data') : undefined;
    const guardedFns = new Set([taProto.set, origBufDesc.get, origOffDesc.get, origLenDesc.get, origDecode,
      ...(origImgDesc ? [origImgDesc.get] : [])]);
    const dvMethods = ['getUint8', 'getInt32', 'getUint32', 'getBigInt64', 'getFloat64',
      'setUint8', 'setInt32', 'setUint32', 'setBigInt64', 'setFloat64'];
    const origDv = {};
    for (const m of dvMethods) origDv[m] = DataView.prototype[m];
    const reflectApply = Reflect.apply;
    const origSetHas = Set.prototype.has;
    const origArrPush = Array.prototype.push;
    const wasmMemBuf = controls.weakTargets()[1]?.deref();
    const isWasmView = v => {
      if (!wasmMemBuf) return false;
      try { return reflectApply(origBufDesc.get, v, []) === wasmMemBuf; }
      catch { return false; }
    };
    try {
      Function.prototype.call = function (thisArg) {
        if (reflectApply(origSetHas, guardedFns, [this])) reflectApply(origArrPush, traps, ['Function.prototype.call']);
        const rest = new Array(arguments.length > 0 ? arguments.length - 1 : 0);
        for (let i = 1; i < arguments.length; i++) rest[i - 1] = arguments[i];
        return reflectApply(this, thisArg, rest);
      };
      Object.defineProperty(Object.prototype, 'endings', {
        configurable: true,
        get() { reflectApply(origArrPush, traps, ['Object.prototype.endings']); return 'native'; },
      });
      Object.defineProperty(Object.prototype, 'type', {
        configurable: true,
        get() { reflectApply(origArrPush, traps, ['Object.prototype.type']); return 'bad/type'; },
      });
      Object.defineProperty(taProto, 'buffer', {
        configurable: true,
        get() {
          const buf = reflectApply(origBufDesc.get, this, []);
          if (buf === wasmMemBuf) reflectApply(origArrPush, traps, ['TA.buffer(wasm)']);
          return buf;
        },
      });
      Object.defineProperty(taProto, 'byteOffset', {
        configurable: true,
        get() {
          if (isWasmView(this)) reflectApply(origArrPush, traps, ['TA.byteOffset(wasm)']);
          return reflectApply(origOffDesc.get, this, []);
        },
      });
      Object.defineProperty(taProto, 'byteLength', {
        configurable: true,
        get() {
          if (isWasmView(this)) reflectApply(origArrPush, traps, ['TA.byteLength(wasm)']);
          return reflectApply(origLenDesc.get, this, []);
        },
      });
      TextDecoder.prototype.decode = function () {
        reflectApply(origArrPush, traps, ['TextDecoder.decode']);
        return reflectApply(origDecode, this, arguments);
      };
      Array.prototype[Symbol.iterator] = function () {
        for (let i = 0; i < this.length; i++) {
          if (isWasmView(this[i])) reflectApply(origArrPush, traps, ['Array.iterator(wasm)']);
        }
        return reflectApply(origArrIter, this, []);
      };
      Uint8Array.prototype.subarray = function () {
        reflectApply(origArrPush, traps, ['TA.subarray']);
        return reflectApply(origSubarray, this, arguments);
      };
      if (origImgDesc) {
        Object.defineProperty(ImageData.prototype, 'data', {
          configurable: true,
          get() { reflectApply(origArrPush, traps, ['ImageData.data']); return reflectApply(origImgDesc.get, this, []); },
        });
      }
      Object.defineProperty(Object.prototype, 'get', {
        __proto__: null,
        configurable: true,
        value() { reflectApply(origArrPush, traps, ['Object.prototype.get']); return 0; },
      });
      for (const m of dvMethods) {
        const orig = origDv[m];
        DataView.prototype[m] = function (...a) {
          reflectApply(origArrPush, traps, [`DataView.${m}`]);
          return reflectApply(orig, this, a);
        };
      }
      context.assert((await instance.call(callbacks.get('run_bytes_under_mutated_accessors'))) === true,
        'run_bytes_under_mutated_accessors failed');
    } finally {
      for (const m of dvMethods) DataView.prototype[m] = origDv[m];
      delete Object.prototype.get;
      Function.prototype.call = origCall;
      TextDecoder.prototype.decode = origDecode;
      Array.prototype[Symbol.iterator] = origArrIter;
      Uint8Array.prototype.subarray = origSubarray;
      delete Object.prototype.endings;
      delete Object.prototype.type;
      Object.defineProperty(taProto, 'buffer', origBufDesc);
      Object.defineProperty(taProto, 'byteOffset', origOffDesc);
      Object.defineProperty(taProto, 'byteLength', origLenDesc);
      if (origImgDesc) Object.defineProperty(ImageData.prototype, 'data', origImgDesc);
    }
    context.assert(traps.length === 0,
      `mutated prototype traps fired during Mode 1/2 byte ops: ${JSON.stringify(traps)}`);
    // W1-C5: Also verify importResponse JS_ERROR + thrown-handle path fires 0 DataView.prototype.{get*,set*} traps!
    const dvErrorTraps = [];
    try {
      for (const m of dvMethods) {
        const orig = origDv[m];
        DataView.prototype[m] = function (...a) {
          reflectApply(origArrPush, dvErrorTraps, [`DataView.${m}`]);
          return reflectApply(orig, this, a);
        };
      }
      context.assert((await instance.call(callbacks.get('run_dataview_error_under_hooks'))) === true,
        'run_dataview_error_under_hooks failed');
    } finally {
      for (const m of dvMethods) DataView.prototype[m] = origDv[m];
    }
    context.assert(dvErrorTraps.length === 0,
      `W1-C5 DataView traps fired during error response path: ${JSON.stringify(dvErrorTraps)}`);
    context.assert(mutatedBlobs.length === 2, 'mutated accessor blobs missing');
    context.assert(decode(new Uint8Array(await mutatedBlobs[0].arrayBuffer())) === 'mutated-accessor-test-bytes!',
      'mutated blob 1 bytes mismatch');
    context.assert(decode(new Uint8Array(await mutatedBlobs[1].arrayBuffer())) === 'ABCD',
      'mutated blob 2 bytes mismatch');

    // §3.4 Auto Promise<T> suite (via callTask)
    const notifBeforePromise = notificationErrors.length;
    context.assert((await instance.callTask(callbacks.get('run_promise_suite'), [])) === true,
      'run_promise_suite failed');
    context.assert(fakeThenCalled === 0, 'await_promise invoked fake .then');
    context.assert(abortSignals.get('cancel-me')?.aborted === true, 'Task:cancel did not abort AbortSignal');
    context.assert(syncThrowSignal?.aborted === true, 'sync throw in invoke_async did not abort AbortSignal');
    context.assert(notificationErrors.length === notifBeforePromise + 1,
      'raising one-shot completion did not report to onNotificationError');

    // UNDELIVERED drops one-shot RequestHolds!
    const callablesBeforeUndel = controls.stateLedger(parentToken).callables.length;
    await instance.call(callbacks.get('start_undelivered_async'));
    await context.tick();
    const restoreAlloc = controls.failNextAllocations(1);
    try {
      await instance.drain();
    } finally {
      restoreAlloc();
    }
    context.assert(controls.stateLedger(parentToken).requests === 0 &&
      controls.stateLedger(parentToken).callables.length === callablesBeforeUndel,
      'UNDELIVERED one-shot Promise request leaked RequestHolds');

    // §3.5A Restricted Non-Yielding Sync Callbacks
    context.assert((await instance.call(callbacks.get('run_sync_callback_suite'))) === true,
      'run_sync_callback_suite failed');
    // Closing sc1 left is_callable(shared_fn) alive while sc1 JS wrapper throws HANDLE with 0 Wasm entry!
    context.assert((await instance.call(bothAsyncCb, 7n)) === 17n,
      'closing BrowserSyncCallback broke shared is_callable wrapper');
    wasmObs.reset();
    expectSyncThrow(context, () => bothSyncCb(7n), err => err.code === 'TITAN_BROWSER_HANDLE',
      'closed BrowserSyncCallback threw wrong error');
    context.assert(wasmObs.counts.callSync === 0 && wasmObs.counts.malloc === 0,
      `closed BrowserSyncCallback entered Wasm/malloc: ${JSON.stringify(wasmObs.counts)}`);
    bothAsyncCb.release();

    // callbackDepth > 0 rejects initialize, call, callTask, drain, run, dispose without poisoning or setting closing!
    context.assert(syncProbes.get('reentry')() === true, 'reentry probe callback returned false');
    await Promise.all(reentryCheckPromises);
    // Sync callback returning fresh/exposed CallableView (positive)
    const freshRet = syncProbes.get('fresh_callable_ret')();
    context.assert((await instance.call(freshRet)) === 55n, 'fresh callable returned from sync callback failed');
    freshRet.release();
    const exposedRet = syncProbes.get('exposed_callable_ret')();
    context.assert((await instance.call(exposedRet, 2n)) === 12n, 'exposed callable returned from sync callback failed');
    // W1-C9: Failed-return decode rollback — unexposed fresh callable rolled back (releaseCallable == 1, 0 leaked pins),
    // while already-exposed callable is NOT released (releaseCallable == 0, still callable)!
    const callablesBeforeFailFresh = controls.stateLedger(parentToken).callables.length;
    wasmObs.reset();
    wasmObs.failNextCallableRecordAt(new Error('sim-decode-fail-fresh'));
    expectSyncThrow(context, () => syncProbes.get('fresh_callable_ret')(),
      err => err.message === 'sim-decode-fail-fresh', 'failed fresh callable return decode');
    context.assert(wasmObs.counts.releaseCallable === 1 &&
      controls.stateLedger(parentToken).callables.length === callablesBeforeFailFresh,
      `unexposed sync callable return rollback failed: release=${wasmObs.counts.releaseCallable}`);
    wasmObs.reset();
    wasmObs.failNextCallableRecordAt(new Error('sim-decode-fail-exposed'));
    expectSyncThrow(context, () => syncProbes.get('exposed_callable_ret')(),
      err => err.message === 'sim-decode-fail-exposed', 'failed exposed callable return decode');
    context.assert(wasmObs.counts.releaseCallable === 0,
      `already-exposed sync callable was unexpectedly released: ${wasmObs.counts.releaseCallable}`);
    context.assert((await instance.call(exposedRet, 3n)) === 13n,
      'already-exposed callable broken after failed return decode');
    exposedRet.release();

    // Close probes & verify post-close throws HANDLE with ZERO raw Wasm/malloc entry
    await instance.call(callbacks.get('close_sync_probes'));
    wasmObs.reset();
    expectSyncThrow(context, () => syncProbes.get('reentry')(), err => err.code === 'TITAN_BROWSER_HANDLE',
      'closed sync probe threw wrong error');
    context.assert(wasmObs.counts.callSync === 0 && wasmObs.counts.malloc === 0,
      `closed sync probe entered Wasm/malloc: ${JSON.stringify(wasmObs.counts)}`);
    // §3.5B Non-DOM EventTarget coalescing, causal barriers, wheel accumulate, overflow freeze, abort
    // 1. Pre-aborted signal attaches 0 listeners and drops RequestHolds synchronously
    const reqsBeforePreAbort = controls.stateLedger(parentToken).requests;
    const callablesBeforePreAbort = controls.stateLedger(parentToken).callables.length;
    await instance.call(callbacks.get('setup_non_dom_events'), 'pre_aborted');
    context.assert(controls.stateLedger(parentToken).requests === reqsBeforePreAbort &&
      controls.stateLedger(parentToken).callables.length === callablesBeforePreAbort,
      'pre-aborted listen_dom_events retained request or RequestHolds');

    // 2. Barrier-aware coalescing + wheel accumulate & deltaMode change
    await instance.call(callbacks.get('setup_non_dom_events'), 'coalesce');
    for (let i = 1; i <= 50; i++) {
      const ev = new Event('pointermove');
      Object.defineProperty(ev, 'clientX', { value: i });
      eventTarget.dispatchEvent(ev);
    }
    const kd = new Event('keydown');
    Object.defineProperty(kd, 'code', { value: 'KeyA' });
    eventTarget.dispatchEvent(kd);
    for (let i = 100; i <= 120; i++) {
      const ev = new Event('pointermove');
      Object.defineProperty(ev, 'clientX', { value: i });
      eventTarget.dispatchEvent(ev);
    }
    for (let i = 0; i < 10; i++) {
      const w = new Event('wheel');
      Object.defineProperties(w, { deltaX: { value: 1 }, deltaY: { value: 2 }, deltaZ: { value: 0 }, deltaMode: { value: 0 } });
      eventTarget.dispatchEvent(w);
    }
    const wLine = new Event('wheel');
    Object.defineProperties(wLine, { deltaX: { value: 5 }, deltaY: { value: 6 }, deltaZ: { value: 0 }, deltaMode: { value: 1 } });
    eventTarget.dispatchEvent(wLine);
    await instance.drain();
    const coalResult = await instance.call(callbacks.get('read_non_dom_events'));
    context.assert(coalResult === 'move:50|key:KeyA|move:120|wheel:10,20,m=0,c=10|wheel:5,6,m=1,c=1##',
      `barrier-aware coalescing mismatch: ${coalResult}`);
    await instance.call(callbacks.get('close_non_dom_events'));

    // 3. Discrete queue ceiling (maxQueue=4, 6 events -> first 4 + ONE overflow limit=4, dropped=2, then recovers)
    await instance.call(callbacks.get('setup_non_dom_events'), 'overflow');
    for (let i = 1; i <= 6; i++) {
      const ev = new Event('keydown');
      Object.defineProperty(ev, 'code', { value: `K${i}` });
      eventTarget.dispatchEvent(ev);
    }
    await instance.drain();
    const ovResult = await instance.call(callbacks.get('read_non_dom_events'));
    const [ovEvents, ovErrs] = ovResult.split('##');
    context.assert(ovEvents === 'key:K1|key:K2|key:K3|key:K4', `overflow events mismatch: ${ovEvents}`);
    context.assert(ovErrs.includes('limit=4') && ovErrs.includes('dropped=2') && !ovErrs.startsWith('TERM:'),
      `overflow notification mismatch: ${ovErrs}`);
    // Recovery after drain
    const evAfter = new Event('keydown');
    Object.defineProperty(evAfter, 'code', { value: 'K7' });
    eventTarget.dispatchEvent(evAfter);
    await instance.drain();
    context.assert((await instance.call(callbacks.get('read_non_dom_events'))).includes('key:K7'),
      'discrete queue did not recover after drain');
    await instance.call(callbacks.get('close_non_dom_events'));

    // 4. In-flight AbortSignal suppresses pending queued events, ends wake source, delivers terminal abort
    await instance.call(callbacks.get('setup_non_dom_events'), 'in_flight_abort');
    const queuedEv = new Event('keydown');
    Object.defineProperty(queuedEv, 'code', { value: 'Suppressed' });
    eventTarget.dispatchEvent(queuedEv);
    liveEventController.abort('stop-now');
    await instance.drain();
    const abResult = await instance.call(callbacks.get('read_non_dom_events'));
    const [abEvents, abErrs] = abResult.split('##');
    context.assert(abEvents === '', `in-flight abort failed to suppress pending event: ${abEvents}`);
    context.assert(abErrs.startsWith('TERM:'), `in-flight abort did not deliver terminal abort: ${abErrs}`);
    context.assert(controls.stateLedger(parentToken).requests === 0,
      'in-flight abort did not retire request immediately');
    await instance.call(callbacks.get('close_non_dom_events'));

    // 5. Custom Proxy-backed user listener receives ONLY ordinary subscribe(emit)
    context.assert((await instance.callTask(callbacks.get('test_custom_proxy_listener'), [])) === true,
      'custom proxy listener failed');
    context.assert(customProxySymbolReads === 0,
      `custom proxy listener form had ${customProxySymbolReads} symbol property reads`);

    // §3.6 HandleScope full integration (Task cancel, abandon, factory-close, nested headroom)
    const ledgerBeforeScope = controls.stateLedger(parentToken);
    context.assert((await instance.callTask(callbacks.get('run_handle_scope_suite'), [])) === true,
      'run_handle_scope_suite failed');
    const ledgerAfterScope = controls.stateLedger(parentToken);
    context.assert(ledgerAfterScope.requests === ledgerBeforeScope.requests &&
      ledgerAfterScope.callables.length === ledgerBeforeScope.callables.length,
      `HandleScope leaked requests/callables: before=${JSON.stringify(ledgerBeforeScope)} after=${JSON.stringify(ledgerAfterScope)}`);

    // Focused R1 Regressions: W1-C1, W1-C2, W1-C4
    context.assert((await instance.callTask(callbacks.get('run_w1_c1_c2_c4_regressions'), [])) === true,
      'run_w1_c1_c2_c4_regressions failed');
    context.assert(brandedAsyncCalls === 1 && asyncPolicyCalls === 0 && emptyNameCalls === 1,
      `W1-C1 denied binding policy reached host (branded=${brandedAsyncCalls}, asyncOnly=${asyncPolicyCalls}, empty=${emptyNameCalls})`);
    context.assert(fakeFetchHits === 0 && fakeWsHits === 0,
      `W1-C4 foreign SDK receiver reached host method (fetch=${fakeFetchHits}, ws=${fakeWsHits})`);
    // W1-C2: Async callback returning non-passable fn or opaque handle rejected with CAPABILITY
    await expectRejection(context, instance.call(callbacks.get('return_nonpassable_fn_handle')), 'CAPABILITY');
    await expectRejection(context, instance.call(callbacks.get('return_opaque_handle')), 'CAPABILITY');
    await instance.call(callbacks.get('close_w1_c2_temps'));

    // W1-C6: Denied shadowed direct & path hostOp with fresh is_callable leaves 0 leaked pins
    const callablesBeforeC6 = controls.stateLedger(parentToken).callables.length;
    context.assert((await instance.call(callbacks.get('run_w1_c6_shadowed_callable_rollback'))) === true,
      'run_w1_c6_shadowed_callable_rollback failed');
    context.assert(w1C6KeptCallable !== null, 'W1-C6 kept callable not saved');
    context.assert(controls.stateLedger(parentToken).callables.length === callablesBeforeC6 + 1,
      `W1-C6 denied shadowed hostOp leaked fresh callable pins: before=${callablesBeforeC6} after=${controls.stateLedger(parentToken).callables.length}`);
    context.assert((await instance.call(w1C6KeptCallable)) === 99n, 'W1-C6 already-exposed callable invalidated');
    w1C6KeptCallable.release();
    context.assert(controls.stateLedger(parentToken).callables.length === callablesBeforeC6,
      'W1-C6 release did not return to baseline pin count');
    context.assert(shadowHits === 0, `W1-C6 shadowed property/method was invoked ${shadowHits} times`);

    // W1-C3: Foreign-instance & closed sync wrapper rejected on EVERY JS->Titan ingress
    const foreignCallbacks = new Map();
    let foreignControls;
    const foreignSyncHost = {
      testSort(cmp) { const a = [2n, 1n]; a.sort(cmp); return a[0] === 1n; },
      checkSameIdentity(a, b) { return a === b; },
      registerBoth() {},
      callOnce(fn, ...args) { return fn(...args); },
      testSelfClose(fn) { return fn() === 777n; },
      storeSyncProbe(name, fn) { if (name === 'reentry') foreignSyncFn = fn; },
      probeReentryDuringCallback() { return true; },
    };
    class ForeignMiniDerived { baseAdd(x) { return x + 5n; } }
    const foreignInst = image.create({
      locateFile: image.locateFile,
      imports: context.imports,
      reflection: {
        version: 1,
        brands: [
          { ctor: ForeignMiniDerived, invoke: ['baseAdd'] },
          { target: foreignSyncHost, invoke: ['testSort', 'checkSameIdentity', 'registerBoth', 'callOnce', 'testSelfClose', 'storeSyncProbe', 'probeReentryDuringCallback'] },
        ],
      },
      bindings: {
        __titanTest() {},
        publish(name, cb) { foreignCallbacks.set(name, cb); },
        sync_host: foreignSyncHost,
        derived_inst: new ForeignMiniDerived(),
      },
    });
    try {
      await foreignInst.initialize();
      await foreignInst.call(foreignCallbacks.get('run_sync_callback_suite'));
      foreignAsyncCb = foreignCallbacks.get('noop_cb');
      context.assert(typeof foreignSyncFn === 'function', 'failed to mint foreignSyncFn');
      context.assert(foreignAsyncCb !== undefined, 'failed to mint foreignAsyncCb');
      // Foreign live sync wrapper rejected as JS->Titan call argument
      await expectRejection(context, instance.call(callbacks.get('noop_cb'), foreignSyncFn), 'HANDLE');
      // Closed same-instance sync wrapper (bothSyncCb) rejected as JS->Titan call argument
      await expectRejection(context, instance.call(callbacks.get('noop_cb'), bothSyncCb), 'HANDLE');
      // Binding return ingress + sync throw + invoke_async/await_promise rejection diagnostic tests (W1-C3)
      context.assert((await instance.callTask(callbacks.get('run_w1_c3_sync_ingress'), [])) === true,
        'run_w1_c3_sync_ingress failed');
      context.assert(diagInspectorCalls === 12,
        `W1-C3 expected 12 diagnostic inspections (4 sync + 4 invoke_async + 4 await_promise), saw ${diagInspectorCalls}`);
      context.assert(controls.stateLedger(parentToken).requests === 0,
        'W1-C3 async diagnostic rejection leaked pending request');
    } finally {
      foreignSyncFn = null;
      foreignAsyncCb = null;
      await foreignInst.dispose();
    }
  } finally {
    await instance.dispose();
  }
}

// ============================================================================
// Phase 4: Separate dispose() & poison instances (§3.4 + §3.5A)
// ============================================================================

// Prepared in a separate async function so WebKit/JSC pops inst, controls,
// detachSignal, and lateReject off the stack frame before waitCollected().
async function prepareDetachableDispose(context, image) {
  let lateReject;
  let detachSignal;
  const callbacks = new Map();
  let controls;
  const api = {
    pendingDetachable(opts) {
      detachSignal = opts?.signal;
      return new Promise((_, reject) => { lateReject = reject; });
    },
  };
  const inst = image.create({
    locateFile: image.locateFile,
    imports: context.imports,
    reflection: {
      version: 1,
      brands: [{ target: api, invokeAsync: [{ name: 'pendingDetachable', ownership: 'detachable', signalArg: 0 }] }],
    },
    bindings: {
      __titanTest(c) { controls = c; },
      publish(name, cb) { callbacks.set(name, cb); },
      async_api: api,
    },
  });
  await inst.initialize();
  const weakRefs = [...controls.weakTargets(), new WeakRef(inst)];
  await inst.call(callbacks.get('start_pending_async'), 'pendingDetachable');
  await inst.dispose();
  context.assert(detachSignal?.aborted === true, 'dispose did not abort detachable AbortSignal');
  // Late rejection after dispose must NOT cause unhandledrejection!
  lateReject(new Error('late-detachable-rejection'));
  await context.tick();
  callbacks.clear();
  return weakRefs;
}

async function runDisposeAndPoisonSuites(context, image) {
  // 4A. Detachable pending Promise detaches immediately on dispose(), zero unhandledrejection, collects cleanly
  const weakRefs = await prepareDetachableDispose(context, image);
  await waitCollected(context, weakRefs, 'detachable-promise-dispose');
  // 4B. Explicit retained Promise holds dispose() until settled!
  {
    const callbacks = new Map();
    const retainedGate = gate();
    let retainedSignal;
    const api = {
      pendingRetained(opts) {
        retainedSignal = opts?.signal;
        return retainedGate.promise;
      },
    };
    const inst = image.create({
      locateFile: image.locateFile,
      imports: context.imports,
      reflection: {
        version: 1,
        brands: [{ target: api, invokeAsync: [{ name: 'pendingRetained', ownership: 'retained', signalArg: 0 }] }],
      },
      bindings: {
        __titanTest() {},
        publish(name, cb) { callbacks.set(name, cb); },
        async_api: api,
      },
    });
    await inst.initialize();
    await inst.call(callbacks.get('start_pending_async'), 'pendingRetained');
    let disposed = false;
    const disposing = inst.dispose().then(() => { disposed = true; });
    await context.tick();
    await context.tick();
    context.assert(retainedSignal?.aborted === true && !disposed,
      'retained Promise did not hold dispose() until settled');
    retainedGate.resolve(1n);
    await disposing;
    context.assert(disposed, 'retained Promise dispose did not resolve after settlement');
  }

  // 4C. Reentrant dispose() during starting state replays cancellation in Step 4!
  {
    const callbacks = new Map();
    let startingSignal;
    let disposePromise;
    let inst;
    const api = {
      startingDispose(opts) {
        startingSignal = opts?.signal;
        disposePromise = inst.dispose();
        return new Promise(() => {});
      },
    };
    inst = image.create({
      locateFile: image.locateFile,
      imports: context.imports,
      reflection: {
        version: 1,
        brands: [{ target: api, invokeAsync: [{ name: 'startingDispose', ownership: 'detachable', signalArg: 0 }] }],
      },
      bindings: {
        __titanTest() {},
        publish(name, cb) { callbacks.set(name, cb); },
        async_api: api,
      },
    });
    await inst.initialize();
    await expectRejection(context, inst.call(callbacks.get('start_pending_async'), 'startingDispose'), 'DISPOSED');
    await disposePromise;
    context.assert(startingSignal?.aborted === true, 'starting-state reentrant dispose did not replay abort');
  }

  // 4D. W1-C7: Retained Promise rejecting with throwing message/toString settles & retires in finally so dispose() terminates!
  {
    const callbacks = new Map();
    let controls;
    const retainedGate = gate();
    const notifErrs = [];
    const api = {
      pendingRetained() { return retainedGate.promise; },
    };
    const inst = image.create({
      locateFile: image.locateFile,
      imports: context.imports,
      onNotificationError(ev) { notifErrs.push(ev); },
      reflection: {
        version: 1,
        brands: [{ target: api, invokeAsync: [{ name: 'pendingRetained', ownership: 'retained' }] }],
      },
      bindings: {
        __titanTest(c) { controls = c; },
        publish(name, cb) { callbacks.set(name, cb); },
        async_api: api,
      },
    });
    try {
      await inst.initialize();
      await inst.call(callbacks.get('start_pending_async'), 'pendingRetained');
      const throwingReason = {
        get message() { throw new Error('throwing-message-getter'); },
        toString() { throw new Error('throwing-toString'); },
      };
      retainedGate.reject(throwingReason);
      await context.tick();
      await context.tick();
      await inst.dispose();
      context.assert(controls.snapshot().requests === 0,
        'W1-C7 retained request was not retired after pre-delivery formatting failure');
    } finally {
      await inst.dispose().catch(() => {});
    }
  }
}

// Clean standalone post-dispose / post-poison check using a minimal reflection manifest (W1-C8 + W1-C9)
async function runSyncPostDisposeAndPoison(context, image) {
  for (const mode of ['dispose', 'poison']) {
    const callbacks = new Map();
    const wasmObs = createExportObserver(context.imports);
    let controls;
    let savedSyncFn;
    let observedFailure;
    class MiniDerived { baseAdd(x) { return x + 5n; } }
    const syncHost = {
      testSort(cmp) { const a = [2n, 1n]; a.sort(cmp); return a[0] === 1n; },
      checkSameIdentity(a, b) { return a === b; },
      registerBoth() {},
      callOnce(fn, ...args) { return fn(...args); },
      testSelfClose(fn) { return fn() === 777n; },
      storeSyncProbe(name, fn) { if (name === 'reentry') savedSyncFn = fn; },
      probeReentryDuringCallback() { return true; },
    };
    const inst = image.create({
      locateFile: image.locateFile,
      imports: wasmObs.imports,
      onEngineFailure(ev) { observedFailure = ev; },
      reflection: {
        version: 1,
        brands: [
          { ctor: MiniDerived, invoke: ['baseAdd'] },
          { target: syncHost, invoke: ['testSort', 'checkSameIdentity', 'registerBoth', 'callOnce', 'testSelfClose', 'storeSyncProbe', 'probeReentryDuringCallback'] },
        ],
      },
      bindings: {
        __titanTest(c) { controls = c; },
        publish(name, cb) { callbacks.set(name, cb); },
        sync_host: syncHost,
        derived_inst: new MiniDerived(),
      },
    });
    try {
      await inst.initialize();
      wasmObs.attach();
      await inst.call(callbacks.get('run_sync_callback_suite'));
      context.assert(typeof savedSyncFn === 'function', `savedSyncFn missing for ${mode}`);
      if (mode === 'dispose') {
        await inst.dispose();
        wasmObs.reset();
        expectSyncThrow(context, () => savedSyncFn(),
          err => err.code === 'TITAN_BROWSER_HANDLE' || err.code === 'TITAN_BROWSER_DISPOSED',
          'post-dispose sync callback');
        context.assert(wasmObs.counts.callSync === 0 && wasmObs.counts.malloc === 0,
          `post-dispose sync callback entered Wasm/malloc: ${JSON.stringify(wasmObs.counts)}`);
      } else {
        // W1-C8: controls.refuseNextRelease() intentionally returns release(0,0,0) and leaves instance HEALTHY!
        controls.refuseNextRelease();
        callbacks.get('run_closed_by_default').release();
        await inst.drain();
        context.assert(observedFailure === undefined,
          `refuseNextRelease unexpectedly poisoned instance: ${JSON.stringify(observedFailure)}`);
        context.assert(savedSyncFn() === true, 'sync callback broke after nonfatal refuseNextRelease');

        // Deliberate test-owned protocol fault with recorded terminal reason (stays local in observeImage).
        wasmObs.failNextReleaseWithThrow(new Error('test-owned protocol fault'));
        callbacks.get('run_legacy_unmanifested').release();
        context.assert(observedFailure?.kind === 'protocol' &&
          observedFailure.cause?.code === 'TITAN_BROWSER_PROTOCOL',
          `expected recorded protocol poison, got ${JSON.stringify(observedFailure)}`);
        await expectRejection(context, inst.drain(), 'PROTOCOL');
        wasmObs.reset();
        expectSyncThrow(context, () => savedSyncFn(),
          err => err.code === 'TITAN_BROWSER_PROTOCOL',
          'post-poison sync callback');
        context.assert(wasmObs.counts.callSync === 0 && wasmObs.counts.malloc === 0,
          `post-poison sync callback entered Wasm/malloc: ${JSON.stringify(wasmObs.counts)}`);
      }
    } finally {
      await inst.dispose().catch(() => {});
    }
  }
}

// ============================================================================
// Phase 5: WebGL Mode 2 (Chromium)
// ============================================================================

async function runWebGLSuite(context, image) {
  if (typeof document !== 'object') {
    return { webglChecked: false, webgl2: false, webgl2F32Tex: false };
  }
  const c1 = document.createElement('canvas');
  const c2 = document.createElement('canvas');
  const c3 = document.createElement('canvas');
  c1.width = c2.width = c3.width = 4;
  c1.height = c2.height = c3.height = 4;
  const gl = c1.getContext('webgl2') || c1.getContext('webgl');
  const unauthGl = c2.getContext('webgl2') || c2.getContext('webgl');
  const wrappedGl = c3.getContext('webgl2') || c3.getContext('webgl');
  if (!gl || !unauthGl || !wrappedGl) {
    context.assert(context.engine !== 'chromium', 'Chromium lane must provide WebGL2 contexts');
    return { webglChecked: false, webgl2: false, webgl2F32Tex: false };
  }

  const isGL2 = typeof WebGL2RenderingContext === 'function' && gl instanceof WebGL2RenderingContext;
  if (context.engine === 'chromium') {
    context.assert(isGL2, 'Chromium lane must provide WebGL2RenderingContext');
  }
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, 64, gl.DYNAMIC_DRAW);
  const texU8 = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texU8);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

  // W1-C9: Properly sized WebGL2 RGBA32F texture for float texSubImage2D!
  let texF32 = null;
  let hasF32Tex = false;
  let f32Uploaded = false;
  if (isGL2) {
    texF32 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texF32);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2, 2, 0, gl.RGBA, gl.FLOAT, null);
    hasF32Tex = gl.getError() === gl.NO_ERROR;
    gl.bindTexture(gl.TEXTURE_2D, texU8);
  }
  if (context.engine === 'chromium') {
    context.assert(hasF32Tex, 'Chromium WebGL2 RGBA32F texture creation failed');
  }

  // W1-C4: Real WebGL context with narrower own wrapper pinned via target rule MUST be denied on leaf sinks!
  const glCtor = isGL2 ? WebGL2RenderingContext : WebGLRenderingContext;
  let wrappedWebglCalls = 0;
  const origBufSub = glCtor.prototype.bufferSubData;
  const origTexSub = glCtor.prototype.texSubImage2D;
  wrappedGl.bufferSubData = function (...a) { wrappedWebglCalls++; return origBufSub.apply(this, a); };
  wrappedGl.texSubImage2D = function (...a) { wrappedWebglCalls++; return origTexSub.apply(this, a); };

  // First verify genuine unauthGl is denied when reflection omits bufferSubData/texSubImage2D!
  const unauthCallbacks = new Map();
  const unauthInst = image.create({
    locateFile: image.locateFile,
    imports: context.imports,
    reflection: { version: 1, brands: [{ ctor: glCtor }] },
    bindings: {
      __titanTest() {},
      publish(name, cb) { unauthCallbacks.set(name, cb); },
      webgl_ctx: unauthGl,
      unauth_webgl_ctx: unauthGl,
      has_webgl2_f32() { return false; },
      bind_f32_tex() {},
      mark_f32_uploaded() {},
      has_wrapped_webgl() { return false; },
    },
  });
  try {
    await unauthInst.initialize();
    let unauthRejected = false;
    try { await unauthInst.call(unauthCallbacks.get('run_bytes_webgl')); }
    catch (err) { unauthRejected = err?.code === 'TITAN_BROWSER_TITAN'; }
    context.assert(unauthRejected, 'unauthorized WebGL context without manifest invoke rules was not denied');
  } finally {
    await unauthInst.dispose();
  }

  // Now run positive authorized WebGL test (including WebGL2 RGBA32F + W1-C4 narrowed own wrapper denial)
  const posCallbacks = new Map();
  const posInst = image.create({
    locateFile: image.locateFile,
    imports: context.imports,
    reflection: {
      version: 1,
      brands: [
        { ctor: glCtor, invoke: ['bufferSubData', 'texSubImage2D'] },
        { target: wrappedGl, invoke: ['bufferSubData', 'texSubImage2D'] },
      ],
    },
    bindings: {
      __titanTest() {},
      publish(name, cb) { posCallbacks.set(name, cb); },
      webgl_ctx: gl,
      unauth_webgl_ctx: { fake: true },
      wrapped_webgl_ctx: wrappedGl,
      has_wrapped_webgl() { return true; },
      has_webgl2_f32() { return hasF32Tex; },
      bind_f32_tex() { gl.bindTexture(gl.TEXTURE_2D, texF32); },
      mark_f32_uploaded() { f32Uploaded = true; gl.bindTexture(gl.TEXTURE_2D, texU8); },
    },
  });
  try {
    await posInst.initialize();
    context.assert((await posInst.call(posCallbacks.get('run_bytes_webgl'))) === true, 'run_bytes_webgl failed');
    context.assert(gl.getError() === gl.NO_ERROR, 'WebGL error after zero-copy bufferSubData/texSubImage2D');
    if (hasF32Tex) context.assert(f32Uploaded, 'WebGL2 RGBA32F float texture upload did not execute');
    context.assert(wrappedWebglCalls === 0,
      `W1-C4 narrowed own WebGL wrapper was invoked ${wrappedWebglCalls} times`);
  } finally {
    if (texF32) gl.deleteTexture(texF32);
    gl.deleteTexture(texU8);
    gl.deleteBuffer(buf);
    await posInst.dispose();
  }
  const sinks = await runPointerSinks(context, image, glCtor, isGL2);
  return { webglChecked: true, webgl2: isGL2, webgl2F32Tex: hasF32Tex && f32Uploaded, sinksChecked: sinks };
}

// §4.3 pointer and counted sinks: zero-copy oracle, pixel-store shapes,
// GL errors versus host failures, and operation-specific grants.
async function runPointerSinks(context, image, glCtor, isGL2) {
  const glCanvas = document.createElement('canvas');
  glCanvas.width = glCanvas.height = 2;
  const gl = glCanvas.getContext(isGL2 ? 'webgl2' : 'webgl');
  const surface = document.createElement('canvas');
  surface.width = surface.height = 2;
  const ctx2d = surface.getContext('2d');
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const textures = [];
  let framebuffer = null;
  let ctx;
  const observer = c => { ctx = c; return context.imports(c); };
  const allSinks = [
    { ctor: glCtor, invoke: ['bufferSubData', 'texSubImage2D', 'bufferData', 'texImage2D', 'readPixels'] },
    { ctor: CanvasRenderingContext2D, invoke: ['putImageData'] },
  ];
  const callbacks = new Map();
  const bindings = extra => ({
    __titanTest() {},
    publish(name, cb) { callbacks.set(name, cb); },
    webgl_ctx: gl,
    canvas_ctx: ctx2d,
    ...extra,
  });
  const instance = image.create({
    locateFile: image.locateFile,
    imports: observer,
    reflection: { version: 1, brands: allSinks },
    bindings: bindings({
      gl_clean() { return gl.getError() === gl.NO_ERROR; },
      gl_error() { return BigInt(gl.getError()); },
      bind_rgba_texture() {
        const texture = gl.createTexture();
        textures.push(texture);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      },
      pack_rows(rows) {
        if (!framebuffer) {
          framebuffer = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, textures[0], 0);
          context.assert(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE,
            'readback framebuffer is incomplete');
        }
        gl.pixelStorei(gl.PACK_ALIGNMENT, rows ? 1 : 4);
        if (isGL2) gl.pixelStorei(gl.PACK_ROW_LENGTH, Number(rows));
      },
      bind_r8_atlas() {
        if (!isGL2) return false;
        const texture = gl.createTexture();
        textures.push(texture);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 4, 3, 0, gl.RED, gl.UNSIGNED_BYTE, null);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 4);
        return true;
      },
      unpack_rows(rows) { if (isGL2) gl.pixelStorei(gl.UNPACK_ROW_LENGTH, Number(rows)); },
      canvas_matches() {
        // The plain frame, then the dirty put at (-1, -1) moved only image
        // pixel (1, 1) onto canvas pixel (0, 0).
        const expected = Array.from({ length: 16 }, (_, index) => index % 4 === 3 ? 255 : index);
        expected.splice(0, 3, 12, 13, 14);
        const actual = Array.from(ctx2d.getImageData(0, 0, 2, 2).data);
        return expected.every((value, index) => actual[index] === value);
      },
    }),
  });
  try {
    await instance.initialize();
    sinkRecords.length = 0;
    sinkRecorder = { memory: ctx.exports.memory };
    try {
      context.assert((await instance.call(callbacks.get('run_bytes_sinks'))) === true, 'run_bytes_sinks failed');
    } finally {
      sinkRecorder = null;
    }
  } finally {
    await instance.dispose();
    for (const texture of textures) gl.deleteTexture(texture);
    if (framebuffer) gl.deleteFramebuffer(framebuffer);
    gl.deleteBuffer(buffer);
  }
  // Every leaf call that carried data aliased Wasm memory at its exact length.
  context.assert(sinkRecords.length > 0, 'no pointer sink reached a native leaf');
  for (const record of sinkRecords) {
    context.assert(record.aliased, `${record.name} received a copy, not a view of Wasm memory`);
  }
  const seen = new Set(sinkRecords.map(record => record.name));
  for (const name of ['bufferData', 'bufferSubData', 'texImage2D', 'readPixels', 'putImageData', 'texSubImage2D']) {
    context.assert(seen.has(name), `no zero-copy ${name} call was recorded`);
  }
  const first = sinkRecords.find(record => record.name === 'bufferData');
  context.assert(first.byteLength === 16 && first.bytes.every((value, index) => value === index + 1),
    'bufferData view does not start at the source pointer');
  const reads = sinkRecords.filter(record => record.name === 'readPixels');
  context.assert(reads.some(record => record.byteLength === 20) && reads.some(record => record.byteLength === 19),
    'readPixels views do not have the exact requested lengths');
  if (isGL2) {
    const atlas = sinkRecords.filter(record => record.name === 'texSubImage2D' && record.byteLength === 7);
    context.assert(atlas.length === 1 && atlas[0].bytes[0] === 105 && atlas[0].bytes[6] === 111,
      'R8 atlas view does not cover the dirty rectangle ending at the allocation');
  }
  // After memory.grow each view aliases the new, larger buffer.
  const grown = sinkRecords.slice(-2);
  context.assert(grown.every(record => record.memoryLength > sinkRecords[0].memoryLength),
    'sinks after memory growth did not alias the grown memory');

  // Operation-specific grants: each leaf needs a grant for its exact method.
  async function deniedSink(reflection, name, extra = {}) {
    const local = new Map();
    const probe = image.create({
      locateFile: image.locateFile,
      imports: context.imports,
      reflection,
      bindings: { ...bindings(extra), publish(entry, cb) { local.set(entry, cb); } },
    });
    try {
      await probe.initialize();
      let denied = false;
      try { await probe.call(local.get(name)); }
      catch (err) { denied = err?.code === 'TITAN_BROWSER_TITAN'; }
      return denied;
    } finally {
      await probe.dispose();
    }
  }
  const onlySub = { version: 1, brands: [{ ctor: glCtor, invoke: ['bufferSubData'] }] };
  context.assert(!(await deniedSink(onlySub, 'sink_buffer_sub')), 'granted bufferSubData was denied');
  context.assert(await deniedSink(onlySub, 'sink_buffer_data'), 'a bufferSubData grant authorized bufferData');
  context.assert(await deniedSink(onlySub, 'sink_tex_image'), 'a bufferSubData grant authorized texImage2D');
  const drawing = { version: 1, brands: [{ ctor: glCtor, invoke: ['bufferSubData', 'texSubImage2D', 'bufferData', 'texImage2D'] }] };
  context.assert(await deniedSink(drawing, 'sink_read_pixels'), 'drawing grants authorized readPixels');
  context.assert(await deniedSink(drawing, 'sink_put_image'), 'WebGL grants authorized putImageData');
  context.assert(await deniedSink(undefined, 'sink_buffer_data'), 'an unmanifested instance reached bufferData');
  // A wrapper whose own method is not the native, and a shadowed prototype.
  const wrappedSurface = document.createElement('canvas').getContext('2d');
  wrappedSurface.putImageData = function (...args) { return CanvasRenderingContext2D.prototype.putImageData.apply(this, args); };
  context.assert(await deniedSink({ version: 1, brands: [{ target: wrappedSurface, invoke: ['putImageData'] }] },
    'sink_put_image', { canvas_ctx: wrappedSurface }), 'a non-native own putImageData wrapper was authorized');
  context.assert(await deniedSink({ version: 1, brands: [{ ctor: CanvasRenderingContext2D, invoke: ['putImageData'] }] },
    'sink_put_image', { canvas_ctx: wrappedSurface }), 'a shadowed putImageData prototype method was authorized');
  return true;
}

// ============================================================================
// Phase 6: Binding W1-D2 Gate — Web-Shaped Node vm Realm (default false!)
// ============================================================================

async function runWebShapedNodeVmFallback(context, imagePath) {
  if (context.engine !== 'node') return false;
  const vm = await import('node:vm');
  const mjsBytes = await context.bytes(imagePath);
  const wasmPath = imagePath.replace(/\.mjs$/, '.wasm');
  const tracePath = imagePath.replace(/\.mjs$/, '.wasm.trace.gz');
  const wasmBytes = await context.bytes(wasmPath);
  const traceBytes = await context.bytes(tracePath);

  const mjsSource = decode(mjsBytes)
    .replace(/\bexport\s+function\s+compile\s*\(/, 'function compile(')
    .replace(/\bexport\s+default\s+function\s+create\s*\(/, 'function create(')
    .replaceAll('import.meta.url', '"https://vm-embed.invalid/images/primitives.mjs"');

  const seenParts = [];
  class ObservingNodeBlob extends globalThis.Blob {
    constructor(parts, opts) {
      const captured = [];
      for (const part of parts) captured.push(part);
      seenParts.push({ parts: captured, opts });
      super(captured, opts);
    }
  }

  const sandbox = {
    Blob: ObservingNodeBlob,
    ReadableStream,
    DecompressionStream,
    WebAssembly,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    Response,
    URL,
    performance,
    Intl,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    MessageChannel,
    crypto,
    structuredClone,
    console,
    fetch: async url => {
      if (String(url).endsWith('.wasm.trace.gz')) return new Response(traceBytes);
      return new Response(wasmBytes);
    },
    __vmWasmBytes: wasmBytes,
    __vmImports: context.imports,
  };
  sandbox.window = sandbox;
  const vmCtx = vm.createContext(sandbox);

  // Evaluate the real built image inside the web-shaped Node vm realm (window present, process absent!)
  const vmResult = await vm.runInContext(`(async () => {
    ${mjsSource}
    if (typeof window !== 'object' || typeof process !== 'undefined' || typeof Blob !== 'function') {
      throw new Error('vm realm is not web-shaped');
    }
    let controls;
    const callbacks = new Map();
    const blobs = [];
    // Explicitly do NOT pass directBlobBorrow — must default to false even though window exists and process is absent!
    const inst = create({
      imports: __vmImports,
      bindings: {
        __titanTest(c) { controls = c; },
        publish(name, cb) { callbacks.set(name, cb); },
        vm_record_blobs(b1, b2) { blobs.push(b1, b2); },
      },
    });
    try {
      await inst.initialize();
      const wasmMemBefore = controls.weakTargets()[1].deref();
      // Mutate vm realm's Uint8Array.prototype accessors to catch any Wasm-view exposure
      const taProto = Object.getPrototypeOf(Uint8Array.prototype);
      const origBuf = Object.getOwnPropertyDescriptor(taProto, 'buffer');
      const origOff = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
      const origLen = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
      const vmTraps = [];
      Object.defineProperty(Object.prototype, 'endings', { configurable: true, get() { vmTraps.push('Object.endings'); return 'native'; } });
      Object.defineProperty(Object.prototype, 'type', { configurable: true, get() { vmTraps.push('Object.type'); return 'bad/type'; } });
      Object.defineProperty(taProto, 'buffer', { configurable: true, get() { vmTraps.push('buffer'); return origBuf.get.call(this); } });
      Object.defineProperty(taProto, 'byteOffset', { configurable: true, get() { vmTraps.push('byteOffset'); return origOff.get.call(this); } });
      Object.defineProperty(taProto, 'byteLength', { configurable: true, get() { vmTraps.push('byteLength'); return origLen.get.call(this); } });
      try {
        await inst.call(callbacks.get('run_vm_blob_probe'));
      } finally {
        delete Object.prototype.endings;
        delete Object.prototype.type;
        Object.defineProperty(taProto, 'buffer', origBuf);
        Object.defineProperty(taProto, 'byteOffset', origOff);
        Object.defineProperty(taProto, 'byteLength', origLen);
      }
      const wasmMemAfter = controls.weakTargets()[1].deref();
      const t1 = new TextDecoder().decode(new Uint8Array(await blobs[0].arrayBuffer()));
      const t2 = new TextDecoder().decode(new Uint8Array(await blobs[1].arrayBuffer()));
      return {
        vmTraps,
        t1, type1: blobs[0].type,
        t2, type2: blobs[1].type,
        wasmMemBefore,
        wasmMemAfter,
      };
    } finally {
      await inst.dispose();
    }
  })()`, vmCtx);

  context.assert(vmResult.vmTraps.length === 0,
    `web-shaped Node vm fired Uint8Array traps: ${JSON.stringify(vmResult.vmTraps)}`);
  context.assert(vmResult.t1 === 'vm-string-payload' && vmResult.type1 === 'text/plain',
    `vm blob 1 mismatch: ${vmResult.t1} (${vmResult.type1})`);
  context.assert(vmResult.t2 === 'vm-owned-u8!' && vmResult.type2 === 'application/octet-stream',
    `vm blob 2 mismatch: ${vmResult.t2} (${vmResult.type2})`);
  context.assert(seenParts.length === 2, `expected 2 ObservingNodeBlob calls, got ${seenParts.length}`);
  for (const call of seenParts) {
    context.assert(call.parts.length === 1, 'expected single part per Blob');
    const part = call.parts[0];
    context.assert(part !== vmResult.wasmMemBefore && part !== vmResult.wasmMemAfter &&
      part?.buffer !== vmResult.wasmMemBefore && part?.buffer !== vmResult.wasmMemAfter,
      'W1-D2 VIOLATION: web-shaped Node vm passed Wasm linear memory to Blob without directBlobBorrow: true!');
    context.assert(Object.getPrototypeOf(call.opts) === null,
      'Blob options bag was not null-prototype');
  }
  return true;
}

export async function run(context) {
  context.assert(context.args.length === 1, 'pass the primitives image path');
  const imagePath = context.args[0];
  const image = await context.image(imagePath);

  const rejectedManifests = verifyManifestValidation(context, image);
  await runClosedAndLegacy(context, image);
  await runManifestedSuite(context, image);
  await runDisposeAndPoisonSuites(context, image);
  await runSyncPostDisposeAndPoison(context, image);
  const webgl = await runWebGLSuite(context, image);
  const vmFallbackVerified = await runWebShapedNodeVmFallback(context, imagePath);

  context.stdout(encode(`PRIMITIVES ${JSON.stringify({
    verdict: 'PASS',
    engine: context.engine,
    rejectedManifests,
    webglChecked: webgl.webglChecked,
    webgl2: webgl.webgl2,
    webgl2F32Tex: webgl.webgl2F32Tex,
    sinksChecked: webgl.sinksChecked === true,
    vmFallbackVerified,
  })}\n`));
}
