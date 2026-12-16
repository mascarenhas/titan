// Real Lua 5.5.1 and LLVM frames: a separately mapped native provider or a
// second reactor object. The executable and callbacks run on three stacks.
// From the checkout: node scripts/check_runtime_coro.mjs OUTPUT_DIR
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {reactorToolchain, reactorTrace, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace', CC = 'clang'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH and pass an output directory');
const out = resolve(process.argv[2]);
const reactor = reactorToolchain(sdk, wasi);
const root = 'spec/compiler/runtime';
const sources = [`${root}/coro.c`, `${root}/coro_host.ll`, 'titan-runtime/titan.c',
  'titan-runtime/titan_path.c', 'titan-runtime/minicoro.c'];
const provider = `${root}/coro_provider.ll`;
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections', '-Wall', '-Wextra',
  '-Werror', '-Wno-override-module', '-Wno-unused-function', '-Wno-unused-parameter'];
const native = ['-std=c99', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-Ititan-runtime', '-g', '-gdwarf-4',
  `-I${sdk}/src/lua-5.5.1`, `-I${LIBBT_DIR}`];
const run = (cc, args) => execFileSync(cc, args, {stdio: 'inherit'});

for (const profile of ['native', 'browser', 'sanitize']) {
  const directory = join(out, profile);
  mkdirSync(directory, {recursive: true});
  if (profile === 'browser') {
    const objects = [...sources, provider].map((source, index) => {
      const output = join(directory, `${index}.o`);
      const flags = source.endsWith('.ll') ? ['-O2', ...reactor.exceptions] : reactor.flags;
      run(reactor.cc, [...flags, ...common, '-c', source, '-o', output]);
      return output;
    });
    await runReactor(reactor, objects, join(directory, 'coro.wasm'), bytes => reactorTrace(sdk, bytes));
  } else {
    const program = join(directory, 'coro');
    const dso = join(directory, 'provider.so');
    const flags = profile === 'native' ? ['-O2'] : ['-O1', '-fno-omit-frame-pointer',
      '-fsanitize=address,undefined', '-fno-sanitize-recover=all'];
    run(CC, [...common, ...flags, '-shared', '-fPIC', provider, '-o', dso]);
    run(CC, [...native, ...common, ...flags, ...sources, '-Wl,--gc-sections',
      '-Wl,--export-dynamic-symbol=coro_through,--export-dynamic-symbol=coro_raise',
      `${sdk}/lib/liblua.a`, `${sdk}/lib/libbacktrace.a`, '-lm', '-ldl', '-pthread', '-o', program]);
    execFileSync(program, [dso], {stdio: 'inherit', env: {...process.env,
      ASAN_OPTIONS: 'detect_leaks=1', UBSAN_OPTIONS: 'halt_on_error=1'}});
  }
  console.log(`ABI 3 tagged stacks: ${profile} passed`);
}
