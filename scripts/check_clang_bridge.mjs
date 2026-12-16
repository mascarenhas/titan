// From the repository root: node scripts/check_clang_bridge.mjs OUTPUT_DIRECTORY
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
const bridge = join(root, 'clang.o');
const cflags = ['-std=c11', '-Wall', '-Wextra', '-Werror', '-Isrc/bridge'];
console.log(`Clang/LLVM ${version}, Node ${process.version}`);
run('clang++', [...config('--cxxflags'), '-fexceptions', '-O1', '-c', 'src/bridge/clang.cpp', '-o', bridge]);
function client(name) {
  const out = join(root, name);
  run(driver, [...cflags, ...config('--cflags'), '-c', `spec/backend/${name}.c`, '-o', `${out}.o`]);
  run('clang++', [`${out}.o`, bridge, ...config('--ldflags'), '-lclang-cpp',
    ...config('--libs', '--system-libs'), `-Wl,-rpath,${config('--libdir')[0]}`, '-o', out]);
  return out;
}
const layout = client('clang_layout');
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
}
