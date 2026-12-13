const reentryMessage = 'browser instance is active; reentry is not allowed';
const stateMessage = 'browser instance is not initialized';
const maximumOperationId = (1n << 64n) - 1n;
const maximumApplicationOperationId = maximumOperationId - 1n; // Reserve the final id for intact-state close.
const wrapperRecords = new WeakMap();
const syncWrapperRecords = new WeakMap();
const sdkResourceOwners = new WeakMap();
const uncurryThis = Function.prototype.call.bind(Function.prototype.bind, Function.prototype.call);
const reflectApply = Reflect.apply;
const reflectConstruct = Reflect.construct;
const reflectGetPrototypeOf = Reflect.getPrototypeOf;
const reflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const reflectDefineProperty = Reflect.defineProperty;
const reflectIsExtensible = Reflect.isExtensible;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectHasOwn = Object.hasOwn;
const weakSetHas = uncurryThis(WeakSet.prototype.has);
const weakMapGet = uncurryThis(WeakMap.prototype.get);
const weakMapSet = uncurryThis(WeakMap.prototype.set);
const stringIsWellFormed = uncurryThis(String.prototype.isWellFormed);
const stringCharCodeAt = uncurryThis(String.prototype.charCodeAt);
const mapGet = uncurryThis(Map.prototype.get);
const arrayFrom = Array.from;
const utf8Decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const textDecode = uncurryThis(TextDecoder.prototype.decode);
const utf8Encoder = new TextEncoder();
const textEncode = uncurryThis(TextEncoder.prototype.encode);
const NativeArrayBuffer = ArrayBuffer;
const NativeDataView = DataView;
const NativeUint8Array = Uint8Array;
const NativeUint8ClampedArray = Uint8ClampedArray;
const NativeInt8Array = Int8Array;
const NativeInt16Array = Int16Array;
const NativeUint16Array = Uint16Array;
const NativeInt32Array = Int32Array;
const NativeUint32Array = Uint32Array;
const NativeFloat32Array = Float32Array;
const NativeFloat64Array = Float64Array;
const NativePromise = Promise;
const nativePromiseThen = Promise.prototype.then;
const NativeBlob = globalThis.Blob;
const NativeImageData = globalThis.ImageData;
const NativeAbortController = globalThis.AbortController;
const NativeAbortSignal = globalThis.AbortSignal;
const dvProto = DataView.prototype;
const dvGetInt32 = uncurryThis(dvProto.getInt32);
const dvGetUint32 = uncurryThis(dvProto.getUint32);
const dvGetBigInt64 = uncurryThis(dvProto.getBigInt64);
const dvGetBigUint64 = uncurryThis(dvProto.getBigUint64);
const dvGetFloat64 = uncurryThis(dvProto.getFloat64);
const dvSetUint32 = uncurryThis(dvProto.setUint32);
const dvSetBigInt64 = uncurryThis(dvProto.setBigInt64);
const dvSetBigUint64 = uncurryThis(dvProto.setBigUint64);
const dvSetFloat64 = uncurryThis(dvProto.setFloat64);
const getWasmMemoryBuffer = uncurryThis(Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer').get);
const getArrayBufferByteLength = uncurryThis(Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get);
const sabPrototype = typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer.prototype : undefined;
const getSabByteLength = sabPrototype
  ? uncurryThis(Object.getOwnPropertyDescriptor(sabPrototype, 'byteLength').get) : undefined;
const abDetachedDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
const getArrayBufferDetached = abDetachedDesc?.get ? uncurryThis(abDetachedDesc.get) : undefined;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const getTypedArrayTag = uncurryThis(Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag).get);
const getTypedArrayBuffer = uncurryThis(Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer').get);
const getTypedArrayByteOffset = uncurryThis(Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset').get);
const getTypedArrayByteLength = uncurryThis(Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength').get);
const getTypedArrayLength = uncurryThis(Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length').get);
const taSet = uncurryThis(typedArrayPrototype.set);
const taFill = uncurryThis(typedArrayPrototype.fill);
const imgDataDesc = NativeImageData ? Object.getOwnPropertyDescriptor(NativeImageData.prototype, 'data') : undefined;
const getImageDataData = imgDataDesc?.get ? uncurryThis(imgDataDesc.get) : undefined;
function findProtoGetter(proto, prop) {
  for (let cur = proto, depth = 0; cur && cur !== Object.prototype && depth < 16;
      cur = reflectGetPrototypeOf(cur), depth++) {
    const desc = reflectGetOwnPropertyDescriptor(cur, prop);
    if (desc && typeof desc.get === 'function') return desc.get;
  }
  return undefined;
}
const webgl1Ctor = globalThis.WebGLRenderingContext;
const webgl2Ctor = globalThis.WebGL2RenderingContext;
const webgl1Proto = webgl1Ctor?.prototype;
const webgl2Proto = webgl2Ctor?.prototype;
// The native leaves every WebGL sink calls, captured at module evaluation.
// Each entry holds the raw function a reflection rule must pin and its
// uncurried callable, for WebGL1 and WebGL2; a name outside this table is
// never authorized (operation-specific grants).
function webglNative(proto, name) {
  const raw = typeof proto?.[name] === 'function' ? proto[name] : undefined;
  return {raw, fn: raw ? uncurryThis(raw) : undefined};
}
const webglSinkMethods = Object.freeze(Object.assign(objectCreate(null), Object.fromEntries(
  ['bufferSubData', 'texSubImage2D', 'bufferData', 'texImage2D', 'readPixels'].map(name => [name,
    Object.freeze({webgl1: Object.freeze(webglNative(webgl1Proto, name)),
      webgl2: Object.freeze(webglNative(webgl2Proto, name))})]))));
const canvas2dProto = globalThis.CanvasRenderingContext2D?.prototype;
const offscreen2dProto = globalThis.OffscreenCanvasRenderingContext2D?.prototype;
const canvas2dPutImageData = Object.freeze(webglNative(canvas2dProto, 'putImageData'));
const offscreen2dPutImageData = Object.freeze(webglNative(offscreen2dProto, 'putImageData'));
const canvas2dCanvasGet = canvas2dProto ? findProtoGetter(canvas2dProto, 'canvas') : undefined;
const offscreen2dCanvasGet = offscreen2dProto ? findProtoGetter(offscreen2dProto, 'canvas') : undefined;
// The 2D context brand a sink accepts: a native getter that throws on anything else.
function nativeCanvas2D(ctx) {
  for (const [get, native] of [[canvas2dCanvasGet, canvas2dPutImageData],
    [offscreen2dCanvasGet, offscreen2dPutImageData]]) {
    if (!get) continue;
    try { reflectApply(get, ctx, []); return native; } catch {}
  }
  return undefined;
}
const webgl1CanvasGet = webgl1Proto ? findProtoGetter(webgl1Proto, 'canvas') : undefined;
const webgl2CanvasGet = webgl2Proto ? findProtoGetter(webgl2Proto, 'canvas') : undefined;
function isNativeWebGL1(ctx) {
  if (!webgl1CanvasGet) return false;
  try { reflectApply(webgl1CanvasGet, ctx, []); return true; } catch { return false; }
}
function isNativeWebGL2(ctx) {
  if (!webgl2CanvasGet) return false;
  try { reflectApply(webgl2CanvasGet, ctx, []); return true; } catch { return false; }
}
const objectToString = uncurryThis(Object.prototype.toString);
const symbolIterator = Symbol.iterator;
const EMPTY_VALUES = Object.freeze([]);
const EMPTY_DECODED = Object.freeze({
  values: EMPTY_VALUES, firstKind: 0, entries: null,
  callables: null, newSyncCallables: null, optionArgIndices: null,
});
const CHECK_ARGUMENTS = Object.freeze({__proto__: null, checkCaps: true});
const INSTANCEOF_ARGUMENTS = Object.freeze({__proto__: null, checkCaps: false});
const maxInvokeArity = 8;
// titan/browser.h's asserted wasm32 layout and discriminants.
const valueSize = 32;
const optionEntrySize = 40;
const maxOptionsDepth = 2;
const maxOptionsPairs = 64;
const maxOptionsKeyBytes = 256;
const maxSyncCallbackDepth = 16;
const syncExposeCallable = 1;
const syncRequireSyncPin = 2;
const kind = Object.freeze({nil: 0, boolean: 1, integer: 2, float: 3,
  string: 4, bytes: 5, handle: 6, callable: 7, request: 8, syncCallable: 9, options: 10});
const NIL_RESPONSE = Object.freeze({__proto__: null, kind: kind.nil, value: undefined});
const startMode = Object.freeze({start: 0, listen: 1, invokeAsync: 2, callAsync: 3, awaitPromise: 4});
const opKind = Object.freeze({get: 1, set: 2, invoke: 3, construct: 4, instanceof: 5,
  getPath: 6, setPath: 7, invokePath: 8});
const sinkOp = Object.freeze({blob: 1, imageDataRgba: 2, typedAlloc: 3, typedFromBytes: 4,
  typedWrite: 5, typedWriteBytes: 6, typedRead: 7, typedByteLength: 8, typedLength: 9,
  typedSubarray: 10, webglBufferSub: 11, webglTexSub2d: 12, webglBufferData: 13, webglTexImage2d: 14,
  webglReadPixels: 15, canvasPutImageData: 16});
const responseStatus = Object.freeze({ok: 0, titanError: 1, jsError: 2, state: 3, memory: 4});
const operationKinds = Object.freeze({initialize: 1, initialize_thread: 1, entry: 2,
  thread_entry: 2, invoke: 3, close: 5, gate_guarded: 3});
const relinquishMode = Object.freeze({turn: 0, wait: 1, held: 2});
const relinquishStatus = Object.freeze({resumed: 0, idle: 1, disposing: 2});
const deliveryKind = Object.freeze({notify: 1, call: 2, undelivered: 4});
const deliverySize = 32;
const anotherStateMessage = 'calls for another Lua state are not admitted while the owner drives';

// Slot capability bitmask (enforced across all host/reflection/buffer/DOM crossings).
const CAP_CALL         = 1 << 0;
const CAP_PASS_ARG     = 1 << 1;
const CAP_PASS_FN      = 1 << 2;
const CAP_BUFFER_READ  = 1 << 3;
const CAP_BUFFER_WRITE = 1 << 4;
const CAP_DOM_OBSERVE  = 1 << 5;
const CAP_DOM_PREVENT  = 1 << 6;
const CAP_DOM_EXTRACT  = 1 << 7;
const CAP_CONSTRUCT    = 1 << 8;
const CAP_REFLECT      = 1 << 9;
const CAP_AWAIT        = 1 << 10;
const CAP_NAMES = Object.freeze(Object.assign(objectCreate(null), {
  bufferRead: CAP_BUFFER_READ,
  bufferWrite: CAP_BUFFER_WRITE,
  domObserve: CAP_DOM_OBSERVE,
  domPrevent: CAP_DOM_PREVENT,
  domExtract: CAP_DOM_EXTRACT,
  construct: CAP_CONSTRUCT,
  await: CAP_AWAIT,
}));

const AsyncFunction = reflectGetPrototypeOf(async function () {}).constructor;
const GeneratorFunction = reflectGetPrototypeOf(function* () {}).constructor;
const AsyncGeneratorFunction = reflectGetPrototypeOf(async function* () {}).constructor;
const FORBIDDEN_CTORS = new Set([
  Object, Function, Proxy, Reflect, eval,
  AsyncFunction, GeneratorFunction, AsyncGeneratorFunction,
]);
const FORBIDDEN_FUNCTIONS = new Set([
  Function, eval, AsyncFunction, GeneratorFunction, AsyncGeneratorFunction,
]);
const FORBIDDEN_MEMBERS = new Set([
  '__proto__', 'prototype', 'constructor',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
]);

const OPAQUE_META = Object.freeze({rights: 0, opaque: true});
const ZERO_RIGHTS_META = Object.freeze({rights: 0});
const DEFAULT_REFLECT_META = Object.freeze({rights: CAP_PASS_ARG | CAP_REFLECT});
const DEFAULT_NON_MINTING_AWAIT_META = Object.freeze({rights: CAP_PASS_ARG});
const LEGACY_OBJ_META = Object.freeze({rights: CAP_PASS_ARG | CAP_AWAIT});
const LEGACY_FN_META = Object.freeze({rights: CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN | CAP_AWAIT});
const LEGACY_THROWN_OBJ_META = Object.freeze({rights: CAP_PASS_ARG});
const LEGACY_THROWN_FN_META = Object.freeze({rights: CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN});
const SDK_BINDING_META = Object.freeze({rights: CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN});
const NON_MINTING_AWAIT_POLICY = Object.freeze({nonMintingAwait: true});
const LEGACY_AWAIT_POLICY = Object.freeze({legacyAwait: true});
const defaultDetachableAsyncPolicy = Object.freeze({
  ownership: 'detachable', signalArg: null, signalProp: 'signal',
  returnCaps: 0, resultBrand: null, callableReturn: false, passableFnReturn: false,
  opaqueReturn: false, acceptsOpaque: false, awaitPolicy: null, argBrands: null, argCaps: null,
});

const typedArrayCtors = Object.freeze([
  null, NativeUint8Array, NativeUint8ClampedArray, NativeInt8Array, NativeInt16Array,
  NativeUint16Array, NativeInt32Array, NativeUint32Array, NativeFloat32Array, NativeFloat64Array,
]);
const typedArrayWidths = Object.freeze([0, 1, 1, 1, 2, 2, 4, 4, 4, 8]);
const tagToKind = Object.freeze(Object.assign(objectCreate(null), {
  Uint8Array: 1, Uint8ClampedArray: 2, Int8Array: 3, Int16Array: 4, Uint16Array: 5,
  Int32Array: 6, Uint32Array: 7, Float32Array: 8, Float64Array: 9,
}));
const webglPixelTypeMap = Object.freeze(Object.assign(objectCreate(null), {
  0x1401: [NativeUint8Array, 1],
  0x1400: [NativeInt8Array, 1],
  0x8363: [NativeUint16Array, 2],
  0x8033: [NativeUint16Array, 2],
  0x8034: [NativeUint16Array, 2],
  0x1403: [NativeUint16Array, 2],
  0x140B: [NativeUint16Array, 2],
  0x8D61: [NativeUint16Array, 2],
  0x1402: [NativeInt16Array, 2],
  0x1405: [NativeUint32Array, 4],
  0x8368: [NativeUint32Array, 4],
  0x8C3B: [NativeUint32Array, 4],
  0x8C3E: [NativeUint32Array, 4],
  0x84FA: [NativeUint32Array, 4],
  0x1404: [NativeInt32Array, 4],
  0x1406: [NativeFloat32Array, 4],
}));

function isArrayBuffer(buf) {
  try { getArrayBufferByteLength(buf); return true; }
  catch { return false; }
}

function bufferByteLength(buf) {
  try { return getArrayBufferByteLength(buf); }
  catch {
    if (getSabByteLength) return getSabByteLength(buf);
    throw new TypeError('unsupported browser buffer type');
  }
}

function isBufferDetached(buf) {
  if (!isArrayBuffer(buf)) return false;
  if (getArrayBufferDetached) return getArrayBufferDetached(buf);
  try { new NativeUint8Array(buf, 0, 0); return false; }
  catch { return true; }
}

const iterDone = Object.freeze(Object.assign(objectCreate(null), {value: undefined, done: true}));
function oneShotIterable(value) {
  let done = false;
  const iter = objectCreate(null);
  iter.next = () => {
    if (done) return iterDone;
    done = true;
    const item = objectCreate(null);
    item.value = value;
    item.done = false;
    return item;
  };
  const iterable = objectCreate(null);
  iterable[symbolIterator] = () => iter;
  return iterable;
}

function makeBlobOpts(mime) {
  const opts = objectCreate(null);
  objectDefineProperty(opts, 'type', {__proto__: null, value: mime, enumerable: true, writable: false, configurable: false});
  objectDefineProperty(opts, 'endings', {__proto__: null, value: 'transparent', enumerable: true, writable: false, configurable: false});
  return opts;
}

function dataDesc(value, full = false) {
  const desc = objectCreate(null);
  desc.value = value;
  if (full) { desc.writable = true; desc.enumerable = true; desc.configurable = true; }
  return desc;
}
const bridgeFailures = new WeakSet();
function ownFailure(value, code) {
  return bridgeFailures.has(value) && value.code === `TITAN_BROWSER_${code}`;
}

function failure(code, message, cause, stream) {
  const error = new Error(message, cause === undefined ? undefined : {cause});
  error.name = 'TitanBrowserError';
  error.code = `TITAN_BROWSER_${code}`;
  if (stream !== undefined) error.stream = stream;
  bridgeFailures.add(error);
  return error;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

function isUint8Array(value) {
  try { return getTypedArrayTag(value) === 'Uint8Array'; }
  catch { return false; }
}

function copiedBytes(value) {
  // Call/notify snapshot before publication: native slots cannot reenter through
  // a Proxy, iterator, accessor, constructor or species hook.
  if (!isUint8Array(value)) throw new TypeError('browser bytes must be a Uint8Array');
  const copy = new NativeUint8Array(getTypedArrayLength(value));
  taSet(copy, value);
  return copy;
}

function encodeString(value) {
  if (typeof value !== 'string' || !stringIsWellFormed(value)) {
    throw new TypeError('browser string must be well-formed UTF-16');
  }
  return textEncode(utf8Encoder, value);
}
function messageBytes(cause) {
  let message;
  try { message = cause?.message === undefined ? String(cause) : String(cause.message); }
  catch { message = 'JavaScript binding failed'; }
  return textEncode(utf8Encoder, message);
}

function sinkResult(result, stream, role = 'sink') {
  if (result === undefined) return result;
  const then = result !== null && (typeof result === 'object' || typeof result === 'function') && result.then;
  if (typeof then !== 'function') {
    throw failure('SINK', `browser ${stream} ${role} must return undefined or a promise`, undefined, stream);
  }
  return new Promise((resolve, reject) => { then.call(result, resolve, reject); });
}

// These continuations deliberately live outside the image/instance factory.
// An externally retained host promise or listener keeps only its detachable
// cell, never an otherwise retired image context or an instance lexical environment.
function mailboxFulfilled(cell, value) {
  const target = cell.target;
  if (target) target.resolve(value);
}

function mailboxRejected(cell, cause) {
  const target = cell.target;
  if (target) target.reject(cause);
}

function relayPromise(promise, cell) {
  Promise.resolve(promise).then(
    mailboxFulfilled.bind(undefined, cell),
    mailboxRejected.bind(undefined, cell));
}

function listenerEvent(cell, ...args) {
  const target = cell.target;
  if (target) target.owner.emitRequest(target.request, args);
}

function requestFulfilled(cell, value) {
  const target = cell.target;
  if (!target) return;
  try { target.owner.settleRequest(target.request, true, value); }
  catch (cause) {
    try { target.owner.reportNotification('callback', 'settle', cause); } catch {}
  }
}

function requestRejected(cell, cause) {
  const target = cell.target;
  if (!target) return;
  try { target.owner.settleRequest(target.request, false, cause); }
  catch (reportCause) {
    try { target.owner.reportNotification('callback', 'settle', reportCause); } catch {}
  }
}

function invokeSyncWrapper(record, args) {
  if (record.closed) throw failure('HANDLE', 'browser sync callback is closed');
  const owner = record.owner;
  if (!owner) throw failure('DISPOSED', 'browser instance is disposed');
  return owner.callSyncFromJS(record, args);
}
// The driver's turn source: one unclamped macrotask per relinquish point or
// coalesced wake. Its handler sees only the owner's detachable cell.
function turnFired(cell) {
  const owner = cell.target;
  if (owner) owner.turnFired();
}

// A Window must not keep an otherwise unreachable idle instance alive. Explicit
// retirement removes the listener; the registry only prunes dead weak handles.
function removePageHide(listener) {
  globalThis.removeEventListener('pagehide', listener, true);
}

const pageHideListeners = typeof Window === 'function' && globalThis instanceof Window &&
  typeof window === 'object' && window === globalThis ?
  new FinalizationRegistry(removePageHide) : undefined;

function pageHidden(ref, event) {
  // Window page transitions can be retargeted to the document. A persisted
  // transition freezes the still-live owner, including this listener.
  if (!event.isTrusted || event.persisted !== false || event.currentTarget !== globalThis ||
      event.target !== globalThis && event.target !== globalThis.document) return;
  ref.deref()?.unload();
}

// A Task-form call's AbortSignal listener; settlement or disposal detaches it.
function taskAborted(cell) {
  const target = cell.target;
  if (target) target.owner.abortTask(target.item);
}

// SDK-owned sources reached through the reserved `titan:` binding names.
// They capture no instance: request ownership belongs to the bridge.
const maximumTimerDelay = 2147483647;

function timeoutSource(ms) {
  if (typeof ms !== 'number' || !(ms >= 0 && ms <= maximumTimerDelay)) throw new TypeError('titan:timeout delay must be a Number from 0 to 2147483647');
  const timer = {id: undefined, resolve: undefined};
  const promise = new Promise(resolve => { timer.resolve = resolve; });
  timer.id = setTimeout(timeoutElapsed, ms, timer);
  return {kind: 'detachable', promise, cancel: cancelTimeout.bind(undefined, timer)};
}

function timeoutElapsed(timer) {
  timer.id = undefined;
  const resolve = timer.resolve;
  timer.resolve = undefined;
  resolve?.(undefined);
}

function cancelTimeout(timer) {
  clearTimeout(timer.id);
  timer.id = timer.resolve = undefined;
}

function intervalSource(ms) {
  if (typeof ms !== 'number' || !(ms > 0 && ms <= maximumTimerDelay)) throw new TypeError('titan:interval period must be a Number above 0 and at most 2147483647');
  return {kind: 'listener', subscribe: intervalSubscribe.bind(undefined, ms)};
}

function intervalSubscribe(ms, emit) {
  return stopInterval.bind(undefined, setInterval(intervalTick, ms, emit));
}

function intervalTick(emit) { emit(); }

function stopInterval(id) { clearInterval(id); }

// Fetch's ByteString fields retain HTTP's Latin-1 bytes rather than UTF-8 text.
function latin1String(bytes) {
  let text = '';
  for (let index = 0; index < bytes.length; ++index) text += String.fromCharCode(bytes[index]);
  return text;
}

function encodeFetchHead(res) {
  const parts = [String(res.status), res.redirected ? '1' : '0', res.statusText, res.url, res.type];
  for (const [name, value] of res.headers) parts.push(name, value);
  const all = parts.join('\0') + '\0', out = new Uint8Array(all.length);
  for (let index = 0; index < all.length; ++index) out[index] = all.charCodeAt(index);
  return out;
}

function stampSdkResource(obj, owner, state, resourceKind) {
  weakMapSet(sdkResourceOwners, obj, {owner, state, kind: resourceKind});
  return obj;
}

function requireSdkResource(obj, owner, state, resourceKind, label) {
  const tag = (obj !== null && (typeof obj === 'object' || typeof obj === 'function'))
    ? weakMapGet(sdkResourceOwners, obj) : undefined;
  if (!tag || tag.owner !== owner || tag.state !== state || tag.kind !== resourceKind) {
    throw failure('HANDLE', `${label} handle does not belong to this browser state`);
  }
  return obj;
}

function fetchSource(owner, state, op, ...args) {
  if (op === 'has-cache') return (typeof document === 'object' || typeof WorkerGlobalScope === 'function') && typeof globalThis.process?.versions?.node !== 'string';
  if (op === 'new') return stampSdkResource({controller: new NativeAbortController(), res: undefined, reader: undefined}, owner, state, 'fetch-session');
  if (op === 'open') {
    const session = requireSdkResource(args[0], owner, state, 'fetch-session', 'titan:fetch');
    const [url, method, body, cache, credentials, mode, redirect, ...rawPairs] = args.slice(1);
    const headers = [];
    for (let index = 0; index < rawPairs.length; index += 2) {
      headers.push([latin1String(rawPairs[index]), latin1String(rawPairs[index + 1])]);
    }
    const init = {method, headers, signal: session.controller.signal, cache, credentials, mode, redirect};
    if (body !== null) init.body = body;
    return {kind: 'detachable', cancel: () => session.controller.abort(),
      promise: fetch(url, init).then(res => (session.res = res, encodeFetchHead(res)))};
  }
  if (op === 'read') {
    const session = requireSdkResource(args[0], owner, state, 'fetch-session', 'titan:fetch');
    const reader = session.reader ??= session.res.body === null ? null : session.res.body.getReader();
    return {kind: 'detachable', cancel: () => session.controller.abort(),
      promise: reader === null ? Promise.resolve(undefined)
        : reader.read().then(chunk => chunk.done ? undefined : chunk.value)};
  }
  if (op === 'close') {
    const session = requireSdkResource(args[0], owner, state, 'fetch-session', 'titan:fetch');
    if (session.reader) session.reader.cancel().catch(() => {});
    session.controller.abort();
    session.res = session.reader = undefined;
    return;
  }
  throw new TypeError(`unknown titan:fetch op ${op}`);
}

function websocketSource(owner, state, op, ...args) {
  if (op === 'connect') {
    const [url, ...protocols] = args;
    return {kind: 'listener', subscribe(emit) {
      const socket = stampSdkResource(new WebSocket(url, protocols), owner, state, 'ws-socket');
      socket.binaryType = 'arraybuffer';
      function onOpen() { emit('open', socket, socket.protocol); }
      function onMessage(event) {
        const text = typeof event.data === 'string';
        const bytes = text ? encodeString(event.data) : new NativeUint8Array(event.data);
        emit(text ? 'text' : 'binary', BigInt(bytes.byteLength), stampSdkResource({bytes}, owner, state, 'ws-frame'));
      }
      function onClose(event) { emit('close', BigInt(event.code), event.reason, event.wasClean); }
      socket.addEventListener('open', onOpen);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      return () => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('close', onClose);
        socket.close();
      };
    }};
  }
  const [target, a, b] = args;
  if (op === 'take') {
    const frame = requireSdkResource(target, owner, state, 'ws-frame', 'titan:websocket');
    const bytes = frame.bytes;
    frame.bytes = undefined;
    return bytes;
  }
  if (op === 'buffered') {
    const socket = requireSdkResource(target, owner, state, 'ws-socket', 'titan:websocket');
    return socket.readyState === 1 ? BigInt(socket.bufferedAmount) : -1n;
  }
  if (op === 'send') {
    const socket = requireSdkResource(target, owner, state, 'ws-socket', 'titan:websocket');
    if (socket.readyState !== 1) return false;
    socket.send(a);
    return true;
  }
  if (op === 'close') {
    const socket = requireSdkResource(target, owner, state, 'ws-socket', 'titan:websocket');
    if (a === null) socket.close(); else socket.close(Number(a), b);
    return;
  }
  throw new TypeError(`unknown titan:websocket op ${op}`);
}

// titan:vfs of an image that links no filesystem runtime.
function vfsUnlinked() {
  throw new Error('ENOSYS: this browser image links no filesystem');
}

// --- §3.1 Reflection manifest compiler & descriptor-owner authentication ---
const ALLOWED_MANIFEST_KEYS = new Set(['version', 'brands', 'bindingCaps', 'bindingPolicies', 'bindingsAsync']);
const ALLOWED_BRAND_KEYS = new Set([
  'id', 'ctor', 'prototype', 'target', 'nominal', 'get', 'set', 'invoke', 'construct',
  'instanceof', 'call', 'staticGet', 'staticSet', 'staticInvoke', 'invokeAsync', 'staticInvokeAsync',
]);
const ALLOWED_EGRESS_KEYS = new Set(['returnCaps', 'resultBrand', 'callableReturn', 'passableFnReturn', 'opaqueReturn']);
const ALLOWED_BINDING_CAPS_KEYS = new Set(['nominalBrand', 'caps', 'construct', 'awaitPolicy']);
const ALLOWED_BINDING_POLICY_KEYS = new Set([
  'returnCaps', 'resultBrand', 'callableReturn', 'passableFnReturn', 'opaqueReturn',
  'declassifyReturn', 'acceptsOpaque', 'awaitPolicy', 'argBrands', 'argCaps',
]);
const ALLOWED_BINDING_ASYNC_KEYS = new Set([
  'ownership', 'signalArg', 'signalProp', 'returnCaps', 'resultBrand', 'callableReturn',
  'passableFnReturn', 'opaqueReturn', 'acceptsOpaque', 'awaitPolicy', 'argBrands', 'argCaps',
]);
const ALLOWED_CONSTRUCT_KEYS = new Set(['returnCaps', 'resultBrand', 'opaqueReturn', 'awaitPolicy', 'argBrands', 'argCaps']);
const ALLOWED_MEMBER_BASE_KEYS = new Set([
  'resultBrand', 'returnCaps', 'callableReturn', 'passableFnReturn', 'opaqueReturn', 'awaitPolicy', 'argBrands', 'argCaps',
]);
const ALLOWED_ASYNC_BASE_KEYS = new Set([...ALLOWED_MEMBER_BASE_KEYS, 'acceptsOpaque']);
const ALLOWED_ARG_BRAND_KEYS = new Set(['anyOf', 'nullable', 'optional']);

function assertOnlyKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new TypeError(`browser reflection ${label} has unknown property '${key}'`);
  }
}

function parseCapList(list, label) {
  if (list === undefined) return 0;
  if (!Array.isArray(list)) throw new TypeError(`browser reflection ${label} must be an array of capability names`);
  let bits = 0;
  for (const name of list) {
    if (typeof name !== 'string' || !objectHasOwn(CAP_NAMES, name)) {
      throw new TypeError(`browser reflection ${label} has unknown capability '${String(name)}'`);
    }
    bits |= CAP_NAMES[name];
  }
  return bits;
}

function parsePositionalMap(raw, label, parseVal) {
  if (raw === undefined) return null;
  if (!isRecord(raw)) throw new TypeError(`browser reflection ${label} must be a plain object`);
  const out = new Map();
  for (const [key, val] of Object.entries(raw)) {
    if (!/^(0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(Number(key))) {
      throw new TypeError(`browser reflection ${label} key '${key}' must be a non-negative integer`);
    }
    out.set(Number(key), parseVal(val, `${label}[${key}]`));
  }
  return out.size ? out : null;
}

function parseNonEmptyString(val, label) {
  if (typeof val !== 'string' || !val) throw new TypeError(`browser reflection ${label} must be a non-empty string`);
  return val;
}

function parseArgBrandSpec(val, label) {
  if (typeof val === 'string') {
    return {anyOf: [parseNonEmptyString(val, label)], nullable: false, optional: false};
  }
  if (!isRecord(val)) {
    throw new TypeError(`browser reflection ${label} must be a non-empty brand string or plain policy object`);
  }
  assertOnlyKeys(val, ALLOWED_ARG_BRAND_KEYS, label);
  if (!Array.isArray(val.anyOf) || val.anyOf.length === 0) {
    throw new TypeError(`browser reflection ${label}.anyOf must be a non-empty array of brand names`);
  }
  const seen = new Set();
  for (let i = 0; i < val.anyOf.length; i++) {
    seen.add(parseNonEmptyString(val.anyOf[i], `${label}.anyOf[${i}]`));
  }
  if (val.nullable !== undefined && typeof val.nullable !== 'boolean') {
    throw new TypeError(`browser reflection ${label}.nullable must be a boolean`);
  }
  if (val.optional !== undefined && typeof val.optional !== 'boolean') {
    throw new TypeError(`browser reflection ${label}.optional must be a boolean`);
  }
  return {anyOf: [...seen].sort(), nullable: val.nullable === true, optional: val.optional === true};
}

function sameArgBrandSpec(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.nullable !== b.nullable || a.optional !== b.optional || a.anyOf.length !== b.anyOf.length) return false;
  for (let i = 0; i < a.anyOf.length; i++) if (a.anyOf[i] !== b.anyOf[i]) return false;
  return true;
}

function parseEgressPolicy(raw, label, allowedKeys) {
  if (!isRecord(raw)) throw new TypeError(`browser reflection ${label} must be a plain object`);
  assertOnlyKeys(raw, allowedKeys, label);
  const returnCaps = parseCapList(raw.returnCaps, `${label}.returnCaps`);
  const resultBrand = raw.resultBrand !== undefined ? parseNonEmptyString(raw.resultBrand, `${label}.resultBrand`) : null;
  for (const flag of ['callableReturn', 'passableFnReturn', 'opaqueReturn', 'declassifyReturn', 'acceptsOpaque']) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
      throw new TypeError(`browser reflection ${label}.${flag} must be a boolean`);
    }
  }
  const callableReturn = raw.callableReturn === true;
  const passableFnReturn = raw.passableFnReturn === true;
  const opaqueReturn = raw.opaqueReturn === true;
  const declassifyReturn = raw.declassifyReturn === true;
  if (opaqueReturn && (returnCaps !== 0 || callableReturn || passableFnReturn || resultBrand !== null || declassifyReturn)) {
    throw new TypeError(`browser reflection ${label} cannot combine opaqueReturn with return grants`);
  }
  const awaitPolicy = raw.awaitPolicy !== undefined
    ? parseEgressPolicy(raw.awaitPolicy, `${label}.awaitPolicy`, ALLOWED_EGRESS_KEYS) : null;
  const argBrands = allowedKeys.has('argBrands') ? parsePositionalMap(raw.argBrands, `${label}.argBrands`, parseArgBrandSpec) : null;
  const argCaps = allowedKeys.has('argCaps') ? parsePositionalMap(raw.argCaps, `${label}.argCaps`, parseCapList) : null;
  const explicit = new Set();
  for (const k of Object.keys(raw)) if (raw[k] !== undefined) explicit.add(k);
  return {
    returnCaps, resultBrand, callableReturn, passableFnReturn, opaqueReturn,
    declassifyReturn, acceptsOpaque: raw.acceptsOpaque === true,
    awaitPolicy, argBrands, argCaps, _explicit: explicit,
  };
}

