// One ABI 3 destination build. The proof and both source rocks use this
// implementation; a previous compiler supplies code, never a target library.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createAbi3Base} from './abi3_base.mjs';
import {compilerOutput, finishProgress, startProgress, step} from './bootstrap_progress.mjs';
import {obtainToolchain, ToolchainError} from './browser_toolchain.mjs';
import {openCompiler, openSeed, providerManifest, toGuestPath} from './compiler_seed.mjs';
import {buildLayoutProbe, buildQuery, buildWorker} from './llvm_worker.mjs';
import {createSeedManifest, verifySeed} from './seed_integrity.mjs';
import {windowsLauncher} from './windows_launcher.mjs';
import {sealProviders} from './target_pack.mjs';

const nativeStdlib = 'coroutine uv async timer io fs net ssl url http websocket os path peg string math lua iteration gc test reflect sqlite3 json protobuf transfer thread';
const stdlib = {
  linux: nativeStdlib,
  darwin: nativeStdlib,
  windows: nativeStdlib,
  browser: 'test coroutine gc math iteration reflect json protobuf transfer peg string url path browser async timer os io fs lua sqlite3 http websocket thread',
};
const compiler = ('source diagnostic sha256 target syntax parser cmodel bridge clang types checker analysis abi tir verifier ' +
  'lower opt physical metaread metadata backend llvm objects resolver browsertrace build driver lint').split(' ').map(s => `titan-compiler.${s}`);
const imageName = /^compiler\.(?:mjs|worker\.mjs|sqlite3\.wasm|wasm(?:\.trace\.gz|\.map)?)$/;
const browserAssets = ['titan-wasm-factory.mjs', 'titan-browser.mjs', 'titan-protobuf.mjs', 'titan-browser-run',
  'titan-browser-run.mjs', 'titan-browser-node-worker.mjs', 'titan-browser-page.mjs', 'titan-browser-vfs.mjs',
  'titan-browser-sql.mjs', 'titan-storage-worker.mjs', 'titan-browser-process.mjs', 'titan-browser-thread.mjs'];
const text = (file, args, options) => execFileSync(file, args, {encoding: 'utf8', ...options}).trimEnd();
const dir = path => { mkdirSync(path, {recursive: true}); return path; };
const put = (file, bytes) => { dir(dirname(file)); writeFileSync(file, bytes, {flag: 'wx'}); };
const copy = (file, to) => { dir(dirname(to)); copyFileSync(file, to); };
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const row = (name, data) => ({name, bytes: data.length, sha256: sha(data)});

export function files(root) {
  const names = [];
  const walk = prefix => {
    for (const entry of readdirSync(join(root, prefix), {withFileTypes: true})) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else {
        assert(entry.isFile(), `not an ordinary file: ${join(root, path)}`);
        names.push(path);
      }
    }
  };
  assert(lstatSync(root).isDirectory(), `not an ordinary directory: ${root}`);
  walk('');
  return names.sort();
}

export function snapshot(root) {
  return files(root).map(name => row(name, readFileSync(join(root, name))));
}

// The same closed list defines the compiler inputs attested by the proof
// and copied into a source distribution. Do not traverse an SDK or a cache.
export function sourceFiles() {
  const result = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'titan-0.7.5-1.rockspec', 'titan-browser-0.7.5-1.rockspec',
    'vendor/browser-toolchain/dependencies.tsv',
    'vendor/libuv/libuv-1.53.0-spawn-close.patch', 'vendor/libuv/libuv-1.53.0-windows-write-reentry.patch',
    'vendor/libbacktrace/dependencies.tsv', 'vendor/libbacktrace/libbacktrace-0b9b49c-alloc-growth.patch',
    'vendor/libbacktrace/libbacktrace-0b9b49c-windows-images.patch',
    'vendor/lua/lua-5.5.1-windows.manifest', 'vendor/lua/lua-5.5.1-windows.rc',
    'vendor/windows-compiler/titanc.manifest', 'vendor/windows-compiler/titanc.rc',
    'vendor/windows-compiler/titan-app.manifest', 'vendor/windows-compiler/titan-app.rc',
    'vendor/windows-native/CMakeLists.txt', 'vendor/windows-native/dependencies.tsv',
    'lua-5.5.1/Makefile', 'lua-5.5.1/README.md',
    'lua-5.5.1/tools/install-browser.sh', 'lua-5.5.1/tools/wasm-target-features.awk'];
  for (const script of ['abi3.mk', 'abi3_base.mjs', 'bootstrap_stage.mjs', 'bootstrap_sdk.mjs', 'bootstrap_progress.mjs', 'pack_source_rocks.mjs',
    'bootstrap_inputs.tsv', 'bootstrap_mirror.lua', 'browser_imports.lua', 'lua_browser.sh', 'compiler_seed.mjs',
    'compiler_link.mjs', 'browser_toolchain.mjs', 'llvm_worker.mjs', 'provider_support.mjs', 'target_pack.mjs',
    'seed_integrity.mjs', 'seed_manifest.lua', 'titan_install.lua', 'titan-install', 'titan-uninstall', 'dts_gen.mjs', 'windows_launcher.mjs',
    'titan_support_exports.map', 'WindowsLibbacktraceAllocator.pm', 'prepare_windows_native.pl',
    'windows_build_profile.sh', 'build_windows_native.sh', 'build_windows_libbacktrace.sh', 'windows_openssl.sh']) {
    result.push('scripts/' + script);
  }
  result.push('titan-compiler/dts.lua');
  const select = (root, pattern) => {
    for (const name of files(root)) if (pattern.test(name)) result.push(`${root}/${name}`);
  };
  for (const name of ['bootstrap/s1', 'titan', 'src/titan-compiler']) select(name, /\.(?:titan|h)$/);
  select('src/bridge', /\.(?:cpp|hpp|c|h)$/);
  select('tools', /^(?:(?:titanc[^/]*|installer|titan_installer|dts_gen|dts_bundle)\.titan|titanc_start\.c|dts_lpeglabel\.c)$/);
  select('titan-runtime', /(?:\.(?:c|h|mjs|titan)|\/titan-browser-run)$/);
  select('lua-5.5.1/src', /(?:^Makefile$|\.(?:c|h|hpp)$)/);
  select('titan-compiler/dts', /\.lua$/);
  select('vendor/lpeglabel', /(?:^LICENSE$|^UPSTREAM\.md$|\.[ch]$)/);
  select('LICENSES', /./);
  return result.sort();
}

