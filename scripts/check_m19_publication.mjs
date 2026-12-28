// From the checkout, after scripts/check_compiler_build.mjs:
// node scripts/check_m19_publication.mjs OUT COMPILER_BUILD_OUTPUT
// or: node scripts/check_m19_publication.mjs OUT DRIVER S1_IMAGE LLVM_WORKER LINUX_PACK BROWSER_PACK
// TITAN_PROVIDER_CHECKER may select a separately built --check-provider
// compiler for the miniature SDK. By default it uses the supplied driver.
// TITAN_INSTALLER is a titan-installer, by default the one in TITAN_ROOT.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {providerManifest} from './compiler_seed.mjs';

const [, , output, ...inputs] = process.argv;
assert(output && (inputs.length === 1 || inputs.length === 5), 'pass output and one matching compiler build');
const [driver, seed, worker, linux, browser] = (inputs.length === 1 ? [
  'compiler/bin/titanc-driver', 'seed/bin/compiler.mjs', 'host/llvm-worker', 'linux', 'browser',
].map(name => join(inputs[0], name)) : inputs).map(path => resolve(path));
const sdk = process.env.TITAN_ROOT;
assert(sdk && sdk !== process.env.TITAN_S0_PREFIX, 'select the metered compiler SDK, not the S0 reference');
const fixture = resolve('spec/compiler/packaging');
const browserSdk = join(sdk, 'lib/titan-browser/0.6');
const sha = bytes => createHash('sha256').update(bytes).digest();
const read = file => readFileSync(file);
function directory(dir) { mkdirSync(dir, {recursive: true}); return dir; }
const root = mkdtempSync(join(directory(resolve(output)), 'publication-'));
const home = directory(join(root, 'home'));
const outside = directory(join(root, 'outside'));
const env = {...process.env, HOME: home, XDG_CACHE_HOME: directory(join(home, 'cache')),
  TITAN_LLVM_WORKER: worker, TITAN_BROWSER_SDK: browserSdk};
for (const key of ['TITAN_PATH', 'TITAN_PATH_0_7', 'TITAN_PATH_0_6', 'TITAN_TARGET', 'TITAN_TARGET_PACK',
  'LUA_PATH', 'LUA_CPATH', 'LUA_PATH_5_5', 'LUA_CPATH_5_5']) delete env[key];
const runtime = {PATH: '/usr/bin:/bin', HOME: home};
function run(program, args, options = {}) {
  return execFileSync(program, args, {cwd: outside, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options});
}
function invoke(program, args, environment, status, diagnostic, cwd = outside) {
  const result = spawnSync(program, args, {cwd, env: environment, encoding: 'utf8'});
  if (result.error) throw result.error;
  const log = result.stderr + result.stdout;
  assert.equal(result.status, status, `${program} ${args.join(' ')}: ${log}`);
  if (diagnostic) assert.match(log, diagnostic);
  return log;
}
function compile(target, source, dir, args, failure, cwd) {
  return invoke(driver, ['--target-pack', target, '-t', source, '-o', dir, '-v', ...args], env, failure ? 1 : 0, failure, cwd);
}
for (const target of [[], ['-T', 'browser']]) {
  run(join(sdk, 'bin/titanc'), [...target, '--lint', '--lint-enable=all', '--lint-deny=warnings',
    '--lint-deny=hints', '-t', fixture, 'client', 'installed', 'orbit.calc', 'orbit.extra', 'orbit_bonus']);
}
const clientSource = directory(join(root, 'client'));
for (const name of ['client', 'installed']) copyFileSync(join(fixture, `${name}.titan`), join(clientSource, `${name}.titan`));
function application(target, tag, providers, {installed = null, shared = false, failure = null} = {}) {
  const out = join(root, tag);
  const source = installed ? `${clientSource};${installed}` : clientSource;
  const exe = join(out, target === browser ? 'client.mjs' : 'client');
  const flags = (shared || target === browser) ? [] : ['--static'];
  compile(target, source, out, [...flags, '--binary-root', providers, '--exe', exe, installed ? 'installed' : 'client'], failure);
  if (failure) assert(!existsSync(exe), 'rejected build published a client');
  return exe;
}
async function expectProgram(file, status, providers = null) {
  if (file.endsWith('.mjs')) {
    const image = await import(pathToFileURL(file));
    const instance = image.default({requireTrace: true});
    try {
      const result = await instance.run([]);
      assert.equal(result.kind, 'returned', Buffer.from(result.bytes).toString());
      assert.equal(result.status, status);
      assert.equal(instance.trace.state, 'ready');
    } finally { await instance.dispose(); }
  } else invoke(file, [], providers ? {...runtime, TITAN_PATH_0_7: providers} : runtime, status);
}

