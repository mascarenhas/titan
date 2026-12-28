// Every invocation uses a fresh private VFS. Only S1 accepts the runner's
// previously approved provider digests. Ordinary compilers meter every read.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compilerLink } from './compiler_link.mjs';

const limit = 512 * 1024 * 1024;
function word(n) { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(n); return bytes; }
function field(data) { return [word(data.length), data]; }

// compiler.wasm runs in a POSIX WASI VFS whose paths must start with '/'.
// On POSIX hosts this is the identity; on Windows it maps X:\a\b <-> /__titan_win__/X/a/b.
export function toGuestPath(file, platform = process.platform) {
  if (platform !== 'win32') return file;
  const slash = file.replace(/\\/g, '/');
  const match = slash.match(/^([A-Za-z]):(?:\/(.*))?$/);
  if (!match) return slash;
  const tail = (match[2] || '').replace(/\/+$/, '');
  return tail ? `/__titan_win__/${match[1].toUpperCase()}/${tail}` : `/__titan_win__/${match[1].toUpperCase()}`;
}

export function fromGuestPath(text) {
  return text.replace(/\/__titan_win__\/([A-Za-z])(?=\/|$)/g, '$1:');
}

export function rewriteWinTcq6(frameBytes) {
  const bytes = Buffer.from(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  if (bytes.length < 44 || bytes.toString('latin1', 4, 8) !== 'TCQ\x06') return bytes;
  const declared = bytes.readUInt32LE(0);
  if (declared + 4 !== bytes.length) return bytes;
  let at = 44;
  const take = n => { const s = bytes.subarray(at, at + n); at += n; return s; };
  const u32 = () => take(4).readUInt32LE();
  const str = () => take(u32()).toString('utf8');
  const out = [bytes.subarray(4, 44)];
  const putStr = s => { const b = Buffer.from(s, 'utf8'); out.push(word(b.length), b); };
  putStr(fromGuestPath(str())); // clang
  putStr(str());                // triple
  putStr(str());                // data_layout
  putStr(str());                // module.ffi.h
  putStr(fromGuestPath(str())); // probes (#include paths)
  for (let listIdx = 0; listIdx < 2; listIdx++) {
    const count = u32();
    out.push(word(count));
    for (let i = 0; i < count; i++) putStr(fromGuestPath(str()));
  }
  out.push(bytes.subarray(at)); // questions
  const body = Buffer.concat(out);
  return Buffer.concat([word(body.length), body]);
}

// Translate the optional Clang adapter unit appended to TLE\x02 frames
// (src/bridge/llvm_main.c:45-124), preserving identity, target metadata,
// opaque LLVM command bytes, and adapter signatures verbatim.
export function rewriteWinTle2(frameBytes) {
  const bytes = Buffer.from(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
  if (bytes.length < 44 || bytes.toString('latin1', 4, 8) !== 'TLE\x02') return bytes;
  const declared = bytes.readUInt32LE(0);
  if (declared + 4 !== bytes.length) return bytes;
  let at = 44; // 4-byte outer length + 40-byte IDENTITY_SIZE (TLE\x02 + u32 reqId + 32-byte packKey)
  const take = n => {
    if (n > bytes.length - at) throw new Error('truncated TLE2 frame');
    const s = bytes.subarray(at, at + n);
    at += n;
    return s;
  };
  const u32 = () => take(4).readUInt32LE();
  const str = () => take(u32()).toString('utf8');
  for (let i = 0; i < 4; i++) take(u32()); // triple, cpu, features, data_layout
  take(2);                                 // optimized, emit_ir
  take(u32());                             // opaque LLVM commands
  const prefixEnd = at;
  const unitBytes = u32();
  if (unitBytes === 0) return bytes;
  const unitEnd = at + unitBytes;
  if (unitEnd !== bytes.length) throw new Error('invalid TLE2 adapter unit extent');
  const unitParts = [];
  const putStr = s => { const b = Buffer.from(s, 'utf8'); unitParts.push(word(b.length), b); };
  putStr(fromGuestPath(str())); // driver
  putStr(fromGuestPath(str())); // filename
  putStr(fromGuestPath(str())); // source (#include paths)
  const argCount = u32();
  unitParts.push(word(argCount));
  for (let i = 0; i < argCount; i++) putStr(fromGuestPath(str()));
  unitParts.push(bytes.subarray(at, unitEnd)); // adapter_count + adapters
  const newUnit = Buffer.concat(unitParts);
  const body = Buffer.concat([bytes.subarray(4, prefixEnd), word(newUnit.length), newUnit]);
  return Buffer.concat([word(body.length), body]);
}

// Inspect only known successful upstream outputs. Framing and hashes are
// independently checked here; the guest still performs all container checks.
export function providerManifest(bytes) {
  const marker = Buffer.from('TTMD\x01\x02\x03\x00');
  const result = [];
  for (let at = 0; (at = bytes.indexOf(marker, at)) >= 0;) {
    const size = bytes.readUInt32LE(at + 8), end = at + size;
    if (size < 48 || size > 256 * 1024 * 1024 || end > bytes.length) throw new Error('invalid provider envelope');
    const digest = createHash('sha256').update(bytes.subarray(at, at + 16)).update(bytes.subarray(at + 48, end)).digest();
    if (!bytes.subarray(at + 16, at + 48).equals(digest)) throw new Error('invalid provider checksum');
    result.push(digest);
    at = end;
  }
  if (!result.length) throw new Error('provider has no public manifest');
  return result;
}

function frame(files, digests) {
  if (files.size > 65535 || digests.length > 65535 || digests.some(d => d.length !== 32)) throw new Error('invalid seed inventory');
  const chunks = [Buffer.from('TS1\x01'), word(digests.length), word(files.size), ...digests];
  let size = 12 + digests.length * 32;
  for (const [path, bytes] of files) {
    const name = Buffer.from(path);
    const data = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
    if (!(data instanceof Uint8Array)) throw new TypeError(`expected bytes for ${path}`);
    size += 8 + name.length + data.length;
    if (size > limit) throw new Error('seed input limit exceeded');
    chunks.push(...field(name), ...field(data));
  }
  return Buffer.concat(chunks, size);
}

function outputs(bytes, inspect) {
  const files = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let at = 0;
  const read = count => {
    if (count > bytes.length - at) throw new Error('truncated seed publication');
    const data = bytes.subarray(at, at + count);
    at += count;
    return data;
  };
  for (;;) {
    const path = decoder.decode(read(read(4).readUInt32LE()));
    if (!path) break;
    if (inspect) {
      if (!/^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/.test(path) || files.has(path)) {
        throw new Error('invalid inspected module name');
      }
      files.set(path, true);
      continue;
    }
    if (!path.startsWith('/out/') || path.slice(5).split('/').some(name => !name || name === '.' || name === '..' || /[\\:\0]/.test(name)) || files.has(path)) {
      throw new Error('invalid seed publication name');
    }
    files.set(path, read(read(4).readUInt32LE()));
  }
  if (at !== bytes.length) throw new Error('trailing seed publication data');
  return inspect ? [...files.keys()] : files;
}

// Private S0-built S1 only. Release callers must supply an external manifest
// digest to openCompiler; no bundle JavaScript runs before verification.
export async function openSeed(image, worker) {
  return runner(await import(pathToFileURL(image)), worker, true);
}

export async function openCompiler(bundleDir, manifestPath, expectedDigest, worker) {
  const { importSeed } = await import('./seed_integrity.mjs');
  return runner(await importSeed(bundleDir, manifestPath, expectedDigest), worker, false);
}

async function runner({ default: create, compile }, worker, legacy) {
  const bundle = await compile();
  async function invoke({ pack, inputs, approved = [], args, sdk, query, clang, ar, linker, wasi, optimizer, dsymutil, dsymName, onDsym, extraLinkFlags, resources, systemIncludes = [], cwd, onTransfer, onOutput }, inspect, onArchive) {
    if (!legacy && approved.length) throw new Error('legacy approvals require the private S1 compiler');
    // Clang jobs share the host's approved header roots. The guest sees
    // authored files and a manifest, not a filesystem bridge to those roots.
    const files = new Map();
    for (const [k, v] of inputs) files.set(toGuestPath(k), v);
    const manifestRoot = query ? toGuestPath(resolve(pack)) : '/pack';
    const env = {};
    if (cwd !== undefined) {
      if (typeof cwd !== 'string' || cwd.includes('\0')) throw new Error('invalid compiler working directory');
      env.TITAN_JOB_CWD = toGuestPath(cwd);
    }
    if (query) {
      if (!clang || !resources) throw new Error('Clang queries require a driver and resource directory');
      env.TITAN_CLANG = toGuestPath(clang);
      env.TITAN_CLANG_RESOURCES = toGuestPath(resources);
      if (systemIncludes.length) {
        if (systemIncludes.some(path => /[;\0]/.test(path))) throw new Error('invalid system include directory');
        env.TITAN_SYSTEM_INCLUDES = systemIncludes.map(p => toGuestPath(p)).join(';');
      }
    }
    files.set(`${manifestRoot}/target.tpk`, readFileSync(join(pack, 'target.tpk')));
    if (sdk) for (const name of ['titan-browser.mjs', 'titan-wasm-factory.mjs', 'titan-browser-process.mjs',
      'titan-browser-thread.mjs', 'titan-browser-sql.mjs', 'titan-browser-vfs.mjs', 'titan-storage-worker.mjs', 'titan-sqlite3-service.wasm']) {
      files.set(`/sdk/lib/titan-browser/0.7/${name}`, readFileSync(join(sdk, name)));
    }
    const input = frame(files, approved);
    let stdinDir, stdinSeq = 0;
    // Pass worker frames via a regular file fd instead of a pipe to avoid
    // nodejs/node#67280 (macOS arm64 execFileSync >64 KiB pipe EOF hang).
    const execWithFileStdin = (executable, bytes) => {
      if (!stdinDir) stdinDir = mkdtempSync(join(tmpdir(), 'titan-seed-in-'));
      const file = join(stdinDir, `req-${++stdinSeq}.bin`);
      writeFileSync(file, bytes, { flag: 'wx' });
      let fd;
      try {
        fd = openSync(file, 'r');
        return execFileSync(executable, [], { stdio: [fd, 'pipe', 'pipe'], maxBuffer: limit });
      } finally {
        if (fd !== undefined) closeSync(fd);
        unlinkSync(file);
      }
    };
    const binding = executable => bytes => execWithFileStdin(executable, bytes);
    const linkOptions = { onArchive, wasi, optimizer };
    if (clang) linkOptions.clang = clang;
    if (ar) linkOptions.ar = ar;
    if (linker) linkOptions.linker = linker;
    if (dsymutil) linkOptions.dsymutil = dsymutil;
    if (dsymName) linkOptions.dsymName = dsymName;
    if (onDsym) linkOptions.onDsym = onDsym;
    if (extraLinkFlags) linkOptions.extraLinkFlags = extraLinkFlags;
    const llvmBinding = process.platform === 'win32'
      ? bytes => execWithFileStdin(worker, rewriteWinTle2(bytes))
      : binding(worker);
    const bindings = inspect ? {} : { 'compiler.llvm': llvmBinding, 'compiler.link': compilerLink(pack, linkOptions) };
    if (query) {
      bindings['compiler.clang'] = process.platform === 'win32'
        ? bytes => execWithFileStdin(query, rewriteWinTcq6(bytes))
        : binding(query);
    }
    let sent = false, size = 0;
    const chunks = [];
    const instance = create({ ...bundle, bindings, env, requireTrace: true,
      stdin() { if (sent) return null; sent = true; return input; },
      stdout(bytes) {
        size += bytes.length;
        if (size > limit) throw new Error('seed output limit exceeded');
        chunks.push(Buffer.from(bytes));
      },
      stderr(bytes) { if (onOutput) onOutput(bytes); else process.stderr.write(bytes); },
    });
    try {
      const operation = inspect ? ['--check-provider'] : ['-o', '/out'];
      const result = await instance.run(['--target-pack', manifestRoot, ...operation, ...args]);
      if (result.kind !== 'returned' || result.status !== 0) {
        const error = new Error(`seed failed (${result.kind} ${result.status}): ${Buffer.from(result.bytes).toString()}`);
        error.status = result.status;
        error.kind = result.kind;
        throw error;
      }
      const published = outputs(Buffer.concat(chunks, size), inspect);
      // Report complete TS1 frames, including internal mounts and framing,
      // only after the guest and the host agree on a successful publication.
      onTransfer?.({ input: input.length, output: size });
      return published;
    } finally {
      onOutput?.(); // An unfinished line is complete now.
      try { await instance.dispose(); }
      finally { if (stdinDir) rmSync(stdinDir, { recursive: true, force: true }); }
    }
  }
  const run = request => invoke(request, false);
  // Keep actual pre-archive bytes as independent evidence, never recover a
  // publication plan by enumerating the product that it is meant to check.
  run.provider = async request => {
    let planned;
    const files = await invoke(request, false, members => { planned = members; });
    if (!planned) throw new Error('provider job did not create an archive');
    return { files, planned };
  };
  run.inspect = ({ pack, inputs, approved, root, supportOnly = false, planned, cwd, onTransfer }) => {
    const args = [];
    if (root) args.push('--provider-root', toGuestPath(root));
    if (supportOnly) args.push('--support-only');
    const files = planned ? new Map(inputs) : inputs;
    if (planned) {
      if (!planned.size) throw new Error('empty archive publication plan');
      for (const [name, data] of planned) {
        const path = `/members/${name}`;
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.o$/.test(name) || files.has(path)) throw new Error('invalid planned member');
        files.set(path, data);
        args.push('--planned-member', path);
      }
    }
    args.push('--', ...[...inputs.keys()].map(p => toGuestPath(p)));
    return invoke({ pack, inputs: files, approved, args, cwd, onTransfer }, true);
  };
  return run;
}
