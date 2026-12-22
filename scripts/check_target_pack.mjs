// node scripts/check_target_pack.mjs OUTPUT_DIR
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildLayoutProbe } from './llvm_worker.mjs';
import { createTargetPack, sealProviders } from './target_pack.mjs';

assert(process.argv[2], 'pass an isolated output directory');
const root = resolve(process.argv[2]);
const probe = buildLayoutProbe(join(root, 'host'));
const native = join(root, 'native/check');
const browser = join(root, 'browser/check.mjs');
for (const kind of ['native', 'browser']) {
  const out = join(root, kind);
  const args = ['-q', '-t', 'src;spec/backend', ...(kind === 'browser' ? ['-T', 'browser'] : [])];
  execFileSync('titanc', [...args, '--test', '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.target', 'pack_check']);
  execFileSync('titanc', [...args, '--source-first', '--incremental', '-o', out, '--exe', kind === 'native' ? native : browser, 'pack_check']);
}
const { default: create, compile } = await import(pathToFileURL(browser));
const bundle = await compile();
async function check(label, input) {
  const reference = execFileSync(native, [label], { input });
  const chunks = [];
  let sent = false;
  const app = create({ ...bundle, requireTrace: true,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(data) { chunks.push(Buffer.from(data)); }, stderr(data) { process.stderr.write(data); },
  });
  try {
    const result = await app.run([label]);
    assert.equal(result.status, 0);
    assert.deepEqual(Buffer.concat(chunks), reference);
    return reference;
  } finally { await app.dispose(); }
}
const hash = bytes => createHash('sha256').update(bytes).digest();
for (const label of ['linux', 'browser']) {
  const dir = join(root, `pack-${label}`);
  const { path, abiKey, buildKey } = createTargetPack(dir, label, 'validation', probe);
  const manifest = readFileSync(path);
  assert(!manifest.includes(Buffer.from(dir)));
  const bin = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
  const tools = [join(bin, 'clang')];
  if (label === 'browser') {
    tools.push(join(process.env.WASI_SDK_PATH, 'bin/clang'), join(process.env.WASI_SDK_PATH, 'bin/wasm-ld'));
    if (process.env.WASM_OPT) tools.push(process.env.WASM_OPT);
  }
  for (const tool of tools) {
    assert(manifest.includes(hash(readFileSync(tool))), `missing tool digest: ${tool}`);
    assert(!manifest.includes(Buffer.from(tool)), `leaked host tool path: ${tool}`);
  }
  const value = await check(label, manifest);
  assert.deepEqual(value, Buffer.concat([abiKey, buildKey, hash(readFileSync(join(dir, 'lib/titan-runtime.a')))]));
  console.log(`${label}: ${manifest.length} B, identical native/Wasm facts and relocated asset identities`);
  for (const [offset, pattern] of [[3, /format/], [4, /compatibility/], [36, /build key/]]) {
    const bad = Buffer.from(manifest);
    bad[offset] ^= 1;
    assert.match((await check('reject', bad)).toString(), pattern);
  }
  assert.match((await check('reject', manifest.subarray(0, -1))).toString(), /truncated/);
  assert.match((await check('reject', Buffer.concat([manifest, Buffer.alloc(1)]))).toString(), /trailing/);
  const escape = Buffer.from(manifest);
  const settings = 76 + escape.readUInt32LE(68);
  const index = escape.indexOf('lib/titan-runtime.a', settings);
  assert(index > 0);
  escape.write('../', index);
  hash(Buffer.concat([abiKey, escape.subarray(settings)])).copy(escape, 36);
  assert.match((await check('reject', escape)).toString(), /pack-relative/);

  const names = ['library.a', 'compiler.a'];
  copyFileSync(join(dir, 'lib/liblua.a'), join(dir, names[0]));
  copyFileSync(join(dir, 'lib/titan-runtime.a'), join(dir, names[1]));
  for (const invalid of [[], ['../library.a'], [names[0], names[0]], ['missing.a'], ['target.tpk']]) {
    assert.throws(() => sealProviders(dir, invalid));
    assert.deepEqual(readFileSync(path), manifest);
  }
  const sealed = sealProviders(dir, names);
  assert.deepEqual(sealed.abiKey, abiKey);
  assert(!sealed.buildKey.equals(buildKey));
  const installed = readFileSync(path);
  const providerBytes = names.map(name => Buffer.concat([Buffer.from(name), hash(readFileSync(join(dir, name)))]));
  assert.deepEqual(await check(label, installed), Buffer.concat([abiKey, sealed.buildKey,
    hash(readFileSync(join(dir, 'lib/titan-runtime.a'))), ...providerBytes]));
  assert.throws(() => sealProviders(dir, names), /already has providers/);
  assert.deepEqual(readFileSync(path), installed);
}
console.log('Rejected version, damaged keys, partial/trailing data and a rehashed path escape on both hosts');
