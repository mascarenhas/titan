// Cross-engine Web Worker titan.os virtual-process verification suite (§6 + OS-1..OS-12).
// Runs under Node 26 (titan-browser-run) and Chromium / Firefox / WebKit
// (spec/browser/playwright-run.mjs) WITHOUT COOP/COEP headers.
//
// Modes (passed as context.args[1]):
//   "full"      (default) — complete unisolated suite (or CSP worker-src 'self')
//   "csp-none"  — CSP worker-src 'none' deterministic EACCES checks (module & { worker })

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
    // OS-1 (Option A): module URL maps strictly correlated CSP block to EACCES;
    // opaque { worker } factory maps sync SecurityError to EACCES or unattributable
    // async worker.onerror strictly to EIO — verified in a single spawn with no retry.
    await check('csp-worker-src-none-module-raises-eacces', { processes: { tool: binUrl } },
      host => task(host, 'proc_spawn_error', ['tool', 'EACCES']));
    {
      let threwSyncSecurity = false;
      let factoryCalls = 0;
      const innerFactory = makeWorkerFactory(workerUrl);
      await check('csp-worker-src-none-opaque-factory-conservative', {
        processes: {
          custom: {
            worker: () => {
              factoryCalls++;
              try { return innerFactory(); }
              catch (err) {
                if (err?.name === 'SecurityError') threwSyncSecurity = true;
                throw err;
              }
            },
          },
        },
      }, async host => {
        const actual = await host.task('proc_spawn_error_name', ['custom']);
        const expected = threwSyncSecurity ? 'EACCES' : 'EIO';
        context.assert(factoryCalls === 1, `expected single spawn attempt, got ${factoryCalls}`);
        context.assert(actual === expected,
          `opaque CSP mismatch: threwSyncSecurity=${threwSyncSecurity} expected=${expected} got=${actual}`);
      });
    }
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

  // 2. Hybrid registration: URL string, { module, export }, { worker: () => Worker }, and broken guest URL.
  await check('hybrid-registration-and-import-failure', {
    processes: {
      named: { module: binUrl, export: 'namedExport' },
      custom: { worker: makeWorkerFactory(workerUrl) },
      broken: missingUrl,
    },
  }, host => task(host, 'proc_named_and_custom', ['named', 'custom', 'broken']));

  // 3. OS-1: non-CSP 404 bootstrap, postMessage failure, and untyped Error('csp-helper missing') raise EIO (not EACCES).
  await check('non-csp-bootstrap-and-postmessage-raise-eio', {
    processes: {
      missingWorker: { worker: makeWorkerFactory(missingUrl) },
      badPost: {
        worker: () => ({
          postMessage() { throw new Error('postMessage-failed'); },
          terminate() {},
          addEventListener() {},
        }),
      },
      cspTextErr: {
        worker: () => { throw new Error('csp-helper missing'); },
      },
    },
  }, async host => {
    await task(host, 'proc_spawn_error', ['missingWorker', 'EIO']);
    await task(host, 'proc_spawn_error', ['badPost', 'EIO']);
    await task(host, 'proc_spawn_error', ['cspTextErr', 'EIO']);
  });

  // 3b. OS-1: overlapping delayed-ready healthy { worker } A + distinct CSP-blocked Worker B + 404 Worker C.
  await check('overlapping-delayed-healthy-csp-blocked-and-404', {
    processes: {
      healthy: {
        worker: () => {
          const real = makeWorkerFactory(workerUrl)();
          const origPost = real.postMessage.bind(real);
          real.postMessage = (msg, transfer) => {
            // Delay forwarding init (and thus ready) by 90 ms so overlapping B & C fail first.
            setTimeout(() => origPost(msg, transfer), 90);
          };
          return real;
        },
      },
      blocked: {
        worker: () => {
          const threads = globalThis.process?.getBuiltinModule?.('node:worker_threads');
          return threads
            ? new threads.Worker(new URL(missingUrl))
            : new Worker('http://127.0.0.1:1/cross-origin-csp-blocked.mjs', { type: 'module' });
        },
      },
      missing: { worker: makeWorkerFactory(missingUrl) },
    },
  }, host => task(host, 'proc_overlapping_start', ['healthy', 'blocked', 'missing']));

  // 4. Basic pipes, binary/UTF-8 fidelity, argv/env/cwd, pipe metadata, transfer rejection, wait cache.
  await check('basic-pipes-env-cwd-and-metadata', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_basic_pipes', ['tool']));

  // 5. Buffer non-aliasing (pooled Node Buffer, subarray over sentinel-filled ArrayBuffer, dedicated Uint8Array).
  await check('buffer-non-aliasing', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_buffer_aliasing', ['tool']));

  // 6. Credit boundaries: 0 B, 65536 B non-blocking, 65537 B pause, 4 MiB streaming, 2000 x 1 B frame cap.
  await check('credit-boundaries-child-to-parent', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_credit_boundaries', ['tool', 'child-to-parent']));

  await check('credit-boundaries-parent-to-child', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_credit_boundaries', ['tool', 'parent-to-child']));

  // 7. Bidirectional half-close EPIPE & locked-writer-independent transport EOF (return & full-window throw).
  await check('half-close-epipe-and-locked-writers', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_half_close_and_locked_writers', ['tool']));

  // 8. OS-2: explicit guest writer.close(), merged partial/full close, and stderr.abort() send EOF while alive.
  await check('guest-explicit-close-and-abort-eof', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_guest_close_eof', ['tool']));

  // 8b. OS-2: aborting one merged writer while credit-blocked settles immediately & leaves sibling usable.
  await check('merged-writer-abort-while-credit-blocked', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_merged_abort_blocked', ['tool']));

  // 9. with_merged_output shared InputStream & shared credit pool.
  await check('merged-output-shared-stream-and-credit', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_merged_output', ['tool']));

  // 10. with_parent_stdin/stdout/stderr with async sink settlement backpressure & shared parent streams kept open.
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


  // 10b. OS-13: embedder stdout & stderr sinks detaching [chunk.buffer] across > 64 KiB writes still return credit.
  {
    let outBytes = 0, errBytes = 0;
    await check('parent-sink-detached-buffer-credit-both-streams', {
      processes: { tool: binUrl },
    }, async host => {
      const detach = chunk => {
        const len = chunk.byteLength;
        const cloned = structuredClone(chunk, { transfer: [chunk.buffer] });
        context.assert(chunk.byteLength === 0 && cloned.byteLength === len, 'buffer did not detach');
        return len;
      };
      host.hooks.stdout = chunk => { outBytes += detach(chunk); };
      host.hooks.stderr = chunk => { errBytes += detach(chunk); };
      await task(host, 'proc_parent_detach_streams', ['tool']);
      context.assert(outBytes === 65537 && errBytes === 65537,
        `detached-buffer parent stream counts mismatch: out=${outBytes} err=${errBytes}`);
    });
  }
  // 11. OS-5: one-read inherited stdin does NOT over-pull subsequent chunks from shared parent stdin.
  {
    const chunks = [encode('chunk-one'), encode('chunk-two')];
    let pullCount = 0;
    await check('parent-stdin-one-read-no-overpull', {
      processes: { tool: binUrl },
      stdin: () => pullCount < chunks.length ? chunks[pullCount++] : null,
    }, async host => {
      await task(host, 'proc_parent_stdin_edge', ['tool', 'one-read']);
      context.assert(pullCount === 2, `expected exactly 2 pulls (1 child + 1 parent), got ${pullCount}`);
    });
  }

  // 11b. OS-5: 16,385 B parent chunk -> child reads 16,384 B & exits -> parent reads remaining 1 B.
  {
    const big = new Uint8Array(16385).fill(65);
    big[16384] = 90; // 'Z'
    let pulls = 0;
    await check('parent-stdin-16385-suffix-preserved', {
      processes: { tool: binUrl },
      stdin: () => pulls++ === 0 ? big : null,
    }, async host => {
      await task(host, 'proc_parent_stdin_edge', ['tool', 'suffix-16385']);
      context.assert(pulls === 2, `expected 1 data pull + 1 EOF pull, got ${pulls}`);
    });
  }

  // 11b2. OS-14: Uint8Array subclass with throwing subarray() returning 16,385 B must not strand reads.
  {
    class HostileU8 extends Uint8Array {
      subarray() { throw new Error('hostile subarray must never be invoked'); }
    }
    const hostile = new HostileU8(16385).fill(65);
    hostile[16384] = 90; // 'Z'
    let pulls = 0;
    await check('parent-stdin-subclass-throwing-subarray', {
      processes: { tool: binUrl },
      stdin: () => pulls++ === 0 ? hostile : null,
    }, async host => {
      await task(host, 'proc_parent_stdin_edge', ['tool', 'suffix-16385']);
      context.assert(pulls === 2, `expected 1 data pull + 1 EOF pull, got ${pulls}`);
    });
  }

  // 11b3. OS-14: producer mutating & detaching its 16,385 B buffer after frame 1 must not corrupt remainder.
  {
    const producer = new Uint8Array(16385).fill(65);
    producer[16384] = 90; // 'Z'
    let pulls = 0;
    await check('parent-stdin-producer-mutates-and-detaches-buffer', {
      processes: { tool: binUrl },
      stdin: () => pulls++ === 0 ? producer : null,
    }, async host => {
      const running = host.task('proc_parent_stdin_edge', ['tool', 'suffix-mutate-detach']);
      await until(context, () => host.notes.includes('mutate-producer-buffer'),
        'child did not finish frame 1 before mutation barrier');
      producer[16384] = 33; // '!'
      const detached = structuredClone(producer, { transfer: [producer.buffer] });
      context.assert(producer.byteLength === 0 && detached.byteLength === 16385,
        'producer buffer did not detach');
      host.settleHeld();
      context.assert(await running === true, 'mutate-detach task did not return true');
      context.assert(pulls === 2, `expected 1 data pull + 1 EOF pull, got ${pulls}`);
    });
  }

  // 11b4. OS-14: linked parent os.stdin:read() rejects Uint16Array & DataView with EIO (matching unlinked stdin).
  for (const [label, makeBad] of [
    ['uint16array', () => new Uint16Array([0x4142, 0x4344])],
    ['dataview', () => new DataView(new ArrayBuffer(4))],
  ]) {
    let pulls = 0;
    await check(`parent-stdin-linked-rejects-${label}-as-eio`, {
      processes: { tool: binUrl },
      stdin: () => pulls++ === 0 ? makeBad() : null,
    }, host => task(host, 'proc_parent_stdin_edge', ['tool', 'non-uint8-eio']));
  }

  // 11c. OS-5: two children issuing overlapping in_pulls serialize through one 40,000 B host pull.
  {
    const big = new Uint8Array(40000);
    big.fill(65, 0, 16384);
    big.fill(66, 16384, 32768);
    big.fill(67, 32768, 40000);
    let pulls = 0;
    await check('parent-stdin-overlapping-two-children', {
      processes: { tool: binUrl },
      stdin: () => pulls++ === 0 ? big : null,
    }, async host => {
      await task(host, 'proc_parent_stdin_edge', ['tool', 'overlap-two']);
      context.assert(pulls === 2, `expected 1 data pull + 1 EOF pull across overlapping children, got ${pulls}`);
    });
  }

  // 11d. OS-5: retired child's in-flight stdin pull preserves arriving bytes for parent os.stdin:read().
  {
    let resolvePending = null;
    let pulls = 0;
    await check('parent-stdin-retired-requester-preserves-bytes', {
      processes: { tool: binUrl },
      stdin: () => {
        if (pulls++ === 0) return new Promise(resolve => { resolvePending = resolve; });
        return null;
      },
    }, async host => {
      const running = host.task('proc_parent_stdin_edge', ['tool', 'retired-requester']);
      await until(context, () => resolvePending !== null && host.notes.includes('retired-spawned'),
        'retired-requester child did not issue pending stdin pull');
      host.settleHeld();
      await until(context, () => host.notes.includes('resolve-pending-stdin'),
        'Titan did not finish killing retired-requester child');
      resolvePending(encode('preserved-after-kill'));
      context.assert(await running === true, 'retired-requester task did not return true');
      context.assert(pulls === 2, `expected 1 data pull + 1 EOF pull, got ${pulls}`);
    });
  }

  // 12. OS-5: synchronous repeatedly empty parent stdin does NOT starve timers or kill('kill').
  await check('parent-stdin-empty-chunks-no-starvation', {
    processes: { tool: binUrl },
    stdin: () => new Uint8Array(0),
  }, host => task(host, 'proc_parent_stdin_edge', ['tool', 'empty-fairness']));

  // 13. OS-5: forever-pending inherited stdin Promise detaches cleanly on dispose() without retaining owner.
  {
    cases.push('parent-stdin-retained-pending-promise-detaches-on-dispose');
    let resolveRetained = null;
    const retainedPromise = new Promise(resolve => { resolveRetained = resolve; });
    const host = makeHost(context, image, {
      processes: { tool: binUrl },
      stdin: () => retainedPromise,
    });
    try {
      await host.instance.initialize();
      const running = host.task('proc_parent_stdin_edge', ['tool', 'pending']);
      await until(context, () => host.notes.includes('pending-stdin-armed'), 'pending-stdin child did not arm');
      await new Promise(resolve => setTimeout(resolve, 25));
      await host.instance.dispose({ force: true });
      await running.catch(() => {});
      // Resolving the externally retained Promise post-dispose must be a safe no-op.
      resolveRetained(encode('late-bytes'));
      await new Promise(resolve => setTimeout(resolve, 10));
      context.assert(host.notificationErrors.length === 0, 'retained stdin promise triggered notification error');
    } catch (error) {
      failures.push(`parent-stdin-retained-pending: ${error?.stack || error?.message || String(error)}`);
    } finally {
      for (const callable of host.callables.values()) callable.release();
      await host.instance.dispose({ force: true });
    }
  }

  // 14. OS-3: escaped SpawnConfig is sealed before async Worker startup suspension.
  await check('sealed-spawn-config-across-async-startup', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_sealed_config_across_startup', ['tool']));

  // 15. Process:wait single-waiter & immediate replacement after Task cancellation.
  await check('wait-single-waiter-and-cancel-replacement', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_wait_single_and_cancel', ['tool']));

  // 16. Cooperative signals (AbortSignal / onSignal) vs hard kill("kill") on while(true){}.
  await check('kill-cooperative-and-hard-terminate', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_kill_signals', ['tool']));

  // 17. OS-4: same-turn kill("kill") visibility + held inherited sink around normal exit 7.
  await check('terminal-authority-same-turn-kill', {
    processes: { tool: binUrl },
  }, host => task(host, 'proc_terminal_authority', ['tool', 'same-turn-kill']));

  {
    let resolveSink = null;
    let sinkSeen = false;
    await check('terminal-authority-held-inherited-sink', {
      processes: { tool: binUrl },
    }, async host => {
      host.hooks.stdout = () => {
        sinkSeen = true;
        return new Promise(resolve => { resolveSink = resolve; });
      };
      const running = host.task('proc_terminal_authority', ['tool', 'held-sink']);
      await until(context, () => sinkSeen && host.notes.includes('release-sink'),
        'Titan did not deterministically observe elected exit while sink held');
      resolveSink();
      context.assert(await running === true, 'held-sink Titan task did not return true');
    });
  }

  // 17b. OS-4: hard kill("kill") on living child with held inherited stdout wakes stderr EOF & wait() BEFORE sink release.
  {
    let resolveSink = null;
    let sinkSeen = false;
    await check('terminal-authority-held-sink-hard-kill', {
      processes: { tool: binUrl },
    }, async host => {
      host.hooks.stdout = () => {
        sinkSeen = true;
        return new Promise(resolve => { resolveSink = resolve; });
      };
      const running = host.task('proc_terminal_authority', ['tool', 'held-kill']);
      await until(context, () => sinkSeen && host.notes.includes('held-kill-spawned'),
        'held-kill child did not reach held sink');
      host.settleHeld();
      // wait() and captured stderr EOF MUST complete BEFORE resolveSink() is called!
      await until(context, () => host.notes.includes('held-kill-done'),
        'held-kill wait() and stderr EOF did not complete before sink release');
      resolveSink();
      context.assert(await running === true, 'held-kill Titan task did not return true');
    });
  }

  // 17c. OS-6: cancelling an in-flight spawn across a controlled readiness barrier terminates unadopted Worker BEFORE dispose().
  {
    let workerCreated = false;
    let workerTerminated = false;
    let releaseReady = null;
    await check('spawn-cancel-post-ready-terminates-worker', {
      processes: {
        spy: {
          worker: () => {
            workerCreated = true;
            let port = null;
            return {
              postMessage(init) {
                port = init.port;
                releaseReady = () => {
                  try { port.postMessage({ t: 'ready' }); } catch { /* Already closed. */ }
                };
              },
              terminate() {
                workerTerminated = true;
                try { port?.close(); } catch { /* Ignore. */ }
              },
              addEventListener() {},
            };
          },
        },
      },
    }, async host => {
      const running = host.task('proc_spawn_cancel_cleanup', ['spy']);
      await until(context, () => workerCreated && releaseReady !== null, 'spy worker did not start');
      host.settleHeld();
      await until(context, () => host.notes.includes('release-ready'), 'Titan did not cancel spawner');
      releaseReady();
      context.assert(await running === true, 'spawn cancel task did not observe CancellationReason');
      context.assert(workerTerminated === true, 'unadopted Worker was NOT terminated before dispose()');
    });
  }

  // 18. OS-6: Runtime retirement invalidates stashed exited & running Processes and captured pipes; parent stdio survives.
  await check('two-runtime-invalidation-and-parent-reuse', {
    processes: { tool: binUrl },
  }, async host => {
    await task(host, 'proc_two_runtime_stash', ['tool']);
    await task(host, 'proc_two_runtime_check', []);
    const allOut = decode(new Uint8Array(host.stdout.flatMap(c => [...c])));
    context.assert(allOut.includes('runtime2-parent-ok\n'), `Runtime #2 parent stdout failed: ${allOut}`);
  });

  // 19. OS-7: safe integer exit boundaries, invalid returns, immutable wait facade, removed onSignal, unrelated throw.
  await check('status-fidelity-boundaries-handlers-throws-and-immutable-cache', {
    processes: { tool: binUrl },
  }, async host => {
    await task(host, 'proc_exit_code', ['tool', 23n]);
    await task(host, 'proc_status_fidelity', ['tool']);
  });

  // 20. OS-8 & OS-9: strict UTF-8 EINVAL, BOM preservation, unoverridden create({env})/setenv/unsetenv, changed cwd /tmp.
  await check('utf8-bom-strict-decoding-env-snapshot-and-changed-cwd', {
    processes: { tool: binUrl },
    env: { FROM_CREATE: 'c-val', TO_UNSET: 'gone', TO_OVERRIDE: 'old' },
  }, host => task(host, 'proc_utf8_bom_env_and_cwd', ['tool']));

  // 21. dispose() cleanup drive + dispose({ force: true }) on CPU spinner.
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
