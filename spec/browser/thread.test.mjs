// Real-engine cross-browser verification gate for browser titan.thread.
//
//   TITAN_THREAD_OUTPUT=OUTPUT node --test spec/browser/thread.test.mjs
//
// By default runs under Node 26 and headless Chromium (TITAN_CHROME) over CDP.
// Set TITAN_PLAYWRIGHT_TEST_ENGINES=chromium,firefox,webkit (with
// TITAN_PLAYWRIGHT_ROOT pointing to playwright@1.64.1) to run under Playwright
// engines instead.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {assetPath} from './playwright-run.mjs';
import * as host from '../fixtures/browser_thread/host.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = join(root, 'spec/fixtures/browser_thread');
const strict = process.env.TITAN_REQUIRE_BROWSER_TOOLCHAIN === '1';
const output = process.env.TITAN_THREAD_OUTPUT ? resolve(process.env.TITAN_THREAD_OUTPUT) : undefined;
if (!output && strict) throw new Error('TITAN_THREAD_OUTPUT must name the spec/browser/build-thread.lua output');
const images = {skip: !output && 'TITAN_THREAD_OUTPUT is unset', timeout: 20 * 60 * 1000};
const engines = (process.env.TITAN_PLAYWRIGHT_TEST_ENGINES ?? '').split(',').filter(Boolean);
const diagnostic = text => process.stderr.write(`browser-thread: ${text}\n`);
const image = (name, suffix) => join(output, 'images', name + suffix);
const delay = ms => new Promise(r => setTimeout(r, ms));

