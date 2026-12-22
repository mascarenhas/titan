// Run the private admission path and the ordinary metered runner on the same
// authored roots. Neither image is ever reused across jobs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler, openSeed, providerManifest } from './compiler_seed.mjs';
import { importSeed } from './seed_integrity.mjs';

const [output, seed, bundle, manifest, lock, worker, sdk, linux, browser] = process.argv.slice(2);
assert(browser, 'usage: check_seed_transport.mjs OUT S1_IMAGE BUNDLE MANIFEST LOCK WORKER BROWSER_SDK LINUX_PACK WASM_PACK');
const s1 = await openSeed(resolve(seed), resolve(worker));
const ordinary = await openCompiler(bundle, manifest, lock, resolve(worker));
const image = await importSeed(bundle, manifest, lock);
const compiled = await image.compile();
const root = resolve(output);
mkdirSync(root, { recursive: true });

// Bypass the host-side inventory checks: the metered *guest* must reject a
// nonzero approval count before touching its CLI or looking at any files.
async function refuse(input, message, env = {}) {
  let sent = false;
  const stdout = [], stderr = [];
  const app = image.default({ ...compiled, requireTrace: true, env,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(bytes) { stdout.push(Buffer.from(bytes)); }, stderr(bytes) { stderr.push(Buffer.from(bytes)); } });
  try {
    const result = await app.run([]);
    assert(result.kind !== 'returned' || result.status !== 0);
    assert.match(Buffer.concat([Buffer.from(result.bytes), ...stderr]).toString(), message);
    assert.equal(Buffer.concat(stdout).length, 0);
  } finally { await app.dispose(); }
}
function word(n) { const data = Buffer.alloc(4); data.writeUInt32LE(n); return data; }
const frame = (count, files, ...payload) => Buffer.concat([Buffer.from('TS1\x01'), word(count), word(files), ...payload]);
await refuse(frame(1, 0, Buffer.alloc(32)), /legacy approvals require the private S1 compiler/);
await refuse(frame(0, 65536), /invalid compiler input header/);
await refuse(frame(0, 0, word(1)), /trailing compiler input bytes/);
for (const cwd of ['relative', '/src/..', '/out', '/out/foreign']) {
  await refuse(frame(0, 0), /invalid compiler working directory/, { TITAN_JOB_CWD: cwd });
}
for (const name of ['relative', '/src/../fake', '/out/forged.a', '/src/repeated']) {
  const row = [word(name.length), Buffer.from(name), word(0)];
  await refuse(frame(0, 2, ...row, ...row), /invalid compiler input name/);
}

const inputs = new Map([['/src/pkg/calc.titan', 'function adjust(v:integer):integer return v + 7 end'],
  ['/src/pkg/other.titan', 'function other():integer return 12 end']]);
for (const pack of [linux, browser]) {
  const wasm = pack === browser;
  const request = { pack, inputs, args: ['-t', 'src', 'pkg.calc', 'pkg.other'] };
  const receipts = [];
  const onTransfer = row => receipts.push(row);
  const { files: old } = await s1.provider({ ...request, onTransfer });
  const current = await ordinary({ ...request, onTransfer });
  const framed = rows => Array.from(rows).reduce((n, [path, bytes]) =>
    n + 8 + Buffer.byteLength(path) + Buffer.byteLength(bytes), 0);
  const base = 12 + 8 + Buffer.byteLength('/pack/target.tpk') + statSync(join(pack, 'target.tpk')).size;
  assert.deepEqual(receipts, [old, current].map(files => ({ input: base + framed(inputs), output: 4 + framed(files) })));
  const archive = old.get('/out/pkg.a');
  assert(archive && archive.equals(current.get('/out/pkg.a')), 'archive differs between compiler images');
  const providers = new Map([['/lib/pkg.a', archive]]);
  if (!wasm) providers.set('/lib/pkg.so', old.get('/out/pkg.so'));
  const approved = providerManifest(archive);
  const inspect = { pack, inputs: providers, root: '/lib', onTransfer };
  const expected = ['pkg.calc', 'pkg.other'];
  await assert.rejects(s1.inspect(inspect), { kind: 'returned', status: 1 });
  assert.deepEqual((await s1.inspect({ ...inspect, approved })).sort(), expected);
  await assert.rejects(s1.inspect(inspect), { kind: 'returned', status: 1 });
  assert.deepEqual((await ordinary.inspect(inspect)).sort(), expected);
  await assert.rejects(ordinary.inspect({ ...inspect, approved }), /legacy approvals/);
  await assert.rejects(ordinary.inspect({ ...inspect, supportOnly: true, root: undefined }), { kind: 'returned', status: 1 });
  await assert.rejects(ordinary.inspect({ ...inspect, inputs: new Map([['/lib/pkg.a', archive.subarray(0, -1)]]) }),
    { kind: 'returned', status: 1 });
  const report = 4 + expected.reduce((n, name) => n + 4 + Buffer.byteLength(name), 0);
  assert.deepEqual(receipts.slice(2), [
    { input: base + framed(providers) + 32 * approved.length, output: report },
    { input: base + framed(providers), output: report },
  ]);
  const consumer = new Map([['/lib/pkg.a', archive], ['/src/main.titan',
    'local c=import "pkg.calc" function main(_: {string}):integer return c.adjust(30) end']]);
  const file = wasm ? 'run.mjs' : 'run';
  const products = await ordinary({ pack, sdk: wasm && sdk, inputs: consumer,
    args: ['-t', 'src', '--binary-root', '/lib', '--exe', `/out/${file}`, ...(wasm ? [] : ['--static']), 'main'] });
  const dir = mkdtempSync(join(root, 'consumer-'));
  for (const [path, bytes] of products) {
    if (path.startsWith('/out/run')) writeFileSync(join(dir, basename(path)), bytes, { mode: 0o755 });
  }
  const executable = join(dir, file);
  if (wasm) {
    const { default: create } = await import(pathToFileURL(executable));
    const app = create({ requireTrace: true });
    try {
      const result = await app.run([]);
      assert.equal(result.kind, 'returned', Buffer.from(result.bytes).toString());
      assert.equal(result.status, 37);
      assert.equal(app.trace.state, 'ready');
    } finally { await app.dispose(); }
  } else assert.equal(spawnSync(executable, [], { stdio: 'inherit' }).status, 37);
  console.log(`${wasm ? 'browser' : 'linux'}: isolated S1 and metered jobs, identical provider, source-free consumer exit 37`);
}
