// Omit private source records without changing the public object, program
// or library contract. Exercise the CLI and both private-VFS entry roots.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCases } from './compiler_cases.mjs';
import { openCompiler, openSeed } from './compiler_seed.mjs';

const [out, driver, worker, sdk, linux, browser, seed, bundle, manifest, lock] = process.argv.slice(2);
assert(lock, 'usage: check_link_only.mjs OUT DRIVER LLVM_WORKER BROWSER_SDK LINUX_PACK WASM_PACK S1_IMAGE BUNDLE MANIFEST LOCK');
const cli = resolve(driver);
const s1 = await openSeed(resolve(seed), resolve(worker));
const ordinary = await openCompiler(bundle, manifest, lock, resolve(worker));
const env = { ...process.env, TITAN_LLVM_WORKER: resolve(worker), TITAN_BROWSER_SDK: resolve(sdk) };
const sources = new Map([
  ['/src/app.titan', 'local util = import "util"\nfunction main(_: {string}): integer\n  if util.twice(21) == 42 then return 0 end\n  return 1\nend\n'],
  ['/src/util.titan', 'function twice(x: integer): integer return 2 * x end\n'],
]);
mkdirSync(out, { recursive: true });
for (const [label, target] of [['linux', linux], ['browser', browser]]) {
  const wasm = label === 'browser', pack = resolve(target);
  const cwd = mkdtempSync(join(resolve(out), `${label} link-only `));
  mkdirSync(join(cwd, 'src'));
  for (const [name, data] of sources) writeFileSync(join(cwd, name), data);
  const compile = (args, expected = 0) => {
    const command = ['--target-pack', pack, '-v', '-t', 'src', ...args];
    const result = spawnSync(cli, command, { cwd, env, encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, result.stderr);
    return result.stderr;
  };
  const file = wasm ? 'client.mjs' : 'client';
  const program = ['-o', 'product', '--exe', `product/${file}`, 'app'];
  const section = (name, sealed) => {
    const object = join(cwd, 'product', `${name}.o`);
    const report = execFileSync('llvm-readobj', ['--sections', object], { encoding: 'utf8' });
    assert.match(report, /Name: \.titan\.meta\b/);
    assert.equal(/Name: \.titan\.source\b/.test(report), sealed, object);
    assert(!existsSync(join(cwd, 'product', `${name}.c`)));
    return readFileSync(object);
  };
  await runCases(join(out, `${label}.log`), [
    ['cli.link_only.test_omit_source_records', async () => {
      for (const flag of ['-c', '--incremental']) {
        assert.match(compile(['--no-source-records', flag, '-o', 'rejected', 'app'], 1), /--no-source-records cannot be combined/);
      }
      assert(!existsSync(join(cwd, 'rejected')));
      compile(['--no-source-records', ...program]);
      const image = join(cwd, 'product', file);
      if (wasm) {
        const { default: create } = await import(pathToFileURL(image));
        const app = create({ requireTrace: true });
        try {
          const result = await app.run([]);
          assert.equal(result.kind, 'returned');
          assert.equal(result.status, 0);
          assert.equal(app.trace.state, 'ready');
        } finally { await app.dispose(); }
      } else execFileSync(image, [], { cwd });
      const app = section('app', false), util = section('util', false);
      const request = { pack, inputs: sources, sdk: wasm && sdk,
        args: ['--no-source-records', '-t', 'src', '--exe', `/out/${file}`, 'app'] };
      for (const run of [s1, ordinary]) {
        const output = await run(request);
        assert(app.equals(output.get('/out/app.o')));
        assert(util.equals(output.get('/out/util.o')));
        assert(readFileSync(image).equals(output.get(`/out/${file}`)));
      }
      const fresh = compile(['--incremental', ...program]);
      const warm = compile(['--incremental', ...program]);
      for (const name of ['app', 'util']) {
        assert.match(fresh, new RegExp(`^compiled ${name}$`, 'm'));
        assert.match(warm, new RegExp(`^reused ${name}$`, 'm'));
        section(name, true);
      }
    }],
    ['cli.link_only.test_archive_public_objects', async () => {
      const args = ['--no-source-records', '-t', 'src', 'util'];
      compile(['-o', 'library', '--no-source-records', 'util']);
      const archive = readFileSync(join(cwd, 'library/util.a'));
      const object = readFileSync(join(cwd, 'library/util.o'));
      for (const run of [s1, ordinary]) {
        const { files, planned } = await run.provider({ pack, inputs: sources, args });
        assert(archive.equals(files.get('/out/util.a')));
        assert(object.equals(planned.get('util.o')));
      }
    }],
  ]);
}