// Do not make filenames or declaration order a proxy for the actual runtime
// UV index: read it from the independently activated provider and call it.
const slot = join(root, 'slot');
run('clang', ['-std=c11', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3', '-Wall', '-Wextra', '-Werror',
  `-I${linux}/include/runtime`, `-I${linux}/include/lua`, '-fuse-ld=lld', join(fixture, 'slot.c'),
  ...['titan-runtime.a', 'liblua.a', 'libbacktrace.a'].map(name => join(linux, 'lib', name)),
  '-lm', '-ldl', '-pthread', '-o', slot]);
function slotOf(providers, answer) {
  const result = run(slot, [], {env: {...runtime, TITAN_PATH_0_7: providers}}).trim().split(' ').map(Number);
  assert.equal(result.length, 2);
  assert.equal(result[1], answer);
  return result[0];
}
function provider(target, name, source) {
  const dir = directory(join(root, 'producer', name));
  const src = directory(join(dir, 'src/orbit'));
  writeFileSync(join(src, 'calc.titan'), source);
  copyFileSync(join(fixture, 'orbit/extra.titan'), join(src, 'extra.titan'));
  const files = join(dir, 'out');
  // Match the seed's authored display path (including DWARF), not the
  // absolute checkout or the random publication workspace.
  compile(target, 'src', files, ['orbit.calc', 'orbit.extra'], null, dir);
  renameSync(dirname(src), join(dir, 'retired-source'));
  for (const ext of target === linux ? ['a', 'so'] : ['a']) {
    const bytes = read(join(files, `orbit.${ext}`));
    assert.equal(providerManifest(bytes).length, 2);
    assert.ok(!bytes.includes(Buffer.from('TTMD\x02\x04\x03\0')));
  }
  return files;
}
function replace(file, bytes) {
  writeFileSync(file + '.next', bytes, {flag: 'wx'});
  renameSync(file + '.next', file);
}
function changedABI(contents) {
  const bytes = Buffer.from(contents);
  const start = bytes.indexOf(Buffer.from('TTMD\x01\x02\x03\0'));
  assert(start >= 0);
  const end = start + bytes.readUInt32LE(start + 8);
  bytes.writeUInt16LE(4, start + 6);
  sha(Buffer.concat([bytes.subarray(start, start + 16), bytes.subarray(start + 48, end)])).copy(bytes, start + 16);
  return bytes;
}
const initial = readFileSync(join(fixture, 'orbit/calc.titan'), 'utf8');
const compatible = 'function aardvark(x: integer): integer return x - 5 end\n' + initial.replace('+ 7', '+ 9');
const renamed = 'function adjust(renamed: integer): integer return renamed + 11 end\n';
const originals = new Map();
for (const [label, target] of [['linux', linux], ['browser', browser]]) {
  const original = provider(target, `${label}-original`, initial);
  const replacement = provider(target, `${label}-replacement`, compatible);
  originals.set(target, original);
  const prefix = directory(join(root, `${label}-prefix`));
  const old = join(prefix, 'orbit.a');
  copyFileSync(join(original, 'orbit.a'), old);
  const linked = application(target, `${label}-static`, prefix);
  const relocated = join(root, `${label}-relocated`);
  renameSync(prefix, relocated);
  const archive = join(relocated, 'orbit.a');
  await expectProgram(linked, 27);
  await expectProgram(application(target, `${label}-after-move`, relocated), 27);
  replace(archive, read(join(replacement, 'orbit.a')));
  await expectProgram(application(target, `${label}-relinked`, relocated), 29);
  await expectProgram(linked, 27);
  const other = label === 'linux' ? browser : linux;
  application(other, `${label}-wrong-target`, relocated, {failure: /ELF|Wasm/i});
  replace(archive, changedABI(read(archive)));
  application(target, `${label}-wrong-abi`, relocated, {failure: /unsupported metadata kind, format or ABI/});
  console.log(`${label}: source-free archive relocation, replacement, static isolation and target/ABI refusal passed`);
}

