// Both ELF linkers must expose the host Lua C API to the installed lock
// module while discarding compiler metadata and keeping private internals out.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openCompiler, openSeed } from './compiler_seed.mjs';

const [out, bin, worker, query, base, pack, seed, bundle, manifest, digest] = process.argv.slice(2);
assert(digest, 'usage: check_compiler_host.mjs OUT DRIVER LLVM_WORKER QUERY NATIVE_BASE LINUX_PACK S1_IMAGE BUNDLE MANIFEST LOCK');
const s1 = await openSeed(resolve(seed), resolve(worker));
const ordinary = await openCompiler(bundle, manifest, digest, resolve(worker));
const clang = join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim(), 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const env = { ...process.env, TITAN_LLVM_WORKER: resolve(worker), TITAN_CLANG_WORKER: resolve(query), TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources, TITAN_SYSTEM_INCLUDES: '/usr/include' };
const root = resolve(base), support = join(root, 'lib/lua/5.5/titan.so');
const symbols = (path, select) => new Set(execFileSync('llvm-nm', ['-D', select, '--format=posix', path], { encoding: 'utf8' })
  .trim().split('\n').map(row => row.split(' ')[0]));
const needed = [...symbols(support, '--undefined-only')].filter(name => /^lua(L)?_/.test(name));
assert(needed.includes('luaL_checklstring') && needed.includes('lua_settop'));
function check(file, cwd) {
  const exported = symbols(file, '--defined-only');
  for (const name of needed) assert(exported.has(name), `missing support API ${name}`);
  for (const name of exported) assert.doesNotMatch(name, /^(?:titan_|lua[A-KM-Z]_)/);
  const sections = execFileSync('llvm-readobj', ['--sections', file], { encoding: 'utf8' });
  assert.doesNotMatch(sections, /Name: \.titan\.(meta|source)\b/);
  execFileSync(file, [], { cwd, stdio: 'inherit', env: { LD_BIND_NOW: '1', TITAN_ROOT: root,
    LUA_PATH_5_5: '', LUA_CPATH_5_5: join(dirname(support), '?.so'), TITAN_PATH_0_7: 'isolated',
    LOCKFILE: join(cwd, 'release.lock') } });
}

const probe = `#include <lauxlib.h>
#include <stdio.h>
static inline int check_support(lua_State *L) {
  int status = luaL_dostring(L, "local t=require('titan'); assert(t._compiler_root()==os.getenv('TITAN_ROOT'));"
    "local path=os.getenv('LOCKFILE'); local a <close> = assert(t._output_lock_open(path));"
    "assert(a:linked(path) and a:try()); local b <close> = assert(t._output_lock_open(path));"
    "assert(b:identity()==a:identity() and b:try()==false); a:close(); assert(b:try())");
  if (status) fprintf(stderr, "%s\\n", lua_tostring(L, -1));
  return status;
}
`;
const app = `foreign import "native.h"
local a=import "a.part"
local b=import "b.part"
function main(_: {string}):integer
  if a.read() ~= 19 or b.read() ~= 23 then return 1 end
  return ffi.check_support(L) as integer
end`;
mkdirSync(out, { recursive: true });
let first;
for (const [label, run] of [['seed', s1], ['ordinary', ordinary]]) {
  const cwd = mkdtempSync(join(resolve(out), `${label} host `));
  const src = join(cwd, 'src'), inputs = new Map([[join(src, 'app.titan'), app]]);
  for (const [name, number] of [['a', 19], ['b', 23]]) {
    const dir = join(src, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'native.h'), `static inline int selected(void) { return ${number}; }\n`);
    inputs.set(join(dir, 'part.titan'), 'foreign import "native.h" function read():integer return ffi.selected() as integer end');
  }
  writeFileSync(join(src, 'native.h'), probe);
  for (const [file, text] of inputs) writeFileSync(file, text);
  const args = ['--no-source-records', '--static', '-t', 'src', 'app'];
  const native = spawnSync(resolve(bin), ['--target-pack', resolve(pack), '-o', 'out', '--exe', 'out/check', ...args],
    { cwd, env, encoding: 'utf8' });
  if (native.error) throw native.error;
  assert.equal(native.status, 0, native.stderr);
  const executable = join(cwd, 'out/check');
  check(executable, cwd);
  const job = { cwd, pack, inputs, clang, query: resolve(query), resources, systemIncludes: ['/usr/include'],
    args: ['--exe', '/out/check', ...args] };
  const product = await run(job);
  const other = join(cwd, 'guest');
  writeFileSync(other, product.get('/out/check'), { mode: 0o755 });
  check(other, cwd);
  assert(readFileSync(executable).equals(product.get('/out/check')), 'ELF differs between host paths');
  for (const name of ['app.o', 'a/part.o', 'b/part.o']) {
    const object = product.get(`/out/${name}`);
    assert(object.equals(readFileSync(join(cwd, 'out', name))));
    assert(!object.includes(Buffer.from(cwd)), `physical source root leaked into ${name}`);
    if (first) assert(first.get(`/out/${name}`).equals(object), `relocated object changed: ${name}`);
  }
  first = product;
  console.log(`${label}: ${needed.length} host Lua imports resolved, root + exclusive locks, distinct native.h owners, ELF parity`);
}
