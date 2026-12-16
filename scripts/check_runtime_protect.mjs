// From the checkout root: node scripts/check_runtime_protect.mjs <output-dir>
// TITAN_S0_PREFIX supplies the pinned Lua artifacts; LIBBT_DIR supplies backtrace.h.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import instantiate from '../titan-runtime/browser/titan-wasm-factory.mjs';

const {TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace',
  WASM_OPT = 'wasm-opt', CC = 'clang'} = process.env;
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
const cc = join(wasi, 'bin/clang');
const browser = join(sdk, 'lib/browser');
const record = readFileSync(join(browser, 'liblua-config.txt'), 'utf8');
assert.match(record, /^sjlj=wasm-exnref$/m);
const defines = record.match(/^lua_defines=(.*)$/m)[1].split(' ');
const exceptions = ['-mexception-handling', '-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh=false'];
const ir = (compiler, target, flags) => {
  const object = join(out, `${target}.o`);
  run(compiler, ['-O2', '-Wno-override-module', ...flags, '-c', `${fixture}.ll`, '-o', object]);
  return object;
};
run(CC, [...common, '-D_GNU_SOURCE', '-DLUA_USE_LINUX', `-I${sdk}/src/lua-5.5.1`, `-I${LIBBT_DIR}`,
  ...sources, ir(CC, 'native', []), `${sdk}/lib/liblua.a`, `${sdk}/lib/libbacktrace.a`,
  '-lm', '-ldl', '-pthread', '-o', native]);
run(native, []);
// Link without an optimization level: otherwise Clang runs a first wasm-opt
// that strips the names needed by Binaryen's explicit stack-check pass.
const objects = sources.map((source, i) => {
  const object = join(out, `runtime-${i}.o`);
  run(cc, ['-std=c99', '-O2', '-Ititan-runtime', '-gdwarf-4', '-gline-tables-only',
    ...defines, ...exceptions, '-DTITAN_TARGET_BROWSER=1', '-DTITAN_COROUTINE_STACK_SIZE=262144',
    `-I${browser}/include`, '-c', source, '-o', object]);
  return object;
});
run(cc, [...objects, ir(cc, 'browser', exceptions), `${browser}/liblua.a`,
  '-mexec-model=reactor', '-Wl,--stack-first,-z,stack-size=262144,--export-table',
  '-Wl,--export=__stack_pointer,--export=__stack_low,--export=__stack_high,--export=malloc,--export=free',
  '-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks', '-o', `${wasm}.in`]);
run(WASM_OPT, [`${wasm}.in`, '-o', wasm, '-O2', '--debuginfo', '--stack-check', '--enable-exception-handling',
  '--enable-multivalue', '--enable-bulk-memory', '--enable-mutable-globals', '--enable-sign-ext',
  '--enable-nontrapping-float-to-int', '--enable-reference-types']);

// Use the production JSPI continuation manager, stack checks and WASI imports.
const bridge = {
  image: {wasm}, options: {env: [], locateFile: name => name, traceBytes: null},
  userImports() { return Object.create(null); },
  output(fd, ptr, size) { (fd === 1 ? process.stdout : process.stderr).write(context.readBytes(ptr, size)); },
  scheduleSafePoint() { assert.ok(this.backend.safe()); },
  poison(cause) { throw cause; }, abortEngine(cause) { throw cause; },
};
const context = await instantiate(bridge);
context.exports._initialize();
assert.equal(await context.exports.titan_browser_entry(1n), 0);
assert.equal(bridge.backend.hasParkedContexts(), false);
