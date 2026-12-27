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
  .trimEnd().split('\n').map(line => {
    const [name, version, platform, sha256, url] = line.split('\t');
    return {name, version, platform, sha256, url};
  });

const firstLine = text => text.trim().split(/\r?\n/)[0];

// The version line of a tool, or why it does not run.
function versionOf(file) {
  try {
    return {text: firstLine(execFileSync(file, ['--version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}))};
  } catch (error) {
    // STATUS_DLL_NOT_FOUND. Another copy of the tool would fail in the same way.
    if (windows && (error.status | 0) === -1073741515) {
      throw new ToolchainError(needsRuntime(file));
    }
    return {problem: `${file} does not run: ${firstLine(error.stderr || '') || error.code || `status ${error.status}`}`};
  }
}

const needsRuntime = what => `${what} needs the Microsoft Visual C++ Redistributable (x64).\n` +
  'Install it from https://aka.ms/vs/17/release/vc_redist.x64.exe and try again.';

function wasiProblem(root) {
  let version;
  try { version = readFileSync(join(root, 'VERSION'), 'utf8'); } catch { return `${root} has no VERSION file`; }
  if (!/^\s*34(?:\.|\r|\n|$)/.test(version)) return `${root} is wasi-sdk ${firstLine(version)}`;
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

const isFile = file => statSync(file, {throwIfNoEntry: false})?.isFile() === true;
const searchPath = env => (env.PATH || '').split(delimiter).filter(Boolean);
// An override may be a plain name, for PATH, as in WASM_OPT=wasm-opt.
const program = (name, env) => /[\\/]/.test(name) ? resolve(name)
  : searchPath(env).map(entry => resolve(entry, name)).find(isFile) || resolve(name);

const tools = {
  'wasi-sdk': {
    title: 'wasi-sdk 34',
    variable: 'WASI_SDK_PATH',
    remedy: 'install it from https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-34 and set WASI_SDK_PATH to its directory',
    explicit: env => env.WASI_SDK_PATH && resolve(env.WASI_SDK_PATH),
    managed: dir => dir,
    // A host Clang on PATH has no ../VERSION. Some Linux packages use /opt and leave PATH alone.
    installed: env => [...searchPath(env).filter(entry => existsSync(join(entry, `clang${exe}`)) && existsSync(join(entry, '../VERSION')))
      .map(entry => resolve(entry, '..')), ...(!windows && existsSync('/opt/wasi-sdk') ? ['/opt/wasi-sdk'] : [])],
    problem: wasiProblem,
  },
  binaryen: {
    title: 'Binaryen 134',
    variable: 'WASM_OPT',
    remedy: 'install it from https://github.com/WebAssembly/binaryen/releases/tag/version_134.a and set BINARYEN_ROOT to its directory',
    explicit: env => env.WASM_OPT ? program(env.WASM_OPT, env)
      : env.BINARYEN_ROOT && resolve(env.BINARYEN_ROOT, `bin/wasm-opt${exe}`),
    managed: dir => join(dir, `bin/wasm-opt${exe}`),
    installed: env => searchPath(env).map(entry => resolve(entry, `wasm-opt${exe}`)).filter(isFile),
    problem: file => binaryenProblem(file),
  },
  // Only for the first two stages of scripts/bootstrap_stage.mjs, which run Titan 0.6.7.
  'bootstrap-binaryen': {
    title: 'Binaryen 133',
    variable: 'BOOTSTRAP_WASM_OPT',
    remedy: 'install it from https://github.com/WebAssembly/binaryen/releases/tag/version_133 and set BOOTSTRAP_WASM_OPT to its wasm-opt',
    explicit: env => env.BOOTSTRAP_WASM_OPT && program(env.BOOTSTRAP_WASM_OPT, env),
    managed: dir => join(dir, `bin/wasm-opt${exe}`),
    installed: () => [],
    problem: file => binaryenProblem(file, 133),
  },
};

// The path of a usable tool, or why each one that is there cannot be used.
function find(name, sdk, env) {
  const tool = tools[name];
  const explicit = tool.explicit(env);
  if (explicit) {
    const problem = tool.problem(explicit);
    if (problem) throw new ToolchainError(`${tool.title} is required, but the environment selects another: ${problem}`);
    return {path: explicit};
  }
  const managed = sdk && resolve(sdk, 'toolchain', name);
  const rejected = [];
  for (const path of [...(managed && existsSync(managed) ? [tool.managed(managed)] : []), ...tool.installed(env)]) {
    const problem = tool.problem(path);
    if (!problem) return {path};
    rejected.push(problem);
  }
  return {rejected};
}

const missing = (name, rejected) => `${tools[name].title} is required${rejected.length ? `, but ${rejected.join(', and ')}` : ''}.\n` +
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
  http.setGlobalProxyFromEnv();
  try {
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

const isDirectory = path => lstatSync(path, {throwIfNoEntry: false})?.isDirectory() === true;

async function install(name, sdk) {
  const tool = tools[name], pin = pins.find(row => row.name === name && row.platform === host);
  const parent = resolve(sdk, 'toolchain'), target = join(parent, name);
  if (lstatSync(target, {throwIfNoEntry: false}) && !(isDirectory(target) && existsSync(join(target, marker)))) {
    throw new ToolchainError(`${target} is not ${tool.title}, and Titan did not put it there. Move it away and try again.`);
  }
  step(`downloading ${tool.title}`);
  mkdirSync(parent, {recursive: true});
  // Beside the target, for the rename. The mark lets an uninstall remove an interrupted one.
  const stage = mkdtempSync(join(parent, '.stage-'));
  try {
    writeFileSync(join(stage, marker), pin.url + '\n');
    await download(pin, join(stage, 'archive.tar.gz'));
    const built = join(stage, name);
    mkdirSync(built);
    // Relative names: GNU tar takes C: for a remote host, and Windows has its own tar as well.
    execFileSync('tar', ['-xzf', 'archive.tar.gz', '-C', name, '--strip-components=1', ...(windows ? [] : ['--no-same-owner'])],
      {cwd: stage, stdio: ['ignore', 'ignore', 'inherit']});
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
    const finished = () => existsSync(target) && !tool.problem(tool.managed(target));
    if (!finished()) {
      rmSync(target, {recursive: true, force: true});
      try { renameSync(built, target); } catch (error) { if (!finished()) throw error; }
    }
    return tool.managed(target);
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
  if (windows && absent.length && ![join(env.SystemRoot || 'C:/Windows', 'System32'), ...searchPath(env)]
    .some(entry => existsSync(join(entry, 'vcruntime140_1.dll')))) throw new ToolchainError(needsRuntime(tools[absent[0]].title));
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
