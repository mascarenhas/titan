// Independent ABI 3 manifest, two Lua states and real JSPI stacks.
// From the checkout: node scripts/check_runtime_closures.mjs OUTPUT_DIR
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {assertSanitized, reactorToolchain, resolveNativeAssets, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR, CC = 'clang'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH, and pass an output directory');
const out = resolve(process.argv[2]);
const assets = resolveNativeAssets(sdk, LIBBT_DIR);
const reactor = reactorToolchain(sdk, wasi);
const sources = ['spec/compiler/runtime/closures.c', 'spec/compiler/runtime/collections.c',
  'titan-runtime/titan.c', 'titan-runtime/titan_path.c', 'titan-runtime/abi3_values.c'];
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections', '-Wall',
  '-Wextra', '-Werror', '-Wno-unused-function', '-Wno-unused-parameter'];
const native = ['-std=c99', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-Ititan-runtime',
  `-I${assets.luaInclude}`, `-I${assets.btDir}`];
const run = (cc, args) => execFileSync(cc, args, {stdio: 'inherit'});

for (const profile of ['native', 'browser', 'sanitize']) {
  const directory = join(out, profile);
  mkdirSync(directory, {recursive: true});
  if (profile === 'browser') {
    const objects = sources.map((source, index) => {
      const output = join(directory, `${index}.o`);
      run(reactor.cc, [...reactor.flags, ...common, '-c', source, '-o', output]);
      return output;
    });
    await runReactor(reactor, objects, join(directory, 'closures.wasm'));
  } else {
    const program = join(directory, 'closures');
    const flags = profile === 'native' ? ['-O2'] : ['-O1', '-g', '-fno-omit-frame-pointer',
      '-fsanitize=address,undefined', '-fno-sanitize-recover=all'];
    run(CC, [...native, ...common, ...flags, ...sources, '-Wl,--gc-sections', assets.libLua,
      assets.libBacktrace, '-lm', '-ldl', '-pthread', '-o', program]);
    if (profile === 'sanitize') assertSanitized(program);
    execFileSync(program, [], {stdio: 'inherit', env: {...process.env,
      ASAN_OPTIONS: 'detect_leaks=1', UBSAN_OPTIONS: 'halt_on_error=1'}});
  }
  console.log(`ABI 3: ${profile} passed`);
}