const stepTimeout = 180000;
function bounded(promise, label) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${stepTimeout} ms`)), stepTimeout);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

const strictCsp =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; " +
  "connect-src 'self'; img-src 'self'";
const cspWorkerNone =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; " +
  "connect-src 'self'; img-src 'self'";
const cspBlob =
  "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:; " +
  "connect-src 'self' blob:; img-src 'self'";
function assertClean(report, expectedStdout) {
  const ctx = JSON.stringify(report);
  assert.equal(report.error, null, ctx);
  assert.equal(report.disposal, null, ctx);
  assert.equal(report.kind, 'returned', ctx);
  assert.equal(report.status, 0, ctx);
  assert.equal(report.stderr, '', ctx);
  if (expectedStdout !== undefined) {
    if (expectedStdout instanceof RegExp) assert.match(report.stdout, expectedStdout, ctx);
    else assert.equal(report.stdout, expectedStdout, ctx);
  }
}

async function runCoreScenarios(t, client, urls, {isBrowser}) {
  await t.test('1. MPMC channels, >4 KiB spills, transferred endpoints, nested closures, isolated fs+sqlite3, Group', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['basic']);
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.kind, 'returned', ctx);
    assert.equal(report.status, 0, ctx);
    assert.equal(report.stdout, 'basic-ok\n', ctx);
    assert.match(report.stderr, /group-boom/, ctx);
    if (isBrowser) assert.equal(report.crossOriginIsolated, true);
  });
  await t.test('2. F1 in-guest Wasm trap stays isolated to child Worker without poisoning Root', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['f1-trap']);
    assertClean(report, 'f1-trap-ok\n');
    assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
  });

  await t.test('3. F2 bounded spin timeout poisons domain fatally without hanging', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['f2-spin']);
    assertClean(report, 'f2-spin-ok\n');
    assert.equal(report.stats?.poisoned, true, JSON.stringify(report.stats));
  });

  await t.test('4. F2 abrupt child Worker loss wakes blocked join with poison error', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['f2-worker-loss']);
    assertClean(report, 'f2-worker-loss-ok\n');
    assert.equal(report.stats?.poisoned, true, JSON.stringify(report.stats));
  });

  await t.test('5. F2 dispose({force: true}) terminates non-yielding CPU-spin child Worker without hanging', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['f2-force-dispose']);
    const ctx = JSON.stringify(report);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.stats?.poisoned, true, ctx);
    assert.equal(report.stats?.workers, 0, ctx);
  });

  await t.test('6. WaitHub O(1) cancel loop leaks zero subscribers and bounds physical waits', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['waithub-cancel']);
    assertClean(report, 'waithub-cancel-ok\n');
    const st = report.stats;
    assert.ok(st, 'missing WaitHub stats');
    assert.equal(st.totalSubscribers, 0, JSON.stringify(st));
    assert.ok(st.activeHubs <= 1, `expected activeHubs <= 1, got ${JSON.stringify(st)}`);
    assert.ok(st.physicalWaits <= 4, `WaitHub leaked physical waits: ${JSON.stringify(st)}`);
  });

  await t.test('7. Pre-armed RetirementGate orders live-cancelled/Group-aborted child defer stdout/stderr before return', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['retirement-order']);
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.kind, 'returned', ctx);
    assert.equal(report.status, 0, ctx);
    assert.ok(report.stdout.includes('child-out-1\n'), ctx);
    assert.ok(report.stdout.includes('after-w1\n'), ctx);
    assert.ok(report.stdout.indexOf('child-out-1\n') < report.stdout.indexOf('after-w1\n'), ctx);
    assert.ok(report.stdout.includes('child-out-2\n'), ctx);
    assert.ok(report.stdout.includes('after-w2\n'), ctx);
    assert.ok(report.stdout.indexOf('child-out-2\n') < report.stdout.indexOf('after-w2\n'), ctx);
    assert.ok(report.stdout.includes('child-out-3\n'), ctx);
    assert.ok(report.stdout.includes('after-w3\n'), ctx);
    assert.ok(report.stdout.indexOf('child-out-3\n') < report.stdout.indexOf('after-w3\n'), ctx);
    assert.ok(report.stderr.includes('child-err-1\n'), ctx);
    assert.match(report.stderr, /sibling-boom/, ctx);
  });

  await t.test('8. Custom Wasm imports reject without importsModule and succeed with importsModule', async () => {
    const missing = await client.call('runScenario', urls.custom, [], {
      loadImportsFrom: urls.customImports,
    });
    const mctx = JSON.stringify(missing);
    assert.equal(missing.kind, 'failed', mctx);
    assert.match(missing.bytes, /importsModule/, mctx);

    const passed = await client.call('runScenario', urls.custom, [], {
      loadImportsFrom: urls.customImports,
      importsModule: urls.customImports,
    });
    assertClean(passed, 'custom-import-ok:42\n');
  });

  await t.test('9. Full portable + browser thread.tests stdlib suite passes', async () => {
    const report = await client.call('runScenario', urls.threadTests, []);
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.ok(report.kind === 'returned' || report.kind === 'exited', ctx);
    assert.equal(report.status, 0, ctx);
    assert.match(report.stdout, /\[==========\] [1-9]\d* tests ran\./, ctx);
    assert.doesNotMatch(report.stdout, /\[  FAILED  \]/, ctx);
  });


  await t.test('10. Child-origin F2 poison terminates non-yielding siblings, fails Task/Group & cached status, and keeps post-poison async clean', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['f2-child-origin']);
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.kind, 'returned', ctx);
    assert.equal(report.status, 0, ctx);
    assert.equal(report.stdout, 'f2-child-origin-ok\n', ctx);
    assert.equal(report.stats?.poisoned, true, ctx);
    assert.equal(report.stats?.workers, 0, ctx);
  });

  await t.test('11. Deep 2,000-link buffered Receiver chain drains iteratively without stack overflow', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['deep-chain']);
    assertClean(report, 'deep-chain-ok\n');
    assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
  });

  await t.test('12. Public browser.binding("titan:thread") rejects unauthorized/fabricated/wrapped offsets', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['cap-provenance']);
    assertClean(report, 'cap-provenance-ok\n');
    assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
  });

  await t.test('13. SAB OOM on try_send, cancel (non-allocating fallback), and pre-cancelled entry preserves head and attachments', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['oom-paths']);
    assertClean(report, 'oom-paths-ok\n');
    assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
    assert.equal(report.stats?.uncommittedBlocks, 0, JSON.stringify(report.stats));
  });

  await t.test('14. raise false fidelity, child dispose() failure override, and protected bootstrap diagnostic/traceback', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['value-and-dispose'], {requireTrace: true});
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.kind, 'returned', ctx);
    assert.equal(report.status, 0, ctx);
    assert.equal(report.stdout, 'value-and-dispose-ok\n', ctx);
    assert.match(report.stderr, /invalid control packet size negotiation/, ctx);
    assert.match(report.stderr, /child_thread_bootstrap/, ctx);
    assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
  });

  await t.test('15. Byte-exact non-UTF-8 environment variables survive spawn and nested spawn', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['raw-env']);
    assertClean(report, 'raw-env-ok\n');
  });

  await t.test('16. Bootstrap authentication: tampered nonce and postMessage throw settle cleanly without stranding or poisoning', async () => {
    const badNonce = await client.call('runScenario', urls.scenarios, ['boot-bad-nonce']);
    assertClean(badNonce, /^boot-reject:.*nonce mismatch/);
    assert.equal(badNonce.stats?.poisoned, false, JSON.stringify(badNonce.stats));
    assert.equal(badNonce.stats?.workers, 0, JSON.stringify(badNonce.stats));

    const postThrow = await client.call('runScenario', urls.scenarios, ['boot-post-throw']);
    assertClean(postThrow, /^boot-reject:.*simulated-postMessage-throw/);
    assert.equal(postThrow.stats?.poisoned, false, JSON.stringify(postThrow.stats));
    assert.equal(postThrow.stats?.workers, 0, JSON.stringify(postThrow.stats));
  });

  await t.test('17. WaitHub 100,000-cycle subscribe+cancel stress on real channel keeps 1 physical wait and 0 subscribers', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['waithub-stress-100k']);
    assertClean(report, 'waithub-stress-100k-ok\n');
    const ctx = JSON.stringify(report);
    assert.equal(report.stress?.cycles, 100000, ctx);
    assert.equal(report.stress?.addedPhysicalWaits, 1, ctx);
    assert.equal(report.stress?.totalSubscribers, 0, ctx);
    assert.ok((report.stress?.activeHubs ?? 99) <= 1, ctx);
    assert.equal(report.stats?.channelLeases, 0, ctx);
  });

  await t.test('18. Post-unlock poison on channel commit/pop returns RC_POISONED with zero dynamic notify or lease adoption', async () => {
    const sendReport = await client.call('runScenario', urls.scenarios, ['poison-unlock-send']);
    assertClean(sendReport, 'poison-unlock-send-ok\n');
    assert.equal(sendReport.stats?.poisoned, true, JSON.stringify(sendReport.stats));

    const recvReport = await client.call('runScenario', urls.scenarios, ['poison-unlock-recv']);
    assertClean(recvReport, 'poison-unlock-recv-ok\n');
    assert.equal(recvReport.stats?.poisoned, true, JSON.stringify(recvReport.stats));
  });

  await t.test('19. Dedicated -Wl,--wrap=malloc fault fixture: resize OOM preserves head+Sender, guest trace OOM sets FLAG_TRACE_OOM, and Thread:task() cleanup throw retires child first', async () => {
    const resize = await client.call('runScenario', urls.mallocFault, ['recv-resize-oom']);
    assertClean(resize, 'recv-resize-oom-ok\n');
    assert.equal(resize.stats?.poisoned, false, JSON.stringify(resize.stats));

    const trace = await client.call('runScenario', urls.mallocFault, ['trace-pack-oom']);
    assertClean(trace, 'trace-pack-oom-ok\n');
    assert.equal(trace.stats?.poisoned, false, JSON.stringify(trace.stats));

    const cleanup = await client.call('runScenario', urls.mallocFault, ['task-cleanup-throw']);
    const cctx = JSON.stringify(cleanup);
    assert.equal(cleanup.error, null, cctx);
    assert.equal(cleanup.disposal, null, cctx);
    assert.equal(cleanup.kind, 'returned', cctx);
    assert.equal(cleanup.status, 0, cctx);
    assert.ok(cleanup.stdout.includes('child-cleanup-throw-out\n'), cctx);
    assert.ok(cleanup.stdout.includes('after-cleanup-throw\n'), cctx);
    assert.ok(
      cleanup.stdout.indexOf('child-cleanup-throw-out\n') < cleanup.stdout.indexOf('after-cleanup-throw\n'),
      cctx);
    assert.equal(cleanup.stats?.poisoned, false, cctx);
    assert.equal(cleanup.stats?.workers, 0, cctx);
  });

  await t.test('19b. Precompiled compile() { wasmModule, traceBytes } starts real child Workers without locating main wasm/trace', async () => {
    const report = await client.call('runScenario', urls.scenarios, ['basic'], {precompiled: true});
    const ctx = JSON.stringify(report);
    assert.equal(report.error, null, ctx);
    assert.equal(report.disposal, null, ctx);
    assert.equal(report.kind, 'returned', ctx);
    assert.equal(report.status, 0, ctx);
    assert.equal(report.stdout, 'basic-ok\n', ctx);
    assert.match(report.stderr, /group-boom/, ctx);
    assert.ok(
      !report.precompiledLocated.some(name => name.endsWith('.wasm.trace.gz') || (name.endsWith('.wasm') && !name.endsWith('.sqlite3.wasm'))),
      ctx);
  });
}
if (!engines.length) {
  test('a Worker starts before trace delivery, then indexes the owner’s one download',
    {...images, timeout: 15000}, async t => {
      const {default: create} = await import(pathToFileURL(image('custom_app', '.mjs')));
      const {default: imports} = await import('../fixtures/browser_thread/custom_imports.mjs');
      const table = await readFile(image('custom_app', '.wasm.trace.gz'));
      const entered = Promise.withResolvers();
      const requests = [];
      const server = createServer(async (request, response) => {
        requests.push(request.url);
        if (request.url === '/entered') {
          entered.resolve();
          response.writeHead(204).end();
        } else {
          await entered.promise;
          response.end(table);
        }
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      t.after(() => { entered.resolve(); server.closeAllConnections(); server.close(); });
      const origin = `http://127.0.0.1:${server.address().port}`;
      const worker = pathToFileURL(join(fixture, 'trace-imports.mjs'));
      worker.searchParams.set('entered', `${origin}/entered`);
      let stdout = '';
      const instance = create({
        imports, importsModule: worker.href,
        locateFile: name => name.endsWith('.trace.gz') ? `${origin}/table` : join(output, 'images', name),
        stdout: chunk => { stdout += new TextDecoder().decode(chunk); },
      });
      try {
        const result = await instance.run([]);
        assert.equal(result.kind, 'returned', new TextDecoder().decode(result.bytes));
        assert.equal(result.status, 0);
        assert.equal(stdout, 'custom-import-ok:42\n');
        assert.equal(instance.trace.state, 'ready');
        assert.deepEqual(requests.sort(), ['/entered', '/table']);
      } finally {
        entered.resolve();
        await instance.dispose();
      }
    });

  test('Node 26: browser titan.thread scenarios and thread.tests suite', images, async t => {
    const urls = {
      scenarios: pathToFileURL(image('scenarios', '.mjs')).href,
      control: pathToFileURL(image('control', '.mjs')).href,
      custom: pathToFileURL(image('custom_app', '.mjs')).href,
      mallocFault: pathToFileURL(image('malloc_fault', '.mjs')).href,
      customImports: pathToFileURL(join(fixture, 'custom_imports.mjs')).href,
      threadTests: pathToFileURL(image('thread_tests', '.mjs')).href,
    };
    const client = {
      call: (name, ...args) => bounded(host[name](...args), `${name}`),
    };
    try {
      const ctrl = await client.call('runScenario', urls.control, []);
      assertClean(ctrl, 'control-ok\n');
      await runCoreScenarios(t, client, urls, {isBrowser: false});
      assert.equal(await host.forceDisposeAll(), 0);
    } finally {
      await host.forceDisposeAll();
    }
  });
}