const shared = directory(join(root, 'shared-only'));
copyFileSync(join(originals.get(linux), 'orbit.so'), join(shared, 'orbit.so'));
assert.deepEqual(readdirSync(shared), ['orbit.so']);
const dynamic = application(linux, 'dynamic-client', shared, {shared: true});
const installed = join(root, 'relocated-shared');
renameSync(shared, installed);
const library = join(installed, 'orbit.so');
const oldSlot = slotOf(installed, 27);
await expectProgram(dynamic, 27, installed);
const newLibrary = join(root, 'producer/linux-replacement/out/orbit.so');
replace(library, read(newLibrary));
const newSlot = slotOf(installed, 29);
assert.notEqual(oldSlot, newSlot, 'the fixture did not actually move its public closure');
await expectProgram(dynamic, 29, installed);
replace(library, read(join(provider(linux, 'incompatible-name', renamed), 'orbit.so')));
invoke(dynamic, [], {...runtime, TITAN_PATH_0_7: installed}, 1, /incompatible member 'adjust'/);
await expectProgram(application(linux, 'recompiled-client', installed, {shared: true}), 31, installed);
// A genuine earlier-series DSO is a runtime ABI mismatch independently of
// the file's compiler-readable metadata. The ABI 3 client is never rebuilt.
const oldProvider = join(root, 'abi2');
const s0 = process.env.TITAN_S0_PREFIX;
run(join(s0, 'bin/titanc'), ['-q', '-t', fixture, '-o', oldProvider, 'orbit.calc', 'orbit.extra'],
  {env: {...env, TITAN_ROOT: s0, PATH: `${s0}/bin:${env.PATH}`}});
replace(library, read(join(oldProvider, 'orbit.so')));
invoke(dynamic, [], {...runtime, TITAN_PATH_0_7: installed}, 1, /ABI.*2.*3|ABI.*3.*2/i);
replace(library, changedABI(read(newLibrary)));
application(linux, 'bad-shared-abi', installed, {shared: true, failure: /unsupported metadata kind, format or ABI/});
console.log(`linux: relocated shared-only owner, slot ${oldSlot} -> ${newSlot}, exact named-signature rejection passed`);

// The published miniature SDK rocks have the real installer and source, plus
// one locked, identical S1 payload. The worker and two base packs are supplied
// explicitly by the local toolchain; the compiled providers are *not* packed.
const rockRoot = directory(join(root, 'rocks'));
const tree = join(root, 'offline');
const mirror = pathToFileURL(directory(join(root, 'mirror'))).href;
const rocks = join(sdk, 'bin/luarocks');
const rockEnv = {HOME: home, XDG_CACHE_HOME: env.XDG_CACHE_HOME,
  // The bootstrap compiler itself still imports the metered 0.6 SDK.
  TITAN_PATH_0_6: join(sdk, 'lib/titan/0.6'), TITAN_LLVM_WORKER: worker,
  M19_CHECKER: resolve(process.env.TITAN_PROVIDER_CHECKER || driver),
  M19_DRIVER: driver, M19_INSTALLER: resolve(process.env.TITAN_INSTALLER || join(sdk, 'bin/titan-installer')), M19_LINUX: linux, M19_BROWSER: browser,
  PATH: [dirname(process.execPath), join(process.env.LLVM_PREFIX, 'bin'), join(process.env.WASI_SDK_PATH, 'bin'),
    '/usr/bin', '/bin'].join(':'), M19_WORKER: worker, WASI_SDK_PATH: process.env.WASI_SDK_PATH,
  WASM_OPT: process.env.WASM_OPT};
