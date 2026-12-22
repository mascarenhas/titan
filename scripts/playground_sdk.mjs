#!/usr/bin/env node
// ABI 3 browser playground bundle packager for `make playground-sdk` and
// `make playground-provider`.
//
// Bundle mode:
//   node scripts/playground_sdk.mjs --build-dir DIR --out DIR --sdk BROWSER_SDK \
//     --repo DIR [--titanc BIN] [--llvm-worker FILE | --llvm-build DIR] \
//     [--wasi-sdk DIR] [--jobs N] [--skip-smoke] ROOT...
//
// Provider mode:
//   node scripts/playground_sdk.mjs --provider BUNDLE --build-dir DIR --out DIR \
//     --sdk BROWSER_SDK --name ARCHIVE.a --tree DIR [--repo DIR] [--titanc BIN] \
//     [--provider-path DIR]... [--c-source FILE]... [--jobs N] ROOT...
//
// Zero Lua compiler dependency, zero Python, zero generated C / headers.tar.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { auditWorkerWasm, buildPlaygroundLlvmWorker } from './playground_llvm_worker.mjs';
import { providerSupport } from './provider_support.mjs';
import { parseBrowserTargetPack } from '../titan-runtime/playground/llvm_worker.mjs';

const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const BUILD_MARKER = '.playground-build';
const OUT_MARKER = '.playground-bundle';
const PROVIDER_MARKER = '.playground-provider';
const PROVIDER_STAGE = '.titan.a.gz.stage';

const DTS_MODULES = [
  ['titan-compiler.dts.naming', 'titan-compiler/dts/naming.lua'],
  ['titan-compiler.dts.jsdoc', 'titan-compiler/dts/jsdoc.lua'],
  ['titan-compiler.dts.lexer', 'titan-compiler/dts/lexer.lua'],
  ['titan-compiler.dts.parser', 'titan-compiler/dts/parser.lua'],
  ['titan-compiler.dts.lower', 'titan-compiler/dts/lower.lua'],
  ['titan-compiler.dts.emit_titan', 'titan-compiler/dts/emit_titan.lua'],
  ['titan-compiler.dts.emit_js', 'titan-compiler/dts/emit_js.lua'],
  ['titan-compiler.dts', 'titan-compiler/dts.lua'],
];

const BROWSER_JS_COMPANIONS = [
  'titan-browser.mjs',
  'titan-wasm-factory.mjs',
  'titan-browser-process.mjs',
  'titan-browser-thread.mjs',
  'titan-browser-vfs.mjs',
  'titan-browser-sql.mjs',
  'titan-storage-worker.mjs',
  'titan-sqlite3-service.wasm',
];

const SYSROOT_LINK_INPUTS = [
  'crt1-reactor.o',
  'libsetjmp.a',
  'libwasi-emulated-getpid.a',
  'libwasi-emulated-signal.a',
  'libwasi-emulated-process-clocks.a',
  'libc.a',
];

const RUNTIME_LINK_INPUTS = [
  'crt1-reactor.o',
  'titan-runtime.a',
  'liblua.a',
  'libsetjmp.a',
  'libwasi-emulated-getpid.a',
  'libwasi-emulated-signal.a',
  'libwasi-emulated-process-clocks.a',
  'libc.a',
  'libclang_rt.builtins.a',
];

const BROWSER_LINK_FLAGS = [
  '-m', 'wasm32',
  '--entry', '_initialize',
  '--gc-sections',
  '--stack-first',
  '-z', 'stack-size=1048576',
  '--export-table',
  '--initial-heap=15728640',
  '--max-memory=2147483648',
  '--export=titan_browser_trace_identity',
  '--export=titan_browser_initialize',
  '--export=titan_browser_entry',
  '--export=titan_browser_close',
  '--export=__stack_pointer',
  '--export=__stack_low',
  '--export=__stack_high',
  '--export=titan_browser_export_malloc',
  '--export=titan_browser_export_free',
];

const BROWSER_OPTIMIZER_FLAGS = [
  '--debuginfo',
  '--stack-check',
  '--enable-exception-handling',
  '--enable-multivalue',
  '--enable-bulk-memory',
  '--enable-mutable-globals',
  '--enable-sign-ext',
  '--enable-nontrapping-float-to-int',
  '--enable-reference-types',
];

const BUNDLE_ENTRIES = Object.freeze({
  'titanc.runner.mjs': 'file',
  'titanc.runner.worker.mjs': 'file',
  'titanc.wasm.gz': 'file',
  'titanc.mjs': 'file',
  'llvm-worker.wasm.gz': 'file',
  'llvm_worker.mjs': 'file',
  'target.tpk': 'file',
  'absent-modules': 'file',
  'stdlib_catalog.bin': 'file',
  'stdlib-sources.json': 'file',
  'dts-bundle.lua': 'file',
  'link-plan.json': 'file',
  'titan.a.gz': 'file',
  'crt1-reactor.o': 'file',
  'titan-runtime.a': 'file',
  'liblua.a': 'file',
  'libsetjmp.a': 'file',
  'libwasi-emulated-getpid.a': 'file',
  'libwasi-emulated-signal.a': 'file',
  'libwasi-emulated-process-clocks.a': 'file',
  'libc.a': 'file',
  'libclang_rt.builtins.a': 'file',
  'titan-browser.mjs': 'file',
  'titan-wasm-factory.mjs': 'file',
  'titan-browser-process.mjs': 'file',
  'titan-browser-thread.mjs': 'file',
  'titan-browser-vfs.mjs': 'file',
  'titan-browser-sql.mjs': 'file',
  'titan-storage-worker.mjs': 'file',
  'titan-sqlite3-service.wasm': 'file',
  'LICENSE': 'file',
  'THIRD_PARTY_NOTICES.md': 'file',
  'LICENSES': 'directory',
});

const LEGACY_BUNDLE = Object.freeze({ 'titan.a': 'file' });

function fail(message) {
  process.stderr.write(`playground-sdk: ${String(message)}\n`);
  process.exit(1);
}

export function bytewiseLess(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return Buffer.compare(ba, bb);
}

export function parsePrintedCObjects(printed, expectedCount, providerName) {
  if (expectedCount === 0) return { ok: true, objects: [] };
  const objects = [];
  for (const raw of `${String(printed || '')}\n`.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const absolute = line.startsWith('/') || /^[A-Za-z]:[/\\]/.test(line) || line.startsWith('\\\\');
    if (!absolute || !line.endsWith('.o')) {
      return {
        ok: false,
        error: `unexpected --print-c-objects output for provider ${String(providerName)}: '${line}'`,
      };
    }
    objects.push(line);
  }
  if (objects.length !== expectedCount) {
    return {
      ok: false,
      error: `provider ${String(providerName)} expected ${expectedCount} --print-c-objects path(s), got ${objects.length}`,
    };
  }
  return { ok: true, objects };
}

export function within(candidate, directory, isWindows = process.platform === 'win32') {
  if (isWindows) {
    const a = String(candidate).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const b = String(directory).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return a === b || a.startsWith(`${b}/`);
  }
  const a = String(candidate).replace(/\/+$/, '') || '/';
  const b = String(directory).replace(/\/+$/, '') || '/';
  if (b === '/') return a.startsWith('/');
  return a === b || a.startsWith(`${b}/`);
}

const VALID_ARCHIVE_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function validRelativeArchive(name) {
  if (typeof name !== 'string' || !name.endsWith('.a')) return null;
  const stem = name.slice(0, -2);
  if (!stem || stem.startsWith('/') || stem.endsWith('/') ||
      stem.includes('\\') || stem.includes('//') || stem.includes('\0')) {
    return null;
  }
  const parts = stem.split('/');
  for (const seg of parts) {
    if (!VALID_ARCHIVE_SEGMENT.test(seg)) return null;
  }
  if (parts[0] === 'titan' || parts[parts.length - 1] === 'titan') return null;
  return parts.join('.');
}

function moduleMatchesPrefix(modName, prefix) {
  return modName === prefix || modName.startsWith(`${prefix}.`);
}

function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function sha256Buf(data) {
  return createHash('sha256').update(data).digest();
}

function sha256Hex(data) {
  return sha256Buf(data).toString('hex');
}

function lenPrefixed(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([u32le(buf.length), buf]);
}

export function membersSha256(envelopes) {
  const entries = Object.entries(envelopes).sort(([a], [b]) => bytewiseLess(a, b));
  const h = createHash('sha256');
  h.update('titan.playground.members.3\0');
  h.update(u32le(entries.length));
  for (const [name, envBytes] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    h.update(u32le(nameBuf.length));
    h.update(nameBuf);
    h.update(sha256Buf(envBytes));
  }
  return h.digest('hex');
}

export function buildCatalog(envelopes, archiveSha256, abiKeyBytes) {
  const entries = Object.entries(envelopes).sort(([a], [b]) => bytewiseLess(a, b));
  const payload = Buffer.concat([
    Buffer.from('TPG\x01'),
    u32le(3),
    Buffer.from(abiKeyBytes),
    Buffer.from(archiveSha256, 'utf8'),
    u32le(entries.length),
    ...entries.flatMap(([name, envBytes]) => [lenPrefixed(Buffer.from(name, 'utf8')), lenPrefixed(envBytes)]),
  ]);
  return Buffer.concat([payload, sha256Buf(payload)]);
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort(bytewiseLess);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  throw new Error(`cannot encode ${typeof value} as JSON`);
}

