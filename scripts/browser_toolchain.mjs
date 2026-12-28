// The tools that link a browser program: wasi-sdk 34 and Binaryen 134.
//
//   node scripts/browser_toolchain.mjs DIRECTORY [wasi-sdk|binaryen|bootstrap-binaryen ...]
//
// finds them, downloads what is missing into DIRECTORY/toolchain, and prints the
// environment variables that select them. An installation of the browser SDK does
// the same with its own directory, <tree>/lib/titan-browser/0.7.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import {delimiter, join, resolve} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {finishProgress, startProgress, step} from './bootstrap_progress.mjs';

const windows = process.platform === 'win32';
const exe = windows ? '.exe' : '';
const host = `${process.platform}-${process.arch}`;
// Only a directory with this file is one that Titan may replace or remove.
const marker = '.titan-managed';

/** What the user can correct. Print the message without a stack trace. */
export class ToolchainError extends Error {
  name = 'ToolchainError';
}

const pins = readFileSync(new URL('../vendor/browser-toolchain/dependencies.tsv', import.meta.url), 'utf8')
  .trimEnd().split(/\r?\n/).map(line => {
    const [name, version, platform, sha256, url] = line.split('\t');
    return {name, version, platform, sha256, url};
  });

const firstLine = text => text.trim().split(/\r?\n/)[0];