const baseArgs = ['--lua-version', '5.5', '--lua-dir', sdk, '--only-server', mirror];
const payload = directory(join(root, 'verified-seed'));
for (const suffix of ['.mjs', '.wasm', '.wasm.trace', '.worker.mjs']) {
  copyFileSync(seed.slice(0, -4) + suffix, join(payload, 'compiler' + suffix));
}
for (const name of ['compiler_seed.mjs', 'compiler_link.mjs']) copyFileSync(join('scripts', name), join(payload, name));
const manifest = JSON.stringify({format: 1, protocol: 'TS1', abi: 3, files: readdirSync(payload).sort().map(name => {
  const bytes = read(join(payload, name));
  return {name, bytes: bytes.length, sha256: sha(bytes).toString('hex')};
})});
const lock = sha(manifest).toString('hex');
const version = '0.7.4-1';
function packRock(name, kind, broken = false, staged = null) {
  const tag = broken ? 'damaged' : name;
  const stage = directory(join(rockRoot, tag));
  const folder = `${name}-${version}`;
  const source = directory(join(stage, folder));
  const archive = join(stage, `${folder}.tar.gz`);
  const spec = join(stage, `${folder}.rockspec`);
  const addon = kind === 'addon' || kind === 'compiled' || staged !== null;
  if (staged) {
    for (const [relative, contents] of Object.entries(staged)) {
      const file = join(source, 'dist', relative);
      directory(dirname(file));
      writeFileSync(file, contents);
    }
  } else if (kind === 'compiled') {
    copyFileSync(join(fixture, 'orbit_bonus.titan'), join(directory(join(source, 'src')), 'orbit_bonus.titan'));
    copyFileSync(join(fixture, 'compiled_rock.mjs'), join(source, 'build.mjs'));
  } else if (addon) {
    copyFileSync(join(fixture, 'orbit_bonus.titan'), join(directory(join(source, 'dist/modules')), 'orbit_bonus.titan'));
  } else {
    cpSync(payload, join(source, 'bundle'), {recursive: true});
    if (broken) {
      // Same byte count: the hash, not an extent check, must stop the loader.
      const loader = join(source, 'bundle/compiler.mjs');
      const damage = Buffer.alloc(read(loader).length, 32);
      damage.write('throw new Error("damaged loader executed");\n');
      writeFileSync(loader, damage);
    }
    writeFileSync(join(source, 'manifest.json'), manifest);
    cpSync(join(fixture, 'orbit'), join(source, 'src/orbit'), {recursive: true});
    copyFileSync(join(fixture, 'rock_build.mjs'), join(source, 'build.mjs'));
    for (const script of ['titan_install.lua', 'titan-install', 'titan-uninstall']) {
      copyFileSync(join('scripts', script), join(source, script));
    }
  }
  run('tar', ['-czf', archive, '-C', stage, folder], {env: rockEnv});
  const hook = addon ? '"$(SCRIPTS_DIR)/titan-install" --path "$(PREFIX)"' :
    '"$(LUA)" "$(PREFIX)/installer/titan_install.lua" publish "$(PREFIX)" "$(SCRIPTS_DIR)/.." "$(LUA_DIR)" "$(LUA_BINDIR)/luarocks"';
  const build = kind === 'compiled' ?
    `type = "command", build_command = 'node build.mjs build', install_command = 'node build.mjs install "$(PREFIX)"'` :
    addon ? 'type = "builtin", modules = {}, copy_directories = { "dist" }' :
    `type = "command", build_command = 'node build.mjs build ${kind} ${lock}',\n` +
    `  install_command = 'node build.mjs install ${kind} "$(PREFIX)" "$(BINDIR)"'`;
  writeFileSync(spec, `rockspec_format = "3.0"\npackage = "${name}"\nversion = "${version}"\n` +
    `source = { url = "${pathToFileURL(archive).href}", dir = "${folder}" }\n` +
    `description = {summary = "Offline miniature ${name}", license = "MIT"}\n` +
    `dependencies = { "lua ~> 5.5"${kind === 'linux' ? '' : `, "titan == ${version}"`} }\n` +
    `build = { ${build} }\nhooks = { post_install = '${hook}' }\n`);
  run(rocks, [...baseArgs, '--tree', tree, 'pack', spec], {cwd: stage, env: rockEnv});
  // Removing both inputs proves install consumes the source rock, not the
  // path recorded in its rockspec or the original packaging workspace.
  renameSync(source, join(stage, 'unavailable-source'));
  renameSync(archive, archive + '.unavailable');
  return join(stage, `${folder}.src.rock`);
}
function install(file, prefix, pack, damaged = false) {
  const log = invoke(rocks, [...baseArgs, '--tree', prefix, 'install', file, '--deps-mode=one', '--no-doc'],
    {...rockEnv, M19_PACK: pack}, damaged ? 1 : 0, damaged ? /bundle integrity: compiler\.mjs/ : null);
  if (damaged) {
    assert.match(log, /make bootstrap-full/);
    assert(!log.includes('damaged loader executed'));
  }
}
const damagedTree = join(root, 'damaged-tree');
install(packRock('titan', 'linux', true), damagedTree, linux, true);
assert(!existsSync(join(damagedTree, 'lib/titan/0.7/orbit.a')) && !existsSync(join(damagedTree, 'bin/titan-install')));
install(packRock('titan', 'linux'), tree, linux);
install(packRock('titan-browser', 'browser'), tree, browser);
const modules = join(tree, 'lib/titan/0.7');
const portable = join(tree, 'lib/titan-browser/0.7');
const packed = [];
for (const [target, installed] of [[linux, modules], [browser, portable]]) {
  const list = read(join(installed, 'sdk-files')).toString().trimEnd().split('\n');
  assert.deepEqual(list, [...new Set(list)].sort());
  const dir = installed === modules ? 'titan' : 'titan-browser';
  const paths = ['target.tpk', 'include/runtime/titan.h', 'include/lua/lobject.h', 'lib/titan-runtime.a'];
  if (dir === 'titan-browser') paths.push('sysroot/include/wasm32-wasip1/stdio.h');
  for (const name of paths) {
    assert(list.includes(`lib/${dir}/0.7/${name}`));
    assert.ok(read(join(installed, name)).equals(read(join(target, name))));
  }
  packed.push(...list, `lib/${dir}/0.7/sdk-files`);
}
for (const program of ['bin/titanc', 'bin/titanc-driver', 'bin/titan-installer', 'libexec/titan/0.7/llvm-worker']) {
  assert(packed.includes(program));
  assert.equal(statSync(join(tree, program)).mode & 0o777, 0o755);
}
for (const [target, published] of [[linux, modules], [browser, portable]]) {
  const bytes = read(join(published, 'orbit.a'));
  assert.equal(providerManifest(bytes).length, 2);
  assert.ok(bytes.equals(read(join(originals.get(target), 'orbit.a'))), 'source rock and CLI archives disagree');
  console.log(`${target === linux ? 'native' : 'browser'} rock: ${bytes.length} archive bytes, ${sha(bytes).toString('hex')}`);
}
await expectProgram(application(linux, 'installed-static', modules), 27);
await expectProgram(application(linux, 'installed-shared', modules, {shared: true}), 27, modules);
await expectProgram(application(browser, 'installed-browser', portable), 27);
install(packRock('orbit-bonus', 'addon'), tree, linux);
assert.ok(read(join(modules, 'orbit_bonus.titan')).equals(read(join(fixture, 'orbit_bonus.titan'))));
await expectProgram(application(linux, 'addon-native', modules, {installed: modules}), 12);
await expectProgram(application(browser, 'addon-browser', portable, {installed: modules}), 12);
run(join(tree, 'bin/titan-uninstall'), ['orbit-bonus', version], {env: rockEnv});
assert(!existsSync(join(modules, 'orbit_bonus.titan')));
assert(existsSync(join(modules, 'orbit.a')) && existsSync(join(portable, 'orbit.a')));
console.log(`offline LuaRocks: native + browser source installs, independent module publication/removal, damaged-seed preflight passed; ${basename(root)}`);