function findProtoDescriptor(startObj, member) {
  for (let cur = startObj, depth = 0;
      cur !== null && cur !== undefined && cur !== Object.prototype && cur !== Function.prototype && depth < 32;
      cur = reflectGetPrototypeOf(cur), depth++) {
    const desc = reflectGetOwnPropertyDescriptor(cur, member);
    if (desc !== undefined) return {owner: cur, desc};
  }
  return undefined;
}

function assertUnshadowedOwner(target, owner, member) {
  if (target === owner) return;
  let cur = target, depth = 0;
  while (cur !== null && cur !== undefined && cur !== owner && depth < 32) {
    if (reflectGetOwnPropertyDescriptor(cur, member) !== undefined) {
      throw failure('CAPABILITY', `browser reflection member '${member}' is shadowed`);
    }
    cur = reflectGetPrototypeOf(cur);
    depth++;
  }
  if (cur !== owner) throw failure('CAPABILITY', `browser reflection member '${member}' descriptor owner was not reached`);
}

function sameMap(a, b, eq = Object.is) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) if (!b.has(k) || !eq(b.get(k), v)) return false;
  return true;
}

function samePolicy(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.dispatch === b.dispatch && a.owner === b.owner && a.fn === b.fn &&
    a.get === b.get && a.set === b.set && Object.is(a.value, b.value) &&
    a.createOwn === b.createOwn && a.optional === b.optional && a.returnCaps === b.returnCaps &&
    a.resultBrand === b.resultBrand && a.callableReturn === b.callableReturn &&
    a.passableFnReturn === b.passableFnReturn && a.opaqueReturn === b.opaqueReturn &&
    a.declassifyReturn === b.declassifyReturn && a.acceptsOpaque === b.acceptsOpaque &&
    a.ownership === b.ownership && a.signalArg === b.signalArg && a.signalProp === b.signalProp &&
    samePolicy(a.awaitPolicy, b.awaitPolicy) && sameMap(a.argBrands, b.argBrands, sameArgBrandSpec) && sameMap(a.argCaps, b.argCaps);
}

function mergeMapRule(map, key, rule, label) {
  const prev = map.get(key);
  if (!prev) map.set(key, rule);
  else if (!samePolicy(prev, rule)) throw new TypeError(`browser reflection has conflicting ${label} policies for '${key}'`);
}

function parseAsyncFields(raw, label) {
  const ownership = raw.ownership ?? 'detachable';
  if (ownership !== 'detachable' && ownership !== 'retained') {
    throw new TypeError(`browser reflection ${label}.ownership must be 'detachable' or 'retained'`);
  }
  let signalArg = null;
  if (raw.signalArg !== undefined && raw.signalArg !== null) {
    if (typeof raw.signalArg !== 'number' || !Number.isSafeInteger(raw.signalArg) || raw.signalArg < 0) {
      throw new TypeError(`browser reflection ${label}.signalArg must be a non-negative safe integer or null`);
    }
    signalArg = raw.signalArg;
  }
  const signalProp = raw.signalProp ?? 'signal';
  if (typeof signalProp !== 'string' || !signalProp || FORBIDDEN_MEMBERS.has(signalProp)) {
    throw new TypeError(`browser reflection ${label}.signalProp must be a valid non-forbidden property name`);
  }
  return {ownership, signalArg, signalProp};
}

function pickKeys(src, keys) {
  const out = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

function compileMemberRule(rawEntry, opName, anchorKind, anchorObj, isStatic) {
  const isAsync = opName === 'invokeAsync', isInvoke = opName === 'invoke' || isAsync;
  let name, rawObj;
  if (typeof rawEntry === 'string') { name = rawEntry; rawObj = {}; }
  else if (isRecord(rawEntry) && typeof rawEntry.name === 'string') { name = rawEntry.name; rawObj = rawEntry; }
  else throw new TypeError(`browser reflection ${opName} entries must be strings or descriptor objects`);
  if (!name || FORBIDDEN_MEMBERS.has(name)) throw new TypeError(`browser reflection member '${name}' is forbidden`);
  const allowed = new Set(['name', ...ALLOWED_MEMBER_BASE_KEYS]);
  if (isInvoke) allowed.add('own');
  if (opName === 'set') { allowed.add('createOwn'); allowed.add('accessor'); }
  if (opName === 'get') { allowed.add('accessor'); allowed.add('optional'); }
  if (isAsync) { allowed.add('ownership'); allowed.add('signalArg'); allowed.add('signalProp'); }
  assertOnlyKeys(rawObj, allowed, `${opName}('${name}')`);
  for (const flag of ['own', 'createOwn', 'accessor', 'optional']) {
    if (rawObj[flag] !== undefined && typeof rawObj[flag] !== 'boolean') {
      throw new TypeError(`browser reflection ${opName}('${name}').${flag} must be a boolean`);
    }
  }
  const egress = parseEgressPolicy(pickKeys(rawObj, ALLOWED_MEMBER_BASE_KEYS), `${opName}('${name}')`, ALLOWED_MEMBER_BASE_KEYS);
  const asyncMeta = isAsync ? parseAsyncFields(rawObj, `${opName}('${name}')`) : {ownership: undefined, signalArg: undefined, signalProp: undefined};
  let dispatch, owner = null, fn = null, get = null, set = null, value = undefined, createOwn = rawObj.createOwn === true, optional = rawObj.optional === true;

  if (anchorKind === 'nominal') {
    dispatch = isInvoke ? 'own-method' : 'own-data';
  } else if (anchorKind === 'target') {
    const desc = reflectGetOwnPropertyDescriptor(anchorObj, name);
    if (isInvoke) {
      if (rawObj.own === true) dispatch = 'own-method';
      else {
        if (!desc || !('value' in desc) || typeof desc.value !== 'function' || FORBIDDEN_FUNCTIONS.has(desc.value)) {
          throw new TypeError(`browser reflection target invoke '${name}' requires an own data function`);
        }
        dispatch = 'pinned-method'; owner = anchorObj; fn = desc.value;
      }
    } else if (desc && ('get' in desc || 'set' in desc)) {
      if (rawObj.accessor !== true) throw new TypeError(`browser reflection target member '${name}' is an accessor; declare accessor: true explicitly`);
      if (opName === 'get') {
        if (typeof desc.get !== 'function') throw new TypeError(`browser reflection target getter '${name}' has no getter`);
        dispatch = 'pinned-getter'; owner = anchorObj; get = desc.get;
      } else {
        if (typeof desc.set !== 'function') throw new TypeError(`browser reflection target setter '${name}' has no setter`);
        dispatch = 'pinned-setter'; owner = anchorObj; set = desc.set;
      }
    } else dispatch = 'own-data';
  } else {
    const startObj = isStatic ? anchorObj : (anchorKind === 'ctor' ? anchorObj.prototype : anchorObj);
    const found = findProtoDescriptor(startObj, name);
    if (isInvoke) {
      if (rawObj.own === true) dispatch = 'own-method';
      else {
        if (!found || !('value' in found.desc) || typeof found.desc.value !== 'function' || FORBIDDEN_FUNCTIONS.has(found.desc.value)) {
          throw new TypeError(`browser reflection ${opName} '${name}' must resolve to a non-forbidden prototype data function`);
        }
        dispatch = 'pinned-method'; owner = found.owner; fn = found.desc.value;
      }
    } else if (found && ('get' in found.desc || 'set' in found.desc)) {
      if (opName === 'get') {
        if (typeof found.desc.get !== 'function') throw new TypeError(`browser reflection get '${name}' has no prototype getter`);
        dispatch = 'pinned-getter'; owner = found.owner; get = found.desc.get;
      } else {
        if (typeof found.desc.set !== 'function') throw new TypeError(`browser reflection set '${name}' cannot target a getter-only prototype property`);
        dispatch = 'pinned-setter'; owner = found.owner; set = found.desc.set;
      }
    } else if (found && 'value' in found.desc) {
      if (opName === 'get') {
        if (typeof found.desc.value === 'function' && !egress.callableReturn && !egress.passableFnReturn) {
          throw new TypeError(`browser reflection get '${name}' cannot expose a prototype function without callableReturn/passableFnReturn`);
        }
        dispatch = 'proto-data'; owner = found.owner; value = found.desc.value;
      } else {
        if (found.desc.writable !== true) throw new TypeError(`browser reflection set '${name}' cannot target a non-writable prototype data property`);
        dispatch = 'own-data'; createOwn = true;
      }
    } else dispatch = 'own-data';
  }
  return {name, dispatch, owner, fn, get, set, value, createOwn, optional, ...egress, ...asyncMeta};
}

function compileReflectionManifest(raw) {
  if (raw === undefined) return undefined;
  const manifests = isRecord(raw) ? [raw] : (Array.isArray(raw) && raw.length > 0 && raw.every(isRecord) ? raw : null);
  if (!manifests) throw new TypeError('browser reflection must be a version-1 manifest object or non-empty array of manifests');
  const byPrototype = new Map(), byCtor = new Map(), byTarget = new Map(), byNominal = new Map();
  const bindingCaps = new Map(), bindingPolicies = new Map(), bindingsAsync = new Map();
  const nominalRefs = [];
  const getOrInit = (map, key, init) => { let v = map.get(key); if (!v) { v = init(); map.set(key, v); } return v; };
  const newBrand = () => ({get: new Map(), set: new Map(), invoke: new Map(), invokeAsync: new Map()});
  const newCtor = () => ({construct: null, instanceof: false, call: false, staticGet: new Map(), staticSet: new Map(), staticInvoke: new Map(), staticInvokeAsync: new Map()});
  const collectRefs = (p, label) => {
    if (!p) return;
    if (p.resultBrand) nominalRefs.push([p.resultBrand, `${label}.resultBrand`]);
    if (p.awaitPolicy?.resultBrand) nominalRefs.push([p.awaitPolicy.resultBrand, `${label}.awaitPolicy.resultBrand`]);
    if (p.argBrands) for (const [pos, spec] of p.argBrands) for (const b of spec.anyOf) nominalRefs.push([b, `${label}.argBrands[${pos}]`]);
  };
  for (const manifest of manifests) {
    assertOnlyKeys(manifest, ALLOWED_MANIFEST_KEYS, 'manifest');
    if (manifest.version !== 1) throw new TypeError('browser reflection manifest version must be 1');
    if (manifest.brands !== undefined) {
      if (!Array.isArray(manifest.brands)) throw new TypeError('browser reflection brands must be an array');
      for (const brand of manifest.brands) {
        if (!isRecord(brand)) throw new TypeError('browser reflection brand entry must be a plain object');
        assertOnlyKeys(brand, ALLOWED_BRAND_KEYS, 'brand');
        if (brand.id !== undefined && typeof brand.id !== 'string') throw new TypeError('browser reflection brand.id must be a string');
        const anchors = ['ctor', 'prototype', 'target', 'nominal'].filter(k => brand[k] !== undefined);
        if (anchors.length !== 1) throw new TypeError('browser reflection brand must specify exactly one of ctor, prototype, target, or nominal');
        const anchorKind = anchors[0], anchorObj = brand[anchorKind];
        if (anchorKind !== 'ctor') {
          for (const k of ['construct', 'instanceof', 'call', 'staticGet', 'staticSet', 'staticInvoke', 'staticInvokeAsync']) {
            if (brand[k] !== undefined) throw new TypeError(`browser reflection ${k} is only valid on a ctor brand`);
          }
        }
        let table;
        if (anchorKind === 'ctor') {
          if (typeof anchorObj !== 'function' || FORBIDDEN_CTORS.has(anchorObj) ||
              typeof anchorObj.prototype !== 'object' || anchorObj.prototype === null ||
              anchorObj.prototype === Object.prototype || anchorObj.prototype === Function.prototype) {
            throw new TypeError('browser reflection ctor anchor is invalid or forbidden');
          }
          table = getOrInit(byPrototype, anchorObj.prototype, newBrand);
          const ctorTable = getOrInit(byCtor, anchorObj, newCtor);
          if (brand.construct !== undefined && brand.construct !== false) {
            const cPolicy = brand.construct === true ? parseEgressPolicy({}, 'construct', ALLOWED_CONSTRUCT_KEYS)
              : (isRecord(brand.construct) ? parseEgressPolicy(brand.construct, 'construct', ALLOWED_CONSTRUCT_KEYS) : null);
            if (!cPolicy) throw new TypeError('browser reflection brand.construct must be a boolean or policy object');
            collectRefs(cPolicy, 'construct');
            if (ctorTable.construct && !samePolicy(ctorTable.construct, cPolicy)) {
              throw new TypeError('browser reflection has conflicting construct policies');
            }
            ctorTable.construct = cPolicy;
          }
          for (const flag of ['instanceof', 'call']) {
            if (brand[flag] !== undefined && typeof brand[flag] !== 'boolean') {
              throw new TypeError(`browser reflection brand.${flag} must be a boolean`);
            }
            if (brand[flag]) ctorTable[flag] = true;
          }
          for (const [field, opName] of [['staticGet', 'get'], ['staticSet', 'set'], ['staticInvoke', 'invoke'], ['staticInvokeAsync', 'invokeAsync']]) {
            if (brand[field] === undefined) continue;
            if (!Array.isArray(brand[field])) throw new TypeError(`browser reflection ${field} must be an array`);
            for (const entry of brand[field]) {
              const rule = compileMemberRule(entry, opName, 'ctor', anchorObj, true);
              collectRefs(rule, `${field}('${rule.name}')`);
              mergeMapRule(ctorTable[field], rule.name, rule, field);
            }
          }
        } else if (anchorKind === 'prototype') {
          if (anchorObj === null || typeof anchorObj !== 'object' || anchorObj === Object.prototype || anchorObj === Function.prototype) {
            throw new TypeError('browser reflection prototype anchor is invalid or forbidden');
          }
          table = getOrInit(byPrototype, anchorObj, newBrand);
        } else if (anchorKind === 'target') {
          if (anchorObj === null || (typeof anchorObj !== 'object' && typeof anchorObj !== 'function') ||
              anchorObj === globalThis || FORBIDDEN_CTORS.has(anchorObj)) {
            throw new TypeError('browser reflection target anchor is invalid or forbidden');
          }
          table = getOrInit(byTarget, anchorObj, newBrand);
        } else {
          table = getOrInit(byNominal, parseNonEmptyString(anchorObj, 'nominal'), newBrand);
        }
        for (const opName of ['get', 'set', 'invoke', 'invokeAsync']) {
          if (brand[opName] === undefined) continue;
          if (!Array.isArray(brand[opName])) throw new TypeError(`browser reflection ${opName} must be an array`);
          for (const entry of brand[opName]) {
            const rule = compileMemberRule(entry, opName, anchorKind, anchorObj, false);
            collectRefs(rule, `${opName}('${rule.name}')`);
            mergeMapRule(table[opName], rule.name, rule, opName);
          }
        }
      }
    }
    if (manifest.bindingCaps !== undefined) {
      if (!isRecord(manifest.bindingCaps)) throw new TypeError('browser reflection bindingCaps must be a plain object');
      for (const [name, rawCap] of Object.entries(manifest.bindingCaps)) {
        if (!isRecord(rawCap)) throw new TypeError(`browser reflection bindingCaps.${name} must be a plain object`);
        assertOnlyKeys(rawCap, ALLOWED_BINDING_CAPS_KEYS, `bindingCaps.${name}`);
        if (rawCap.construct !== undefined && typeof rawCap.construct !== 'boolean') {
          throw new TypeError(`browser reflection bindingCaps.${name}.construct must be a boolean`);
        }
        const caps = parseCapList(rawCap.caps, `bindingCaps.${name}.caps`);
        const nominalBrand = rawCap.nominalBrand !== undefined ? parseNonEmptyString(rawCap.nominalBrand, `bindingCaps.${name}.nominalBrand`) : null;
        if (nominalBrand) nominalRefs.push([nominalBrand, `bindingCaps.${name}.nominalBrand`]);
        const awaitPolicy = rawCap.awaitPolicy !== undefined ? parseEgressPolicy(rawCap.awaitPolicy, `bindingCaps.${name}.awaitPolicy`, ALLOWED_EGRESS_KEYS) : null;
        collectRefs(awaitPolicy, `bindingCaps.${name}.awaitPolicy`);
        const compiled = {caps, nominalBrand, construct: rawCap.construct, awaitPolicy};
        const prev = bindingCaps.get(name);
        if (!prev) bindingCaps.set(name, compiled);
        else if (prev.caps !== compiled.caps || prev.nominalBrand !== compiled.nominalBrand ||
            prev.construct !== compiled.construct || !samePolicy(prev.awaitPolicy, compiled.awaitPolicy)) {
          throw new TypeError(`browser reflection has conflicting bindingCaps for '${name}'`);
        }
      }
    }
    if (manifest.bindingPolicies !== undefined) {
      if (!isRecord(manifest.bindingPolicies)) throw new TypeError('browser reflection bindingPolicies must be a plain object');
      for (const [name, rawPol] of Object.entries(manifest.bindingPolicies)) {
        const compiled = parseEgressPolicy(rawPol, `bindingPolicies.${name}`, ALLOWED_BINDING_POLICY_KEYS);
        collectRefs(compiled, `bindingPolicies.${name}`);
        mergeMapRule(bindingPolicies, name, compiled, 'bindingPolicies');
      }
    }
    if (manifest.bindingsAsync !== undefined) {
      if (!isRecord(manifest.bindingsAsync)) throw new TypeError('browser reflection bindingsAsync must be a plain object');
      for (const [name, rawPol] of Object.entries(manifest.bindingsAsync)) {
        if (!isRecord(rawPol)) throw new TypeError(`browser reflection bindingsAsync.${name} must be a plain object`);
        assertOnlyKeys(rawPol, ALLOWED_BINDING_ASYNC_KEYS, `bindingsAsync.${name}`);
        const compiled = {
          ...parseEgressPolicy(pickKeys(rawPol, ALLOWED_ASYNC_BASE_KEYS), `bindingsAsync.${name}`, ALLOWED_ASYNC_BASE_KEYS),
          ...parseAsyncFields(rawPol, `bindingsAsync.${name}`),
        };
        collectRefs(compiled, `bindingsAsync.${name}`);
        mergeMapRule(bindingsAsync, name, compiled, 'bindingsAsync');
      }
    }
  }
  for (const [brandName, label] of nominalRefs) {
    if (!byNominal.has(brandName)) throw new TypeError(`browser reflection ${label} references undeclared nominal brand '${brandName}'`);
  }
  // W1-C1: Normalize binding security predicates across bindingPolicies & bindingsAsync
  // so sync hostCall/START/LISTEN and async CALL_ASYNC enforce identical authority.
  const mergePosMap = (a, b, label, eq = Object.is) => {
    if (!a && !b) return null;
    const out = new Map(a ?? []);
    if (b) {
      for (const [pos, val] of b) {
        if (out.has(pos) && !eq(out.get(pos), val)) {
          throw new TypeError(`browser reflection has conflicting ${label}[${pos}] across bindingPolicies and bindingsAsync`);
        }
        out.set(pos, val);
      }
    }
    return out.size ? out : null;
  };
  const sharedFields = ['acceptsOpaque', 'returnCaps', 'resultBrand', 'callableReturn', 'passableFnReturn', 'opaqueReturn', 'awaitPolicy'];
  const allBindingNames = new Set([...bindingPolicies.keys(), ...bindingsAsync.keys()]);
  for (const name of allBindingNames) {
    const bp = bindingPolicies.get(name), ba = bindingsAsync.get(name);
    if (bp && !ba) {
      bindingsAsync.set(name, {...bp, ownership: 'detachable', signalArg: null, signalProp: 'signal'});
    } else if (!bp && ba) {
      bindingPolicies.set(name, {...ba, declassifyReturn: false});
    } else {
      const merged = {
        argBrands: mergePosMap(bp.argBrands, ba.argBrands, `binding '${name}' argBrands`, sameArgBrandSpec),
        argCaps: mergePosMap(bp.argCaps, ba.argCaps, `binding '${name}' argCaps`),
      };
      for (const k of sharedFields) {
        const inBp = bp._explicit.has(k), inBa = ba._explicit.has(k);
        if (inBp && inBa) {
          const eq = k === 'awaitPolicy' ? samePolicy(bp[k], ba[k]) : bp[k] === ba[k];
          if (!eq) throw new TypeError(`browser reflection has conflicting ${k} across bindingPolicies and bindingsAsync for '${name}'`);
          merged[k] = bp[k];
        } else {
          merged[k] = inBp ? bp[k] : (inBa ? ba[k] : bp[k]);
        }
      }
      if (merged.opaqueReturn && (merged.returnCaps !== 0 || merged.callableReturn ||
          merged.passableFnReturn || merged.resultBrand !== null || bp.declassifyReturn)) {
        throw new TypeError(`browser reflection binding '${name}' cannot combine opaqueReturn with return grants across bindingPolicies and bindingsAsync`);
      }
      bindingPolicies.set(name, {...merged, declassifyReturn: bp.declassifyReturn});
      bindingsAsync.set(name, {...merged, declassifyReturn: bp.declassifyReturn,
        ownership: ba.ownership, signalArg: ba.signalArg, signalProp: ba.signalProp});
    }
  }
  return {byPrototype, byCtor, byTarget, byNominal, bindingCaps, bindingPolicies, bindingsAsync};
}

// Only manifest strings enter this index. It supplies text, never a rule or a
// target: every call still checks capabilities, owners and shadowing afresh.
const maxIndexedName = 64;
function memberFingerprint(length, first, middle, last) {
  return (length << 24) | (first << 16) | (middle << 8) | last;
}

function indexMemberNames(reflection) {
  const names = new Map();
  function add(rules) {
    for (const name of rules.keys()) {
      const n = name.length;
      if (n > maxIndexedName || /[^\x00-\x7f]/.test(name)) continue;
      const key = memberFingerprint(n, stringCharCodeAt(name, 0),
        stringCharCodeAt(name, n >> 1), stringCharCodeAt(name, n - 1));
      const bucket = names.get(key);
      if (bucket === undefined) names.set(key, [name]);
      else if (bucket && !bucket.includes(name)) {
        // Don't turn a large set of collisions into a linear scan per call.
        if (bucket.length === 8) names.set(key, null);
        else bucket.push(name);
      }
    }
  }
  for (const table of [reflection.byPrototype, reflection.byTarget, reflection.byNominal]) {
    for (const brand of table.values()) {
      add(brand.get);
      add(brand.set);
      add(brand.invoke);
    }
  }
  for (const ctor of reflection.byCtor.values()) {
    add(ctor.staticGet);
    add(ctor.staticSet);
    add(ctor.staticInvoke);
  }
  return names;
}

// Array.from defines own dense slots, even in the presence of inherited
// numeric setters. No host operation ever receives either array by reference.
function invokeFrame(length) {
  const shape = {__proto__: null, length};
  return {
    values: arrayFrom(shape), entries: arrayFrom(shape), firstKind: 0,
    callables: null, newSyncCallables: null, optionArgIndices: null,
  };
}

function checkedInteger(value) {
  if (value < -(1n << 63n) || value >= 1n << 63n) {
    throw new TypeError('browser integer argument must be a signed i64 BigInt');
  }
  return value;
}

function prepareAsyncSignal(callArgs, optionArgIndices, argOffset, policy) {
  if (policy.signalArg === null || policy.signalArg === undefined) return {controller: undefined, cancelFn: undefined};
  const k = policy.signalArg, prop = policy.signalProp || 'signal';
  if (k >= callArgs.length || callArgs[k] === null || callArgs[k] === undefined) {
    while (callArgs.length <= k) callArgs.push(undefined);
    const controller = new NativeAbortController(), bag = objectCreate(null);
    objectDefineProperty(bag, prop, {__proto__: null, value: controller.signal, enumerable: true, writable: true, configurable: true});
    callArgs[k] = bag;
    return {controller, cancelFn: () => controller.abort()};
  }
  if (optionArgIndices?.has(k + argOffset)) {
    const bag = callArgs[k];
    if (objectHasOwn(bag, prop)) return {controller: undefined, cancelFn: undefined};
    const controller = new NativeAbortController();
    objectDefineProperty(bag, prop, {__proto__: null, value: controller.signal, enumerable: true, writable: true, configurable: true});
    return {controller, cancelFn: () => controller.abort()};
  }
  throw new TypeError('browser invoke_async signalArg requires an options bag or nil');
}

// --- §3.5B Coalescing DOM Event, rAF, and ResizeObserver SDK sources ---
function validateAbortSignal(signal, label) {
  if (signal === undefined || signal === null) return undefined;
  if (typeof NativeAbortSignal === 'function' ? !(signal instanceof NativeAbortSignal)
      : (typeof signal !== 'object' || typeof signal.addEventListener !== 'function' ||
         typeof signal.removeEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
    throw new TypeError(`${label} signal must be an AbortSignal`);
  }
  return signal;
}

const ALLOWED_RAF_OPTS = new Set(['signal']);
function rafSource(control, _entries, rawOptions) {
  if (rawOptions !== undefined && rawOptions !== null && !isRecord(rawOptions)) throw new TypeError('titan:raf options must be a plain object or nil');
  if (rawOptions) assertOnlyKeys(rawOptions, ALLOWED_RAF_OPTS, 'titan:raf options');
  const signal = validateAbortSignal(rawOptions?.signal, 'titan:raf');
  if (typeof globalThis.requestAnimationFrame !== 'function' || typeof globalThis.cancelAnimationFrame !== 'function') {
    throw new RangeError('titan:raf requires requestAnimationFrame and cancelAnimationFrame');
  }
  if (signal?.aborted) { control.markPreAborted(); return () => {}; }
  const slotState = {entry: null, raw: undefined}, mergeRaf = (prev, next) => [next[0], prev[1] + 1n];
  control.registerCoalesceSlot(slotState);
  let frameId, stopped = false, attachedDone = false, abortedDuringAttach = false, onAbort;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (frameId !== undefined) { const id = frameId; frameId = undefined; try { globalThis.cancelAnimationFrame(id); } catch {} }
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} onAbort = undefined; }
  };
  const onFrame = ts => {
    if (stopped) return;
    frameId = undefined;
    control.emitCoalesced(slotState, [Number(ts), 0n], mergeRaf, null);
    if (!stopped) frameId = globalThis.requestAnimationFrame(onFrame);
  };
  if (signal) {
    onAbort = () => {
      if (!attachedDone) { abortedDuringAttach = true; cleanup(); return; }
      cleanup();
      control.terminate(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
  }
  try {
    frameId = globalThis.requestAnimationFrame(onFrame);
    if (abortedDuringAttach || signal?.aborted) {
      if (frameId !== undefined) { const id = frameId; frameId = undefined; try { globalThis.cancelAnimationFrame(id); } catch {} }
      cleanup();
      control.markPreAborted();
      return () => {};
    }
    attachedDone = true;
  } catch (cause) { cleanup(); throw cause; }
  return cleanup;
}

const ALLOWED_RESIZE_OPTS = new Set(['box', 'signal']);
const ALLOWED_RESIZE_BOXES = new Set(['content-box', 'border-box', 'device-pixel-content-box']);
function resizeSource(control, entries, target, rawOptions) {
  if (!entries[0] || (entries[0].rights & CAP_DOM_OBSERVE) === 0) throw failure('CAPABILITY', 'titan:resize target lacks domObserve capability');
  if (typeof globalThis.Element !== 'function' || !(target instanceof globalThis.Element)) throw new TypeError('titan:resize target must be a DOM Element');
  if (rawOptions !== undefined && rawOptions !== null && !isRecord(rawOptions)) throw new TypeError('titan:resize options must be a plain object or nil');
  if (rawOptions) assertOnlyKeys(rawOptions, ALLOWED_RESIZE_OPTS, 'titan:resize options');
  let box;
  if (rawOptions?.box !== undefined && rawOptions.box !== null) {
    if (typeof rawOptions.box !== 'string' || !ALLOWED_RESIZE_BOXES.has(rawOptions.box)) {
      throw new TypeError('titan:resize box must be content-box, border-box, or device-pixel-content-box');
    }
    box = rawOptions.box;
  }
  const signal = validateAbortSignal(rawOptions?.signal, 'titan:resize');
  if (typeof globalThis.ResizeObserver !== 'function') throw new RangeError('titan:resize requires ResizeObserver');
  if (signal?.aborted) { control.markPreAborted(); return () => {}; }
  const slotState = {entry: null, raw: undefined};
  control.registerCoalesceSlot(slotState);
  let observer, stopped = false, attachedDone = false, abortedDuringAttach = false, onAbort;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (observer) { const obs = observer; observer = undefined; try { obs.disconnect(); } catch {} }
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} onAbort = undefined; }
  };
  observer = new globalThis.ResizeObserver(list => {
    if (stopped || !list?.length) return;
    const last = list[list.length - 1], cr = last.contentRect;
    const cw = Number(cr?.width ?? 0), ch = Number(cr?.height ?? 0);
    const bs = Array.isArray(last.borderBoxSize) ? last.borderBoxSize[0] : last.borderBoxSize;
    control.emitCoalesced(slotState, [cw, ch, Number(bs?.inlineSize ?? cw), Number(bs?.blockSize ?? ch), Number(globalThis.devicePixelRatio || 1)], null, null);
  });
  if (signal) {
    onAbort = () => {
      if (!attachedDone) { abortedDuringAttach = true; cleanup(); return; }
      cleanup();
      control.terminate(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
  }
  try {
    observer.observe(target, box ? {box} : undefined);
    if (abortedDuringAttach || signal?.aborted) {
      cleanup();
      control.markPreAborted();
      return () => {};
    }
    attachedDone = true;
  } catch (cause) { cleanup(); throw cause; }
  return cleanup;
}

const ALLOWED_DOM_CONFIG_KEYS = new Set(['maxQueue', 'signal']);
const ALLOWED_DOM_SPEC_KEYS = new Set([
  'type', 'coalesce', 'passive', 'capture', 'preventDefault', 'preventCodes',
  'stopPropagation', 'ignoreSelector', 'ignoreSkipsEmit', 'matchSelector', 'extractAttr',
]);
const REPLACE_DEFAULT_EVENTS = new Set(['pointermove', 'mousemove', 'touchmove', 'scroll']);
const KEYBOARD_EVENTS = new Set(['keydown', 'keyup']);
const POINTER_EVENTS = new Set([
  'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
  'pointerenter', 'pointerleave', 'pointerover', 'pointerout',
  'gotpointercapture', 'lostpointercapture',
  'mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
]);
const INPUT_EVENTS = new Set(['input', 'change']);
const COMPOSITION_EVENTS = new Set(['compositionstart', 'compositionupdate', 'compositionend']);
// `InputEvent.data` / `CompositionEvent.data`: the DOM string, or null (Titan nil).
const eventData = ev => typeof ev?.data === 'string' ? ev.data : null;

function mergeWheelTuples(prev, next) {
  if (prev[6] !== next[6]) return null;
  return [next[0], next[1], Boolean(prev[2] || next[2]),
    prev[3] + next[3], prev[4] + next[4], prev[5] + next[5], next[6],
    next[7], next[8], next[9], next[10], next[11], next[12], prev[13] + next[13]];
}

function snapshotDomEvent(type, ev, target, matchedAttr) {
  const ts = Number(ev?.timeStamp ?? 0), prevented = Boolean(ev?.defaultPrevented);
  if (KEYBOARD_EVENTS.has(type)) {
    return [type, ts, prevented, String(ev?.code ?? ''), String(ev?.key ?? ''), Boolean(ev?.repeat),
      Boolean(ev?.shiftKey), Boolean(ev?.ctrlKey), Boolean(ev?.altKey), Boolean(ev?.metaKey),
      Boolean(ev?.isComposing)];
  }
  if (POINTER_EVENTS.has(type)) {
    return [type, ts, prevented, Number(ev?.clientX ?? 0), Number(ev?.clientY ?? 0),
      Number(ev?.button ?? 0), Number(ev?.buttons ?? 0), Number(ev?.pointerId ?? 0), String(ev?.pointerType ?? ''),
      Boolean(ev?.shiftKey), Boolean(ev?.ctrlKey), Boolean(ev?.altKey), Boolean(ev?.metaKey), matchedAttr];
  }
  if (type === 'wheel') {
    return [type, ts, prevented, Number(ev?.deltaX ?? 0), Number(ev?.deltaY ?? 0), Number(ev?.deltaZ ?? 0),
      Number(ev?.deltaMode ?? 0), Number(ev?.clientX ?? 0), Number(ev?.clientY ?? 0),
      Boolean(ev?.shiftKey), Boolean(ev?.ctrlKey), Boolean(ev?.altKey), Boolean(ev?.metaKey), 1];
  }
  if (INPUT_EVENTS.has(type)) {
    const t = ev?.target;
    return [type, ts, prevented, typeof t?.value === 'string' ? t.value : '', Boolean(t?.checked),
      typeof ev?.inputType === 'string' ? ev.inputType : '', matchedAttr, eventData(ev), Boolean(ev?.isComposing)];
  }
  // IME fields are appended after the generic shape: matchedAttr stays fourth.
  if (type === 'beforeinput') {
    return [type, ts, prevented, matchedAttr, eventData(ev),
      typeof ev?.inputType === 'string' ? ev.inputType : '', Boolean(ev?.isComposing)];
  }
  if (COMPOSITION_EVENTS.has(type)) {
    return [type, ts, prevented, matchedAttr, eventData(ev)];
  }
  if (type === 'visibilitychange') {
    const visDoc = target?.ownerDocument ?? (typeof target?.visibilityState === 'string' ? target : globalThis.document);
    return [type, ts, prevented, Boolean(visDoc?.hidden), String(visDoc?.visibilityState ?? '')];
  }
  return [type, ts, prevented, matchedAttr];
}

function domEventsSource(control, entries, target, rawConfig, ...rawSpecs) {
  const targetEntry = entries[0];
  if (!targetEntry || (targetEntry.rights & CAP_DOM_OBSERVE) === 0) throw failure('CAPABILITY', 'titan:dom_events target lacks domObserve capability');
  const NativeEventTarget = globalThis.EventTarget;
  if (target === null || (typeof target !== 'object' && typeof target !== 'function') ||
      typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function' ||
      typeof NativeEventTarget === 'function' && !(target instanceof NativeEventTarget)) {
    throw new TypeError('titan:dom_events target must be an EventTarget');
  }
  if (rawConfig !== undefined && rawConfig !== null && !isRecord(rawConfig)) throw new TypeError('titan:dom_events config must be a plain object or nil');
  if (rawConfig) assertOnlyKeys(rawConfig, ALLOWED_DOM_CONFIG_KEYS, 'titan:dom_events config');
  let maxQueue = 256;
  if (rawConfig?.maxQueue !== undefined && rawConfig.maxQueue !== null) {
    const rawQ = rawConfig.maxQueue, q = typeof rawQ === 'bigint' ? Number(rawQ) : rawQ;
    if ((typeof rawQ !== 'number' && typeof rawQ !== 'bigint') || !Number.isSafeInteger(q) || q < 1 || q > 4096) {
      throw new RangeError('titan:dom_events maxQueue must be an integer from 1 to 4096');
    }
    maxQueue = q;
  }
  const signal = validateAbortSignal(rawConfig?.signal, 'titan:dom_events');
  if (rawSpecs.length < 1 || rawSpecs.length > 32) throw new RangeError('titan:dom_events requires between 1 and 32 event specs');
  let needsPrevent = false, needsExtract = false;
  const specs = [], selectorsToValidate = [];
  for (let i = 0; i < rawSpecs.length; ++i) {
    const raw = rawSpecs[i];
    if (!isRecord(raw)) throw new TypeError(`titan:dom_events spec[${i}] must be a plain object`);
    assertOnlyKeys(raw, ALLOWED_DOM_SPEC_KEYS, `titan:dom_events spec[${i}]`);
    if (typeof raw.type !== 'string' || !raw.type) throw new TypeError(`titan:dom_events spec[${i}].type must be a non-empty string`);
    const type = raw.type;
    const coalesce = (raw.coalesce === undefined || raw.coalesce === null)
      ? (REPLACE_DEFAULT_EVENTS.has(type) ? 'replace' : (type === 'wheel' ? 'accumulate' : 'none')) : raw.coalesce;
    if (coalesce !== 'none' && coalesce !== 'replace' && coalesce !== 'accumulate') {
      throw new TypeError(`titan:dom_events spec[${i}].coalesce must be none, replace, or accumulate`);
    }
    if (coalesce === 'accumulate' && type !== 'wheel') throw new TypeError(`titan:dom_events spec[${i}] accumulate coalescing is only supported for wheel events`);
    for (const flag of ['passive', 'capture', 'preventDefault', 'stopPropagation', 'ignoreSkipsEmit']) {
      if (raw[flag] !== undefined && raw[flag] !== null && typeof raw[flag] !== 'boolean') {
        throw new TypeError(`titan:dom_events spec[${i}].${flag} must be a boolean`);
      }
    }
    const preventDefault = raw.preventDefault === true, stopPropagation = raw.stopPropagation === true;
    let preventCodes = null;
    if (raw.preventCodes !== undefined && raw.preventCodes !== null) {
      if (typeof raw.preventCodes !== 'string' || !raw.preventCodes) throw new TypeError(`titan:dom_events spec[${i}].preventCodes must be a non-empty string`);
      preventCodes = new Set();
      for (const part of raw.preventCodes.split(',')) {
        const code = part.trim();
        if (!code) throw new TypeError(`titan:dom_events spec[${i}].preventCodes contains an empty entry`);
        preventCodes.add(code);
      }
    }
    const willPrevent = preventDefault || preventCodes !== null;
    if (raw.passive === true && willPrevent) throw new TypeError(`titan:dom_events spec[${i}] cannot combine passive: true with preventDefault/preventCodes`);
    const passive = raw.passive !== undefined && raw.passive !== null ? raw.passive : (willPrevent ? false : undefined);
    const optStr = field => {
      if (raw[field] === undefined || raw[field] === null) return null;
      if (typeof raw[field] !== 'string' || !raw[field]) throw new TypeError(`titan:dom_events spec[${i}].${field} must be a non-empty string`);
      return raw[field];
    };
    const ignoreSelector = optStr('ignoreSelector'), matchSelector = optStr('matchSelector'), extractAttr = optStr('extractAttr');
    if (ignoreSelector !== null) selectorsToValidate.push(ignoreSelector);
    if (matchSelector !== null) selectorsToValidate.push(matchSelector);
    if (willPrevent || stopPropagation) needsPrevent = true;
    if (ignoreSelector !== null || matchSelector !== null || extractAttr !== null) needsExtract = true;
    specs.push({
      type, coalesce, passive, capture: raw.capture === true, preventDefault, preventCodes, stopPropagation,
      ignoreSelector, ignoreSkipsEmit: raw.ignoreSkipsEmit ?? true, matchSelector, extractAttr,
    });
  }
  if (needsPrevent && (targetEntry.rights & CAP_DOM_PREVENT) === 0) throw failure('CAPABILITY', 'titan:dom_events target lacks domPrevent capability');
  if (needsExtract && (targetEntry.rights & CAP_DOM_EXTRACT) === 0) throw failure('CAPABILITY', 'titan:dom_events target lacks domExtract capability');
  if (selectorsToValidate.length > 0) {
    const doc = target?.ownerDocument ?? (typeof target?.createDocumentFragment === 'function' ? target : globalThis.document);
    if (!doc || typeof doc.createDocumentFragment !== 'function') throw new RangeError('titan:dom_events CSS selectors require a DOM Document');
    const frag = doc.createDocumentFragment();
    for (const sel of selectorsToValidate) frag.querySelector(sel);
  }
  if (signal?.aborted) { control.markPreAborted(); return () => {}; }
  const limitState = {pending: 0, maxQueue, dropped: 0, overflowEntry: null}, attached = [];
  let stopped = false, attachedDone = false, abortedDuringAttach = false, onAbort;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} onAbort = undefined; }
    for (let i = attached.length - 1; i >= 0; --i) {
      const item = attached[i];
      try { target.removeEventListener(item.type, item.handler, item.opts); } catch {}
    }
    attached.length = 0;
  };
  if (signal) {
    onAbort = () => {
      if (!attachedDone) { abortedDuringAttach = true; cleanup(); return; }
      cleanup();
      control.terminate(signal.reason);
    };
    signal.addEventListener('abort', onAbort, {once: true});
  }
  try {
    for (const spec of specs) {
      const slotState = spec.coalesce !== 'none' ? {entry: null, raw: undefined} : null;
      if (slotState) control.registerCoalesceSlot(slotState);
      const mergeFn = spec.coalesce === 'accumulate' ? mergeWheelTuples : null;
      const handler = ev => {
        if (stopped) return;
        const NativeElement = globalThis.Element;
        let el = null;
        if (typeof NativeElement === 'function') {
          if (ev?.target instanceof NativeElement) el = ev.target;
          else {
            const activeEl = (target?.ownerDocument ?? target?.document)?.activeElement;
            if (activeEl instanceof NativeElement) el = activeEl;
          }
        }
        let ignored = false;
        if (spec.ignoreSelector !== null && el !== null && el.closest(spec.ignoreSelector) !== null) {
          if (spec.ignoreSkipsEmit) return;
          ignored = true;
        }
        const matched = spec.matchSelector !== null ? (el !== null ? el.closest(spec.matchSelector) : null) : el;
        if (spec.matchSelector !== null && matched === null) return;
        if (!ignored && (spec.preventDefault || (spec.preventCodes !== null && spec.preventCodes.has(ev?.code)))) ev.preventDefault();
        if (spec.stopPropagation) ev.stopPropagation();
        const matchedAttr = spec.extractAttr !== null && matched !== null ? matched.getAttribute(spec.extractAttr) : null;
        const tuple = snapshotDomEvent(spec.type, ev, target, matchedAttr);
        if (slotState) control.emitCoalesced(slotState, tuple, mergeFn, limitState);
        else control.emitDiscrete(tuple, limitState);
      };
      const listenerOpts = spec.passive === undefined ? {capture: spec.capture} : {capture: spec.capture, passive: spec.passive};
      target.addEventListener(spec.type, handler, listenerOpts);
      if (abortedDuringAttach || signal?.aborted) {
        try { target.removeEventListener(spec.type, handler, listenerOpts); } catch {}
        cleanup();
        control.markPreAborted();
        return cleanup;
      }
      attached.push({type: spec.type, handler, opts: listenerOpts});
    }
    attachedDone = true;
  } catch (cause) { cleanup(); throw cause; }
  return cleanup;
}

