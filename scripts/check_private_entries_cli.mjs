// A private function gets entries that Lua can call only when it can become a
// value, or when another module of the build imports its module's source. Check
// that the others really have none, and that nothing else changes: values,
// reflection, transfers and tracebacks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';
import { workspace } from './opt_gate.mjs';

const [out, driver, sdk] = process.argv.slice(2);
assert(sdk, 'usage: check_private_entries_cli.mjs OUT DRIVER SDK');
const { root, attempt, run, titanc, write, targets, objects } = workspace(out, 'private-', driver, sdk);

// The functions that are only called come first, so that every row after them moves.
const lib = `local function checked(n: integer): integer
  if n > 100 then raise "too large" end
  return n * 3
end
record Box
  const n: integer
end
local function Box:less(by: integer): integer return checked(self.n) - by end
local function doubled(n: integer): integer return n * 2 end
local function Box:more(by: integer): integer return self.n + by end
local record Hidden
  const n: integer
end
function Hidden.new(n: integer): Hidden return {n = n * 10} end
local union Shape
  round(integer)
  flat()
end
function call(n: integer): integer return Box(n):less(1) end
function read(): function (integer): integer return doubled end
function bind(n: integer): function (integer): integer
  const box = Box(n)
  return box:more
end
function nest(n: integer): function (integer): integer
  const first, second = read(), bind(n)
  return function (x: integer): integer return first(x) + second(x) end
end
function hidden(n: integer): value return Hidden(n) end
function shape(n: integer): value return Shape.round(n) end
`;
const main = `local io = import "io"
local lib = import "lib"
local lua = import "lua"
local reflect = import "reflect"
local thread = import "thread"
local transfer = import "transfer"
local function apply(fn: function (integer): integer): integer return fn(4) end
local function elsewhere(fn: function (integer): integer): integer
  case thread.spawn_one<|function (integer): integer, integer|>(apply, fn):join()
  when succeeded(n) then return n
  when failed(problem) then raise problem
  else raise "cancelled" end
end
local function in_lua(fn: function (integer): integer): integer
  const state = lua.new()
  defer state:close()
  case state:run("local fn = ... return fn(4)", "=x", transfer.TransferValue.from_value(fn))
  when is_integer(n) then return n
  else raise "unexpected result" end
end
local function described(fn: function (integer): integer): integer
  case reflect.inspect(fn)
  when is_titan_function{same = value, signature = type} then
    if #signature.param_descriptors ~= 1 or #signature.return_descriptors ~= 1 or
        signature.vararg_descriptor ~= nil or signature.flexret_descriptor ~= nil then raise "wrong shape" end
    case signature.param_descriptors[1] when is_integer() then else raise "wrong parameter" end
    case signature.return_descriptors[1] when is_integer() then else raise "wrong result" end
    return same(4) as integer
  else raise "no Titan function" end
end
function main(args: {string}): integer
  const functions: const {function (integer): integer} = {lib.read(), lib.bind(10), lib.nest(20)}
  for i = 1, #functions do io.print(apply(functions[i]), in_lua(functions[i]), elsewhere(functions[i]), described(functions[i])) end
  io.print(lib.call(5), lib.read() == lib.read())
  case reflect.inspect(lib.hidden(3)) when is_record(item) then io.print(item:get(1)) else raise "no record" end
  case reflect.inspect(lib.shape(6)) when is_union(item) then io.print(item:get(1)) else raise "no union" end
  case reflect.find_nominal("lib.Shape")
  when is_union(shape) then
    const made = shape.variants[1].callable(7)
    case reflect.inspect(made) when is_union(item) then io.print(#shape.variants, item:get(1)) else raise "no variant" end
  else raise "no descriptor" end
  io.print(lib.call(100 + #args + 1))
  return 0
end
`;
const printed = '8\t8\t8\t8\n14\t14\t14\t14\n32\t32\t32\t32\n14\ttrue\n30\n6\n2\t7\n';
// Imports the source: reads one private function as a value, and calls another.
const peek = `local lib = import "lib.titan"
function peek(n: integer): integer
  const fn: function (integer): integer = lib.checked
  return fn(n) + lib.doubled(n)
end
`;
const peeker = `local io = import "io"
local lib = import "lib"
local peek = import "peek"
function main(_: {string}): integer
  io.print(lib.call(5), peek.peek(5))
  return 0
end
`;
const plain = `local io = import "io"
local lib = import "lib"
function main(_: {string}): integer
  io.print(lib.call(5), lib.read()(4))
  return 0
end
`;
const entry = (text, name) => new RegExp(`^define [^\\n]*_${name.replace('.', '\\.')}_titanentry_(lua|strict)"?\\(`, 'm').test(text);
const called = ['checked', 'Box.less'], values = ['doubled', 'Box.more', 'Hidden.new', 'Shape.round', 'Shape.flat', 'call'];

const tests = [];
const test = (name, action) => tests.push([`cli.private_entries.test_${name}`, action]);
write('app', { lib, main });
write('peek', { lib, peek, main: peeker });