// Local origin serving /plain/ (unisolated) and /isolated/ (COOP/COEP + strict CSP).
async function serve() {
  const mounts = {
    thread: await realpath(fixture),
    images: await realpath(join(output, 'images')),
  };
  const requests = [];
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
  };
  const server = createServer((request, response) => {
    const raw = (request.url ?? '').split('?')[0];
    const cspNone = raw.startsWith('/isolated-csp-none/');
    const cspAllowBlob = raw.startsWith('/isolated-blob/');
    const isolated = cspNone || cspAllowBlob || raw.startsWith('/isolated/');
    const stripped = cspNone ? raw.slice('/isolated-csp-none'.length) :
      cspAllowBlob ? raw.slice('/isolated-blob'.length) :
      isolated ? raw.slice('/isolated'.length) :
      raw.startsWith('/plain/') ? raw.slice('/plain'.length) : raw;
    (async () => {
      const [, mount, ...parts] = stripped.split('/');
      if (request.method !== 'GET' || !Object.hasOwn(mounts, mount)) throw new Error('unknown asset');
      const file = await assetPath(mounts[mount], parts.join('/'));
      const bytes = await readFile(file);
      const headers = {
        'Content-Type': types[/\.[a-z]+$/.exec(file)?.[0]] ?? 'application/octet-stream',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
      };
      if (isolated) {
        headers['Cross-Origin-Opener-Policy'] = 'same-origin';
        headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
        headers['Cross-Origin-Resource-Policy'] = 'same-origin';
        headers['Content-Security-Policy'] = cspNone ? cspWorkerNone : cspAllowBlob ? cspBlob : strictCsp;
      }
      response.writeHead(200, headers);
      response.end(bytes);
      requests.push({path: raw, status: 200, isolated, cspNone});
    })().catch(() => {
      requests.push({path: raw, status: 404, isolated});
      if (!response.headersSent) response.writeHead(404);
      response.end();
    });
  });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', res);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise(res => server.close(res));
    },
  };
}

