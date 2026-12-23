// A private binding for one S1 compiler image and one immutable target pack.
// Only opaque object bytes and a closed operation code cross this boundary.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

const limit = 512 * 1024 * 1024;
const sha = data => createHash('sha256').update(data).digest();
function expect(condition, message) {
  if (!condition) throw new Error(`compiler.link: ${message}`);
}

function cursor(payload) {
  const bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = 0;
  function take(count) {
    expect(count <= bytes.length - at, 'truncated input');
    const part = bytes.subarray(at, at + count);
    at += count;
    return part;
  }
  const word = () => take(4).readUInt32LE();
  const field = () => take(word());
  const text = () => field().toString('utf8');
  const end = () => expect(at === bytes.length, 'trailing input bytes');
  return { take, word, field, text, end };
}

function readPack(dir) {
  const bytes = readFileSync(join(dir, 'target.tpk'));
  const input = cursor(bytes);
  expect(input.take(4).toString() === 'TPK\x01', 'unsupported manifest');
  const abi = input.take(32), key = input.take(32), facts = input.field(), settings = input.field();
  input.end();
  expect(sha(facts).equals(abi) && sha(Buffer.concat([abi, settings])).equals(key), 'pack digest mismatch');
  const factsReader = cursor(facts);
  expect(factsReader.word() === 3, 'wrong ABI');
  const label = factsReader.text();
  expect(label === 'linux' || label === 'darwin' || label === 'windows' || label === 'browser',
    'unsupported seed destination');
  const build = cursor(settings);
  const profile = build.text();
  expect(profile === 'production' || profile === 'validation', 'wrong profile');
  build.field();
  const sysroot = build.text();
  for (let i = 0; i < 2; i++) for (let n = build.word(); n; n--) build.field();
  const files = () => {
    const result = [];
    for (let n = build.word(); n; n--) {
      const path = build.text();
      expect(path.split('/').every(component => /^[\w.+-]+$/.test(component) && component !== '.' && component !== '..'), 'invalid asset name');
      const file = join(dir, path);
      expect(sha(readFileSync(file)).equals(build.take(32)), 'changed target asset');
      result.push(file);
    }
    return result;
  };
  const startup = files(), runtime = files();
  files(); // Standard providers are selected separately by the resolver.
  const libs = [];
  for (let n = build.word(); n; n--) libs.push(build.text());
  build.take(32);
  build.end();
  return { key, label, profile, startup, runtime, libs, sysroot: sysroot && join(dir, sysroot) };
}

const wasmFlags = ['-mexec-model=reactor', '-mexception-handling',
  '-Wl,--gc-sections,--stack-first,-z,stack-size=1048576,--export-table',
  '-Wl,--initial-heap=15728640,--max-memory=2147483648', '-Wl,--export=titan_browser_trace_identity',
  '-Wl,--export=titan_browser_initialize', '-Wl,--export=titan_browser_entry', '-Wl,--export=titan_browser_close',
  '-Wl,--export=__stack_pointer,--export=__stack_low,--export=__stack_high,--export=titan_browser_export_malloc,--export=titan_browser_export_free'];
const optimize = ['--debuginfo', '--stack-check', '--enable-exception-handling', '--enable-multivalue',
  '--enable-bulk-memory', '--enable-mutable-globals', '--enable-sign-ext', '--enable-nontrapping-float-to-int',
  '--enable-reference-types'];

const coffDefPattern = /^EXPORTS\n(?:  [A-Za-z0-9_.\u2133]+\n)+$/;

function resolveDsymutil(clang, override) {
  if (override) return override.includes('/') ? resolve(override) : override;
  if (clang.includes('/')) {
    const dir1 = dirname(clang);
    const cand1 = join(dir1, 'dsymutil');
    if (existsSync(cand1)) return cand1;
    try {
      const dir2 = dirname(realpathSync(clang));
      if (dir2 !== dir1) {
        const cand2 = join(dir2, 'dsymutil');
        if (existsSync(cand2)) return cand2;
      }
    } catch {}
  }
  return 'dsymutil';
}

export function resolveWasmOpt(env = process.env) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  if (env.WASM_OPT) return env.WASM_OPT;
  if (env.BINARYEN_ROOT) return join(env.BINARYEN_ROOT, 'bin', `wasm-opt${exe}`);
  return 'wasm-opt';
}