export function sourceDigest() {
  const hash = createHash('sha256');
  for (const name of sourceFiles()) {
    assert(lstatSync(name).isFile(), `not an ordinary release source: ${name}`);
    hash.update(JSON.stringify(row(name, readFileSync(name))) + '\n');
  }
  return hash.digest('hex');
}

// Do not compare normalized products. Report the first differently named or
// unequal file, including its first differing byte, before running another job.
export function compareTrees(left, right) {
  const a = files(left), b = files(right);
  for (let i = 0; i < Math.max(a.length, b.length); ++i) {
    assert.equal(a[i], b[i], `${left} vs ${right}: file ${i + 1}: ${a[i]} vs ${b[i]}`);
    const x = readFileSync(join(left, a[i])), y = readFileSync(join(right, b[i]));
    if (x.equals(y)) continue;
    let offset = 0;
    while (offset < x.length && offset < y.length && x[offset] === y[offset]) ++offset;
    throw new Error(`${left} vs ${right}: ${a[i]} differs at byte ${offset}: ${sha(x)} (${x.length}) vs ${sha(y)} (${y.length})`);
  }
}

// Only S1 uses this extractor. Read .titan.meta from the linking-v2 segment
// table in the *pre-archive plan*, never a byte-pattern scan of a carrier.
// A compiler object may itself contain a TTMD magic literal. The guest still
// checks the complete object, archive index, names and independent plan.
function cursor(bytes) {
  let at = 0;
  const take = n => {
    assert(n <= bytes.length - at, 'truncated S1 Wasm object');
    at += n;
    return bytes.subarray(at - n, at);
  };
  const byte = () => take(1)[0];
  const leb = () => {
    let n = 0;
    for (let i = 0; i < 5; ++i) {
      const value = byte();
      n += (value & 127) * 2 ** (7 * i);
      if (value < 128) return n;
    }
    throw new Error('invalid S1 Wasm LEB');
  };
  return {byte, leb, take, field: () => take(leb()), done: () => at === bytes.length};
}

export function admissions(plan, count) {
  const digests = [];
  for (const [name, object] of plan) {
    if (name.startsWith('support.')) continue;
    const input = cursor(object);
    assert.equal(input.take(8).toString('hex'), '0061736d01000000');
    const segments = [];
    while (!input.done()) {
      const id = input.byte(), section = cursor(input.field());
      if (id === 11) {
        for (let n = section.leb(); n; --n) {
          const mode = section.leb();
          assert(mode <= 2);
          if (mode === 2) assert.equal(section.leb(), 0);
          if (mode !== 1) {
            assert.equal(section.byte(), 0x41);
            section.leb();
            assert.equal(section.byte(), 0x0b);
          }
          segments.push(section.field());
        }
        assert(section.done());
      } else if (!id && section.field().toString() === 'linking') {
        assert.equal(section.leb(), 2);
        while (!section.done()) {
          const kind = section.byte(), info = cursor(section.field());
          if (kind !== 5) continue;
          assert.equal(info.leb(), segments.length);
          for (const data of segments) {
            const key = info.field().toString();
            info.leb(); info.leb();
            if (key !== '.titan.meta') continue;
            assert(data.length >= 48 && data.subarray(0, 8).equals(Buffer.from('TTMD\x01\x02\x03\x00')) &&
              data.readUInt32LE(8) === data.length, `bad S1 envelope in ${name}`);
            digests.push(...providerManifest(data));
          }
          assert(info.done());
        }
      }
    }
  }
  assert.equal(digests.length, count, 'missing or unexpected public metadata in the S1 plan');
  assert.equal(new Set(digests.map(d => d.toString('hex'))).size, count, 'duplicate S1 metadata');
  return digests;
}

function mounts(root, inputs, accept = () => true) {
  for (const name of files(root)) if (accept(name)) {
    const file = join(root, name);
    inputs.set(file, readFileSync(file));
  }
}

function runNative(program, args, options, status = 0) {
  const result = spawnSync(program, args, {encoding: 'utf8', maxBuffer: 16 << 20, ...options});
  if (result.error) throw result.error;
  assert.equal(result.status, status, `${program}: ${result.stderr}${result.stdout}`);
  return result;
}

export async function runBrowser(file, expected) {
  const {default: create} = await import(pathToFileURL(file));
  const image = create({requireTrace: true});
  try {
    const result = await image.run([]);
    assert.equal(result.kind, 'returned', Buffer.from(result.bytes).toString());
    assert.equal(result.status, expected);
    assert.equal(image.trace.state, 'ready');
  } finally { await image.dispose(); }
}

function verifyNames(names, expected) {
  assert.deepEqual([...names].sort(), [...expected].sort(), 'provider owner inventory mismatch');
}