for (const [target, { flags, suffix, start }] of Object.entries(targets)) {
  test(`only_values_have_entries_${target}`, () => {
    const ir = (tree, roots) => {
      titanc('-q', ...flags, '--no-opt', '-c', '--emit-llvm', '-t', tree, '-o', `${tree}-ir-${target}`, ...roots);
      return readFileSync(join(root, `${tree}-ir-${target}`, 'lib.ll'), 'utf8');
    };
    const closed = ir('app', ['lib']);
    assert.deepEqual([...called, ...values].filter((name) => entry(closed, name)), values);
    // An importer of the source may need any of them.
    const open = ir('peek', ['peek']);
    assert.deepEqual([...called, ...values].filter((name) => entry(open, name)), [...called, ...values]);
  });
  for (const flag of ['--no-opt', '--opt']) {
    const id = `${target}${flag.replaceAll('-', '_')}`;
    test(`program_behavior_${id}`, () => {
      const image = join(root, `main-${id}`, `main${suffix}`);
      titanc('-q', ...flags, flag, '-t', 'app', '-o', `main-${id}`, '--exe', image, 'main');
      const child = target === 'native' ? attempt(image, [])
        : attempt(process.execPath, [join(resolve(sdk), 'lib/titan-browser/0.7/titan-browser-run.mjs'), '--engine', 'node', image]);
      assert.equal(child.stdout.replaceAll('\r\n', '\n'), printed, child.stderr);
      assert.notEqual(child.status, 0);
      assert.match(child.stderr, /too large/);
      if (flag === '--no-opt') {
        const frames = [...child.stderr.matchAll(/^\s*lib\.titan:(\d+: in \S+)/gm)].map((match) => match[1]);
        assert.deepEqual(frames, ['2: in lib.checked', '8: in lib.Box:less', '19: in lib.call'], child.stderr);
      }
    });
    test(`source_importer_${id}`, () => {
      const image = join(root, `peek-${id}`, `main${suffix}`);
      titanc('-q', ...flags, flag, '-t', 'peek', '-o', `peek-${id}`, '--exe', image, 'main');
      assert.equal(start(image), '14\t25\n');
    });
  }
}

// The modules a build compiles. The others are reused.
const compiled = (...args) => {
  const child = attempt(resolve(driver), args);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return [...child.stderr.matchAll(/^compiled (.+)$/gm)].map((match) => match[1].trim()).sort();
};
test('objects_follow_the_source_importers', () => {
  const image = join(root, `linked${targets.native.suffix}`);
  // One source tree for all steps, because its path is part of every object's key.
  const link = (program, output = 'steps') => {
    write('tree', { main: program, peek });
    return compiled('-v', '--no-opt', '--incremental', '-t', 'tree', '-o', output, '--exe', image, 'main');
  };
  write('tree', { lib });
  const only = (output) => objects(output)['lib.o'];
  assert.deepEqual(compiled('-v', '--no-opt', '--incremental', '-c', '-t', 'tree', '-o', 'steps', 'lib'), ['lib']);
  const first = only('steps');
  // An ordinary importer needs nothing more from the object.
  assert.deepEqual(link(plain), ['main']);
  assert.equal(only('steps'), first);
  assert.equal(run(image, []), '14\t8\n');
  // A source importer does.
  assert.deepEqual(link(peeker), ['lib', 'main', 'peek']);
  assert.notEqual(only('steps'), first);
  assert.equal(run(image, []), '14\t25\n');
  // Without it, the object is the first one again.
  assert.deepEqual(link(plain), ['lib', 'main']);
  assert.equal(only('steps'), first);
  link(plain, 'clean');
  assert.deepEqual(objects('steps')['lib.o'], objects('clean')['lib.o']);
  assert.deepEqual(objects('steps')['main.o'], objects('clean')['main.o']);
  // A build without --incremental leaves objects that a later one may reuse.
  write('tree', { main: plain });
  titanc('-q', '--no-opt', '-t', 'tree', '-o', 'fresh', '--exe', image, 'main');
  assert.equal(only('fresh'), first);
  assert.deepEqual(link(plain, 'fresh'), []);
  assert.deepEqual(link(peeker, 'fresh'), ['lib', 'main', 'peek']);
  assert.equal(run(image, []), '14\t25\n');
});
// With --opt, a module may copy bodies from the modules it imports, so its key
// includes theirs. It is compiled again too, although it imports nothing private.
for (const [flag, also] of [['--no-opt', []], ['--opt', ['mid']]]) {
  const id = flag.slice(2).replace('-', '_');
  test(`ordinary_importers_${id}`, () => {
    const image = join(root, `shared-${id}${targets.native.suffix}`);
    const mid = 'local lib = import "lib"\nfunction half(n: integer): integer return lib.call(n) // 2 end\n';
    const program = (path, call) => `local io = import "io"\nlocal lib = import "${path}"\nlocal mid = import "mid"
function main(_: {string}): integer
  io.print(mid.half(5) + lib.${call}(1))
  return 0
end\n`;
    write(`mid-${id}`, { lib, mid, app: program('lib', 'call'), white: program('lib.titan', 'doubled') });
    const build = (output, name) => compiled('-v', flag, '--incremental', '-t', `mid-${id}`, '-o', output, '--exe', image, name);
    assert.deepEqual(build(`flip-${id}`, 'app'), ['app', 'lib', 'mid']);
    for (const [name, result] of [['white', '9\n'], ['app', '9\n']]) {
      const again = build(`flip-${id}`, name);
      assert.deepEqual(again.filter((module) => module !== name), ['lib', ...also]);
      assert.equal(run(image, []), result);
      build(`flip-clean-${id}-${name}`, name);
      const [kept, clean] = [objects(`flip-${id}`), objects(`flip-clean-${id}-${name}`)];
      for (const object of ['lib.o', 'mid.o']) assert.equal(kept[object], clean[object], object);
    }
  });
}
await runCases(join(out, 'private_entries.log'), tests);
