// Shared by direct replay and portable compiler checks. Keep libLLVM and
// libclang-cpp out of the compiler image and build a replaceable host tool.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Omit -isystem <includedir> when it is a combined C/C++ sysroot (e.g. MSYS2
// CLANG64) so Clang searches include/c++/v1 before C headers like stdio.h.
export function cxxIncludeFlags(includedir) {
  return existsSync(join(includedir, 'stdio.h')) ? [] : ['-isystem', includedir];
}

export function buildWorker(root) {
  return buildTool(root, 'llvm-worker', ['llvm', 'llvm_main', 'llvm_replay']);
}

export function buildLayoutProbe(root) {
  return buildTool(root, 'target-layout', ['target_layout']);
}

export function buildQuery(root) {
  return buildTool(root, 'query', ['query_main']);
}

function buildTool(root, name, sources) {
  mkdirSync(root, { recursive: true });
  const llvmConfig = process.env.LLVM_CONFIG || 'llvm-config';
  const config = (...args) => execFileSync(llvmConfig, args, { encoding: 'utf8' }).trim().split(/\s+/);
  const [version] = config('--version');
  assert.match(version, /^23\.1\./);
  const [bin] = config('--bindir');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const clang = join(bin, `clang${exe}`);
  const clangxx = join(bin, `clang++${exe}`);
  const out = join(root, `${name}${exe}`);
  const [includedir] = config('--includedir');
  const warnings = ['-Wall', '-Wextra', '-Werror'];
  const objects = [];
  for (const unit of [...sources, 'clang', 'query']) {
    const obj = join(root, `${unit}.o`);
    const cxx = unit === 'clang' || unit === 'query' || unit === 'query_main';
    const flags = cxx ? [...config('--cxxflags').filter(flag => !flag.startsWith('-I')),
      ...cxxIncludeFlags(includedir), '-fexceptions'] : [...config('--cflags'), '-std=c11'];
    execFileSync(cxx ? clangxx : clang, [...flags, ...warnings, '-O1', '-c',
      `src/bridge/${unit}.${cxx ? 'cpp' : 'c'}`, '-o', obj]);
    objects.push(obj);
  }
  const rpath = process.platform === 'win32' ? [] : [`-Wl,-rpath,${config('--libdir')[0]}`];
  execFileSync(clangxx, [...objects, ...config('--ldflags'), '-lclang-cpp',
    ...config('--libs', '--system-libs'), ...rpath, '-o', out]);
  console.log(`LLVM ${version}, Node ${process.version}`);
  return out;
}

export function dataLayout(triple) {
  const ir = execFileSync('clang', ['-target', triple, '-ffreestanding', '-x', 'c', '-S', '-emit-llvm',
    '-o', '-', '-'], { input: '', encoding: 'utf8' });
  return ir.match(/^target datalayout = "([^"]+)"/m)[1];
}