async function runBrowserSuite(t, browser) {
  const server = await serve();
  try {
    const at = prefix => ({
      page: `${server.origin}${prefix}/thread/index.html`,
      scenarios: `${server.origin}${prefix}/images/scenarios.mjs`,
      control: `${server.origin}${prefix}/images/control.mjs`,
      custom: `${server.origin}${prefix}/images/custom_app.mjs`,
      cspApp: `${server.origin}${prefix}/images/csp_app.mjs`,
      mallocFault: `${server.origin}${prefix}/images/malloc_fault.mjs`,
      customImports: `${server.origin}${prefix}/thread/custom_imports.mjs`,
      threadTests: `${server.origin}${prefix}/images/thread_tests.mjs`,
    });

    // 0. Unisolated origin (no COOP/COEP): thread image fails fast with TITAN_BROWSER_CAPABILITY,
    // while unlinked control image succeeds normally!
    const plain = at('/plain');
    const plainPage = await browser.page();
    try {
      await plainPage.goto(plain.page);
      await t.test('0. Unisolated origin fails fast with TITAN_BROWSER_CAPABILITY while unlinked control runs', async () => {
        const ctrl = await plainPage.call('runScenario', plain.control, []);
        assertClean(ctrl, 'control-ok\n');
        assert.equal(ctrl.crossOriginIsolated, false);

        const refused = await plainPage.call('runScenario', plain.scenarios, ['basic']);
        const ctx = JSON.stringify(refused);
        assert.equal(refused.crossOriginIsolated, false, ctx);
        assert.equal(refused.error?.code, 'TITAN_BROWSER_CAPABILITY', ctx);
        assert.match(refused.error?.message ?? '', /crossOriginIsolated|COOP|Cross-Origin-Opener-Policy/i, ctx);
      });
    } finally {
      await plainPage.close();
    }

    // 1..9. COOP/COEP + strict CSP origin.
    const iso = at('/isolated');
    const isoPage = await browser.page();
    try {
      await isoPage.goto(iso.page);
      await runCoreScenarios(t, isoPage, iso, {isBrowser: true});
      await t.test('20. Strict CSP has zero violations and non-storage custom_app fetches zero .worker.mjs', async () => {
        const violations = await isoPage.call('violations');
        assert.deepEqual(violations, []);
        const customWorkers = server.requests.filter(r => r.path.includes('custom_app') && r.path.endsWith('.worker.mjs'));
        assert.deepEqual(customWorkers, []);
      });
    } finally {
      await isoPage.call('forceDisposeAll').catch(() => {});
      await isoPage.close();
    }

    // 19. COOP/COEP + negative CSP worker-src 'none': spawn fails cleanly without hanging or poisoning Root.
    const cspNone = at('/isolated-csp-none');
    const cspPage = await browser.page();
    try {
      await cspPage.goto(cspNone.page);
      await t.test("21. Negative CSP worker-src 'none' fails spawn cleanly without hanging or poisoning Root", async () => {
        const report = await cspPage.call('runScenario', cspNone.cspApp, []);
        assertClean(report, /^csp-none-ok:/);
        assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
        assert.equal(report.stats?.workers, 0, JSON.stringify(report.stats));
      });
    } finally {
      await cspPage.call('forceDisposeAll').catch(() => {});
      await cspPage.close();
    }

    // 22. COOP/COEP + blob: module URL on a thread-only (non-storage) image boots child Workers cleanly.
    const blobIso = at('/isolated-blob');
    const blobPage = await browser.page();
    try {
      await blobPage.goto(blobIso.page);
      await t.test('22. Non-storage thread image loaded from blob: URL boots child Worker cleanly', async () => {
        const report = await blobPage.call('runScenario', blobIso.custom, [], {
          asBlob: true,
          loadImportsFrom: blobIso.customImports,
          importsModule: blobIso.customImports,
        });
        assertClean(report, 'custom-import-ok:42\n');
        assert.equal(report.stats?.poisoned, false, JSON.stringify(report.stats));
        assert.equal(report.stats?.workers, 0, JSON.stringify(report.stats));
        const violations = await blobPage.call('violations');
        assert.deepEqual(violations, []);
      });
    } finally {
      await blobPage.call('forceDisposeAll').catch(() => {});
      await blobPage.close();
    }
  } finally {
    await server.close();
  }
}

