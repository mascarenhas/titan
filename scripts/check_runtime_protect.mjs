// From the checkout root: node scripts/check_runtime_protect.mjs <output-dir>
// TITAN_S0_PREFIX supplies the pinned Lua artifacts; LIBBT_DIR supplies backtrace.h.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {reactorToolchain, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace',
  CC = 'clang'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH, and the output directory');
const out = resolve(process.argv[2]);
mkdirSync(out, {recursive: true});
const fixture = 'spec/compiler/runtime/protect';
const run = (tool, args) => execFileSync(tool, args, {stdio: 'inherit'});
const common = ['-std=c99', '-O2', '-g', '-Ititan-runtime', '-ffunction-sections', '-fdata-sections',
  '-Werror=implicit-function-declaration', '-Wl,--gc-sections'];
const sources = [`${fixture}.c`, 'titan-runtime/titan.c', 'titan-runtime/minicoro.c'];
const native = join(out, 'protect');
const wasm = `${native}.wasm`;
const reactor = reactorToolchain(sdk, wasi);
const ir = (compiler, target, flags) => {
  const object = join(out, `${target}.o`);
  run(compiler, ['-O2', '-Wno-override-module', ...flags, '-c', `${fixture}.ll`, '-o', object]);
  return object;
};
run(CC, [...common, '-D_GNU_SOURCE', '-DLUA_USE_LINUX', `-I${sdk}/src/lua-5.5.1`, `-I${LIBBT_DIR}`,
  ...sources, ir(CC, 'native', []), `${sdk}/lib/liblua.a`, `${sdk}/lib/libbacktrace.a`,
  '-lm', '-ldl', '-pthread', '-o', native]);
run(native, []);
const objects = sources.map((source, i) => {
  const object = join(out, `runtime-${i}.o`);
  run(reactor.cc, [...reactor.flags, '-c', source, '-o', object]);
  return object;
});
objects.push(ir(reactor.cc, 'browser', reactor.exceptions));
await runReactor(reactor, objects, wasm);
