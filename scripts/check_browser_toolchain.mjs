#!/usr/bin/env node
// Which browser tools an SDK build selects, and how it downloads missing ones,
// with stand-ins for the tools and a local server for their archives.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [, , outRoot] = process.argv;
assert(outRoot, 'usage: check_browser_toolchain.mjs OUT');
mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'tools-'));
const host = `${process.platform}-${process.arch}`;

const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); chmodSync(file, mode); };
const tool = (file, banner) => put(file, `#!/bin/sh\necho '${banner}'\n`, 0o755);
function wasi(dir, version = '34.0\nllvm-version: 23.1.0\n') {
  put(join(dir, 'VERSION'), version);
  tool(join(dir, 'bin/clang-23'), 'clang version 23.1.0');
  rmSync(join(dir, 'bin/clang'), { force: true });
  symlinkSync('clang-23', join(dir, 'bin/clang'));
  for (const name of ['wasm-ld', 'llvm-ar', 'llvm-ranlib']) tool(join(dir, 'bin', name), name);
  mkdirSync(join(dir, 'share/wasi-sysroot'), { recursive: true });
  return dir;
}
function binaryen(dir, version = 134) {
  tool(join(dir, 'bin/wasm-opt'), `wasm-opt version ${version}`);
  tool(join(dir, 'bin/wasm-dis'), 'unused');
  put(join(dir, 'lib/libbinaryen.a'), 'unused');
  return join(dir, 'bin/wasm-opt');
}

