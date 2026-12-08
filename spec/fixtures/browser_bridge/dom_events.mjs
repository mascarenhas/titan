// Real-DOM Chromium & Playwright test for Wave 1:
// - §3.5A DOM addEventListener/removeEventListener with BrowserSyncCallback
// - §3.5B titan:dom_events, titan:raf, titan:resize (preventDefault, ignoreSelector,
//   matchSelector/extractAttr, selector pre-validation + rollback, pre-FIFO coalescing,
//   discrete ceiling overflow, AbortSignal idempotence)
// - W1-D2 binding gate: native browser directBlobBorrow: true (default in startPage)
//   with mutated Uint8Array.prototype/Object.prototype/ImageData.prototype accessors,
//   AND explicit directBlobBorrow: false override.
const encode = text => new TextEncoder().encode(text);
const decode = bytes => new TextDecoder().decode(bytes);

function expectSyncThrow(context, fn, check, label) {
  let caught;
  try { fn(); } catch (err) { caught = err; }
  context.assert(caught !== undefined, `${label}: expected synchronous throw`);
  context.assert(check(caught), `${label}: unexpected error ${caught?.code ?? caught?.name}: ${caught?.message}`);
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function runNativeDirectBlobTest(context, image, overrideFalse, blobObserver, RealBlob) {
  const callbacks = new Map();
  let recorded;
  let wasmCtx;
  const opts = {
    locateFile: image.locateFile,
    imports(ctx) { wasmCtx = ctx; return {}; },
    bindings: {
      publish(name, cb) { callbacks.set(name, cb); },
      record_native_sinks(b1, b2, img) { recorded = { b1, b2, img }; },
    },
  };
  if (overrideFalse) opts.directBlobBorrow = false;
  // When overrideFalse is false, we deliberately omit directBlobBorrow so startPage's
  // default (directBlobBorrow: true on real browsers) is exercised!
  const inst = image.create(opts);
  const traps = [];
  const taProto = Object.getPrototypeOf(Uint8Array.prototype);
  const origBuf = Object.getOwnPropertyDescriptor(taProto, 'buffer');
  const origOff = Object.getOwnPropertyDescriptor(taProto, 'byteOffset');
  const origLen = Object.getOwnPropertyDescriptor(taProto, 'byteLength');
  const origArrIter = Array.prototype[Symbol.iterator];
  const origImgData = Object.getOwnPropertyDescriptor(ImageData.prototype, 'data');
  const dvMethods = ['getUint8', 'getInt32', 'getUint32', 'getBigInt64', 'getFloat64',
    'setUint8', 'setInt32', 'setUint32', 'setBigInt64', 'setFloat64'];
  const origDv = {};
  for (const m of dvMethods) origDv[m] = DataView.prototype[m];
  try {
    await inst.initialize();
    context.assert(wasmCtx && wasmCtx.memory instanceof WebAssembly.Memory,
      'failed to observe WebAssembly.Memory via imports(ctx)');
    const reflectApply = Reflect.apply;
    const origArrPush = Array.prototype.push;
    Object.defineProperty(Object.prototype, 'endings', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['Object.endings']); return 'native'; },
    });
    Object.defineProperty(Object.prototype, 'type', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['Object.type']); return 'bad/type'; },
    });
    Object.defineProperty(taProto, 'buffer', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['TA.buffer']); return reflectApply(origBuf.get, this, []); },
    });
    Object.defineProperty(taProto, 'byteOffset', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['TA.byteOffset']); return reflectApply(origOff.get, this, []); },
    });
    Object.defineProperty(taProto, 'byteLength', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['TA.byteLength']); return reflectApply(origLen.get, this, []); },
    });
    Array.prototype[Symbol.iterator] = function () {
      for (let i = 0; i < this.length; i++) {
        const el = this[i];
        if (el instanceof Uint8Array || el instanceof ArrayBuffer) {
          reflectApply(origArrPush, traps, ['Array.iterator(buffer)']);
        }
      }
      return reflectApply(origArrIter, this, []);
    };
    Object.defineProperty(ImageData.prototype, 'data', {
      configurable: true,
      get() { reflectApply(origArrPush, traps, ['ImageData.data']); return reflectApply(origImgData.get, this, []); },
    });
    for (const m of dvMethods) {
      const orig = origDv[m];
      DataView.prototype[m] = function (...a) {
        reflectApply(origArrPush, traps, [`DataView.${m}`]);
        return reflectApply(orig, this, a);
      };
    }
    blobObserver.wasmMemory = wasmCtx.memory;
    blobObserver.records.length = 0;
    blobObserver.active = true;
    try {
      context.assert((await inst.call(callbacks.get('run_native_blob_and_image'))) === true,
        'run_native_blob_and_image failed');
    } finally {
      blobObserver.active = false;
      blobObserver.wasmMemory = null;
      delete Object.prototype.endings;
      delete Object.prototype.type;
      Object.defineProperty(taProto, 'buffer', origBuf);
      Object.defineProperty(taProto, 'byteOffset', origOff);
      Object.defineProperty(taProto, 'byteLength', origLen);
      Array.prototype[Symbol.iterator] = origArrIter;
      Object.defineProperty(ImageData.prototype, 'data', origImgData);
      for (const m of dvMethods) DataView.prototype[m] = origDv[m];
    }
    context.assert(traps.length === 0,
      `directBlobBorrow=${!overrideFalse} fired prototype traps: ${JSON.stringify(traps)}`);
    // Genuine pre-image backing-identity oracle (W1-C9):
    // directBlobBorrow=true MUST pass a Wasm-memory-backed Uint8Array view straight to native Blob;
    // directBlobBorrow=false MUST pass a non-Wasm owned ArrayBuffer copy!
    context.assert(blobObserver.records.length === 2,
      `expected 2 native Blob constructions, saw ${blobObserver.records.length}`);
    context.assert(blobObserver.records[0].byteLength === 20 && blobObserver.records[1].byteLength === 8,
      `unexpected observed Blob byte lengths: ${JSON.stringify(blobObserver.records)}`);
    for (const rec of blobObserver.records) {
      context.assert(rec.nullProtoOpts === true,
        `Blob options bag was not null-prototype: ${JSON.stringify(rec)}`);
      if (!overrideFalse) {
        context.assert(rec.isUint8 === true && rec.isWasmBuffer === true,
          `directBlobBorrow=true did NOT borrow Wasm linear memory directly: ${JSON.stringify(rec)}`);
      } else {
        context.assert(rec.isArrayBuffer === true && rec.isWasmBuffer === false,
          `directBlobBorrow=false did NOT pass owned non-Wasm ArrayBuffer copy: ${JSON.stringify(rec)}`);
      }
    }
    context.assert(recorded && recorded.b1 instanceof RealBlob && recorded.b2 instanceof RealBlob &&
      recorded.img instanceof ImageData, 'recorded native sinks invalid');
    context.assert(recorded.b1.type === 'text/plain' &&
      decode(new Uint8Array(await recorded.b1.arrayBuffer())) === 'chromium-direct-blob',
      'native Blob 1 mismatch');
    context.assert(recorded.b2.type === 'application/octet-stream' &&
      decode(new Uint8Array(await recorded.b2.arrayBuffer())) === '12345678',
      'native Blob 2 mismatch');
    context.assert(recorded.img.width === 2 && recorded.img.height === 1 &&
      Array.from(recorded.img.data).join(',') === '255,10,20,255,30,40,50,255',
      `native ImageData mismatch: ${Array.from(recorded.img.data).join(',')}`);
    return { ok: true, wasmBacked: !overrideFalse, count: blobObserver.records.length };
  } finally {
    await inst.dispose();
  }
}

