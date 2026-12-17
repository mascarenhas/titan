// Runtime fixtures use the production JSPI and stack switching path, not a
// standalone WASI host with different suspension or stack semantics.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import instantiate from '../titan-runtime/browser/titan-wasm-factory.mjs';

export function resolveNativeAssets(sdk, explicitBtDir) {
  const sealed = join(sdk, 'lib/titan/0.7');
  const luaInclude = existsSync(join(sealed, 'include/lua/lua.h'))
    ? join(sealed, 'include/lua') : join(sdk, 'src/lua-5.5.1');
  const libLua = existsSync(join(sealed, 'lib/liblua.a'))
    ? join(sealed, 'lib/liblua.a') : join(sdk, 'lib/liblua.a');
  const libBacktrace = existsSync(join(sealed, 'lib/libbacktrace.a'))
    ? join(sealed, 'lib/libbacktrace.a') : join(sdk, 'lib/libbacktrace.a');
  const btDir = explicitBtDir || (existsSync(join(sealed, 'include/deps/backtrace.h'))
    ? join(sealed, 'include/deps') : 'libbacktrace');
  return {luaInclude, libLua, libBacktrace, btDir};
}

export function assertSanitized(binary, nm = process.env.NM || 'llvm-nm') {
  const syms = execFileSync(nm, ['--defined-only', binary], {encoding: 'utf8', maxBuffer: 64 << 20});
  assert.match(syms, /\b__asan_init\b/, `${binary}: missing ASan instrumentation (__asan_init)`);
}

export function reactorToolchain(sdk, wasi) {
  const legacy = join(sdk, 'lib/browser');
  const sealed = join(sdk, 'lib/titan-browser/0.7');
  const useSealed = !existsSync(join(legacy, 'liblua-config.txt')) && existsSync(join(sealed, 'lib/liblua.a'));
  const browser = useSealed ? join(sealed, 'lib') : legacy;
  const includeDir = useSealed ? join(sealed, 'include/lua') : join(legacy, 'include');
  const defines = useSealed
    ? ['-DLUA_USE_BROWSER', '-DLUAI_MAXCCALLS=100', '-DLUA_USE_OFF_T', '-Dl_signalT=int']
    : (() => {
        const record = readFileSync(join(legacy, 'liblua-config.txt'), 'utf8');
        assert.match(record, /^sjlj=wasm-exnref$/m);
        return record.match(/^lua_defines=(.*)$/m)[1].split(' ');
      })();
  const exceptions = ['-mexception-handling', '-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh=false'];
  return {
    cc: join(wasi, 'bin/clang'), ar: join(wasi, 'bin/llvm-ar'), browser, exceptions,
    flags: ['-std=c99', '-O2', '-Ititan-runtime', '-gdwarf-4', '-gline-tables-only',
      ...defines, ...exceptions, '-DTITAN_TARGET_BROWSER=1', '-DTITAN_COROUTINE_STACK_SIZE=262144',
      `-I${includeDir}`],
  };
}

// Use the independent 0.6 reference writer over final linked code. A table
// without DWARF exercises the function-index fallback used by JSC.
export function reactorTrace(sdk, wasm, locations = true) {
  return execFileSync(join(sdk, 'bin/lua'), ['-E', '-e', `
    local trace = require('titan-compiler.browsertrace')
    local wasm = io.read('a')
    local map = '{"version":3,"sources":[],"names":[],"mappings":""}'
    if ${locations} then
      local stripped
      stripped, map = assert(trace.dwarf_map(wasm, 'reactor.wasm.map'))
    end
    local _, bytes = assert(trace.rewrite(wasm, map, string.rep('a', 64)))
    io.write(bytes)
  `], {input: wasm, maxBuffer: 16 << 20});
}

export async function runReactor({cc, browser}, objects, wasm, traceTable) {
  // An optimization level on the Clang link would run a first wasm-opt that
  // strips the names needed by the explicit stack-check pass.
  execFileSync(cc, [...objects, `${browser}/liblua.a`, '-mexec-model=reactor',
    '-Wl,--gc-sections,--stack-first,-z,stack-size=262144,--export-table',
    '-Wl,--export=__stack_pointer,--export=__stack_low,--export=__stack_high,--export=malloc,--export=free',
    '-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks', '-o', `${wasm}.in`],
  {stdio: 'inherit'});
  execFileSync(process.env.WASM_OPT || 'wasm-opt', [`${wasm}.in`, '-o', wasm, '-O2', '--debuginfo',
    '--stack-check', '--enable-exception-handling', '--enable-multivalue', '--enable-bulk-memory',
    '--enable-mutable-globals', '--enable-sign-ext', '--enable-nontrapping-float-to-int',
    '--enable-reference-types'], {stdio: 'inherit'});
  const bridge = {
    image: {wasm}, options: {env: [], locateFile: name => name,
      traceBytes: traceTable ? traceTable(readFileSync(wasm)) : null, requireTrace: Boolean(traceTable)},
    userImports() { return Object.create(null); },
    output(fd, ptr, size) { (fd === 1 ? process.stdout : process.stderr).write(context.readBytes(ptr, size)); },
    scheduleSafePoint() { assert.ok(this.backend.safe()); },
    poison(cause) { throw cause; }, abortEngine(cause) { throw cause; },
  };
  const context = await instantiate(bridge);
  if (traceTable) assert.equal(context.trace.state, 'ready');
  context.exports._initialize();
  assert.equal(await context.exports.titan_browser_entry(1n), 0);
  assert.equal(bridge.backend.hasParkedContexts(), false);
}