const sdkTrustedListenerFns = new WeakSet([domEventsSource, rafSource, resizeSource]);

const sdkBindings = Object.freeze(Object.assign(objectCreate(null), {
  'titan:timeout': () => timeoutSource,
  'titan:interval': () => intervalSource,
  'titan:fetch': (owner, state) => fetchSource.bind(undefined, owner, state),
  'titan:websocket': (owner, state) => websocketSource.bind(undefined, owner, state),
  'titan:dom_events': () => domEventsSource,
  'titan:raf': () => rafSource,
  'titan:resize': () => resizeSource,
  'titan:driver': (owner, state) => owner.registerDriver.bind(owner, state),
  'titan:stdout': owner => owner.out.write.bind(owner.out),
  'titan:stderr': owner => owner.err.write.bind(owner.err),
  // The embedder's byte source runs under hostInvoke, including synchronous throws.
  'titan:stdin': owner => owner.options.stdin && (owner.processes?.stdinSource ?? (() => ({
    kind: 'detachable', promise: new NativePromise(resolve => resolve(owner.options.stdin())),
  }))),
  'titan:stdio': owner => name => owner.options[name + 'Kind'], // The embedder's declared backings; Titan validates them.
  // The image's filesystem and SQLite runtime (titan-browser-vfs.mjs, titan-browser-sql.mjs).
  'titan:vfs': owner => owner.storage?.vfs ?? vfsUnlinked,
  'titan:sqlite3': (owner, state) => owner.storage?.sql?.binding(state),
  'titan:process': owner => owner.processes?.binding,
  'titan:thread': (owner, state) => owner.threads?.binding(state),
}));

function observe(promise) {
  // Only bridge-owned retirement promises are observed here. User promises
  // returned as opaque BrowserHandle values retain their host rejection semantics.
  promise.catch(() => {});
  return promise;
}

function notifyError(observer, kind, operation, error) {
  try {
    const event = {kind, operation, error};
    if (observer) observer(event);
    else console.error('Titan browser notification failed:', event);
  } catch (cause) {
    return failure('HOST', 'browser notification error observer failed', cause);
  }
}

// Disposal can cancel an uncaptured outcome, not a failure already being cleaned up.
function captureFailure(token, error, fault) {
  if (token.failed) return;
  token.failed = true;
  token.error = error;
  token.failureCaptured = !token.interrupted;
  token.primaryFault = fault;
}

class OutputChannel {
  constructor(sink, stream, host, end) {
    this.sink = sink;
    this.end = end;
    this.stream = stream;
    this.host = host;
    this.queue = [];
    this.inflight = undefined;
    this.terminal = false;
    this.firstFailure = undefined;
    this.latched = undefined;
    this.running = undefined;
    this.pumped = undefined;
  }

  admit(bytes, settled) {
    if (this.terminal) {
      const error = failure('DISPOSED', `browser ${this.stream} stream is disposed`);
      if (settled) settled.reject(error); else this.firstFailure ||= {error};
    } else this.queue.push({bytes, settled});
  }

  // The embedder's sink promise settles this retained SDK write request.
  write(bytes) {
    const settled = deferred();
    this.admit(bytes, settled);
    return {kind: 'retained', promise: settled.promise};
  }

  // A parked relinquish gate starts at most one runner without awaiting it.
  // Pump failures wait for the operation's final flush.
  pump(token) {
    if (this.terminal) return;
    if (this.running || !this.queue.length) return;
    const runner = {token, done: undefined};
    this.running = runner;
    runner.done = this.runPump(runner);
  }

  // The runner retires in the same step as its last take, so the next gate
  // either feeds it or starts another one.
  async runPump(runner) {
    try {
      for (let entry = this.take(runner.token, false); entry; entry = this.take(runner.token, false)) {
        const current = await this.send(runner.token, entry);
        if (current) (this.pumped ||= []).push(current);
      }
    } finally {
      if (this.running === runner) this.running = undefined;
    }
  }

  async flush(token) {
    while (this.running) await this.running.done;
    const failures = await this.flushQueue(token);
    const pumped = this.pumped;
    this.pumped = undefined;
    if (!pumped) return failures;
    if (failures) pumped.push(...failures);
    return pumped;
  }

  // The final flush, after the operation's entries retired, drains the rest.
  async flushQueue(token) {
    let failures;
    for (let entry = this.take(token, true); entry; entry = this.take(token, true)) {
      const current = await this.send(token, entry);
      if (current) (failures ||= []).push(current);
    }
    return failures;
  }

  // The one place a chunk leaves the FIFO for a sink call. The final flush
  // takes every chunk; a pump takes one only while the drive is parked on a
  // relinquish gate. A runner whose sink call settles while the drive runs
  // stops there, and the next gate starts it again, so no sink call starts
  // inside a Wasm import or an internal coroutine handoff.
  take(token, final) {
    if (this.terminal || !this.queue.length || !final && !this.host.pumpable(token)) return undefined;
    return this.queue.shift();
  }

  // A Titan entry settles its request; only C entries fail the operation.
  async send(token, entry) {
    let current;
    try {
      if (entry.bytes === undefined && !this.end) throw new TypeError(`browser ${this.stream} has no end hook`);
      if (this.sink || entry.bytes === undefined) {
        // A separate gate lets disposal detach a forever-pending host sink.
        // The stream then becomes terminal: it can never overlap that call.
        const gate = deferred();
        const cell = {target: gate};
        this.inflight = cell;
        try {
          // A sink is host code: an immediate reverse call from it rejects.
          let result;
          this.host.inHost++;
          try { result = entry.bytes === undefined ? this.end() : this.sink(entry.bytes); }
          finally { this.host.inHost--; }
          relayPromise(sinkResult(result, this.stream, entry.bytes === undefined ? 'end hook' : 'sink'), cell);
          await gate.promise;
        } finally {
          cell.target = undefined;
          this.inflight = undefined;
        }
      }
    } catch (cause) {
      const error = entry.settled || ownFailure(cause, 'DISPOSED') || ownFailure(cause, 'SINK') ? cause :
        failure('SINK', `browser ${this.stream} sink failed`, cause, this.stream);
      current = error === token.interrupted?.error ? token.interrupted : {error};
      if (!entry.settled) { captureFailure(token, error, current); this.latched ||= current; }
    }
    if (entry.settled) {
      const fault = this.latched || current;
      this.latched = undefined;
      if (fault) entry.settled.reject(fault.error); else entry.settled.resolve();
      return;
    }
    if (current && current !== token.primaryFault) this.firstFailure ||= current;
    return current;
  }

  interrupt(error, fault) {
    if (this.inflight) {
      this.terminal = true;
      const target = this.inflight.target;
      this.inflight.target = undefined;
      target?.reject(error);
    }
    this.discard(error, fault);
  }

  discard(error, fault) {
    for (const entry of this.queue) {
      if (entry.settled) entry.settled.reject(error);
      else if (error.code === 'TITAN_BROWSER_DISPOSED' && entry.bytes.length) this.firstFailure ||= fault || {error};
    }
    this.queue = [];
  }

  takeDrain() {
    const drain = {
      sink: this.terminal ? undefined : this.sink,
      stream: this.stream,
      entries: this.queue,
      failure: this.firstFailure,
    };
    this.sink = this.end = this.latched = undefined;
    this.queue = [];
    this.firstFailure = undefined;
    return drain;
  }
}

// The argument contains copied bytes, a sink and status only. In particular,
// this function must never become an async instance method or close over one.
async function drainOutput(drain) {
  let first = drain.failure;
  let failures = first ? [first] : undefined;
  for (const entry of drain.entries) {
    try {
      if (drain.sink) await sinkResult(drain.sink(entry.bytes), drain.stream);
    } catch (cause) {
      const error = ownFailure(cause, 'SINK') ? cause :
        failure('SINK', `browser ${drain.stream} sink failed`, cause, drain.stream);
      const current = {error};
      first ||= current;
      (failures ||= []).push(current);
    }
  }
  drain.sink = undefined;
  drain.entries = [];
  return failures;
}

async function finishDisposal(disposal) {
  const failures = await Promise.all(disposal.drains.map(drainOutput));
  let first = disposal.failure;
  for (const stream of failures) {
    if (!stream) continue;
    for (const fault of stream) {
      if (!first) first = fault;
      else if (!fault.observed) notifyError(disposal.observer, 'cleanup', 'dispose', fault.error);
      fault.observed = true;
    }
  }
  disposal.drains = [];
  disposal.observer = undefined;
  if (first) throw first.error;
}

class CallableView {
  call(...args) {
    const record = wrapperRecords.get(this);
    return record?.owner ? record.owner.call(this, args) :
      Promise.reject(failure('DISPOSED', 'browser callable is disposed'));
  }

  callTask(args = [], options = {}) {
    const record = wrapperRecords.get(this);
    return record?.owner ? record.owner.callTask(this, args, options) :
      Promise.reject(failure('DISPOSED', 'browser callable is disposed'));
  }

  release() {
    const record = wrapperRecords.get(this);
    record?.owner?.releaseCallable(record);
  }
}

function announceDrain(owner) {
  owner.drainAnnouncement = false;
  if (owner.active || owner.closing || owner.terminal || owner.drainAnnounced ||
      !owner.options?.requestDrain || !owner.queue.some(entry => entry.kind !== 'call')) return;
  owner.drainAnnounced = true;
  try { owner.options.requestDrain(); }
  catch (cause) { owner.reportNotification('callback', 'requestDrain', cause); }
}

// A call queued during a drive that ended before delivering it runs at the
// next safe point as an ordinary idle call, in queue order.
function runQueuedCall(owner) {
  owner.callsScheduled = false;
  if (owner.active || owner.closing || owner.terminal || owner.inHost) return;
  const index = owner.queue.findIndex(entry => entry.kind === 'call');
  if (index !== -1) owner.runQueued(owner.queue.splice(index, 1)[0]);
}