async function audit(runner, pack, root, name, modules, planned, approved, onTransfer) {
  const archive = join(root, name + '.a');
  const dll = join(root, name + '.dll');
  if (!existsSync(archive) && existsSync(dll)) {
    // Windows publishes DLL-only providers; objects.check_provider accepts
    // planned members only for archives, matching host.native.titan.
    const inputs = new Map([[dll, readFileSync(dll)]]);
    verifyNames(await runner.inspect({pack, root, inputs, approved, onTransfer}), modules);
    return;
  }
  const inputs = new Map([[archive, readFileSync(archive)]]);
  const request = {pack, root, inputs, approved, onTransfer};
  verifyNames(await runner.inspect({...request, planned}), modules);
  const shared = join(root, name + '.so');
  if (existsSync(shared)) {
    inputs.set(shared, readFileSync(shared));
    verifyNames(await runner.inspect(request), modules);
  }
}

// A separate source root for each layer makes source collaboration across a
// provider boundary impossible. The VFS cwd matches the approved physical
// directory for quoted C headers; -t stays relative for source names/DWARF.
export class Destination {
  constructor(root, target, profile, producer) {
    this.root = root;
    this.browser = target === 'browser';
    this.linux = target === 'linux';
    this.darwin = target === 'darwin';
    this.windows = target === 'windows';
    this.target = target;
    this.profile = profile;
    this.producer = producer;
    this.providers = dir(join(root, 'providers'));
    this.prefix = dir(join(root, 'prefix'));
    this.sdk = join(this.prefix, this.browser ? 'lib/titan-browser/0.7' : 'lib/titan/0.7');
    this.approved = [];
    this.layers = [];
    this.archives = [];
    this.companions = [];
    this.dsyms = [];
    this.ir = producer.ir === true;
    // TS1 counts include all framing, SDK mounts and inspection plans. Only
    // the transport sees the complete frames; guest file sizes undercount.
    this.highWater = {input: 0, output: 0, transfers: 0};
    this.onTransfer = ({input, output}) => {
      this.highWater.input = Math.max(this.highWater.input, input);
      this.highWater.output = Math.max(this.highWater.output, output);
      ++this.highWater.transfers;
    };
  }

