// Shared by direct replay and portable compiler checks. Keep libLLVM and
// libclang-cpp out of the compiler image and build a replaceable host tool.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { note } from './bootstrap_progress.mjs';

// Omit -isystem <includedir> when it is a combined C/C++ sysroot (e.g. MSYS2
// CLANG64) so Clang searches include/c++/v1 before C headers like stdio.h.
export function cxxIncludeFlags(includedir) {
  return existsSync(join(includedir, 'stdio.h')) ? [] : ['-isystem', includedir];
}

// `objects` maps the units that earlier tools of the same build compiled to their
// object files. All tools link the Clang bridge, which takes longest to compile.
export function buildWorker(root, objects) {
  return buildTool(root, 'llvm-worker', ['llvm', 'llvm_main', 'llvm_replay'], objects);
}

export function buildLayoutProbe(root, objects) {
  return buildTool(root, 'target-layout', ['target_layout'], objects);
}

export function buildQuery(root, objects) {
  return buildTool(root, 'query', ['query_main'], objects);
}

let reported = false;

function buildTool(root, name, sources, compiled = new Map()) {
  mkdirSync(root, { recursive: true });
  const llvmConfig = process.env.LLVM_CONFIG || 'llvm-config';
  const config = (...args) => execFileSync(llvmConfig, args, { encoding: 'utf8' }).trim().split(/\s+/);
  const [version] = config('--version');
  assert.match(version, /^23\.1\./);
  if (!reported) note(`LLVM ${version}, Node ${process.version}`);
  reported = true;
  const [bin] = config('--bindir');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const clang = join(bin, `clang${exe}`);
  const clangxx = join(bin, `clang++${exe}`);
  const out = join(root, `${name}${exe}`);
  const [includedir] = config('--includedir');
  const warnings = ['-Wall', '-Wextra', '-Werror'];
  const units = [...sources, 'clang', 'query'];
  for (const unit of units) {
    if (compiled.has(unit)) continue;
    const obj = join(root, `${unit}.o`);
    const cxx = unit === 'clang' || unit === 'query' || unit === 'query_main';
    const flags = cxx ? [...config('--cxxflags').filter(flag => !flag.startsWith('-I')),
      ...cxxIncludeFlags(includedir), '-fexceptions'] : [...config('--cflags'), '-std=c11'];
    execFileSync(cxx ? clangxx : clang, [...flags, ...warnings, '-O1', '-c',
      `src/bridge/${unit}.${cxx ? 'cpp' : 'c'}`, '-o', obj]);
    compiled.set(unit, obj);
  }
  const rpath = process.platform === 'win32' ? [] : [`-Wl,-rpath,${config('--libdir')[0]}`];
  execFileSync(clangxx, [...units.map(unit => compiled.get(unit)), ...config('--ldflags'), '-lclang-cpp',
    ...config('--libs', '--system-libs'), ...rpath, '-o', out]);
  return out;
}

export function dataLayout(triple) {
  const ir = execFileSync('clang', ['-target', triple, '-ffreestanding', '-x', 'c', '-S', '-emit-llvm',
    '-o', '-', '-'], { input: '', encoding: 'utf8' });
  return ir.match(/^target datalayout = "([^"]+)"/m)[1];
}
