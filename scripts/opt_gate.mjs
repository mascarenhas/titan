// What the gates of bodies copied between modules share: the modules of a call
// chain, a directory to build them in, and a reader of the LLVM IR that results.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const lowest = (n) => `function h(x: integer): integer return x + ${n} end\n`;
export const sources = {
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
  // This one never imports the module whose record it reads.
  glance: `local pose = import "pose"
function glance(x: float): float return pose.posed(x).x end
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
local glance = import "glance"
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
function glanced(x: float): float return glance.glance(x) end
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
  io.print(user.posed(2.0), user.replaced(1.5).x, user.glanced(2.0))
  return 0
end
`,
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
export const bodies = (text, name) => {
  const [entry, ...rest] = body(text, name).slice(body(text, name).indexOf('{\n') + 2).split(/\n(?=[\w.]+:)/);
  const blocks = new Map(rest.map((block) => [block.slice(0, block.indexOf(':')), block]));
  assert.match(entry, /load i8/, `${name} has one body`);
  // LLVM may test for the opposite.
  const [, test] = entry.match(/icmp (eq|ne) i\d+ [^,]+, 0/);
  const [, yes, no] = entry.match(/br i1 [^,]+, label %([\w.]+), label %([\w.]+)/);
  const [fast, original] = test === 'ne' ? [yes, no] : [no, yes];
  return { fast: reached(blocks, fast), original: reached(blocks, original) };
};

export function workspace(out, prefix, driver, sdk) {
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(resolve(out), prefix));

  const attempt = (command, args, extra = {}) => spawnSync(command, args, {
    cwd: root, env: { ...process.env, TITAN_ROOT: resolve(sdk), ...extra }, encoding: 'utf8',
  });
  const run = (command, args, extra) => {
    const child = attempt(command, args, extra);
    assert.equal(child.status, 0, `${command} ${args.join(' ')}: ${child.stdout}${child.stderr}`);
    return child.stdout.replaceAll('\r\n', '\n');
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

  const runner = join(resolve(sdk), 'lib/titan-browser/0.7/titan-browser-run.mjs');
  const targets = {
    native: { flags: [], suffix: process.platform === 'win32' ? '.exe' : '', start: (image) => run(image, []) },
    browser: { flags: ['-T', 'browser'], suffix: '.mjs', start: (image) => run(process.execPath, [runner, '--engine', 'node', image]) },
  };
  const objects = (directory) => Object.fromEntries(readdirSync(join(root, directory)).filter((name) => name.endsWith('.o'))
    .sort().map((name) => [name, readFileSync(join(root, directory, name)).toString('base64')]));
  return { root, attempt, run, titanc, write, targets, objects };
}