class BrowserOwner {
  constructor(factory, options, image) {
    this.factory = factory;
    this.options = options;
    this.image = image;
    this.module = undefined;
    this.lastTrace = undefined;
    this.backend = undefined;
    this.state = 'created';
    this.active = undefined;
    this.initialized = undefined;
    this.initializationFailure = undefined;
    this.initializationSucceeded = false;
    this.disposed = undefined;
    this.rejectDisposal = undefined;
    this.closing = false;
    this.pageHide = undefined;
    this.unloading = false;
    this.abandoned = undefined;
    this.mainStarted = false;
    this.terminal = undefined;
    this.abortSeen = false;
    this.originalTrap = undefined;
    this.operationId = 0n;
    this.pending = undefined;
    this.queue = [];
    this.callables = new Map();
    this.syncCallables = new Map();
    this.reflection = options.reflection;
    this.memberNames = this.reflection && indexMemberNames(this.reflection);
    this.memoryViews = undefined;
    this.invokeFrames = undefined;
    this.hostOpDepth = 0;
    this.slots = new Map();
    this.freeSlots = [];
    this.nextSlot = 1;
    this.states = new Map();
    this.stateRecords = new Map();
    this.requests = new Set();
    this.drainAnnounced = false;
    this.notificationFailure = undefined;
    // Driver state (titan.browser's drive interface and the call queue).
    this.ownerState = undefined;
    this.drive = undefined;
    this.exited = undefined;
    this.driver = undefined;
    this.inHost = 0;
    this.syncCallbackDepth = 0;
    this.batch = [];
    this.delivering = undefined;
    this.openTasks = new Set();
    this.turnCell = {target: this};
    this.turnScheduled = false;
    this.turnChannel = undefined;
    this.retainOwnerWork = false;
    this.disposalDriven = false;
    this.callsScheduled = false;
    this.out = new OutputChannel(options.stdout, 'stdout', this, options.stdoutEnd);
    this.err = new OutputChannel(options.stderr, 'stderr', this, options.stderrEnd);
    this.storage = image.storage?.(this, options.vfs, image);
    this.processes = image.process?.(this, options.processes, image);
    this.threads = image.threads?.(this, image);
  }

  // Every application method rejects after exit; a host invocation in flight
  // (binding, listener subscribe, sink) refuses a reverse entry even when idle.
  admission(requireReady = true) {
    if (this.terminal) return this.terminal;
    if (this.exited) return this.exitedError();
    if (this.closing) return failure('DISPOSED', 'browser instance is disposed');
    if (this.active || this.inHost > 0 || this.syncCallbackDepth > 0) {
      return failure('REENTRY', reentryMessage);
    }
    if (requireReady && this.state !== 'ready') return failure('STATE', stateMessage);
  }

  poison(cause, kind) {
    if (this.terminal) return this.terminal;
    kind ||= this.originalTrap || cause instanceof WebAssembly.RuntimeError ? 'trap' :
      this.abortSeen ? 'abort' : 'protocol';
    const original = this.originalTrap || cause;
    const error = original?.code?.startsWith('TITAN_BROWSER_') ? original :
      failure(kind.toUpperCase(), original instanceof Error ? original.message : String(original), original);
    this.terminal = error;
    this.state = 'poisoned';
    this.backend?.poison(error);
    this.out.interrupt(error);
    this.err.interrupt(error);
    // Dropping the promise leaves the suspended JSPI stack rooted in the
    // engine. Reject it, as the backend does for parked coroutine contexts.
    this.drive?.gate?.reject(error);
    this.drive = undefined;
    this.detachTurns();
    this.failQueuedCalls(error);
    this.threads?.onPoison();
    if (error !== this.abandoned) {
      // Poison is visible to every application method before observing failure.
      try { this.options?.onEngineFailure?.(Object.freeze({kind, cause: error})); }
      catch { /* An observer cannot replace the engine's original failure. */ }
    }
    this.active?.fatal.reject(error);
    return error;
  }

  complete(record) {
    const pending = this.pending;
    if (!pending || record.id !== pending.id || record.kind !== pending.kind ||
        pending.completion !== undefined) {
      this.poison(failure('PROTOCOL', 'browser entry reported a duplicate or mismatched completion'));
      return;
    }
    pending.completion = record;
  }

  // Allocate each entry/item identity once; the final one is reserved for close.
  nextOperationId(close = false) {
    if (this.operationId >= (close ? maximumOperationId : maximumApplicationOperationId)) {
      throw failure('STATE', 'browser operation identity exhausted');
    }
    return ++this.operationId;
  }

  async entry(kind, ...args) {
    if (this.terminal) throw this.terminal;
    const id = this.nextOperationId(kind === 'close');
    const pending = {id, kind: operationKinds[kind], completion: undefined};
    this.pending = pending;
    try {
      const entry = this.module.exports[`titan_browser_${kind}`];
      if (typeof entry !== 'function') throw failure('PROTOCOL', `browser image has no ${kind} entry`);
      // Fulfillment is physical retirement, not an application return value.
      await Promise.race([entry(id, ...args), this.active.fatal.promise]);
      if (this.terminal) throw this.terminal;
      if (this.drive) throw failure('PROTOCOL', 'browser entry returned during its drive');
      if (!this.backend.safe()) throw failure('PROTOCOL', 'browser entry retained its execution owner');
      if (pending.completion === undefined) throw failure('PROTOCOL', 'browser entry returned without completion');
      return pending.completion;
    } catch (cause) {
      throw this.poison(cause);
    } finally {
      this.pending = undefined;
    }
  }

  operate(operation, action, deferOutput = false) {
    const token = {fatal: deferred(), interrupted: undefined, promise: undefined, operation,
      failed: false, error: undefined, failureCaptured: false, primaryFault: undefined};
    observe(token.fatal.promise);
    this.active = token;
    const promise = Promise.resolve().then(async () => {
      let result, failures;
      try { result = await action(); }
      catch (error) { captureFailure(token, error); }
      if (!deferOutput && !token.interrupted && !this.terminal) {
        const streams = await Promise.all([this.out.flush(token), this.err.flush(token)]);
        for (const stream of streams) {
          if (!stream) continue;
          if (!failures) failures = stream;
          else for (const fault of stream) failures.push(fault);
        }
      }
      if (token.interrupted && !token.failureCaptured) {
        token.failed = true;
        token.error = token.interrupted.error;
        token.primaryFault = token.interrupted;
      }
      if (failures) {
        for (const fault of failures) {
          if (this.terminal) break;
          if (fault !== token.primaryFault && !fault.observed) {
            this.reportNotification('cleanup', operation, fault.error);
          }
          fault.observed = true;
        }
      }
      if (token.interrupted && token.failureCaptured && !token.interrupted.observed &&
          !this.terminal) {
        this.reportNotification('cleanup', operation, token.interrupted.error);
        token.interrupted.observed = true;
      }
      if (this.terminal) throw this.terminal;
      if (token.failed) throw token.error;
      if (this.notificationFailure) {
        const error = this.notificationFailure;
        this.notificationFailure = undefined;
        throw error;
      }
      return result;
    }).finally(() => {
      this.active = undefined;
      if (!this.closing && !this.terminal && this.state === 'active') this.state = 'ready';
      this.scheduleSafePoint();
    });
    token.promise = promise;
    return promise;
  }

  output(stream, pointer, length) {
    (stream === 2 ? this.err : this.out).admit(this.bytesAt(pointer, length));
  }

  // A fatal abort: a load or link failure, or a fixture or runtime abort.
  abortEngine(cause) {
    this.abortSeen = true;
    this.poison(cause, this.originalTrap ? 'trap' : 'abort');
  }

  trapEngine(cause) {
    this.originalTrap ||= cause;
    this.poison(cause, 'trap');
  }

  // The embedder's raw Wasm imports, a fresh table the factory may extend.
  userImports(context) {
    const imports = this.options.imports;
    return importTable(typeof imports === 'function' ? imports(context) : imports ?? {});
  }

  async instantiate() {
    if (typeof WebAssembly.promising !== 'function' ||
        typeof WebAssembly.Suspending !== 'function') {
      throw failure('CAPABILITY', 'Titan browser images require WebAssembly JSPI (Node 26 or a JSPI-capable browser)');
    }
    this.threads?.checkCapability();
    if (pageHideListeners) {
      this.pageHide = pageHidden.bind(undefined, new WeakRef(this));
      globalThis.addEventListener('pagehide', this.pageHide, true);
      pageHideListeners.register(this, this.pageHide, this.pageHide);
    }
    // A filesystem that cannot start fails initialization without poisoning.
    await this.storage?.start();
    try {
      this.module = await Promise.race([this.factory(this), this.active.fatal.promise]);
      this.factory = undefined;
      if (this.terminal) throw this.terminal;
      const exports = this.module?.exports;
      if (!this.backend || !(this.module?.HEAPU8 instanceof Uint8Array) ||
          typeof exports?.titan_browser_trace_identity !== 'function' || typeof exports._initialize !== 'function') {
        throw failure('PROTOCOL', 'browser image does not provide Titan channels');
      }
      // Only the host sees both the identity this module was generated with
      // and the one its Wasm exports; a pair from two links never runs.
      const identity = new TextDecoder().decode(this.bytesAt(exports.titan_browser_trace_identity(), 64));
      if (identity !== this.image.identity) {
        const stem = this.image.wasm.replace(/\.wasm$/, '');
        throw failure('PROTOCOL', `browser image mismatch: ${stem}.mjs belongs to image ` +
          `${this.image.identity.slice(0, 12)}, ${stem}.wasm is image ${identity.slice(0, 12)}`);
      }
      // C constructors run once, in a verified image whose output this owner reads.
      exports._initialize();
    } catch (cause) {
      if (cause?.code === 'TITAN_BROWSER_CAPABILITY') throw cause;
      throw this.poison(cause);
    }
  }

  async initializeEntry() {
    await this.instantiate();
    let result;
    if (this.options.requireTrace) {
      const trace = this.trace();
      if (trace.state !== 'ready') {
        const bytes = new TextEncoder().encode(`degraded browser trace: ${trace.reason ?? 'metadata is not ready'}`);
        result = {failed: true, status: 1, bytes};
        this.err.admit(bytes);
        this.err.admit(Uint8Array.of(10));
      }
    }
    if (!result) result = await this.entry(this.threads?.isWorker ? 'initialize_thread' : 'initialize');
    if (result.failed) {
      this.initializationFailure = result;
      this.state = 'failed';
      throw this.titanError(result);
    }
    this.initializationSucceeded = true;
    if (!this.closing) this.state = 'ready';
  }

  initialize() {
    if (this.terminal) {
      return this.initialized && !this.initializationSucceeded ? this.initialized : Promise.reject(this.terminal);
    }
    if (this.syncCallbackDepth > 0) return Promise.reject(failure('REENTRY', reentryMessage));
    if (this.closing) return Promise.reject(failure('DISPOSED', 'browser instance is disposed'));
    if (this.initialized) return this.initialized;
    const error = this.admission(false);
    if (error) return Promise.reject(error);
    this.state = 'initializing';
    this.initialized = this.operate('initialize', () => this.initializeEntry());
    return this.initialized;
  }

  run(args) {
    const error = this.admission(false);
    if (error) return Promise.reject(error);
    if (this.mainStarted) return Promise.reject(failure('STATE', 'browser main has already run'));
    this.mainStarted = true;
    return this.operate('run', async () => {
      if (!this.initialized) {
        this.state = 'initializing';
        this.initialized = observe(this.initializeEntry());
      }
      try { await this.initialized; }
      catch (cause) { if (!this.initializationFailure) throw cause; }
      if (this.initializationFailure) return this.runResult(this.initializationFailure);
      if (this.closing) throw failure('DISPOSED', 'browser instance is disposed');
      this.state = 'active';
      const allocations = [];
      try {
        const argv = this.marshalArguments(args, allocations);
        return this.runResult(await this.entry('entry', ...argv));
      } finally { this.free(allocations); }
    });
  }

  runThread(ctrl) {
    return this.operate('run', async () => {
      if (!this.initialized) {
        this.state = 'initializing';
        this.initialized = observe(this.initializeEntry());
      }
      try { await this.initialized; }
      catch (cause) { if (!this.initializationFailure) throw cause; }
      if (this.initializationFailure) return this.runResult(this.initializationFailure);
      if (this.closing) throw failure('DISPOSED', 'browser instance is disposed');
      this.state = 'active';
      return this.runResult(await this.entry('thread_entry', ctrl >>> 0));
    });
  }

  capabilityError(message) {
    return failure('CAPABILITY', message);
  }

  enqueueOwnerPin(target, gate) {
    if (this.terminal || this.states.get(target.state) !== 'open') return;
    const owner = target.state === this.ownerState;
    if (this.closing && !(owner && this.retainOwnerWork)) return;
    this.queue.push({kind: 'notify', target, args: [], gate});
    if (owner && this.drive) this.wakeDriver();
    else this.scheduleSafePoint();
  }

  // A failed completion stays failed even when its drive latched an exit, as
  // native bootstrap reports a failure that loop() re-raises. Otherwise the
  // exit latch wins over a main Task failure that titan.browser marked.
  runResult(result) {
    let kind = 'returned', status = result.status, bytes = result.bytes, trace = result.trace ?? new Uint8Array();
    if (result.failed) {
      kind = 'failed';
    } else if (this.exited) {
      kind = 'exited';
      status = this.exited.status;
    } else if (this.active?.mainFailure) {
      ({bytes, trace} = this.active.mainFailure);
      kind = 'failed';
      status = 1;
    }
    return Object.freeze({kind, status, bytes, trace});
  }

  titanError(result) {
    const error = failure('TITAN', new TextDecoder().decode(result.bytes));
    error.bytes = result.bytes;
    error.trace = result.trace;
    error.status = result.status;
    return error;
  }

  allocate(size, allocations) {
    if (this.terminal) throw this.terminal;
    if (!size) return 0;
    const pointer = this.module.exports.malloc(size) >>> 0;
    if (this.terminal) throw this.terminal;
    if (!pointer) throw new RangeError('not enough memory for browser arguments');
    allocations.push(pointer);
    return pointer;
  }

  free(allocations) {
    if (!this.terminal && this.module) {
      for (let index = allocations.length - 1; index >= 0 && !this.terminal; --index) {
        this.module.exports.free(allocations[index]);
      }
    }
  }

  marshalArguments(args, allocations) {
    if (!Array.isArray(args)) throw new TypeError('browser arguments must be an array');
    const encoded = args.map(arg => typeof arg === 'string' ? new TextEncoder().encode(arg) : copiedBytes(arg));
    const pointers = encoded.map(bytes => {
      const len = getTypedArrayByteLength(bytes);
      const pointer = this.allocate(len, allocations);
      if (len) this.writeMemory(pointer, bytes);
      return pointer;
    });
    const argv = this.allocate(encoded.length * 4, allocations);
    const lengths = this.allocate(encoded.length * 4, allocations);
    const view = this.memorySlice(0, 0).view;
    for (let index = 0; index < encoded.length; ++index) {
      dvSetUint32(view, argv + index * 4, pointers[index], true);
      dvSetUint32(view, lengths + index * 4, getTypedArrayByteLength(encoded[index]), true);
    }
    return [encoded.length, argv, lengths];
  }

  validateCallable(value, state) {
    const record = wrapperRecords.get(value);
    if (!record || record.owner !== this || record.released ||
        state !== undefined && state !== record.state) {
      throw failure('HANDLE', 'browser callable is foreign, released, or belongs to a closed state');
    }
    return record;
  }

  validateSyncCallable(value, state) {
    const record = syncWrapperRecords.get(value);
    if (!record || record.owner !== this || record.closed ||
        state !== undefined && state !== record.state) {
      throw failure('HANDLE', 'browser sync callback is foreign, closed, or belongs to another state');
    }
    return record;
  }
  // The wrapper is invalid from here on. The synchronous export then drops
  // its hold in Titan; a refused release leaves the pin for state close.
  releaseCallable(record) {
    if (record.released) return;
    record.released = true;
    record.owner = undefined;
    this.callables.delete(record.key);
    if (this.module && !this.closing && !this.terminal) {
      try { this.module.exports.titan_browser_release_callable(record.state, record.slot, record.generation); }
      catch (cause) { this.poison(cause); }
    }
  }

  async invokeTarget(state, slot, generation, args) {
    const allocations = [], temporary = [];
    try {
      const argv = this.marshalValues(state, args, allocations, temporary);
      const result = await this.entry('invoke', state, slot, generation, args.length, argv);
      if (result.failed) throw this.titanError(result);
      if (result.decodeError) throw result.decodeError;
      if (result.values.length !== 1) throw failure('PROTOCOL', 'browser invoke must return one value');
      // Box the decoded value inside operate() so an opaque thenable/Promise in a
      // BrowserHandle cannot hold logical admission or disposal open.
      return {value: result.values[0]};
    } finally { this.releaseMarshalled(allocations, temporary); }
  }

  // Frees an invocation's argument buffers and the handle slots Titan never adopted.
  releaseMarshalled(allocations, temporary) {
    this.free(allocations);
    for (const handle of temporary) {
      const entry = this.slots.get(handle.slot);
      if (entry?.generation === handle.generation && entry.temporary) this.releaseSlot(handle.slot, handle.generation);
    }
  }

  // During a drive only a host invocation in flight refuses call and callTask;
  // otherwise they queue for the driver. Idle calls use ordinary admission.
  callAdmission() {
    if (this.drive && !this.terminal && !this.exited && !this.closing &&
        this.inHost === 0 && this.syncCallbackDepth === 0) return undefined;
    return this.admission();
  }

  call(value, args) {
    const error = this.callAdmission();
    if (error) return Promise.reject(error);
    let record, copied;
    try {
      record = this.validateCallable(value);
      copied = this.snapshotArguments(record.state, args);
    } catch (cause) { return Promise.reject(cause); }
    const item = {kind: 'call', record, target: record, args: copied, deferred: undefined,
      task: undefined, outcome: undefined, settled: false};
    if (this.drive) return this.queueCall(item);
    this.state = 'active';
    return this.operate('call', () => this.runCall(item)).then(box => box.value);
  }

  async runCall(item) {
    const record = item.record;
    this.validateCallable(record.wrapper);
    const box = await this.invokeTarget(record.state, record.slot, record.generation, item.args);
    // A call whose own entry drove the instance to exit reports the exit.
    if (this.exited) throw this.exitedError();
    return box;
  }

  // A Task-form call runs the callable as an async Task through the spawn
  // callable that async's browser backend registered as `titan:driver`.
  callTask(value, args, options) {
    const error = this.callAdmission();
    if (error) return Promise.reject(error);
    let item;
    try { item = this.taskItem(value, args, options); }
    catch (cause) { return Promise.reject(cause); }
    const signal = item.task.signal;
    if (signal?.aborted) return Promise.reject(this.cancelledError(signal.reason));
    if (this.drive) return this.queueCall(item);
    this.state = 'active';
    return this.operate('callTask', () => this.runTask(item)).then(box => box.value);
  }

