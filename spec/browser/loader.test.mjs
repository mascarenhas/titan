import {disposed, encode, join, ran, reentry, rejection} from '../fixtures/browser_loader/checks.mjs';
import {fidelity, names} from '../fixtures/browser_loader/fidelity-tests.mjs';
import {imports} from '../fixtures/browser_loader/import-tests.mjs';
import {lifecycle} from '../fixtures/browser_loader/lifecycle-tests.mjs';

export async function run(context) {
  const images = [], fidelityImages = [], nameImages = [];
  let selected = images;
  for (const argument of context.args) {
    if (argument === '--fidelity') selected = fidelityImages;
    else if (argument === '--names') selected = nameImages;
    else selected.push(argument);
  }
  context.assert(images.length > 0 && fidelityImages.length > 0 && nameImages.length > 0,
    'pass loader_app images, --fidelity fidelity images, and --names loader_names --test images');
  for (const path of images) {
    const { create, locateFile } = await context.image(path);
    const expectedOut = new Uint8Array([65, 0, 255, 195, 40, 240, 159, 140, 141]);
    const expectedErr = new Uint8Array([0, 255, 195, 40]);
    async function instanceRun(disposeWhileRunning = false) {
      const stdout = [];
      const stderr = [];
      const instance = create({
        locateFile,
        imports: context.imports,
        stdout: chunk => { stdout.push(chunk); },
        stderr: chunk => { stderr.push(chunk); },
      });
      const first = instance.initialize();
      context.assert(first === instance.initialize(), 'initialize did not share its Promise');
      await first;
      const running = instance.run(['bytes', '', new Uint8Array([65, 0, 255, 195, 40]), '🌍']);
      await rejection(context, instance.run(), reentry);
      const disposing = disposeWhileRunning ? instance.dispose() : undefined;
      if (disposing) {
        await rejection(context, instance.run(), disposed);
      }
      if (disposing) await rejection(context, running, {code: disposed.code});
      else {
        const result = await running;
        context.assert(result?.kind === 'returned' && result.status === 23,
          'completion did not preserve the status after a final coroutine resume');
        context.equalBytes(result.bytes, new Uint8Array(0), 'successful completion had payload');
      }
      // An interrupted operation rejects before physical retirement. Its
      // remaining buffered output belongs to the explicit close-phase drain.
      if (disposing) await disposing;
      context.equalBytes(join(stdout), expectedOut, 'stdout bytes changed');
      context.equalBytes(join(stderr), expectedErr, 'stderr bytes changed');
      await rejection(context, instance.run(), disposing ? disposed : ran);
      await (disposing || instance.dispose());
      context.assert(instance.dispose() === instance.dispose(), 'dispose did not share its Promise');
    }

    await instanceRun();
    await instanceRun();
    await Promise.all([instanceRun(true), instanceRun()]);

    const large = new Uint8Array(20 * 1024 * 1024);
    for (let index = 0; index < large.length; ++index) large[index] = index % 251;
    const stdout = [];
    const instance = create({locateFile, imports: context.imports, stdout: chunk => { stdout.push(chunk); }});
    try {
      const result = await instance.run(['growth', large]);
      context.assert(result.kind === 'returned' && result.status === 23,
        'heap-growing argument run failed');
      context.equalBytes(join(stdout), encode('growth'),
        'heap-growing argument was not copied intact');
    } finally {
      await instance.dispose();
    }
    context.stdout(encode(`loader bytes: ${path}: 5 runs passed\n`));
  }
  // Each module refuses a Wasm from another link before entry. The
  // optimized module (the second loader_app) is paired with the program
  // build's Wasm: the same sources and imports, another identity.
  if (images.length > 1) {
    const module = await context.image(images[1]);
    const other = await context.image(images[0]);
    const instance = module.create({locateFile: (name, prefix) => other.locateFile(name, prefix),
      imports: context.imports});
    try {
      const caught = await rejection(context, instance.initialize(), {code: 'TITAN_BROWSER_PROTOCOL'});
      context.assert(/^browser image mismatch: loader_app\.mjs belongs to image [0-9a-f]{12}, loader_app\.wasm is image [0-9a-f]{12}$/
        .test(caught.message), `wrong mismatch message: ${caught.message}`);
      await rejection(context, instance.run(), {code: 'TITAN_BROWSER_PROTOCOL', message: caught.message});
    } finally {
      await instance.dispose();
    }
    context.stdout(encode('loader identity: a Wasm from another link was refused before entry\n'));
  }
  // Precompiled WebAssembly.Module and traceBytes reuse (#476).
  let precompiledRuns = 0;
  {
    const {create, compile, locateFile} = await context.image(images[0]);
    context.assert(typeof compile === 'function', 'generated image must export compile()');
    // Synchronous validation before owner allocation.
    for (const bad of [null, 123, 'bad', {}]) {
      let threw = false;
      try { create({wasmModule: bad, locateFile}); } catch (e) { threw = e instanceof TypeError; }
      context.assert(threw, 'bad wasmModule must throw TypeError synchronously');
    }
    for (const bad of [123, 'bad', {}, new Int32Array(4)]) {
      let threw = false;
      try { create({traceBytes: bad, locateFile}); } catch (e) { threw = e instanceof TypeError; }
      context.assert(threw, 'bad traceBytes must throw TypeError synchronously');
    }
    const bundle = await compile({locateFile});
    context.assert(Object.isFrozen(bundle), 'compile() bundle must be frozen');
    context.assert(bundle.wasmModule instanceof WebAssembly.Module, 'compile() must return a WebAssembly.Module');
    context.assert(bundle.traceBytes instanceof Uint8Array && bundle.traceBytes.byteLength > 0,
      'compile() must return non-empty traceBytes when trace table exists');
    context.equalBytes(bundle.traceBytes.subarray(0, 4), encode('TTRC'), 'compile() did not inflate the table');

    // Instantiate twice from the compiled bundle with throwing locateFile (zero fetch/locate!).
    const forbidLocate = name => { throw new Error(`unexpected locateFile(${name})`); };
    for (let round = 0; round < 2; ++round) {
      const stdout = [];
      const instance = create({
        ...bundle,
        locateFile: forbidLocate,
        imports: context.imports,
        stdout: chunk => { stdout.push(chunk); },
      });
      try {
        const result = await instance.run(['bytes', '', new Uint8Array([65, 0, 255, 195, 40]), '🌍']);
        context.assert(result.kind === 'returned' && result.status === 23,
          `precompiled run ${round} failed: ${result.kind}`);
        context.assert(instance.trace.state === 'ready', 'precompiled trace should be ready');
        precompiledRuns++;
      } finally {
        await instance.dispose();
      }
    }

    // Subarray traceBytes snapshot isolation: mutating caller buffer after create() must not corrupt trace.
    const padded = new Uint8Array(bundle.traceBytes.byteLength + 16);
    padded.set(bundle.traceBytes, 8);
    const sub = padded.subarray(8, 8 + bundle.traceBytes.byteLength);
    const subInstance = create({
      wasmModule: bundle.wasmModule,
      traceBytes: sub,
      locateFile: forbidLocate,
      imports: context.imports,
    });
    padded.fill(0);
    try {
      await subInstance.initialize();
      context.assert(subInstance.trace.state === 'ready', 'subarray traceBytes must be snapshotted synchronously');
      const result = await subInstance.run(['bytes', '', new Uint8Array([65, 0, 255, 195, 40]), '🌍']);
      context.assert(result.kind === 'returned' && result.status === 23, 'subarray run failed');
      precompiledRuns++;
    } finally {
      await subInstance.dispose();
    }

    // ArrayBuffer traceBytes snapshot (non-detached, isolated from post-call mutation).
    const ab = bundle.traceBytes.buffer.slice(bundle.traceBytes.byteOffset,
      bundle.traceBytes.byteOffset + bundle.traceBytes.byteLength);
    const abInstance = create({
      wasmModule: bundle.wasmModule,
      traceBytes: ab,
      locateFile: forbidLocate,
      imports: context.imports,
    });
    new Uint8Array(ab).fill(0);
    context.assert(ab.byteLength === bundle.traceBytes.byteLength, 'caller ArrayBuffer must not be detached');
    try {
      await abInstance.initialize();
      context.assert(abInstance.trace.state === 'ready', 'ArrayBuffer traceBytes must be snapshotted');
      const result = await abInstance.run(['bytes', '', new Uint8Array([65, 0, 255, 195, 40]), '🌍']);
      context.assert(result.kind === 'returned' && result.status === 23, 'ArrayBuffer traceBytes run failed');
      precompiledRuns++;
    } finally {
      await abInstance.dispose();
    }

    // Explicit traceBytes: null must NOT invoke locateFile, degrades trace, and fails requireTrace: true.
    let located = 0;
    const nullTraceInstance = create({
      wasmModule: bundle.wasmModule,
      traceBytes: null,
      requireTrace: true,
      locateFile: () => { located++; throw new Error('must not locate'); },
      imports: context.imports,
    });
    try {
      await rejection(context, nullTraceInstance.initialize(), {
        code: 'TITAN_BROWSER_TITAN',
        message: 'degraded browser trace: trace table is unavailable',
      });
      context.assert(located === 0, 'explicit traceBytes: null must not call locateFile');
    } finally {
      await nullTraceInstance.dispose();
    }

    // compile({ trace: false }) skips trace fetch and returns traceBytes: null.
    const noTraceCalls = [];
    const noTraceBundle = await compile({
      trace: false,
      locateFile: (name, dir) => {
        noTraceCalls.push(name);
        return locateFile(name, dir);
      },
    });
    context.assert(noTraceBundle.wasmModule instanceof WebAssembly.Module && noTraceBundle.traceBytes === null,
      'compile({ trace: false }) must return { wasmModule, traceBytes: null }');
    context.assert(noTraceCalls.length === 1 && noTraceCalls[0].endsWith('.wasm'),
      `compile({ trace: false }) must locate only .wasm, saw: ${noTraceCalls.join(',')}`);

    // Missing trace table in compile() resolves to reusable traceBytes: null without failing.
    const missingTraceBundle = await compile({
      locateFile: (name, dir) => name.endsWith('.wasm.trace.gz') ? locateFile('missing-table-476.wasm.trace.gz', dir) : locateFile(name, dir),
    });
    context.assert(missingTraceBundle.wasmModule instanceof WebAssembly.Module && missingTraceBundle.traceBytes === null,
      'compile() with missing trace must resolve to traceBytes: null');
    // Reusing missingTraceBundle (traceBytes: null) invokes zero locators and reports degraded trace.
    let missingLocated = 0;
    const missingInst = create({
      ...missingTraceBundle,
      locateFile: () => { missingLocated++; throw new Error('must not locate'); },
      imports: context.imports,
    });
    try {
      await rejection(context, missingInst.initialize(), {
        code: 'TITAN_BROWSER_TITAN',
        message: 'degraded browser trace: trace table is unavailable',
      });
      context.assert(missingLocated === 0, 'reused missing trace bundle must not call locateFile');
    } finally {
      await missingInst.dispose();
    }

    // wasmModule alone locates only trace; traceBytes alone locates only wasm.
    const seenWasmOnly = [];
    const wasmOnly = create({
      wasmModule: bundle.wasmModule,
      locateFile: (name, dir) => { seenWasmOnly.push(name); return locateFile(name, dir); },
      imports: context.imports,
    });
    try {
      await wasmOnly.initialize();
      context.assert(seenWasmOnly.length === 1 && seenWasmOnly[0].endsWith('.wasm.trace.gz'),
        `wasmModule alone should only locate trace, saw: ${seenWasmOnly.join(',')}`);
    } finally {
      await wasmOnly.dispose();
    }
    const seenTraceOnly = [];
    const traceOnly = create({
      traceBytes: bundle.traceBytes,
      locateFile: (name, dir) => { seenTraceOnly.push(name); return locateFile(name, dir); },
      imports: context.imports,
    });
    try {
      await traceOnly.initialize();
      context.assert(seenTraceOnly.length === 1 && seenTraceOnly[0].endsWith('.wasm'),
        `traceBytes alone should only locate wasm, saw: ${seenTraceOnly.join(',')}`);
    } finally {
      await traceOnly.dispose();
    }

    // Wrong-image precompiled wasmModule is refused by identity check before _initialize.
    if (images.length > 1) {
      const other = await context.image(images[1]);
      const wrong = other.create({
        wasmModule: bundle.wasmModule,
        traceBytes: bundle.traceBytes,
        locateFile: forbidLocate,
        imports: context.imports,
      });
      try {
        await rejection(context, wrong.initialize(), {code: 'TITAN_BROWSER_PROTOCOL'});
      } finally {
        await wrong.dispose();
      }
    }
    context.stdout(encode('loader precompiled: compile() + wasmModule + traceBytes checks passed\n'));
  }
  const fidelityRuns = await fidelity(context, fidelityImages);
  const nameRuns = await names(context, nameImages);
  const lifecycleRuns = await lifecycle(context, fidelityImages);
  const importRuns = await imports(context, nameImages);
  context.stdout(encode(`loader suite: ${images.length * 5 + precompiledRuns + fidelityRuns + nameRuns + lifecycleRuns + importRuns} completed Titan runs passed\n`));
}