// Headless Chromium over CDP pipe (reuses TITAN_CHROME like vfs-durable.test.mjs).
class DevTools {
  constructor(child, fail) {
    this.next = 0;
    this.pending = new Map();
    this.waiters = new Set();
    this.send = text => child.stdio[3].write(text + '\0');
    let buffer = '';
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf('\0'); end !== -1; end = buffer.indexOf('\0')) {
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (text) this.dispatch(JSON.parse(text));
      }
    });
    child.stdio[4].on('end', () => this.stop(fail('DevTools pipe closed')));
  }
  dispatch(msg) {
    if (msg.id !== undefined) {
      const e = this.pending.get(msg.id);
      if (!e) return;
      this.pending.delete(msg.id);
      if (msg.error) e.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else e.resolve(msg.result);
    } else {
      for (const w of [...this.waiters]) {
        if (w.match(msg)) { this.waiters.delete(w); w.resolve(msg); }
      }
    }
  }
  stop(err) {
    for (const e of this.pending.values()) e.reject(err);
    this.pending.clear();
    for (const w of this.waiters) w.reject(err);
    this.waiters.clear();
  }
  request(method, params = {}, sessionId) {
    const id = ++this.next;
    return new Promise((res, rej) => {
      this.pending.set(id, {resolve: res, reject: rej});
      this.send(JSON.stringify(sessionId ? {id, method, params, sessionId} : {id, method, params}));
    });
  }
  event(match) {
    return new Promise((res, rej) => this.waiters.add({match, resolve: res, reject: rej}));
  }
}

