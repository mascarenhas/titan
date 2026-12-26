// With --opt, a module can copy small functions of the modules it is built with.
// The program must behave the same, use a copy only while the module it came from
// still has that body, and not depend on the number of jobs or on reused objects.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';
import { bodies, lowest, sources, workspace } from './opt_gate.mjs';

const [out, driver, sdk] = process.argv.slice(2);
assert(sdk, 'usage: check_opt_modules_cli.mjs OUT DRIVER SDK');
const { root, attempt, run, titanc, write, targets, objects } = workspace(out, 'modules-', driver, sdk);
write('src', sources);
const printed = '41\t16\t7.25\t8.0\n3\t4\t7\traised\t25\t8\n44.0\t3.0\t6.0\n';

const tests = [];
for (const [target, { flags, suffix, start }] of Object.entries(targets)) {
  for (const flag of ['--no-opt', '--opt']) {
    const id = `${target}${flag.replaceAll('-', '_')}`;
    tests.push([`cli.opt_modules.test_program_behavior_${id}`, () => {
      const image = join(root, `main-${id}${suffix}`);
      titanc('-q', flag, ...flags, '-t', 'src', '-o', `main-${id}.out`, '--exe', image, 'main');
      assert.equal(start(image), printed);
    }]);
  }
  tests.push([`cli.opt_modules.test_copied_bodies_replace_calls_${target}`, () => {
    titanc('-q', '--opt', ...flags, '-c', '--emit-llvm', '-t', 'src', '-o', `ir-${target}`, 'user');
    const text = readFileSync(join(root, `ir-${target}`, 'user.ll'), 'utf8');
    // An allocation is a call too. `run` and `posed` reach through four modules.
    for (const name of ['run', 'apart', 'least_of', 'least_alone', 'energy', 'posed', 'glanced']) {
      const { fast, original } = bodies(text, name);
      assert.doesNotMatch(fast, /\bcall\b/, name);
      assert.match(original, /\bcall\b/, name);
    }
    // A copied body created the record that is returned, so there is no fast one.
    for (const name of ['kept', 'replaced']) assert.throws(() => bodies(text, name), /has one body/);
  }]);
  tests.push([`cli.opt_modules.test_jobs_do_not_change_objects_${target}`, () => {
    for (const jobs of ['1', '8']) titanc('-q', '--opt', ...flags, '-j', jobs, '-c', '-t', 'src', '-o', `jobs-${target}-${jobs}`, 'main');
    assert.deepEqual(objects(`jobs-${target}-1`), objects(`jobs-${target}-8`));
  }]);
}

// Two functions of different modules can have the same dotted name.
write('names', {
  a: 'record B\n  const n: integer\nend\nfunction B.f(x: integer, y: integer): integer return x + y end\n',
  'a/B': 'function f(x: integer): integer return x + 3 end\n',
  mid: 'local a = import "a"\nfunction g(x: integer): integer return a.B.f(x, 1) end\n',
  main: `local io = import "io"
local mid = import "mid"
local child = import "a.B"
function first(x: integer): integer return mid.g(x) end
function second(x: integer): integer return child.f(x) end
function main(args: {string}): integer
  io.print(first(10 + #args), second(10 + #args))
  return 0
end
`,
});
tests.push(['cli.opt_modules.test_equal_dotted_names', () => {
  const image = join(root, 'names.program');
  titanc('-q', '--opt', '-t', 'names', '-o', 'names.out', '--exe', image, 'main');
  assert.equal(run(image, []), '11\t13\n');
}]);

// One function never needs more than 32 checks, however many bodies it could copy.
const leaves = [...Array(33).keys()];
write('many', {
  leaves: leaves.map((i) => `function f${i}(x: integer): integer return x * ${i + 2} end\n`).join(''),
  sums: `local leaves = import "leaves"
function sum(x: integer): integer return ${leaves.map((i) => `leaves.f${i}(x)`).join(' + ')} end
`,
});
tests.push(['cli.opt_modules.test_checks_per_function_are_bounded', () => {
  titanc('-q', '--opt', '-c', '--emit-llvm', '-t', 'many', '-o', 'many.out', 'sums');
  const text = readFileSync(join(root, 'many.out', 'sums.ll'), 'utf8');
  const { fast } = bodies(text, 'sum');
  assert.equal(fast.match(/\bcall\b/g).length, 1);
}]);

// Calls nest at most eight modules deep, whichever function is compiled first.
write('deep', {
  ...Object.fromEntries([...Array(12).keys()].map((i) => [`d${i}`, i === 0
    ? 'function f(x: integer): integer return x + 1 end\n'
    : `local below = import "d${i - 1}"\nfunction f(x: integer): integer return below.f(x) + ${i} end\n`])),
  ends: `local far = import "d11"
local near = import "d7"
local past = import "d8"
function beyond(x: integer): integer return far.f(x) end
function within(x: integer): integer return near.f(x) end
function outside(x: integer): integer return past.f(x) end
`,
});
tests.push(['cli.opt_modules.test_depth_is_bounded_in_any_order', () => {
  titanc('-q', '--opt', '-c', '--emit-llvm', '-t', 'deep', '-o', 'deep.out', 'ends');
  const text = readFileSync(join(root, 'deep.out', 'ends.ll'), 'utf8');
  assert.doesNotMatch(bodies(text, 'within').fast, /\bcall\b/);
  for (const name of ['beyond', 'outside']) assert.throws(() => bodies(text, name), /has one body/);
}]);

