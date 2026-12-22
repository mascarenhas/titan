// node scripts/check_runtime_base.mjs OUT DISTFILES LINUX_DIR BROWSER_DIR
// Run against two completed abi3_base builds, without a compiler, SDK or Git.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {WASI} from 'node:wasi';
import {checkSqliteService, createAbi3Base} from './abi3_base.mjs';
import {reactorToolchain, runReactor} from './runtime_reactor.mjs';

const [, , output, input, linux, browser] = process.argv;
assert(browser, 'pass OUT DISTFILES LINUX_DIR BROWSER_DIR');
mkdirSync(output, {recursive: true});
const work = mkdtempSync(join(resolve(output), 'base proof-'));
const hash = bytes => createHash('sha256').update(bytes).digest();
const run = (tool, args, options) => execFileSync(tool, args, {encoding: 'utf8', ...options});

// Decode TPS independently. Verify both the exact object set and its order,
// including every libuv member, before linking what the provider will see.
function inspect(root, wasm) {
  const base = resolve(root, 'base'), pack = resolve(root, 'pack'), support = resolve(root, 'support');
  const tpk = readFileSync(join(pack, 'target.tpk'));
  const plan = readFileSync(join(support, 'provider.tps'));
  assert.equal(tpk.toString('latin1', 0, 4), 'TPK\x01');
  assert.equal(plan.toString('latin1', 0, 4), 'TPS\x01');
  assert(plan.subarray(4, 36).equals(tpk.subarray(36, 68)), 'wrong base build key');
  assert(hash(plan.subarray(0, -32)).equals(plan.subarray(-32)), 'damaged support plan');
  const owners = ['peg', 'uv', 'http', 'sqlite3'];
  const counts = wasm ? [5] : [5, 35, 3, 1];
  const objects = [];
  for (const [index, count] of counts.entries()) {
    for (let i = 0; i < count; i++) {
      const at = 40 + objects.length * 33;
      assert.equal(plan[at], index + 1);
      const file = join(support, `support.titan.${owners[index]}.${objects.length + 1}.o`);
      const bytes = readFileSync(file);
      assert(hash(bytes).equals(plan.subarray(at + 1, at + 33)), file);
      assert.equal(bytes.toString('latin1', 0, 4), wasm ? '\0asm' : '\x7fELF', file);
      objects.push(file);
    }
  }
  assert.equal(plan.readUInt32LE(36), objects.length);
  assert.equal(plan.length, 72 + objects.length * 33);
  assert.equal(readdirSync(support).length, objects.length + 1);
  assert(readFileSync(join(pack, 'lib/liblua.a')).equals(readFileSync(join(base, wasm ? 'lib/browser/liblua.a' : 'lib/liblua.a'))));
  return {base, pack, objects};
}

