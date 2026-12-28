// Builds the .d.ts generator of the browser SDK, which is Lua, in two forms:
// titan-dts-gen, a program compiled by an installed native titanc, and the Lua
// module titan-compiler.dts, for the language server. Both carry the generator's
// modules as one text, which the browser playground also uses.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {windowsLauncher} from './windows_launcher.mjs';

const names = ['naming', 'jsdoc', 'lexer', 'parser', 'lower', 'emit_titan', 'emit_js'];
const modules = [...names.map(name => [`titan-compiler.dts.${name}`, `titan-compiler/dts/${name}.lua`]),
  ['titan-compiler.dts', 'titan-compiler/dts.lua']];

/**
 * Join the generator's modules and `entry`, which runs last, into one Lua chunk.
 * Git may have checked the modules out with CRLF line endings.
 */
export function dtsBundle(repo, entry) {
  return [`-- Bundled trusted pure-Lua Titan offline .d.ts bindgen.
local __preload = {}
local __loaded = {}
__preload["lpeglabel"] = function() return __titan_lpeglabel end
local function require(name)
  local hit = __loaded[name]
  if hit ~= nil then return hit end
  local loader = __preload[name]
  if not loader then error("dts bundle cannot require: " .. tostring(name), 2) end
  local res = loader(name)
  if res == nil then res = true end
  __loaded[name] = res
  return res
end`,
  ...modules.map(([name, file]) => `__preload[${JSON.stringify(name)}] = function()\n${readFileSync(join(repo, file), 'utf8').replace(/\r\n?/g, '\n')}\nend`),
  entry].join('\n') + '\n';
}

const main = 'return require("titan-compiler.dts")';

// A long bracket keeps the text as it is, except for a first line break and
// carriage returns.
function literal(text) {
  if (text.includes('\r')) throw new Error('the generator has carriage returns');
  let level = '=';
  while (text.includes(`]${level}]`)) level += '=';
  return `[${level}[\n${text}]${level}]`;
}

/** Write the sources of the program to `out`, and return its source directories. */
export function dtsGenSources(repo, out) {
  mkdirSync(out, {recursive: true});
  writeFileSync(join(out, 'titan_dts_gen.titan'), `local dts_gen = import "dts_gen"

function main(args: {string}): integer
  return dts_gen.run(args, ${literal(dtsBundle(repo, main))})
end
`);
  return [out, join(repo, 'tools')];
}

const windows = process.platform === 'win32', darwin = process.platform === 'darwin';
const exe = windows ? '.exe' : '';

const units = ['lplcap', 'lplcode', 'lplprint', 'lpltree', 'lplvm'];

// titan-compiler/dts.lua and the LPegLabel that it requires, which needs Lua alone.
function buildLuaModule({clang, prefix, out, repo, env}) {
  const pack = join(prefix, 'lib/titan/0.7'), lpeglabel = join(repo, 'vendor/lpeglabel');
  mkdirSync(join(out, 'lua/titan-compiler'), {recursive: true});
  writeFileSync(join(out, 'lua/titan-compiler/dts.lua'),
    `local __titan_lpeglabel = require("titan_dts_lpeglabel")\n${dtsBundle(repo, main)}`);
  const lld = process.env.LD_LLD || env.TITAN_LLD;
  const link = windows ? ['-shared', '-Wl,--no-insert-timestamp', '-static-libgcc']
    : darwin ? ['-target', 'arm64-apple-macosx14.0.0', '-fPIC', '-bundle', '-undefined', 'dynamic_lookup', '-Wl,-exported_symbol,_luaopen_titan_dts_lpeglabel']
      : ['-fPIC', '-shared', lld ? `--ld-path=${lld}` : '-fuse-ld=lld'];
  // LPegLabel's assertions carry their file names.
  execFileSync(clang, ['-std=c99', '-O2', '-fvisibility=hidden', `-ffile-prefix-map=${resolve(repo)}=.`,
    ...(windows ? ['-DLUA_BUILD_AS_DLL'] : []),
    '-DPATTERN_T="titan.dts.lpeglabel.912b0b9e.pattern"', '-DMAXSTACKIDX="titan.dts.lpeglabel.912b0b9e.maxstack"',
    `-I${pack}/include/lua`, `-I${lpeglabel}`, join(repo, 'tools/dts_lpeglabel.c'), ...units.map(name => join(lpeglabel, name + '.c')),
    ...(windows ? [join(pack, 'lib/liblua55.a')] : []), ...link,
    '-o', join(out, 'lua/titan_dts_lpeglabel' + (windows ? '.dll' : '.so'))], {env, stdio: 'inherit'});
}

/** Compile the program and the Lua module into `out` with the Titan installed in `prefix`. */
export function buildDtsGen(prefix, out, repo = '.') {
  const env = {...process.env};
  for (const name of Object.keys(env)) if (/^TITAN_(?:ROOT|TARGET|PATH|BROWSER_SDK)/i.test(name)) delete env[name];
  const bindir = execFileSync(process.env.LLVM_CONFIG || 'llvm-config', ['--bindir'], {encoding: 'utf8'}).trim();
  const clang = join(bindir, 'clang' + exe);
  Object.assign(env, {TITAN_CLANG: clang, TITAN_AR: join(bindir, 'llvm-ar' + exe)});
  if (windows) env.TITAN_LLD = process.env.LD_LLD || join(bindir, 'ld.lld.exe');
  else if (process.env.LD_LLD) env.TITAN_LLD = process.env.LD_LLD;
  if (darwin && !env.SDKROOT) env.SDKROOT = execFileSync('xcrun', ['--show-sdk-path'], {encoding: 'utf8'}).trim();
  rmSync(out, {recursive: true, force: true});
  const lpeglabel = join(repo, 'vendor/lpeglabel');
  const objects = units.flatMap(name => ['--c-source', join(lpeglabel, name + '.c')]);
  const name = 'titan-dts-gen';
  execFileSync(join(prefix, 'bin/titanc' + exe), ['-q', '--opt', '-o', join(out, 'objects'),
    '-t', dtsGenSources(repo, join(out, 'src')).join(';'), '-I', lpeglabel, ...objects, ...(windows ? [] : ['--static']),
    '--exe', join(out, windows ? name + '-driver.exe' : name), 'titan_dts_gen'], {env, stdio: 'inherit'});
  buildLuaModule({clang, prefix, out, repo, env});
  if (windows) windowsLauncher({clang, pack: join(prefix, 'lib/titan/0.7'), work: join(out, 'launcher'), name, out: join(out, name + '.exe')});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [out, ...extra] = process.argv.slice(2);
  if (!out || extra.length) throw new Error('usage: dts_gen.mjs OUT');
  const candidates = [process.env.TITAN_NATIVE_PREFIX, process.env.ROCKS_TREE, process.env.PREFIX].filter(Boolean);
  const prefix = candidates.find(path => existsSync(join(path, 'bin/titanc' + exe)));
  if (!prefix) throw new Error(`titan-dts-gen needs the native Titan of this version, but there is none in ${candidates.join(' or ')}`);
  buildDtsGen(resolve(prefix), resolve(out));
}
