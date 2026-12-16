// Runtime fixtures use the production JSPI and stack switching path, not a
// standalone WASI host with different suspension or stack semantics.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import instantiate from '../titan-runtime/browser/titan-wasm-factory.mjs';

export function reactorToolchain(sdk, wasi) {
  const browser = join(sdk, 'lib/browser');
  const record = readFileSync(join(browser, 'liblua-config.txt'), 'utf8');
  assert.match(record, /^sjlj=wasm-exnref$/m);
  const defines = record.match(/^lua_defines=(.*)$/m)[1].split(' ');
  const exceptions = ['-mexception-handling', '-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh=false'];
  return {
    cc: join(wasi, 'bin/clang'), ar: join(wasi, 'bin/llvm-ar'), browser, exceptions,
    flags: ['-std=c99', '-O2', '-Ititan-runtime', '-gdwarf-4', '-gline-tables-only',
      ...defines, ...exceptions, '-DTITAN_TARGET_BROWSER=1', '-DTITAN_COROUTINE_STACK_SIZE=262144',
      `-I${browser}/include`],
  };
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