// Exercise the payload as an actual C consumer, never linking a system
// libuv/SQLite/PEG. The failed-spawn loop catches the Unix queue-removal bug:
// a handle installed before the failed process closes must remain walkable.
const client = String.raw`
#include <assert.h>
#include <stdint.h>
#include <string.h>
#include <lua.h>
#include <lauxlib.h>
#include <lualib.h>
#include <titan_lpeglabel.h>
static lua_State *peg(void) {
  lua_State *L = luaL_newstate();
  assert(L && LUA_VERSION_RELEASE_NUM == 50501);
  luaL_openlibs(L);
  luaL_requiref(L, "peg", titan_lpeglabel_open, 1);
  assert(!luaL_dostring(L, "return peg.match(peg.P('abc'), 'abcd')"));
  assert(lua_tointeger(L, -1) == 4);
  lua_settop(L, 0);
  return L;
}
#ifdef __wasm__
__attribute__((export_name("titan_browser_trace_identity")))
const char *identity(void) { return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; }
__attribute__((export_name("titan_browser_entry")))
int entry(uint64_t id) { assert(id == 1); lua_close(peg()); return 0; }
#else
#include <backtrace.h>
#include <llhttp.h>
#include <sqlite3.h>
#include <uv.h>
#include <titan.h>
static void seen(uv_handle_t *handle, void *data) { if (handle->type == UV_TIMER) ++*(int *)data; }
static int frame(void *data, uintptr_t pc, const char *file, int line, const char *name) {
  if (file && line && name && !strcmp(name, "main")) *(int *)data = 1;
  return 0;
}
static void failure(void *data, const char *message, int code) { fprintf(stderr, "%s\n", message); abort(); }
int main(int argc, char **argv) {
  assert(argc == 3);
  lua_State *L = peg();
  lua_pushstring(L, argv[1]); lua_setglobal(L, "cpath");
  lua_pushstring(L, argv[2]); lua_setglobal(L, "lockfile");
  assert(!luaL_dostring(L, "package.path=''; package.cpath=cpath; local t=require('titan'); "
    "local a <close> = assert(t._output_lock_open(lockfile)); assert(a:try()); "
    "local b <close> = assert(t._output_lock_open(lockfile)); assert(b:try() == false); "
    "assert(not pcall(require, 'uninstalled_probe'))"));
  assert(lua_getfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY) == LUA_TSTRING);
  assert(!strcmp(lua_tostring(L, -1), "abi3-only"));
  lua_close(L);
  uv_loop_t loop; uv_process_t process; uv_timer_t timer; int count = 0;
  uv_stdio_container_t bad = {.flags = UV_INHERIT_FD, .data.fd = -1};
  uv_process_options_t opts = {.file = "absent", .stdio_count = 1, .stdio = &bad};
  assert(!uv_loop_init(&loop));
  assert(uv_spawn(&loop, &process, &opts) == UV_EINVAL);
  uv_close((uv_handle_t *)&process, NULL);
  assert(!uv_timer_init(&loop, &timer));
  uv_run(&loop, UV_RUN_DEFAULT);
  uv_walk(&loop, seen, &count); assert(count == 1);
  uv_close((uv_handle_t *)&timer, NULL); uv_run(&loop, UV_RUN_DEFAULT); assert(!uv_loop_close(&loop));
  llhttp_t parser; llhttp_settings_t settings; llhttp_settings_init(&settings);
  llhttp_init(&parser, HTTP_REQUEST, &settings);
  const char request[] = "GET / HTTP/1.0\r\n\r\n";
  assert(llhttp_execute(&parser, request, sizeof(request) - 1) == HPE_OK && parser.method == HTTP_GET);
  sqlite3 *db; assert(sqlite3_threadsafe() == 1 && sqlite3_open(":memory:", &db) == SQLITE_OK);
  assert(sqlite3_exec(db, "CREATE TABLE t(v); INSERT INTO t VALUES (42)", NULL, NULL, NULL) == SQLITE_OK);
  assert(sqlite3_changes(db) == 1 && sqlite3_close(db) == SQLITE_OK);
  int found = 0;
  struct backtrace_state *bt = backtrace_create_state(argv[0], 0, failure, NULL);
  assert(bt); backtrace_full(bt, 0, frame, failure, &found); assert(found);
  return 0;
}
#endif
`;
const source = join(work, 'base.c');
writeFileSync(source, client);
const native = inspect(linux, false);
const program = join(work, 'base');
const module = join(native.base, 'lib/lua/5.5');
assert.equal(run('llvm-nm', ['-D', '-j', '--defined-only', join(module, 'titan.so')]).trim(), 'luaopen_titan');
// Documented RTLD_GLOBAL contract (installation.md): libuv exports public UV_EXTERN
// uv_* symbols from titan.so while uv__*, llhttp, sqlite3, and lpeglabel stay hidden.
const uvObjs = native.objects.filter(f => f.includes('support.titan.uv.'));
const uvDefault = new Set(run('llvm-readelf', ['-sW', ...uvObjs]).split('\n')
  .map(line => line.trim().split(/\s+/)).filter(c => c.length >= 8 && c[6] !== 'UND' && c[4] === 'GLOBAL' && c[5] === 'DEFAULT')
  .map(c => c[7]));
assert(uvDefault.has('uv_random') && uvDefault.has('uv_version'), 'missing public UV_EXTERN exports');
assert(![...uvDefault].some(name => name.startsWith('uv__')), 'leaked private uv__* symbol');
const privObjs = native.objects.filter(f => !f.includes('support.titan.uv.'));
const privDefault = run('llvm-readelf', ['-sW', ...privObjs]).split('\n')
  .map(line => line.trim().split(/\s+/)).filter(c => c.length >= 8 && c[6] !== 'UND' && c[4] === 'GLOBAL' && c[5] === 'DEFAULT')
  .map(c => c[7]);
assert.equal(privDefault.length, 0, `leaked private support exports: ${privDefault.slice(0, 5).join(', ')}`);
run('clang', ['-std=c99', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3', '-gdwarf-4', '-rdynamic',
  process.env.LD_LLD ? `--ld-path=${process.env.LD_LLD}` : '-fuse-ld=lld',
  ...['runtime', 'lua', 'deps'].map(dir => `-I${native.pack}/include/${dir}`), source, ...native.objects,
  ...['liblua.a', 'libbacktrace.a'].map(name => join(native.pack, 'lib', name)), '-ldl', '-lm', '-pthread', '-lrt', '-o', program]);
run(program, [join(module, '?.so'), join(work, 'lock')], {env: {TITAN_PATH_0_7: 'abi3-only', TITAN_PATH_0_6: 'abi2-only'}});
console.log(`Linux: ${native.objects.length} objects, ABI 3 Lua searcher + locking, PEG, spawn/close, HTTP, SQLite, DWARF passed`);