export function normalizeGzip(rawBytes, expectedSha256) {
  const raw = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const actualSha = sha256Hex(raw);
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw new Error(`gzip source sha256 mismatch: ${actualSha} !== ${expectedSha256}`);
  }
  const gz = gzipSync(raw, { level: 9 });
  if (gz.length < 10 || gz[0] !== 0x1f || gz[1] !== 0x8b || gz[2] !== 8 || gz[3] !== 0) {
    throw new Error('unexpected gzip header');
  }
  // Normalized RFC 1952 header: zero mtime and OS = 0xff.
  gz[4] = 0; gz[5] = 0; gz[6] = 0; gz[7] = 0; gz[9] = 0xff;
  const decoded = gunzipSync(gz);
  if (!decoded.equals(raw)) throw new Error('gzip round-trip byte mismatch');
  if (expectedSha256 && sha256Hex(decoded) !== expectedSha256) {
    throw new Error('gzip round-trip sha256 mismatch');
  }
  if (gz.length >= MAX_ASSET_BYTES) {
    throw new Error(`compressed asset (${gz.length} bytes) exceeds 25 MiB static-host cap`);
  }
  return gz;
}

let atomicSeq = 0;

function writeFileAtomic(destPath, data) {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, `.playground-tmp.${process.pid}.${++atomicSeq}`);
  let fd;
  let created = false;
  try {
    fd = openSync(stage, 'wx', 0o644);
    created = true;
    writeFileSync(fd, data);
    closeSync(fd);
    fd = undefined;
    renameSync(stage, destPath);
  } catch (err) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(stage); } catch {} }
    throw err;
  }
}

function copyFileAtomic(srcPath, destPath) {
  writeFileAtomic(destPath, readFileSync(srcPath));
}

export function publishGzipAtomic(rawBytes, stagePath, destPath, expectedSha256) {
  const gz = normalizeGzip(rawBytes, expectedSha256);
  const st = tryLstat(stagePath);
  if (st) {
    if (!st.isFile() || st.nlink > 1) {
      throw new Error(`staging path '${stagePath}' is not an unaliased regular file`);
    }
    unlinkSync(stagePath);
  }
  mkdirSync(dirname(destPath), { recursive: true });
  let fd;
  let created = false;
  try {
    fd = openSync(stagePath, 'wx', 0o644);
    created = true;
    writeFileSync(fd, gz);
    closeSync(fd);
    fd = undefined;
    renameSync(stagePath, destPath);
  } catch (err) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(stagePath); } catch {} }
    throw err;
  }
  return gz;
}

export function buildDtsBundle(repoDir) {
  const parts = [];
  parts.push('-- Bundled trusted pure-Lua Titan offline .d.ts bindgen (loaded inside playground_runner.wasm).');
  parts.push('local __preload = {}');
  parts.push('local __loaded = {}');
  parts.push('__preload["lpeglabel"] = function() return __titan_lpeglabel end');
  parts.push('function require(name)');
  parts.push('  local hit = __loaded[name]');
  parts.push('  if hit ~= nil then return hit end');
  parts.push('  local loader = __preload[name]');
  parts.push('  if not loader then error("dts bundle cannot require: " .. tostring(name), 2) end');
  parts.push('  local res = loader(name)');
  parts.push('  if res == nil then res = true end');
  parts.push('  __loaded[name] = res');
  parts.push('  return res');
  parts.push('end');
  for (const [modName, relPath] of DTS_MODULES) {
    const src = readFileSync(join(repoDir, relPath), 'utf8');
    parts.push(`__preload[${JSON.stringify(modName)}] = function()`);
    parts.push(src);
    parts.push('end');
  }
  parts.push(`
local dts = require("titan-compiler.dts")
local function pack_frame(list)
  local chunks = { string.pack("<I4", #list) }
  for i = 1, #list do
    local s = tostring(list[i] or "")
    chunks[#chunks + 1] = string.pack("<I4", #s)
    chunks[#chunks + 1] = s
  end
  return table.concat(chunks)
end
local function unpack_frame(buf)
  if #buf < 4 then return nil, "truncated dts request" end
  local n, pos = string.unpack("<I4", buf, 1)
  local out = {}
  for i = 1, n do
    if pos + 3 > #buf then return nil, "truncated dts request part" end
    local len
    len, pos = string.unpack("<I4", buf, pos)
    if pos + len - 1 > #buf then return nil, "truncated dts request payload" end
    out[i] = string.sub(buf, pos, pos + len - 1)
    pos = pos + len
  end
  return out, nil
end
local function sorted_keys(tbl)
  local keys = {}
  for k in pairs(tbl) do keys[#keys + 1] = k end
  table.sort(keys)
  return keys
end
return function(req_bytes)
  local parts, err = unpack_frame(req_bytes)
  if not parts or (#parts % 2 ~= 0) then
    return pack_frame({ "error", err or "malformed dts request" })
  end
  local dts_inputs = {}
  local existing_files = {}
  for i = 1, #parts, 2 do
    local p, s = parts[i], parts[i + 1]
    if string.sub(p, -5) == ".d.ts" then
      dts_inputs[#dts_inputs + 1] = { path = p, source = s }
    else
      existing_files[p] = "user"
    end
  end
  table.sort(dts_inputs, function(a, b) return a.path < b.path end)
  local ok_run, res = pcall(dts.compile_project, dts_inputs, existing_files)
  if not ok_run then
    return pack_frame({ "error", tostring(res) })
  end
  local out = { "ok" }
  local fkeys = sorted_keys(res.files or {})
  out[#out + 1] = tostring(#fkeys)
  for _, k in ipairs(fkeys) do
    out[#out + 1] = k
    out[#out + 1] = res.files[k]
  end
  local bkeys = sorted_keys(res.bindings or {})
  out[#out + 1] = tostring(#bkeys)
  for _, k in ipairs(bkeys) do
    out[#out + 1] = k
    out[#out + 1] = res.bindings[k]
  end
  if res.combined_bindings ~= nil then
    out[#out + 1] = "1"
    out[#out + 1] = res.combined_bindings
  else
    out[#out + 1] = "0"
  end
  local function push_list(arr)
    arr = arr or {}
    out[#out + 1] = tostring(#arr)
    for i = 1, #arr do out[#out + 1] = arr[i] end
  end
  push_list(res.imports)
  push_list(res.requested_roots)
  push_list(res.requested_global_anchors)
  local diags = res.diagnostics or {}
  out[#out + 1] = tostring(#diags)
  for i = 1, #diags do
    local d = diags[i]
    out[#out + 1] = d.path or ""
    out[#out + 1] = tostring(d.line or 1)
    out[#out + 1] = tostring(d.col or 1)
    out[#out + 1] = d.severity or "error"
    out[#out + 1] = d.message or ""
  end
  return pack_frame(out)
end
`);
  return parts.join('\n') + '\n';
}

function tryLstat(p) {
  try { return lstatSync(p); } catch { return null; }
}

function tryStat(p) {
  try { return statSync(p); } catch { return null; }
}

// Resolve a CLI path left-to-right against the real filesystem WITHOUT calling
// `path.resolve()` first (which would lexically erase `symlink/..` before
// consulting the filesystem). Returns `{ path, finalIsSymlink }`.
function physicalInfo(rawPath, label = '') {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    fail(`${label || 'path'} cannot be empty`);
  }
  const isWin = process.platform === 'win32';
  const sepRe = isWin ? /[\\/]+/ : /\/+/;
  const combined = isAbsolute(rawPath) ? rawPath : `${process.cwd()}${isWin ? '\\' : '/'}${rawPath}`;
  const rootPart = parse(combined).root;
  const rest = combined.slice(rootPart.length);
  const rawSegs = rest.split(sepRe);
  const segs = [];
  for (const s of rawSegs) {
    if (s === '' || s === '.') continue;
    segs.push(s);
  }
  let cur;
  try {
    cur = realpathSync(rootPart || '/');
  } catch (err) {
    fail(`cannot resolve '${rawPath}': ${err.message}`);
  }
  let missing = false;
  let finalIsSymlink = false;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const isLast = i === segs.length - 1;
    if (seg === '..') {
      if (missing) {
        fail(`ambiguous non-existent path traversal in '${rawPath}'`);
      }
      cur = dirname(cur);
      continue;
    }
    if (missing) {
      cur = join(cur, seg);
      continue;
    }
    const curSt = tryStat(cur);
    if (!curSt || !curSt.isDirectory()) {
      fail(`'${rawPath}' has non-directory parent '${cur}'`);
    }
    const candidate = join(cur, seg);
    const st = tryLstat(candidate);
    if (!st) {
      cur = candidate;
      missing = true;
      continue;
    }
    if (isLast && st.isSymbolicLink()) finalIsSymlink = true;
    try {
      cur = realpathSync(candidate);
    } catch (err) {
      fail(`cannot resolve '${rawPath}': ${err.message}`);
    }
  }
  return { path: cur, finalIsSymlink };
}

function physical(rawPath, label = '') {
  return physicalInfo(rawPath, label).path;
}

function sortedEntries(dir) {
  return readdirSync(dir).sort(bytewiseLess);
}