  taskItem(value, args, options) {
    if (!Array.isArray(args)) throw new TypeError('browser Task-form arguments must be an array');
    if (options === null || typeof options !== 'object') throw new TypeError('browser Task-form options must be an object');
    const signal = options.signal;
    if (signal !== undefined && (signal === null || typeof signal !== 'object' ||
        typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
      throw new TypeError('browser Task-form signal must be an AbortSignal');
    }
    const record = this.validateCallable(value);
    if (record.state !== this.ownerState) {
      throw failure('STATE', 'browser Task-form calls run only in the instance owner state');
    }
    const spawn = this.driver?.spawn;
    if (!spawn) throw failure('STATE', 'browser image has no async Runtime');
    this.validateCallable(spawn.wrapper);
    const copied = this.snapshotArguments(record.state, args);
    const item = {kind: 'call', record: spawn, target: spawn, args: undefined, deferred: undefined,
      task: {signal, cancel: undefined, cell: undefined, listener: undefined, signalled: false,
        signalReason: undefined, done: false},
      outcome: undefined, settled: false};
    item.args = [{kind: kind.callable, wrapper: record.wrapper},
      {kind: kind.handle, value: this.taskSettled.bind(this, item), meta: SDK_BINDING_META}, ...copied];
    return item;
  }

  async runTask(item) {
    try {
      const spawn = item.record;
      this.validateCallable(spawn.wrapper);
      // The spawn entry drives until the Task retires. A failed entry wins
      // over a stored outcome, and a drive that exited reports the exit.
      await this.invokeTarget(spawn.state, spawn.slot, spawn.generation, item.args);
      if (this.exited) throw this.exitedError();
      if (!item.outcome) throw failure('STATE', 'browser Task-form call returned before its Task finished');
      const outcome = this.taskOutcome(item);
      if (outcome.error) throw outcome.error;
      return {value: outcome.value};
    } finally { this.detachTask(item); }
  }

  // The spawn callable's settle protocol: ("started", cancel), then one of
  // ("succeeded", value), ("failed", message, trace) or ("cancelled", reason).
  taskSettled(item, phase, value, extra) {
    const task = item.task;
    if (task.done) return;
    if (phase === 'started') {
      if (!wrapperRecords.has(value)) throw new TypeError('browser Task-form start requires a cancel callable');
      task.cancel = value;
      const signal = task.signal;
      if (!signal || item.settled) return;
      if (signal.aborted) {
        this.abortTask(item);
        return;
      }
      task.cell = {target: {owner: this, item}};
      task.listener = taskAborted.bind(undefined, task.cell);
      signal.addEventListener('abort', task.listener, {once: true});
      return;
    }
    if (phase === 'succeeded') item.outcome = {value};
    else if (phase === 'failed') item.outcome = {error: this.taskFailure(value, extra)};
    else if (phase === 'cancelled') item.outcome = {cancelled: String(value)};
    else throw new TypeError('browser Task-form settlement has an unknown kind');
    task.done = true;
    this.detachTask(item);
    if (this.openTasks.delete(item)) this.finishCall(item);
  }

  taskFailure(message, trace) {
    if (!isUint8Array(message) || !isUint8Array(trace)) {
      throw new TypeError('browser Task-form failure requires message and trace bytes');
    }
    const error = failure('TITAN', new TextDecoder().decode(message));
    error.bytes = message;
    error.trace = trace;
    error.status = 1;
    return error;
  }

  // The first abort queues one notification of the Task's cancel callable.
  abortTask(item) {
    const task = item.task;
    if (task.signalled || task.done || item.settled || !task.cancel) return;
    task.signalled = true;
    task.signalReason = task.signal.reason;
    try { this.notify(task.cancel, [String(task.signalReason)]); }
    catch { /* An exited or poisoned instance settles the call itself. */ }
  }

  detachTask(item) {
    const task = item.task;
    if (!task) return;
    if (task.listener) task.signal.removeEventListener('abort', task.listener);
    if (task.cell) task.cell.target = undefined;
    task.listener = task.cell = undefined;
    const cancel = task.cancel;
    task.cancel = undefined;
    cancel?.release();
  }

  taskOutcome(item) {
    const outcome = item.outcome;
    if (outcome.cancelled === undefined) return outcome;
    if (this.exited) return {error: this.exitedError()};
    if (this.closing) return {error: failure('DISPOSED', 'browser instance is disposed')};
    const task = item.task;
    const reason = task.signalled && outcome.cancelled === String(task.signalReason) ?
      task.signalReason : outcome.cancelled;
    return {error: this.cancelledError(reason)};
  }

  exitedError() {
    const error = failure('EXITED', 'browser instance has exited');
    error.status = this.exited.status;
    return error;
  }

  cancelledError(reason) {
    const error = failure('CANCELLED', 'browser Task-form call was cancelled');
    error.reason = reason;
    return error;
  }

  queueCall(item) {
    if (item.record.state !== this.ownerState) return Promise.reject(failure('REENTRY', anotherStateMessage));
    item.deferred = deferred();
    this.queue.push(item);
    this.wakeDriver();
    return item.deferred.promise;
  }

  runQueued(item) {
    this.state = 'active';
    this.operate(item.task ? 'callTask' : 'call', () => item.task ? this.runTask(item) : this.runCall(item))
      .then(box => this.finishCall(item, {value: box.value}), error => this.finishCall(item, {error}));
  }

  // Settle one queued call once; the outcome defaults to its stored result.
  finishCall(item, outcome) {
    if (item.settled) return;
    item.settled = true;
    outcome ||= item.task ? this.taskOutcome(item) : item.outcome;
    this.detachTask(item);
    if (outcome.error) item.deferred.reject(outcome.error);
    else item.deferred.resolve(outcome.value);
    item.record = item.target = item.args = undefined;
  }

  // Settle every admitted, unsettled queued call: queued, in the current
  // batch, in delivery, or waiting for its outcome.
  settleQueuedCalls(outcomeFor) {
    const items = [...this.queue, ...this.batch].filter(entry => entry.kind === 'call');
    const current = this.delivering?.item;
    if (current?.kind === 'call') items.push(current);
    items.push(...this.openTasks);
    this.queue = this.queue.filter(entry => entry.kind !== 'call');
    this.batch = this.batch.filter(entry => entry.kind !== 'call');
    this.openTasks.clear();
    for (const item of items) if (!item.settled) this.finishCall(item, outcomeFor(item));
  }

  failQueuedCalls(error) {
    this.settleQueuedCalls(() => ({error}));
  }

  notify(value, args) {
    if (this.unloading || this.closing) return;
    if (this.terminal) throw this.terminal;
    if (this.exited) throw this.exitedError();
    if (this.state === 'created' || this.state === 'failed') throw failure('STATE', stateMessage);
    const record = this.validateCallable(value);
    const copied = this.snapshotArguments(record.state, args);
    const owner = record.state === this.ownerState;
    if (this.drive && !owner) throw failure('REENTRY', anotherStateMessage);
    this.queue.push({kind: 'notify', record, target: record, args: copied});
    if (this.drive) this.wakeDriver();
    else this.scheduleSafePoint();
  }

  drain() {
    const error = this.admission();
    if (error) return Promise.reject(error);
    // Calls left by an ended drive are not notifications: they run on their own.
    const batch = this.queue.filter(entry => entry.kind !== 'call');
    this.queue = this.queue.filter(entry => entry.kind === 'call');
    for (const entry of batch) this.detachQueueEntry(entry);
    this.drainAnnounced = false;
    this.state = 'active';
    return this.operate('drain', async () => {
      try {
        for (const notification of batch) {
          const operationId = this.operationId;
          try {
            if (this.closing) continue;
            const {record, target, args, request} = notification;
            // Cancellation filters the live queue, not this detached batch.
            // Normally settled one-shots are retired too, but still deliver.
            if (request?.cancelled || notification.gate?.cancelled || record?.released || this.states.get(target.state) === 'closed') continue;
            await this.invokeTarget(target.state, target.slot, target.generation, args);
          } catch (cause) {
            if (this.terminal) throw this.terminal;
            // No entry identity means marshalling or identity allocation failed before the callback.
            if (this.operationId === operationId && this.failRequestEvent(notification, cause)) continue;
            this.reportNotification('callback', 'drain', cause);
          } finally {
            notification.record = notification.target = notification.args = notification.request = undefined;
          }
        }
      } finally { batch.length = 0; }
    });
  }

  reportNotification(kind, operation, cause) {
    const error = notifyError(this.options?.onNotificationError, kind, operation, cause);
    this.notificationFailure ||= error;
  }

  scheduleSafePoint() {
    if (this.active || this.closing || this.terminal || this.backend && !this.backend.safe()) return;
    if (this.queue.length && !this.drainAnnouncement && !this.drainAnnounced && this.options?.requestDrain) {
      this.drainAnnouncement = true;
      queueMicrotask(announceDrain.bind(undefined, this));
    }
    if (!this.callsScheduled && this.queue.some(entry => entry.kind === 'call')) {
      this.callsScheduled = true;
      queueMicrotask(runQueuedCall.bind(undefined, this));
    }
  }

  closeState(state) {
    this.states.set(state, 'closed');
    this.stateRecords.delete(state);
    for (const record of this.callables.values()) {
      if (record.state === state) {
        record.released = true;
        record.owner = undefined;
        this.callables.delete(record.key);
      }
    }
    for (const record of this.syncCallables.values()) {
      if (record.state === state) {
        record.closed = true;
        record.owner = undefined;
        this.syncCallables.delete(record.key);
      }
    }
    const dropped = [...this.queue, ...this.batch].filter(entry => entry.target.state === state);
    this.queue = this.queue.filter(entry => entry.target.state !== state);
    this.batch = this.batch.filter(entry => entry.target.state !== state);
    const closed = failure('HANDLE', 'browser callable belongs to a closed state');
    for (const entry of dropped) {
      this.detachQueueEntry(entry);
      if (entry.kind === 'call') this.finishCall(entry, {error: closed});
    }
    if (state === this.ownerState) this.driver = undefined;
    for (const request of this.requests) {
      if (request.state === state) {
        try { this.cancelRequest(request); }
        catch (cause) { this.retirementFailure ||= failure('HOST', 'browser host cancellation failed', cause); }
      }
    }
    for (const [slot, entry] of this.slots) {
      if (entry.state === state) {
        entry.units = 1;
        this.releaseSlot(slot, entry.generation);
      }
    }
    this.storage?.closeState(state);
    this.threads?.closeState(state);
  }

  newSlot(state, value, kind = 'value', temporary = false, meta = undefined) {
    let slot, generation;
    while (this.freeSlots.length) {
      const free = this.freeSlots.pop();
      if (free.generation < 0xffffffff) {
        slot = free.slot;
        generation = free.generation + 1;
        break;
      }
    }
    if (slot === undefined) {
      if (this.nextSlot > 0xffffffff) throw failure('HANDLE', 'browser handle identity exhausted');
      slot = this.nextSlot++;
      generation = 1;
    }
    this.slots.set(slot, {
      value, state, generation, kind, units: 1, temporary,
      rights: meta?.rights ?? 0,
      nominalBrand: meta?.nominalBrand ?? null,
      bindingName: meta?.bindingName ?? null,
      awaitPolicy: meta?.awaitPolicy ?? null,
    });
    return {slot, generation};
  }

  getSlot(state, slot, generation, kind) {
    const entry = this.slots.get(slot);
    if (!entry || entry.state !== state || entry.generation !== generation ||
        kind && entry.kind !== kind) {
      throw failure('HANDLE', 'browser handle is foreign, released, or belongs to a closed state');
    }
    return entry;
  }

  identityLive(state, slot, generation, type) {
    if (this.terminal) return 0;
    if (type === kind.handle) {
      const entry = this.slots.get(slot);
      return entry && entry.kind === 'value' && entry.state === state &&
        entry.generation === generation && entry.units > 0 ? 1 : 0;
    }
    if (type === kind.callable) {
      const record = this.callables.get(`${state}:${slot}:${generation}`);
      return record && record.owner === this && !record.released ? 1 : 0;
    }
    if (type === kind.syncCallable) {
      const record = this.syncCallables.get(`${state}:${slot}:${generation}`);
      return record && record.owner === this && !record.closed ? 1 : 0;
    }
    return 0;
  }

  releaseSlot(slot, generation) {
    const entry = this.slots.get(slot);
    if (!entry || entry.generation !== generation) return;
    if (--entry.units > 0) return;
    this.slots.delete(slot);
    if (entry.kind === 'request') {
      try { this.cancelRequest(entry.value); }
      catch (cause) { this.retirementFailure ||= failure('HOST', 'browser host cancellation failed', cause); }
    }
    this.freeSlots.push({slot, generation});
  }

  clearBridgeCaches() {
    this.memoryViews = this.memberNames = this.invokeFrames = undefined;
  }

  // Revalidate on every access. A resizable memory can grow without changing
  // identity; a replacement HEAPU8 can move within the same backing store.
  // No caller may keep these views across host code or a Wasm allocation.
  memorySlice(pointer, length) {
    const memory = this.module.memory;
    const heap = memory ? undefined : this.module.HEAPU8;
    const buf = memory ? getWasmMemoryBuffer(memory) : getTypedArrayBuffer(heap);
    const base = memory ? 0 : getTypedArrayByteOffset(heap);
    const total = memory ? bufferByteLength(buf) : getTypedArrayByteLength(heap);
    if (!Number.isSafeInteger(pointer) || !Number.isSafeInteger(length) ||
        pointer < 0 || length < 0 || pointer + length > total) {
      throw failure('PROTOCOL', 'browser bridge memory range is invalid');
    }
    let slice = this.memoryViews;
    if (!slice || slice.buf !== buf || slice.base !== base || slice.total !== total) {
      slice = this.memoryViews = {buf, base, total, shared: !isArrayBuffer(buf),
        view: new NativeDataView(buf, base, total), bytes: new NativeUint8Array(buf, base, total)};
    }
    return slice;
  }

  heapView(pointer, length) {
    const {buf, base} = this.memorySlice(pointer, length);
    return new NativeDataView(buf, base + pointer, length);
  }

  zeroMemory(pointer, length) {
    const {bytes} = this.memorySlice(pointer, length);
    if (length) taFill(bytes, 0, pointer, pointer + length);
  }

  writeMemory(pointer, bytes) {
    const length = getTypedArrayByteLength(bytes);
    const slice = this.memorySlice(pointer, length);
    if (length) taSet(slice.bytes, bytes, pointer);
  }

  bytesAt(pointer, length) {
    const {buf, base} = this.memorySlice(pointer, length);
    const copy = new NativeUint8Array(length);
    if (length) taSet(copy, new NativeUint8Array(buf, base + pointer, length));
    return copy;
  }

  memberName(pointer, length) {
    const {bytes, shared} = this.memorySlice(pointer, length);
    // A Lua string address is recyclable. Verify every byte, and never make
    // multiple passes over mutable shared memory: decode an isolated copy.
    if (!shared && length > 0 && length <= maxIndexedName) {
      const key = memberFingerprint(length, bytes[pointer],
        bytes[pointer + (length >> 1)], bytes[pointer + length - 1]);
      const bucket = mapGet(this.memberNames, key);
      if (bucket) {
        for (let i = 0; i < bucket.length; ++i) {
          const name = bucket[i];
          let j = 0;
          while (j < length && bytes[pointer + j] === stringCharCodeAt(name, j)) ++j;
          if (j === length) return name;
        }
      }
    }
    return textDecode(utf8Decoder, this.bytesAt(pointer, length));
  }

  registerCallable(state, slot, generation) {
    const key = `${state}:${slot}:${generation}`;
    if (this.callables.has(key)) return 0;
    const record = {owner: this, state, slot, generation, released: false, exposed: false, key};
    const wrapper = Object.freeze(new CallableView());
    wrapperRecords.set(wrapper, record);
    record.wrapper = wrapper;
    this.callables.set(key, record);
    return 1;
  }

  invalidateCallable(state, slot, generation) {
    const key = `${state}:${slot}:${generation}`;
    const record = this.callables.get(key);
    if (!record) return 1;
    if (record.exposed) return 0;
    record.released = true;
    record.owner = undefined;
    this.callables.delete(key);
    return 1;
  }

  callableRecordAt(state, slot, generation) {
    const record = this.callables.get(`${state}:${slot}:${generation}`);
    if (!record) throw failure('HANDLE', 'browser callable is released');
    this.validateCallable(record.wrapper, state);
    return record;
  }

  computePolicyEgressMeta(policy, value) {
    if (value === null || value === undefined || (typeof value !== 'object' && typeof value !== 'function')) {
      return undefined;
    }
    if (policy?.opaqueReturn) return OPAQUE_META;
    if (policy?.declassifyReturn) {
      const rights = (typeof value === 'function'
        ? (CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN | CAP_REFLECT)
        : (CAP_PASS_ARG | CAP_REFLECT)) | (policy.returnCaps ?? 0);
      if (!policy.resultBrand && !policy.awaitPolicy && rights === (CAP_PASS_ARG | CAP_REFLECT)) {
        return DEFAULT_REFLECT_META;
      }
      return {rights, nominalBrand: policy.resultBrand ?? null, awaitPolicy: policy.awaitPolicy ?? null};
    }
    if (typeof value === 'function') {
      if (policy?.callableReturn) {
        return {
          rights: CAP_CALL | CAP_PASS_FN | CAP_PASS_ARG | (policy.returnCaps ?? 0),
          nominalBrand: policy.resultBrand ?? null,
          awaitPolicy: policy.awaitPolicy ?? null,
        };
      }
      if (policy?.passableFnReturn) {
        return {
          rights: CAP_PASS_FN | CAP_PASS_ARG | (policy.returnCaps ?? 0),
          nominalBrand: policy.resultBrand ?? null,
          awaitPolicy: policy.awaitPolicy ?? null,
        };
      }
      const ctorBrand = this.reflection?.byCtor.get(value);
      if (ctorBrand) {
        const hasStatics = ctorBrand.staticGet.size || ctorBrand.staticSet.size ||
          ctorBrand.staticInvoke.size || ctorBrand.staticInvokeAsync.size;
        return {
          rights: CAP_CONSTRUCT | CAP_PASS_ARG | (hasStatics ? CAP_REFLECT : 0) |
            (ctorBrand.call ? (CAP_CALL | CAP_PASS_FN) : 0) | (policy?.returnCaps ?? 0),
          nominalBrand: policy?.resultBrand ?? null,
          awaitPolicy: policy?.awaitPolicy ?? null,
        };
      }
      return ZERO_RIGHTS_META;
    }
    const extraCaps = policy?.returnCaps ?? 0;
    if (extraCaps === 0 && !policy?.resultBrand && !policy?.awaitPolicy) return DEFAULT_REFLECT_META;
    return {
      rights: CAP_PASS_ARG | CAP_REFLECT | extraCaps,
      nominalBrand: policy?.resultBrand ?? null,
      awaitPolicy: policy?.awaitPolicy ?? null,
    };
  }

  computeCallReturnMeta(entry, policy, value) {
    if (value === null || value === undefined || (typeof value !== 'object' && typeof value !== 'function')) {
      return undefined;
    }
    if (!this.reflection) return typeof value === 'function' ? LEGACY_FN_META : LEGACY_OBJ_META;
    return this.computePolicyEgressMeta(policy, value);
  }

  computeIngressHandleMeta(value, egressPolicy = undefined) {
    if (egressPolicy === NON_MINTING_AWAIT_POLICY) {
      return typeof value === 'function' ? ZERO_RIGHTS_META : DEFAULT_NON_MINTING_AWAIT_META;
    }
    if (egressPolicy === LEGACY_AWAIT_POLICY) {
      return typeof value === 'function' ? LEGACY_FN_META : LEGACY_OBJ_META;
    }
    if (egressPolicy !== undefined) return this.computePolicyEgressMeta(egressPolicy, value);
    if (this.reflection) return typeof value === 'function' ? ZERO_RIGHTS_META : DEFAULT_REFLECT_META;
    return typeof value === 'function' ? LEGACY_FN_META : LEGACY_OBJ_META;
  }

  normalizeDiagnosticCause(state, cause) {
    if (cause !== null && (typeof cause === 'object' || typeof cause === 'function')) {
      const syncRec = weakMapGet(syncWrapperRecords, cause);
      if (syncRec) {
        if (syncRec.owner !== this || syncRec.closed || (state !== undefined && state !== syncRec.state)) {
          return failure('HANDLE', 'browser sync callback is foreign, closed, or belongs to another state');
        }
        return cause;
      }
      const asyncRec = weakMapGet(wrapperRecords, cause);
      if (asyncRec) {
        if (asyncRec.owner !== this || asyncRec.released || (state !== undefined && state !== asyncRec.state)) {
          return failure('HANDLE', 'browser callable is foreign, released, or belongs to a closed state');
        }
        return cause;
      }
    }
    return cause;
  }

  thrownHandleMeta(cause) {
    if (this.reflection || (cause !== null && (typeof cause === 'object' || typeof cause === 'function') &&
        (weakMapGet(syncWrapperRecords, cause) || weakMapGet(wrapperRecords, cause)))) return OPAQUE_META;
    return typeof cause === 'function' ? LEGACY_THROWN_FN_META : LEGACY_THROWN_OBJ_META;
  }

  snapshotFailureArguments(state, rawCause, explicitMessage = undefined, isTerminal = undefined) {
    const cause = this.normalizeDiagnosticCause(state, rawCause);
    let message = explicitMessage;
    if (message === undefined) {
      try { message = messageBytes(cause); }
      catch { message = textEncode(utf8Encoder, 'browser host failure'); }
    }
    const items = [
      {kind: kind.string, bytes: message},
      {kind: kind.handle, value: cause, meta: this.thrownHandleMeta(cause)},
    ];
    if (isTerminal !== undefined) items.push({kind: kind.boolean, value: isTerminal});
    return items;
  }

  snapshotArguments(state, args, egressPolicy = undefined) {
    const isOpaque = egressPolicy?.opaqueReturn === true;
    const keepUint8Handle = isOpaque || Boolean(
      egressPolicy && typeof egressPolicy.returnCaps === 'number' &&
      (egressPolicy.returnCaps & (CAP_BUFFER_READ | CAP_BUFFER_WRITE)) !== 0);
    return args.map(value => {
      if (value === null || value === undefined) return {kind: kind.nil};
      if (typeof value === 'boolean') return {kind: kind.boolean, value};
      if (typeof value === 'bigint') return {kind: kind.integer, value: checkedInteger(value)};
      if (typeof value === 'number') return {kind: kind.float, value};
      if (typeof value === 'string') return {kind: kind.string, bytes: encodeString(value)};
      if (isUint8Array(value) && !keepUint8Handle) return {kind: kind.bytes, bytes: copiedBytes(value)};
      if (wrapperRecords.has(value)) {
        this.validateCallable(value, state);
        if (isOpaque) return {kind: kind.handle, value, meta: OPAQUE_META};
        return {kind: kind.callable, wrapper: value};
      }
      if (syncWrapperRecords.has(value)) {
        this.validateSyncCallable(value, state);
        if (isOpaque) return {kind: kind.handle, value, meta: OPAQUE_META};
        const base = this.computeIngressHandleMeta(value, egressPolicy);
        const safeRights = (base?.rights ?? 0) & (CAP_PASS_ARG | CAP_PASS_FN);
        return {kind: kind.handle, value, meta: safeRights === 0 ? ZERO_RIGHTS_META : {rights: safeRights}};
      }
      return {kind: kind.handle, value, meta: this.computeIngressHandleMeta(value, egressPolicy)};
    });
  }

  writeValue(address, state, item, allocations, handles, temporary = false) {
    const type = item.kind;
    let bytes, length = 0, handle;
    if (type === kind.string || type === kind.bytes) {
      if (this.terminal) throw this.terminal;
      length = getTypedArrayByteLength(item.bytes);
      if (length > 0xffffffff) throw new TypeError('browser byte result has an invalid length');
      bytes = this.allocate(length, allocations);
      if (length) this.writeMemory(bytes, item.bytes);
    } else if (type === kind.handle) {
      handle = this.newSlot(state, item.value, 'value', temporary, item.meta);
      handles.push(handle);
    } else if (type === kind.callable) {
      handle = this.validateCallable(item.wrapper, state);
    }
    if (this.terminal) throw this.terminal;
    const view = this.heapView(address, valueSize);
    dvSetUint32(view, 0, type, true);
    dvSetUint32(view, 4, state, true);
    if (type === kind.boolean) dvSetBigInt64(view, 8, item.value ? 1n : 0n, true);
    else if (type === kind.integer) dvSetBigInt64(view, 8, item.value, true);
    else if (type === kind.float) dvSetFloat64(view, 8, item.value, true);
    else if (type === kind.string || type === kind.bytes) {
      dvSetUint32(view, 16, bytes, true);
      dvSetUint32(view, 20, length, true);
    } else if (handle) {
      dvSetUint32(view, 24, handle.slot, true);
      dvSetUint32(view, 28, handle.generation, true);
    }
  }

  marshalValues(state, args, allocations, temporary) {
    const pointer = this.allocate(args.length * valueSize, allocations);
    if (args.length) this.zeroMemory(pointer, args.length * valueSize);
    for (let index = 0; index < args.length; ++index) {
      this.writeValue(pointer + index * valueSize, state, args[index], allocations, temporary, true);
    }
    return pointer;
  }

  decodeWireHandle(view, address, expectedState, opts, inOptions) {
    const ownerState = dvGetUint32(view, address + 4, true);
    if (expectedState !== undefined && ownerState !== expectedState) {
      throw failure('HANDLE', 'browser handle belongs to another state');
    }
    const entry = this.getSlot(ownerState, dvGetUint32(view, address + 24, true), dvGetUint32(view, address + 28, true), 'value');
    if (opts.checkCaps && !opts.acceptsOpaque) {
      const isFn = typeof entry.value === 'function';
      if ((entry.rights & (isFn ? CAP_PASS_FN : CAP_PASS_ARG)) === 0) {
        throw this.capabilityError(`browser ${isFn ? 'function ' : ''}handle is not authorized ${inOptions ? 'inside options bag' : 'to be passed as an argument'}`);
      }
    }
    return entry;
  }

  decodeScalarOrBytes(view, address, type) {
    switch (type) {
      case kind.nil: return null;
      case kind.boolean: {
        const raw = dvGetBigInt64(view, address + 8, true);
        if (raw !== 0n && raw !== 1n) throw new TypeError('browser boolean has an invalid representation');
        return raw === 1n;
      }
      case kind.integer: return dvGetBigInt64(view, address + 8, true);
      case kind.float: return dvGetFloat64(view, address + 8, true);
      case kind.string: return textDecode(utf8Decoder, this.bytesAt(dvGetUint32(view, address + 16, true), dvGetUint32(view, address + 20, true)));
      case kind.bytes: return this.bytesAt(dvGetUint32(view, address + 16, true), dvGetUint32(view, address + 20, true));
      default: return undefined;
    }
  }

  decodeOptionsBag(expectedState, pointer, length, depth, budget, opts) {
    if (depth > maxOptionsDepth) throw new TypeError('browser options nesting exceeds maximum depth of 2');
    if (length > maxOptionsPairs || (budget.remaining -= length) < 0) {
      throw new TypeError('browser options exceeds maximum of 64 total pairs');
    }
    const obj = objectCreate(null);
    if (length === 0) return obj;
    if ((pointer & 7) !== 0) throw failure('PROTOCOL', 'browser options bag pointer is misaligned');
    const view = this.heapView(pointer, length * optionEntrySize), seen = new Set();
    for (let index = 0; index < length; ++index) {
      const off = index * optionEntrySize, keyByteLength = dvGetUint32(view, off + 4, true);
      if (keyByteLength > maxOptionsKeyBytes) throw new TypeError('browser option key exceeds 256 UTF-8 bytes');
      const key = textDecode(utf8Decoder, this.bytesAt(dvGetUint32(view, off, true), keyByteLength));
      if (key === '__proto__') throw new TypeError("browser option key '__proto__' is forbidden");
      if (seen.has(key)) throw new TypeError(`duplicate browser option key '${key}'`);
      seen.add(key);
      const valOff = off + 8, valType = dvGetUint32(view, valOff, true);
      let val;
      if (valType <= kind.bytes) val = this.decodeScalarOrBytes(view, valOff, valType);
      else if (valType === kind.handle) val = this.decodeWireHandle(view, valOff, expectedState, opts, true).value;
      else if (valType === kind.options) {
        val = this.decodeOptionsBag(expectedState, dvGetUint32(view, valOff + 16, true), dvGetUint32(view, valOff + 20, true), depth + 1, budget, opts);
      } else if (valType === kind.callable || valType === kind.syncCallable || valType === kind.request) {
        throw new TypeError('browser options bag cannot contain callables or requests');
      } else throw failure('PROTOCOL', 'browser option value has an invalid kind');
      objectDefineProperty(obj, key, {__proto__: null, value: val, enumerable: true, writable: true, configurable: true});
    }
    return obj;
  }

  decodeValues(expectedState, pointer, count, opts = CHECK_ARGUMENTS, frame = undefined) {
    if (count === 0) return EMPTY_DECODED;
    const {view} = this.memorySlice(pointer, count * valueSize);
    const decoded = frame ?? {
      values: new Array(count), firstKind: 0, entries: null,
      callables: null, newSyncCallables: null, optionArgIndices: null,
    };
    const values = decoded.values;
    try {
      for (let index = 0; index < count; ++index) {
        const address = pointer + index * valueSize, type = dvGetUint32(view, address, true);
        if (index === 0) decoded.firstKind = type;
        if (type <= kind.bytes) {
          values[index] = this.decodeScalarOrBytes(view, address, type);
        } else if (type === kind.handle) {
          const entry = this.decodeWireHandle(view, address, expectedState, opts, false);
          values[index] = entry.value;
          if (!decoded.entries) decoded.entries = new Array(count);
          decoded.entries[index] = entry;
        } else if (type === kind.callable || type === kind.syncCallable) {
          const ownerState = dvGetUint32(view, address + 4, true);
          if (expectedState !== undefined && ownerState !== expectedState) {
            throw failure('HANDLE', `browser ${type === kind.callable ? 'callable' : 'sync callback'} belongs to another state`);
          }
          const slot = dvGetUint32(view, address + 24, true), generation = dvGetUint32(view, address + 28, true);
          if (type === kind.callable) {
            const record = this.callableRecordAt(ownerState, slot, generation);
            if (!decoded.callables) decoded.callables = [];
            decoded.callables.push(record);
            values[index] = record.wrapper;
          } else {
            const {fn, record, created} = this.getOrCreateSyncCallable(ownerState, slot, generation);
            if (created) {
              if (!decoded.newSyncCallables) decoded.newSyncCallables = [];
              decoded.newSyncCallables.push(record);
            }
            values[index] = fn;
          }
        } else if (type === kind.options) {
          const bag = this.decodeOptionsBag(expectedState, dvGetUint32(view, address + 16, true), dvGetUint32(view, address + 20, true), 1, {remaining: maxOptionsPairs}, opts);
          if (!decoded.optionArgIndices) decoded.optionArgIndices = new Set();
          decoded.optionArgIndices.add(index);
          values[index] = bag;
        } else throw failure('PROTOCOL', 'browser value has an invalid kind');
      }
    } catch (cause) { this.rollbackDecoded(decoded); throw cause; }
    return decoded;
  }

  commitDecoded(decoded) {
    if (decoded.callables) for (const record of decoded.callables) record.exposed = true;
    if (decoded.newSyncCallables) for (const record of decoded.newSyncCallables) record.exposed = true;
  }

  rollbackDecoded(decoded) {
    if (!decoded.newSyncCallables) return;
    for (const record of decoded.newSyncCallables) {
      if (!record.exposed) { record.closed = true; record.owner = undefined; this.syncCallables.delete(record.key); }
    }
  }

  checkArgPolicy(decoded, policy, argOffset) {
    if (!policy) return;
    const argCount = decoded.values.length - argOffset;
    if (policy.argBrands) {
      for (const [pos, spec] of policy.argBrands) {
        if (pos >= argCount) {
          if (spec.optional) continue;
          throw this.capabilityError(`browser argument ${pos} requires nominal brand '${spec.anyOf.join('|')}'`);
        }
        const idx = pos + argOffset;
        const entry = decoded.entries?.[idx];
        if (!entry && (decoded.values[idx] === null || decoded.values[idx] === undefined)) {
          if (spec.nullable) continue;
          throw this.capabilityError(`browser argument ${pos} requires nominal brand '${spec.anyOf.join('|')}'`);
        }
        if (!entry || !spec.anyOf.includes(entry.nominalBrand)) {
          throw this.capabilityError(`browser argument ${pos} requires nominal brand '${spec.anyOf.join('|')}'`);
        }
      }
    }
    if (policy.argCaps) {
      for (const [pos, reqCaps] of policy.argCaps) {
        const idx = pos + argOffset;
        const entry = pos < argCount ? decoded.entries?.[idx] : undefined;
        if (!entry || (entry.rights & reqCaps) !== reqCaps) {
          throw this.capabilityError(`browser argument ${pos} lacks required capability`);
        }
      }
    }
  }

  receiveCompletion(pointer) {
    const view = this.heapView(pointer, 48);
    const id = dvGetBigUint64(view, 0, true), operation = dvGetUint32(view, 8, true);
    const pending = this.backend.pending;
    if (!pending || pending.id !== id || pending.kind !== operation || pending.completed ||
        operation !== 1 && operation !== 2 && operation !== 3 && operation !== 5) {
      this.poison(failure('PROTOCOL', 'browser entry reported a duplicate or mismatched completion'));
      return;
    }
    pending.completed = true;
    const checkReturnCaps = Boolean(this.reflection && operation === operationKinds.invoke);
    this.complete(this.completionAt(view, id, operation, checkReturnCaps));
  }

  // Copies a completion's values, message and raw trace while C still owns them.
  completionAt(view, id, operation, checkReturnCaps = false) {
    const status = dvGetUint32(view, 12, true);
    const bytes = this.bytesAt(dvGetUint32(view, 28, true), dvGetUint32(view, 32, true));
    const trace = this.bytesAt(dvGetUint32(view, 36, true), dvGetUint32(view, 40, true));
    let values = EMPTY_VALUES, decodeError;
    if (status === 0) {
      try {
        const decoded = this.decodeValues(undefined, dvGetUint32(view, 24, true), dvGetUint32(view, 20, true), {checkCaps: checkReturnCaps});
        this.commitDecoded(decoded);
        values = decoded.values;
      } catch (cause) {
        if (checkReturnCaps && ownFailure(cause, 'CAPABILITY')) decodeError = cause;
        else throw cause;
      }
    }
    return {id, kind: operation, failed: status !== 0, decodeError, status: dvGetInt32(view, 16, true), bytes, trace, values};
  }

  setOwnerState(state) {
    this.ownerState = state;
  }

  // The `titan:driver` binding: only the owner state's Runtime serves
  // Task-form calls and disposal; other states' registrations are ignored.
  registerDriver(state, spawn, shutdown) {
    if (state !== this.ownerState) return;
    this.driver = {spawn: this.validateCallable(spawn, state), shutdown: this.validateCallable(shutdown, state)};
  }

  driveBegin(state) {
    if (this.terminal) return;
    this.drive = {state, gate: undefined, disposalSignalled: false};
    if (this.closing) this.disposalDriven = true;
  }

  driveEnd(status, exited) {
    if (this.terminal) return;
    this.drive = undefined;
    if (this.batch.length) {
      this.queue.unshift(...this.batch);
      this.batch = [];
    }
    if (exited) {
      this.exited = Object.freeze({status});
      // Calls that already settled keep their results; unfinished Task-form
      // calls and calls the drive never delivered report the exit.
      const error = this.exitedError();
      this.settleQueuedCalls(() => ({error}));
      return;
    }
    for (const item of this.openTasks) {
      this.finishCall(item, {error: failure('STATE', 'browser drive ended before the Task-form call finished')});
    }
    this.openTasks.clear();
  }

  // titan_browser_host_main_failed: the async bootstrap's main Task failed.
  // Only the owner's pending run entry takes the mark (runResult).
  mainFailed(state, message, length, trace, traceLength) {
    const token = this.active;
    if (this.terminal || token?.operation !== 'run' || state !== this.ownerState) return;
    token.mainFailure = {bytes: this.bytesAt(message, length), trace: this.bytesAt(trace, traceLength)};
  }

  wakeDriver(state = this.drive?.state) {
    if (this.drive && state === this.drive.state) this.scheduleTurn();
  }

  // One macrotask per relinquish point or coalesced wake: setImmediate where
  // the host has it (Node), otherwise one MessageChannel per instance.
  scheduleTurn() {
    if (this.turnScheduled || this.terminal || this.unloading) return;
    this.turnScheduled = true;
    if (typeof setImmediate === 'function') {
      setImmediate(turnFired, this.turnCell);
      return;
    }
    if (!this.turnChannel) {
      this.turnChannel = new MessageChannel();
      this.turnChannel.port1.onmessage = turnFired.bind(undefined, this.turnCell);
    }
    this.turnChannel.port2.postMessage(undefined);
  }

  turnFired() {
    this.turnScheduled = false;
    const drive = this.drive, gate = drive?.gate;
    if (!gate) return;
    drive.gate = undefined;
    gate.resolve(this.closing ? relinquishStatus.disposing : relinquishStatus.resumed);
  }

  relinquish(state, mode) {
    const drive = this.drive;
    if (this.terminal) return Promise.reject(this.terminal);
    // Output waits for a parked gate.
    // Disposal is signalled once, after one macrotask, before idle detection.
    if (this.closing && !drive.disposalSignalled) {
      drive.disposalSignalled = true;
      return this.parkDrive(drive, true);
    }
    if (mode === relinquishMode.turn || this.queue.some(entry => entry.target.state === state)) {
      return this.parkDrive(drive, true);
    }
    if (mode !== relinquishMode.held && !this.hasWakeSources()) return relinquishStatus.idle;
    return this.parkDrive(drive, false);
  }

  // A parked gate is the drive's output safe point: the pump runs on a
  // microtask once the drive has suspended, never inside this import, and
  // only while that gate is still parked. A numeric IDLE parks nothing and
  // starts no sink, even if the drive then switches coroutines.
  parkDrive(drive, turn) {
    // Unload already gave the parked drive its one cancellation turn.
    // Neither a later macrotask nor a retained host reply can be required.
    if (this.unloading) return Promise.reject(this.abandon());
    const gate = deferred();
    drive.gate = gate;
    if (turn) this.scheduleTurn();
    if (!this.closing) queueMicrotask(() => this.pumpStreams(gate));
    return gate.promise;
  }

  pumpStreams(gate) {
    const token = this.active;
    if (this.drive?.gate !== gate || !this.pumpable(token)) return;
    this.out.pump(token);
    this.err.pump(token);
  }

  // A pump may start a sink call only while the operation's drive is
  // suspended on a relinquish gate.
  pumpable(token) {
    return token !== undefined && this.active === token && !token.interrupted && !this.closing &&
      !this.terminal && this.drive?.gate !== undefined;
  }

  // A later JS call is not a wake source: only queued owner work, an open
  // owner request or listener, or an already scheduled wake. Titan passes
  // its BrowserPin wake source with the relinquish mode.
  hasWakeSources() {
    const owner = this.ownerState;
    if (this.turnScheduled || this.queue.some(entry => entry.target.state === owner)) {
      return true;
    }
    for (const request of this.requests) if (request.state === owner) return true;
    return false;
  }

  // titan_browser_host_callback(state, 1): a synchronous C callback runs
  // unless the instance is closing, exited or poisoned. Titan checked the state.
  callbackAdmit() {
    return !this.closing && !this.exited && !this.terminal;
  }

  operationName() {
    return this.active?.operation ?? 'drive';
  }

  // The owner's items queued now form the turn's batch, in FIFO order.
  batchItems(state) {
    if (this.terminal) return 0;
    const keep = [];
    for (const entry of this.queue) {
      if (entry.target.state === state) {
        this.detachQueueEntry(entry);
        this.batch.push(entry);
      } else {
        keep.push(entry);
      }
    }
    this.queue = keep;
    return this.batch.length;
  }

  nextItem(pointer) {
    if (this.terminal) return 0;
    while (this.batch.length) {
      const item = this.batch.shift();
      if (item.settled) continue;
      const {record, target, request} = item;
      // Released targets retire undelivered and cancelled requests drop their
      // events; a settled one-shot still delivers, as in drain().
      if (request?.cancelled || item.gate?.cancelled || record?.released || this.states.get(target.state) === 'closed') {
        if (item.kind === 'call') {
          this.finishCall(item, {error: failure('HANDLE', 'browser callable is foreign, released, or belongs to a closed state')});
        }
        continue;
      }
      const allocations = [], temporary = [];
      let id, argv;
      try {
        id = this.nextOperationId();
        argv = this.marshalValues(target.state, item.args, allocations, temporary);
      } catch (cause) {
        // Poisoned marshalling must not enqueue or hand back delivery work.
        if (this.terminal) return 0;
        this.releaseMarshalled(allocations, temporary);
        if (item.kind === 'call') this.finishCall(item, {error: cause});
        else {
          if (this.failRequestEvent(item, cause)) continue;
          this.reportNotification('callback', this.operationName(), cause);
          if (request) {
            this.writeDelivery(pointer, 0n, deliveryKind.undelivered, target, 0, 0);
            return 1;
          }
        }
        continue;
      }
      this.delivering = {id, item, allocations, temporary, settled: false};
      this.writeDelivery(pointer, id, item.kind === 'call' ? deliveryKind.call : deliveryKind.notify,
        target, item.args.length, argv);
      return 1;
    }
    return 0;
  }

  writeDelivery(pointer, id, kind, target, argc, argv) {
    const view = this.heapView(pointer, deliverySize);
    dvSetBigUint64(view, 0, id, true);
    dvSetUint32(view, 8, kind, true);
    dvSetUint32(view, 12, target.slot, true);
    dvSetUint32(view, 16, target.generation, true);
    dvSetUint32(view, 20, argc, true);
    dvSetUint32(view, 24, argv, true);
  }

  // A request's unmarshallable success event becomes a failure in the live queue.
  failRequestEvent(item, cause) {
    const request = item.request;
    if (!request || item.target === request.rejected) return false;
    this.queue.push({kind: 'notify', target: request.rejected,
      args: this.snapshotFailureArguments(request.state, cause), request});
    return true;
  }

  settleQueued(pointer) {
    if (this.terminal) return;
    const view = this.heapView(pointer, 48);
    const id = dvGetBigUint64(view, 0, true), operation = dvGetUint32(view, 8, true);
    const delivering = this.delivering;
    if (!delivering || delivering.id !== id || delivering.settled || operation !== operationKinds.invoke) {
      this.poison(failure('PROTOCOL', 'browser delivery reported a duplicate or mismatched settlement'));
      return;
    }
    delivering.settled = true;
    const item = delivering.item;
    const checkReturnCaps = Boolean(this.reflection && item.kind === 'call');
    const record = this.completionAt(view, id, operation, checkReturnCaps);
    if (item.kind !== 'call') {
      // A notification's value is discarded; its failure has no caller.
      if (record.failed) this.reportNotification('callback', this.operationName(), this.titanError(record));
      return;
    }
    if (item.settled) return;
    if (record.failed) this.finishCall(item, {error: this.titanError(record)});
    else if (record.decodeError) this.finishCall(item, {error: record.decodeError});
    else if (record.values.length !== 1) {
      this.poison(failure('PROTOCOL', 'browser invoke must return one value'));
      return;
    } else if (!item.task) this.finishCall(item, {value: record.values[0]});
    else if (item.outcome) this.finishCall(item);
    else this.openTasks.add(item);
  }

  itemDone(state, id) {
    const delivering = this.delivering;
    if (this.terminal) {
      this.delivering = undefined;
      return;
    }
    if (delivering?.id !== id || this.drive?.state !== state) {
      this.poison(failure('PROTOCOL', 'browser delivery finished an unknown item'));
      return;
    }
    this.delivering = undefined;
    this.releaseMarshalled(delivering.allocations, delivering.temporary);
    if (!delivering.settled) {
      this.poison(failure('PROTOCOL', 'browser delivery returned without settlement'));
      return;
    }
  }

  openState(record = 0) {
    this.nextState = (this.nextState ?? 0) + 1;
    if (this.nextState > 0xffffffff) throw failure('STATE', 'browser state identity exhausted');
    this.states.set(this.nextState, 'open');
    if (record) this.stateRecords.set(this.nextState, record >>> 0);
    return this.nextState;
  }

  stateRecord(state) {
    if (this.terminal) return 0;
    return this.stateRecords.get(state) ?? 0;
  }

  markStateClosing(state) {
    if (this.states.get(state) !== 'closed') this.states.set(state, 'closing');
    for (const request of this.requests) {
      if (request.state === state) {
        try { this.cancelRequest(request); }
        catch (cause) { this.retirementFailure ||= failure('HOST', 'browser host cancellation failed', cause); }
      }
    }
  }

  releaseOwnedSlot(state, slot, generation) {
    const entry = this.slots.get(slot);
    if (entry?.state === state) this.releaseSlot(slot, generation);
  }

  adoptSlot(state, slot, generation) {
    const entry = this.getSlot(state, slot, generation);
    entry.temporary = false;
  }

  // titan_browser_host_retain: a Titan owner of a borrowed slot (a call_sync
  // HANDLE argument) holds a unit of its own, so its release leaves the
  // caller's unit in place.
  retainSlot(state, slot, generation) {
    const entry = this.getSlot(state, slot, generation, 'value');
    entry.units++;
  }

  binding(pointer, length, state) {
    const name = textDecode(utf8Decoder, this.bytesAt(pointer, length));
    // Reserved `titan:` names resolve only to SDK sources, never to user bindings.
    if (name.startsWith('titan:')) {
      const value = sdkBindings[name]?.(this, state);
      if (value === undefined) throw new Error(`unknown browser binding ${name}`);
      return {kind: kind.handle, value, state, meta: SDK_BINDING_META};
    }
    const bindings = this.options.bindings;
    if (!bindings || !objectHasOwn(bindings, name)) throw new Error(`unknown browser binding ${name}`);
    const value = bindings[name];
    if (wrapperRecords.has(value)) this.validateCallable(value, state);
    if (syncWrapperRecords.has(value)) {
      this.validateSyncCallable(value, state);
      return {kind: kind.handle, value, state, meta: {rights: CAP_PASS_ARG | CAP_PASS_FN, bindingName: name}};
    }
    const isFn = typeof value === 'function';
    let meta;
    if (this.reflection) {
      let rights = isFn
        ? (CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN | CAP_REFLECT)
        : (CAP_PASS_ARG | CAP_REFLECT);
      const bc = this.reflection.bindingCaps.get(name);
      if (bc) rights |= bc.caps;
      if (isFn && this.reflection.byCtor.has(value) && bc?.construct !== false) {
        rights |= CAP_CONSTRUCT;
      }
      meta = {
        rights,
        nominalBrand: bc?.nominalBrand ?? null,
        bindingName: name,
        awaitPolicy: bc?.awaitPolicy ?? null,
      };
    } else {
      meta = {
        rights: isFn
          ? (CAP_CALL | CAP_PASS_ARG | CAP_PASS_FN | CAP_AWAIT)
          : (CAP_PASS_ARG | CAP_AWAIT | CAP_BUFFER_READ | CAP_BUFFER_WRITE |
             CAP_DOM_OBSERVE | CAP_DOM_PREVENT | CAP_DOM_EXTRACT),
        bindingName: name,
      };
    }
    return {kind: kind.handle, value, state, meta};
  }

  // A binding, listener subscription, cancel or sink runs as host code: an
  // immediate reverse entry from it rejects with REENTRY.
  hostInvoke(target, thisValue, args) {
    this.inHost++;
    try { return reflectApply(target, thisValue, args); }
    finally { this.inHost--; }
  }

  hostConstruct(ctor, args) {
    this.inHost++;
    try { return reflectConstruct(ctor, args); }
    finally { this.inHost--; }
  }

  hostCall(state, slot, generation, count, pointer) {
    const entry = this.getSlot(state, slot, generation, 'value');
    if ((entry.rights & CAP_CALL) === 0) {
      throw this.capabilityError('browser handle is not authorized for direct call');
    }
    const target = entry.value;
    if (typeof target !== 'function') throw new TypeError('browser binding is not callable');
    if (weakSetHas(sdkTrustedListenerFns, target)) {
      throw new TypeError('browser SDK event source must be started with listen()');
    }
    const policy = entry.bindingName !== null ? this.reflection?.bindingPolicies.get(entry.bindingName) : undefined;
    const acceptsOpaque = Boolean(policy?.acceptsOpaque);
    const decoded = this.decodeValues(state, pointer, count, {checkCaps: true, acceptsOpaque});
    try {
      if (policy) this.checkArgPolicy(decoded, policy, 0);
    } catch (cause) {
      this.rollbackDecoded(decoded);
      throw cause;
    }
    this.commitDecoded(decoded);
    const value = this.hostInvoke(target, undefined, decoded.values);
    const meta = this.computeCallReturnMeta(entry, policy, value);
    return {value, state, meta};
  }

  // --- §3.1 Descriptor-owner-authenticated reflection ---
  resolveMemberRule(target, nominalBrand, opName, member) {
    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
      throw this.capabilityError('browser reflection requires an object or function handle');
    }
    const reflection = this.reflection;
    if (typeof target === 'function') {
      const cb = reflection.byCtor.get(target);
      if (cb) {
        const staticMap = opName === 'get' ? cb.staticGet
          : opName === 'set' ? cb.staticSet
          : opName === 'invoke' ? cb.staticInvoke : cb.staticInvokeAsync;
        const rule = staticMap.get(member);
        if (rule) return rule;
      }
    }
    const tb = reflection.byTarget.get(target);
    if (tb) {
      const rule = tb[opName].get(member);
      if (rule) return rule;
    }
    if (nominalBrand) {
      const nb = reflection.byNominal.get(nominalBrand);
      if (nb) {
        const rule = nb[opName].get(member);
        if (rule) return rule;
      }
    }
    let cur = reflectGetPrototypeOf(target);
    let depth = 0;
    while (cur !== null && cur !== Object.prototype && cur !== Function.prototype && depth < 32) {
      const pb = reflection.byPrototype.get(cur);
      if (pb) {
        const rule = pb[opName].get(member);
        if (rule) return rule;
      }
      cur = reflectGetPrototypeOf(cur);
      depth++;
    }
    throw this.capabilityError(`browser reflection denies ${opName} '${member}'`);
  }

