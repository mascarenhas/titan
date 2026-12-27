// Miniature source-rock build. This file is unpacked by LuaRocks; no checkout
// or installed compiler is consulted. Verify the entire runner/seed closure
// before importing even the first JavaScript file from it.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [, , action, label, ...args] = process.argv;
assert.ok(label === 'linux' || label === 'browser');
const browser = label === 'browser';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function verify(expected) {
  const bytes = readFileSync('manifest.json');
  assert.equal(hash(bytes), expected, 'bundle integrity: manifest');
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.format, 1);
  assert.equal(manifest.protocol, 'TS1');
  assert.equal(manifest.abi, 3);
  const names = manifest.files.map(f => f.name);
  assert.deepEqual(readdirSync('bundle').sort(), names);
  for (const file of manifest.files) {
    const path = join('bundle', file.name);
    const info = lstatSync(path);
    if (!info.isFile() || info.size !== file.bytes || hash(readFileSync(path)) !== file.sha256) {
      throw new Error(`bundle integrity: ${file.name}; restore the verified seed or run make bootstrap-full`);
    }
  }
  assert.equal(typeof WebAssembly.promising, 'function');
  assert.equal(typeof WebAssembly.Suspending, 'function');
}

if (action === 'build') {
  verify(args[0]);
  const {openSeed, providerManifest} = await import('./bundle/compiler_seed.mjs');
  const runner = await openSeed('bundle/compiler.mjs', process.env.M19_WORKER);
  const names = ['calc', 'extra'];
  const inputs = new Map(names.map(name => [`/src/orbit/${name}.titan`, readFileSync(`src/orbit/${name}.titan`)]));
  const files = await runner({pack: process.env.M19_PACK, inputs, args: ['-t', 'src', 'orbit.calc', 'orbit.extra']});
  const products = browser ? ['orbit.a'] : ['orbit.a', 'orbit.so'];
  for (const name of products) {
    const bytes = files.get(`/out/${name}`);
    assert.equal(providerManifest(bytes).length, names.length);
    assert.ok(!bytes.includes(Buffer.from('TTMD\x02\x04\x03\0')), 'private source record in published provider');
  }
  const stage = join('build', 'lib', browser ? 'titan-browser' : 'titan', '0.7');
  mkdirSync(stage, {recursive: true});
  for (const name of products) writeFileSync(join(stage, name), files.get(`/out/${name}`));
  // Publish the real nested runtime, headers and browser sysroot, not just
  // enough of the manifest for a provider inspection to accept its ABI.
  cpSync(process.env.M19_PACK, stage, {recursive: true});
  if (!browser) {
    mkdirSync('build/bin', {recursive: true});
    copyFileSync(process.env.M19_CHECKER, 'build/bin/titanc');
    copyFileSync(process.env.M19_DRIVER, 'build/bin/titanc-driver');
    copyFileSync(process.env.M19_INSTALLER, 'build/bin/titan-installer');
    const tools = join('build', 'libexec/titan/0.7');
    mkdirSync(tools, {recursive: true});
    copyFileSync(process.env.M19_WORKER, join(tools, 'llvm-worker'));
  }
} else {
  assert.equal(action, 'install');
  const [prefix, bin] = args;
  cpSync('build', join(prefix, 'titan-sdk'), {recursive: true});
  mkdirSync(join(prefix, 'installer'), {recursive: true});
  copyFileSync('titan_install.lua', join(prefix, 'installer/titan_install.lua'));
  if (!browser) {
    mkdirSync(bin, {recursive: true});
    for (const name of ['titan-install', 'titan-uninstall']) {
      copyFileSync(name, join(bin, name));
      chmodSync(join(bin, name), 0o755);
    }
  }
}
