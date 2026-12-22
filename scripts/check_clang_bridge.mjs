// From the repository root: node scripts/check_clang_bridge.mjs OUTPUT_DIRECTORY
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkQueries } from './check_clang_queries.mjs';
import { cxxIncludeFlags } from './llvm_worker.mjs';

for (const key of ['CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'LIBRARY_PATH']) {
  delete process.env[key];
}
const wasi = process.env.WASI_SDK_PATH;
assert(wasi && process.argv.length === 3, 'set WASI_SDK_PATH and pass an output directory');
const root = resolve(process.argv[2]);
mkdirSync(root, { recursive: true });
const run = (file, args, input) => execFileSync(file, args, { input, maxBuffer: 8 << 20 });
const config = (...args) => run('llvm-config', args).toString().trim().split(/\s+/);
const [version] = config('--version');
assert.match(version, /^23\.1\./);
const driver = join(config('--bindir')[0], 'clang');
const wasiDriver = join(wasi, 'bin/clang');
const bridge = ['clang', 'query'].map(name => join(root, `${name}.o`));
const cflags = ['-std=c11', '-Wall', '-Wextra', '-Werror', '-Isrc/bridge'];
console.log(`Clang/LLVM ${version}, Node ${process.version}`);
const [includedir] = config('--includedir');
const cxxflags = [...config('--cxxflags').filter(flag => !flag.startsWith('-I')),
  ...cxxIncludeFlags(includedir), '-fexceptions', '-Wall', '-Wextra', '-Werror', '-O1'];
for (const [index, name] of ['clang', 'query'].entries()) {
  run('clang++', [...cxxflags, '-c', `src/bridge/${name}.cpp`, '-o', bridge[index]]);
}
const link = [...bridge, ...config('--ldflags'), '-lclang-cpp', ...config('--libs', '--system-libs'),
  `-Wl,-rpath,${config('--libdir')[0]}`];
function client(name) {
  const out = join(root, name);
  run(driver, [...cflags, ...config('--cflags'), '-c', `spec/backend/${name}.c`, '-o', `${out}.o`]);
  run('clang++', [`${out}.o`, ...link, '-o', out]);
  return out;
}
const layout = client('clang_layout');
const adapters = client('clang_adapters');
const linux = 'x86_64-unknown-linux-gnu';
const browser = 'wasm32-unknown-wasip1';
const targets = [
  [linux, 'elf', 64, 64], ['arm64-apple-macosx14.0.0', 'macho', 64, 64],
  ['x86_64-w64-windows-gnu', 'coff', 64, 32], [browser, 'wasm', 32, 32],
];
for (const [triple, format, pointers, longs] of targets) {
  const runtime = triple === linux || triple === browser;
  const compiler = triple === browser ? wasiDriver : driver;
  const flags = runtime ? ['-DWITH_RUNTIME', '-Ilua-5.5.1/src', '-Ititan-runtime'] : ['-ffreestanding', '-nostdinc'];
  if (triple === linux) flags.push('-D_GNU_SOURCE', '-DLUA_USE_LINUX');
  if (triple === browser) flags.push(`--sysroot=${join(wasi, 'share/wasi-sysroot')}`,
    '-mexception-handling', '-DLUAI_MAXCCALLS=100', '-DLUA_USE_BROWSER', '-DLUA_USE_OFF_T',
    '-D_WASI_EMULATED_PROCESS_CLOCKS', '-Dl_signalT=int', '-DTITAN_TARGET_BROWSER=1',
    '-DTITAN_COROUTINE_STACK_SIZE=262144');
  const assertions = run(layout, [driver, triple, runtime ? 'runtime' : 'model', ...flags]).toString();
  const [, selected, actualFormat, p, l, dataLayout] = assertions.split('\n', 1)[0].split(' ');
  assert.equal(actualFormat, format);
  assert.equal(Number(p), pointers);
  assert.equal(Number(l), longs);
  const output = join(root, `${triple}.assert.c`);
  writeFileSync(output, assertions);
  const ir = run(compiler, ['-target', triple, '-std=c11', '-S', '-emit-llvm', ...flags, output, '-o', '-']).toString();
  assert.equal(ir.match(/^target datalayout = "([^"]+)"/m)?.[1], dataLayout);
  assert.equal(ir.match(/^target triple = "([^"]+)"/m)?.[1], selected);
  console.log(`${triple}: ${actualFormat}, pointer=${p}, long=${l}, ` +
    `${assertions.match(/^_Static_assert/gm).length} static assertions (${runtime ? 'Lua/Titan + model' : 'freestanding model'})`);
  for (const level of ['O0', 'O2']) {
    const path = join(root, `${triple}-${level}`);
    // Exercise the distinct plain-char type with both target signednesses.
    const options = [`-${level}`, '-ffreestanding', '-nostdinc', '-Ispec/backend',
                     level === 'O0' ? '-fsigned-char' : '-funsigned-char'];
    if (triple === linux) options.push('-fPIC');
    if (triple === browser) options.push('-mexception-handling');
    run(adapters, [driver, triple, level, `${path}.ll`, `${path}.o`, ...options]);
    if (level === 'O0') {
      const reference = run(compiler, ['-target', triple, ...options, '-x', 'c',
        '-S', '-emit-llvm', '-o', '-', '-'], `#include <adapter.h>
          Pair reference(Pair p, Small n, _Bool b) { return combine(p, n, b); }
          Packed reference_packed(Packed p, int *a, int *b) { return change(p, a, b); }
          Large reference_large(Large p) { return rotate(p); }`).toString();
      const emitted = readFileSync(`${path}.ll`, 'utf8');
      for (const symbol of ['combine', 'change', 'rotate']) {
        const signature = new RegExp(`^declare .*@${symbol}[(].*[)]`, 'm');
        const expected = reference.match(signature)?.[0];
        assert(expected, `independent declaration missing: ${symbol}`);
        assert.equal(emitted.match(signature)?.[0], expected, `${triple}: ${symbol}`);
      }
    }
    if (triple === linux) {
      run(driver, [...cflags, `-${level}`, 'spec/backend/adapter_check.c', `${path}.o`, '-o', `${path}.check`]);
      run(`${path}.check`, []);
    } else if (triple === browser) {
      run(wasiDriver, [...cflags, `-${level}`, '-mexception-handling', '-mllvm', '-wasm-enable-sjlj',
        '-mllvm', '-wasm-use-legacy-eh=false', '-c', 'spec/backend/adapter_check.c', '-o', `${path}.check.o`]);
      // Keep optimization flags off the link: the SDK's implicit wasm-opt
      // would remove the stack-pointer name before the explicit stack check.
      run(wasiDriver, ['-mexec-model=reactor', '-mexception-handling', '-Wl,--stack-first',
        '-Wl,--export=check,--export=__stack_pointer,--export=__stack_low,--export=__stack_high',
        `${path}.check.o`, `${path}.o`, '-lsetjmp', '-o', `${path}.linked.wasm`]);
      run(process.env.WASM_OPT || 'wasm-opt', ['--enable-exception-handling', '--enable-multivalue',
        '--enable-bulk-memory', '--enable-mutable-globals', '--enable-sign-ext',
        '--enable-nontrapping-float-to-int', '--enable-reference-types', '--stack-check',
        `${path}.linked.wasm`, '-o', `${path}.wasm`]);
      const { instance } = await WebAssembly.instantiate(readFileSync(`${path}.wasm`));
      const api = instance.exports;
      api.__set_stack_limits(api.__stack_high.value, api.__stack_low.value);
      api._initialize();
      assert.equal(api.check(), 0, `${triple} ${level}: C adapter checks`);
    }
    console.log(`${triple} ${level}: 23 adapters, 12 rejected requests, verified IR` +
      (level === 'O0' ? ', 3 independent signatures' : '') + (runtime ? ', executed' : ''));
  }
}

const worker = join(root, 'query');
run('clang++', [...cxxflags, 'src/bridge/query_main.cpp', ...link, '-o', worker]);
await checkQueries(root, worker, driver, version);