// The archives, and a copy of the script that is pinned to them.
let requests = 0, served = new Map();
const server = createServer((request, response) => {
  ++requests;
  const body = served.get(request.url);
  response.writeHead(body ? 200 : 404).end(body);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const pack = (name, make) => {
  const dir = join(root, 'archives', name);
  make(join(dir, 'top'));
  const made = spawnSync('tar', ['-czf', join(dir, 'a.tar.gz'), '-C', dir, 'top']);
  assert.equal(made.status, 0, String(made.stderr));
  return readFileSync(join(dir, 'a.tar.gz'));
};
const archives = { 'wasi-sdk': pack('wasi-sdk', wasi), binaryen: pack('binaryen', binaryen),
  'bootstrap-binaryen': pack('bootstrap-binaryen', dir => binaryen(dir, 133)) };
const script = join(root, 'repo/scripts/browser_toolchain.mjs');
for (const name of ['browser_toolchain.mjs', 'bootstrap_progress.mjs']) {
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(join(import.meta.dirname, name), join(root, 'repo/scripts', name));
}
const pin = (changes = {}) => {
  served = new Map(Object.entries(archives).map(([name, bytes]) => [`/${name}`, bytes]));
  put(join(root, 'repo/vendor/browser-toolchain/dependencies.tsv'), Object.entries(archives).map(([name, bytes]) =>
    [name, '1', host, changes[name] || createHash('sha256').update(bytes).digest('hex'), `${base}/${name}`].join('\t') + '\n').join(''));
};
pin();

let count = 0;
const fresh = () => join(root, `sdk-${++count}`);
const run = (sdk, env = {}, names = []) => new Promise(done => {
  const child = spawn(process.execPath, [script, sdk, ...names],
    { env: { PATH: '/usr/bin:/bin', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', text => { stdout += text; });
  child.stderr.on('data', text => { stderr += text; });
  child.on('close', status => done({ status, stdout, stderr }));
});
const selected = result => {
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(result.stdout.trimEnd().split('\n').map(line => line.split('=')));
};
const refused = (result, ...patterns) => {
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, '');
  assert(!/\n\s+at /.test(result.stderr), `a stack trace:\n${result.stderr}`);
  for (const pattern of patterns) assert.match(result.stderr, pattern);
};
// Machines that have the real one there select it, before any download.
const opt = existsSync('/opt/wasi-sdk');

const cases = [
  ['cli.browser_toolchain.test_missing_tools_are_downloaded_once', async () => {
    const sdk = fresh(), tools = join(sdk, 'toolchain');
    // The 130 of a Linux distribution must not stand in the way.
    binaryen(join(root, 'distribution'), 130);
    const env = { PATH: `${join(root, 'distribution/bin')}:/usr/bin:/bin` };
    const first = selected(await run(sdk, env));
    assert.equal(first.WASM_OPT, join(tools, 'binaryen/bin/wasm-opt'));
    assert.equal(first.WASI_SDK_PATH, opt ? '/opt/wasi-sdk' : join(tools, 'wasi-sdk'));
    if (!opt) assert.equal(readlinkSync(join(tools, 'wasi-sdk/bin/clang')), 'clang-23');
    assert.deepEqual(readdirSync(join(tools, 'binaryen'), { recursive: true }).sort(), ['.titan-managed', 'bin', 'bin/wasm-opt', 'lib']);
    assert(!readdirSync(tools).some(name => name.startsWith('.stage')), 'a stage was left');
    const before = requests;
    // An installation without a network reuses them.
    assert.deepEqual(selected(await run(sdk, { ...env, TITAN_OFFLINE: '1' })), first);
    assert.equal(requests, before);
  }],
  ['cli.browser_toolchain.test_offline_names_everything_that_is_missing', async () => {
    const sdk = fresh(), before = requests;
    const env = { PATH: `${join(root, 'distribution/bin')}:/usr/bin:/bin`, TITAN_OFFLINE: '1' };
    refused(await run(sdk, env), /Binaryen 134 is required, but .*distribution\/bin\/wasm-opt is wasm-opt version 130/,
      /set BINARYEN_ROOT/, /Without TITAN_OFFLINE=1, Titan downloads it/, ...(opt ? [] : [/wasi-sdk 34 is required/, /set WASI_SDK_PATH/]));
    assert.equal(requests, before);
    assert(!existsSync(sdk));
  }],
  ['cli.browser_toolchain.test_the_environment_wins_or_fails', async () => {
    const sdk = fresh();
    const good = { WASI_SDK_PATH: wasi(join(root, 'mine')), BINARYEN_ROOT: join(root, 'my-binaryen') };
    const mine = binaryen(good.BINARYEN_ROOT);
    selected(await run(sdk, { WASI_SDK_PATH: good.WASI_SDK_PATH })); // Fills the cache with Binaryen.
    assert.deepEqual(selected(await run(sdk, good)), { WASI_SDK_PATH: good.WASI_SDK_PATH, WASM_OPT: mine });
    // A plain name comes from PATH.
    assert.equal(selected(await run(sdk, { ...good, WASM_OPT: 'wasm-opt', PATH: `${dirname(mine)}:/usr/bin:/bin` })).WASM_OPT, mine);
    const before = requests;
    for (const [version, pattern] of [['33.0\n', /mine-33 is wasi-sdk 33\.0/], ['340.1\n', /mine-340 is wasi-sdk 340\.1/]]) {
      const dir = wasi(join(root, `mine-${parseInt(version, 10)}`), version);
      refused(await run(sdk, { ...good, WASI_SDK_PATH: dir }), pattern, /the environment selects another/);
    }
    assert.equal(selected(await run(sdk, { ...good, WASI_SDK_PATH: wasi(join(root, 'bare'), '34\n') })).WASI_SDK_PATH, join(root, 'bare'));
    refused(await run(sdk, { ...good, WASI_SDK_PATH: join(root, 'absent') }), /absent has no VERSION file/);
    refused(await run(sdk, { ...good, BINARYEN_ROOT: join(root, 'distribution') }), /version 130/);
    refused(await run(sdk, { ...good, WASM_OPT: join(root, 'absent/wasm-opt') }), /absent\/wasm-opt does not run/);
    assert.equal(requests, before);
  }],
  ['cli.browser_toolchain.test_path_needs_the_right_release', async () => {
    const dirs = [wasi(join(root, 'p33'), '33.0\n'), wasi(join(root, 'p340'), '340.1\n'), wasi(join(root, 'p34'))];
    const PATH = [...dirs.map(dir => join(dir, 'bin')), join(root, 'my-binaryen/bin'), '/usr/bin', '/bin'].join(':');
    binaryen(join(root, 'my-binaryen'));
    const before = requests;
    assert.deepEqual(selected(await run(fresh(), { PATH })), { WASI_SDK_PATH: dirs[2], WASM_OPT: join(root, 'my-binaryen/bin/wasm-opt') });
    assert.equal(requests, before);
  }],
  ['cli.browser_toolchain.test_a_bad_download_installs_nothing', async () => {
    const sdk = fresh(), env = { WASI_SDK_PATH: wasi(join(root, 'mine')) };
    const nothing = () => assert.deepEqual(readdirSync(join(sdk, 'toolchain')), []);
    pin({ binaryen: '0'.repeat(64) });
    refused(await run(sdk, env), /cannot download http.*\/binaryen: its SHA-256 is [0-9a-f]{64}, not 0{64}/, /set BINARYEN_ROOT/);
    nothing();
    pin();
    served.delete('/binaryen');
    refused(await run(sdk, env), /HTTP status 404/);
    nothing();
    const right = archives.binaryen;
    archives.binaryen = archives['bootstrap-binaryen'];
    pin();
    refused(await run(sdk, env), /the download of Binaryen 134 cannot be used: .* is wasm-opt version 133/);
    nothing();
    archives.binaryen = right;
    pin();
    selected(await run(sdk, env));
  }],
  ['cli.browser_toolchain.test_only_marked_directories_are_replaced', async () => {
    const sdk = fresh(), env = { WASI_SDK_PATH: wasi(join(root, 'mine')) }, target = join(sdk, 'toolchain/binaryen');
    put(join(target, 'notes.txt'), 'mine');
    const before = requests;
    refused(await run(sdk, env), /toolchain\/binaryen is not Binaryen 134, and Titan did not put it there/);
    assert.equal(readFileSync(join(target, 'notes.txt'), 'utf8'), 'mine');
    assert.equal(requests, before);
    // What an earlier Titan downloaded is replaced.
    binaryen(target, 133);
    put(join(target, '.titan-managed'), 'old');
    selected(await run(sdk, env));
    assert(!existsSync(join(target, 'notes.txt')));
    // A user's file beside the tools stays.
    put(join(sdk, 'toolchain/user.a'), 'mine');
    selected(await run(sdk, env));
    assert(existsSync(join(sdk, 'toolchain/user.a')));
  }],
  ['cli.browser_toolchain.test_installations_may_run_together', async () => {
    const sdk = fresh(), env = { WASI_SDK_PATH: wasi(join(root, 'mine')) };
    const results = await Promise.all(Array.from({ length: 6 }, () => run(sdk, env)));
    for (const result of results) assert.equal(selected(result).WASM_OPT, join(sdk, 'toolchain/binaryen/bin/wasm-opt'));
    assert.deepEqual(readdirSync(join(sdk, 'toolchain')), ['binaryen']);
  }],
  ['cli.browser_toolchain.test_the_bootstrap_has_its_own_binaryen', async () => {
    const sdk = fresh(), env = { WASI_SDK_PATH: wasi(join(root, 'mine')) };
    const found = selected(await run(sdk, env, ['binaryen', 'bootstrap-binaryen']));
    assert.deepEqual(found, { WASM_OPT: join(sdk, 'toolchain/binaryen/bin/wasm-opt'),
      BOOTSTRAP_WASM_OPT: join(sdk, 'toolchain/bootstrap-binaryen/bin/wasm-opt') });
    refused(await run(sdk, { ...env, BOOTSTRAP_WASM_OPT: found.WASM_OPT }, ['bootstrap-binaryen']), /Binaryen 133 is required.*version 134/);
    refused(await run(sdk, { ...env, WASM_OPT: found.BOOTSTRAP_WASM_OPT }), /Binaryen 134 is required.*version 133/);
  }],
];

try { await runCases(join(resolve(outRoot), 'browser-toolchain.log'), cases); }
finally { server.close(); }
console.log('PASS: browser toolchain selection and download');
