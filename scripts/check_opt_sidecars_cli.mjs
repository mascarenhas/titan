// With --opt, a published library comes with a `.ttin` file, and importers copy the
// small functions described there. Each module here is a library of its own. A
// program must behave the same whatever happens to the file or to the library, and
// a bad file must never fail a build.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';
import { bodies, lowest, sources, workspace } from './opt_gate.mjs';

const [out, driver, sdk] = process.argv.slice(2);
assert(sdk, 'usage: check_opt_sidecars_cli.mjs OUT DRIVER SDK');
const { root, attempt, run, titanc, write, targets, objects } = workspace(out, 'sidecars-', driver, sdk);
const shared = process.platform === 'win32' ? '.dll' : '.so';

// Every module gets its own source tree, so that its importers find only the library.
write('app', { user: sources.user, main: sources.main });
const layers = ['lowest', 'a', 'b', 'vec', 'move', 'pose', 'glance', 'least', 'sealed'];
for (const name of layers) write(`tree/${name}`, { [name]: sources[name] });
const clean = (path) => assert(!readFileSync(path).includes('TTIN\x01'), path);
const companions = (directory) => readdirSync(join(root, directory)).filter((name) => name.endsWith('.ttin')).sort();
// Build one library. It cannot copy from the others, because their files are away.
const library = (directory, name, flags = [], tree = `tree/${name}`) => {
  const away = join(root, `${directory}.away`);
  mkdirSync(join(root, directory), { recursive: true });
  mkdirSync(away, { recursive: true });
  const files = companions(directory);
  for (const file of files) renameSync(join(root, directory, file), join(away, file));
  titanc('-q', ...flags, '-t', tree, '--binary-root', directory, '-o', directory, name);
  for (const file of files) if (!existsSync(join(root, directory, file))) renameSync(join(away, file), join(root, directory, file));
  rmSync(away, { recursive: true });
};
const libraries = (directory, flags, changed = {}) => {
  for (const name of layers) library(directory, name, [...flags, changed[name] ?? '--opt']);
};
const copy = (from, to) => cpSync(join(root, from), join(root, to), { recursive: true });
const ir = (libs, flags, name = 'user') => {
  const output = `${libs}.${name}.ir`;
  rmSync(join(root, output), { recursive: true, force: true });
  titanc('-q', '--opt', ...flags, '-c', '--emit-llvm', '-t', 'app', '--binary-root', libs, '-o', output, name);
  return readFileSync(join(root, output, `${name}.ll`), 'utf8');
};
const everything = ['run', 'apart', 'least_of', 'least_alone', 'energy', 'posed', 'glanced'];
const copied = (text) => everything
  .filter((name) => { try { return !/\bcall\b/.test(bodies(text, name).fast); } catch { return false; } });
const printed = '41\t16\t7.25\t8.0\n3\t4\t7\traised\t25\t8\n44.0\t3.0\t6.0\n';

const tests = [];
const test = (name, action) => tests.push([`cli.opt_sidecars.test_${name}`, action]);

for (const [target, { flags, suffix, start }] of Object.entries(targets)) {
  const libs = `libs-${target}`;
  const extensions = target === 'browser' ? ['.a'] : shared === '.dll' ? ['.dll'] : ['.a', '.so'];
  test(`each_library_gets_its_file_${target}`, () => {
    libraries(libs, flags);
    assert.deepEqual(companions(libs), layers.flatMap((name) => extensions.map((extension) => `${name}${extension}.ttin`)).sort());
    for (const file of readdirSync(join(root, libs))) {
      if (/\.(o|a|so|dll)$/.test(file)) clean(join(root, libs, file));
    }
  });
  test(`copied_bodies_replace_calls_${target}`, () => {
    assert.deepEqual(copied(ir(libs, flags)), everything);
    // A static build reads the file of the archive.
    if (extensions.length === 2) assert.deepEqual(copied(ir(libs, ['--static'])), everything);
  });
  for (const flag of ['--no-opt', '--opt']) {
    for (const link of target === 'native' && shared !== '.dll' ? [[], ['--static']] : [[]]) {
      const id = `${target}${[flag, ...link].join('').replaceAll('-', '_')}`;
      test(`program_behavior_${id}`, () => {
        const image = join(root, libs, `main${id}${suffix}`);
        titanc('-q', flag, ...flags, ...link, '-t', 'app', '--binary-root', libs, '-o', `main-${id}`, '--exe', image, 'main');
        assert.equal(start(image), printed);
        clean(target === 'browser' ? image.replace(/mjs$/, 'wasm') : image);
      });
    }
  }
  // Without keys in it, a module in the middle can prove nothing about itself.
  test(`library_without_optimizer_${target}`, () => {
    libraries(`plain-${target}`, flags, { a: '--no-opt' });
    assert(!companions(`plain-${target}`).some((file) => file.startsWith('a.')));
    assert.deepEqual(copied(ir(`plain-${target}`, flags)), everything.filter((name) => name !== 'run' && name !== 'apart'));
    const image = join(root, `plain-${target}`, `main${suffix}`);
    titanc('-q', '--opt', ...flags, '-t', 'app', '--binary-root', `plain-${target}`, '-o', `main-plain-${target}`, '--exe', image, 'main');
    assert.equal(start(image), printed);
  });
}

