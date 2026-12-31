// Run from the composed release sources, never the output tree. All compiler
// images and receipts belong to a fresh, external workspace, including S0.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {findTools, ToolchainError} from './browser_toolchain.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const dir = path => { mkdirSync(path, {recursive: true}); return path; };
const bin = (prefix, name) => join(prefix, 'bin', name);
const jobs = process.env.TITAN_JOBS || '4';
const basePath = process.env.BOOTSTRAP_PATH || '/usr/bin:/bin';
const ref = '0b9b49cf4a2c9229fc052d6716e1528b2f23e91a';
const source = realpathSync('.');

function record(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
}

function inventory(root, paths) {
  return paths.sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    assert(stat.isFile() && stat.size > 0, `not a populated file: ${path}`);
    return {name, bytes: stat.size, sha256: digest(readFileSync(path))};
  });
}

// Deliberately enumerate, not filter, the host settings. No path to an
// installed compiler, Lua module search overrides or jobserver can leak in.
// Titan 0.6.7 accepts only Binaryen 133, and Titan itself only 134: a stage that
// links for the browser names its `optimizer`, 'bootstrap-binaryen' or 'binaryen'.
function environment(root, optimizer) {
  const home = dir(join(root, 'home'));
  const env = {PATH: basePath, HOME: home, TMPDIR: dir(join(root, 'tmp')), XDG_CACHE_HOME: dir(join(home, 'cache')),
    LC_ALL: 'C', TZ: 'UTC', SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH || '0', TITAN_JOBS: jobs,
    CCACHE_DISABLE: '1', TITAN_PROBE_CACHE_DISABLE: '1', TITAN_NODE: process.execPath,
    TITAN_OFFLINE: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
  for (const key of ['OPENSSL_PKG_CONFIG', 'LD_LLD']) if (process.env[key]) env[key] = resolve(process.env[key]);
  if (optimizer) {
    const tools = findTools(['wasi-sdk', optimizer]);
    env.WASI_SDK_PATH = tools['wasi-sdk'];
    env.WASM_OPT = tools[optimizer];
  }
  return env;
}

function commands(root, env) {
  const log = join(root, 'commands.log');
  return (program, argv, cwd = root, capture = false) => {
    const fd = openSync(log, 'a');
    try {
      writeFileSync(fd, JSON.stringify({cwd, program, argv}) + '\n');
      const output = execFileSync(program, argv, {cwd, env, stdio: ['ignore', capture ? 'pipe' : fd, fd], encoding: 'utf8'});
      if (capture) { writeFileSync(fd, output); return output.trimEnd(); }
    } catch (error) {
      throw new Error(`${program} failed; see ${log}`, {cause: error});
    } finally { closeSync(fd); }
  };
}

// The historical S0 needs a mirror of its rocks, and LuaFileSystem to make it. The
// rocks of this release need no other rock, so anything else gets an empty server.
function prepare(root, distfiles, historical) {
  const prefix = dir(join(root, 'prefix'));
  const env = environment(root, historical && 'bootstrap-binaryen');
  env.PATH = `${bin(prefix, '')}:${basePath}`;
  env.TITAN_BUILD_PROFILE = 'validation';
  const run = commands(root, env);
  const lock = readFileSync('scripts/bootstrap_inputs.tsv');
  assert.equal(digest(lock), 'f255581a3a8f5122a8a66fc36ea9053b4d521a9a6ba75bad441a8051ae206df3', 'invalid S0 lock');
  const pins = new Map(lock.toString().trimEnd().split('\n').slice(1).map(row => {
    const [hash, file] = row.split('\t');
    return [file, hash];
  }));
  const admit = (name, folder) => {
    const file = join(distfiles, name);
    assert(lstatSync(file).isFile(), `not an ordinary input: ${name}`);
    const data = readFileSync(file);
    assert.equal(digest(data), pins.get(name), `distfile digest mismatch: ${name}`);
    const out = join(folder, name);
    writeFileSync(out, data, {flag: 'wx'});
    return out;
  };
  const rock = admit('titan-0.6.7-1.src.rock', root);
  const tools = dir(join(root, 'tools'));
  run('unzip', ['-q', rock, 'titan/*', '-x', 'titan/*/.git', '-d', tools]);
  const tree = join(tools, 'titan');
  admit('luarocks-3.13.0.tar.gz', tree);
  run('make', ['-C', tree, `-j${jobs}`, `PREFIX=${prefix}`, `ROCKS_TREE=${prefix}`, 'LUA_PLATFORM=linux', 'luarocks']);
  const flags = ['--lua-version', '5.5', '--lua-dir', prefix, '--tree', prefix];
  const rocks = bin(prefix, 'luarocks');
  const mirror = join(root, 'mirror');
  if (historical) {
    const lfs = admit('luafilesystem-1.9.0-1.src.rock', root);
    run(rocks, [...flags, '--only-server', pathToFileURL(dir(join(root, 'empty'))).href,
      'install', lfs, '--deps-mode=one', '--no-doc'], env.TMPDIR);
    run(bin(prefix, 'lua'), ['-E', resolve('scripts/bootstrap_mirror.lua'), distfiles, mirror]);
  } else dir(mirror);
  run(bin(prefix, 'luarocks-admin'), ['make_manifest', mirror, '--deps-mode=one']);
  const server = pathToFileURL(mirror).href;
  const files = ['bin/lua', 'bin/luarocks', 'lib/liblua.a', 'src/lua-5.5.1/lobject.h'];
  if (historical) {
    const bundle = join(distfiles, 'libbacktrace.bundle');
    assert(lstatSync(bundle).isFile(), 'expected an ordinary historical libbacktrace bundle');
    const heads = run('git', ['bundle', 'list-heads', bundle], root, true).split('\n');
    assert(heads.includes(`${ref} HEAD`) && heads.every(line => line.startsWith(`${ref} `)), 'wrong libbacktrace bundle');
    env.LIBBT_URL = bundle;
    env.MAKEFLAGS = [`-j${jobs}`, ...[['LIBUV', 'libuv-v1.53.0'], ['LLHTTP', 'llhttp-release-v9.4.4'],
      ['SQLITE3', 'sqlite-autoconf-3540100']].map(([key, stem]) =>
      `${key}_URL=${pathToFileURL(join(distfiles, `${stem}.tar.gz`)).href}`)].join(' ');
    run(rocks, [...flags, '--only-server', server, 'install', 'titan-browser', '0.6.7-1', '--deps-mode=one'], env.TMPDIR);
    assert.equal(realpathSync(run(bin(prefix, 'titanc'), ['--print-root'], root, true)), prefix);
    files.push('lib/lua/5.5/lfs.so', 'bin/titanc', 'lib/titan/0.6/titan.a', 'lib/titan/0.6/titan.so', 'lib/lua/5.5/titan.so',
      'lib/titan-browser/0.6/titan.a', 'lib/browser/liblua.a', 'lib/browser/liblua-config.txt');
  }
  const packages = run(rocks, [...flags, 'list', '--porcelain'], root, true).split('\n').filter(Boolean);
  const installed = packages.map(line => line.split('\t').slice(0, 2).join('-')).sort();
  const expected = readdirSync(mirror).filter(name => name.endsWith('.src.rock')).map(name => name.slice(0, -9)).sort();
  assert.deepEqual(installed, expected);
  run(bin(prefix, 'lua'), ['-E', '-e', `
    assert(_VERSION == 'Lua 5.5')
    for _, name in ipairs(${historical ? "{'lfs','luv','titan','lpeglabel','inspect','argparse','titan-compiler.driver'}" : '{}'}) do
      local path = package.searchpath(name, package.path) or assert(package.searchpath(name, package.cpath))
      assert(path:sub(1, #arg[1] + 1) == arg[1] .. '/', name .. ': ' .. path)
      assert(require(name))
      print(name, path)
    end`, '-', prefix]);
  record(join(root, 'receipt.json'), {stage: historical ? 'S0' : 'LuaRocks', packages, files: inventory(prefix, files),
    inputs: Object.fromEntries(pins), mirror: inventory(mirror, expected.map(name => name + '.src.rock')),
    ...(historical && {libbacktraceRevision: ref, libbacktraceBundle: digest(readFileSync(env.LIBBT_URL))})});
  return prefix;
}

function privateSeed(root, prefix, sourceHash, selected) {
  const env = environment(root, 'bootstrap-binaryen');
  env.PATH = `${bin(prefix, '')}:${basePath}`;
  env.TITAN_BUILD_PROFILE = 'validation';
  const run = commands(root, env);
  const src = dir(join(root, 'source'));
  for (const name of selected) {
    if (!/^(?:bootstrap\/s1|src\/titan-compiler|tools)\//.test(name)) continue;
    const file = join(src, name);
    dir(dirname(file));
    copyFileSync(name, file);
  }
  const compiler = bin(prefix, 'titanc');
  const args = ['-q', '-t', 'bootstrap/s1;src;tools', '-T', 'browser'];
  run(compiler, [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.build', 'titan-compiler.driver', 'titanc_host', 'titanc', 'titanc_seed'], src);
  const out = join(root, 'out');
  run(compiler, [...args, `-j${jobs}`, '-o', out, '--exe', join(out, 'compiler.mjs'), 'titanc_seed'], src);
  const files = readdirSync(out).filter(name => /^compiler\.(?:mjs|worker\.mjs|sqlite3\.wasm|wasm(?:\.trace|\.map)?)$/.test(name));
  for (const name of ['compiler.mjs', 'compiler.wasm', 'compiler.wasm.map', 'compiler.wasm.trace']) {
    assert(files.includes(name), 'missing S1 ' + name);
  }
  record(join(root, 'receipt.json'), {stage: 'S1', source: sourceHash,
    producer: digest(readFileSync(join(dirname(prefix), 'receipt.json'))), files: inventory(out, files)});
  return join(out, 'compiler.mjs');
}

const order = ['s0', 's1', 'w2', 'w3', 's2', 's3', 'regen'];
const json = file => JSON.parse(readFileSync(file));
const receipt = path => join(path, 'receipt.json');

export async function verifyProof(root, expected) {
  const {verifySeed} = await import('./seed_integrity.mjs');
  const {sourceDigest} = await import('./bootstrap_sdk.mjs');
  const bytes = readFileSync(join(root, 'proof.json'));
  assert.equal(digest(bytes), expected, 'bootstrap proof digest mismatch');
  const proof = JSON.parse(bytes);
  assert(proof.format === 1 && proof.compiler === '0.7.5' && proof.abi === 3 &&
    proof.transport === 'TS1' && ['validation', 'production'].includes(proof.profile), 'incorrect bootstrap proof');
  for (const key of ['linux', 'browser']) assert.match(proof.targets[key], /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(proof.receipts), order, 'incomplete bootstrap stage ledger');
  for (const hash of Object.values(proof.receipts)) assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(proof.source, sourceDigest(), 'compiler source or recipe differs from verified bootstrap');
  verifySeed(join(root, 'bundle'), join(root, 'manifest.json'), proof.manifest);
  return proof;
}

// The historical SDK is not a host service or target input after S1. Use a
// fresh Lua + LuaRocks pair to test the SDK with and for real post-installation.
function hostLua(root, distfiles) {
  return prepare(root, distfiles, false);
}

async function prove(work, distfiles, image, sourceHash) {
  const {compareTrees, sourceDigest, sourceFiles, snapshot} = await import('./bootstrap_sdk.mjs');
  const {verifySeed} = await import('./seed_integrity.mjs');
  const profile = process.env.TITAN_BUILD_PROFILE || 'production';
  assert(['production', 'validation'].includes(profile));
  const tools = hostLua(dir(join(work, 'tools')), distfiles);
  const lua = bin(tools, 'lua');
  const admissions = {};
  const remember = name => {
    const file = receipt(join(work, name));
    const data = readFileSync(file);
    admissions[name] = digest(data);
    return JSON.parse(data);
  };
  remember('s0');
  const old = remember('s1');
  assert.equal(old.producer, admissions.s0, 'S0 receipt changed after S1');
  assert.equal(old.source, sourceHash, 'S1 source inventory changed');
  const next = (name, target, producer) => {
    console.log(`Building ${name} (${target}, ${profile})`);
    const root = dir(join(work, name));
    const browser = target === 'browser';
    const env = environment(root, browser && 'binaryen');
    env.LUA = lua;
    const run = commands(root, env);
    const src = dir(join(root, 'source'));
    for (const input of sourceFiles()) {
      const path = join(src, input);
      dir(dirname(path));
      copyFileSync(input, path);
    }
    if (producer.image) {
      assert.deepEqual(old.files, inventory(dirname(image), old.files.map(f => f.name)), 'private S1 image changed');
    }
    const request = join(root, 'request.json');
    record(request, {root, target, profile, producer, distfiles, source: sourceHash});
    run(process.execPath, ['scripts/bootstrap_sdk.mjs', 'stage', request], src);
    const result = remember(name);
    assert.equal(result.target, target);
    assert.equal(result.profile, profile);
    assert.equal(result.source, sourceHash);
    assert.deepEqual(result.producer, producer);
    const prefix = join(root, 'prefix');
    assert.deepEqual(snapshot(prefix), result.files, 'SDK changed before publication');
    if (browser) verifySeed(join(root, 'bundle'), join(root, 'manifest.json'), result.manifest);
    // Publish with the installer of this SDK, or of the native one that built it.
    // W2 and W3 come before there is one.
    const installer = browser ? producer.native && bin(producer.native, 'titan-installer') : bin(prefix, 'titan-installer');
    if (!installer) return {root, prefix, result};
    const sdk = dir(join(root, 'installed'));
    const owner = dir(join(root, 'package', browser ? 'titan-browser' : 'titan', '0.7.5-1'));
    cpSync(prefix, join(owner, 'titan-sdk'), {recursive: true});
    run(installer, ['publish', owner, sdk, tools, bin(tools, 'luarocks')], src);
    const list = `lib/${browser ? 'titan-browser' : 'titan'}/0.7/sdk-files`;
    assert.deepEqual(snapshot(sdk).filter(file => file.name !== list), result.files, 'publication differs from staged SDK');
    if (!browser) assert.equal(run(bin(sdk, 'titanc'), ['--print-root'], root, true), sdk);
    return {root, prefix, sdk, result};
  };
  const equal = (a, b, browser) => {
    if (browser) {
      compareTrees(join(a.root, 'bundle'), join(b.root, 'bundle'));
      assert.equal(a.result.manifest, b.result.manifest, 'different W manifests');
    }
    compareTrees(join(a.root, 'providers'), join(b.root, 'providers'));
    compareTrees(a.prefix, b.prefix);
    assert.deepEqual(a.result.providers, b.result.providers, 'provider owners or ordered object plan changed');
    assert.equal(a.result.abi, b.result.abi);
    assert.equal(a.result.baseKey, b.result.baseKey);
    assert.equal(a.result.installedKey, b.result.installedKey);
    if (!browser) {
      compareTrees(join(a.root, 'ir'), join(b.root, 'ir'));
      compareTrees(join(a.root, 'diagnostics'), join(b.root, 'diagnostics'));
    }
  };
  const seed = stage => ({seed: stage.root, lock: stage.result.manifest});
  const w2 = next('w2', 'browser', {image});
  const w3 = next('w3', 'browser', seed(w2));
  equal(w2, w3, true);
  const s2 = next('s2', 'linux', {...seed(w3), ir: true});
  const s3 = next('s3', 'linux', {native: s2.sdk, reference: s2.root, ir: true});
  equal(s2, s3, false);
  const regenerated = next('regen', 'browser', {native: s3.sdk, reference: w3.root});
  equal(w3, regenerated, true);
  assert.equal(sourceDigest(), sourceHash, 'source changed during bootstrap');
  const candidate = dir(join(work, 'candidate'));
  cpSync(join(w3.root, 'bundle'), join(candidate, 'bundle'), {recursive: true});
  copyFileSync(join(w3.root, 'manifest.json'), join(candidate, 'manifest.json'));
  const proof = {format: 1, compiler: '0.7.5', abi: 3, profile, source: sourceHash, manifest: w3.result.manifest,
    receipts: admissions, targets: {browser: w3.result.installedKey, linux: s3.result.installedKey},
    transport: 'TS1', host: {node: process.version, arch: process.arch, platform: process.platform}};
  record(join(candidate, 'proof.json'), proof);
  const proofHash = digest(readFileSync(join(candidate, 'proof.json')));
  await verifyProof(candidate, proofHash);
  const verified = join(work, 'verified');
  renameSync(candidate, verified);
  console.log(`Verified ${verified}, proof SHA-256 ${proofHash}`);
  return verified;
}

export function external(path) {
  assert(path, 'an explicit new workspace outside the source tree is required');
  const output = join(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  assert(relative(source, output).startsWith('../'), 'bootstrap workspace must be outside the source tree');
  assert(!lstatSync(output, {throwIfNoEntry: false}), `destination already exists: ${output}`);
  return output;
}

async function main([command, workspace, inputs, candidate, lock, rocks, ...extra]) {
  assert(process.platform === 'linux' && process.arch === 'x64',
    'historical seven-stage bootstrap requires linux x64 (install released source rocks on macOS/Windows)');
  assert(workspace && inputs && !extra.length, 'usage: bootstrap_stage.mjs prepare|s0|s1|full|check NEW_WORKSPACE DISTFILES [VERIFIED PROOF_SHA256 ROCKS]');
  const output = external(workspace);
  if (command === 'update') {
    // M5 permits only an explicit external export. Never replace the working
    // tree or promote anything as a side effect of full, check or install.
    assert(candidate && !lock && !rocks, 'update NEW_EXTERNAL_DESTINATION VERIFIED PROOF_SHA256');
    await verifyProof(inputs, candidate);
    const stage = mkdtempSync(output + '.stage-');
    try {
      for (const name of ['bundle', 'manifest.json', 'proof.json']) cpSync(join(inputs, name), join(stage, name), {recursive: true});
      await verifyProof(stage, candidate);
      renameSync(stage, output);
    } finally { rmSync(stage, {recursive: true, force: true}); }
    return;
  }
  const check = command === 'check';
  assert(['prepare', 's0', 's1', 'full', 'check'].includes(command));
  assert(check ? candidate && lock && rocks : !candidate && !lock && !rocks, 'check requires the verified seed, proof digest and both rocks');
  assert.match(jobs, /^[1-9]\d*$/);
  assert(basePath.split(':').every(path => path.startsWith('/')), 'BOOTSTRAP_PATH must contain only absolute directories');
  const distfiles = realpathSync(inputs);
  assert(!/[\s;:$]/.test(distfiles + output), 'historical MAKEFLAGS require simple absolute paths');
  if (command !== 'prepare') {
    // Say now what is missing, not after the first stages.
    try { findTools(['wasi-sdk', 'bootstrap-binaryen', ...(command === 'full' || check ? ['binaryen'] : [])]); }
    catch (error) {
      if (!(error instanceof ToolchainError)) throw error;
      console.error(error.message);
      process.exit(1);
    }
  }
  if (check) {
    const verified = await verifyProof(candidate, lock);
    assert.equal(verified.profile, process.env.TITAN_BUILD_PROFILE || 'production', 'bootstrap profile differs from proof');
    const {auditRocks} = await import('./pack_source_rocks.mjs');
    const rows = auditRocks(rocks, candidate, verified.manifest);
    const release = json(join(rocks, 'release.json'));
    assert.equal(release.proof, lock, 'source rocks came from a different bootstrap proof');
    assert.equal(release.manifest, verified.manifest);
    assert.equal(release.source, verified.source);
    assert.deepEqual(release.rows.map(({installed, ...row}) => {
      assert(Number.isSafeInteger(installed) && installed > 0, 'missing offline installation receipt');
      return row;
    }), rows, 'packed source rock bytes changed after installation');
  }
  mkdirSync(output, {mode: 0o700});
  const prefix = prepare(dir(join(output, command === 'prepare' ? 'lua' : 's0')), distfiles, command !== 'prepare');
  if (command === 'prepare' || command === 's0') return;
  const {sourceDigest, sourceFiles} = await import('./bootstrap_sdk.mjs');
  const hash = sourceDigest();
  const image = privateSeed(dir(join(output, 's1')), prefix, hash, sourceFiles());
  assert.equal(sourceDigest(), hash, 'source changed while building S1');
  if (command === 's1') return;
  const fresh = await prove(output, distfiles, image, hash);
  if (check) {
    const {compareTrees} = await import('./bootstrap_sdk.mjs');
    const expected = await verifyProof(candidate, lock);
    compareTrees(join(candidate, 'bundle'), join(fresh, 'bundle'));
    const result = json(join(fresh, 'proof.json'));
    assert.equal(result.manifest, expected.manifest);
    assert.deepEqual(result.targets, expected.targets);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main(process.argv.slice(2));
