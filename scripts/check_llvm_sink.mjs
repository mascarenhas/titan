// From the repository root: node scripts/check_llvm_sink.mjs OUTPUT_DIRECTORY
// Requires the 0.6.7 SDKs, LLVM 23.1, wasi-sdk 34, Binaryen 133 and Node 26.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const run = (file, args, input) => execFileSync(file, args, { input, maxBuffer: 8 << 20 });
const config = (...flags) => run('llvm-config', flags).toString().trim().split(/\s+/);
const wasi = process.env.WASI_SDK_PATH;
assert(wasi && process.argv.length === 3, 'set WASI_SDK_PATH and pass an output directory');
const root = resolve(process.argv[2]);
const host = join(root, 'host');
mkdirSync(root, { recursive: true });
const [version] = config('--version');
assert.match(version, /^23\.1\./);
console.log(`LLVM ${version}, Node ${process.version}`);
run('clang', [...config('--cflags'), '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
  'spec/backend/llvm_sink.c', '-o', host, ...config('--ldflags', '--libs', '--system-libs'),
  `-Wl,-rpath,${config('--libdir')[0]}`]);
for (const platform of ['native', 'browser']) {
  const out = join(root, platform);
  const args = ['-q', '-t', 'spec/backend', ...(platform === 'browser' ? ['-T', 'browser'] : [])];
  run('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints', 'llvm_sink']);
  const exe = join(out, platform === 'browser' ? 'producer.mjs' : 'producer');
  run('titanc', [...args, '-o', out, '--incremental', '--exe', exe, 'llvm_sink']);
}
const image = join(root, 'browser/producer');
const { default: create } = await import(pathToFileURL(`${image}.mjs`));
const wasmModule = await WebAssembly.compile(readFileSync(`${image}.wasm`));
const traceBytes = readFileSync(`${image}.wasm.trace`);
async function produce(args) {
  const chunks = [];
  const instance = create({ wasmModule, traceBytes, requireTrace: true,
    stdout: bytes => { chunks.push(Buffer.from(bytes)); },
    stderr: bytes => { process.stderr.write(bytes); } });
  try {
    const result = await instance.run(args);
    assert.equal(result.kind, 'returned');
    assert.equal(result.status, 0);
    return Buffer.concat(chunks);
  } finally {
    await instance.dispose();
  }
}

const linux = 'x86_64-unknown-linux-gnu';
const wasm = 'wasm32-unknown-wasip1';
const targets = [linux, wasm, 'arm64-apple-macosx14.0.0', 'x86_64-w64-windows-gnu'];
const inputs = [];
for (const mode of ['ops', 'text']) {
  for (const size of ['single', 'batch']) {
    const args = [mode, size];
    const native = run(join(root, 'native/producer'), args);
    const browser = await produce(args);
    assert.deepEqual(browser, native, `${mode}: producer bytes differ`);
    if (size === 'single') inputs.push([mode, native, browser]);
    const samples = run(host, [mode, linux, 'bench'], native).toString().trim().split('\n')
      .map(Number).sort((a, b) => a - b);
    assert.equal(samples.length, 50);
    const median = (samples[24] + samples[25]) / 2;
    console.log(`${mode} ${size}: ${native.length} bytes; context + build + verify median ${median.toFixed(2)} us (n=50)`);
  }
}

for (const target of targets) {
  for (const profile of ['O0', 'O2']) {
    let reference, referenceDebug;
    for (const [mode, native, browser] of inputs) {
      for (const input of [native, browser]) {
        const object = run(host, [mode, target, profile], input);
        const dwarf = run('llvm-dwarfdump', ['--debug-info', '--debug-line', '-'], object);
        assert.match(dwarf.toString(), /DW_TAG_inlined_subroutine/);
        assert.match(dwarf.toString(), /sink\.titan/);
        assert.match(dwarf.toString(), /adjust/);
        reference ??= object;
        referenceDebug ??= dwarf;
        assert.deepEqual(object, reference, `${target} ${profile}: object mismatch`);
        assert.deepEqual(dwarf, referenceDebug, `${target} ${profile}: debug mismatch`);
      }
    }
    const objectPath = join(root, `${target}-${profile}.o`);
    writeFileSync(objectPath, reference);
    if (target === linux) {
      const exe = join(root, `check-${profile}`);
      run('clang', ['-std=c11', '-O2', 'spec/backend/llvm_check.c', objectPath, '-o', exe]);
      run(exe, []);
    } else if (target === wasm) {
      const exe = join(root, `check-${profile}.wasm`);
      const caller = join(root, `caller-${profile}.o`);
      run(join(wasi, 'bin/clang'), ['-std=c11', '-O2', '-c', 'spec/backend/llvm_check.c', '-o', caller]);
      run(join(wasi, 'bin/clang'), ['-nostdlib', '-Wl,--no-entry', '-Wl,--export=check',
        caller, objectPath, '-o', exe]);
      const { instance } = await WebAssembly.instantiate(readFileSync(exe));
      assert.equal(instance.exports.check(), 0);
    }
    console.log(`${target} ${profile}: identical objects + DWARF (${reference.length} B, ` +
      `${createHash('sha256').update(reference).digest('hex')})${target === linux || target === wasm ? '; executed' : ''}`);
  }
}