function refuseSymlinks(dir, label, forbidHardlinks = false) {
  for (const name of sortedEntries(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) fail(`${label} contains symbolic link '${full}'`);
    if (forbidHardlinks && st.isFile() && st.nlink > 1) {
      fail(`${label} contains hardlinked file '${full}' (nlink=${st.nlink}); refusing to overwrite aliased path`);
    }
    if (st.isDirectory()) refuseSymlinks(full, label, forbidHardlinks);
  }
}

function assertOwnedLeaf(filePath, label) {
  const st = tryLstat(filePath);
  if (!st) return;
  if (st.isSymbolicLink()) fail(`${label} '${filePath}' is a symbolic link`);
  if (!st.isFile()) fail(`${label} '${filePath}' is not a regular file`);
  if (st.nlink > 1) fail(`${label} '${filePath}' is hardlinked (nlink=${st.nlink}); refusing to overwrite aliased path`);
}

function copyTreeNoSymlinks(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const name of sortedEntries(src)) {
    const from = join(src, name);
    const to = join(dst, name);
    const st = lstatSync(from);
    if (st.isSymbolicLink()) fail(`the provider source tree contains symbolic link '${from}'`);
    if (st.isDirectory()) copyTreeNoSymlinks(from, to);
    else if (st.isFile()) copyFileSync(from, to);
    else fail(`unsupported entry in '${from}'`);
  }
}

function isProviderPackageRelPath(relPath) {
  if (relPath === PROVIDER_MARKER) return true;
  if (relPath.endsWith('.a.gz')) return validRelativeArchive(relPath.slice(0, -3)) !== null;
  if (relPath.endsWith('_catalog.bin')) return validRelativeArchive(`${relPath.slice(0, -12)}.a`) !== null;
  if (relPath.endsWith('.lock.json')) return validRelativeArchive(`${relPath.slice(0, -10)}.a`) !== null;
  const slash = relPath.lastIndexOf('/');
  const dirPart = slash >= 0 ? relPath.slice(0, slash + 1) : '';
  const leaf = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  if (leaf.startsWith('.') && leaf.endsWith('.a.gz.stage')) {
    return validRelativeArchive(`${dirPart}${leaf.slice(1, -6)}`) !== null;
  }
  return false;
}

function validateProviderOutputTree(rootDir, curDir = rootDir, relPrefix = '') {
  for (const name of sortedEntries(curDir)) {
    const full = join(curDir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      fail(`the output directory '${rootDir}' holds symbolic link '${rel}'`);
    }
    if (st.isDirectory()) {
      if (!VALID_ARCHIVE_SEGMENT.test(name)) {
        fail(`the output directory '${rootDir}' holds '${rel}', which is not a provider package file`);
      }
      validateProviderOutputTree(rootDir, full, rel);
    } else if (st.isFile()) {
      if (!isProviderPackageRelPath(rel)) {
        fail(`the output directory '${rootDir}' holds '${rel}', which is not a provider package file`);
      }
      if (st.nlink > 1) {
        fail(`the output directory '${rootDir}' holds hardlinked file '${rel}' (nlink=${st.nlink}); refusing to overwrite aliased path`);
      }
    } else {
      fail(`the output directory '${rootDir}' holds '${rel}', which is not a provider package file`);
    }
  }
}

function findClangBuiltins(wasiRoot) {
  const clangLib = join(wasiRoot, 'lib', 'clang');
  for (const ver of readdirSync(clangLib).sort(bytewiseLess)) {
    for (const candidate of [
      join(clangLib, ver, 'lib', 'wasm32-unknown-wasip1', 'libclang_rt.builtins.a'),
      join(clangLib, ver, 'lib', 'wasi', 'libclang_rt.builtins-wasm32.a'),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  fail(`cannot locate libclang_rt.builtins.a under ${clangLib}`);
}

// Structural Wasm linking-v2 `.titan.meta` extractor (never scans raw object
// bytes for a "TTMD" literal, which may appear in user string literals or plain
// C objects). Mirrors `scripts/bootstrap_sdk.mjs`.
function wasmCursor(bytes, label) {
  let at = 0;
  const take = (n) => {
    if (n < 0 || n > bytes.length - at) fail(`truncated Wasm object '${label}'`);
    at += n;
    return bytes.subarray(at - n, at);
  };
  const byte = () => take(1)[0];
  const uleb = () => {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const v = byte();
      n += (v & 0x7f) * (2 ** (7 * i));
      if (v < 0x80) return n;
    }
    fail(`invalid Wasm LEB128 in '${label}'`);
  };
  const skipSleb = () => {
    for (let i = 0; i < 10; i++) {
      if ((byte() & 0x80) === 0) return;
    }
    fail(`invalid Wasm SLEB128 in '${label}'`);
  };
  return { byte, uleb, skipSleb, take, field: () => take(uleb()), done: () => at === bytes.length };
}

function extractTitanMetaSegment(objectBytes, memberFile) {
  const input = wasmCursor(objectBytes, memberFile);
  if (!input.take(8).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))) {
    fail(`archive member '${memberFile}' is not a valid Wasm object`);
  }
  const segments = [];
  let meta = null;
  while (!input.done()) {
    const id = input.byte();
    const section = wasmCursor(input.field(), memberFile);
    if (id === 11) {
      const count = section.uleb();
      for (let i = 0; i < count; i++) {
        const mode = section.uleb();
        if (mode > 2) fail(`unsupported Wasm data segment mode ${mode} in '${memberFile}'`);
        if (mode === 2) {
          const memIdx = section.uleb();
          if (memIdx !== 0) fail(`unsupported Wasm memory index ${memIdx} in '${memberFile}'`);
        }
        if (mode !== 1) {
          const op = section.byte();
          if (op !== 0x41) fail(`unsupported Wasm data segment init opcode 0x${op.toString(16)} in '${memberFile}'`);
          section.skipSleb();
          if (section.byte() !== 0x0b) fail(`unterminated Wasm data segment init expr in '${memberFile}'`);
        }
        segments.push(section.field());
      }
      if (!section.done()) fail(`trailing bytes in Wasm data section of '${memberFile}'`);
    } else if (id === 0) {
      const name = section.field().toString('utf8');
      if (name !== 'linking') continue;
      const version = section.uleb();
      if (version !== 2) fail(`unsupported Wasm linking version ${version} in '${memberFile}'`);
      while (!section.done()) {
        const kind = section.byte();
        const info = wasmCursor(section.field(), memberFile);
        if (kind !== 5) continue;
        const n = info.uleb();
        if (n !== segments.length) {
          fail(`Wasm segment info count mismatch (${n} vs ${segments.length}) in '${memberFile}'`);
        }
        for (let i = 0; i < n; i++) {
          const segName = info.field().toString('utf8');
          info.uleb(); // alignment
          info.uleb(); // flags
          if (segName === '.titan.meta') {
            if (meta !== null) fail(`duplicate .titan.meta segment in '${memberFile}'`);
            meta = segments[i];
          }
        }
        if (!info.done()) fail(`trailing bytes in Wasm segment info of '${memberFile}'`);
      }
    }
  }
  return meta;
}

// Validate a public ABI 3 TTMD envelope (magic, version, ABI, length, SHA-256
// checksum, directory protobuf, and abi_key) and return its logical module name.
function validateTtmdEnvelope(env, memberFile, expectedAbiKey) {
  if (env.length < 48 || !env.subarray(0, 8).equals(Buffer.from('TTMD\x01\x02\x03\x00', 'latin1'))) {
    fail(`invalid public ABI 3 TTMD header in '${memberFile}'`);
  }
  const totalLen = env.readUInt32LE(8);
  const dirLen = env.readUInt32LE(12);
  if (totalLen !== env.length || 48 + dirLen > env.length) {
    fail(`truncated or mismatched TTMD envelope length in '${memberFile}'`);
  }
  const expectedHash = createHash('sha256')
    .update(env.subarray(0, 16))
    .update(env.subarray(48))
    .digest();
  if (!expectedHash.equals(env.subarray(16, 48))) {
    fail(`corrupt TTMD checksum in '${memberFile}'`);
  }
  const page = env.subarray(48, 48 + dirLen);
  let p = 0;
  const readVarint = () => {
    let v = 0, shift = 0;
    while (p < page.length) {
      const b = page[p++];
      v |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v >>> 0;
      shift += 7;
    }
    fail(`truncated protobuf varint in '${memberFile}'`);
  };
  let modName = null;
  let abiKey = null;
  while (p < page.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) { readVarint(); }
    else if (wire === 2) {
      const slen = readVarint();
      if (p + slen > page.length) fail(`truncated protobuf string in '${memberFile}'`);
      const slice = page.subarray(p, p + slen);
      p += slen;
      if (field === 1) modName = slice.toString('utf8');
      else if (field === 4) abiKey = slice;
    } else if (wire === 5) { p += 4; }
    else if (wire === 1) { p += 8; }
    else fail(`unsupported protobuf wire type ${wire} in '${memberFile}'`);
  }
  if (!modName) fail(`cannot read module name from TTMD directory in '${memberFile}'`);
  if (expectedAbiKey && (!abiKey || !Buffer.from(abiKey).equals(Buffer.from(expectedAbiKey)))) {
    fail(`TTMD abi_key mismatch for '${modName}' in '${memberFile}'`);
  }
  return modName;
}

