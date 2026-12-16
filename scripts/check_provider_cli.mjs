// Exercise ordinary and installed-tree policies on real artifacts produced
// by the compiler. The inspecting process has no LLVM/Clang service or PATH.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [, , out, executable, linux, browser, sourceProducts] = process.argv;
assert(out && executable && linux && browser && sourceProducts,
  'usage: check_provider_cli.mjs OUT DRIVER LINUX_PACK WASM_PACK CACHE_PRODUCTS');
const command = resolve(executable);
const checkout = resolve(sourceProducts);
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(resolve(out), 'provider check '));
const dummy = join(root, 'no-tools');
const host = process.env.TITAN_ROOT;
assert(host, 'run under the SDK that compiled the driver');
const env = {
  PATH: dummy, TITAN_ROOT: root, TITAN_PATH_0_6: join(host, 'lib/titan/0.6'),
  TITAN_LLVM_WORKER: dummy, TITAN_CLANG_WORKER: dummy, TITAN_CLANG: dummy,
};
const call = (expected, ...args) => {
  const child = spawnSync(command, ['--check-provider', ...args], { cwd: root, env, encoding: 'utf8' });
  if (child.error) throw child.error;
  assert.equal(child.status, expected, `${args}: ${child.stderr}`);
  assert.equal(child.stdout, '');
  if (expected !== 0) assert(child.stderr.length > 0, 'missing validation failure diagnostic');
  return child.stderr;
};
const install = (label, pack, prefix) => {
  const matches = readdirSync(checkout).filter(file => file.startsWith(`${label}-`));
  assert.equal(matches.length, 1, `expected one clean ${label} check_compiler_cache.mjs root`);
  const original = join(checkout, matches[0]);
  const dir = join(root, 'lib', prefix, '0.7');
  mkdirSync(join(dir, 'pkg'), { recursive: true });
  copyFileSync(join(pack, 'target.tpk'), join(dir, 'target.tpk'));
  const path = join(dir, 'pkg', 'api');
  for (const suffix of label === 'linux' ? ['.a', '.so'] : ['.a']) {
    copyFileSync(join(original, 'library/pkg/api' + suffix), path + suffix);
  }
  return { dir, original, archive: path + '.a', shared: path + '.so' };
};
const native = install('linux', linux, 'titan');
const wasm = install('browser', browser, 'titan-browser');
const unrelated = join(root, '-renamed.a');
copyFileSync(native.archive, unrelated);
const stale = join(root, 'wrong-pair', 'pkg/api.a');
mkdirSync(dirname(stale), { recursive: true });
copyFileSync(join(native.original, 'clean-first/pkg/api.a'), stale);
copyFileSync(native.shared, stale.slice(0, -1) + 'so');
const support = join(root, 'support.o');
execFileSync('clang', ['-c', '-x', 'c', '-', '-o', support], { input: 'int ordinary_support(void) { return 1; }\n' });
const corrupt = readFileSync(native.archive);
const at = corrupt.indexOf(Buffer.from('TTMD\x01\x02\x03\0', 'binary'));
assert(at >= 0);
corrupt[at + 16] ^= 1;
const damaged = join(root, 'damaged.a');
writeFileSync(damaged, corrupt);
const before = readdirSync(root, { recursive: true }).sort();
// `pkg.helper` is outside the stem `pkg.api` but is an authored dependency.
const receipt = call(0, '-v', '--provider-root', native.dir, native.archive, native.shared);
assert.deepEqual(receipt.trim().split('\n').sort(), ['checked pkg.api', 'checked pkg.helper']);
assert.equal(call(0, '-T', 'browser', '--provider-root', wasm.dir, wasm.archive), '');
assert.equal(call(0, '--target-pack', resolve(linux), '--', '-renamed.a'), '');
assert.equal(call(0, '--support-only', support), '');
call(1, support);
call(1, '--support-only', native.archive);
call(1, '--provider-root', root, unrelated);
call(1, '--provider-root', native.dir, unrelated);
call(1, '--target-pack', resolve(browser), native.archive);
call(1, damaged);
call(1, stale, stale.slice(0, -1) + 'so');
call(1, native.archive, unrelated);
call(1, join(native.original, 'library/pkg/api.o'));
call(1, join(root, 'missing.a'));
call(2, '--provider-root', root, '--support-only', native.archive);
call(2, '--incremental', native.archive);
call(2, '-o', 'unwanted', native.archive);
call(2);
assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
console.log('PASS: no-tool provider inspection, public pairs, checked prefixes, support and failure paths');