  async open(distfiles) {
    const {root, producer, browser, linux, darwin, windows} = this;
    assert(['linux', 'darwin', 'windows', 'browser'].includes(this.target));
    assert.equal([producer.image, producer.seed, producer.native].filter(Boolean).length, 1, 'select exactly one producer');
    const host = dir(join(root, 'host'));
    if (producer.seed) verifySeed(join(producer.seed, 'bundle'), join(producer.seed, 'manifest.json'), producer.lock);
    // Ask for these before the first slow step. An installation keeps what it downloads.
    const tree = process.env.ROCKS_TREE || process.env.PREFIX || root;
    const toolchain = browser ? await obtainToolchain(join(tree, 'lib/titan-browser/0.7')) : undefined;
    step('compiler services');
    const objects = new Map();
    this.worker = buildWorker(join(host, 'llvm'), objects);
    const query = buildQuery(join(host, 'clang'), objects);
    const layout = buildLayoutProbe(join(host, 'layout'), objects);
    this.base = createAbi3Base(join(root, 'inputs'), this.target, this.profile, distfiles, layout, toolchain);
    const {base, pack} = this.base;
    this.baseInventory = snapshot(pack);
    this.pack = pack;
    cpSync(pack, this.sdk, {recursive: true});
    put(join(this.sdk, 'build-profile'), this.profile + '\n');
    const exe = process.platform === 'win32' ? '.exe' : '';
    const bindir = text(process.env.LLVM_CONFIG || 'llvm-config', ['--bindir']);
    const clang = join(bindir, `clang${exe}`);
    const ar = join(bindir, `llvm-ar${exe}`);
    this.toolInventory = inventoryTools([this.worker, query, layout]);
    const sdkRoot = darwin
      ? (process.env.SDKROOT || (process.platform === 'darwin' ? text('xcrun', ['--show-sdk-path']) : ''))
      : '';
    if (darwin) this.darwinSdkRoot = sdkRoot;
    const winInclude = windows ? windowsIncludeDir(clang) : '';
    const systemIncludes = browser ? []
      : linux ? ['/usr/include/x86_64-linux-gnu', '/usr/include'].filter(existsSync)
      : darwin ? (sdkRoot ? [join(sdkRoot, 'usr/include')].filter(existsSync) : [])
      : (winInclude ? [winInclude] : []);
    const opensslMeta = !browser ? JSON.parse(readFileSync(join(root, 'inputs/openssl.json'), 'utf8')) : null;
    this.tools = {query, clang, ar, resources: text(clang, ['-print-resource-dir']), systemIncludes, ...toolchain,
      ...(darwin && opensslMeta?.libDirs?.length ? {extraLinkFlags: opensslMeta.libDirs} : {})};
    if (browser) {
      for (const name of browserAssets) copy(join('titan-runtime/browser', name), join(this.sdk, name));
      copy(join(base, 'lib/titan-browser/0.7/titan-sqlite3-service.wasm'), join(this.sdk, 'titan-sqlite3-service.wasm'));
      if (process.platform === 'win32') {
        const nativePrefix = process.env.TITAN_NATIVE_PREFIX || process.env.PREFIX;
        assert(nativePrefix && existsSync(join(nativePrefix, 'bin/titanc.exe')),
          'Windows browser SDK requires an installed native titanc.exe (set PREFIX or TITAN_NATIVE_PREFIX)');
        const jobOut = dir(join(root, 'windows-job'));
        const jobExe = join(dir(join(root, 'windows-job-bin')), 'titan-browser-job.exe');
        const mingwInc = windowsIncludeDir(clang);
        const jobEnv = {
          PATH: `${join(nativePrefix, 'bin')};${dirname(clang)}`,
          TITAN_ROOT: nativePrefix,
          TITAN_PATH_0_7: join(nativePrefix, 'lib/titan/0.7'),
          TITAN_CLANG: clang, TITAN_AR: ar, TITAN_LLD: process.env.LD_LLD || join(dirname(clang), 'ld.lld.exe'),
          TITAN_CLANG_RESOURCES: this.tools.resources,
          TITAN_SYSTEM_INCLUDES: mingwInc,
          ...(process.env.TEMP ? {TEMP: process.env.TEMP} : {}),
          ...(process.env.TMP ? {TMP: process.env.TMP} : {}),
          ...(process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {}),
          ...(process.env.WINDIR ? {WINDIR: process.env.WINDIR} : {}),
        };
        runNative(join(nativePrefix, 'bin/titanc.exe'), [
          '-q', '--target', 'windows', '--no-uv-bootstrap', '-t', resolve('titan-runtime/browser'),
          '-o', jobOut, '--exe', jobExe, '_titan_browser.windows_job',
        ], {cwd: root, env: jobEnv});
        // ABI 3 --exe embeds _titan_browser.windows_job directly into the executable (no separate DLL).
        copy(jobExe, join(this.prefix, 'bin/titan-browser-job.exe'));
        this.windowsNativePrefix = nativePrefix;
      }
      this.tools.sdk = this.sdk;
    } else {
      const support = `lib/lua/5.5/titan.${windows ? 'dll' : 'so'}`;
      copy(join(base, support), join(this.prefix, support));
      const helpers = join(this.prefix, 'libexec/titan/0.7');
      for (const tool of [this.worker, query]) copy(tool, join(helpers, basename(tool)));
      if (windows) {
        // The installer runs from here, and then from a copy, before or after Lua's own bin is on PATH.
        const winDlls = ['lua55.dll', 'libuv-1.dll', 'libllhttp-9.4.dll', 'libsqlite3-0.dll', ...opensslMeta.dlls];
        for (const dll of winDlls) copy(join(base, 'bin', dll), join(this.prefix, 'bin', dll));
      }
    }
    if (producer.image) {
      assert(browser && !producer.seed && !producer.native, 'S1 may only produce W2');
      this.runner = await openSeed(producer.image, this.worker);
    } else if (producer.seed) {
      this.runner = await openCompiler(join(producer.seed, 'bundle'), join(producer.seed, 'manifest.json'), producer.lock, this.worker);
    } else {
      const driver = join(producer.native, `bin/titanc${exe}`);
      const empty = dir(join(root, 'empty'));
      const lld = linux ? (process.env.LD_LLD || 'ld.lld') : (process.env.LD_LLD || '');
      this.native = (args, cwd) => runNative(driver, ['--target-pack', pack, ...args], {cwd, env: {
        ...process.env, TITAN_ROOT: empty, TITAN_PATH_0_7: empty, TITAN_BROWSER_SDK: this.sdk,
        TITAN_CLANG: clang, TITAN_AR: ar, TITAN_LLD: lld,
        ...(browser && {WASI_SDK_PATH: toolchain.wasi, WASM_OPT: toolchain.optimizer}),
        TITAN_CLANG_RESOURCES: this.tools.resources, TITAN_SYSTEM_INCLUDES: this.tools.systemIncludes.join(';'),
        TITAN_LLVM_WORKER: this.worker, TITAN_CLANG_WORKER: query,
        LUA_CPATH_5_5: join(producer.native, `lib/lua/5.5/?.${windows ? 'dll' : 'so'}`),
      }});
    }
  }

  // Only successful, fully inspected providers become inputs of another job.
  async compile(tag, tree, sources, args, library, support = false, dsymName = null) {
    const cwd = dir(join(this.root, 'jobs', tag));
    const src = dir(join(cwd, tree));
    for (const [name, path] of sources) copy(path, join(src, name));
    const out = join(cwd, 'out');
    const pathArg = p => this.runner ? toGuestPath(p) : p;
    const flags = ['--no-source-records', '-t', tree];
    if (this.ir) flags.push('--emit-llvm');
    if (this.layers.length) flags.push('--binary-root', pathArg(this.providers));
    if (support) {
      flags.push('--provider-support', pathArg(join(this.base.support, 'provider.tps')));
      if (this.linux) for (const name of ['ssl', 'crypto', 'rt']) flags.push('--export-lib', name);
      else if (this.darwin) for (const name of ['ssl', 'crypto']) flags.push('--export-lib', name);
    }
    if (this.runner) {
      const inputs = new Map();
      mounts(src, inputs, name => name.endsWith('.titan'));
      mounts(this.providers, inputs, name => !name.includes('.dSYM/'));
      if (support) mounts(this.base.support, inputs);
      const onDsym = this.darwin && dsymName ? (dsymPath, bundleName) => {
        const target = join(dir(out), bundleName);
        rmSync(target, {recursive: true, force: true});
        cpSync(dsymPath, target, {recursive: true});
      } : undefined;
      const request = {pack: this.pack, cwd, ...this.tools, inputs, approved: this.approved,
        ...(onDsym ? {dsymName, onDsym} : {}),
        args: [...flags, ...args], onTransfer: this.onTransfer, onOutput: compilerOutput};
      const {files: products, planned} = library ? await this.runner.provider(request) : {files: await this.runner(request)};
      for (const [path, data] of products) {
        const name = path.slice('/out/'.length);
        if (library ? ['.a', '.so', '.dll'].some(suffix => name === tag + suffix || name === tag + suffix + '.ttin')
            : !name.includes('/') && !name.startsWith('.')) {
          put(join(out, name), data);
        }
        if (this.ir && name.endsWith('.ll')) put(join(this.root, 'ir', tag, name), data);
      }
      return {out, planned};
    }
    const extraNative = [];
    if (this.darwin && this.tools.extraLinkFlags) {
      for (const flag of this.tools.extraLinkFlags) {
        if (flag.startsWith('-L')) extraNative.push('-L', flag.slice(2));
      }
    }
    const argv = args.map(arg => arg.startsWith('/out/') ? join(out, arg.slice(5)) : arg);
    this.native(['-o', out, ...flags, ...extraNative, ...argv], cwd);
    if (this.ir) for (const name of files(out)) if (name.endsWith('.ll')) copy(join(out, name), join(this.root, 'ir', tag, name));
    return {out};
  }