// An installed SDK offers its own functions the same way. It has files only if it was
// built with the optimizer, so this builds the real `titan.math` once more.
write('ranges', { ranges: `local math = import "math"
function low(a: integer, b: integer): integer return math.imin(a, b) end
function high(a: integer, b: integer, c: integer): integer return math.imax(a, b, c) end
`, main: `local io = import "io"
local ranges = import "ranges"
function main(args: {string}): integer
  io.print(ranges.low(5 + #args, 3), ranges.low(#args, 3), ranges.high(#args, 9, 4))
  return 0
end
` });
for (const [target, { flags, suffix }] of Object.entries(targets)) {
  test(`standard_library_${target}`, () => {
    const libs = `math-${target}`;
    titanc('-q', '--opt', ...flags, '-t', resolve('.'), '-o', libs, 'titan.math');
    titanc('-q', '--opt', ...flags, '-c', '--emit-llvm', '-t', 'ranges', '--binary-root', libs, '-o', `${libs}.out`, 'ranges');
    const text = readFileSync(join(root, `${libs}.out`, 'ranges.ll'), 'utf8');
    for (const name of ['low', 'high']) assert.doesNotMatch(bodies(text, name).fast, /\bcall\b/, name);
    // One browser image cannot hold this module and the SDK's archive.
    if (target === 'browser') return;
    const image = join(root, libs, `program${suffix}`);
    titanc('-q', '--opt', '-t', 'ranges', '--binary-root', libs, '-o', `${libs}.program`, '--exe', image, 'main');
    assert.equal(run(image, [], { TITAN_PATH_0_7: [join(root, libs), join(resolve(sdk), 'lib/titan/0.7')].join(';') }), '3\t0\t9\n');
  });
}

// Whatever a build reads here, it must produce what it does without the file.
const file = `lowest${shared}.ttin`;
const seal = (bytes, path) => {
  // Name the library again, so that only the change itself can be at fault.
  const digest = createHash('sha256').update(readFileSync(path.slice(0, -5))).digest();
  const at = 5 + 2 + 4 + bytes.readUInt32LE(7);
  return Buffer.concat([bytes.subarray(0, at + 4 + bytes.readUInt32LE(at) + 4), digest, bytes.subarray(at + 4 + bytes.readUInt32LE(at) + 4 + 32)]);
};
test('damaged_files_are_ignored', () => {
  copy('libs-native', 'damaged');
  const path = join(root, 'damaged', file);
  const original = readFileSync(path);
  rmSync(path);
  const without = ir('damaged', []);
  assert.deepEqual(copied(without), everything.filter((name) => name !== 'run'));
  const attempts = [Buffer.alloc(0), Buffer.from('TTIN\x01'), Buffer.concat([original, Buffer.from('x')]), Buffer.alloc((1 << 20) + 1, original)];
  for (let i = 1; i < 4; i++) attempts.push(original.subarray(0, Math.floor(original.length * i / 4)));
  for (let i = 0; i < 12; i++) {
    const changed = Buffer.from(original);
    changed[Math.floor(original.length * i / 12)] ^= 1 << (i % 8);
    attempts.push(changed);
  }
  for (const [i, bytes] of attempts.entries()) {
    writeFileSync(path, bytes);
    assert.equal(ir('damaged', []), without, `attempt ${i}`);
  }
  // It is not enough that a file looks right: this one belongs to another library.
  writeFileSync(path, readFileSync(join(root, 'libs-native', `sealed${shared}.ttin`)));
  assert.equal(ir('damaged', []), without);
  writeFileSync(path, seal(readFileSync(path), path));
  assert.equal(ir('damaged', []), without);
  writeFileSync(path, original);
  assert.deepEqual(copied(ir('damaged', [])), everything);
});

test('file_of_an_older_library_is_ignored', () => {
  copy('libs-native', 'stale');
  write('tree/lowest-new', { lowest: lowest(100) });
  const old = readFileSync(join(root, 'stale', file));
  library('stale', 'lowest', ['--opt'], 'tree/lowest-new');
  writeFileSync(join(root, 'stale', file), old);
  assert.deepEqual(copied(ir('stale', [])), everything.filter((name) => name !== 'run'));
});