const web = inspect(browser, true);
const reactor = reactorToolchain(web.base, process.env.WASI_SDK_PATH);
const object = join(work, 'peg.o');
run(reactor.cc, [...reactor.flags, `-I${web.pack}/include/deps`, '-c', source, '-o', object]);
await runReactor(reactor, [object, ...web.objects], join(work, 'peg.wasm'));
const service = join(web.base, 'lib/titan-browser/0.7/titan-sqlite3-service.wasm');
const bytes = readFileSync(service);
const wasi = new WASI({version: 'preview1'});
const {instance} = await WebAssembly.instantiate(bytes, wasi.getImportObject());
wasi.initialize(instance);
const sql = instance.exports;
function dispatch(code, id, text) {
  const length = text ? 20 + text.length : 16;
  const ptr = sql.titan_sql_svc_alloc(length);
  assert(ptr);
  const frame = Buffer.from(sql.memory.buffer, ptr, length);
  frame.fill(0); frame[0] = code; frame[1] = 1; frame.writeBigUInt64LE(id, 8);
  if (text) { frame.writeUInt32LE(text.length, 16); frame.write(text, 20); }
  const at = sql.titan_sql_svc_dispatch(ptr, length);
  sql.titan_sql_svc_free(ptr);
  const response = Buffer.from(sql.memory.buffer);
  assert.equal(response[at + 4], code);
  assert.equal(response[at + 5], 0);
  return response.subarray(at + 4, at + 4 + response.readUInt32LE(at));
}
const db = dispatch(1, 0n, ':memory:').readBigUInt64LE(8);
const stmt = dispatch(2, db, 'SELECT 6 * 7').readBigUInt64LE(8);
const row = dispatch(4, stmt);
assert.equal(row.readBigInt64LE(row.length - 8), 42n);
dispatch(7, stmt); dispatch(8, db);
for (const [name, error] of [['fd_close', /import ABI/], ['titan_sql_svc_alloc', /export ABI/]]) {
  const at = bytes.indexOf(name);
  assert(at > 0);
  const altered = join(work, 'altered.wasm');
  bytes[at] ^= 1; writeFileSync(altered, bytes); bytes[at] ^= 1;
  assert.throws(() => checkSqliteService(altered), error);
}
console.log(`WASI: ${web.objects.length} objects, JSPI PEG, SQLite query and two damaged service refusals passed`);

const script = resolve('scripts/bootstrap_mirror.lua');
const lua = process.env.LUA || 'lua';
const mirror = join(work, 'offline mirror');
run(lua, ['-E', script, resolve(input), mirror], {cwd: work});
const rocks = readdirSync(mirror);
assert.equal(rocks.length, 7);
for (const rock of rocks) {
  const path = join(mirror, rock);
  run('unzip', ['-tq', path]);
  const tag = {'inspect-3.1.3-0.src.rock': 'v3.1.3', 'lpeglabel-1.6.2-1.src.rock': 'v1.6.2-1'}[rock];
  if (!tag) assert(readFileSync(path).equals(readFileSync(join(input, rock))));
  else for (const name of [rock.replace('.src.rock', '.rockspec'), `${tag}.tar.gz`]) {
    assert(execFileSync('unzip', ['-p', path, name]).equals(readFileSync(join(input, name))));
  }
}
const broken = join(work, 'bad inputs'), denied = join(work, 'denied');
mkdirSync(broken);
function rejectMirror(pattern) {
  const run = spawnSync(lua, ['-E', script, broken, denied], {encoding: 'utf8'});
  assert.notEqual(run.status, 0); assert.match(run.stderr, pattern);
  assert(!existsSync(denied) && !existsSync(`${denied}.stage`));
}
rejectMirror(/missing or non-regular distfile: argparse/);
for (const name of ['argparse-0.7.2-1.src.rock', 'inspect-3.1.3-0.rockspec']) copyFileSync(join(input, name), join(broken, name));
const badUv = join(broken, 'libuv-v1.53.0.tar.gz');
writeFileSync(badUv, 'corrupt');
rejectMirror(/distfile digest mismatch: libuv/);
const badSql = join(broken, 'sqlite-autoconf-3540100.tar.gz');
writeFileSync(badSql, 'corrupt');
assert.throws(() => createAbi3Base(denied, 'browser', 'validation', broken), /distfile digest mismatch: sqlite/);
rmSync(badSql);
assert.throws(() => createAbi3Base(denied, 'browser', 'validation', broken), /ENOENT.*sqlite/);
assert(!readdirSync(work).some(name => name.startsWith('denied')));
console.log('S0: seven complete offline source rocks; missing/corrupt mirror and base inputs rejected without publication');