  async library(name, modules, support, subtree = name === 'titan' ? 'titan' : 'src/titan-compiler') {
    step(`compiling ${name}`, modules.length);
    const sources = files(subtree).filter(path => /\.(?:titan|h)$/.test(path)).map(path => [join(name, path), join(subtree, path)]);
    const {out, planned} = await this.compile(name, 'src', sources, ['--source-first', ...modules], true, support,
      this.darwin ? name + '.so' : null);
    const names = this.browser ? [name + '.a'] : this.windows ? [name + '.dll'] : [name + '.a', name + '.so'];
    const planDir = join(this.root, 'plans', name);
    step(`checking ${name}`);
    let plan;
    if (this.runner) {
      const admitted = this.producer.image ? admissions(planned, modules.length) : [];
      await audit(this.runner, this.pack, out, name, modules, planned, admitted, this.onTransfer);
      this.approved.push(...admitted);
      plan = [];
      for (const [member, bytes] of planned) {
        assert(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.o$/.test(member));
        put(join(planDir, member), bytes);
        plan.push(row(member, bytes));
      }
    } else {
      const baseline = this.producer.reference;
      plan = JSON.parse(readFileSync(join(baseline, 'plans', name + '.json')));
      const check = args => {
        const {stderr} = this.native(['--check-provider', '-v', '--provider-root', out, ...args], out);
        verifyNames([...stderr.matchAll(/^checked (.+)$/gm)].map(hit => hit[1]), modules);
      };
      if (this.windows) {
        check(['--', join(out, names[0])]);
      } else {
        const members = plan.flatMap(member => {
          const file = join(baseline, 'plans', name, member.name);
          assert.deepEqual(row(member.name, readFileSync(file)), member, 'changed reference plan');
          return ['--planned-member', file];
        });
        check([...members, '--', join(out, names[0])]);
        if (!this.browser) check(['--', ...names.map(file => join(out, file))]);
      }
    }
    put(join(this.root, 'plans', name + '.json'), JSON.stringify(plan) + '\n');
    for (const file of names) {
      copy(join(out, file), join(this.providers, file));
      this.archives.push(file);
      // A production compiler with an optimizer also writes small bodies that
      // importers may copy.
      const companion = file + '.ttin';
      if (existsSync(join(out, companion))) {
        copy(join(out, companion), join(this.providers, companion));
        this.companions.push(companion);
      }
    }
    if (this.darwin) {
      for (const file of names) {
        if (!file.endsWith('.so')) continue;
        const dsym = file + '.dSYM';
        const dsymPath = join(out, dsym);
        const dwarfPath = join(dsymPath, 'Contents', 'Resources', 'DWARF', file);
        assert(existsSync(dsymPath) && lstatSync(dsymPath).isDirectory() &&
          existsSync(dwarfPath) && lstatSync(dwarfPath).isFile(),
          `missing or incomplete Darwin provider companion bundle: ${dsym}`);
        cpSync(dsymPath, join(this.providers, dsym), {recursive: true});
        this.dsyms.push(dsym);
      }
    }
    this.layers.push({name, modules, plan});
  }

  async program(tag, sources, main, program, shared = false) {
    const {out} = await this.compile(tag, 'tools', sources,
      ['--exe', `/out/${program}`, ...(this.browser || this.windows || shared ? [] : ['--static']), main], false);
    if (!this.browser && !this.windows) chmodSync(join(out, program), 0o755);
    return join(out, program);
  }

  finish() {
    if (this.runner) assert(this.highWater.transfers > 0, 'missing compiler transport receipt');
    assert.deepEqual(snapshot(this.pack), this.baseInventory, 'base pack changed during SDK construction');
    assert.deepEqual(inventoryTools(this.toolInventory.map(tool => tool.name)), this.toolInventory, 'host service changed');
    for (const file of [...this.archives, ...this.companions]) copy(join(this.providers, file), join(this.sdk, file));
    for (const dsym of this.dsyms) cpSync(join(this.providers, dsym), join(this.sdk, dsym), {recursive: true});
    const {abiKey, buildKey} = sealProviders(this.sdk, this.archives);
    assert(abiKey.equals(this.base.abiKey), 'changed the target ABI while sealing providers');
    assert(!buildKey.equals(this.base.buildKey));
    return {target: this.target, profile: this.profile, abi: abiKey.toString('hex'), baseKey: this.base.buildKey.toString('hex'),
      installedKey: buildKey.toString('hex'), providers: this.layers, base: this.baseInventory,
      tools: this.toolInventory, support: snapshot(this.base.support), files: snapshot(this.prefix),
      highWater: this.highWater, ...(this.browser ? {} : {openssl: JSON.parse(readFileSync(join(this.root, 'inputs/openssl.json')))})};
  }
}

