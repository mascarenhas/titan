// From the repository root: node scripts/check_outlined_trace.mjs OUTPUT_DIR
// The real errorhandler sees the LLVM frames under the live Lua jump target.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {reactorToolchain, reactorTrace, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace', CC = 'clang'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH and the output directory');
const reactor = reactorToolchain(sdk, wasi);
const root = resolve(process.argv[2]);
const fixture = 'spec/compiler/runtime/outlined_trace';
const run = (cc, args) => execFileSync(cc, args, {stdio: 'inherit'});
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections',
  '-Werror=implicit-function-declaration', '-Wno-override-module'];

for (const profile of ['-O0', '-O2']) {
  const out = join(root, profile.slice(1));
  mkdirSync(out, {recursive: true});
  const native = join(out, 'trace');
  run(CC, [...common, profile, '-g', '-gdwarf-4', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-Ititan-runtime',
    `-I${sdk}/src/lua-5.5.1`, `-I${LIBBT_DIR}`, `${fixture}.c`, `${fixture}.ll`,
    'titan-runtime/titan.c', 'titan-runtime/minicoro.c', `${sdk}/lib/liblua.a`, `${sdk}/lib/libbacktrace.a`,
    '-Wl,--gc-sections', '-lm', '-ldl', '-pthread', '-o', native]);
  run(native, []);

  const runtime = ['titan-runtime/titan.c', 'titan-runtime/minicoro.c'].map((source, i) => {
    const obj = join(out, `runtime-${i}.o`);
    run(reactor.cc, [...reactor.flags, ...common, profile, '-c', source, '-o', obj]);
    return obj;
  });
  const ir = join(out, 'body.o');
  run(reactor.cc, [...common, profile, ...reactor.exceptions, '-c', `${fixture}.ll`, '-o', ir]);
  for (const locations of [true, false]) {
    const name = locations ? 'trace' : 'names';
    const host = join(out, `${name}.o`);
    run(reactor.cc, [...reactor.flags, ...common, profile, ...(!locations ? ['-DNAME_ONLY'] : []),
      '-c', `${fixture}.c`, '-o', host]);
    await runReactor(reactor, [host, ir, ...runtime], join(out, `${name}.wasm`),
      bytes => reactorTrace(sdk, bytes, locations));
  }
  console.log(`${profile}: native, Wasm DWARF and Wasm names-only passed`);
}
