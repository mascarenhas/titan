// A source-free ABI 2 host tests the new compiler library as a direct Titan
// consumer. An independently started Lua process tests the same DSO via the
// Titan package searcher, with neither checkout Lua nor package.cpath aliases.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const sdk = process.env.TITAN_ROOT;
assert(sdk && sdk !== process.env.TITAN_S0_PREFIX, 'use the full metered SDK, not S0');
const root = resolve(process.argv[2]);
const provider = join(root, 'lib/titan/0.6');
const consumer = join(root, 'consumer');
const compiler = join(sdk, 'bin/titanc');
const roots = ['source', 'diagnostic', 'sha256', 'target', 'syntax', 'parser', 'cmodel', 'bridge', 'clang',
  'types', 'checker', 'analysis', 'abi', 'tir', 'verifier', 'lower', 'opt', 'physical', 'metaread', 'metadata',
  'backend', 'llvm', 'objects', 'resolver', 'browsertrace', 'build', 'driver'].map(name => `titan-compiler.${name}`);
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
mkdirSync(consumer, { recursive: true });
run(compiler, ['-q', '--incremental', '-j4', '-o', provider, '-t', 'src', ...roots]);
for (const ext of ['so', 'a']) assert(existsSync(join(provider, `titan-compiler.${ext}`)));
const module = 'compiler_client';
copyFileSync(`spec/backend/${module}.titan`, join(consumer, `${module}.titan`));
const env = { ...process.env, TITAN_PATH_0_6: `${provider};${sdk}/lib/titan/0.6` };
const args = ['-t', '.', '-q', '--incremental', '-j4'];
for (const mode of ['shared', 'static']) {
  const exe = join(consumer, mode, 'check');
  run(compiler, [...args, ...(mode === 'static' ? ['--static'] : []), '-o', mode, '--exe', exe, module], { cwd: consumer, env });
  run(exe, [], { cwd: consumer, env });
}
const script = `
package.path = ''
package.cpath = arg[1] .. '/lib/lua/5.5/?.so'
require 'titan'
assert(not package.loaded['titan-compiler.source'])
local source = require 'titan-compiler.source'
local parser = require 'titan-compiler.parser'
local syntax = require 'titan-compiler.syntax'
local driver = require 'titan-compiler.driver'
local module, required = syntax.normalize_import('string.titan')
assert(type(driver.open) == 'function' and module == 'titan.string' and required)
local input = source.SourceFile('in.titan', '/in.titan', 'x = 42', 8)
local tree, problem = parser.parse(input)
assert(tree and problem == nil and tree.file == input)
assert(tree.declarations[1].span:text() == 'x = 42')
collectgarbage('collect')
assert(require('titan-compiler.driver') == driver)
`;
run(join(sdk, 'bin/lua'), ['-E', '-', sdk], { cwd: consumer, env, input: script, stdio: ['pipe', 'inherit', 'inherit'] });
const dynamic = execFileSync('llvm-readobj', ['--needed-libs', join(provider, 'titan-compiler.so')]).toString();
assert(!/libLLVM|libclang/.test(dynamic));
console.log(`${roots.length} compiler modules, source-free shared/static Titan and plain Lua passed; DSO ${readFileSync(join(provider, 'titan-compiler.so')).length} B`);