function windowsIncludeDir(clang) {
  const candidates = [
    process.env.MINGW_PREFIX && join(process.env.MINGW_PREFIX, 'include'),
    clang && join(dirname(dirname(clang)), 'include'),
    'C:/msys64/clang64/include',
  ];
  return candidates.find(dir => dir && existsSync(dir)) || '';
}

function inventoryTools(paths) {
  return paths.map(file => row(file, readFileSync(file)));
}

function launcher(stage) {
  const start = join(dir(join(stage.prefix, 'bin')), stage.windows ? 'titanc.exe' : 'titanc');
  if (stage.windows) {
    windowsLauncher({clang: stage.tools.clang, pack: stage.pack, work: join(stage.root, 'launcher'), name: 'titanc',
      out: start, query: true, resources: 'titanc.rc'});
    const env = {PATH: join(stage.base.base, 'bin'), SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      ...(process.env.WINDIR ? {WINDIR: process.env.WINDIR} : {})};
    assert.equal(resolve(text(start, ['--print-root'], {env})).toLowerCase(), resolve(stage.prefix).toLowerCase());
    assert.match(runNative(start, [''], {env}, 1).stderr, /cannot start '[^']*\\titanc-driver\.exe'/);
    return;
  }
  if (stage.darwin) {
    const sdkFlags = stage.darwinSdkRoot ? ['-isysroot', stage.darwinSdkRoot] : [];
    execFileSync(stage.tools.clang, ['-std=c11', '-D_DARWIN_C_SOURCE', '-DLUA_USE_MACOSX', '-DTITAN_BUILD_ABI3',
      ...sdkFlags, '-ffunction-sections', '-fdata-sections', '-Wl,-dead_strip', '-O2',
      `-I${stage.pack}/include/runtime`, `-I${stage.pack}/include/lua`, 'tools/titanc_start.c',
      join(stage.pack, 'lib/titan-runtime.a'), join(stage.pack, 'lib/liblua.a'), '-lm', '-o', start]);
  } else {
    execFileSync(stage.tools.clang, ['-std=c11', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3',
      '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections',
      process.env.LD_LLD ? `--ld-path=${process.env.LD_LLD}` : '-fuse-ld=lld', '-O2',
      `-I${stage.pack}/include/runtime`, `-I${stage.pack}/include/lua`, 'tools/titanc_start.c',
      join(stage.pack, 'lib/titan-runtime.a'), join(stage.pack, 'lib/liblua.a'), '-lm', '-ldl', '-o', start]);
  }
  // --print-root must work before there is a sibling, a provider or a PATH
  // from which to load one. Every other invocation needs the private driver.
  const env = {PATH: dir(join(stage.root, 'empty'))};
  assert.equal(text(start, ['--print-root'], {env}), stage.prefix);
  assert.match(runNative(start, [''], {env}, 1).stderr, /cannot start '[^']*\/titanc-driver'/);
}