async function launchChromium(chrome) {
  const profile = await mkdtemp(join(tmpdir(), 'titan-thread-chrome-'));
  const args = ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-dev-shm-usage', `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank'];
  if (process.getuid?.() === 0 && process.env.TITAN_BROWSER_ROOT_NO_SANDBOX === '1') args.unshift('--no-sandbox');
  const child = spawn(chrome, args, {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const fail = reason => new Error(`${reason}${stderr ? `\n${stderr.trim()}` : ''}`);
  const devtools = new DevTools(child, fail);
  const exited = new Promise(res => child.once('exit', () => res()));
  return {
    page: () => bounded((async () => {
      const {targetId} = await devtools.request('Target.createTarget', {url: 'about:blank'});
      const {sessionId} = await devtools.request('Target.attachToTarget', {targetId, flatten: true});
      await devtools.request('Page.enable', {}, sessionId);
      await devtools.request('Runtime.enable', {}, sessionId);
      return {
        goto: async url => bounded((async () => {
          const loaded = devtools.event(m => m.sessionId === sessionId && m.method === 'Page.loadEventFired');
          await devtools.request('Page.navigate', {url}, sessionId);
          await loaded;
        })(), `goto ${url}`),
        call: async (name, ...callArgs) => bounded((async () => {
          const expr = `globalThis.titanThreadHost[${JSON.stringify(name)}](...${JSON.stringify(callArgs)})`;
          const {result, exceptionDetails} = await devtools.request('Runtime.evaluate', {
            expression: expr, awaitPromise: true, returnByValue: true,
          }, sessionId);
          if (exceptionDetails) {
            throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          }
          return result.value;
        })(), `${name}`),
        close: () => bounded(devtools.request('Target.closeTarget', {targetId}).then(() => {}), 'close page'),
      };
    })(), 'open page'),
    async close() {
      try {
        await Promise.race([devtools.request('Browser.close').catch(() => {}), delay(2000)]);
        if (child.exitCode === null && child.signalCode === null) {
          if (await Promise.race([exited.then(() => true), delay(3000).then(() => false)]) === false) {
            child.kill('SIGKILL');
            await exited;
          }
        }
      } finally {
        for (const s of child.stdio) s?.destroy();
        await rm(profile, {recursive: true, force: true, maxRetries: 4, retryDelay: 50});
      }
    },
  };
}

async function launchPlaywright(engine) {
  const require = createRequire(join(resolve(process.env.TITAN_PLAYWRIGHT_ROOT ?? process.cwd()), 'package.json'));
  const browserType = require('playwright')[engine];
  const browser = await browserType.launch({
    headless: true,
    ...(engine === 'chromium' ? {args: ['--disable-dev-shm-usage']} : {}),
  });
  diagnostic(`${engine} ${browser.version()}`);
  return {
    page: () => bounded((async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.on('pageerror', err => diagnostic(`${engine} pageerror: ${err.message}`));
      return {
        goto: url => bounded(page.goto(url, {waitUntil: 'load'}).then(() => {}), `goto ${url}`),
        call: (name, ...args) => bounded(
          page.evaluate(([n, a]) => globalThis.titanThreadHost[n](...a), [name, args]),
          `${name}`),
        close: () => bounded(context.close(), 'close context'),
      };
    })(), 'open page'),
    close: () => browser.close(),
  };
}

if (!engines.length) {
  test('headless Chromium over DevTools: COOP/COEP, unisolated fail-fast, F1/F2, WaitHub, thread.tests', images, async t => {
    const chrome = process.env.TITAN_CHROME;
    if (!chrome || !existsSync(chrome)) {
      if (strict) throw new Error('TITAN_CHROME must point to chrome-headless-shell');
      t.skip('TITAN_CHROME is unset');
      return;
    }
    const browser = await launchChromium(chrome);
    try {
      await runBrowserSuite(t, browser);
    } finally {
      await browser.close();
    }
  });
}

for (const engine of engines) {
  test(`Playwright ${engine}: COOP/COEP, unisolated fail-fast, F1/F2, WaitHub, thread.tests`, images, async t => {
    const browser = await launchPlaywright(engine);
    try {
      await runBrowserSuite(t, browser);
    } finally {
      await browser.close();
    }
  });
}
