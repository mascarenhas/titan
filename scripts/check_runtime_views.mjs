// Linux and Wasm ABI 3 fixture. Neither app links a compiler or stdlib provider.
// From the checkout root: node scripts/check_runtime_views.mjs <output-dir>
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {assertSanitized, reactorToolchain, resolveNativeAssets, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR,
  CC = 'clang', AR = 'llvm-ar'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH, and the output directory');
const out = resolve(process.argv[2]);
const assets = resolveNativeAssets(sdk, LIBBT_DIR);
const reactor = reactorToolchain(sdk, wasi);
const run = (tool, args, env) => execFileSync(tool, args, {stdio: 'inherit', ...(env && {env})});
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections',
  '-Wall', '-Wextra', '-Werror', '-Wno-unused-function', '-Wno-unused-parameter'];
const marker = 'TTMD-COMPILER-ONLY-5cc39d74d981';
const checkMarker = (path, retained) => assert.equal(readFileSync(path).includes(marker), retained, path);

for (const target of ['native', 'browser', 'sanitize']) {
  const directory = join(out, target);
  mkdirSync(directory, {recursive: true});
  const wasm = target === 'browser';
  const sanitize = target === 'sanitize';
  const optFlags = sanitize
    ? ['-O1', '-g', '-fno-omit-frame-pointer', '-fsanitize=address,undefined', '-fno-sanitize-recover=all']
    : ['-O2'];
  const flags = wasm ? reactor.flags : [...optFlags, '-std=c99', '-fPIC', '-D_GNU_SOURCE', '-DLUA_USE_LINUX',
    '-Ititan-runtime', `-I${assets.luaInclude}`, `-I${assets.btDir}`];
  const compile = (name, source) => {
    const object = join(directory, `${name}.o`);
    run(wasm ? reactor.cc : CC, [...flags, ...common, '-c', source, '-o', object]);
    return object;
  };
  const runtime = ['titan', 'titan_path', 'abi3_values'].map(name => compile(name, `titan-runtime/${name}.c`));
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
    const libs = [...runtime, assets.libLua, assets.libBacktrace,
      '-lm', '-ldl', '-pthread', '-Wl,--gc-sections'];
    const linkOpt = sanitize ? optFlags : [];
    const dso = join(directory, 'fixture.so');
    run(CC, [...linkOpt, '-shared', '-Wl,-Bsymbolic-functions', provider, ...libs, '-o', dso]);
    checkMarker(dso, true);
    const sameCombinedObj = join(directory, 'same_combined.o');
    run(CC, [...flags, ...common, '-DWITH_CO_LINKED_PROVIDER', '-c',
      'spec/compiler/runtime/views_same_image.c', '-o', sameCombinedObj]);
    const sameExternalObj = compile('same_external', 'spec/compiler/runtime/views_same_image.c');
    run(CC, [...linkOpt, '-shared', '-Wl,-Bsymbolic-functions', sameCombinedObj, provider, ...libs,
      '-o', join(directory, 'combined.so')]);
    run(CC, [...linkOpt, '-shared', '-Wl,-Bsymbolic-functions', sameExternalObj, ...libs,
      '-o', join(directory, 'external_only.so')]);
    run(CC, [...linkOpt, '-shared', '-Wl,-Bsymbolic-functions', sameExternalObj, dso, '-Wl,-rpath,$ORIGIN',
      ...libs, '-o', join(directory, 'linked_sibling.so')]);
    const fakeDir = join(directory, 'fake-path', 'fixture');
    mkdirSync(fakeDir, {recursive: true});
    writeFileSync(join(fakeDir, 'views.so'), 'not-a-valid-elf-dso');
    const realDir = join(directory, 'real-path', 'fixture');
    mkdirSync(realDir, {recursive: true});
    writeFileSync(join(realDir, 'views.so'), readFileSync(dso));
    mkdirSync(join(directory, 'empty-path'), {recursive: true});
    const support = compile('support', 'titan-runtime/ltitanlib.c');
    run(CC, [...linkOpt, client, support, archive, ...libs, '-o', program]);
    if (sanitize) assertSanitized(program);
    run(program, [directory], sanitize ? {
      ...process.env,
      ASAN_OPTIONS: 'detect_odr_violation=0:detect_leaks=0',
      UBSAN_OPTIONS: 'halt_on_error=1',
    } : undefined);
  }
  if (!sanitize) checkMarker(program, false);
  console.log(`${target}: compiler marker retained in provider, absent from final program`);
}