// The version line of a tool, or why it does not run.
function versionOf(file) {
  try {
    return {text: firstLine(execFileSync(file, ['--version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}))};
  } catch (error) {
    // STATUS_DLL_NOT_FOUND. Without the runtime, another copy would fail in the same way.
    if (windows && (error.status | 0) === -1073741515) {
      if (!hasRuntime(process.env)) throw new ToolchainError(needsRuntime(file));
      return {problem: `${file} does not run: a DLL that it needs is missing`};
    }
    return {problem: `${file} does not run: ${firstLine(error.stderr || '') || error.code || `status ${error.status}`}`};
  }
}

const hasRuntime = env => !windows || [join(env.SystemRoot || 'C:/Windows', 'System32'), ...searchPath(env)]
  .some(entry => existsSync(join(entry, 'vcruntime140_1.dll')));
const needsRuntime = what => `${what} needs the Microsoft Visual C++ Redistributable (x64).\n` +
  'Install it from https://aka.ms/vs/17/release/vc_redist.x64.exe and try again.';

const wasiVersion = /^\s*34(?:\.|\r|\n|$)/;
const isWasi = root => {
  try { return isProgram(join(root, `bin/clang${exe}`)) && wasiVersion.test(readFileSync(join(root, 'VERSION'), 'utf8')); }
  catch { return false; }
};

function wasiProblem(root) {
  let version;
  try { version = readFileSync(join(root, 'VERSION'), 'utf8'); } catch { return `${root} has no VERSION file`; }
  if (!wasiVersion.test(version)) return `${root} is wasi-sdk ${firstLine(version)}`;
  for (const name of [`bin/clang${exe}`, `bin/wasm-ld${exe}`, `bin/llvm-ar${exe}`, `bin/llvm-ranlib${exe}`, 'share/wasi-sysroot']) {
    if (!existsSync(join(root, name))) return `${root} has no ${name}`;
  }
  return versionOf(join(root, `bin/clang${exe}`)).problem;
}

/** Why `file` is not the wasm-opt of Binaryen `release`, or undefined if it is. */
export function binaryenProblem(file, release = 134) {
  const {text, problem} = versionOf(file);
  return problem || (new RegExp(`\\bversion ${release}\\b`).test(text) ? undefined : `${file} is ${text || 'not wasm-opt'}`);
}

const isProgram = file => {
  try {
    const info = statSync(file);
    return info.isFile() && (windows || (info.mode & 0o111) !== 0);
  } catch { return false; }
};
const searchPath = env => (env.PATH || '').split(delimiter).filter(Boolean);
// An override may be a plain name, for PATH, as in WASM_OPT=wasm-opt.
// Windows adds .exe to a name without it.
const program = (name, env) => {
  const file = windows && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  return /[\\/]/.test(name) ? resolve(file) : searchPath(env).map(entry => resolve(entry, file)).find(isProgram) || resolve(file);
};

// `installed` is the one that titanc uses if there is no managed one, whether or
// not it is any good (build/discovery.titan). Skipping it here would leave titanc
// with it. A download comes first for both.
const tools = {
  'wasi-sdk': {
    title: 'wasi-sdk 34',
    directory: 'wasi-sdk-34',
    variable: 'WASI_SDK_PATH',
    remedy: 'install it from https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-34 and set WASI_SDK_PATH to its directory',
    explicit: env => env.WASI_SDK_PATH && resolve(env.WASI_SDK_PATH),
    managed: dir => dir,
    // Some Linux packages use /opt and leave PATH alone.
    installed: env => [...searchPath(env).filter(entry => isProgram(join(entry, `clang${exe}`))).map(entry => resolve(entry, '..')),
      ...(windows ? [] : ['/opt/wasi-sdk'])].find(isWasi),
    problem: wasiProblem,
  },
  binaryen: {
    title: 'Binaryen 134',
    directory: 'binaryen-134',
    variable: 'WASM_OPT',
    remedy: 'install it from https://github.com/WebAssembly/binaryen/releases/tag/version_134.a and set BINARYEN_ROOT to its directory',
    explicit: env => env.WASM_OPT ? program(env.WASM_OPT, env)
      : env.BINARYEN_ROOT && resolve(env.BINARYEN_ROOT, `bin/wasm-opt${exe}`),
    managed: dir => join(dir, `bin/wasm-opt${exe}`),
    installed: env => searchPath(env).map(entry => resolve(entry, `wasm-opt${exe}`)).find(isProgram),
    problem: file => binaryenProblem(file),
  },
  // Only for the first two stages of scripts/bootstrap_stage.mjs, which run Titan 0.6.7.
  'bootstrap-binaryen': {
    title: 'Binaryen 133',
    directory: 'bootstrap-binaryen-133',
    variable: 'BOOTSTRAP_WASM_OPT',
    remedy: 'install it from https://github.com/WebAssembly/binaryen/releases/tag/version_133 and set BOOTSTRAP_WASM_OPT to its wasm-opt',
    explicit: env => env.BOOTSTRAP_WASM_OPT && program(env.BOOTSTRAP_WASM_OPT, env),
    managed: dir => join(dir, `bin/wasm-opt${exe}`),
    installed: () => undefined,
    problem: file => binaryenProblem(file, 133),
  },
};

// The managed tool at `target`. If it cannot be used, it may still be in use or
// not ours. Nothing here removes it: each release has a directory of its own, so
// none has to make room.
const occupied = target => lstatSync(target, {throwIfNoEntry: false}) !== undefined;
function adopt(tool, target) {
  const path = tool.managed(target), problem = tool.problem(path);
  if (problem) throw new ToolchainError(`${target} is in the way: ${problem}. Move it away and try again.`);
  return path;
}

// The path of a usable tool, or why the installed one cannot be used.
function find(name, sdk, env) {
  const tool = tools[name];
  const explicit = tool.explicit(env);
  if (explicit) {
    const problem = tool.problem(explicit);
    if (problem) throw new ToolchainError(`${tool.title} is required, but the environment selects another: ${problem}`);
    return {path: explicit};
  }
  const managed = sdk && resolve(sdk, 'toolchain', tool.directory);
  if (managed && occupied(managed)) return {path: adopt(tool, managed)};
  const path = tool.installed(env);
  const rejected = path && tool.problem(path);
  return path && !rejected ? {path} : {rejected};
}

const missing = (name, rejected) => `${tools[name].title} is required${rejected ? `, but ${rejected}` : ''}.\n` +
  (rejected ? `  Titan uses the first one on PATH. If you have another, set ${tools[name].variable} to it.\n` : '') +
  `  To provide it, ${tools[name].remedy}.`;

/** The tools `names`, by name. `sdk` is the browser SDK directory that may have downloaded ones. Nothing is downloaded. */
export function findTools(names, sdk, env = process.env) {
  const found = {}, problems = [];
  for (const name of names) {
    const {path, rejected} = find(name, sdk, env);
    if (path) found[name] = path;
    else problems.push(missing(name, rejected));
  }
  if (problems.length) throw new ToolchainError(problems.join('\n'));
  return found;
}

const pair = found => ({wasi: found['wasi-sdk'], optimizer: found.binaryen});

/** The root of wasi-sdk 34 and the wasm-opt of Binaryen 134, without a download. */
export function findToolchain(sdk = process.env.TITAN_BROWSER_SDK, env = process.env) {
  return pair(findTools(['wasi-sdk', 'binaryen'], sdk, env));
}

async function download({url, sha256}, file) {
  try {
    http.setGlobalProxyFromEnv();
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP status ${response.status}`);
    const hash = createHash('sha256');
    await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
      for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
    }, createWriteStream(file));
    const digest = hash.digest('hex');
    if (digest !== sha256) throw new Error(`its SHA-256 is ${digest}, not ${sha256}`);
  } catch (error) {
    throw new ToolchainError(`cannot download ${url}: ${error.cause?.message || error.message}`);
  }
}

async function install(name, sdk) {
  const tool = tools[name], pin = pins.find(row => row.name === name && row.platform === host);
  const parent = resolve(sdk, 'toolchain'), target = join(parent, tool.directory);
  step(`downloading ${tool.title}`);
  mkdirSync(parent, {recursive: true});
  // Beside the target, for the rename. The mark lets an uninstall remove it, even an interrupted one.
  const stage = mkdtempSync(join(parent, '.stage-'));
  try {
    writeFileSync(join(stage, marker), pin.url + '\n');
    await download(pin, join(stage, 'archive.tar.gz'));
    const built = join(stage, name);
    mkdirSync(built);
    // Relative names: GNU tar takes C: for a remote host, and Windows has its own tar as well.
    try {
      execFileSync('tar', ['-xzf', 'archive.tar.gz', '-C', name, '--strip-components=1', ...(windows ? [] : ['--no-same-owner'])],
        {cwd: stage, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe']});
    } catch (error) {
      throw new ToolchainError(`cannot unpack ${pin.url}: ${error.code === 'ENOENT' ? 'tar is not on PATH' : firstLine(error.stderr || error.message)}`);
    }
    // Binaryen unpacks to 330 MB. Titan runs one program of it, with its shared library on macOS.
    if (name !== 'wasi-sdk') {
      for (const entry of readdirSync(built, {recursive: true, withFileTypes: true})) {
        if (!entry.isDirectory() && !/^wasm-opt(?:\.exe)?$|\.(?:dylib|dll)$/.test(entry.name)) rmSync(join(entry.parentPath, entry.name));
      }
    }
    writeFileSync(join(built, marker), pin.url + '\n');
    const problem = tool.problem(tool.managed(built));
    if (problem) throw new ToolchainError(`the download of ${tool.title} cannot be used: ${problem}`);
    // Another installation may have finished first, before this line or after it.
    // Then use what it installed. The rename can only replace an empty directory.
    try { if (!occupied(target)) renameSync(built, target); }
    catch (error) { if (!occupied(target)) throw error; }
    return adopt(tool, target);
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}

/** Like findTools, but download into `sdk`/toolchain what is missing, unless TITAN_OFFLINE is 1. */
export async function obtainTools(names, sdk, env = process.env) {
  const found = {}, absent = [], problems = [];
  for (const name of names) {
    const {path, rejected} = find(name, sdk, env);
    if (path) { found[name] = path; continue; }
    absent.push(name);
    const pinned = pins.some(row => row.name === name && row.platform === host);
    if (!pinned) problems.push(`${missing(name, rejected)}\n  Titan has no download of it for ${host}.`);
    else if (env.TITAN_OFFLINE === '1') problems.push(`${missing(name, rejected)}\n  Without TITAN_OFFLINE=1, Titan downloads it.`);
  }
  if (problems.length) throw new ToolchainError(problems.join('\n'));
  // Say so before a long download that could not run.
  if (absent.length && !hasRuntime(env)) throw new ToolchainError(needsRuntime(tools[absent[0]].title));
  for (const name of absent) {
    try { found[name] = await install(name, sdk); }
    catch (error) {
      if (error instanceof ToolchainError) error.message += `\n  To provide ${tools[name].title} yourself, ${tools[name].remedy}.`;
      throw error;
    }
  }
  return found;
}

/** Like findToolchain, but download what is missing. */
export async function obtainToolchain(sdk, env = process.env) {
  return pair(await obtainTools(['wasi-sdk', 'binaryen'], sdk, env));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, ...names] = process.argv.slice(2);
  if (!directory || names.some(name => !Object.hasOwn(tools, name))) {
    console.error(`usage: node ${fileURLToPath(import.meta.url)} DIRECTORY [${Object.keys(tools).join('|')} ...]`);
    process.exit(2);
  }
  startProgress('browser tools');
  try {
    const found = await obtainTools(names.length ? names : ['wasi-sdk', 'binaryen'], directory);
    finishProgress(true);
    for (const [name, path] of Object.entries(found)) console.log(`${tools[name].variable}=${windows ? path.replace(/\\/g, '/') : path}`);
  } catch (error) {
    finishProgress(false);
    if (!(error instanceof ToolchainError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
