// node scripts/check_compiler_frontend.mjs OUT LINUX_PACK WASM_PACK [SOURCE_ROOT] [--lint | --stdlib QUERY_WORKER [--tir] | --lint-fixtures QUERY_WORKER | --tir]
// Source-check the selected project modules, with only the external standard
// library supplied as declarations. No code or 0.6 ABI crosses into a job.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createReadStream, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const verify = args.at(-1) === '--tir';
if (verify) args.pop();
const [output, linux, browser, source = 'src/titan-compiler', mode, query] = args;
const stdlib = mode === '--stdlib';
const fixtures = mode === '--lint-fixtures';
const useClang = stdlib || fixtures;
assert(!mode || mode === '--lint' || (useClang && query), 'expected --lint, --stdlib WORKER or --lint-fixtures WORKER');
assert(args.length <= (useClang ? 6 : 5) && (!verify || !mode || stdlib),
  '--tir checks the compiler or --stdlib WORKER, not lint fixtures');
const { TITAN_ROOT: sdk, TITAN_S0_PREFIX: reference } = process.env;
assert(output && linux && browser && sdk && reference,
  'pass an output directory and two destination packs, and set TITAN_ROOT and TITAN_S0_PREFIX');
const root = resolve(output);
mkdirSync(root, { recursive: true });
// Reuse the 0.6 rule corpus, including every positive marker and every
// unmarked near miss. The Lua spec is input data, never evaluated here.
const examples = new Map();
const selections = new Map();
const expected = [];
if (fixtures) {
  const spec = readFileSync(source, 'utf8');
  for (const [, name, rules, text] of spec.matchAll(/^fixture\("([^"]+)",\s*\{([^}]*)\},\s*\[==\[\n([\s\S]*?)^\]==\]/gm)) {
    const file = name + '.titan';
    examples.set(file, text);
    const enabled = new Set([...rules.matchAll(/"([^"]+)"/g)].map(m => m[1]));
    selections.set(file, enabled);
    for (const [i, line] of text.split('\n').entries()) {
      const marker = line.match(/--!\s*(.*?)\s*$/);
      if (marker) for (const id of marker[1].split(/\s+/)) {
        if (enabled.has(id)) expected.push(`${file}:${i + 1}:${id}`);
      }
    }
  }
  assert.equal(examples.size, 25);
  for (const [, name, text] of spec.matchAll(/^\s*\["([^"]+\.titan)"\] = \[==\[\n([\s\S]*?)^\]==\],/gm)) {
    if (name === 'geo.titan' || name === 'collab.titan') examples.set(name, text);
  }
  assert.equal(examples.size, 27);
  assert.equal(new Set(expected.map(hit => hit.split(':').at(-1))).size, 22);
}
const paths = fixtures ? [...examples.keys()].sort() : readdirSync(source, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.titan'))
  .map(entry => relative(source, join(entry.parentPath, entry.name)).split(sep).join('/')).sort();
assert(paths.length > 0, 'empty compiler source tree');
const word = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(n); return bytes; };
const field = bytes => [word(bytes.length), bytes];
const string = s => field(Buffer.from(s));
const worker = useClang ? realpathSync(query) : undefined;
const tool = (...args) => execFileSync('llvm-config', args, { encoding: 'utf8' }).trim();
const settings = [];
if (useClang) {
  const driver = join(tool('--bindir'), 'clang');
  const resources = execFileSync(driver, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
  settings.push(...string(realpathSync(fixtures ? 'spec' : source)), ...string(driver), ...string(worker),
                ...string(resources), ...string(tool('--version')));
  // Do not put another SDK's runtime and Lua headers ahead of the target
  // pack. Only the third-party native dependencies come from that tree.
  if (stdlib) {
    for (const name of ['llhttp.h', 'sqlite3.h', 'uv.h', 'uv']) {
      cpSync(join(sdk, 'include', name), join(root, 'native-deps', name), { recursive: true });
    }
  }
}
const files = [word(paths.length)];
for (const name of paths) {
  const bytes = fixtures ? Buffer.from(examples.get(name)) : readFileSync(join(source, name));
  files.push(...string(name), ...field(bytes));
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
console.log(`corpus: ${paths.length} files, sha256=${digest(Buffer.concat(files))}`);
const jobs = [];
for (const [destination, dir] of [['linux', linux], ['browser', browser]]) {
  // The S0 lint fixtures import native-only uv. Run the Linux destination
  // from both compiler hosts; the independent compiler corpus covers WASI.
  if (fixtures && destination === 'browser') continue;
  const pack = realpathSync(dir);
  const target = readFileSync(join(pack, 'target.tpk'));
  const archive = realpathSync(join(sdk, 'lib', destination === 'linux' ? 'titan' : 'titan-browser', '0.6', 'titan.a'));
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(archive)) hash.update(bytes);
  const identity = hash.digest();
  const catalog = join(root, `${destination}.declarations`);
  execFileSync(join(reference, 'bin', 'lua'), ['-E', 'scripts/compiler_interfaces.lua', destination, archive, catalog,
    ...(useClang ? [mode] : [])],
    { input: paths.join('\n') + '\n' });
  const declarations = readFileSync(catalog);
  const use = stdlib ? 'inventory only' : 'declarations only';
  console.log(`${destination}: S0 0.6.7 ABI 2 ${use}; SDK=${archive}, sha256=${identity.toString('hex')}, ` +
              `projection=${digest(declarations)}, ABI 3 destination=${digest(target)}`);
  const roots = [], system = [];
  if (stdlib) {
    roots.push(realpathSync('vendor/lpeglabel'));
    if (destination === 'linux') roots.push(join(root, 'native-deps'));
  }
  if (useClang && destination === 'linux') {
    assert.equal(process.platform, 'linux', 'the Linux fixture requires native Linux system headers');
    system.push(realpathSync('/usr/include'));
  }
  const input = Buffer.concat([...string(destination), ...string(pack),
    ...field(target), ...field(identity), word(+stdlib), word(+useClang), word(+(mode === '--lint' || fixtures)),
    ...settings, word(system.length), ...system.flatMap(string),
    word(roots.length), ...roots.flatMap(string),
    ...files, declarations]);
  jobs.push({ destination, input });
}
const fixture = verify ? 'compiler_tests.self_tir' : 'compiler_tests.self_check';
const passes = verify ? ['titan-compiler.lower', 'titan-compiler.verifier', 'compiler_tests.self_check'] : [];
for (const host of ['native', 'browser']) {
  const out = join(root, host);
  const image = join(out, host === 'native' ? 'self-check' : 'self-check.mjs');
  const args = ['-q', '-t', 'src;spec/compiler/titan', ...(host === 'browser' ? ['-T', 'browser'] : [])];
  const env = { ...process.env };
  if (host === 'browser') {
    delete env.TITAN_EXTRA_CFLAGS;
    delete env.TITAN_EXTRA_LDFLAGS;
  }
  execFileSync('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.parser', 'titan-compiler.checker', ...passes, fixture], { stdio: 'inherit', env });
  execFileSync('titanc', [...args, '--incremental', '-j4', '-o', out, '--exe', image, fixture], { stdio: 'inherit', env });
  const factory = host === 'browser' ? await import(pathToFileURL(image)) : undefined;
  const compiled = factory && await factory.compile();
  for (const job of jobs) {
    const { input, destination } = job;
    let report;
    if (factory) {
      const chunks = [];
      let sent = false;
      const app = factory.default({ ...compiled, requireTrace: true,
        stdin() { if (sent) return null; sent = true; return input; },
        stdout(bytes) { chunks.push(Buffer.from(bytes)); }, stderr(bytes) { process.stderr.write(bytes); },
        bindings: useClang ? { 'compiler.clang': frame =>
          new Uint8Array(execFileSync(worker, [], { input: frame, maxBuffer: (16 << 20) + 4 })) } : {},
      });
      try {
        const result = await app.run([]);
        report = Buffer.concat(chunks).toString();
        assert.equal(result.kind, 'returned');
        if (result.status !== 0) {
          console.error(`${host} -> ${destination}: ${report}`);
          process.exitCode = 1;
          continue;
        }
      } finally { await app.dispose(); }
      if (job.expected !== undefined) assert.equal(report, job.expected, `host disagreement for ${destination}`);
    } else {
      const result = spawnSync(image, [], { input, encoding: 'utf8', maxBuffer: 32 << 20 });
      if (result.error) throw result.error;
      if (result.stderr) process.stderr.write(result.stderr);
      report = result.stdout.replaceAll('\r\n', '\n');
      if (result.signal) throw new Error(`${host} -> ${destination}: ${result.signal}`);
      if (result.status !== 0) {
        console.error(`${host} -> ${destination}: ${report}`);
        process.exitCode = 1;
        continue;
      }
      job.expected = report;
    }
    const rows = report.trimEnd().split('\n');
    if (mode === '--lint' || fixtures) {
      const data = JSON.parse(rows.pop());
      assert.equal(data.version, 1);
      if (fixtures) {
        const actual = data.diagnostics.filter(d => {
          assert.equal(d.denied, true);
          const checks = selections.get(d.file);
          return checks && (checks.size === 0 || checks.has(d.rule));
        }).map(d => `${d.file}:${d.line}:${d.rule}`);
        assert.deepEqual(actual.sort(), expected.sort(), `${host}: S0 lint markers`);
        console.log(`${host} -> ${destination}: ${actual.length} marked hits and all near misses match across all 22 rules`);
      } else {
        assert.deepEqual(data.diagnostics, [], `${host}: compiler must be silent under all lint rules`);
      }
    }
    const summary = rows.pop();
    const match = /^checked (\d+)\/(\d+) modules; (\d+) SDK declarations, (\d+) C-only exports excluded, 0 errors$/.exec(summary);
    assert(match && rows.length > 0 && +match[1] === rows.length && +match[2] === rows.length, report);
    if (verify) {
      for (const row of rows) {
        const fields = row.split('\t');
        assert.equal(fields.length, 6, `missing TIR receipt: ${row}`);
        assert.match(fields[5], /^\d+$/);
        assert(+fields[5] >= +fields[3], `omitted a checked function in ${row}`);
      }
      console.log(`${host} -> ${destination}: verified TIR for ${rows.length} source modules`);
    }
    const names = new Set(rows.map(row => row.split('\t')[0]));
    assert.equal(names.size, rows.length);
    if (stdlib) {
      assert.equal(+match[3], 0);
      assert.equal(+match[4], 0);
      assert.equal(rows.length, destination === 'linux' ? 26 : 24);
      for (const name of ['peg', 'string', 'reflect', 'protobuf']) assert(names.has(`titan.${name}`));
    } else {
      assert(+match[3] > 0);
      if (fixtures) assert.equal(names.size, examples.size);
      else for (const name of ['parser', 'checker', 'types']) assert(names.has(`titan-compiler.${name}`));
    }
    console.log(`${host} -> ${destination}: ${summary} (${digest(report)})`);
  }
}