  prepareMemberMethod(target, member, rule) {
    if (rule.dispatch === 'pinned-method') {
      assertUnshadowedOwner(target, rule.owner, member);
      return rule.fn;
    }
    if (rule.dispatch === 'own-method') {
      const own = reflectGetOwnPropertyDescriptor(target, member);
      if (!own || !('value' in own) || typeof own.value !== 'function' || FORBIDDEN_FUNCTIONS.has(own.value)) {
        throw this.capabilityError(`browser reflection member '${member}' is not a permitted own method`);
      }
      return own.value;
    }
    throw this.capabilityError(`browser reflection member '${member}' is not invokable`);
  }

  execGetRule(target, member, rule) {
    if (rule.dispatch === 'pinned-getter') {
      assertUnshadowedOwner(target, rule.owner, member);
      return reflectApply(rule.get, target, EMPTY_VALUES);
    }
    if (rule.dispatch === 'proto-data') {
      const own = reflectGetOwnPropertyDescriptor(target, member);
      if (target === rule.owner) {
        if (!own || !('value' in own)) throw this.capabilityError(`browser reflection member '${member}' is shadowed`);
        return own.value;
      }
      if (own !== undefined) {
        if (!('value' in own)) throw this.capabilityError(`browser reflection member '${member}' is shadowed by an accessor`);
        return own.value;
      }
      assertUnshadowedOwner(target, rule.owner, member);
      return rule.value;
    }
    const own = reflectGetOwnPropertyDescriptor(target, member);
    if (own === undefined) {
      if (rule.optional) {
        let cur = reflectGetPrototypeOf(target), depth = 0;
        while (cur !== null && depth < 32) {
          if (reflectGetOwnPropertyDescriptor(cur, member) !== undefined) {
            throw this.capabilityError(`browser reflection member '${member}' is shadowed on prototype`);
          }
          cur = reflectGetPrototypeOf(cur);
          depth++;
        }
        if (cur !== null) {
          throw this.capabilityError(`browser reflection prototype chain depth limit exceeded for '${member}'`);
        }
        return undefined;
      }
      throw this.capabilityError(`browser reflection member '${member}' is not an own data property`);
    }
    if (!('value' in own)) {
      throw this.capabilityError(`browser reflection member '${member}' is not an own data property`);
    }
    return own.value;
  }

  // W1-C6: Validate descriptor, owner chain, shadowing, writability and createOwn
  // BEFORE commitDecoded so denied ops leave fresh callables unexposed and rolled back.
  prepareMemberAction(target, opName, member, rule) {
    if (opName === 'invoke') return this.prepareMemberMethod(target, member, rule);
    if (rule.dispatch === 'pinned-setter') {
      assertUnshadowedOwner(target, rule.owner, member);
      return {kind: 'setter', fn: rule.set};
    }
    const own = reflectGetOwnPropertyDescriptor(target, member);
    if (own !== undefined) {
      if (!('value' in own) || own.writable !== true) {
        throw this.capabilityError(`browser reflection member '${member}' is not a writable own data property`);
      }
      return {kind: 'define-existing'};
    }
    if (!rule.createOwn) {
      throw this.capabilityError(`browser reflection does not allow creating own property '${member}'`);
    }
    let cur = reflectGetPrototypeOf(target), depth = 0;
    while (cur !== null && depth < 32) {
      const pdesc = reflectGetOwnPropertyDescriptor(cur, member);
      if (pdesc !== undefined) {
        if ('get' in pdesc || 'set' in pdesc || !pdesc.writable) {
          throw this.capabilityError(`browser reflection cannot create own property '${member}' over prototype descriptor`);
        }
        break;
      }
      cur = reflectGetPrototypeOf(cur);
      depth++;
    }
    if (cur !== null && depth >= 32) {
      throw this.capabilityError(`browser reflection prototype chain too deep for '${member}'`);
    }
    if (!reflectIsExtensible(target)) {
      throw new TypeError(`browser reflection failed to define '${member}'`);
    }
    return {kind: 'define-new'};
  }

  execPreparedAction(target, member, action, args) {
    if (typeof action === 'function') return reflectApply(action, target, args);
    if (action.kind === 'setter') { reflectApply(action.fn, target, [args[0]]); return undefined; }
    if (!reflectDefineProperty(target, member, dataDesc(args[0], action.kind === 'define-new'))) {
      throw new TypeError(`browser reflection failed to ${action.kind === 'define-new' ? 'define' : 'set'} '${member}'`);
    }
    return undefined;
  }

  hostOp(state, op, slot, generation, memberPtr, memberLen, subPtr, subLen, argc, argsPtr) {
    if (!this.reflection) throw this.capabilityError('browser reflection is not enabled');
    const entry = this.getSlot(state, slot, generation, 'value');
    // Only a top-level synchronous invoke may lease scratch. A host method
    // (or a descriptor trap) can reenter here at any arity. hostStart and
    // completions may retain their decoded arrays, so always own theirs.
    let frame, decoded;
    this.hostOpDepth++;
    try {
      if (this.hostOpDepth === 1 && op === opKind.invoke && argc > 0 && argc <= maxInvokeArity) {
        const frames = this.invokeFrames ??= objectCreate(null);
        frame = frames[argc] ??= invokeFrame(argc);
      }
      decoded = this.decodeValues(state, argsPtr, argc,
        op === opKind.instanceof ? INSTANCEOF_ARGUMENTS : CHECK_ARGUMENTS, frame);
      if (op === opKind.construct) {
        if ((entry.rights & CAP_CONSTRUCT) === 0) {
          throw this.capabilityError('browser handle lacks construct capability');
        }
        const ctor = entry.value;
        const cb = typeof ctor === 'function' ? this.reflection.byCtor.get(ctor) : undefined;
        if (!cb || !cb.construct) throw this.capabilityError('browser constructor is not authorized for construct');
        this.checkArgPolicy(decoded, cb.construct, 0);
        this.commitDecoded(decoded);
        const value = this.hostConstruct(ctor, decoded.values);
        return {kind: kind.handle, value, state, meta: this.computePolicyEgressMeta(cb.construct, value)};
      }
      if (op === opKind.instanceof) {
        if ((entry.rights & CAP_REFLECT) === 0) {
          throw this.capabilityError('browser handle lacks reflection capability');
        }
        const ctorEntry = argc === 1 ? decoded.entries?.[0] : undefined;
        if (!ctorEntry) throw new TypeError('browser instance_of requires a constructor handle');
        if ((ctorEntry.rights & CAP_CONSTRUCT) === 0) {
          throw this.capabilityError('browser constructor handle lacks construct capability');
        }
        const ctor = ctorEntry.value;
        const cb = typeof ctor === 'function' ? this.reflection.byCtor.get(ctor) : undefined;
        if (!cb || !cb.instanceof) throw this.capabilityError('browser constructor is not authorized for instanceof');
        this.commitDecoded(decoded);
        const target = entry.value;
        let result = false;
        if (target !== null && (typeof target === 'object' || typeof target === 'function')) {
          this.inHost++;
          try { result = target instanceof ctor; }
          finally { this.inHost--; }
        }
        return {value: result, state};
      }
      if ((entry.rights & CAP_REFLECT) === 0) {
        throw this.capabilityError('browser handle lacks reflection capability');
      }
      const member = this.memberName(memberPtr, memberLen);
      if (!member || FORBIDDEN_MEMBERS.has(member)) {
        throw this.capabilityError(`browser reflection member '${member}' is forbidden`);
      }
      if (op === opKind.get || op === opKind.set || op === opKind.invoke) {
        if (op === opKind.get && argc !== 0) throw new TypeError('browser get takes no arguments');
        if (op === opKind.set && argc !== 1) throw new TypeError('browser set requires one value');
        if (op === opKind.get) {
          let rule, out;
          this.inHost++;
          try {
            rule = this.resolveMemberRule(entry.value, entry.nominalBrand, 'get', member);
            out = this.execGetRule(entry.value, member, rule);
          } finally { this.inHost--; }
          return {value: out, state, meta: this.computePolicyEgressMeta(rule, out)};
        }
        const opName = op === opKind.set ? 'set' : 'invoke';
        let rule, action;
        this.inHost++;
        try {
          rule = this.resolveMemberRule(entry.value, entry.nominalBrand, opName, member);
          action = this.prepareMemberAction(entry.value, opName, member, rule);
        } finally { this.inHost--; }
        this.checkArgPolicy(decoded, rule, 0);
        this.commitDecoded(decoded);
        let out;
        this.inHost++;
        try { out = this.execPreparedAction(entry.value, member, action, decoded.values); }
        finally { this.inHost--; }
        if (op === opKind.set || out === undefined || out === null) return NIL_RESPONSE;
        return {value: out, state, meta: this.computePolicyEgressMeta(rule, out)};
      }
      if (op === opKind.getPath || op === opKind.setPath || op === opKind.invokePath) {
        const sub = this.memberName(subPtr, subLen);
        if (!sub || FORBIDDEN_MEMBERS.has(sub)) {
          throw this.capabilityError(`browser reflection path member '${sub}' is forbidden`);
        }
        if (op === opKind.getPath && argc !== 0) throw new TypeError('browser get_path takes no arguments');
        if (op === opKind.setPath && argc !== 1) throw new TypeError('browser set_path requires one value');
        const hop2Op = op === opKind.getPath ? 'get' : (op === opKind.setPath ? 'set' : 'invoke');
        let mid, rule2, action2;
        this.inHost++;
        try {
          const rule1 = this.resolveMemberRule(entry.value, entry.nominalBrand, 'get', member);
          mid = this.execGetRule(entry.value, member, rule1);
          const midMeta = this.computePolicyEgressMeta(rule1, mid);
          if (!midMeta || (midMeta.rights & CAP_REFLECT) === 0) {
            throw this.capabilityError(`browser reflection hop '${member}' result is not reflectable`);
          }
          rule2 = this.resolveMemberRule(mid, midMeta.nominalBrand, hop2Op, sub);
          if (op === opKind.getPath) {
            const out = this.execGetRule(mid, sub, rule2);
            return {value: out, state, meta: this.computePolicyEgressMeta(rule2, out)};
          }
          action2 = this.prepareMemberAction(mid, hop2Op, sub, rule2);
        } finally { this.inHost--; }
        this.checkArgPolicy(decoded, rule2, 0);
        this.commitDecoded(decoded);
        let out;
        this.inHost++;
        try { out = this.execPreparedAction(mid, sub, action2, decoded.values); }
        finally { this.inHost--; }
        if (op === opKind.setPath || out === undefined || out === null) return NIL_RESPONSE;
        return {value: out, state, meta: this.computePolicyEgressMeta(rule2, out)};
      }
      throw failure('PROTOCOL', 'unknown browser host_op kind');
    } catch (cause) {
      // A partial decode already rolled back its provisional pins.
      if (decoded) this.rollbackDecoded(decoded);
      throw cause;
    } finally {
      if (frame) {
        for (let i = 0; i < argc; ++i) frame.values[i] = frame.entries[i] = undefined;
        frame.callables = frame.newSyncCallables = frame.optionArgIndices = null;
        frame.firstKind = 0;
      }
      this.hostOpDepth--;
    }
  }

  // --- §3.3 Mode 1 Retained TypedArray + Mode 2 Zero-Copy Leaf Sinks ---
  readU32Params(paramsPtr, argc) {
    const out = new Array(argc);
    if (argc === 0) return out;
    const {view} = this.memorySlice(paramsPtr, argc * 4);
    for (let i = 0; i < argc; ++i) out[i] = dvGetUint32(view, paramsPtr + i * 4, true);
    return out;
  }

  memoryBytes(pointer, length) {
    const {buf, base} = this.memorySlice(pointer, length);
    return new NativeUint8Array(buf, base + pointer, length);
  }

  copyFromMemory(dstView, srcPtr, srcLen) {
    taSet(dstView, this.memoryBytes(srcPtr, srcLen));
  }

  decodeIsolatedUtf8(textPtr, textLen) {
    if (textLen === 0) return '';
    const copy = new NativeUint8Array(textLen);
    this.copyFromMemory(copy, textPtr, textLen);
    return textDecode(utf8Decoder, copy);
  }

  inspectTypedArrayTarget(state, slot, generation, requiredCap) {
    const entry = this.getSlot(state, slot, generation, 'value');
    if ((entry.rights & requiredCap) === 0) {
      throw this.capabilityError('browser TypedArray handle lacks required buffer capability');
    }
    const dst = entry.value;
    let tag;
    try { tag = getTypedArrayTag(dst); }
    catch { tag = undefined; }
    const taKind = tag ? tagToKind[tag] : undefined;
    if (!taKind) throw new TypeError('browser handle is not a supported TypedArray');
    const dstBuf = getTypedArrayBuffer(dst);
    if (dstBuf === this.memorySlice(0, 0).buf) {
      throw failure('HANDLE', 'browser TypedArray backed by WebAssembly memory is not allowed');
    }
    if (isBufferDetached(dstBuf)) {
      throw new TypeError('browser TypedArray backing ArrayBuffer is detached');
    }
    return {
      entry, dst, taKind,
      width: typedArrayWidths[taKind],
      dstBuf,
      dstByteOff: getTypedArrayByteOffset(dst),
      dstByteLen: getTypedArrayByteLength(dst),
      dstLen: getTypedArrayLength(dst),
    };
  }

  // A sink's native leaf on a handle: reflection enabled, CAP_REFLECT, the
  // native brand, and a manifest `invoke` rule for exactly this method that
  // pins the captured native, with no shadowing owner and no argument
  // constraints to bypass.
  authorizeNativeSink(state, slot, generation, methodName, label, brand) {
    if (!this.reflection) throw this.capabilityError(`browser ${label} sink requires reflection manifest authorization`);
    const entry = this.getSlot(state, slot, generation, 'value');
    if ((entry.rights & CAP_REFLECT) === 0) {
      throw this.capabilityError(`browser ${label} handle lacks reflection capability`);
    }
    const ctx = entry.value;
    if (ctx === null || typeof ctx !== 'object') throw new TypeError(`browser handle is not a ${label} context`);
    let native;
    this.inHost++;
    try {
      native = brand(ctx);
      if (native === null) throw new TypeError(`browser handle is not a ${label} context`);
      if (!native.raw || !native.fn) throw new RangeError(`browser ${label} ${methodName} is unavailable`);
      const rule = this.resolveMemberRule(ctx, entry.nominalBrand, 'invoke', methodName);
      if (rule.dispatch !== 'pinned-method' || rule.fn !== native.raw) {
        throw this.capabilityError(`browser ${label} sink '${methodName}' requires the native prototype method`);
      }
      assertUnshadowedOwner(ctx, rule.owner, methodName);
      if (rule.argBrands || rule.argCaps) {
        throw this.capabilityError(`browser ${label} sink '${methodName}' cannot bypass rule argument constraints`);
      }
    } finally { this.inHost--; }
    return {ctx, fn: native.fn};
  }

  authorizeWebGLSink(state, slot, generation, methodName) {
    const methods = webglSinkMethods[methodName];
    if (!methods) throw failure('PROTOCOL', `unknown browser WebGL sink method '${methodName}'`);
    return this.authorizeNativeSink(state, slot, generation, methodName, 'WebGL', ctx => {
      if (isNativeWebGL2(ctx)) return methods.webgl2;
      return isNativeWebGL1(ctx) ? methods.webgl1 : null;
    });
  }

  authorizeCanvas2DSink(state, slot, generation) {
    return this.authorizeNativeSink(state, slot, generation, 'putImageData', 'Canvas2D',
      ctx => nativeCanvas2D(ctx) ?? null);
  }

  // A pixel view over Wasm memory for a typed WebGL pixel op: the element
  // type `pixelType` names, aligned, inside linear memory. A nil pointer with
  // no bytes is an empty view.
  webglPixelView(pixelType, ptr, len, label) {
    const px = webglPixelTypeMap[pixelType];
    if (!px) throw new RangeError(`unsupported WebGL pixel_type for zero-copy ${label}`);
    const [ViewCtor, W] = px;
    if (len % W !== 0 || ptr % W !== 0) throw new RangeError('browser WebGL pixel buffer alignment mismatch');
    const {buf, base} = this.memorySlice(ptr, len);
    return new ViewCtor(buf, base + ptr, len / W);
  }