function checkLua(stage) {
  const lua = process.env.LUA || (stage.windows ? 'lua.exe' : 'lua');
  const ext = stage.windows ? 'dll' : 'so';
  const script = `package.path = ''; package.cpath = arg[1] .. '/lib/lua/5.5/?.${ext}'
    require 'titan'
    local syntax = require 'titan-compiler.syntax'
    local name, required = syntax.normalize_import('string.titan')
    assert(name == 'titan.string' and required)
    assert(type(require('titan-compiler.driver').open) == 'function')
    collectgarbage('collect')
    assert(require('titan-compiler.syntax') == syntax)`;
  const env = {PATH: stage.windows ? `${join(stage.prefix, 'bin')};${join(stage.base.base, 'bin')}` : join(stage.root, 'empty'),
    TITAN_PATH_0_7: stage.sdk};
  if (stage.linux) env.LD_BIND_NOW = '1';
  if (stage.windows && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (stage.windows && process.env.WINDIR) env.WINDIR = process.env.WINDIR;
  execFileSync(lua, ['-E', '-', stage.prefix], {input: script, env});
}

async function checkDestination(stage, locked) {
  const {prefix, sdk, root, browser} = stage;
  const expected = sha('abc').replace(/../g, byte => `\\x${byte}`);
  const source = `local sha = import "titan-compiler.sha256"
function main(args: {string}): integer
  if #args > 0 then
    if args[1] == "--provider-error" then sha.Context():write("x", 0, 1) end
    const boxed: value = args[1]
    return boxed as integer
  end
  if sha.digest("abc") ~= "${expected}" then return 1 end
  return 37
end\n`;
  const app = dir(join(root, 'consumer'));
  put(join(app, 'main.titan'), source);
  if (browser) {
    const runner = await openCompiler(join(root, 'bundle'), join(root, 'manifest.json'), locked, stage.worker);
    for (const layer of stage.layers) {
      const original = stage.producer.reference || root;
      const planned = new Map(layer.plan.map(({name}) => [name, readFileSync(join(original, 'plans', layer.name, name))]));
      await audit(runner, sdk, sdk, layer.name, layer.modules, planned, [], stage.onTransfer);
    }
    const inputs = new Map([[join(app, 'main.titan'), source]]);
    mounts(stage.providers, inputs);
    const output = await runner({pack: sdk, sdk, inputs, ...stage.tools, cwd: app, onTransfer: stage.onTransfer,
      args: ['-t', '.', '--binary-root', toGuestPath(stage.providers), '--exe', '/out/run.mjs', 'main']});
    for (const [file, bytes] of output) if (file.startsWith('/out/run.')) put(join(app, basename(file)), bytes);
    await runBrowser(join(app, 'run.mjs'), 37);
    // Exercise the installed browser runner end-to-end (including bin/titan-browser-job.exe on Windows).
    const runnerEnv = process.platform === 'win32'
      ? {PATH: `${join(prefix, 'bin')};${join(stage.windowsNativePrefix, 'bin')}`,
         ...(process.env.TEMP ? {TEMP: process.env.TEMP} : {}),
         ...(process.env.TMP ? {TMP: process.env.TMP} : {}),
         ...(process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {}),
         ...(process.env.WINDIR ? {WINDIR: process.env.WINDIR} : {})}
      : {PATH: dir(join(root, 'runner-empty')), HOME: process.env.HOME, TMPDIR: process.env.TMPDIR};
    runNative(process.execPath, [join(sdk, 'titan-browser-run.mjs'), '--engine', 'node', '--timeout', '60000',
      '--grace', '0', '--root', app, join(app, 'run.mjs')], {cwd: app, env: runnerEnv}, 37);
  } else {
    checkLua(stage);
    const exeExt = stage.windows ? '.exe' : '';
    const tool = join(prefix, `bin/titanc${exeExt}`);
    const linker = stage.linux
      ? (process.env.LD_LLD || process.env.PATH.split(':').map(dir => join(dir, 'ld.lld')).find(existsSync))
      : stage.darwin ? (process.env.LD_LLD || text('xcrun', ['-f', 'ld']))
      : stage.windows ? (process.env.LD_LLD || join(dirname(stage.tools.clang), 'ld.lld.exe'))
      : '';
    if (stage.linux) assert(linker, 'native Linux destination requires LLD');
    const emptyPath = dir(join(root, 'empty'));
    // scripts/titan_install.lua starts the installer when nothing of Titan's is on PATH.
    const alone = {PATH: emptyPath, ...(stage.windows && {TITAN_PATH_0_7: '!\\..\\lib\\titan\\0.7',
      SystemRoot: process.env.SystemRoot || 'C:\\Windows'})};
    assert.match(runNative(join(prefix, 'bin', `titan-installer${exeExt}`), [], {env: alone}, 2).stderr, /^Usage: titan-installer /);
    // Compiler helpers on Windows link CLANG64 LLVM/Clang DLLs; keep toolchain bin
    // on PATH only for the compiler invocation, never for the compiled program.
    const runtimePath = stage.windows ? `${join(prefix, 'bin')};${join(stage.base.base, 'bin')}` : emptyPath;
    const toolPath = stage.windows ? `${runtimePath};${dirname(stage.tools.clang)}` : emptyPath;
    const darwinSsl = stage.darwin && stage.tools.extraLinkFlags?.length
      ? {OPENSSL_PREFIX: dirname(stage.tools.extraLinkFlags[0].slice(2))}
      : {};
    const env = {PATH: toolPath, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      TITAN_CLANG: stage.tools.clang, TITAN_CLANG_RESOURCES: stage.tools.resources,
      TITAN_SYSTEM_INCLUDES: stage.tools.systemIncludes.join(';'), TITAN_LLD: linker,
      TITAN_AR: stage.tools.ar, ...darwinSsl,
      ...(stage.darwin && stage.darwinSdkRoot ? {SDKROOT: stage.darwinSdkRoot} : {}),
      ...(stage.darwin && process.env.OPENSSL_PKG_CONFIG ? {OPENSSL_PKG_CONFIG: process.env.OPENSSL_PKG_CONFIG} : {}),
      ...(stage.windows && process.env.TEMP ? {TEMP: process.env.TEMP} : {}),
      ...(stage.windows && process.env.TMP ? {TMP: process.env.TMP} : {}),
      ...(stage.windows && process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {}),
      ...(stage.windows && process.env.WINDIR ? {WINDIR: process.env.WINDIR} : {})};
    for (const mode of stage.windows ? ['dynamic'] : ['static', 'dynamic']) {
      const exe = join(app, mode, `run${exeExt}`);
      runNative(tool, ['-t', '.', '-o', mode, ...(mode === 'static' ? ['--static'] : []), '--exe', exe, 'main'], {env, cwd: app});
      const execution = {cwd: app, env: {PATH: runtimePath, TITAN_PATH_0_7: sdk,
        ...(stage.windows && process.env.TEMP ? {TEMP: process.env.TEMP} : {}),
        ...(stage.windows && process.env.TMP ? {TMP: process.env.TMP} : {}),
        ...(stage.windows && process.env.SystemRoot ? {SystemRoot: process.env.SystemRoot} : {}),
        ...(stage.windows && process.env.WINDIR ? {WINDIR: process.env.WINDIR} : {})}};
      runNative(exe, [], execution, 37);
      const strict = runNative(exe, ['--bad-tag'], execution, 1).stderr;
      assert.match(strict, /expected (?:an )?integer/);
      assert.match(strict, /stack traceback:[\s\S]*main\.titan:\d+/);
      const trace = runNative(exe, ['--provider-error'], execution, 1).stderr;
      assert.match(trace, /sha256: invalid byte range/);
      assert.match(trace, /stack traceback:[\s\S]*sha256\.titan:\d+[\s\S]*main\.titan:\d+/);
      put(join(root, 'diagnostics', mode, 'strict.stderr'), strict);
      put(join(root, 'diagnostics', mode, 'provider.stderr'), trace);
    }
    if (stage.windows) {
      // Verify titanc.exe isolates TITAN_PATH_0_7 for titanc-driver.exe while
      // forwarding the caller's exact setting (including present-empty "") to titanc.titan.
      runNative(tool, ['-q', '--lint', '-t', '.', '--binary-root', sdk, 'main'],
        {cwd: app, env: {...env, TITAN_PATH_0_7: emptyPath}});
      const emptyLint = runNative(tool, ['-q', '--lint', '-t', '.', 'main'],
        {cwd: app, env: {...env, TITAN_PATH_0_7: '', TITAN_PATH: sdk}}, 1).stderr;
      assert.match(emptyLint, /titan-compiler\.sha256/);
      assert.doesNotMatch(emptyLint, /cannot load module 'titan\.dll'/);
      checkWindowsManifest(stage, tool, app, env);
    }
  }
}

// A program without a manifest gets its arguments in the machine's code page,
// which has no spelling for these. The caller's own manifest must win.
function checkWindowsManifest(stage, tool, app, env) {
  const argument = 'selected sdk é 東京';
  const bin = dirname(stage.tools.clang);
  const resources = file => text(join(bin, 'llvm-readobj.exe'), ['--coff-resources', file]);
  put(join(app, 'echo.titan'), `function main(args: {string}): integer
  if args[1] == ${JSON.stringify(argument)} then return 41 end
  return 1
end\n`);
  const link = (name, ...flags) => {
    const exe = join(app, `${name}.exe`);
    runNative(tool, ['-q', '-t', '.', '-o', name, ...flags, '--exe', exe, 'echo'], {env, cwd: app});
    return exe;
  };
  const exe = link('utf8');
  runNative(exe, [argument], {cwd: app, env: {...env, PATH: `${join(stage.prefix, 'bin')};${join(stage.base.base, 'bin')}`,
    TITAN_PATH_0_7: stage.sdk}}, 41);
  assert.match(resources(exe), /Type: MANIFEST \(ID 24\)[\s\S]*Language: \(ID 0\)/);
  const res = join(app, 'caller.res');
  execFileSync(join(bin, 'llvm-rc.exe'), ['/FO', res, resolve('vendor/windows-compiler/titanc.rc')],
    {cwd: resolve('vendor/windows-compiler')});
  const custom = resources(link('custom', `--ldflag=${res}`));
  assert.equal(custom.match(/Type: MANIFEST/g).length, 1);
  assert.match(custom, /Language: \(ID 1033\)/);
}

export async function buildSdk(root, target, profile, distfiles, producer) {
  const stage = new Destination(root, target, profile, producer);
  await stage.open(distfiles);
  await stage.library('titan', stdlib[target].split(' ').map(name => `titan.${name}`), true);
  await stage.library('titan-compiler', compiler, false);
  const tool = stage.browser ? 'compiler.mjs' : stage.windows ? 'titanc-driver.exe' : 'titanc-driver';
  const sources = files('tools').filter(name => name.endsWith('.titan')).map(name => [name, join('tools', name)]);
  step('compiling titanc');
  const program = await stage.program('compiler', sources, stage.browser ? 'titanc_runner' : 'titanc', tool);
  let locked;
  step('assembling the SDK');
  if (stage.browser) {
    const bundle = dir(join(root, 'bundle'));
    const images = readdirSync(dirname(program)).filter(name => name.startsWith('compiler.'));
    assert(images.includes('compiler.wasm.map'), 'missing portable compiler source map');
    for (const name of images) {
      assert(imageName.test(name), 'unrecognized portable compiler companion: ' + name);
      copy(join(dirname(program), name), join(bundle, name));
    }
    const manifest = join(root, 'manifest.json');
    locked = createSeedManifest(bundle, manifest);
  } else {
    launcher(stage);
    copy(program, join(stage.prefix, 'bin', tool));
    const installer = stage.windows ? 'titan-installer.exe' : 'titan-installer';
    copy(await stage.program('installer', sources, 'titan_installer', installer), join(stage.prefix, 'bin', installer));
  }
  const result = stage.finish();
  step('testing the SDK');
  await checkDestination(stage, locked);
  return {...result, manifest: locked, ...(stage.ir && {ir: snapshot(join(root, 'ir'))}),
    ...(!stage.browser && {diagnostics: snapshot(join(root, 'diagnostics'))})};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , action, input, output, digest] = process.argv;
  let job;
  if (action === 'stage') {
    job = JSON.parse(readFileSync(input));
    assert.equal(job.source, sourceDigest(), 'the selected stage sources differ from the bootstrap inventory');
  } else {
    assert(action === 'build' && output && /^[a-f0-9]{64}$/.test(digest),
      'usage: bootstrap_sdk.mjs build native|linux|darwin|windows|browser NEW_DIR EXPECTED_SEED_SHA256');
    const resolvedTarget = input === 'native'
      ? (process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : 'linux')
      : input;
    const root = resolve(output);
    dir(dirname(root));
    mkdirSync(root, {mode: 0o700});
    job = {root, target: resolvedTarget, profile: process.env.TITAN_BUILD_PROFILE || 'production', source: sourceDigest(),
      distfiles: resolve(process.env.TITAN_DISTFILES || 'distfiles'), producer: {seed: resolve('bootstrap/verified'), lock: digest}};
  }
  const {root, target, profile, distfiles, producer} = job;
  startProgress(target);
  try {
    const receipt = await buildSdk(root, target, profile, distfiles, producer);
    assert.equal(job.source, sourceDigest(), 'source changed during SDK construction');
    put(join(root, 'receipt.json'), JSON.stringify({...receipt, source: job.source, producer}, null, 2) + '\n');
  } catch (error) {
    finishProgress(false); // Node prints the error after this.
    if (!(error instanceof ToolchainError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  finishProgress(true);
}