// This rock compiles the same real module for both targets at install time.
// Its independent C archive contains shell metacharacters and no Titan rows.
const archive = join(modules, 'orbit_bonus.a');
const sharedAddon = join(modules, 'orbit_bonus.so');
const browserAddon = join(portable, 'orbit_bonus.a');
const cArchive = join(tree, "lib/lib bonus '$(unexpanded).a");
const inventory = join(tree, 'lib/titan/.module-rocks');
const published = [archive, sharedAddon, browserAddon, cArchive, join(inventory, 'orbit-compiled.paths')];
const checker = join(tree, 'bin/titanc');
assert.equal(sha(read(checker)).toString('hex'), sha(read(rockEnv.M19_CHECKER)).toString('hex'));
install(packRock('orbit-compiled', 'compiled'), tree, linux);
for (const file of [archive, sharedAddon, browserAddon]) assert.equal(providerManifest(read(file)).length, 1);
assert.ok(read(cArchive).subarray(0, 8).equals(Buffer.from('!<arch>\n')));
await expectProgram(application(linux, 'compiled-addon-static', modules, {installed: modules}), 12);
await expectProgram(application(linux, 'compiled-addon-shared', modules, {installed: modules, shared: true}), 12, modules);
await expectProgram(application(browser, 'compiled-addon-wasm', portable, {installed: modules}), 12);
const originalBytes = published.map(read);
let attempts = 0;
function rejectRock(staged, pattern) {
  const name = `reject-case-${++attempts}`;
  const header = `rejected-${attempts}.h`;
  const rock = packRock(name, 'staged', false, {...staged, [`include/probe/${header}`]: 'never publish'});
  invoke(rocks, [...baseArgs, '--tree', tree, 'install', rock, '--deps-mode=one', '--no-doc'], rockEnv, 1, pattern);
  assert(!existsSync(join(tree, 'include/probe', header)), 'content rejection published part of the rock');
  assert(!existsSync(join(inventory, `${name}.paths`)), 'content rejection claimed ownership');
  published.forEach((path, i) => assert.ok(read(path).equals(originalBytes[i]), `modified ${path}`));
}
const [nativeArchive, nativeShared, wasmArchive] = originalBytes;
const forNative = bytes => ({'modules/orbit_bonus.a': bytes});
const forBrowser = bytes => ({'browser/orbit_bonus.a': bytes});
const changed = bytes => {
  const data = Buffer.from(bytes);
  const i = data.indexOf(Buffer.from('TTMD\x01\x02\x03\0'));
  assert(i >= 0);
  data[i + 16] ^= 1;
  return data;
};
rejectRock(forNative(wasmArchive), /ELF|Wasm/);
rejectRock(forBrowser(nativeArchive), /Wasm|WebAssembly/);
rejectRock(forNative(changed(nativeArchive)), /checksum/);
rejectRock(forBrowser(changed(wasmArchive)), /checksum/);
rejectRock({'modules/orbit_bonus.so': changed(nativeShared)}, /checksum/);
rejectRock(forNative(changedABI(nativeArchive)), /unsupported metadata kind, format or ABI/);
rejectRock({'modules/other.a': nativeArchive}, /no module matches installed prefix/);
rejectRock({'modules/orbit.a': read(join(originals.get(linux), 'orbit.a')), 'modules/orbit.so': read(newLibrary)},
           /provider pair mismatch/);