export function resolveWasiSdk(env = process.env) {
  if (env.WASI_SDK_PATH) return resolve(env.WASI_SDK_PATH);
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const entry of (env.PATH || '').split(delimiter)) {
    if (!entry) continue;
    const clang = join(entry, `clang${exe}`);
    const versionFile = join(entry, '..', 'VERSION');
    try {
      accessSync(clang, constants.X_OK);
      if (!statSync(clang).isFile() || !statSync(versionFile).isFile()) continue;
      if (readFileSync(versionFile, 'utf8').trimStart().startsWith('34.')) {
        return resolve(entry, '..');
      }
    } catch {}
  }
  return null;
}

export function compilerLink(dir, { clang = 'clang', ar = 'llvm-ar', linker = process.env.LD_LLD || '',
  wasi = resolveWasiSdk(), optimizer = resolveWasmOpt(),
  dsymutil = process.env.TITAN_DSYMUTIL || '', dsymName = null,
  extraLinkFlags = [], onArchive, onDsym } = {}) {
  const pack = readPack(dir);
  const browser = pack.label === 'browser';
  if (browser) expect(wasi, 'browser link requires WASI_SDK_PATH or wasi-sdk 34 on PATH');
  const linux = pack.label === 'linux';
  const darwin = pack.label === 'darwin';
  const windows = pack.label === 'windows';
  const exe = process.platform === 'win32' ? '.exe' : '';
  const darwinSdk = darwin
    ? (process.env.SDKROOT || (process.platform === 'darwin'
        ? execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim() : ''))
    : '';
  const darwinSdkFlags = darwinSdk ? ['-isysroot', darwinSdk] : [];
  const ldFlag = darwin ? [] : linker ? [`--ld-path=${linker}`] : (linux || windows) ? ['-fuse-ld=lld'] : [];
  let lease, archive;
  return bytes => {
    expect(bytes instanceof Uint8Array && bytes.length <= limit + (1 << 20), 'invalid request extent');
    const job = cursor(bytes);
    expect(job.take(4).toString() === 'TLK\x02', 'unsupported operation header');
    const op = job.take(1)[0];
    if (op === 0) {
      expect(!lease, 'output already locked');
      const count = job.word();
      expect(count === 1 || count === 2, 'unexpected output domain count');
      for (let i = 0; i < count; i++) {
        const root = job.text();
        expect(root === '/out' || root.startsWith('/out/'), 'output not in private VFS');
      }
      job.end();
      lease = randomBytes(8);
      return lease;
    }
    expect(lease, 'output not locked');
    if (op === 5) {
      expect(job.take(8).equals(lease), 'invalid lease');
      job.end();
      lease = null;
      return new Uint8Array();
    }
    expect(op >= 1 && op <= 4 && job.take(32).equals(pack.key), 'operation or pack mismatch');
    const count = job.word();
    expect(count > 0 && count <= 65535, 'invalid input count');
    const stage = mkdtempSync(join(tmpdir(), 'titan-seed-'));
    try {
      const inputs = [];
      const capture = (op === 1 || (windows && op === 2)) && onArchive ? new Map() : null;
      const paired = op === 2 && archive ? archive.entries() : null;
      if (paired) expect(count === archive.size, 'shared provider input count mismatch');
      for (let i = 0; i < count; i++) {
        const name = job.text();
        const isDef = windows && op === 2 && name === 'provider.def';
        expect(isDef || /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:a|o|in)$/.test(name), 'invalid link input');
        if (op !== 4) expect(!name.endsWith('.in'), 'invalid link input');
        const file = join(stage, name);
        const data = job.field();
        if (isDef) expect(coffDefPattern.test(Buffer.from(data).toString('utf8')), 'invalid COFF export definition');
        if (op === 1) expect(name.endsWith('.o'), 'archive input is not a flat object');
        if (paired) {
          const [prior, payload] = paired.next().value;
          expect(prior === name && data.equals(payload), 'shared provider inputs differ from archive');
        }
        writeFileSync(file, data, { flag: 'wx' });
        // A Wasm binding owns its input only for the duration of this call.
        if (capture && !isDef) capture.set(name, Buffer.from(data));
        inputs.push(file);
      }
      const extra = [];
      const length = job.word();
      expect(!length || (length <= 65535 && !browser && (op === 2 || op === 3)), 'invalid export count');
      for (let i = 0; i < length; i++) {
        const kind = job.take(1)[0];
        const name = job.text();
        expect((kind === 1 || (kind === 2 && darwin)) && /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/.test(name),
          'invalid exported library');
        if (kind === 2) extra.push('-framework', name);
        else extra.push(`-l${name}`);
      }
      job.end();
      const wantDsym = darwin && Boolean(onDsym) && (op === 2 || op === 3);
      let leaf = null;
      if (wantDsym) {
        leaf = dsymName || (op === 2 ? 'provider.so' : 'program');
        expect(typeof leaf === 'string' && leaf.length > 0 && leaf !== '.' && leaf !== '..' &&
          !/[/\\\0]/.test(leaf), 'invalid dSYM output name');
      }
      const outputName = wantDsym ? leaf
        : browser && op === 3 ? 'image.wasm.in'
        : windows && op === 2 ? 'result.dll'
        : windows && op === 3 ? 'result.exe'
        : 'result';
      const output = join(stage, outputName);
      const run = (program, args, options = {}) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'inherit'], ...options });
      if (op === 1) run(ar, ['rcsD', output, ...inputs]);
      if (op === 2) {
        expect(!browser, 'Wasm shared provider');
        if (linux) {
          run(clang, ['-target', 'x86_64-unknown-linux-gnu', '-shared', '-o', output, ...ldFlag, ...inputs,
            '-Wl,--exclude-libs,ALL', ...pack.runtime, ...extra, ...extraLinkFlags, ...pack.libs]);
        } else if (darwin) {
          run(clang, ['-target', 'arm64-apple-macosx14.0.0', '-shared', '-o', output, ...darwinSdkFlags, ...ldFlag, ...inputs,
            '-Wl,-undefined,dynamic_lookup', ...pack.runtime, ...extra, ...extraLinkFlags, ...pack.libs]);
        } else {
          expect(windows, `unsupported shared provider target: ${pack.label}`);
          expect(inputs.some(file => basename(file) === 'provider.def'), 'Windows shared provider requires provider.def');
          run(clang, ['-target', 'x86_64-w64-windows-gnu', '-shared', '-o', output, ...ldFlag,
            '-Wl,--exclude-all-symbols,--no-insert-timestamp', ...inputs,
            ...pack.runtime, ...extra, ...extraLinkFlags, ...pack.libs]);
        }
      }
      if (op === 3) {
        const target = browser ? ['-target', 'wasm32-unknown-wasip1', `--sysroot=${pack.sysroot}`, ...wasmFlags]
          : linux ? ['-target', 'x86_64-unknown-linux-gnu', ...ldFlag, '-Wl,--gc-sections',
            '-Wl,--export-dynamic-symbol=lua_*', '-Wl,--export-dynamic-symbol=luaL_*']
          : darwin ? ['-target', 'arm64-apple-macosx14.0.0', ...darwinSdkFlags, ...ldFlag, '-Wl,-dead_strip']
          : ['-target', 'x86_64-w64-windows-gnu', ...ldFlag, '-Wl,--gc-sections'];
        const isProvider = file => file.endsWith('.a') && !basename(file).startsWith('0-');
        const archives = linux ? inputs.filter(isProvider) : [];
        const payload = archives.length ? [...inputs.filter(file => !isProvider(file)),
          '-Wl,--start-group', ...archives, '-Wl,--end-group',
          '-Wl,--start-group', pack.runtime[0], ...archives, '-Wl,--end-group', ...pack.runtime.slice(1)]
          : [...inputs, ...pack.runtime];
        run(browser ? join(wasi, 'bin', `clang${exe}`) : clang,
          [...target, '-o', output, ...payload, ...extra, ...extraLinkFlags, ...pack.startup, ...pack.libs]);
      }
      if (op === 4) {
        expect(browser && inputs.length === 1, 'invalid optimizer inputs');
        run(optimizer, [inputs[0], '-o', output, ...optimize, ...(pack.profile === 'production' ? ['-O2'] : ['--coalesce-locals'])]);
      }
      const result = readFileSync(output);
      expect(result.length > 0 && result.length <= limit, 'invalid result extent');
      if (wantDsym) {
        const dsymExe = resolveDsymutil(clang, dsymutil);
        const inputArg = leaf.startsWith('-') ? `./${leaf}` : leaf;
        run(dsymExe, ['-o', `${inputArg}.dSYM`, inputArg], { cwd: stage });
        const dsymPath = join(stage, `${leaf}.dSYM`);
        const dwarfPath = join(dsymPath, 'Contents', 'Resources', 'DWARF', leaf);
        expect(existsSync(dsymPath) && lstatSync(dsymPath).isDirectory() &&
          existsSync(dwarfPath) && lstatSync(dwarfPath).isFile(),
          `dsymutil did not produce complete companion bundle: ${leaf}.dSYM`);
        onDsym(dsymPath, `${leaf}.dSYM`);
      }
      if (capture) {
        if (op === 1) {
          expect(!archive, 'more than one archive in a provider job');
          archive = capture;
        }
        onArchive(capture);
      }
      return result;
    } finally { rmSync(stage, { recursive: true, force: true }); }
  };
}
