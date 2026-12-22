#!/usr/bin/env node
// Build and audit the offline WebAssembly LLVM+LLD reactor worker
// (`llvm-worker.wasm` + optional `.gz`) for the Titan 0.7 browser playground.
// Reuses `src/bridge/llvm.c` and `src/bridge/llvm_replay.c` verbatim under
// `-DTITAN_LLVM_WASM_ONLY` alongside `src/bridge/llvm_wasm_worker.cpp`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const MAX_GZIP_BYTES = 25 * 1024 * 1024;
const MAX_RAW_BYTES = 128 * 1024 * 1024;
const REQUIRED_EXPORTS = [
  'memory',
  '_initialize',
  'malloc',
  'free',
  'titan_wasm_emit',
  'titan_wasm_emit_data',
  'titan_wasm_emit_size',
  'titan_wasm_emit_error',
  'titan_wasm_emit_error_size',
  'titan_wasm_emit_clear',
  'titan_wasm_link',
  'titan_wasm_link_error',
  'titan_wasm_link_error_size',
  'titan_wasm_link_can_run_again',
  'titan_wasm_link_clear',
];
const FORBIDDEN_MAP_PATTERNS = [
  /LLVMParseIRInContext/,
  /libclang(?!_rt\b)/,
  /libLLVMX86/,
  /libLLVMAArch64/,
  /liblld(?:ELF|COFF|MachO|MinGW)\.a/,
];

function usage() {
  console.error(
    'usage: node scripts/playground_llvm_worker.mjs --out FILE ' +
    '[--llvm-build DIR] [--llvm-src DIR] [--wasi-sdk DIR] [--repo DIR] [--gzip FILE] [--map FILE]'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    out: null,
    gzip: null,
    map: null,
    llvmBuild: process.env.TITAN_WASM_LLVM_BUILD || '',
    llvmSrc: process.env.TITAN_WASM_LLVM_SRC || '',
    wasiSdk: process.env.WASI_SDK_PATH || '',
    repo: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) usage();
      return argv[++i];
    };
    if (a === '--out') opts.out = resolve(next());
    else if (a === '--gzip') opts.gzip = resolve(next());
    else if (a === '--map') opts.map = resolve(next());
    else if (a === '--llvm-build') opts.llvmBuild = resolve(next());
    else if (a === '--llvm-src') opts.llvmSrc = resolve(next());
    else if (a === '--wasi-sdk') opts.wasiSdk = resolve(next());
    else if (a === '--repo') opts.repo = resolve(next());
    else usage();
  }
  if (!opts.out) usage();
  if (!opts.wasiSdk) throw new Error('WASI_SDK_PATH (or --wasi-sdk) is required');
  if (!opts.llvmBuild) throw new Error('TITAN_WASM_LLVM_BUILD (or --llvm-build) is required');
  if (!opts.llvmSrc) {
    const inferred = resolve(opts.llvmBuild, '..', 'src', 'llvm-project-23.1.7.src');
    if (existsSync(inferred)) opts.llvmSrc = inferred;
    else throw new Error('TITAN_WASM_LLVM_SRC (or --llvm-src) is required');
  }
  return opts;
}

function llvmArchiveClosure(llvmBuild) {
  const archives = [];
  const seen = new Set();
  if (existsSync(join(llvmBuild, 'build.ninja'))) {
    const ninjaOut = execFileSync('ninja', ['-C', llvmBuild, '-t', 'query', 'lib/liblldWasm.a'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    for (const line of ninjaOut.split(/\r?\n/)) {
      const m = line.match(/^\s*\|\|\s+(lib\/libLLVM[^\s]+\.a)\s*$/);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        archives.push(join(llvmBuild, m[1]));
      }
    }
  } else {
    for (const candidate of [join(llvmBuild, 'archives.rsp'), resolve(llvmBuild, '..', 'receipts', 'archives.rsp')]) {
      if (!existsSync(candidate)) continue;
      for (const raw of readFileSync(candidate, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const p = line.startsWith('/') ? line : resolve(dirname(candidate), '..', line);
        if (!seen.has(p)) {
          seen.add(p);
          archives.push(p);
        }
      }
      if (archives.length > 0) break;
    }
  }
  if (archives.length === 0) {
    throw new Error(`could not resolve LLVM archive closure for liblldWasm.a in ${llvmBuild}`);
  }
  return archives;
}

export async function auditWorkerWasm(wasmBytes, mapPath = null) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.length === 0) {
    throw new Error('Wasm worker payload is empty');
  }
  if (wasmBytes.length > MAX_RAW_BYTES) {
    throw new Error(`raw worker ${wasmBytes.length} exceeds 128 MiB decoded cap`);
  }
  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  for (const imp of imports) {
    if (imp.module !== 'wasi_snapshot_preview1') {
      throw new Error(`unexpected Wasm worker import ${imp.module}.${imp.name}`);
    }
  }
  const exportsSet = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  for (const name of REQUIRED_EXPORTS) {
    if (!exportsSet.has(name)) {
      throw new Error(`missing required Wasm worker export '${name}'`);
    }
  }
  if (mapPath && existsSync(mapPath)) {
    const mapText = readFileSync(mapPath, 'utf8');
    for (const pat of FORBIDDEN_MAP_PATTERNS) {
      if (pat.test(mapText)) {
        throw new Error(`forbidden library/symbol retained in worker link map matching ${pat}`);
      }
    }
  }
  return { importCount: imports.length, exportCount: exportsSet.size };
}

