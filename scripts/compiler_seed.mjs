// Private S1 transport. Admission comes from the runner's *previously trusted*
// provider outputs, never from bytes in the current compiler's input list.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compilerLink } from './compiler_link.mjs';

const limit = 512 * 1024 * 1024;
function word(n) { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(n); return bytes; }
function field(data) { return [word(data.length), data]; }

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
  for (const [path, bytes] of files) chunks.push(...field(Buffer.from(path)), ...field(Buffer.from(bytes)));
  if (chunks.reduce((n, part) => n + part.length, 0) > limit) throw new Error('seed input limit exceeded');
  return Buffer.concat(chunks);
}

function outputs(bytes) {
  const files = new Map();
  let at = 0;
  const read = count => {
    if (count > bytes.length - at) throw new Error('truncated seed publication');
    const data = bytes.subarray(at, at + count);
    at += count;
    return data;
  };
  for (;;) {
    const path = read(read(4).readUInt32LE()).toString('utf8');
    if (!path) break;
    if (!path.startsWith('/out/') || path.slice(5).split('/').some(name => !name || name === '.' || name === '..' || /[\\:\0]/.test(name)) || files.has(path)) {
      throw new Error('invalid seed publication name');
    }
    files.set(path, read(read(4).readUInt32LE()));
  }
  if (at !== bytes.length) throw new Error('trailing seed publication data');
  return files;
}

export async function openSeed(image, worker) {
  const { default: create, compile } = await import(pathToFileURL(image));
  const bundle = await compile();
  return async function run({ pack, inputs, approved = [], args, sdk, query, clang, resources, systemIncludes = [] }) {
    // Clang jobs share the host's approved header roots. The guest sees
    // authored files and a manifest, not a filesystem bridge to those roots.
    const files = new Map(inputs);
    const manifestRoot = query ? resolve(pack) : '/pack';
    const env = {};
    if (query) {
      if (!clang || !resources) throw new Error('Clang queries require a driver and resource directory');
      env.TITAN_CLANG = clang;
      env.TITAN_CLANG_RESOURCES = resources;
      if (systemIncludes.length) {
        if (systemIncludes.some(path => /[;\0]/.test(path))) throw new Error('invalid system include directory');
        env.TITAN_SYSTEM_INCLUDES = systemIncludes.join(';');
      }
    }
    files.set(`${manifestRoot}/target.tpk`, readFileSync(join(pack, 'target.tpk')));
    if (sdk) for (const name of ['titan-browser.mjs', 'titan-wasm-factory.mjs', 'titan-browser-process.mjs',
      'titan-browser-thread.mjs', 'titan-browser-sql.mjs', 'titan-browser-vfs.mjs', 'titan-storage-worker.mjs', 'titan-sqlite3-service.wasm']) {
      files.set(`/sdk/lib/titan-browser/0.7/${name}`, readFileSync(join(sdk, name)));
    }
    const input = frame(files, approved);
    const binding = executable => bytes => execFileSync(executable, [], { input: bytes, maxBuffer: limit });
    const bindings = { 'compiler.llvm': binding(worker), 'compiler.link': compilerLink(pack) };
    if (query) bindings['compiler.clang'] = binding(query);
    let sent = false, size = 0;
    const chunks = [];
    const instance = create({ ...bundle, bindings, env, requireTrace: true,
      stdin() { if (sent) return null; sent = true; return input; },
      stdout(bytes) {
        size += bytes.length;
        if (size > limit) throw new Error('seed output limit exceeded');
        chunks.push(Buffer.from(bytes));
      },
      stderr(bytes) { process.stderr.write(bytes); },
    });
    try {
      const result = await instance.run(['--target-pack', manifestRoot, '-o', '/out', ...args]);
      if (result.kind !== 'returned' || result.status !== 0) {
        const error = new Error(`seed failed (${result.kind} ${result.status}): ${Buffer.from(result.bytes).toString()}`);
        error.status = result.status;
        error.kind = result.kind;
        throw error;
      }
      return outputs(Buffer.concat(chunks));
    } finally { await instance.dispose(); }
  };
}