// The program is built with one set of libraries and runs with another.
{
  const replaced = (id, change) => {
    copy('libs-native', id);
    const image = join(root, id, `program${targets.native.suffix}`);
    titanc('-q', '--opt', '-t', 'app', '--binary-root', id, '-o', `${id}.out`, '--exe', image, 'main');
    change(id);
    return run(image, [], { TITAN_PATH_0_7: [join(root, id), join(resolve(sdk), 'lib/titan/0.7')].join(';') });
  };
  const answer = (n, m) => printed.replace('41\t16', `${n}\t${m}`);
  test('unchanged_libraries', () => assert.equal(replaced('same', () => {}), answer(41, 16)));
  test('changed_leaf', () => {
    write('tree/lowest-new', { lowest: lowest(100) });
    assert.equal(replaced('leaf', (id) => library(id, 'lowest', ['--opt'], 'tree/lowest-new')), answer(239, 16));
    assert.equal(replaced('leaf-plain', (id) => library(id, 'lowest', ['--no-opt'], 'tree/lowest-new')), answer(239, 16));
  });
  test('changed_middle', () => {
    write('tree/a-new', { a: sources.a.replace('2 *', '5 *') });
    assert.equal(replaced('middle', (id) => library(id, 'a', ['--opt'], 'tree/a-new')), answer(107, 16));
  });
  test('dropped_dependency', () => {
    write('tree/b-new', { b: 'function f(x: integer): integer return 7 end\nfunction other(x: integer): integer return 8 end\n' });
    assert.equal(replaced('drop', (id) => {
      library(id, 'b', ['--opt'], 'tree/b-new');
      for (const name of ['a', 'lowest']) rmSync(join(root, id, `${name}${shared}`));
    }), answer(7, 8));
  });
}

const verbose = (...args) => {
  const child = attempt(resolve(driver), ['-v', ...args]);
  assert.equal(child.status, 0, child.stderr);
  return [...child.stderr.matchAll(/^compiled (\w+)\r?$/gm)].map((match) => match[1]).sort();
};
test('incremental_importers_follow_the_file', () => {
  copy('libs-native', 'follow');
  const build = (output) => verbose('--opt', '--incremental', '-c', '-t', 'app', '--binary-root', 'follow', '-o', output, 'user');
  const path = join(root, 'follow', file);
  const original = readFileSync(path);
  assert.deepEqual(build('follow.inc'), ['user']);
  assert.deepEqual(build('follow.inc'), []);
  const steps = [() => rmSync(path), () => writeFileSync(path, original), () => writeFileSync(path, original.subarray(1)),
    () => writeFileSync(path, original)];
  for (const [i, step] of steps.entries()) {
    step();
    assert.deepEqual(build('follow.inc'), ['user'], `step ${i}`);
    build(`follow.clean-${i}`);
    assert.deepEqual(objects('follow.inc'), objects(`follow.clean-${i}`), `step ${i}`);
  }
});

test('incremental_libraries_match_clean_ones', () => {
  write('pair', { 'pair/one': lowest(1), 'pair/two': 'local one = import "pair.one"\nfunction g(x: integer): integer return one.h(x) * 2 end\n' });
  const build = (output, flag = '--opt') => verbose(flag, '--incremental', '-t', 'pair', '-o', output, 'pair.one', 'pair.two');
  const files = (output) => Object.fromEntries(readdirSync(join(root, output), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith('pair.')).map((entry) => entry.name).sort().map((name) => [name, readFileSync(join(root, output, name)).toString('base64')]));
  const extensions = shared === '.dll' ? ['.dll'] : ['.a', '.so'];
  const names = (companion) => extensions.flatMap((extension) => [`pair${extension}`, ...(companion ? [`pair${extension}.ttin`] : [])]).sort();
  build('pair.inc');
  const first = files('pair.inc');
  assert.deepEqual(Object.keys(first), names(true));
  build('pair.inc');
  assert.deepEqual(files('pair.inc'), first);
  for (const change of [(path) => rmSync(path), (path) => writeFileSync(path, 'x')]) {
    change(join(root, 'pair.inc', `pair${shared}.ttin`));
    build('pair.inc');
    assert.deepEqual(files('pair.inc'), first);
  }
  // Only one of the two modules is compiled again.
  writeFileSync(join(root, 'pair/pair/two.titan'), 'local one = import "pair.one"\nfunction g(x: integer): integer return one.h(x) * 3 end\n');
  build('pair.inc');
  build('pair.clean');
  assert.notDeepEqual(files('pair.inc'), first);
  assert.deepEqual(files('pair.inc'), files('pair.clean'));
  build('pair.inc', '--no-opt');
  assert.deepEqual(Object.keys(files('pair.inc')), names(false));
});
await runCases(join(out, 'opt_sidecars.log'), tests);
