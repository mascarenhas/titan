// Use a metered SDK. Pass a prepared LLVM worker and Linux/browser packs to
// reuse an existing gate's immutable inputs, or just a clean output directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildLayoutProbe, buildWorker } from './llvm_worker.mjs';
import { createTargetPack } from './target_pack.mjs';

const [, , output, executable, nativeRoot, wasmRoot] = process.argv;
assert(output && ((!executable && !nativeRoot && !wasmRoot) || (executable && nativeRoot && wasmRoot)),
  'usage: check_compiler_resolver.mjs OUTPUT [WORKER NATIVE_PACK WASM_PACK]');
const root = resolve(output);
mkdirSync(root, { recursive: true });
const worker = executable ?? buildWorker(join(root, 'host'));
const probe = executable ? null : buildLayoutProbe(join(root, 'host'));
function manifest(dir, label) {
  const name = dir ? join(dir, 'target.tpk') : createTargetPack(join(root, label), label, 'validation', probe).path;
  return readFileSync(name);
}
function fields(...parts) {
  return Buffer.concat(parts.flatMap(part => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(part.length);
    return [size, part];
  }));
}
function compiler(browser) {
  const dir = join(root, browser ? 'wasm-runner' : 'native-runner');
  const exe = join(dir, browser ? 'lookup.mjs' : 'lookup');
  const flags = ['-q', '-t', 'src;spec/backend', ...(browser ? ['-T', 'browser'] : [])];
  execFileSync('titanc', [...flags, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.resolver', 'resolve_check'], { stdio: 'inherit' });
  execFileSync('titanc', [...flags, '-j4', '--incremental', '-o', dir, '--exe', exe, 'resolve_check'], { stdio: 'inherit' });
  return exe;
}
const native = compiler(false);
const packs = fields(manifest(nativeRoot, 'linux'), manifest(wasmRoot, 'browser'));
const wire = execFileSync(native, ['emit', worker], { input: packs });
let cursor = 0;
function object(name) {
  const length = wire.readUInt32LE(cursor);
  cursor += 4;
  const file = join(root, `${name}.o`);
  writeFileSync(file, wire.subarray(cursor, cursor + length));
  cursor += length;
  return file;
}
const calc = object('calc'), other = object('other'), browser = object('browser');
assert.equal(cursor, wire.length);
function provider(file, object, shared) {
  const output = join(root, file);
  if (shared) execFileSync('clang', ['-shared', '-fuse-ld=lld', object, '-o', output]);
  else execFileSync('llvm-ar', ['rcsD', output, object]);
  return readFileSync(output);
}
const bundle = join(root, 'bundle.a');
execFileSync('llvm-ar', ['rcsD', bundle, calc, other]);
const input = Buffer.concat([packs, fields(provider('calc.so', calc, true), provider('other.so', other, true),
  provider('calc.a', calc, false), provider('browser.a', browser, false), readFileSync(bundle))]);
const result = execFileSync(native, ['check'], { input });
assert.match(result.toString(), /^PASS:/);
const { default: create, compile } = await import(pathToFileURL(compiler(true)));
let used = false;
const chunks = [];
const image = create({ ...await compile(), requireTrace: true,
  stdin() { if (used) return null; used = true; return input; },
  stdout(bytes) { chunks.push(Buffer.from(bytes)); }, stderr(bytes) { process.stderr.write(bytes); } });
try {
  const run = await image.run(['check']);
  assert.equal(run.kind, 'returned');
  assert.equal(run.status, 0);
  assert.deepEqual(Buffer.concat(chunks), result);
} finally { await image.dispose(); }
process.stdout.write(result);
