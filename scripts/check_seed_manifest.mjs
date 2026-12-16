// node scripts/check_seed_manifest.mjs OUT ABI3_IMAGE.mjs [EXPECTED_EXIT]
// The published installed-browser/client.mjs from check_m19_publication has
// exit 27. This gate does not need a self-hosted compiler or a Git checkout.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {importSeed, verifySeed} from './seed_integrity.mjs';

const [, , output, application, exit] = process.argv;
assert.ok(output && application?.endsWith('.mjs'), 'pass a private output directory and a real ABI 3 image');
const lua = process.env.LUA || 'lua';
const script = resolve('scripts/seed_manifest.lua');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
mkdirSync(output, {recursive: true});
const root = mkdtempSync(join(resolve(output), 'seed proof-'));
const bundle = join(root, 'bundle');
const manifest = join(root, 'manifest.json');
mkdirSync(join(bundle, 'nested'), {recursive: true});
for (const suffix of ['.mjs', '.wasm', '.wasm.trace.gz', '.wasm.map', '.worker.mjs', '.sqlite3.wasm']) {
  const source = application.slice(0, -4) + suffix;
  if (existsSync(source)) copyFileSync(source, join(bundle, 'compiler' + suffix));
}
for (const n of [0, 1, 55, 56, 63, 64, 65, 65535, 65536, 65537]) {
  writeFileSync(join(bundle, 'nested', `a${n}.bin`), Buffer.alloc(n, n & 255));
}
function tool(want, ...args) {
  const run = spawnSync(lua, ['-E', script, ...args], {encoding: 'utf8', cwd: root});
  if (run.error) throw run.error;
  assert.equal(run.status === 0, want, `${args[0]} exit ${run.status}: ${run.stderr}`);
  return run.stdout.trim();
}
const lock = tool(true, 'create', bundle, manifest);
const original = readFileSync(manifest);
assert.match(lock, /^[0-9a-f]{64}$/);
assert.equal(hash(original), lock);
assert.equal(tool(true, 'verify', bundle, manifest, lock), lock);
const audited = verifySeed(bundle, manifest, lock);
assert.deepEqual(audited.protocols, ['TPK1', 'TCQ5', 'TLE2', 'TLK2']);
for (const row of audited.files) {
  const data = readFileSync(join(bundle, row.name));
  assert.equal(row.bytes, data.length);
  assert.equal(row.sha256, hash(data));
}
const moved = join(root, 'independent copy');
cpSync(bundle, moved, {recursive: true});
const other = join(root, 'other.json');
assert.equal(tool(true, 'create', moved, other), lock);
assert.ok(readFileSync(other).equals(original));
tool(false, 'create', bundle, join(bundle, 'manifest.json'));
assert(!existsSync(join(bundle, 'manifest.json')));

// The first import may execute the loader; all negatives run before there is
// a successful import that could be served from Node's module cache instead.
const sentinel = join(root, 'executed');
let rejected = 0;
async function refuse(pattern, expected = lock) {
  await assert.rejects(importSeed(bundle, manifest, expected), pattern);
  tool(false, 'verify', bundle, manifest, expected);
  assert(!existsSync(sentinel), 'untrusted loader executed');
  ++rejected;
}
await refuse(/manifest digest/, '0'.repeat(64));
const loader = join(bundle, 'compiler.mjs');
const bad = Buffer.alloc(readFileSync(loader).length, 32);
bad.write(`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(sentinel)}, 'executed');\n`);
writeFileSync(loader, bad);
await refuse(/wrong digest: compiler\.mjs/);
// The same instrumented loader is now the *expected* one. Damage only the
// last asset. Even a verified entry may not run before the rest of its tree.
const instrumented = tool(true, 'create', bundle, manifest);
const last = audited.files.at(-1).name;
writeFileSync(join(bundle, last), 'broken final companion');
await refuse(/wrong length/, instrumented);
copyFileSync(join(moved, last), join(bundle, last));
writeFileSync(manifest, original);
copyFileSync(join(moved, 'compiler.mjs'), loader);
const binary = join(bundle, 'compiler.wasm');
const bytes = readFileSync(binary);
bytes[bytes.length - 1] ^= 1;
writeFileSync(binary, bytes);
await refuse(/wrong digest: compiler\.wasm/);
writeFileSync(binary, bytes.subarray(1));
await refuse(/wrong length/);
copyFileSync(join(moved, 'compiler.wasm'), binary);
const trace = join(bundle, 'compiler.wasm.trace.gz');
renameSync(trace, trace + '.hidden');
await refuse(/inventory mismatch/);
rmSync(trace + '.hidden');
await refuse(/missing or unexpected/);
tool(false, 'create', bundle, other);
copyFileSync(join(moved, 'compiler.wasm.trace.gz'), trace);
const extra = join(bundle, 'nested/unlisted.mjs');
writeFileSync(extra, 'throw new Error("unexpected companion");');
await refuse(/missing or unexpected/);
rmSync(extra);
linkSync(binary, extra);
await refuse(/not an ordinary asset/);
rmSync(extra);
if (process.platform !== 'win32') {
  symlinkSync(join(moved, 'compiler.mjs'), extra);
  await refuse(/not an ordinary asset/);
  rmSync(extra);
}
for (const mutate of [m => {m.abi = 2;}, m => {m.protocols[1] = 'TCQ4';},
  m => {m.files.reverse();}, m => {m.files[0].name = '../compiler.mjs';}]) {
  const altered = JSON.parse(original);
  mutate(altered);
  const data = Buffer.from(JSON.stringify(altered) + '\n');
  writeFileSync(manifest, data);
  await refuse(/protocol mismatch|inventory mismatch/, hash(data));
}
writeFileSync(manifest, original);
const {default: create, compile} = await importSeed(bundle, manifest, lock);
const locateFile = name => pathToFileURL(join(bundle, 'compiler' + name.slice(name.indexOf('.')))).href;
const payload = await compile({locateFile});
assert(payload.wasmModule instanceof WebAssembly.Module);
if (exit !== undefined) {
  const instance = create({...payload, requireTrace: true, locateFile});
  try {
    const result = await instance.run([]);
    assert.equal(result.kind, 'returned');
    assert.equal(result.status, Number(exit));
    assert.equal(instance.trace.state, 'ready');
  } finally { await instance.dispose(); }
}
// A second signed generation under the same path must not reuse the
// previous module, even though its valid program assets are unchanged.
writeFileSync(loader, '\nexport const revision = 2;\n', {flag: 'a'});
const updated = tool(true, 'create', bundle, manifest);
assert.notEqual(updated, lock);
assert.equal((await importSeed(bundle, manifest, updated)).revision, 2);
console.log(`seed integrity: ${audited.files.length} files, ${rejected} rejected bundles, Lua/Node SHA-256 agree; both verified loader generations imported`);