export async function run(context) {
  context.assert(context.args.length === 1, 'pass the dom-events image path');
  context.assert(typeof document === 'object' && typeof ResizeObserver === 'function' &&
    typeof requestAnimationFrame === 'function', 'dom_events.mjs requires a real browser page');

  // Install a test-only pre-image Blob observer BEFORE importing the image module so the loader's
  // top-level `const NativeBlob = globalThis.Blob` captures our thin delegating wrapper.
  // It delegates straight to RealBlob and NEVER retains any borrowed view or ArrayBuffer reference.
  const RealBlob = globalThis.Blob;
  const RealUint8Array = Uint8Array;
  const RealArrayBuffer = ArrayBuffer;
  const reflectApply = Reflect.apply;
  const reflectGetProto = Reflect.getPrototypeOf;
  const origArrPush = Array.prototype.push;
  const taProto = Object.getPrototypeOf(RealUint8Array.prototype);
  const origTaBufGet = Object.getOwnPropertyDescriptor(taProto, 'buffer').get;
  const origTaLenGet = Object.getOwnPropertyDescriptor(taProto, 'byteLength').get;
  const origAbLenGet = Object.getOwnPropertyDescriptor(RealArrayBuffer.prototype, 'byteLength').get;
  const origWasmMemBufGet = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer').get;
  const symIter = Symbol.iterator;
  const forwardOneShot = part => {
    const it = Object.create(null);
    it[symIter] = () => {
      let done = false;
      return { next() { if (done) return { value: undefined, done: true }; done = true; return { value: part, done: false }; } };
    };
    return it;
  };
  const blobObserver = { active: false, wasmMemory: null, records: [] };
  function ObservingNativeBlob(parts, options) {
    if (!blobObserver.active) return new RealBlob(parts, options);
    const iter = parts[symIter]();
    const step = iter.next();
    const part = step.done ? undefined : step.value;
    const isUint8 = part instanceof RealUint8Array;
    const isArrayBuffer = part instanceof RealArrayBuffer;
    const partBuf = isUint8 ? reflectApply(origTaBufGet, part, []) : (isArrayBuffer ? part : null);
    const wasmBuf = blobObserver.wasmMemory ? reflectApply(origWasmMemBufGet, blobObserver.wasmMemory, []) : null;
    const isWasmBuffer = partBuf !== null && wasmBuf !== null && partBuf === wasmBuf;
    const byteLength = isUint8 ? reflectApply(origTaLenGet, part, [])
      : (isArrayBuffer ? reflectApply(origAbLenGet, part, []) : -1);
    const nullProtoOpts = options !== null && typeof options === 'object' && reflectGetProto(options) === null;
    reflectApply(origArrPush, blobObserver.records, [{ isUint8, isArrayBuffer, isWasmBuffer, nullProtoOpts, byteLength }]);
    return new RealBlob(forwardOneShot(part), options);
  }
  let image;
  globalThis.Blob = ObservingNativeBlob;
  try {
    image = await context.image(context.args[0]);
  } finally {
    globalThis.Blob = RealBlob;
  }

  const root = document.createElement('div');
  root.innerHTML = [
    '<button id="syncBtn">sync</button>',
    '<div id="container">',
    '  <input id="textInput" type="text" />',
    '  <form id="myForm" data-form="login"><button type="submit">go</button></form>',
    '  <button id="actionBtn" data-action="save"><span id="actionChild">Save</span></button>',
    '  <div id="plainDiv">plain</div>',
    '</div>',
    '<div id="resizeBox" style="width:100px;height:50px;"></div>',
  ].join('\n');
  document.body.append(root);

  const syncBtn = root.querySelector('#syncBtn');
  const container = root.querySelector('#container');
  const textInput = root.querySelector('#textInput');
  const myForm = root.querySelector('#myForm');
  const actionChild = root.querySelector('#actionChild');
  const plainDiv = root.querySelector('#plainDiv');
  const resizeBox = root.querySelector('#resizeBox');

  // Instrument container addEventListener/removeEventListener for observable attachment counts (W1-C9)
  const realAdd = EventTarget.prototype.addEventListener;
  const realRem = EventTarget.prototype.removeEventListener;
  let containerAdds = 0;
  let containerRemoves = 0;
  container.addEventListener = function (type, listener, options) {
    containerAdds++;
    return realAdd.call(this, type, listener, options);
  };
  container.removeEventListener = function (type, listener, options) {
    containerRemoves++;
    return realRem.call(this, type, listener, options);
  };

  // Instrumented fault_target whose 2nd addEventListener throws to prove atomic rollback of 1st listener!
  const faultLog = [];
  const faultTarget = new EventTarget();
  let faultAdds = 0;
  faultTarget.addEventListener = function (type, listener, options) {
    faultAdds++;
    if (faultAdds === 2) throw new Error('second addEventListener boom');
    faultLog.push(`add:${type}`);
    return realAdd.call(this, type, listener, options);
  };
  faultTarget.removeEventListener = function (type, listener, options) {
    faultLog.push(`rem:${type}`);
    return realRem.call(this, type, listener, options);
  };
  const liveCtrl = new AbortController();
  const rafCtrl = new AbortController();
  const resizeCtrl = new AbortController();
  const callbacks = new Map();
  let syncWrapper;

  const inst = image.create({
    locateFile: image.locateFile,
    reflection: {
      version: 1,
      brands: [
        { ctor: EventTarget, invoke: ['addEventListener', 'removeEventListener'] },
        { ctor: Event, invoke: ['preventDefault'] },
      ],
      bindingCaps: {
        container: { caps: ['domObserve', 'domPrevent', 'domExtract'] },
        fault_target: { caps: ['domObserve'] },
        resize_box: { caps: ['domObserve'] },
      },
    },
    bindings: {
      publish(name, cb) { callbacks.set(name, cb); },
      store_sync_wrapper(fn) { syncWrapper = fn; },
      get_container_adds() { return BigInt(containerAdds); },
      sync_btn: syncBtn,
      container,
      fault_target: faultTarget,
      aborted_signal: AbortSignal.abort('already'),
      live_signal: liveCtrl.signal,
      raf_signal: rafCtrl.signal,
      resize_signal: resizeCtrl.signal,
      resize_box: resizeBox,
    },
  });

  try {
    await inst.initialize();

    // 1. §3.5A DOM sync callback: synchronous preventDefault + === identity on removeEventListener + post-close throw
    context.assert((await inst.call(callbacks.get('setup_sync_dom_click'))) === true,
      'setup_sync_dom_click failed');
    context.assert(typeof syncWrapper === 'function', 'syncWrapper not published');
    const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    syncBtn.dispatchEvent(clickEv);
    context.assert(clickEv.defaultPrevented === true, 'sync DOM click callback did not call preventDefault synchronously');
    const clickCount = await inst.call(callbacks.get('remove_sync_dom_click'));
    context.assert(clickCount === 1n, `expected 1 sync DOM click, got ${clickCount}`);
    // After removeEventListener, further clicks must not reach Titan or call preventDefault
    const clickEv2 = new MouseEvent('click', { bubbles: true, cancelable: true });
    syncBtn.dispatchEvent(clickEv2);
    context.assert(clickEv2.defaultPrevented === false, 'removeEventListener did not match === sync wrapper identity');
    expectSyncThrow(context, () => syncWrapper(clickEv2), err => err.code === 'TITAN_BROWSER_HANDLE',
      'post-close DOM sync wrapper');

    // 2. Selector pre-validation, pre-aborted signal validation, and partial-attach rollback
    context.assert((await inst.call(callbacks.get('test_selector_and_rollback'))) === true,
      'test_selector_and_rollback failed');
    context.assert(containerAdds === 0 && containerRemoves === 0,
      `invalid selector or pre-aborted listen attached listeners to container: adds=${containerAdds} rems=${containerRemoves}`);
    context.assert(faultLog.join(',') === 'add:click,rem:click',
      `second-spec attach failure did not roll back first listener: ${faultLog.join(',')}`);
    // 3. §3.5B titan:dom_events: dispatch-time preventDefault, ignoreSelector, delegation, wheel accumulate, coalescing
    await inst.call(callbacks.get('setup_dom_events'), 'normal');

    // 3a. keydown preventCodes outside input -> prevented synchronously BEFORE drain!
    const spaceEv = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
    plainDiv.dispatchEvent(spaceEv);
    context.assert(spaceEv.defaultPrevented === true, 'keydown Space not prevented synchronously before drain');

    // 3b. keydown non-matching code -> NOT prevented, still emitted
    const keyAEv = new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', bubbles: true, cancelable: true });
    plainDiv.dispatchEvent(keyAEv);
    context.assert(keyAEv.defaultPrevented === false, 'keydown KeyA unexpectedly prevented');

    // 3c. keydown Space inside <input> (ignoreSelector: "input, textarea") -> neither prevented nor emitted!
    const inputSpaceEv = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
    textInput.dispatchEvent(inputSpaceEv);
    context.assert(inputSpaceEv.defaultPrevented === false, 'ignoreSelector failed to suppress preventDefault in <input>');

    // 3d. wheel passive:false preventDefault + accumulate x10 + deltaMode switch
    for (let i = 0; i < 10; i++) {
      const wEv = new WheelEvent('wheel', { deltaX: 2, deltaY: -3, deltaMode: 0, bubbles: true, cancelable: true });
      plainDiv.dispatchEvent(wEv);
      context.assert(wEv.defaultPrevented === true, 'wheel not prevented synchronously before drain');
    }
    const wEv2 = new WheelEvent('wheel', { deltaX: 4, deltaY: 5, deltaMode: 1, bubbles: true, cancelable: true });
    plainDiv.dispatchEvent(wEv2);

    // 3e. cancelable form submit under delayed drain -> prevented synchronously BEFORE drain!
    const submitEv = new Event('submit', { bubbles: true, cancelable: true });
    myForm.dispatchEvent(submitEv);
    context.assert(submitEv.defaultPrevented === true, 'submit not prevented synchronously before drain');

    // 3f. event delegation: click on child <span> inside [data-action="save"] extracts "save"; plainDiv ignored
    actionChild.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    plainDiv.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    // 3g. pointermove x50 coalesced + causal barrier with pointerdown
    for (let i = 1; i <= 50; i++) {
      plainDiv.dispatchEvent(new MouseEvent('pointermove', { clientX: i, bubbles: true }));
    }
    plainDiv.dispatchEvent(new MouseEvent('pointerdown', { clientX: 77, bubbles: true }));
    for (let i = 200; i <= 210; i++) {
      plainDiv.dispatchEvent(new MouseEvent('pointermove', { clientX: i, bubbles: true }));
    }
    container.dispatchEvent(new PointerEvent('pointerleave', { clientX: 88, pointerId: 42, pointerType: 'touch', bubbles: false }));

    await inst.drain();
    const domOut = await inst.call(callbacks.get('read_dom_events'));
    const expectedDom = [
      'key:Space: :P',
      'key:KeyA:a:N',
      'wheel:20,-30,m=0,c=10:P',
      'wheel:4,5,m=1,c=1:P',
      'submit:login:P',
      'click:save',
      'pmove:50',
      'pdown:77',
      'pmove:210',
      'pleave:88:42:touch',
    ].join('|') + '##';
    context.assert(domOut === expectedDom, `DOM events mismatch:\n  got: ${domOut}\n  exp: ${expectedDom}`);
    await inst.call(callbacks.get('close_dom_events'));
    context.assert(containerAdds > 0 && containerAdds === containerRemoves,
      `normal dom_events close leaked listeners: adds=${containerAdds} rems=${containerRemoves}`);
    // 3h. §4.4 IME: data, inputType and isComposing are appended to every
    // tuple; matchedAttr stays fourth for beforeinput and composition events.
    context.assert((await inst.call(callbacks.get('setup_ime_events'))) === true,
      'beforeinput prevention without domPrevent was not refused');
    const imeField = document.createElement('div');
    imeField.dataset.field = 'name';
    const imeChild = document.createElement('span');
    imeField.append(imeChild);
    container.append(imeField);
    imeChild.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    imeChild.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ね', bubbles: true }));
    imeChild.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN', key: 'Process', isComposing: true, bubbles: true }));
    imeChild.dispatchEvent(new InputEvent('input', { data: 'ね', isComposing: true,
      inputType: 'insertCompositionText', bubbles: true }));
    imeChild.dispatchEvent(new CompositionEvent('compositionend', { data: 'ねこ', bubbles: true }));
    const beforeEv = new InputEvent('beforeinput', { data: null, inputType: 'deleteContentBackward',
      bubbles: true, cancelable: true });
    imeChild.dispatchEvent(beforeEv);
    context.assert(beforeEv.defaultPrevented === true, 'delegated beforeinput not prevented synchronously');
    const outsideEv = new InputEvent('beforeinput', { data: 'x', inputType: 'insertText', bubbles: true, cancelable: true });
    plainDiv.dispatchEvent(outsideEv);
    context.assert(outsideEv.defaultPrevented === false, 'beforeinput outside [data-field] was prevented');
    plainDiv.dispatchEvent(new InputEvent('input', { data: '', inputType: 'insertText', bubbles: true }));
    await inst.drain();
    const imeOut = await inst.call(callbacks.get('read_dom_events'));
    const expectedIme = [
      'compositionstart:name:',
      'compositionupdate:name:ね',
      'key:KeyN:T',
      'input:insertCompositionText:ね:T:nil',
      'compositionend:name:ねこ',
      'before:name:nil:deleteContentBackward:F:P',
      'input:insertText::F:nil',
    ].join('|') + '##';
    context.assert(imeOut === expectedIme, `IME events mismatch:\n  got: ${imeOut}\n  exp: ${expectedIme}`);
    await inst.call(callbacks.get('close_dom_events'));
    imeField.remove();

    // 4. Discrete ceiling (maxQueue = 4, 6 keydowns -> 4 delivered + ONE overflow limit=4, dropped=2)
    await inst.call(callbacks.get('setup_dom_events'), 'overflow');
    for (let i = 1; i <= 6; i++) {
      plainDiv.dispatchEvent(new KeyboardEvent('keydown', { code: `Digit${i}`, key: `${i}`, bubbles: true }));
    }
    await inst.drain();
    const [ovEvs, ovErrs] = (await inst.call(callbacks.get('read_dom_events'))).split('##');
    context.assert(ovEvs === 'key:Digit1:1:N|key:Digit2:2:N|key:Digit3:3:N|key:Digit4:4:N',
      `DOM overflow events mismatch: ${ovEvs}`);
    context.assert(ovErrs.includes('limit=4') && ovErrs.includes('dropped=2') && !ovErrs.startsWith('TERM:'),
      `DOM overflow error mismatch: ${ovErrs}`);
    await inst.call(callbacks.get('close_dom_events'));

    // 5. In-flight AbortSignal idempotence (detaches listeners, suppresses pending, idempotent with close/dispose)
    await inst.call(callbacks.get('setup_dom_events'), 'abortable');
    plainDiv.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', key: 'z', bubbles: true }));
    liveCtrl.abort('done');
    // Post-abort Space keydown must NOT be prevented because listener was already detached!
    const postAbortSpace = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
    plainDiv.dispatchEvent(postAbortSpace);
    context.assert(postAbortSpace.defaultPrevented === false,
      'listener remained attached after AbortSignal');
    await inst.drain();
    const [abEvs, abErrs] = (await inst.call(callbacks.get('read_dom_events'))).split('##');
    context.assert(abEvs === '' && abErrs.startsWith('TERM:'),
      `DOM abort did not suppress event or deliver terminal abort: ${abEvs} ## ${abErrs}`);
    // Calling close_dom_events after abort must be idempotent
    await inst.call(callbacks.get('close_dom_events'));
    context.assert(containerAdds === containerRemoves,
      `abortable dom_events leaked listeners: adds=${containerAdds} rems=${containerRemoves}`);
    // 6. titan:raf on real browser
    await inst.call(callbacks.get('setup_raf'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await inst.drain();
    const rafBeforeAbort = await inst.call(callbacks.get('read_raf'));
    context.assert(rafBeforeAbort.includes('ts=pos') && !rafBeforeAbort.startsWith('frames=0,'),
      `titan:raf did not deliver frames: ${rafBeforeAbort}`);
    rafCtrl.abort('stop-raf');
    await inst.drain();
    const rafAfterAbort = await inst.call(callbacks.get('read_raf'));
    context.assert(rafAfterAbort.includes('term=1'), `titan:raf did not report terminal abort: ${rafAfterAbort}`);
    await inst.call(callbacks.get('close_raf'));

    // 7. titan:resize on real browser
    await inst.call(callbacks.get('setup_resize'));
    await sleep(40);
    resizeBox.style.width = '240px';
    resizeBox.style.height = '120px';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await sleep(40);
    await inst.drain();
    const resizeOut = await inst.call(callbacks.get('read_resize'));
    context.assert(resizeOut.includes('240x120@ok'), `titan:resize did not observe 240x120: ${resizeOut}`);
    resizeCtrl.abort('stop-resize');
    await inst.drain();
    const resizeAfterAbort = await inst.call(callbacks.get('read_resize'));
    context.assert(resizeAfterAbort.includes('term=1'), `titan:resize did not report terminal abort: ${resizeAfterAbort}`);
    await inst.call(callbacks.get('close_resize'));

    // 8. Binding W1-D2 Gate Case 1: native Chromium directBlobBorrow: true (default in startPage)
    // AND explicit directBlobBorrow: false override with genuine backing-identity verification!
    const directTrue = await runNativeDirectBlobTest(context, image, false, blobObserver, RealBlob);
    const directFalse = await runNativeDirectBlobTest(context, image, true, blobObserver, RealBlob);

    context.stdout(encode(`DOM-EVENTS ${JSON.stringify({
      verdict: 'PASS',
      engine: context.engine,
      raf: rafAfterAbort,
      resize: resizeAfterAbort,
      directBlobBorrowTrue: directTrue.ok,
      directBlobBorrowTrueWasmBacked: directTrue.wasmBacked === true,
      directBlobBorrowFalse: directFalse.ok,
      directBlobBorrowFalseOwnedCopy: directFalse.wasmBacked === false,
    })}\n`));
  } finally {
    await inst.dispose();
    root.remove();
  }
}