  hostBytesSink(state, op, slot, generation, srcPtr, srcLen, textPtr, textLen, argc, paramsPtr) {
    const baseOwnedRights = CAP_PASS_ARG | (this.reflection ? CAP_REFLECT : 0);
    switch (op) {
      case sinkOp.blob: {
        if (argc !== 0) throw failure('PROTOCOL', 'blob sink expects 0 params');
        if (typeof NativeBlob !== 'function') throw new RangeError('browser Blob is unavailable');
        const blobOpts = makeBlobOpts(this.decodeIsolatedUtf8(textPtr, textLen));
        const {shared} = this.memorySlice(srcPtr, srcLen);
        // Direct WebIDL transient borrow ONLY on positive opt-in + non-shared ArrayBuffer.
        if (this.options.directBlobBorrow === true && !shared) {
          const blob = new NativeBlob(oneShotIterable(this.memoryBytes(srcPtr, srcLen)), blobOpts);
          return {kind: kind.handle, value: blob, state, meta: {rights: baseOwnedRights}};
        }
        const copyBuf = new NativeArrayBuffer(srcLen);
        this.copyFromMemory(new NativeUint8Array(copyBuf), srcPtr, srcLen);
        return {kind: kind.handle, value: new NativeBlob(oneShotIterable(copyBuf), blobOpts), state, meta: {rights: baseOwnedRights}};
      }
      case sinkOp.imageDataRgba: {
        if (argc !== 2) throw failure('PROTOCOL', 'imageData sink expects 2 params');
        if (typeof NativeImageData !== 'function' || !getImageDataData) throw new RangeError('browser ImageData is unavailable');
        const [w, h] = this.readU32Params(paramsPtr, 2);
        if (w < 1 || w > 0x7fffffff || h < 1 || h > 0x7fffffff || w > Math.floor(0xffffffff / 4 / h) || w * h * 4 !== srcLen) {
          throw new RangeError('browser ImageData dimensions do not match RGBA byte length');
        }
        const img = new NativeImageData(w, h);
        this.copyFromMemory(getImageDataData(img), srcPtr, srcLen);
        return {kind: kind.handle, value: img, state, meta: {rights: baseOwnedRights}};
      }
      case sinkOp.typedAlloc: {
        if (argc !== 2) throw failure('PROTOCOL', 'typedAlloc expects 2 params');
        const [taKind, elemCount] = this.readU32Params(paramsPtr, 2);
        const Ctor = typedArrayCtors[taKind], W = typedArrayWidths[taKind];
        if (!Ctor) throw new RangeError('unknown browser TypedArray kind');
        if (elemCount * W > 0xffffffff) throw new RangeError('browser TypedArray allocation exceeds 4 GiB');
        return {kind: kind.handle, value: new Ctor(new NativeArrayBuffer(elemCount * W)), state, meta: {rights: baseOwnedRights | CAP_BUFFER_READ | CAP_BUFFER_WRITE}};
      }
      case sinkOp.typedFromBytes: {
        if (argc !== 1) throw failure('PROTOCOL', 'typedFromBytes expects 1 param');
        const [taKind] = this.readU32Params(paramsPtr, 1);
        const Ctor = typedArrayCtors[taKind], W = typedArrayWidths[taKind];
        if (!Ctor) throw new RangeError('unknown browser TypedArray kind');
        if (srcLen % W !== 0) throw new RangeError('browser source byte length is not a multiple of TypedArray element width');
        const buf = new NativeArrayBuffer(srcLen);
        this.copyFromMemory(new NativeUint8Array(buf), srcPtr, srcLen);
        return {kind: kind.handle, value: new Ctor(buf), state, meta: {rights: baseOwnedRights | CAP_BUFFER_READ | CAP_BUFFER_WRITE}};
      }
      case sinkOp.typedWrite: {
        if (argc !== 2) throw failure('PROTOCOL', 'typedWrite expects 2 params');
        const [elemOffset, expectedKind] = this.readU32Params(paramsPtr, 2);
        const info = this.inspectTypedArrayTarget(state, slot, generation, CAP_BUFFER_WRITE);
        if (expectedKind !== 0 && info.taKind !== expectedKind) throw new TypeError('browser TypedArray kind mismatch');
        if (srcLen % info.width !== 0) throw new RangeError('browser source byte length is not aligned to TypedArray element width');
        const byteOff = elemOffset * info.width;
        if (byteOff < 0 || byteOff + srcLen > info.dstByteLen) throw new RangeError('browser TypedArray write is out of bounds');
        this.copyFromMemory(new NativeUint8Array(info.dstBuf, info.dstByteOff + byteOff, srcLen), srcPtr, srcLen);
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.typedWriteBytes: {
        if (argc !== 1) throw failure('PROTOCOL', 'typedWriteBytes expects 1 param');
        const [byteOffset] = this.readU32Params(paramsPtr, 1);
        const info = this.inspectTypedArrayTarget(state, slot, generation, CAP_BUFFER_WRITE);
        if (byteOffset + srcLen > info.dstByteLen) throw new RangeError('browser TypedArray byte write is out of bounds');
        this.copyFromMemory(new NativeUint8Array(info.dstBuf, info.dstByteOff + byteOffset, srcLen), srcPtr, srcLen);
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.typedRead: {
        if (argc !== 3) throw failure('PROTOCOL', 'typedRead expects 3 params');
        const [byteOffset, byteLength, hasLength] = this.readU32Params(paramsPtr, 3);
        const info = this.inspectTypedArrayTarget(state, slot, generation, CAP_BUFFER_READ);
        if (byteOffset > info.dstByteLen) throw new RangeError('browser TypedArray read offset is out of bounds');
        const avail = info.dstByteLen - byteOffset, effLen = hasLength ? byteLength : avail;
        if (effLen > avail) throw new RangeError('browser TypedArray read length is out of bounds');
        return {kind: kind.bytes, value: {buffer: info.dstBuf, byteOffset: info.dstByteOff + byteOffset, byteLength: effLen}, state};
      }
      case sinkOp.typedByteLength:
      case sinkOp.typedLength: {
        if (argc !== 0) throw failure('PROTOCOL', 'typedLength expects 0 params');
        const info = this.inspectTypedArrayTarget(state, slot, generation, CAP_BUFFER_READ);
        return {value: BigInt(op === sinkOp.typedByteLength ? info.dstByteLen : info.dstLen), state};
      }
      case sinkOp.typedSubarray: {
        if (argc !== 3) throw failure('PROTOCOL', 'typedSubarray expects 3 params');
        const [begin, finish, hasFinish] = this.readU32Params(paramsPtr, 3);
        const info = this.inspectTypedArrayTarget(state, slot, generation, CAP_BUFFER_READ);
        const end = hasFinish ? finish : info.dstLen;
        if (begin > end || end > info.dstLen) throw new RangeError('browser TypedArray subarray range is out of bounds');
        const sub = new typedArrayCtors[info.taKind](info.dstBuf, info.dstByteOff + begin * info.width, end - begin);
        return {kind: kind.handle, value: sub, state, meta: {rights: info.entry.rights & (CAP_PASS_ARG | CAP_BUFFER_READ | CAP_BUFFER_WRITE | CAP_REFLECT)}};
      }
      case sinkOp.webglBufferSub: {
        if (argc !== 2) throw failure('PROTOCOL', 'webglBufferSub expects 2 params');
        const [target, dstByteOffset] = this.readU32Params(paramsPtr, 2);
        const gl = this.authorizeWebGLSink(state, slot, generation, 'bufferSubData');
        const transient = this.memoryBytes(srcPtr, srcLen);
        this.inHost++;
        try { gl.fn(gl.ctx, target, dstByteOffset, transient); }
        finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.webglTexSub2d: {
        if (argc !== 8) throw failure('PROTOCOL', 'webglTexSub2d expects 8 params');
        const [target, level, xoffset, yoffset, width, height, format, pixelType] = this.readU32Params(paramsPtr, 8);
        const gl = this.authorizeWebGLSink(state, slot, generation, 'texSubImage2D');
        const transient = this.webglPixelView(pixelType, srcPtr, srcLen, 'texSubImage2D');
        this.inHost++;
        try { gl.fn(gl.ctx, target, level, xoffset, yoffset, width, height, format, pixelType, transient); }
        finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.webglBufferData: {
        if (argc !== 2) throw failure('PROTOCOL', 'webglBufferData expects 2 params');
        const [target, usage] = this.readU32Params(paramsPtr, 2);
        const gl = this.authorizeWebGLSink(state, slot, generation, 'bufferData');
        const {buf, base} = this.memorySlice(srcPtr, srcLen);
        // No bytes: the size overload allocates an empty store.
        const data = srcLen === 0 ? 0 : new NativeUint8Array(buf, base + srcPtr, srcLen);
        this.inHost++;
        try { gl.fn(gl.ctx, target, data, usage); }
        finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.webglTexImage2d: {
        if (argc !== 7) throw failure('PROTOCOL', 'webglTexImage2d expects 7 params');
        const [target, level, internalFormat, width, height, format, pixelType] = this.readU32Params(paramsPtr, 7);
        const gl = this.authorizeWebGLSink(state, slot, generation, 'texImage2D');
        // A nil source allocates the texture's storage without data.
        const pixels = srcPtr === 0 && srcLen === 0 ? null
          : this.webglPixelView(pixelType, srcPtr, srcLen, 'texImage2D');
        this.inHost++;
        try { gl.fn(gl.ctx, target, level, internalFormat, width, height, 0, format, pixelType, pixels); }
        finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.webglReadPixels: {
        if (argc !== 6) throw failure('PROTOCOL', 'webglReadPixels expects 6 params');
        const [x, y, width, height, format, pixelType] = this.readU32Params(paramsPtr, 6);
        const gl = this.authorizeWebGLSink(state, slot, generation, 'readPixels');
        const view = this.webglPixelView(pixelType, srcPtr, srcLen, 'readPixels');
        this.inHost++;
        try { gl.fn(gl.ctx, x | 0, y | 0, width, height, format, pixelType, view); }
        finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      case sinkOp.canvasPutImageData: {
        if (argc !== 9) throw failure('PROTOCOL', 'canvasPutImageData expects 9 params');
        const [width, height, dx, dy, hasDirty, dirtyX, dirtyY, dirtyWidth, dirtyHeight] =
          this.readU32Params(paramsPtr, 9);
        const canvas = this.authorizeCanvas2DSink(state, slot, generation);
        if (typeof NativeImageData !== 'function') throw new RangeError('browser ImageData is unavailable');
        if (width < 1 || width > 0x7fffffff || height < 1 || height > 0x7fffffff ||
            width > Math.floor(0xffffffff / 4 / height) || width * height * 4 !== srcLen) {
          throw new RangeError('browser ImageData dimensions do not match RGBA byte length');
        }
        // ImageData cannot wrap shared memory, and a copy would only snapshot
        // bytes another agent may be changing.
        if (this.memorySlice(0, 0).shared) throw new TypeError('browser canvas sink needs a non-shared Wasm memory');
        const {buf, base} = this.memorySlice(srcPtr, srcLen);
        const image = new NativeImageData(new NativeUint8ClampedArray(buf, base + srcPtr, srcLen), width, height);
        this.inHost++;
        try {
          if (hasDirty) canvas.fn(canvas.ctx, image, dx | 0, dy | 0, dirtyX | 0, dirtyY | 0, dirtyWidth, dirtyHeight);
          else canvas.fn(canvas.ctx, image, dx | 0, dy | 0);
        } finally { this.inHost--; }
        return {kind: kind.nil, value: undefined, state};
      }
      default:
        throw failure('PROTOCOL', 'unknown browser host_bytes_sink op');
    }
  }

  // --- §3.5A Restricted Non-Yielding Synchronous Callbacks ---
  getOrCreateSyncCallable(state, slot, generation) {
    if (this.states.get(state) !== 'open') {
      throw failure('STATE', 'browser state is closed or closing');
    }
    if (!slot || !generation) {
      throw failure('HANDLE', 'browser sync callback identity is invalid');
    }
    const key = `${state}:${slot}:${generation}`;
    if (this.callables.has(key)) {
      throw failure('PROTOCOL', 'browser sync callback collides with async callable');
    }
    const existing = this.syncCallables.get(key);
    if (existing) return {fn: existing.fn, record: existing, created: false};
    const record = {owner: this, state, slot, generation, key, closed: false, exposed: false, fn: null};
    const fn = (...args) => invokeSyncWrapper(record, args);
    Object.freeze(fn);
    record.fn = fn;
    syncWrapperRecords.set(fn, record);
    this.syncCallables.set(key, record);
    return {fn, record, created: true};
  }

  invalidateSyncCallable(state, slot, generation) {
    const key = `${state}:${slot}:${generation}`;
    const record = this.syncCallables.get(key);
    if (!record) return 1;
    record.closed = true;
    record.owner = undefined;
    this.syncCallables.delete(key);
    return 1;
  }

  callSyncFromJS(record, args) {
    // Pre-Wasm guards: ZERO Wasm entry, ZERO malloc, ZERO poisoning.
    if (record.closed) throw failure('HANDLE', 'browser sync callback is closed');
    if (this.terminal) throw this.terminal;
    if (this.exited) throw this.exitedError();
    if (this.closing) throw failure('DISPOSED', 'browser instance is disposed');
    if (this.states.get(record.state) !== 'open') {
      throw failure('STATE', 'browser state is closed or closing');
    }
    if (!this.module || !this.backend) throw failure('STATE', stateMessage);
    if (this.backend.callbackDepth >= maxSyncCallbackDepth) {
      throw failure('REENTRY', 'synchronous callback nesting limit exceeded');
    }
    const callSyncExport = this.module.exports.titan_browser_call_sync;
    if (typeof callSyncExport !== 'function') {
      throw failure('PROTOCOL', 'browser image does not export titan_browser_call_sync');
    }
    const state = record.state;
    const copied = this.snapshotArguments(state, args);
    const allocations = [], borrowedHandles = [];
    let msgPtr = 0, msgLen = 0, tracePtr = 0, traceLen = 0, valBytesPtr = 0;
    try {
      const idPtr = this.allocate(12, allocations);
      const resultPtr = this.allocate(56, allocations);
      const argvPtr = copied.length ? this.allocate(copied.length * valueSize, allocations) : 0;
      this.zeroMemory(resultPtr, 56);
      if (copied.length) this.zeroMemory(argvPtr, copied.length * valueSize);
      const idView = this.heapView(idPtr, 12);
      dvSetUint32(idView, 0, state, true);
      dvSetUint32(idView, 4, record.slot, true);
      dvSetUint32(idView, 8, record.generation, true);
      const resInitView = this.heapView(resultPtr, 56);
      dvSetUint32(resInitView, 4, syncExposeCallable | syncRequireSyncPin, true);
      for (let i = 0; i < copied.length; ++i) {
        this.writeValue(argvPtr + i * valueSize, state, copied[i], allocations, borrowedHandles, false);
      }
      let status;
      this.syncCallbackDepth++;
      try {
        status = callSyncExport(idPtr, copied.length, argvPtr, resultPtr) >>> 0;
      } catch (cause) {
        throw this.poison(cause);
      } finally {
        this.syncCallbackDepth--;
      }
      if (this.terminal) throw this.terminal;
      // Re-fetch memory buffer after potential memory.grow() during sync callback.
      const resView = this.heapView(resultPtr, 56);
      const valKind = dvGetUint32(resView, 8, true);
      const valState = dvGetUint32(resView, 12, true);
      const valPtr = dvGetUint32(resView, 24, true);
      const valLen = dvGetUint32(resView, 28, true);
      const valSlot = dvGetUint32(resView, 32, true);
      const valGen = dvGetUint32(resView, 36, true);
      msgPtr = dvGetUint32(resView, 40, true);
      msgLen = dvGetUint32(resView, 44, true);
      tracePtr = dvGetUint32(resView, 48, true);
      traceLen = dvGetUint32(resView, 52, true);
      if (status === responseStatus.ok && (valKind === kind.string || valKind === kind.bytes)) {
        valBytesPtr = valPtr;
      }
      if (status === responseStatus.ok) {
        switch (valKind) {
          case kind.nil: return null;
          case kind.boolean: {
            const b = dvGetBigInt64(resView, 16, true);
            if (b !== 0n && b !== 1n) {
              throw failure('PROTOCOL', 'browser sync callback boolean has invalid representation');
            }
            return b === 1n;
          }
          case kind.integer: return dvGetBigInt64(resView, 16, true);
          case kind.float: return dvGetFloat64(resView, 16, true);
          case kind.string: return textDecode(utf8Decoder, this.bytesAt(valPtr, valLen));
          case kind.bytes: return this.bytesAt(valPtr, valLen);
          case kind.handle: {
            if (valState !== state) throw failure('HANDLE', 'browser sync callback handle belongs to another state');
            const entry = this.getSlot(valState, valSlot, valGen, 'value');
            if (this.reflection) {
              const isFn = typeof entry.value === 'function';
              if ((entry.rights & (isFn ? CAP_PASS_FN : CAP_PASS_ARG)) === 0) {
                throw this.capabilityError(`browser sync callback ${isFn ? 'function ' : ''}handle return is not authorized`);
              }
            }
            return entry.value;
          }
          case kind.callable: {
            try {
              if (valState !== state) throw failure('HANDLE', 'browser sync callback callable belongs to another state');
              const rec = this.callableRecordAt(valState, valSlot, valGen);
              rec.exposed = true;
              return rec.wrapper;
            } catch (cause) {
              if (valState === state && this.callables.has(`${valState}:${valSlot}:${valGen}`)) {
                const wasUnexposed = this.invalidateCallable(valState, valSlot, valGen);
                if (wasUnexposed === 1 && !this.terminal && this.module) {
                  try { this.module.exports.titan_browser_release_callable(valState, valSlot, valGen); }
                  catch (relCause) { this.poison(relCause); }
                }
              }
              throw cause;
            }
          }
          case kind.syncCallable: {
            if (valState !== state) throw failure('HANDLE', 'browser sync callback belongs to another state');
            const {fn, record: retRec} = this.getOrCreateSyncCallable(valState, valSlot, valGen);
            retRec.exposed = true;
            return fn;
          }
          default:
            throw this.poison(failure('PROTOCOL', 'browser sync callback returned an invalid value kind'));
        }
      }
      if (status === responseStatus.titanError) {
        const bytes = msgPtr && msgLen ? this.bytesAt(msgPtr, msgLen) : new NativeUint8Array();
        const trace = tracePtr && traceLen ? this.bytesAt(tracePtr, traceLen) : new NativeUint8Array();
        throw this.titanError({bytes, trace, status: 1});
      }
      if (status === responseStatus.state) {
        const bytes = msgPtr && msgLen ? this.bytesAt(msgPtr, msgLen) : new NativeUint8Array();
        throw failure('STATE', textDecode(utf8Decoder, bytes) || 'browser sync callback state error');
      }
      if (status === responseStatus.memory) {
        throw new RangeError('not enough memory in browser sync callback');
      }
      throw this.poison(failure('PROTOCOL', 'browser sync callback returned an unknown status'));
    } finally {
      // Poison-first stop: make zero further C/Wasm calls once terminal is set.
      if (!this.terminal && this.module) {
        if (valBytesPtr) allocations.push(valBytesPtr);
        if (msgPtr) allocations.push(msgPtr);
        if (tracePtr) allocations.push(tracePtr);
        this.free(allocations);
        for (const handle of borrowedHandles) {
          this.releaseSlot(handle.slot, handle.generation);
        }
      }
    }
  }

  // --- §3.4 & §3.5B Request, Queue Coalescing, Overflow & Abort Lifecycle ---
  newRequest(state, successSlot, successGeneration, failureSlot, failureGeneration) {
    if (this.closing) {
      throw failure('DISPOSED', 'browser state is closing');
    }
    const request = {state,
      success: {state, slot: successSlot, generation: successGeneration},
      rejected: {state, slot: failureSlot, generation: failureGeneration},
      kind: 'starting', cancelled: false, terminated: false, cancelSignalled: false, retired: false,
      cancel: undefined, resultPolicy: undefined, eventGate: undefined, coalesceSlots: undefined,
      terminal: deferred(), cell: undefined};
    request.cell = {target: {owner: this, request}};
    // Reserve the native owner before host acceptance or output publication.
    request.identity = this.newSlot(state, request, 'request');
    this.requests.add(request);
    return request;
  }

  abortRequest(request) {
    this.retireRequest(request, true);
    this.releaseSlot(request.identity.slot, request.identity.generation);
  }

  detachQueueEntry(entry) {
    if (entry.coalesceSlot && entry.coalesceSlot.entry === entry) {
      entry.coalesceSlot.entry = null;
      entry.coalesceSlot.raw = undefined;
    }
    entry.coalesceSlot = undefined;
    if (entry.discreteLimit) {
      if (entry.discreteLimit.pending > 0) entry.discreteLimit.pending--;
      entry.discreteLimit = undefined;
    }
    if (entry.overflowLimit) {
      if (entry.overflowLimit.overflowEntry === entry) {
        entry.overflowLimit.overflowEntry = null;
        entry.overflowLimit.dropped = 0;
      }
      entry.overflowLimit = undefined;
    }
  }

  dropQueuedRequest(request) {
    const keep = [];
    for (const entry of this.queue) {
      if (entry.request === request) this.detachQueueEntry(entry);
      else keep.push(entry);
    }
    this.queue = keep;
  }

  recordOverflow(request, limitState) {
    limitState.dropped++;
    const message = `browser discrete event queue ceiling exceeded (limit=${limitState.maxQueue}, dropped=${limitState.dropped})`;
    const err = failure('OVERFLOW', message);
    err.limit = limitState.maxQueue;
    err.dropped = limitState.dropped;
    const copied = this.snapshotFailureArguments(request.state, err, encodeString(message), false);
    if (limitState.overflowEntry !== null) {
      limitState.overflowEntry.args = copied;
      return;
    }
    const entry = {
      kind: 'notify',
      target: request.rejected,
      args: copied,
      request,
      gate: request.eventGate,
      overflowLimit: limitState,
    };
    limitState.overflowEntry = entry;
    this.queue.push(entry);
    if (request.state === this.ownerState && this.drive) this.wakeDriver();
    else this.scheduleSafePoint();
  }

  emitCoalesced(request, slotState, args, mergeFn, limitState) {
    if (request.retired || request.cancelled || request.terminated || this.terminal) return;
    const owner = request.state === this.ownerState;
    if (this.closing && !(owner && this.retainOwnerWork)) return;
    const target = request.success;
    if (!target || this.states.get(request.state) !== 'open') return;
    try {
      if (slotState.entry !== null) {
        if (mergeFn) {
          const merged = mergeFn(slotState.raw, args);
          if (merged !== null) {
            slotState.entry.args = this.snapshotArguments(request.state, merged);
            slotState.raw = merged;
            return;
          }
          // Barrier (e.g., wheel deltaMode change): seal old entry and enqueue fresh bounded slot.
          slotState.entry.coalesceSlot = undefined;
          slotState.entry = null;
          slotState.raw = undefined;
        } else {
          slotState.entry.args = this.snapshotArguments(request.state, args);
          slotState.raw = args;
          return;
        }
      }
      if (limitState && limitState.pending >= limitState.maxQueue) {
        this.recordOverflow(request, limitState);
        return;
      }
      const copied = this.snapshotArguments(request.state, args);
      const entry = {
        kind: 'notify',
        target,
        args: copied,
        request,
        gate: request.eventGate,
        coalesceSlot: slotState,
        discreteLimit: limitState || undefined,
      };
      if (limitState) limitState.pending++;
      slotState.entry = entry;
      slotState.raw = args;
      this.queue.push(entry);
      if (owner && this.drive) this.wakeDriver();
      else this.scheduleSafePoint();
    } catch (cause) {
      this.emitRequest(request, [cause], true);
    }
  }

  emitDiscreteBounded(request, limitState, args) {
    if (request.retired || request.cancelled || request.terminated || this.terminal) return;
    const owner = request.state === this.ownerState;
    if (this.closing && !(owner && this.retainOwnerWork)) return;
    const target = request.success;
    if (!target || this.states.get(request.state) !== 'open') return;
    if (request.coalesceSlots) {
      for (const s of request.coalesceSlots) {
        if (s.entry) s.entry.coalesceSlot = undefined;
        s.entry = null;
        s.raw = undefined;
      }
    }
    if (limitState.pending >= limitState.maxQueue) {
      this.recordOverflow(request, limitState);
      return;
    }
    try {
      const copied = this.snapshotArguments(request.state, args);
      limitState.pending++;
      this.queue.push({
        kind: 'notify',
        target,
        args: copied,
        request,
        gate: request.eventGate,
        discreteLimit: limitState,
      });
      if (owner && this.drive) this.wakeDriver();
      else this.scheduleSafePoint();
    } catch (cause) {
      this.emitRequest(request, [cause], true);
    }
  }

  terminateListenerFromHost(request, reason) {
    if (request.terminated || request.retired || request.cancelled) return;
    request.terminated = true;
    if (request.eventGate) request.eventGate.cancelled = true;
    if (!request.cancelSignalled) {
      request.cancelSignalled = true;
      try { if (request.cancel) this.hostInvoke(request.cancel, undefined, []); }
      catch (cause) { this.reportNotification('callback', 'abort', cause); }
      request.cancel = undefined;
    }
    this.dropQueuedRequest(request);
    this.retireRequest(request, true);
    if (!this.closing && !this.terminal && this.states.get(request.state) === 'open') {
      const abortCause = reason !== undefined ? reason : failure('CANCELLED', 'browser listener aborted');
      const copied = this.snapshotFailureArguments(request.state, abortCause, undefined, true);
      this.queue.push({kind: 'notify', target: request.rejected, args: copied, request, gate: undefined, terminalAbort: true});
      if (request.state === this.ownerState && this.drive) this.wakeDriver();
      else this.scheduleSafePoint();
    }
  }

  // While disposal's cleanup drive is active or pending, the owner state's
  // settlements keep flowing so Task cleanup can await work started earlier.
  emitRequest(request, args, rejected = false, resultPolicy = undefined) {
    if (request.retired || request.cancelled || this.terminal) return;
    const owner = request.state === this.ownerState;
    if (this.closing && !(owner && this.retainOwnerWork)) return;
    const target = rejected ? request.rejected : request.success;
    if (!target || this.states.get(request.state) !== 'open') return;
    try {
      const copied = rejected ? this.snapshotFailureArguments(request.state, args[0]) :
        this.snapshotArguments(request.state, args, resultPolicy);
      this.queue.push({kind: 'notify', target, args: copied, request});
      if (owner && this.drive) this.wakeDriver();
      else this.scheduleSafePoint();
    } catch (cause) {
      if (!rejected) this.emitRequest(request, [cause], true);
      else this.reportNotification('callback', 'notify', cause);
    }
  }

  settleRequest(request, success, value) {
    if (request.retired) return;
    try {
      if (!request.cancelled && !this.terminal) {
        if (success) this.emitRequest(request, [value], false, request.resultPolicy);
        else this.emitRequest(request, [value], true);
      }
    } catch (cause) {
      this.reportNotification('callback', 'settle', cause);
    } finally {
      this.retireRequest(request);
    }
  }

  retireRequest(request, discard = false) {
    if (request.retired) return;
    request.retired = true;
    request.cell.target = undefined;
    if (discard) this.dropQueuedRequest(request);
    request.terminal.resolve();
    this.requests.delete(request);
    request.cancel = undefined;
  }

  cancelRequest(request) {
    request.cancelled = true;
    if (request.eventGate) request.eventGate.cancelled = true;
    this.dropQueuedRequest(request);
    if (request.retired) return;
    if (request.kind === 'starting') return;
    let error;
    if (!request.cancelSignalled) {
      request.cancelSignalled = true;
      try { if (request.cancel) this.hostInvoke(request.cancel, undefined, []); }
      catch (cause) { error = cause; }
      request.cancel = undefined;
    }
    if (request.kind !== 'retained') this.retireRequest(request, true);
    // Retained work stays owned until its host promise settles.
    if (error) throw error;
  }

  // Unified 4-step transaction across START (0), LISTEN (1), INVOKE_ASYNC (2),
  // CALL_ASYNC (3), and AWAIT_PROMISE (4).
  hostStart(state, slot, generation, count, pointer, successSlot, successGeneration,
      failureSlot, failureGeneration, mode) {
    const reqMode = typeof mode === 'boolean' ? (mode ? startMode.listen : startMode.start) : (mode >>> 0);
    if (reqMode > startMode.awaitPromise) throw failure('PROTOCOL', 'unknown browser start mode');
    const entry = this.getSlot(state, slot, generation, 'value');
    const target = entry.value;
    let callPolicy, asyncPolicy;
    if (reqMode === startMode.start || reqMode === startMode.listen) {
      if ((entry.rights & CAP_CALL) === 0) {
        throw this.capabilityError('browser request binding is not authorized for call');
      }
      if (typeof target !== 'function') throw new TypeError('browser request binding is not callable');
      if (reqMode === startMode.start && weakSetHas(sdkTrustedListenerFns, target)) {
        throw new TypeError('browser SDK event source must be started with listen()');
      }
      callPolicy = entry.bindingName !== null ? this.reflection?.bindingPolicies.get(entry.bindingName) : undefined;
    } else if (reqMode === startMode.invokeAsync) {
      if (!this.reflection) throw this.capabilityError('browser reflection is not enabled');
      if ((entry.rights & CAP_REFLECT) === 0) {
        throw this.capabilityError('browser handle lacks reflection capability');
      }
      if (count < 1) throw new TypeError('browser invoke_async requires member name string');
    } else if (reqMode === startMode.callAsync) {
      if ((entry.rights & CAP_CALL) === 0) {
        throw this.capabilityError('browser handle is not authorized for call_async');
      }
      if (typeof target !== 'function') throw new TypeError('browser call_async binding is not callable');
      if (weakSetHas(sdkTrustedListenerFns, target)) {
        throw new TypeError('browser SDK event source must be started with listen()');
      }
      asyncPolicy = (entry.bindingName !== null ? this.reflection?.bindingsAsync.get(entry.bindingName) : undefined) || defaultDetachableAsyncPolicy;
    } else {
      // AWAIT_PROMISE (4)
      if (count !== 0) throw new TypeError('browser await_promise takes no arguments');
      if ((entry.rights & CAP_AWAIT) === 0) {
        throw this.capabilityError('browser handle lacks await capability');
      }
      if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
        throw new TypeError('browser await_promise requires a native Promise');
      }
    }

    // Step 1: Pre-admission & preparation (strictly BEFORE commitDecoded).
    const decoded = this.decodeValues(state, pointer, count, {
      checkCaps: true,
      acceptsOpaque: Boolean(callPolicy?.acceptsOpaque || asyncPolicy?.acceptsOpaque),
    });
    let controller, cancelFn, request, invokeFn, invokeThis, callArgs, effectivePolicy;
    try {
      if (reqMode === startMode.start || reqMode === startMode.listen) {
        if (callPolicy) this.checkArgPolicy(decoded, callPolicy, 0);
      } else if (reqMode === startMode.invokeAsync) {
        if (decoded.firstKind !== kind.string) {
          throw new TypeError('browser invoke_async requires member name string');
        }
        const member = decoded.values[0];
        if (!member || FORBIDDEN_MEMBERS.has(member)) {
          throw this.capabilityError(`browser reflection member '${member}' is forbidden`);
        }
        this.inHost++;
        try {
          effectivePolicy = this.resolveMemberRule(target, entry.nominalBrand, 'invokeAsync', member);
          invokeFn = this.prepareMemberMethod(target, member, effectivePolicy);
        } finally { this.inHost--; }
        invokeThis = target;
        this.checkArgPolicy(decoded, effectivePolicy, 1);
        callArgs = decoded.values.slice(1);
        ({controller, cancelFn} = prepareAsyncSignal(callArgs, decoded.optionArgIndices, 1, effectivePolicy));
      } else if (reqMode === startMode.callAsync) {
        effectivePolicy = asyncPolicy;
        invokeFn = target;
        invokeThis = undefined;
        this.checkArgPolicy(decoded, effectivePolicy, 0);
        callArgs = effectivePolicy.signalArg != null ? decoded.values.slice() : decoded.values;
        ({controller, cancelFn} = prepareAsyncSignal(callArgs, decoded.optionArgIndices, 0, effectivePolicy));
      }
      request = this.newRequest(state, successSlot, successGeneration, failureSlot, failureGeneration);
    } catch (cause) {
      if (controller) { try { controller.abort(); } catch {} }
      if (request) this.abortRequest(request);
      this.rollbackDecoded(decoded);
      throw cause;
    }

    // Step 2: Single commit point immediately before external host observation.
    this.commitDecoded(decoded);

    // Step 3: Transactional installation.
    try {
      if (reqMode === startMode.listen && weakSetHas(sdkTrustedListenerFns, target)) {
        request.eventGate = {cancelled: false, state};
        request.coalesceSlots = [];
        const cell = request.cell;
        const control = {
          emitDiscrete(args, limitState) {
            const t = cell.target;
            if (t) t.owner.emitDiscreteBounded(t.request, limitState, args);
          },
          emitCoalesced(slotState, args, mergeFn, limitState) {
            const t = cell.target;
            if (t) t.owner.emitCoalesced(t.request, slotState, args, mergeFn, limitState);
          },
          registerCoalesceSlot(slotState) {
            const t = cell.target;
            if (t) t.request.coalesceSlots.push(slotState);
          },
          terminate(reason) {
            const t = cell.target;
            if (t) t.owner.terminateListenerFromHost(t.request, reason);
          },
          markPreAborted() {
            const t = cell.target;
            if (t) {
              t.request.cancelled = true;
              t.request.terminated = true;
            }
          },
        };
        const unregister = this.hostInvoke(target, undefined, [control, decoded.entries ?? EMPTY_VALUES, ...decoded.values]);
        if (typeof unregister !== 'function') {
          throw new TypeError('browser SDK listener requires an unregister function');
        }
        request.cancel = unregister;
        request.kind = 'listener';
      } else if (reqMode === startMode.start || reqMode === startMode.listen) {
        const listener = reqMode === startMode.listen;
        this.inHost++;
        try {
          const form = reflectApply(target, undefined, decoded.values);
          const ownership = form?.kind;
          if (!form || listener && ownership !== 'listener' ||
              !listener && !['detachable', 'retained'].includes(ownership)) {
            throw new TypeError('browser host request must declare its ownership form');
          }
          if (listener) {
            const subscribe = form.subscribe;
            if (typeof subscribe !== 'function') throw new TypeError('browser listener requires subscribe(emit)');
            const unregister = reflectApply(subscribe, form, [listenerEvent.bind(undefined, request.cell)]);
            if (typeof unregister !== 'function') throw new TypeError('browser listener requires an unregister function');
            request.cancel = unregister;
          } else {
            const cancel = form.cancel;
            if (cancel !== undefined && typeof cancel !== 'function') {
              throw new TypeError('browser request cancel must be a function');
            }
            request.cancel = cancel;
            request.resultPolicy = callPolicy;
            const adopted = new NativePromise(resolve => resolve(form.promise));
            reflectApply(nativePromiseThen, adopted, [
              requestFulfilled.bind(undefined, request.cell),
              requestRejected.bind(undefined, request.cell),
            ]);
          }
          request.kind = ownership;
        } finally { this.inHost--; }
      } else if (reqMode === startMode.invokeAsync || reqMode === startMode.callAsync) {
        this.inHost++;
        try {
          const rawResult = reflectApply(invokeFn, invokeThis, callArgs);
          const adopted = new NativePromise(resolve => resolve(rawResult));
          reflectApply(nativePromiseThen, adopted, [
            requestFulfilled.bind(undefined, request.cell),
            requestRejected.bind(undefined, request.cell),
          ]);
        } finally { this.inHost--; }
        request.cancel = cancelFn;
        request.resultPolicy = (!this.reflection && effectivePolicy === defaultDetachableAsyncPolicy)
          ? LEGACY_AWAIT_POLICY : effectivePolicy;
        request.kind = effectivePolicy.ownership;
      } else {
        // AWAIT_PROMISE (4): single branded native Promise.prototype.then attach inside inHost++.
        this.inHost++;
        try {
          reflectApply(nativePromiseThen, target, [
            requestFulfilled.bind(undefined, request.cell),
            requestRejected.bind(undefined, request.cell),
          ]);
        } finally { this.inHost--; }
        request.cancel = undefined;
        request.resultPolicy = entry.awaitPolicy
          ? entry.awaitPolicy
          : (this.reflection ? NON_MINTING_AWAIT_POLICY : LEGACY_AWAIT_POLICY);
        request.kind = 'detachable';
      }
    } catch (cause) {
      if (controller) { try { controller.abort(); } catch {} }
      this.abortRequest(request);
      throw cause;
    }

    // Step 4: Post-install cancellation replay (handles reentrant dispose() or pre-aborted signal).
    if (request.cancelled || this.closing) {
      try { this.cancelRequest(request); }
      catch (cause) {
        if (this.closing) this.retirementFailure ||= failure('HOST', 'browser host cancellation failed', cause);
        this.releaseSlot(request.identity.slot, request.identity.generation);
        throw cause;
      }
    }
    if (request.retired && request.terminated) {
      this.releaseSlot(request.identity.slot, request.identity.generation);
      return {kind: kind.request, value: null, alreadyRetired: true, state};
    }
    return {kind: kind.request, value: request, state};
  }

  hostCancel(state, slot, generation) {
    const request = this.getSlot(state, slot, generation, 'request').value;
    this.cancelRequest(request);
    return {kind: kind.nil, value: undefined};
  }

  // The high-frequency reflection import passes its operands directly rather
  // than allocating an action closure. Both forms share the same transaction.
  importResponse(pointer, state, action, op, slot, generation, member, memberLen, sub, subLen, argc, args) {
    let allocations, handles;
    try {
      if (this.terminal) throw this.terminal;
      this.zeroMemory(pointer, 56);
      const result = action === undefined
        ? this.hostOp(state, op, slot, generation, member, memberLen, sub, subLen, argc, args)
        : action();
      if (this.terminal) throw this.terminal;
      if (!this.writeScalarResponse(pointer + 8, state, result.kind, result.value)) {
        allocations = [];
        handles = [];
        this.writeResponseValue(pointer + 8, state, result.kind, result.value, allocations, handles, result.meta);
      }
      if (this.terminal) throw this.terminal;
    } catch (cause) {
      if (this.terminal) throw this.terminal;
      if (allocations) this.free(allocations);
      if (this.terminal) throw this.terminal;
      for (const handle of handles ?? EMPTY_VALUES) {
        this.releaseSlot(handle.slot, handle.generation);
        if (this.terminal) throw this.terminal;
      }
      this.zeroMemory(pointer, 56);
      const diagCause = this.normalizeDiagnosticCause(state, cause);
      let thrown;
      try {
        thrown = this.newSlot(state, diagCause, 'value', false, this.thrownHandleMeta(diagCause));
        const message = messageBytes(diagCause);
        const msgLen = getTypedArrayByteLength(message);
        const address = this.allocate(msgLen, []);
        if (msgLen) this.writeMemory(address, message);
        const view = this.heapView(pointer, 56);
        dvSetUint32(view, 0, responseStatus.jsError, true);
        dvSetUint32(view, 40, address, true);
        dvSetUint32(view, 44, msgLen, true);
        dvSetUint32(view, 48, thrown.slot, true);
        dvSetUint32(view, 52, thrown.generation, true);
      } catch {
        if (this.terminal) throw this.terminal;
        const view = this.heapView(pointer, 56);
        dvSetUint32(view, 0, thrown ? responseStatus.jsError : responseStatus.memory, true);
        if (thrown) {
          dvSetUint32(view, 48, thrown.slot, true);
          dvSetUint32(view, 52, thrown.generation, true);
        }
      }
    } finally {
      if (!this.terminal) dvSetUint32(this.memorySlice(pointer, 56).view, pointer + 4, state, true);
    }
  }

  // Scalar responses require neither a snapshot nor a rollback ledger.
  // Test null/undefined strictly: document.all is a handle, not a nil.
  writeScalarResponse(pointer, state, type, value) {
    if (type === undefined) {
      if (value === undefined || value === null) type = kind.nil;
      else if (typeof value === 'number') type = kind.float;
      else if (typeof value === 'boolean') type = kind.boolean;
      else if (typeof value === 'bigint') {
        checkedInteger(value);
        type = kind.integer;
      } else return false;
    } else if (type !== kind.nil) return false;
    const {view} = this.memorySlice(pointer, valueSize);
    dvSetUint32(view, pointer, type, true);
    dvSetUint32(view, pointer + 4, state, true);
    if (type === kind.boolean) dvSetBigInt64(view, pointer + 8, value ? 1n : 0n, true);
    else if (type === kind.integer) dvSetBigInt64(view, pointer + 8, value, true);
    else if (type === kind.float) dvSetFloat64(view, pointer + 8, value, true);
    return true;
  }

  writeResponseValue(pointer, state, explicitKind, value, allocations, handles, meta = undefined) {
    if (explicitKind === undefined) {
      const isObjOrFn = value !== null && (typeof value === 'object' || typeof value === 'function');
      if (meta?.opaque === true && isObjOrFn) {
        if (wrapperRecords.has(value)) this.validateCallable(value, state);
        if (syncWrapperRecords.has(value)) this.validateSyncCallable(value, state);
        explicitKind = kind.handle;
      } else if (meta && (meta.rights & (CAP_BUFFER_READ | CAP_BUFFER_WRITE)) !== 0 && isUint8Array(value)) {
        explicitKind = kind.handle;
      } else {
        const [item] = this.snapshotArguments(state, [value]);
        if (item.kind === kind.handle && meta !== undefined) {
          if (syncWrapperRecords.has(value)) {
            const safeRights = meta.rights & (CAP_PASS_ARG | CAP_PASS_FN);
            item.meta = safeRights === 0 ? ZERO_RIGHTS_META : {rights: safeRights};
          } else {
            item.meta = meta;
          }
        }
        this.writeValue(pointer, state, item, allocations, handles);
        return;
      }
    }
    if (explicitKind === kind.bytes) {
      const {buffer, byteOffset, byteLength} = value;
      if (byteLength > 0xffffffff) throw new TypeError('browser byte result has an invalid length');
      const address = this.allocate(byteLength, allocations);
      if (byteLength) this.writeMemory(address, new NativeUint8Array(buffer, byteOffset, byteLength));
      const view = this.heapView(pointer, valueSize);
      dvSetUint32(view, 0, kind.bytes, true);
      dvSetUint32(view, 4, state, true);
      dvSetUint32(view, 16, address, true);
      dvSetUint32(view, 20, byteLength, true);
      return;
    }
    if (explicitKind === kind.request && value === null) {
      const view = this.heapView(pointer, valueSize);
      dvSetUint32(view, 0, kind.request, true);
      dvSetUint32(view, 4, state, true);
      dvSetBigInt64(view, 8, 1n, true);
      dvSetUint32(view, 24, 0, true);
      dvSetUint32(view, 28, 0, true);
      return;
    }
    let handle;
    if (explicitKind === kind.handle) {
      if (wrapperRecords.has(value)) this.validateCallable(value, state);
      if (syncWrapperRecords.has(value)) {
        this.validateSyncCallable(value, state);
        if (meta?.opaque) meta = OPAQUE_META;
        else {
          const safeRights = (meta?.rights ?? 0) & (CAP_PASS_ARG | CAP_PASS_FN);
          meta = safeRights === 0 ? ZERO_RIGHTS_META : {rights: safeRights};
        }
      }
      handle = this.newSlot(state, value, 'value', false, meta);
      handles.push(handle);
    } else if (explicitKind === kind.request) {
      handle = value.identity;
      this.getSlot(state, handle.slot, handle.generation, 'request');
      handles.push(handle);
    } else throw new TypeError('unsupported browser binding result kind');
    const view = this.heapView(pointer, valueSize);
    dvSetUint32(view, 0, explicitKind, true);
    dvSetUint32(view, 4, state, true);
    if (handle) {
      dvSetUint32(view, 24, handle.slot, true);
      dvSetUint32(view, 28, handle.generation, true);
    }
  }

  trace() {
    const trace = this.module?.trace || this.lastTrace;
    return Object.freeze({state: trace?.state ?? 'created', reason: trace?.reason ?? null});
  }

  detachPageHide() {
    if (!this.pageHide) return;
    removePageHide(this.pageHide);
    pageHideListeners.unregister(this.pageHide);
    this.pageHide = undefined;
  }

  // Poison stops scheduling, but the Window must still be able to cancel
  // external host sources if the embedder never calls dispose.
  detachTurns() {
    this.turnCell.target = undefined;
    this.turnScheduled = false;
    if (this.turnChannel) {
      this.turnChannel.port1.onmessage = null;
      this.turnChannel.port1.close();
      this.turnChannel.port2.close();
      this.turnChannel = undefined;
    }
  }

  unload() {
    this.unloading = true;
    this.detachPageHide();
    this.detachTurns();
    const pending = this.disposed;
    // Also escalates an earlier graceful dispose. Its queued macrotask can
    // no longer fire, so signal the gate independently of the promise latch.
    // Removing an iframe can dispatch pagehide inside its own synchronous
    // callback. This is mandatory teardown, not public application reentry.
    observe(this.beginDisposal(true));
    const drive = this.drive;
    if (drive?.gate) {
      drive.disposalSignalled = true;
      this.turnFired();
    } else if (pending || this.active || !this.module || this.backend?.hasParkedContexts()) {
      // No fresh shutdown drive on page loss. A yielded coroutine, even
      // without an async driver, holds a JSPI stack just like a running Task.
      this.abandon();
    }
  }

  abandon() {
    if (this.abandoned) return this.abandoned;
    const error = this.abandoned = failure('DISPOSED', 'page unloaded before browser cleanup completed');
    this.poison(error);
    // No host-owned promise may hold a dead document's resources. Cancellation
    // signals retained operations but never claims they completed successfully.
    this.retainOwnerWork = false;
    this.cancelRequests();
    for (const request of this.requests) this.retireRequest(request, true);
    this.rejectDisposal?.(this.storage?.lost ?
      failure('DISPOSED_DIRTY', 'browser storage worker stopped before it persisted every change') : error);
    this.out.takeDrain();
    this.err.takeDrain();
    this.storage = this.threads = this.processes = undefined;
    releaseOwner(this);
    return error;
  }

  dispose(options = {}) {
    if (options === null || typeof options !== 'object' ||
        options.force !== undefined && typeof options.force !== 'boolean') {
      return Promise.reject(new TypeError('browser dispose options must be an object with a boolean force'));
    }
    if (this.syncCallbackDepth > 0) {
      return Promise.reject(failure('REENTRY', 'cannot dispose browser instance inside a synchronous callback'));
    }
    return this.beginDisposal(options.force);
  }

  beginDisposal(force) {
    // A forced disposal stops the storage worker now, even under a running
    // statement or an earlier disposal waiting for one.
    if (force) {
      this.storage?.terminate();
      this.processes?.terminateAll();
      this.threads?.terminateAll();
    }
    if (this.disposed) return this.disposed;
    // Cancellation may synchronously call dispose again; publish its stable
    // promise before signalling any host owner.
    const disposal = deferred();
    this.disposed = disposal.promise;
    this.rejectDisposal = disposal.reject;
    this.closing = true;
    this.state = this.terminal ? 'poisoned' : 'disposing';
    const error = failure('DISPOSED', 'browser instance is disposed');
    const fault = {error};
    if (this.active) this.active.interrupted = fault;
    this.out.interrupt(error, fault);
    this.err.interrupt(error, fault);
    // Close-admission: unsettled queued application calls reject and
    // application notifications drop. With a Runtime to clean up, the owner
    // state's request events keep flowing and request cancellation waits
    // until that cleanup drive ends.
    this.retainOwnerWork = !this.terminal && !this.exited &&
      (this.drive !== undefined || this.driver !== undefined);
    this.disposalDriven = this.drive !== undefined;
    this.settleQueuedCalls(() => ({error}));
    this.queue = this.dropNotifications(this.queue);
    this.batch = this.dropNotifications(this.batch);
    if (!this.retainOwnerWork) this.cancelRequests();
    // A parked drive resumes with the one-shot disposal signal.
    if (this.drive?.gate) {
      this.drive.disposalSignalled = true;
      this.scheduleTurn();
    }
    // The final drain's continuation is module-scoped, not an instance method.
    retireOwner(this).then(finishDisposal).then(disposal.resolve, disposal.reject);
    return this.disposed;
  }

  // Keeps the owner state's request events while its cleanup drive needs them.
  dropNotifications(entries) {
    const keep = [];
    for (const entry of entries) {
      if (this.retainOwnerWork && (entry.request?.state === this.ownerState || entry.gate?.state === this.ownerState)) {
        keep.push(entry);
      } else {
        this.detachQueueEntry(entry);
      }
    }
    return keep;
  }
  cancelRequests() {
    for (const request of this.requests) {
      try { this.cancelRequest(request); }
      catch (cause) { this.retirementFailure ||= failure('HOST', 'browser host cancellation failed', cause); }
    }
  }
}

async function retireOwner(owner) {
  let interruptedFailure;
  if (owner.active) {
    const token = owner.active;
    try { await token.promise; }
    catch { /* The interrupted operation reports its own failure. */ }
    if (owner.abandoned) throw owner.abandoned;
    if (token.failed && token.primaryFault && token.primaryFault !== token.interrupted) {
      interruptedFailure = token.primaryFault;
    }
  }
  // Cleanup: with no drive since disposal began, async's shutdown callable
  // cancels the Runtime's Tasks and drives until they retire. An exited
  // instance has no Runtime left to clean up.
  let cleanupError;
  const shutdown = owner.driver?.shutdown;
  if (shutdown && owner.module && !owner.terminal && !owner.exited && !owner.disposalDriven && !owner.unloading) {
    try {
      await owner.operate('dispose', async () => {
        await owner.invokeTarget(shutdown.state, shutdown.slot, shutdown.generation, []);
      }, true);
    } catch (cause) { cleanupError = cause; }
    if (owner.abandoned) throw owner.abandoned;
  }
  // Final disposal: the deferred request cancellation, then retirement.
  owner.retainOwnerWork = false;
  owner.queue = owner.dropNotifications(owner.queue);
  owner.batch = owner.dropNotifications(owner.batch);
  owner.cancelRequests();
  if (owner.unloading && (owner.requests.size || owner.backend?.hasParkedContexts())) {
    throw owner.abandon();
  }
  await Promise.all([...owner.requests].map(request => request.terminal.promise));
  if (owner.abandoned) throw owner.abandoned;
  let error = owner.retirementFailure;
  if (cleanupError && !owner.terminal) {
    if (error) owner.reportNotification('cleanup', 'dispose', error);
    error = cleanupError;
  }
  if (owner.module && !owner.terminal) {
    try {
      await owner.operate('dispose', async () => {
        const result = await owner.entry('close');
        if (result.failed) throw owner.titanError(result);
      }, true);
    } catch (cause) {
      if (error && !owner.terminal) owner.reportNotification('cleanup', 'dispose', error);
      error = cause;
    }
  }
  if (owner.abandoned) throw owner.abandoned;
  if (owner.backend) owner.backend.blocked = true;
  for (const state of owner.states.keys()) owner.closeState(state);
  try {
    await owner.threads?.dispose();
  } catch (cause) {
    if (error && !owner.terminal) owner.reportNotification('cleanup', 'dispose', error);
    error = cause;
  } finally {
    owner.threads = undefined;
  }
  if (owner.abandoned) throw owner.abandoned;
  // The storage worker applies and persists every change, the connection
  // closes of the closed states included, then stops; the instance keeps
  // nothing of it.
  try {
    if (await owner.storage?.dispose()) {
      throw failure('DISPOSED_DIRTY', 'browser storage worker stopped before it persisted every change');
    }
  } catch (cause) {
    if (error && !owner.terminal) owner.reportNotification('cleanup', 'dispose', error);
    error = cause;
  } finally {
    owner.storage = undefined;
  }
  if (owner.abandoned) throw owner.abandoned;
  try { await owner.processes?.terminateAll(); }
  finally { owner.processes = undefined; }
  if (owner.abandoned) throw owner.abandoned;
  const drains = [owner.out.takeDrain(), owner.err.takeDrain()];
  const disposal = {drains, failure: error ? {error} : interruptedFailure,
    observer: owner.options?.onNotificationError};
  releaseOwner(owner);
  return disposal;
}

function releaseOwner(owner) {
  owner.lastTrace = owner.trace();
  owner.module = owner.backend = owner.factory = owner.options = undefined;
  owner.rejectDisposal = undefined;
  owner.clearBridgeCaches();
  owner.pending = undefined;
  for (const entry of owner.queue) owner.detachQueueEntry(entry);
  for (const entry of owner.batch) owner.detachQueueEntry(entry);
  owner.queue = owner.freeSlots = [];
  owner.batch = [];
  owner.openTasks.clear();
  owner.drive = owner.driver = owner.delivering = undefined;
  owner.detachPageHide();
  owner.detachTurns();
  owner.slots.clear();
  owner.states.clear();
  owner.stateRecords.clear();
  for (const record of owner.callables.values()) {
    record.released = true;
    record.owner = undefined;
  }
  owner.callables.clear();
  for (const record of owner.syncCallables.values()) {
    record.closed = true;
    record.owner = undefined;
  }
  owner.syncCallables.clear();
  owner.requests.clear();
  owner.reflection = undefined;
  owner.state = 'disposed';
}

// A plain object from any realm (a same-origin frame's included), ordinary or
// prototype-less: never an array, a Map, a class instance or a promise from
// an async imports function.
function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = reflectGetPrototypeOf(value);
  return prototype === null ||
    reflectGetPrototypeOf(prototype) === null && objectToString(value) === '[object Object]';
}

// Raw Wasm imports for C in the image, copied into prototype-less maps. The
// WASI module and the env.titan_browser_* and env.titan_mco_* names belong
// to the Titan runtime, including names it does not import today.
function importTable(imports) {
  if (!isRecord(imports)) {
    throw new TypeError('browser imports must be a plain object of modules, or a function returning one synchronously');
  }
  const table = Object.create(null);
  for (const [module, entries] of Object.entries(imports)) {
    if (!isRecord(entries)) throw new TypeError(`browser imports.${module} must be a plain object of imports`);
    const copy = table[module] = Object.create(null);
    for (const [name, value] of Object.entries(entries)) {
      if (module === 'wasi_snapshot_preview1' || module === 'env' && /^titan_(browser|mco)_/.test(name)) {
        throw new TypeError(`browser import ${module}.${name} is reserved for the Titan runtime`);
      }
      copy[name] = value;
    }
  }
  return table;
}

/** Create one persistent instance; the image supplies its private factory. */
export function create(factory, options = {}, image) {
  if (typeof factory !== 'function') throw new TypeError('browser factory must be a function');
  if (options === null || typeof options !== 'object') throw new TypeError('browser options must be an object');
  if (typeof image?.identity !== 'string' || !/^[0-9a-f]{64}$/.test(image.identity) ||
      typeof image.wasm !== 'string' || !image.wasm.endsWith('.wasm')) {
    throw new TypeError('browser image binding must name a 64-digit identity and its .wasm');
  }
  if (options.vfs !== undefined && !image.storage) throw new TypeError('browser vfs needs an image that links the filesystem');
  if (options.processes !== undefined && !image.process) throw new TypeError('browser processes needs an image that links os.spawn');
  for (const name of ['stdin', 'stdout', 'stderr', 'stdoutEnd', 'stderrEnd', 'locateFile',
      'onNotificationError', 'requestDrain', 'onEngineFailure']) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`browser ${name} must be a function`);
    }
  }
  if (options.wasmModule !== undefined && !(options.wasmModule instanceof WebAssembly.Module)) {
    throw new TypeError('browser wasmModule must be a WebAssembly.Module');
  }
  let traceBytes;
  if (options.traceBytes !== undefined) {
    if (options.traceBytes === null) {
      traceBytes = null;
    } else if (isArrayBuffer(options.traceBytes)) {
      if (isBufferDetached(options.traceBytes)) {
        throw new TypeError('browser traceBytes buffer is detached');
      }
      const len = getArrayBufferByteLength(options.traceBytes);
      traceBytes = new NativeUint8Array(len);
      taSet(traceBytes, new NativeUint8Array(options.traceBytes));
    } else if (isUint8Array(options.traceBytes)) {
      const buf = getTypedArrayBuffer(options.traceBytes);
      if (isBufferDetached(buf)) {
        throw new TypeError('browser traceBytes buffer is detached');
      }
      const off = getTypedArrayByteOffset(options.traceBytes);
      const len = getTypedArrayByteLength(options.traceBytes);
      traceBytes = new NativeUint8Array(len);
      taSet(traceBytes, new NativeUint8Array(buf, off, len));
    } else {
      throw new TypeError('browser traceBytes must be a Uint8Array, ArrayBuffer, or null');
    }
  }
  if (options.requireTrace !== undefined && typeof options.requireTrace !== 'boolean') {
    throw new TypeError('browser requireTrace must be a boolean');
  }
  if (options.directBlobBorrow !== undefined && typeof options.directBlobBorrow !== 'boolean') {
    throw new TypeError('browser directBlobBorrow must be a boolean');
  }
  if (options.importsModule !== undefined && typeof options.importsModule !== 'string') {
    throw new TypeError('browser importsModule must be a string');
  }
  if (options.bindings !== undefined && (options.bindings === null ||
      typeof options.bindings !== 'object')) throw new TypeError('browser bindings must be an object');
  for (const name of Object.keys(options.bindings ?? {})) {
    if (name.startsWith('titan:')) throw new TypeError(`browser binding name ${name} is reserved for the Titan SDK`);
  }
  const reflection = compileReflectionManifest(options.reflection);
  if (options.env !== undefined && (options.env === null || typeof options.env !== 'object')) throw new TypeError('browser env must be an object');
  const env = Object.entries(options.env ?? {}).map(([name, value]) => {
    if (!name || /[=\0]/.test(name) || typeof value !== 'string' || value.includes('\0')) throw new TypeError('browser env must contain valid names and string values without NUL');
    return `${name}=${value}`;
  });
  // A function form runs at instantiation, with the instance context.
  const imports = options.imports === undefined || typeof options.imports === 'function' ?
    options.imports : importTable(options.imports);
  const owner = new BrowserOwner(factory, {...options, traceBytes, directBlobBorrow: options.directBlobBorrow === true, reflection, env, imports}, image);
  return Object.freeze({
    initialize: () => owner.initialize(),
    run: (args = []) => owner.run(args),
    call: (callable, ...args) => owner.call(callable, args),
    callTask: (callable, args = [], options = {}) => owner.callTask(callable, args, options),
    notify: (callable, ...args) => owner.notify(callable, args),
    drain: () => owner.drain(),
    dispose: options => owner.dispose(options),
    get trace() { return owner.trace(); },
  });
}
