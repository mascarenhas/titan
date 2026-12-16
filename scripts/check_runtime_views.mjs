// Linux and Wasm ABI 3 fixture. Neither app links a compiler or stdlib provider.
// From the checkout root: node scripts/check_runtime_views.mjs <output-dir>
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {reactorToolchain, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace',
  CC = 'clang', AR = 'llvm-ar'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH, and the output directory');
const out = resolve(process.argv[2]);
const reactor = reactorToolchain(sdk, wasi);
const run = (tool, args) => execFileSync(tool, args, {stdio: 'inherit'});
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections',
  '-Wall', '-Wextra', '-Werror', '-Wno-unused-function', '-Wno-unused-parameter'];
const marker = 'TTMD-COMPILER-ONLY-5cc39d74d981';
const checkMarker = (path, retained) => assert.equal(readFileSync(path).includes(marker), retained, path);

for (const target of ['native', 'browser']) {
  const directory = join(out, target);
  mkdirSync(directory, {recursive: true});
  const wasm = target === 'browser';
  const flags = wasm ? reactor.flags : ['-O2', '-std=c99', '-fPIC', '-D_GNU_SOURCE', '-DLUA_USE_LINUX',
    '-Ititan-runtime', `-I${sdk}/src/lua-5.5.1`, `-I${LIBBT_DIR}`];
  const compile = (name, source) => {
    const object = join(directory, `${name}.o`);
    run(wasm ? reactor.cc : CC, [...flags, ...common, '-c', source, '-o', object]);
    return object;
  };
  const runtime = ['titan', 'titan_path'].map(name => compile(name, `titan-runtime/${name}.c`));
  const provider = compile('provider', 'spec/compiler/runtime/views_provider.c');
  const client = compile('client', 'spec/compiler/runtime/views.c');
  const archive = join(directory, 'fixture.a');
  run(wasm ? reactor.ar : AR, ['rcsD', archive, provider]);
  checkMarker(provider, true);
  checkMarker(archive, true);
  const program = join(directory, wasm ? 'views.wasm' : 'views');
  if (wasm) {
    await runReactor(reactor, [client, archive, ...runtime], program);
    checkMarker(`${program}.in`, false);
  } else {
    const libs = [...runtime, `${sdk}/lib/liblua.a`, `${sdk}/lib/libbacktrace.a`,
      '-lm', '-ldl', '-pthread', '-Wl,--gc-sections'];
    const dso = join(directory, 'fixture.so');
    run(CC, ['-shared', '-Wl,-Bsymbolic-functions', provider, ...libs, '-o', dso]);
    checkMarker(dso, true);
    const support = compile('support', 'titan-runtime/ltitanlib.c');
    run(CC, [client, support, archive, ...libs, '-o', program]);
    run(program, [directory]);
  }
  checkMarker(program, false);
  console.log(`${target}: compiler marker retained in provider, absent from final program`);
}
