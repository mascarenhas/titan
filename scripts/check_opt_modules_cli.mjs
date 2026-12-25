// With --opt, a module can copy small functions of the modules it is built with.
// The program must behave the same, use a copy only while the module it came from
// still has that body, and not depend on the number of jobs or on reused objects.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [out, driver, sdk] = process.argv.slice(2);
assert(sdk, 'usage: check_opt_modules_cli.mjs OUT DRIVER SDK');
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(resolve(out), 'modules-'));

const attempt = (command, args, extra = {}) => spawnSync(command, args, {
  cwd: root, env: { ...process.env, TITAN_ROOT: resolve(sdk), ...extra }, encoding: 'utf8',
});
const run = (command, args, extra) => {
  const child = attempt(command, args, extra);
  assert.equal(child.status, 0, `${command} ${args.join(' ')}: ${child.stdout}${child.stderr}`);
  return child.stdout;
};
const titanc = (...args) => run(resolve(driver), args);
const write = (directory, modules) => {
  mkdirSync(join(root, directory), { recursive: true });
  for (const [name, text] of Object.entries(modules)) {
    const path = join(root, directory, `${name}.titan`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
};

const lowest = (n) => `function h(x: integer): integer return x + ${n} end\n`;
const sources = {
  lowest: lowest(1),
  a: `local lowest = import "lowest"
function g(x: integer): integer return 2 * lowest.h(x) end
function apart(x: integer): integer return x * 3 end
`,
  b: `local a = import "a"
function f(x: integer): integer return a.g(x) - 3 end
function other(x: integer): integer return a.apart(x) + 1 end
`,
  vec: `record Vec3
  const x: float
  const y: float
  const z: float
end
function Vec3:add(o: Vec3): Vec3 return Vec3(self.x + o.x, self.y + o.y, self.z + o.z) end
function Vec3:scale(k: float): Vec3 return Vec3(self.x * k, self.y * k, self.z * k) end
function Vec3:dot(o: Vec3): float return self.x * o.x + self.y * o.y + self.z * o.z end
function count(x: integer): integer return x + 7 end
function vec3(x: float, y: float, z: float): Vec3 return Vec3(x, y, z) end
`,
  move: `local vec = import "vec"
function moved(v: vec.Vec3, by: float): vec.Vec3 return v:add(vec.Vec3(by, by, by)) end
`,
  pose: `local vec = import "vec"
local move = import "move"
function posed(x: float): vec.Vec3 return move.moved(vec.vec3(x, 0.0, 0.0), 1.0):scale(2.0) end
`,
  least: `function least(a: integer, ...: integer): integer
  local low = a
  for i = 1, #... do if ...[i] < low then low = ...[i] end end
  return low
end
function nth(n: integer, ...: integer): integer return ...[n] end
`,
  sealed: `record Sealed
  const shown: integer
  local hidden: integer
end
function Sealed.new(n: integer): Sealed return {shown = n, hidden = n * 10} end
function Sealed:sum(): integer return self.shown + self.hidden end
function Sealed:open(): integer return self.shown + 1 end
`,
  user: `local b = import "b"
local sealed = import "sealed"
local pose = import "pose"
local vec = import "vec"
local least = import "least"
function run(x: integer): integer return b.f(x) end
function apart(x: integer): integer return b.other(x) end
function energy(x: float): float
  const v = vec.vec3(x, 2.0, 3.0):add(vec.Vec3(1.0, 1.0, 1.0)):scale(0.5)
  return v:dot(v)
end
function posed(x: float): float
  const v = pose.posed(x)
  return v:dot(v)
end
function replaced(x: float): vec.Vec3
  local v: vec.Vec3 = {x = x, y = 2.0, z = 3.0}
  return v:scale(2.0)
end
function kept(x: float): vec.Vec3 return vec.vec3(x, 0.0, 0.0):scale(2.0) end
function least_of(a: integer, b: integer): integer return least.least(a, b) end
function least_alone(a: integer): integer return least.least(a) end
function least_open(a: integer, ...: integer): integer return least.least(a, ...) end
function past(a: integer): integer return least.nth(2, a) end
function sealed_sum(n: integer): integer
  const s = sealed.Sealed(n)
  return s:sum() + s:open()
end
local function last(x: integer): integer
  if x > 100 then return x end
  return vec.count(x)
end
function ends_inlined(x: integer): integer return last(x) end
`,
  main: `local io = import "io"
local user = import "user"
local function past(): string
  return "returned " .. user.past(1)
catch
  return "raised"
end
function main(args: {string}): integer
  const n = #args
  io.print(user.run(21 + n), user.apart(5 + n), user.energy(1.0), user.kept(4.0).x)
  io.print(user.least_of(5 + n, 3), user.least_alone(4), user.least_open(9, 7, 8), past(), user.sealed_sum(2), user.ends_inlined(1))
  io.print(user.posed(2.0), user.replaced(1.5).x)
  return 0
end
`,
};
write('src', sources);
const printed = '41\t16\t7.25\t8.0\n3\t4\t7\traised\t25\t8\n44.0\t3.0\n';

const runner = join(resolve(sdk), 'lib/titan-browser/0.7/titan-browser-run.mjs');
const targets = {
  native: { flags: [], suffix: '', start: (image) => run(image, []) },
  browser: { flags: ['-T', 'browser'], suffix: '.mjs', start: (image) => run(process.execPath, [runner, '--engine', 'node', image]) },
};
// The body of one function of module `user` in LLVM IR.
const body = (text, name) => {
  const start = text.search(new RegExp(`^define [^\\n]*\\w+_[^\\n]*_${name}_titan"?\\(`, 'm'));
  assert(start >= 0, `no function ${name}`);
  return text.slice(start, text.indexOf('\n}\n', start));
};
// The labels of the blocks that can run once the function takes this way.
const reached = (blocks, from) => {
  const seen = new Set();
  const visit = (label) => {
    if (seen.has(label)) return;
    seen.add(label);
    assert(blocks.has(label), `no block ${label}`);
    for (const [, next] of blocks.get(label).matchAll(/label %("[^"]*"|[\w.]+)/g)) visit(next);
  };
  visit(from);
  // These two are single instructions.
  return [...seen].map((label) => blocks.get(label)).join('\n').replace(/call i64 @llvm\.s(min|max)\.i64/g, 'min or max');
};
// What each body of a function with two of them contains.
const bodies = (text, name) => {
  const [entry, ...rest] = body(text, name).slice(body(text, name).indexOf('{\n') + 2).split(/\n(?=[\w.]+:)/);
  const blocks = new Map(rest.map((block) => [block.slice(0, block.indexOf(':')), block]));
  assert.match(entry, /load i8/, `${name} has one body`);
  // LLVM may test for the opposite.
  const [, test] = entry.match(/icmp (eq|ne) i\d+ [^,]+, 0/);
  const [, yes, no] = entry.match(/br i1 [^,]+, label %([\w.]+), label %([\w.]+)/);
  const [fast, original] = test === 'ne' ? [yes, no] : [no, yes];
  return { fast: reached(blocks, fast), original: reached(blocks, original) };
};
const objects = (directory) => Object.fromEntries(readdirSync(join(root, directory)).filter((name) => name.endsWith('.o'))
  .sort().map((name) => [name, readFileSync(join(root, directory, name)).toString('base64')]));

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
    for (const name of ['run', 'apart', 'least_of', 'least_alone', 'energy', 'posed']) {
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
