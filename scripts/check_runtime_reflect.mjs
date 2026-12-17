// Build independent target-native providers and reflection consumers. The
// same archive-only extraction is tested with and without an arena claim.
// From the checkout: node scripts/check_runtime_reflect.mjs OUTPUT_DIR
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {assertSanitized, reactorToolchain, resolveNativeAssets, runReactor} from './runtime_reactor.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR,
  CC = 'clang', AR = 'llvm-ar', NM = 'llvm-nm'} = process.env;
assert.ok(sdk && wasi && process.argv[2], 'set TITAN_S0_PREFIX, WASI_SDK_PATH, and the output directory');
const out = resolve(process.argv[2]);
const assets = resolveNativeAssets(sdk, LIBBT_DIR);
const reactor = reactorToolchain(sdk, wasi);
const run = (tool, args) => execFileSync(tool, args, {stdio: 'inherit'});
const compiler = 'TTMD-COMPILER-ONLY-b7189d28';
const schema = 'ReflectionPhantomMarker_3ca47601';
const identify = (file, keepsCompiler, keepsSchema) => {
  const bytes = readFileSync(file);
  assert.equal(bytes.includes(compiler), keepsCompiler, `${file}: compiler-only marker`);
  assert.equal(bytes.includes(schema), keepsSchema, `${file}: native reflection marker`);
};
const common = ['-DTITAN_BUILD_ABI3', '-ffunction-sections', '-fdata-sections',
  '-Wall', '-Wextra', '-Werror', '-Wno-unused-function', '-Wno-unused-parameter'];
const trap = '-Wl,--wrap=luaL_loadbufferx';

for (const target of ['native', 'browser', 'lto', 'sanitize']) {
  const root = join(out, target);
  mkdirSync(root, {recursive: true});
  const wasm = target === 'browser';
  const cc = wasm ? reactor.cc : CC;
  const optimize = target === 'sanitize'
    ? ['-O1', '-g', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fno-omit-frame-pointer']
    : target === 'lto' ? ['-O2', '-flto=thin'] : ['-O2'];
  const flags = wasm ? reactor.flags : [...optimize, '-std=c99', '-D_GNU_SOURCE', '-DLUA_USE_LINUX',
    '-Ititan-runtime', `-I${assets.luaInclude}`, `-I${assets.btDir}`];
  const compile = (name, source, options = []) => {
    const object = join(root, `${name}.o`);
    run(cc, [...flags, ...common, ...options, '-c', source, '-o', object]);
    return object;
  };
  const runtime = ['titan', 'titan_path'].map(name => compile(name, `titan-runtime/${name}.c`));
  for (const closed of target === 'sanitize' ? [false] : [false, true]) {
    const name = closed ? 'closed' : 'reflect';
    const options = closed ? ['-DCLOSED'] : [];
    const object = compile(`${name}-provider`, 'spec/compiler/runtime/reflect_provider.c', options);
    const archive = join(root, `${name}.a`);
    run(wasm ? reactor.ar : AR, ['rcsD', archive, object]);
    // Bitcode strings need not be stored as literal bytes; the object and
    // archive witnesses live in both non-LTO builds, checked before linking.
    if (target !== 'lto') {
      identify(object, true, true);
      identify(archive, true, true);
    }
    const client = compile(`${name}-client`, 'spec/compiler/runtime/reflect.c', options);
    const program = join(root, wasm ? `${name}.wasm` : name);
    const inputs = [client, archive, ...runtime, trap];
    if (wasm) {
      await runReactor(reactor, inputs, program);
      identify(`${program}.in`, false, !closed);
    } else {
      // Keep the native Clang driver's LLVMgold plugin. The `ld.lld` found
      // beside `wasm-ld` in wasi-sdk supports only the Wasm code generator.
      run(cc, [...optimize, ...inputs, assets.libLua, '-lm', '-ldl', '-pthread',
        '-Wl,--gc-sections', '-o', program]);
      if (target === 'sanitize') assertSanitized(program, NM);
      execFileSync(program, [], {stdio: 'inherit', env: {...process.env,
        ASAN_OPTIONS: 'detect_leaks=1', UBSAN_OPTIONS: 'halt_on_error=1'}});
    }
    // ASan compiler instrumentation can retain extra globals by design.
    if (target !== 'sanitize') identify(program, false, !closed);
    if (target === 'native' || wasm) {
      const names = wasm
        ? Buffer.from(WebAssembly.Module.customSections(new WebAssembly.Module(readFileSync(program)), 'name')[0])
        : execFileSync(NM, ['--defined-only', program]);
      assert.equal(names.includes('titan_reflect_named'), !closed, `${program}: reader code`);
      assert.equal(names.includes('titan_generated_codec'), !closed, `${program}: codec reader`);
    }
    console.log(`${target}: ${name} passed`);
  }
}