export async function buildPlaygroundLlvmWorker(opts) {
  const cc = join(opts.wasiSdk, 'bin', 'clang');
  const cxx = join(opts.wasiSdk, 'bin', 'clang++');
  const bridgeDir = join(opts.repo, 'src', 'bridge');
  const stage = mkdtempSync(join(tmpdir(), 'titan-wasm-llvm-worker-'));
  try {
    const commonFlags = [
      '--target=wasm32-wasip1',
      '-Os',
      '-DNDEBUG',
      '-DTITAN_LLVM_WASM_ONLY',
      '-ffunction-sections',
      '-fdata-sections',
      '-fno-exceptions',
      '-D_WASI_EMULATED_MMAN',
      '-D_WASI_EMULATED_GETPID',
      '-D_WASI_EMULATED_SIGNAL',
      '-D_WASI_EMULATED_PROCESS_CLOCKS',
      `-I${bridgeDir}`,
      `-I${join(opts.llvmBuild, 'include')}`,
      `-I${join(opts.llvmSrc, 'llvm', 'include')}`,
      `-I${join(opts.llvmSrc, 'lld', 'include')}`,
    ];
    const objLlvm = join(stage, 'llvm.o');
    const objReplay = join(stage, 'llvm_replay.o');
    const objWorker = join(stage, 'llvm_wasm_worker.o');

    execFileSync(cc, [...commonFlags, '-std=c11', '-c', join(bridgeDir, 'llvm.c'), '-o', objLlvm], { stdio: 'inherit' });
    execFileSync(cc, [...commonFlags, '-std=c11', '-c', join(bridgeDir, 'llvm_replay.c'), '-o', objReplay], { stdio: 'inherit' });
    execFileSync(cxx, [...commonFlags, '-fno-rtti', '-std=c++17', '-c', join(bridgeDir, 'llvm_wasm_worker.cpp'), '-o', objWorker], { stdio: 'inherit' });

    const archives = llvmArchiveClosure(opts.llvmBuild);
    const rsp = join(stage, 'archives.rsp');
    writeFileSync(rsp, archives.join('\n') + '\n');

    mkdirSync(dirname(opts.out), { recursive: true });
    const mapFile = opts.map || join(stage, 'worker.map');
    if (opts.map) mkdirSync(dirname(opts.map), { recursive: true });

    const exportFlags = REQUIRED_EXPORTS
      .filter((n) => n !== 'memory' && n !== '_initialize')
      .map((n) => `-Wl,--export=${n}`);

    const linkArgs = [
      '--target=wasm32-wasip1',
      '-fno-exceptions',
      '-mexec-model=reactor',
      '-Wl,--gc-sections,--strip-all,--stack-first,-z,stack-size=8388608,--max-memory=2147483648',
      ...exportFlags,
      `-Wl,-Map=${mapFile}`,
      '-o', opts.out,
      objLlvm,
      objReplay,
      objWorker,
      join(opts.llvmBuild, 'lib', 'liblldWasm.a'),
      join(opts.llvmBuild, 'lib', 'liblldCommon.a'),
      `@${rsp}`,
      '-lwasi-emulated-mman',
      '-lwasi-emulated-getpid',
      '-lwasi-emulated-signal',
      '-lwasi-emulated-process-clocks',
    ];
    execFileSync(cxx, linkArgs, { stdio: 'inherit' });

    const wasmBytes = readFileSync(opts.out);
    const audit = await auditWorkerWasm(wasmBytes, mapFile);
    const sha256 = createHash('sha256').update(wasmBytes).digest('hex');

    let gzipBytes = null;
    if (opts.gzip) {
      mkdirSync(dirname(opts.gzip), { recursive: true });
      const gz = gzipSync(wasmBytes, { level: 9 });
      if (gz.length >= MAX_GZIP_BYTES) {
        throw new Error(`compressed worker ${gz.length} must stay strictly under 25 MiB static-host cap`);
      }
      writeFileSync(opts.gzip, gz);
      gzipBytes = gz.length;
    }
    return { rawBytes: wasmBytes.length, gzipBytes, sha256, ...audit };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const info = await buildPlaygroundLlvmWorker(opts);
  console.log(JSON.stringify(info));
}