function extractEnvelopesFromArchive(archivePath, arBin, workDir, expectedAbiKey) {
  const dir = join(workDir, 'ar-extract');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync(arBin, ['x', resolve(archivePath)], { cwd: dir, stdio: 'pipe' });
  const envs = Object.create(null);
  for (const name of sortedEntries(dir)) {
    if (!name.endsWith('.o')) continue;
    const buf = readFileSync(join(dir, name));
    const meta = extractTitanMetaSegment(buf, name);
    if (!meta) continue; // Plain C support / --c-source object with no .titan.meta segment.
    const modName = validateTtmdEnvelope(meta, name, expectedAbiKey);
    if (envs[modName] !== undefined) fail(`duplicate TTMD owner '${modName}' in '${archivePath}'`);
    envs[modName] = Buffer.from(meta);
  }
  return envs;
}

function verifyPublishedCatalog(catalogBytes, expectedAbiKey, expectedArchiveSha256, label) {
  if (catalogBytes.length < 4 + 4 + 32 + 64 + 4 + 32) {
    fail(`${label} is truncated`);
  }
  if (!catalogBytes.subarray(0, 4).equals(Buffer.from('TPG\x01', 'latin1'))) {
    fail(`${label} has invalid TPG1 magic`);
  }
  const payload = catalogBytes.subarray(0, catalogBytes.length - 32);
  const trailer = catalogBytes.subarray(catalogBytes.length - 32);
  if (!sha256Buf(payload).equals(trailer)) {
    fail(`${label} has corrupt trailing SHA-256`);
  }
  if (payload.readUInt32LE(4) !== 3) {
    fail(`${label} has unsupported ABI revision`);
  }
  if (!payload.subarray(8, 40).equals(Buffer.from(expectedAbiKey))) {
    fail(`${label} abi_key does not match the installed browser SDK`);
  }
  const catSha = payload.subarray(40, 104).toString('utf8');
  if (catSha !== expectedArchiveSha256) {
    fail(`${label} archive SHA-256 (${catSha}) does not match titan.a.gz (${expectedArchiveSha256})`);
  }
}

const MAX_RUNNER_RAW_BYTES = 128 * 1024 * 1024;
const ALLOWED_RUNNER_IMPORT_CLASSES = new Set(['entry', 'vfs']);
const REQUIRED_RUNNER_EXPORTS = [
  ['memory', 'memory'],
  ['_initialize', 'function'],
  ['__indirect_function_table', 'table'],
  ['__stack_pointer', 'global'],
  ['__stack_low', 'global'],
  ['__stack_high', 'global'],
  ['__set_stack_limits', 'function'],
  ['malloc', 'function'],
  ['free', 'function'],
  ['titan_browser_trace_identity', 'function'],
  ['titan_browser_initialize', 'function'],
  ['titan_browser_entry', 'function'],
  ['titan_browser_close', 'function'],
];

async function auditRunnerWasm(wasmBytes, repoDir, runnerMjsText, companionDir) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.length === 0) {
    fail('playground runner Wasm payload is empty');
  }
  if (wasmBytes.length > MAX_RUNNER_RAW_BYTES) {
    fail(`playground runner Wasm (${wasmBytes.length} bytes) exceeds 128 MiB decoded cap`);
  }
  let mod;
  try {
    mod = await WebAssembly.compile(wasmBytes);
  } catch (err) {
    fail(`invalid playground runner Wasm: ${err.message}`);
  }
  const exportsByName = new Map(WebAssembly.Module.exports(mod).map((e) => [e.name, e.kind]));
  for (const [expName, expKind] of REQUIRED_RUNNER_EXPORTS) {
    const actual = exportsByName.get(expName);
    if (actual !== expKind) {
      fail(`playground runner Wasm is missing required export '${expName}' (${expKind})`);
    }
  }
  const imports = WebAssembly.Module.imports(mod);
  const invPath = join(repoDir, 'scripts', 'browser_imports.lua');
  const invText = readFileSync(invPath, 'utf8');
  const allow = new Map();
  for (const m of invText.matchAll(/\{\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g)) {
    const key = `${m[2]}.${m[3]}`;
    let classes = allow.get(key);
    if (!classes) { classes = new Set(); allow.set(key, classes); }
    classes.add(m[1]);
  }
  let usesVfs = false;
  for (const imp of imports) {
    const key = `${imp.module}.${imp.name}`;
    const classes = allow.get(key);
    if (!classes) fail(`playground runner Wasm has unreviewed import '${key}'`);
    let permitted = false;
    for (const cls of classes) {
      if (ALLOWED_RUNNER_IMPORT_CLASSES.has(cls)) permitted = true;
    }
    if (!permitted) {
      fail(`playground runner Wasm imports disallowed symbol '${key}' (classes: ${[...classes].sort(bytewiseLess).join(', ')})`);
    }
    if (!classes.has('entry') && classes.has('vfs')) usesVfs = true;
  }
  const referenced = new Set();
  for (const m of runnerMjsText.matchAll(/"(titanc\.runner\.(?:worker\.mjs|sqlite3\.wasm))"/g)) {
    referenced.add(m[1]);
  }
  if (usesVfs && !referenced.has('titanc.runner.worker.mjs')) {
    fail('playground runner Wasm imports VFS symbols without a matching titanc.runner.worker.mjs companion');
  }
  for (const dep of referenced) {
    const st = tryLstat(join(companionDir, dep));
    if (!st || !st.isFile() || st.nlink > 1) {
      fail(`playground runner loader references '${dep}', which is missing or aliased in '${companionDir}'`);
    }
  }
  return { importCount: imports.length, exportCount: exportsByName.size, usesVfs, companions: [...referenced].sort(bytewiseLess) };
}

function collectStdlibSources(repoDir, catalogNames) {
  const wanted = new Set(catalogNames);
  const sources = Object.create(null);
  const titanDir = join(repoDir, 'titan');
  function walk(dir, relPrefix) {
    for (const name of sortedEntries(dir)) {
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile() && name.endsWith('.titan')) {
        // Keep only browser-selected or default files belonging to catalog modules (drop .native/.linux/.darwin/.windows).
        if (/\.(?:native|linux|darwin|windows)\.titan$/.test(name)) continue;
        // Map path to owning logical module name (flat `titan/foo.titan` or folder `titan/foo/...`).
        const segs = rel.split('/');
        const stem = name.replace(/(?:\.browser)?\.titan$/, '');
        const flatMod = segs.length === 1 ? `titan.${stem}` : `titan.${segs.slice(0, -1).join('.')}.${stem}`;
        const folderMod = segs.length >= 2 ? `titan.${segs.slice(0, -1).join('.')}` : '';
        if (wanted.has(flatMod) || (folderMod && wanted.has(folderMod))) {
          sources[`titan/${rel}`] = readFileSync(full, 'utf8');
        }
      }
    }
  }
  walk(titanDir, '');
  return sources;
}

