// Cross-engine Web Worker titan.os virtual-process verification suite (§6).
// Runs under Node 26 (titan-browser-run) and Chromium / Firefox / WebKit
// (spec/browser/playwright-run.mjs) WITHOUT COOP/COEP headers.
//
// Modes (passed as context.args[1]):
//   "full"      (default) — complete unisolated suite (or CSP worker-src 'self')
//   "csp-none"  — CSP worker-src 'none' deterministic EACCES check

import {decode, encode, makeHost, until} from '../fixtures/browser_scheduler/support.mjs';

function makeWorkerFactory(workerUrl) {
  const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
  return () => threads ? new threads.Worker(new URL(workerUrl)) : new Worker(workerUrl, { type: 'module' });
}

export async function run(context) {
  context.assert(context.args.length >= 1, 'pass the os.browser_tests image path');
  const imagePath = context.args[0];
  const mode = context.args[1] || 'full';
  const image = await context.image(imagePath);
  const binUrl = new URL('../fixtures/browser_scheduler/os-process-bin.mjs', import.meta.url).href;
  const workerUrl = new URL('../fixtures/browser_scheduler/os-process-custom-worker.mjs', import.meta.url).href;
  const missingUrl = new URL('../fixtures/browser_scheduler/nonexistent-virtual-bin.mjs', import.meta.url).href;

  // Must run unisolated (zero COOP/COEP / zero SharedArrayBuffer requirement).
  context.assert(globalThis.crossOriginIsolated !== true,
    'os-process suite must verify unisolated execution (crossOriginIsolated !== true)');

  const cases = [];
  const failures = [];

  async function check(name, options, action) {
    const host = makeHost(context, image, options);
    cases.push(name);
    try {
      await host.instance.initialize();
      await action(host);
      context.assert(host.notificationErrors.length === 0, `${name}: unexpected notification error`);
    } catch (error) {
      failures.push(`${name}: ${error?.stack || error?.message || String(error)}`);
    } finally {
      host.settleHeld();
      for (const callable of host.callables.values()) callable.release();
      await host.instance.dispose();
    }
  }

  const task = async (host, name, args = []) => {
    context.assert(await host.task(name, args) === true, `${name}: Titan assertion did not return true`);
  };

  if (mode === 'csp-none') {
    await check('csp-worker-src-none-raises-eacces', { processes: { tool: binUrl } },
      host => task(host, 'proc_spawn_error', ['tool', 'EACCES']));
    context.assert(failures.length === 0, failures.join('\n'));
    context.stdout(encode('OS-PROCESS ' + JSON.stringify({
      verdict: 'PASS', engine: context.engine, mode, cases: cases.length, names: cases,
    }) + '\n'));
    return;
  }

  // 1. Raw JS function in create({ processes }) throws TypeError synchronously.
  cases.push('raw-function-throws-typeerror');
  {
    let caught = null;
    try {
      image.create({ locateFile: image.locateFile, processes: { bad: () => 0 } });
    } catch (err) {
      caught = err;
    }
    context.assert(caught instanceof TypeError && /module URL|worker/i.test(caught.message),
      `raw function did not throw descriptive TypeError: ${caught?.name}: ${caught?.message}`);
  }

  // 2. Hybrid registration: URL string, { module, export }, { worker: () => Worker }, and broken URL.
  await check('hybrid-registration-and-import-failure', {
    processes: {
      named: { module: binUrl, export: 'namedExport' },
      custom: { worker: makeWorkerFactory(workerUrl) },
      broken: missingUrl,
    },
  }, host => task(host, 'proc_named_and_custom', ['named', 'custom', 'broken']));

  // 3. Basic pipes, binary/UTF-8 fidelity, argv/env/cwd, pipe metadata, transfer rejection, wait cache.
  await check('basic-pipes-env-cwd-and-metadata', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_basic_pipes', ['tool']));

  // 4. Buffer non-aliasing (pooled Node Buffer, subarray over sentinel-filled ArrayBuffer, dedicated Uint8Array).
  await check('buffer-non-aliasing', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_buffer_aliasing', ['tool']));

  // 5. Credit boundaries: 0 B, 65536 B non-blocking, 65537 B pause, 4 MiB streaming, 2000 x 1 B frame cap.
  await check('credit-boundaries-child-to-parent', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_credit_boundaries', ['tool', 'child-to-parent']));

  await check('credit-boundaries-parent-to-child', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_credit_boundaries', ['tool', 'parent-to-child']));

  // 6. Bidirectional half-close EPIPE & locked-writer-independent transport EOF (return & full-window throw).
  await check('half-close-epipe-and-locked-writers', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_half_close_and_locked_writers', ['tool']));

  // 7. with_merged_output shared InputStream & shared credit pool.
  await check('merged-output-shared-stream-and-credit', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_merged_output', ['tool']));

  // 8. with_parent_stdin/stdout/stderr with async sink settlement backpressure & shared parent streams kept open.
  {
    const stdinChunks = [encode('parent-'), encode('stdin-ok')];
    let stdinIdx = 0;
    let asyncSinks = 0;
    await check('parent-stdio-async-sink-backpressure-and-open', {
      processes: { tool: binUrl },
      stdin: () => stdinIdx < stdinChunks.length ? stdinChunks[stdinIdx++] : null,
    }, async host => {
      host.hooks.stdout = () => {
        asyncSinks++;
        return new Promise(resolve => setTimeout(resolve, 2));
      };
      await task(host, 'proc_parent_stdio', ['tool', 'backpressure']);
      const allOut = decode(new Uint8Array(host.stdout.flatMap(c => [...c])));
      const allErr = decode(new Uint8Array(host.stderr.flatMap(c => [...c])));
      context.assert(allOut.includes('from-child-out:parent-stdin-ok\n'), 'missing child parent-stdout');
      context.assert(allOut.includes('parent-after-child\n'), 'parent stdout broke after child exit');
      context.assert(allOut.length >= 80000, `parent-stdout backpressure payload truncated: ${allOut.length}`);
      context.assert(allErr.includes('from-child-err\n') && allErr.includes('parent-err-after-child\n'),
        `parent stderr mismatch: ${allErr}`);
      context.assert(asyncSinks >= 5, `expected multiple async parent sink settlements, got ${asyncSinks}`);
    });
  }

  // 9. Process:wait single-waiter & immediate replacement after Task cancellation.
  await check('wait-single-waiter-and-cancel-replacement', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_wait_single_and_cancel', ['tool']));

  // 10. Cooperative signals (AbortSignal / onSignal) vs hard kill("kill") on while(true){}.
  await check('kill-cooperative-and-hard-terminate', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_kill_signals', ['tool']));
  // 11. Uncancelled defer kill("term")+wait(); dispose() defer kill("term") + retireOwner; dispose({ force: true }).
  {
    cases.push('dispose-graceful-defer-and-forced-terminate');
    const host0 = makeHost(context, image, { processes: { tool: binUrl } });
    try {
      await host0.instance.initialize();
      await host0.task('proc_dispose_cleanup', ['tool', 'signal-trap-unwind']).catch(() => {});
      context.assert(host0.notes.includes('defer-reaped:42'),
        `uncancelled defer did not reap child via kill("term")+wait(): ${JSON.stringify(host0.notes)}`);
    } catch (error) {
      failures.push(`dispose-unwind: ${error?.stack || error?.message || String(error)}`);
    } finally {
      for (const callable of host0.callables.values()) callable.release();
      await host0.instance.dispose();
    }

    const host1 = makeHost(context, image, { processes: { tool: binUrl } });
    try {
      await host1.instance.initialize();
      const running = host1.task('proc_dispose_cleanup', ['tool', 'signal-trap']);
      await until(context, () => host1.notes.includes('dispose-armed'), 'dispose child did not arm');
      await host1.instance.dispose();
      await running.catch(() => {});
      context.assert(host1.notes.includes('defer-killed'),
        `graceful dispose did not keep Process live for defer kill("term"): ${JSON.stringify(host1.notes)}`);
    } catch (error) {
      failures.push(`dispose-graceful: ${error?.stack || error?.message || String(error)}`);
    } finally {
      for (const callable of host1.callables.values()) callable.release();
      await host1.instance.dispose();
    }

    const host2 = makeHost(context, image, { processes: { tool: binUrl } });
    try {
      await host2.instance.initialize();
      const spinning = host2.task('proc_dispose_cleanup', ['tool', 'spin-forever']);
      await until(context, () => host2.notes.includes('dispose-armed'), 'spinner dispose child did not arm');
      await host2.instance.dispose({ force: true });
      await spinning.catch(() => {});
    } catch (error) {
      failures.push(`dispose-forced: ${error?.stack || error?.message || String(error)}`);
    } finally {
      for (const callable of host2.callables.values()) callable.release();
      await host2.instance.dispose({ force: true });
    }
  }

  context.assert(failures.length === 0, failures.join('\n'));
  context.stdout(encode('OS-PROCESS ' + JSON.stringify({
    verdict: 'PASS', engine: context.engine, mode, cases: cases.length, names: cases,
  }) + '\n'));
}