rejectRock({'lib/libforeign.a': nativeArchive}, /support/);
const mixed = join(root, 'mixed.a');
copyFileSync(archive, mixed);
run(join(process.env.WASI_SDK_PATH, 'bin/clang'), ['-x', 'c', '-c', '-', '-o', join(root, 'foreign.o')],
    {input: 'int foreign_member(void) { return 1; }\n'});
run('llvm-ar', ['r', mixed, join(root, 'foreign.o')]);
rejectRock(forNative(read(mixed)), /ELF|Wasm/);
const nativePack = join(modules, 'target.tpk');
const wasmPack = join(portable, 'target.tpk');
const originalPack = read(wasmPack);
const damagedPack = Buffer.from(originalPack);
// Browser assets with no staged provider must still match an installed
// SDK. Build the small SDK's own prefix archive from real source modules.
const sdkRoot = directory(join(root, 'sdk-source/titan'));
copyFileSync(join(fixture, 'orbit/calc.titan'), join(sdkRoot, 'calc.titan'));
copyFileSync(join(fixture, 'orbit/extra.titan'), join(sdkRoot, 'extra.titan'));
const sdkOutput = join(root, 'sdk-provider');
compile(browser, dirname(sdkRoot), sdkOutput, ['titan.calc', 'titan.extra']);
const asset = {'browser/orbit_assets/host.mjs': 'export const answer = 12;\\n'};
rejectRock(asset, /missing installed browser SDK provider/);
copyFileSync(join(sdkOutput, 'titan.a'), join(portable, 'titan.a'));
install(packRock('orbit-assets', 'staged', false, asset), tree, browser);
const companion = join(portable, 'orbit_assets/host.mjs');
assert.equal(read(companion).toString(), asset['browser/orbit_assets/host.mjs']);
run(join(tree, 'bin/titan-uninstall'), ['orbit-assets', version], {env: rockEnv});
assert(!existsSync(companion));
assert.ok(read(join(portable, 'titan.a')).equals(read(join(sdkOutput, 'titan.a'))));
damagedPack[4] ^= 1;
replace(wasmPack, damagedPack);
rejectRock(forBrowser(wasmArchive), /target compatibility key mismatch/);
rejectRock(asset, /target compatibility key mismatch/);
replace(wasmPack, read(nativePack));
rejectRock(forBrowser(wasmArchive), /requested target does not match/);
renameSync(wasmPack, wasmPack + '.unavailable');
rejectRock(forBrowser(wasmArchive), /missing installed browser target pack/);
renameSync(wasmPack + '.unavailable', wasmPack);
replace(wasmPack, originalPack);
rejectRock({'modules/target.tpk': originalPack}, /reserved SDK path/);
rejectRock({'browser/target.tpk': originalPack}, /reserved SDK path/);
for (const name of ['modules/sdk-files', 'modules/titan-compiler.a', 'modules/titan-compiler.so',
  'modules/titan-compiler.so.dSYM/Contents/Info.plist', 'modules/include/foreign.h',
  'modules/lib/libfoo.a', 'browser/SDK-FILES', 'browser/titan-compiler.a', 'browser/include/abi.h',
  'browser/lib/libfoo.a', 'browser/sysroot/new.h', 'browser/runner.mjs', 'browser/runner.wasm']) {
  rejectRock({[name]: 'unowned'}, /reserved SDK path/);
}
renameSync(checker, checker + '.unavailable');
rejectRock(forNative(nativeArchive), /missing installed compiler/);
renameSync(checker + '.unavailable', checker);