// Load replacements first: `user` then finds them instead of the copies that it
// was linked with.
const library = process.platform === 'win32' ? '.dll' : '.so';
const replaced = (id, modules, flag = '--opt') => {
  cpSync(join(root, 'src'), join(root, `${id}.src`), { recursive: true });
  write(`${id}.src`, modules);
  mkdirSync(join(root, id), { recursive: true });
  for (const name of ['user', ...Object.keys(modules)]) {
    titanc('-q', name === 'user' ? '--opt' : flag, '-t', name === 'user' ? 'src' : `${id}.src`, '-o', id, name);
  }
  write(`${id}.host`, { host: `local io = import "io"
${Object.keys(modules).map((name) => `local ${name}_first = import "${name}"\n`).join('')}local user = import "user"
function main(_: {string}): integer
  io.print(user.run(21), user.apart(5))
  return 0
end
` });
  titanc('-q', '-t', `${id}.host`, '--binary-root', id, '-o', `${id}.host`, '--exe', join(root, `${id}.host`, 'program'), 'host');
  return () => run(join(root, `${id}.host`, 'program'), [], {
    TITAN_PATH_0_7: [join(root, id), join(resolve(sdk), 'lib/titan/0.7')].join(';'),
  });
};
const key = (path) => readFileSync(path, 'latin1').match(/__titan_inline_1\.([0-9a-f]{64})/)[1];

tests.push(['cli.opt_modules.test_unchanged_module', () => assert.equal(replaced('same', { lowest: lowest(1) })(), '41\t16\n')]);
tests.push(['cli.opt_modules.test_changed_leaf', () => assert.equal(replaced('leaf', { lowest: lowest(100) })(), '239\t16\n')]);
tests.push(['cli.opt_modules.test_module_without_keys', () => {
  assert.equal(replaced('plain', { lowest: lowest(100) }, '--no-opt')(), '239\t16\n');
}]);
tests.push(['cli.opt_modules.test_changed_middle_keeps_the_other_function', () => {
  const start = replaced('middle', { a: sources.a.replace('2 *', '5 *') });
  assert.equal(start(), '107\t16\n');
}]);
tests.push(['cli.opt_modules.test_dropped_dependency', () => {
  const start = replaced('drop', { b: 'function f(x: integer): integer return 7 end\nfunction other(x: integer): integer return 8 end\n' });
  assert.equal(start(), '7\t8\n');
}]);
// Only a copied body can still give the old answer when a changed module claims
// to have the original one.
tests.push(['cli.opt_modules.test_copied_body_runs', () => {
  const original = replaced('claimed', { lowest: lowest(1) });
  assert.equal(original(), '41\t16\n');
  const claimed = key(join(root, 'claimed', `lowest${library}`));
  const start = replaced('claims', { lowest: lowest(100) });
  const path = join(root, 'claims', `lowest${library}`);
  assert.equal(start(), '239\t16\n');
  writeFileSync(path, readFileSync(path, 'latin1').replaceAll(key(path), claimed), 'latin1');
  assert.equal(start(), '41\t16\n');
}]);

tests.push(['cli.opt_modules.test_incremental_builds_match_clean_ones', () => {
  cpSync(join(root, 'src'), join(root, 'inc.src'), { recursive: true });
  const build = (output) => {
    const child = attempt(resolve(driver), ['-v', '--opt', '--incremental', '-c', '-t', 'inc.src', '-o', output, 'main']);
    assert.equal(child.status, 0, child.stderr);
    return child.stderr;
  };
  const compiled = (text) => [...text.matchAll(/^compiled (\w+)$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(compiled(build('inc')), Object.keys(sources).sort());
  assert.deepEqual(compiled(build('inc')), []);
  let clean = 0;
  const edit = (name, from, to, expected) => {
    writeFileSync(join(root, 'inc.src', `${name}.titan`), sources[name].replace(from, to));
    assert.deepEqual(compiled(build('inc')), expected);
    clean++;
    build(`clean-${clean}`);
    assert.deepEqual(objects('inc'), objects(`clean-${clean}`));
  };
  // `main` could copy from `user`. What `user` copies from is reused, and it
  // still copies.
  edit('user', 'b.f(x)', 'b.f(x) + 1', ['main', 'user']);
  // A changed body reaches every module that could have copied it.
  edit('lowest', '+ 1', '+ 2', ['a', 'b', 'lowest', 'main', 'user']);
}]);
await runCases(join(out, 'opt_modules.log'), tests);