function readAbsentModules(sdkDir, repoDir) {
  const sdkFile = join(sdkDir, 'absent-modules');
  if (existsSync(sdkFile)) return readFileSync(sdkFile, 'utf8');
  const invPath = join(repoDir, 'scripts', 'browser_stdlib_inventory.lua');
  if (existsSync(invPath)) {
    const text = readFileSync(invPath, 'utf8');
    const absent = [];
    for (const m of text.matchAll(/\{\s*"(titan\.[a-z0-9_]+)"\s*,\s*"absent"/g)) absent.push(m[1]);
    if (absent.length > 0) return absent.sort(bytewiseLess).join('\n') + '\n';
  }
  return 'titan.net\ntitan.ssl\ntitan.uv\n';
}

function parseCli(argv) {
  const opts = {
    buildDir: null,
    outDir: null,
    sdkDir: process.env.TITAN_BROWSER_SDK || null,
    repoDir: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    titancBin: process.env.TITANC || null,
    llvmWorker: process.env.TITAN_WASM_LLVM_WORKER || null,
    llvmBuild: process.env.TITAN_WASM_LLVM_BUILD || null,
    wasiSdk: process.env.WASI_SDK_PATH || null,
    wasmOpt: process.env.WASM_OPT ||
      (process.env.BINARYEN_ROOT
        ? join(process.env.BINARYEN_ROOT, 'bin', process.platform === 'win32' ? 'wasm-opt.exe' : 'wasm-opt')
        : 'wasm-opt'),
    jobs: process.env.TITAN_JOBS || '4',
    playgroundRunnerDir: null,
    skipSmoke: false,
    provider: null,
    roots: [],
  };
  let providerBundle = null;
  let providerName = null;
  let providerTree = null;
  const providerPaths = [];
  const cSources = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} requires a value`);
      return argv[++i];
    };
    if (a === '--build-dir') opts.buildDir = next();
    else if (a === '--out') opts.outDir = next();
    else if (a === '--sdk') opts.sdkDir = next();
    else if (a === '--repo') opts.repoDir = next();
    else if (a === '--titanc') opts.titancBin = next();
    else if (a === '--llvm-worker') opts.llvmWorker = next();
    else if (a === '--llvm-build') opts.llvmBuild = next();
    else if (a === '--wasi-sdk') opts.wasiSdk = next();
    else if (a === '--wasm-opt') opts.wasmOpt = next();
    else if (a === '--jobs') opts.jobs = next();
    else if (a === '--playground-runner') opts.playgroundRunnerDir = next();
    else if (a === '--skip-smoke') opts.skipSmoke = true;
    else if (a === '--provider') providerBundle = next();
    else if (a === '--name') providerName = next();
    else if (a === '--tree') providerTree = next();
    else if (a === '--provider-path') providerPaths.push(next());
    else if (a === '--c-source') cSources.push(next());
    else if (a.startsWith('-')) fail(`unknown option '${a}'`);
    else opts.roots.push(a);
  }

  if (!opts.buildDir || !opts.outDir || !opts.sdkDir) {
    fail('--build-dir, --out, and --sdk are required');
  }
  if (!/^[1-9][0-9]*$/.test(String(opts.jobs))) fail(`invalid --jobs '${opts.jobs}'`);
  if (opts.roots.length === 0) fail('at least one root module is required');
  if (providerBundle !== null) {
    if (!providerName || !providerTree) fail('--provider requires --name and --tree');
    opts.provider = {
      bundle: providerBundle,
      name: providerName,
      tree: providerTree,
      paths: providerPaths,
      cSources,
    };
  }
  return opts;
}

function runTitanc(titancBin, args, { cwd, sdkDir, installTree, binaryRoots = [], wasiSdk }) {
  const cleanEnv = { ...process.env };
  for (const k of [
    'TITAN_PATH', 'TITAN_PATH_0_6', 'TITAN_EXTRA_CPPFLAGS', 'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS',
    'CPPFLAGS', 'CFLAGS', 'LDFLAGS', 'C_INCLUDE_PATH', 'CPATH', 'CPLUS_INCLUDE_PATH',
    'OBJC_INCLUDE_PATH', 'CCC_OVERRIDE_OPTIONS', 'LIBRARY_PATH', 'COMPILER_PATH', 'TITAN_TARGET',
  ]) delete cleanEnv[k];
  cleanEnv.TITAN_ROOT = installTree;
  cleanEnv.TITAN_BROWSER_SDK = sdkDir;
  cleanEnv.TITAN_PATH_0_7 = binaryRoots.length > 0 ? `${binaryRoots.join(';')};${sdkDir}` : sdkDir;
  if (wasiSdk) cleanEnv.WASI_SDK_PATH = wasiSdk;
  try {
    return execFileSync(titancBin, args, {
      cwd,
      env: cleanEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    const detail = `${err.stdout || ''}${err.stderr || ''}`.trim() || err.message;
    fail(`titanc failed: ${detail}`);
  }
}

function packageProvider({ opts, buildDir, outDir, sdkDir, titancBin, installTree, arBin, objcopyBin, wasiSdk, sdkSha256, sdkAbiKey, providerReq }) {
  const prefix = validRelativeArchive(providerReq.name);
  if (!prefix) fail(`invalid provider archive name '${providerReq.name}'`);
  for (const mod of opts.roots) {
    if (!moduleMatchesPrefix(mod, prefix)) {
      fail(`provider root '${mod}' does not belong to archive prefix '${prefix}' (from '${providerReq.name}')`);
    }
  }
  const relStem = providerReq.name.slice(0, -2);
  const safeBuildKey = prefix.replace(/\./g, '__');
  const root = join(buildDir, 'providers', safeBuildKey);
  const sources = join(root, 'src');
  const compileOut = join(root, 'out');
  const strippedDir = join(root, 'stripped');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(sources, { recursive: true });
  mkdirSync(compileOut, { recursive: true });
  mkdirSync(strippedDir, { recursive: true });
  copyTreeNoSymlinks(providerReq.tree, sources);

  // Use relative `-t .` / `-I .` / `--c-source <rel>` with `cwd: sources` so
  // compiled objects never embed host build-directory paths.
  const args = [
    '-T', 'browser', '--output', compileOut, '-c',
    '-j', String(opts.jobs), '-q', '-t', '.', '-I', '.',
  ];
  for (const dir of providerReq.paths) {
    args.push('--binary-root', dir);
  }
  for (const csrc of providerReq.cSources) {
    if (isAbsolute(csrc) || csrc.split(/[/\\]/).includes('..')) {
      fail(`provider C source '${csrc}' must be relative to its tree`);
    }
    args.push('--c-source', csrc);
  }
  if (providerReq.cSources.length > 0) args.push('--print-c-objects');
  for (const mod of opts.roots) args.push(mod);

  const printed = runTitanc(titancBin, args, {
    cwd: sources,
    sdkDir,
    installTree,
    binaryRoots: providerReq.paths,
    wasiSdk,
  });

  // Collect compiled module .o files bytewise (excluding hidden dirs), strip
  // private `.titan.source` records so the published provider is link-only,
  // followed by exact --print-c-objects paths in CLI order.
  const objects = [];
  const seen = new Set();
  let objSeq = 0;
  function collectObjects(dir) {
    for (const name of sortedEntries(dir)) {
      const full = join(dir, name);
      if (name.startsWith('.')) continue;
      const st = lstatSync(full);
      if (st.isDirectory()) collectObjects(full);
      else if (st.isFile() && name.endsWith('.o')) {
        const canon = physical(full);
        if (!seen.has(canon)) {
          seen.add(canon);
          const stripped = join(strippedDir, `m${++objSeq}_${name}`);
          execFileSync(objcopyBin, ['--remove-section=.titan.source', full, stripped], { stdio: 'pipe' });
          objects.push(stripped);
        }
      }
    }
  }
  collectObjects(compileOut);

  const parsedC = parsePrintedCObjects(printed, providerReq.cSources.length, providerReq.name);
  if (!parsedC.ok) fail(parsedC.error);
  let cSeq = 0;
  for (const cObj of parsedC.objects) {
    const canon = physical(cObj);
    if (!seen.has(canon)) {
      seen.add(canon);
      // Give each C object a path-independent deterministic archive member name
      // (avoiding any host-path hash embedded in `--output/.native/<hash>.o`).
      const cCopy = join(strippedDir, `c${++cSeq}.o`);
      copyFileSync(cObj, cCopy);
      objects.push(cCopy);
    }
  }
  if (objects.length === 0) fail(`provider '${providerReq.name}' produced zero object files`);

  const archivePath = join(root, providerReq.name);
  mkdirSync(dirname(archivePath), { recursive: true });
  rmSync(archivePath, { force: true });
  execFileSync(arBin, ['rcsD', archivePath, ...objects], { stdio: 'pipe' });

  const archiveBytes = readFileSync(archivePath);
  const archiveSha = sha256Hex(archiveBytes);
  const envs = extractEnvelopesFromArchive(archivePath, arBin, join(root, '.catalog-extract'), sdkAbiKey);
  const modNames = Object.keys(envs);
  if (modNames.length === 0) fail(`provider '${providerReq.name}' archive contains no Titan metadata`);
  for (const mod of modNames) {
    if (!moduleMatchesPrefix(mod, prefix)) {
      fail(`provider archive '${providerReq.name}' compiled module '${mod}' outside prefix '${prefix}'`);
    }
  }
  const catBytes = buildCatalog(envs, archiveSha, sdkAbiKey);
  const catSha = sha256Hex(catBytes);
  const memSha = membersSha256(envs);

  const lock = {
    abi_key: Buffer.from(sdkAbiKey).toString('hex'),
    archive_sha256: archiveSha,
    catalog_sha256: catSha,
    format: '2',
    members_sha256: memSha,
    name: providerReq.name,
    sdk_sha256: sdkSha256,
  };

  const archiveFile = `${relStem}.a.gz`;
  const catalogFile = `${relStem}_catalog.bin`;
  const lockFile = `${relStem}.lock.json`;
  const archiveDest = join(outDir, archiveFile);
  const stageDest = join(dirname(archiveDest), `.${basename(archiveFile)}.stage`);
  mkdirSync(dirname(archiveDest), { recursive: true });
  publishGzipAtomic(archiveBytes, stageDest, archiveDest, archiveSha);
  writeFileAtomic(join(outDir, catalogFile), catBytes);
  writeFileAtomic(join(outDir, lockFile), canonicalJson({
    archive: { bytes: archiveBytes.length, encoding: 'gzip', path: archiveFile },
    catalog: { bytes: catBytes.length, path: catalogFile },
    lock,
  }) + '\n');

  for (const f of [archiveFile, catalogFile, lockFile]) {
    const sz = lstatSync(join(outDir, f)).size;
    if (sz >= MAX_ASSET_BYTES) fail(`provider file '${f}' is ${sz} bytes; limit is ${MAX_ASSET_BYTES}`);
  }
  return { lock, archivePath, root };
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const repoDir = physical(opts.repoDir);
  const sdkDir = physical(opts.sdkDir);
  const exe = process.platform === 'win32' ? '.exe' : '';
  const inferredPrefix = resolve(sdkDir, '..', '..', '..');
  const installTree = physical(process.env.TITAN_INSTALL_TREE || process.env.TITAN_ROOT || inferredPrefix);
  const prefixDir = physical(process.env.PREFIX || installTree);
  const titancBin = opts.titancBin
    ? physical(opts.titancBin)
    : existsSync(join(installTree, 'bin', `titanc${exe}`))
      ? join(installTree, 'bin', `titanc${exe}`)
      : join(prefixDir, 'bin', `titanc${exe}`);
  const wasiSdk = opts.wasiSdk ? physical(opts.wasiSdk) : null;

  // 1. Resolve all CLI paths physically left-to-right ONCE, then run EVERY
  //    overlap, final-symlink, ownership, hardlink, and publication operation
  //    against those exact same resolved paths.
  const buildInfo = physicalInfo(opts.buildDir, 'the build directory');
  const outInfo = physicalInfo(opts.outDir, 'the output directory');
  const treeInfo = opts.provider ? physicalInfo(opts.provider.tree, 'the provider source tree') : null;
  const buildDir = buildInfo.path;
  const outDir = outInfo.path;
  const playgroundRunnerDir = opts.playgroundRunnerDir ? physical(opts.playgroundRunnerDir) : null;
  const llvmWorkerPath = opts.llvmWorker ? physical(opts.llvmWorker) : null;
  const llvmBuildDir = opts.llvmBuild ? physical(opts.llvmBuild) : null;
  const providerReq = opts.provider ? {
    bundle: physical(opts.provider.bundle),
    name: opts.provider.name,
    tree: treeInfo.path,
    paths: opts.provider.paths.map((p) => physical(p)),
    cSources: opts.provider.cSources,
  } : null;

  function refuseOverlaps(protectedList) {
    for (const [label, owned] of [['the build directory', buildDir], ['the output directory', outDir]]) {
      for (const [inputLabel, inputPath] of protectedList) {
        if (within(owned, inputPath) || within(inputPath, owned)) {
          fail(`${label} '${owned}' overlaps ${inputLabel} '${inputPath}'`);
        }
      }
    }
  }

  const protectedDirs = [
    ['the library sources', physical(join(repoDir, 'titan'))],
    ['the installation', installTree],
    ['the prefix', prefixDir],
    ['the browser SDK', sdkDir],
  ];
  if (wasiSdk) protectedDirs.push(['wasi-sdk', wasiSdk]);
  refuseOverlaps(protectedDirs);
  if (within(buildDir, outDir) || within(outDir, buildDir)) {
    fail(`the build directory '${buildDir}' and the output directory '${outDir}' overlap`);
  }

  if (providerReq) {
    const provInputs = [
      ['the input playground bundle', providerReq.bundle],
      ['the provider source tree', providerReq.tree],
    ];
    for (const dep of providerReq.paths) {
      provInputs.push(['a dependency provider directory', dep]);
    }
    refuseOverlaps(provInputs);
    if (treeInfo.finalIsSymlink) {
      fail(`the provider source tree '${opts.provider.tree}' is a symbolic link; name the directory itself`);
    }
    const treeSt = tryLstat(providerReq.tree);
    if (!treeSt) fail(`the provider source tree '${opts.provider.tree}' does not exist`);
    if (!treeSt.isDirectory()) fail(`the provider source tree '${opts.provider.tree}' is not a directory`);
  }

  if (buildInfo.finalIsSymlink) {
    fail(`the build directory '${opts.buildDir}' is a symbolic link; name the directory itself`);
  }
  if (outInfo.finalIsSymlink) {
    fail(`the output directory '${opts.outDir}' is a symbolic link; name the directory itself`);
  }
  for (const dirPath of [buildDir, outDir]) {
    const dst = tryStat(dirPath);
    if (dst && !dst.isDirectory()) fail(`'${dirPath}' is not a directory`);
  }

  const unowned = (dirPath, marker) => {
    const st = tryStat(dirPath);
    if (!st || !st.isDirectory()) return false;
    const items = readdirSync(dirPath);
    if (items.length === 0) return false;
    const mst = tryLstat(join(dirPath, marker));
    return !mst || !mst.isFile();
  };

  if (unowned(buildDir, BUILD_MARKER)) {
    fail(`the build directory '${buildDir}' holds files playground-sdk did not create; choose another TITAN_PLAYGROUND_BUILD_DIR`);
  }
  const outputMarker = providerReq ? PROVIDER_MARKER : OUT_MARKER;
  if (unowned(outDir, outputMarker)) {
    fail(`the output directory '${outDir}' is not empty and is not an earlier ${providerReq ? 'provider package' : 'playground bundle'}; choose an empty or missing ${providerReq ? 'PROVIDER_OUT' : 'PLAYGROUND_OUT'}`);
  }

  if (tryLstat(buildDir)?.isDirectory()) {
    refuseSymlinks(buildDir, `the build directory '${buildDir}'`, true);
  }
  if (providerReq) {
    refuseSymlinks(providerReq.tree, `the provider source tree '${providerReq.tree}'`, false);
  }

  const noticeNames = providerReq ? [] : sortedEntries(join(repoDir, 'LICENSES'));
  if (tryStat(outDir)?.isDirectory()) {
    if (providerReq) {
      validateProviderOutputTree(outDir);
    } else {
      const expectedRoot = { ...BUNDLE_ENTRIES, ...LEGACY_BUNDLE, [OUT_MARKER]: 'file', [PROVIDER_STAGE]: 'file' };
      const expectedNotices = Object.fromEntries(noticeNames.map((n) => [n, 'file']));
      for (const [dirPath, allowed] of [[outDir, expectedRoot], [join(outDir, 'LICENSES'), expectedNotices]]) {
        if (!tryLstat(dirPath)) continue;
        for (const name of sortedEntries(dirPath)) {
          const st = lstatSync(join(dirPath, name));
          const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
          if (kind !== allowed[name]) {
            fail(`the output directory '${outDir}' holds '${name}', which is not a bundle file`);
          }
          if (st.isFile() && st.nlink > 1) {
            fail(`the output directory '${outDir}' holds hardlinked file '${name}' (nlink=${st.nlink}); refusing to overwrite aliased path`);
          }
        }
      }
    }
  }

  // Validate provider archive name & root prefix BEFORE claiming any directory!
  if (providerReq) {
    const prefix = validRelativeArchive(providerReq.name);
    if (!prefix) fail(`invalid provider archive name '${providerReq.name}'`);
    for (const mod of opts.roots) {
      if (!moduleMatchesPrefix(mod, prefix)) {
        fail(`provider root '${mod}' does not belong to archive prefix '${prefix}' (from '${providerReq.name}')`);
      }
    }
  }

  // 2. Validate installed browser SDK (must be validation profile, ABI 3 browser target.tpk).
  const profilePath = join(sdkDir, 'build-profile');
  if (!existsSync(profilePath)) fail(`browser SDK '${sdkDir}' is missing build-profile`);
  const profile = readFileSync(profilePath, 'utf8');
  if (profile !== 'validation\n') {
    fail(`the playground needs a validation browser SDK; ${sdkDir} is ${profile.trim()}`);
  }
  const sdkPackBytes = readFileSync(join(sdkDir, 'target.tpk'));
  const sdkPack = parseBrowserTargetPack(sdkPackBytes);
  if (!existsSync(titancBin)) fail(`cannot locate titanc binary '${titancBin}'`);
  if (!wasiSdk) fail('WASI_SDK_PATH (or --wasi-sdk) is required');
  const arBin = join(wasiSdk, 'bin', `llvm-ar${exe}`);
  const objcopyBin = join(wasiSdk, 'bin', `llvm-objcopy${exe}`);

  if (providerReq) {
    const bundleDir = providerReq.bundle;
    const bMarker = tryLstat(join(bundleDir, OUT_MARKER));
    if (!bMarker || !bMarker.isFile()) {
      fail(`'${opts.provider.bundle}' is not a playground bundle (no ${OUT_MARKER})`);
    }
    const bundlePack = parseBrowserTargetPack(readFileSync(join(bundleDir, 'target.tpk')));
    if (!Buffer.from(bundlePack.abiKey).equals(Buffer.from(sdkPack.abiKey))) {
      fail(`the bundle '${opts.provider.bundle}' was not built from the installed browser SDK ${sdkDir}`);
    }
    const bundlePlan = JSON.parse(readFileSync(join(bundleDir, 'link-plan.json'), 'utf8'));
    const sdkSha256 = bundlePlan.provider_archive?.sha256;
    if (typeof sdkSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sdkSha256)) {
      fail(`bundle '${opts.provider.bundle}' link-plan.json is missing provider_archive.sha256`);
    }
    const bundleArchivePath = join(bundleDir, 'titan.a.gz');
    if (!existsSync(bundleArchivePath)) fail(`bundle '${opts.provider.bundle}' is missing titan.a.gz`);
    const bundleRawArchive = gunzipSync(readFileSync(bundleArchivePath));
    const actualBundleSha = sha256Hex(bundleRawArchive);
    if (actualBundleSha !== sdkSha256 || bundleRawArchive.length !== bundlePlan.provider_archive?.bytes) {
      fail(`bundle '${opts.provider.bundle}' titan.a.gz does not match link-plan.json provider_archive`);
    }
    const bundleCatalogPath = join(bundleDir, 'stdlib_catalog.bin');
    if (!existsSync(bundleCatalogPath)) fail(`bundle '${opts.provider.bundle}' is missing stdlib_catalog.bin`);
    verifyPublishedCatalog(readFileSync(bundleCatalogPath), sdkPack.abiKey, actualBundleSha, bundleCatalogPath);

    mkdirSync(buildDir, { recursive: true });
    writeFileAtomic(join(buildDir, BUILD_MARKER), '');
    mkdirSync(outDir, { recursive: true });
    writeFileAtomic(join(outDir, PROVIDER_MARKER), '');
    packageProvider({
      opts, buildDir, outDir, sdkDir, titancBin,
      installTree, arBin, objcopyBin, wasiSdk, sdkSha256: actualBundleSha, sdkAbiKey: sdkPack.abiKey,
      providerReq,
    });
    console.log(`playground-provider: wrote ${outDir}`);
    return;
  }

  // 3. Bundle mode: audit any prebuilt runner AND prebuilt/SDK LLVM worker BEFORE claiming directories!
  if (playgroundRunnerDir) {
    const preMjs = join(playgroundRunnerDir, 'titanc.runner.mjs');
    const preWasm = join(playgroundRunnerDir, 'titanc.runner.wasm');
    if (!existsSync(preMjs) || !existsSync(preWasm)) {
      fail(`--playground-runner directory '${opts.playgroundRunnerDir}' missing titanc.runner.{mjs,wasm}`);
    }
    await auditRunnerWasm(readFileSync(preWasm), repoDir, readFileSync(preMjs, 'utf8'), playgroundRunnerDir);
  }

  let llvmRawBytes;
  if (llvmWorkerPath) {
    const srcBytes = readFileSync(llvmWorkerPath);
    llvmRawBytes = llvmWorkerPath.endsWith('.gz') ? gunzipSync(srcBytes) : srcBytes;
    try {
      await auditWorkerWasm(llvmRawBytes);
    } catch (err) {
      fail(`invalid --llvm-worker '${opts.llvmWorker}': ${err.message}`);
    }
  } else if (!llvmBuildDir) {
    const sdkWorker = existsSync(join(sdkDir, 'llvm-worker.wasm.gz'))
      ? join(sdkDir, 'llvm-worker.wasm.gz')
      : existsSync(join(sdkDir, 'llvm-worker.wasm')) ? join(sdkDir, 'llvm-worker.wasm') : null;
    if (!sdkWorker) {
      fail('specify --llvm-worker FILE or --llvm-build DIR (or set TITAN_WASM_LLVM_WORKER / TITAN_WASM_LLVM_BUILD)');
    }
    const srcBytes = readFileSync(sdkWorker);
    llvmRawBytes = sdkWorker.endsWith('.gz') ? gunzipSync(srcBytes) : srcBytes;
    try {
      await auditWorkerWasm(llvmRawBytes);
    } catch (err) {
      fail(`invalid SDK llvm-worker '${sdkWorker}': ${err.message}`);
    }
  }

  // Claim build & output directories and reclaim stale regular staging file.
  mkdirSync(buildDir, { recursive: true });
  writeFileAtomic(join(buildDir, BUILD_MARKER), '');
  mkdirSync(outDir, { recursive: true });
  writeFileAtomic(join(outDir, OUT_MARKER), '');
  const stagePath = join(outDir, PROVIDER_STAGE);
  const stStage = tryLstat(stagePath);
  if (stStage && stStage.isFile()) {
    assertOwnedLeaf(stagePath, 'staging file');
    unlinkSync(stagePath);
  }

  // Step 1: Extract titan.peg C support objects from SDK titan.a to build provider.tps,
  // then compile a clean link-only `titan.a` (`--no-source-records --source-first`) from repo/titan.
  const leanDir = join(buildDir, 'provider');
  const leanSrc = join(leanDir, 'src', 'titan');
  const leanOut = join(leanDir, 'out');
  const supportDir = join(buildDir, 'support');
  rmSync(leanDir, { recursive: true, force: true });
  rmSync(supportDir, { recursive: true, force: true });
  mkdirSync(leanSrc, { recursive: true });
  mkdirSync(leanOut, { recursive: true });
  mkdirSync(supportDir, { recursive: true });

  const pegExtractDir = join(supportDir, 'extract');
  mkdirSync(pegExtractDir, { recursive: true });
  execFileSync(arBin, ['x', join(sdkDir, 'titan.a')], { cwd: pegExtractDir, stdio: 'pipe' });
  const pegObjs = sortedEntries(pegExtractDir)
    .filter((n) => /^support\.titan\.peg\.\d+\.o$/.test(n))
    .map((n) => join(pegExtractDir, n));
  if (pegObjs.length === 0) fail(`SDK titan.a '${join(sdkDir, 'titan.a')}' is missing support.titan.peg.*.o`);
  const pegArchive = join(supportDir, 'liblpeglabel.a');
  execFileSync(arBin, ['rcsD', pegArchive, ...pegObjs], { stdio: 'pipe' });
  const tpsDir = join(supportDir, 'tps');
  mkdirSync(tpsDir, { recursive: true });
  const tpsFiles = providerSupport(sdkDir, [{ owner: 'titan.peg', file: pegArchive }], arBin);
  for (const [name, data] of tpsFiles) writeFileAtomic(join(tpsDir, name), data);

  copyTreeNoSymlinks(join(repoDir, 'titan'), leanSrc);
  // Use relative `-t .` with `cwd: join(leanDir, 'src')` so compiled stdlib
  // objects record `titan/...` rather than host build-directory paths.
  runTitanc(titancBin, [
    '-T', 'browser', '--output', leanOut, '--source-first', '--no-source-records',
    '-j', String(opts.jobs), '-q', '-t', '.',
    '--provider-support', join(tpsDir, 'provider.tps'),
    ...opts.roots,
  ], { cwd: join(leanDir, 'src'), sdkDir, installTree, wasiSdk });

  const providerPath = join(leanOut, 'titan.a');
  const providerBytes = readFileSync(providerPath);
  const providerSha256 = sha256Hex(providerBytes);

  // Publish canonical titan.a.gz atomically, then remove legacy titan.a if present.
  publishGzipAtomic(providerBytes, stagePath, join(outDir, 'titan.a.gz'), providerSha256);
  for (const legacy of Object.keys(LEGACY_BUNDLE)) {
    const legacyPath = join(outDir, legacy);
    if (tryLstat(legacyPath)?.isFile()) unlinkSync(legacyPath);
  }

  // Step 2: Build authenticated TPG\1 stdlib_catalog.bin, target.tpk, absent-modules, stdlib-sources.json, dts-bundle.lua.
  const stdlibEnvs = extractEnvelopesFromArchive(providerPath, arBin, join(buildDir, 'stdlib-extract'), sdkPack.abiKey);
  const catalogBytes = buildCatalog(stdlibEnvs, providerSha256, sdkPack.abiKey);
  const absentText = readAbsentModules(sdkDir, repoDir);
  const stdlibSources = collectStdlibSources(repoDir, Object.keys(stdlibEnvs));
  const dtsBundleText = buildDtsBundle(repoDir);

  writeFileAtomic(join(outDir, 'target.tpk'), sdkPackBytes);
  writeFileAtomic(join(outDir, 'absent-modules'), absentText);
  writeFileAtomic(join(outDir, 'stdlib_catalog.bin'), catalogBytes);
  writeFileAtomic(join(outDir, 'stdlib-sources.json'), canonicalJson(stdlibSources) + '\n');
  writeFileAtomic(join(outDir, 'dts-bundle.lua'), dtsBundleText);

  // Step 3: Build (or copy prebuilt) playground_runner -> titanc.runner.mjs (+ any companion worker) + titanc.wasm.gz.
  let runnerMjsPath;
  let runnerWasmPath;
  if (playgroundRunnerDir) {
    runnerMjsPath = join(playgroundRunnerDir, 'titanc.runner.mjs');
    runnerWasmPath = join(playgroundRunnerDir, 'titanc.runner.wasm');
    if (!existsSync(runnerMjsPath) || !existsSync(runnerWasmPath)) {
      fail(`--playground-runner directory '${opts.playgroundRunnerDir}' missing titanc.runner.{mjs,wasm}`);
    }
  } else {
    const compilerDir = join(buildDir, 'compiler');
    rmSync(compilerDir, { recursive: true, force: true });
    mkdirSync(compilerDir, { recursive: true });
    runnerMjsPath = join(compilerDir, 'titanc.runner.mjs');
    runnerWasmPath = join(compilerDir, 'titanc.runner.wasm');
    runTitanc(titancBin, [
      '-T', 'browser', '--no-source-records', '-j', String(opts.jobs), '-q',
      '-t', 'src;tools',
      '-o', compilerDir, '--exe', runnerMjsPath, 'playground_runner',
    ], { cwd: repoDir, sdkDir, installTree, wasiSdk });
  }
  const compilerWasmBytes = readFileSync(runnerWasmPath);
  const compilerWasmSha = sha256Hex(compilerWasmBytes);
  const runnerMjsText = readFileSync(runnerMjsPath, 'utf8');
  writeFileAtomic(join(outDir, 'titanc.runner.mjs'), runnerMjsText);
  const runnerWorkerSrc = join(dirname(runnerMjsPath), 'titanc.runner.worker.mjs');
  const needsRunnerWorker = /"titanc\.runner\.worker\.mjs"/.test(runnerMjsText);
  if (needsRunnerWorker) {
    if (!existsSync(runnerWorkerSrc)) {
      fail(`playground runner loader references 'titanc.runner.worker.mjs', which is missing beside '${runnerMjsPath}'`);
    }
    copyFileAtomic(runnerWorkerSrc, join(outDir, 'titanc.runner.worker.mjs'));
  } else {
    const staleWorker = join(outDir, 'titanc.runner.worker.mjs');
    if (tryLstat(staleWorker)?.isFile()) unlinkSync(staleWorker);
  }
  await auditRunnerWasm(compilerWasmBytes, repoDir, runnerMjsText, outDir);
  publishGzipAtomic(
    compilerWasmBytes,
    join(buildDir, '.titanc.wasm.gz.stage'),
    join(outDir, 'titanc.wasm.gz'),
    compilerWasmSha,
  );

  // Step 4: Build (if --llvm-build) & publish audited offline llvm-worker.wasm.gz.
  if (llvmBuildDir && !llvmWorkerPath) {
    const workerOut = join(buildDir, 'llvm-worker', 'llvm-worker.wasm');
    await buildPlaygroundLlvmWorker({
      out: workerOut,
      llvmBuild: llvmBuildDir,
      llvmSrc: process.env.TITAN_WASM_LLVM_SRC || resolve(llvmBuildDir, '..', 'src', 'llvm-project-23.1.7.src'),
      wasiSdk,
      repo: repoDir,
    });
    llvmRawBytes = readFileSync(workerOut);
    await auditWorkerWasm(llvmRawBytes);
  }
  const llvmWorkerSha = sha256Hex(llvmRawBytes);
  publishGzipAtomic(
    llvmRawBytes,
    join(buildDir, '.llvm-worker.wasm.gz.stage'),
    join(outDir, 'llvm-worker.wasm.gz'),
    llvmWorkerSha,
  );

  // Step 5: Link-only browser runtime & sysroot archives (debug-stripped liblua.a, zero headers.tar).
  const runtimeDir = join(buildDir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  const strippedLua = join(runtimeDir, 'liblua.a');
  execFileSync(objcopyBin, ['--strip-debug', join(sdkDir, 'lib', 'liblua.a'), strippedLua], { stdio: 'pipe' });
  copyFileAtomic(strippedLua, join(outDir, 'liblua.a'));
  copyFileAtomic(join(sdkDir, 'lib', 'titan-runtime.a'), join(outDir, 'titan-runtime.a'));
  const syslib = join(sdkDir, 'sysroot', 'lib', 'wasm32-wasip1');
  for (const name of SYSROOT_LINK_INPUTS) copyFileAtomic(join(syslib, name), join(outDir, name));
  copyFileAtomic(findClangBuiltins(wasiSdk), join(outDir, 'libclang_rt.builtins.a'));

  // Step 6: Browser loaders, JS adapters, link-plan.json, and notices.
  for (const name of BROWSER_JS_COMPANIONS) copyFileAtomic(join(sdkDir, name), join(outDir, name));
  copyFileAtomic(join(repoDir, 'titan-runtime', 'playground', 'titanc.mjs'), join(outDir, 'titanc.mjs'));
  copyFileAtomic(join(repoDir, 'titan-runtime', 'playground', 'llvm_worker.mjs'), join(outDir, 'llvm_worker.mjs'));
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileAtomic(join(repoDir, name), join(outDir, name));
  mkdirSync(join(outDir, 'LICENSES'), { recursive: true });
  for (const name of noticeNames) copyFileAtomic(join(repoDir, 'LICENSES', name), join(outDir, 'LICENSES', name));

  const compilerPlan = {
    bytes: compilerWasmBytes.length,
    encoding: 'gzip',
    path: 'titanc.wasm.gz',
    runner: 'titanc.runner.mjs',
    sha256: compilerWasmSha,
  };
  if (needsRunnerWorker) compilerPlan.worker = 'titanc.runner.worker.mjs';

  const linkPlan = {
    abi: 3,
    compiler_wasm: compilerPlan,
    dts_bundle: {
      bytes: Buffer.byteLength(dtsBundleText, 'utf8'),
      path: 'dts-bundle.lua',
      sha256: sha256Hex(Buffer.from(dtsBundleText, 'utf8')),
    },
    link_flags: BROWSER_LINK_FLAGS,
    llvm_worker: {
      bytes: llvmRawBytes.length,
      encoding: 'gzip',
      path: 'llvm-worker.wasm.gz',
      sha256: llvmWorkerSha,
    },
    optimizer_flags: BROWSER_OPTIMIZER_FLAGS,
    provider_archive: {
      bytes: providerBytes.length,
      encoding: 'gzip',
      path: 'titan.a.gz',
      sha256: providerSha256,
    },
    providers: [{
      bytes: providerBytes.length,
      encoding: 'gzip',
      name: 'titan.a',
      path: 'titan.a.gz',
      sha256: providerSha256,
    }],
    runtime_inputs: RUNTIME_LINK_INPUTS,
    target: {
      abi_key: Buffer.from(sdkPack.abiKey).toString('hex'),
      cpu: sdkPack.cpu,
      data_layout: sdkPack.dataLayout,
      features: sdkPack.features,
      profile: sdkPack.profile,
      triple: sdkPack.triple,
    },
  };
  writeFileAtomic(join(outDir, 'link-plan.json'), canonicalJson(linkPlan) + '\n');

  // Verify every published asset exists and stays strictly under the 25 MiB static-host cap.
  const published = Object.entries(BUNDLE_ENTRIES)
    .filter(([name, kind]) => kind === 'file' && (needsRunnerWorker || name !== 'titanc.runner.worker.mjs'))
    .map(([name]) => name)
    .concat(noticeNames.map((n) => `LICENSES/${n}`))
    .sort(bytewiseLess);
  for (const rel of published) {
    const st = tryLstat(join(outDir, rel));
    if (!st || !st.isFile()) fail(`the bundle file '${rel}' was not written`);
    if (st.size >= MAX_ASSET_BYTES) {
      fail(`the bundle file '${rel}' is ${st.size} bytes; the limit is ${MAX_ASSET_BYTES}`);
    }
  }
  if (tryLstat(stagePath) !== null) {
    fail(`the staging file '${PROVIDER_STAGE}' remained in '${outDir}'`);
  }

  // Step 7: Build mock extra providers (`za.a` with C payload + `zb.a` importing `za`) and run smoke suite.
  if (!opts.skipSmoke) {
    const smokeSources = join(buildDir, 'smoke-sources');
    const smokeProviders = join(buildDir, 'smoke-providers');
    rmSync(smokeSources, { recursive: true, force: true });
    rmSync(smokeProviders, { recursive: true, force: true });
    mkdirSync(join(smokeSources, 'za'), { recursive: true });
    mkdirSync(join(smokeSources, 'zb'), { recursive: true });
    mkdirSync(smokeProviders, { recursive: true });
    writeFileAtomic(join(smokeProviders, PROVIDER_MARKER), '');
    writeFileSync(join(smokeSources, 'za', 'za_native.h'), 'int za_native_base(void);\n');
    writeFileSync(join(smokeSources, 'za', 'za_native.c'), '#include "za_native.h"\nint za_native_base(void) { return 40; }\n');
    writeFileSync(join(smokeSources, 'za', 'za.titan'), [
      'local math = import "math"',
      'foreign import "za_native.h"',
      '',
      '--- The base of the mock package chain.',
      'function base(): integer',
      '  return math.abs(ffi.za_native_base() as integer)',
      'end',
      '',
    ].join('\n'));
    writeFileSync(join(smokeSources, 'zb', 'zb.titan'), [
      'local za = import "za"',
      '',
      '--- Two parts of the mock answer.',
      'record Pair',
      '  left: integer',
      '  right: integer',
      'end',
      '',
      '--- The parts, the first from the package `za`.',
      'function pair(): Pair',
      '  return Pair(za.base(), 2)',
      'end',
      '',
      '--- The sum of both parts.',
      'function total(parts: Pair): integer',
      '  return parts.left + parts.right',
      'end',
      '',
    ].join('\n'));

    const zaBuilt = packageProvider({
      opts: { ...opts, roots: ['za'] },
      buildDir,
      outDir: smokeProviders,
      sdkDir,
      titancBin,
      installTree,
      arBin,
      objcopyBin,
      wasiSdk,
      sdkSha256: providerSha256,
      sdkAbiKey: sdkPack.abiKey,
      providerReq: {
        bundle: outDir,
        name: 'za.a',
        tree: join(smokeSources, 'za'),
        cSources: ['za_native.c'],
        paths: [],
      },
    });
    packageProvider({
      opts: { ...opts, roots: ['zb'] },
      buildDir,
      outDir: smokeProviders,
      sdkDir,
      titancBin,
      installTree,
      arBin,
      objcopyBin,
      wasiSdk,
      sdkSha256: providerSha256,
      sdkAbiKey: sdkPack.abiKey,
      providerReq: {
        bundle: outDir,
        name: 'zb.a',
        tree: join(smokeSources, 'zb'),
        cSources: [],
        paths: [zaBuilt.root],
      },
    });

    execFileSync(process.execPath, [
      join(repoDir, 'scripts', 'playground_smoke.mjs'),
      outDir,
      smokeProviders,
    ], {
      stdio: 'inherit',
      env: { ...process.env, WASM_OPT: opts.wasmOpt },
    });
  }

  console.log(`playground-sdk: wrote ${outDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