// Removing a retained rock checks ownership, not the current compiler or pack.
replace(wasmPack, damagedPack);
renameSync(checker, checker + '.unavailable');
run(join(tree, 'bin/titan-uninstall'), ['orbit-compiled', version], {env: rockEnv});
renameSync(checker + '.unavailable', checker);
published.forEach(file => assert(!existsSync(file), `left ${file} behind`));
replace(wasmPack, originalPack);
assert.deepEqual(read(join(portable, 'orbit.a')), read(join(originals.get(browser), 'orbit.a')));
assert.deepEqual(read(join(modules, 'orbit.a')), read(join(originals.get(linux), 'orbit.a')));
console.log(`compiled source rock: native shared/static + Wasm returned 12; ${attempts} rejections, ownership and removal passed`);

// LuaRocks retires the private browser source first. Its projected nested
// files still have their own recorded inventory, without owning siblings.
const retained = [join(modules, 'client.a'), join(portable, 'client.a'), join(portable, 'sysroot/local.h')];
for (const name of retained) writeFileSync(name, 'third-party');
run(rocks, [...baseArgs, '--tree', tree, 'remove', 'titan-browser', version], {env: rockEnv});
run(join(tree, 'bin/titan-uninstall'), ['--luarocks', rocks], {env: rockEnv});
for (const name of packed) assert(!existsSync(join(tree, name)), `SDK left ${name} behind`);
for (const name of retained) assert.equal(read(name).toString(), 'third-party');
console.log('offline SDK: native and browser pack receipts removed only the installed files');
