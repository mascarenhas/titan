// From the checkout: node scripts/check_browsertrace.mjs OUTPUT_DIR LLVM_EMISSION_DIR
// The second argument names the real program.wasm(.in) cells produced by
// scripts/check_llvm_emission.mjs. Never rebuild or modify that input tree.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';

assert(process.argv[3], 'pass an isolated output directory and an LLVM emission root');
const root = resolve(process.argv[2]);
const source = resolve(process.argv[3]);
const native = join(root, 'native/check');
const browser = join(root, 'browser/check.mjs');
const maxBuffer = 256 << 20;
const run = (command, args) => execFileSync(command, args, {stdio: 'inherit'});
for (const host of ['native', 'browser']) {
  const out = join(root, host);
  mkdirSync(out, {recursive: true});
  const args = ['-q', '-t', 'src;spec/compiler/runtime', ...(host === 'browser' ? ['-T', 'browser'] : [])];
  run('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.browsertrace', 'trace_check']);
  run('titanc', [...args, '-j5', '--incremental', '-o', out, '--exe', host === 'native' ? native : browser,
    'trace_check']);
}

const {default: create, compile} = await import(pathToFileURL(browser));
const bundle = await compile();
const field = data => {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([size, data]);
};
async function convert(mode, identity, image, map = Buffer.alloc(0)) {
  const input = Buffer.concat([Buffer.from(identity, 'hex'), field(image), field(map)]);
  const direct = execFileSync(native, [mode], {input, maxBuffer});
  let sent = false;
  const chunks = [];
  const app = create({...bundle, requireTrace: true,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(data) { chunks.push(Buffer.from(data)); }, stderr(data) { process.stderr.write(data); },
  });
  try {
    const result = await app.run([mode]);
    assert.equal(result.status, 0, `Wasm compiler ${mode}`);
    assert.ok(Buffer.concat(chunks).equals(direct), `host-dependent ${mode} output`);
  } finally { await app.dispose(); }
  const [w, m, g, flags] = [0, 4, 8, 12].map(i => direct.readUInt32LE(i));
  assert.equal(flags, 0, 'unlinked storage, process or thread runtime was requested');
  assert.equal(16 + w + m + g, direct.length);
  const wasm = direct.subarray(16, 16 + w);
  const text = direct.subarray(16 + w, 16 + w + m);
  const gzip = direct.subarray(16 + w + m);
  assert.ok(WebAssembly.validate(wasm), 'stripped output is not valid Wasm');
  const module = await WebAssembly.compile(wasm);
  assert.equal(WebAssembly.Module.customSections(module, '.debug_line').length, 0);
  assert.equal(WebAssembly.Module.customSections(module, 'name').length, 1);
  if (mode !== 'prepare') {
    assert.ok(WebAssembly.Module.exports(module).some(x => x.name === '__set_stack_limits'));
    assert.equal(gzip.subarray(0, 10).toString('hex'), '1f8b08000000000000ff');
  }
  return {wasm, text, gzip};
}

// The historical implementation is an independent semantic oracle. Disable
// its optional C accelerators and compare both host compilers against it.
const reference = `
local trace = require('titan-compiler.browsertrace')
trace._set_native(false)
local function read(name)
  local f <close> = assert(io.open(name, 'rb'))
  return assert(f:read('a'))
end
local image, map = read(arg[1])
if arg[2] == 'mapped' then map = read(arg[3])
else image, map = assert(trace.dwarf_map(image, 'app.wasm.map', 'app.wasm')) end
local result, table_bytes = assert(trace.rewrite(image, map, arg[4], 'app.wasm.map'))
io.write(string.pack('<s4s4s4', image, result, table_bytes))
`;
function check(data, file, identity, mapped) {
  const raw = execFileSync('lua', ['-E', '-', file, mapped ? 'mapped' : 'dwarf', mapped || '', identity],
    {input: reference, maxBuffer});
  let offset = 0;
  function next() {
    const size = raw.readUInt32LE(offset);
    offset += 4 + size;
    return raw.subarray(offset - size, offset);
  }
  assert.ok(data.wasm.equals(next()), 'different executable bytes');
  const expected = JSON.parse(next());
  if (!mapped) expected.file = 'app.wasm';
  assert.deepEqual(JSON.parse(data.text), expected);
  const table = gunzipSync(data.gzip);
  assert.ok(table.equals(next()), 'different TTRC locations');
  assert.equal(offset, raw.length);
  assert.ok(data.gzip.length < table.length, 'real trace did not compress');
  return `${data.wasm.length} B Wasm, ${data.text.length} B map, ${table.length} -> ${data.gzip.length} B gzip`;
}

function deploy(dir, identity, data, expected) {
  mkdirSync(dir, {recursive: true});
  for (const [suffix, bytes] of [['', data.wasm], ['.map', data.text], ['.trace.gz', data.gzip]]) {
    writeFileSync(join(dir, `app.wasm${suffix}`), bytes);
  }
  const loader = execFileSync('lua', ['-E', '-', identity], {maxBuffer, input: `
    local function runtime(name)
      local f <close> = assert(io.open('titan-runtime/browser/' .. name .. '.mjs', 'rb'))
      return assert(f:read('a'))
    end
    io.write(assert(require('titan-compiler.browserlink').embed(runtime('titan-wasm-factory'),
      runtime('titan-browser'), 'app.wasm', arg[1])))
  `});
  writeFileSync(join(dir, 'app.mjs'), loader);
  copyFileSync('titan-runtime/browser/titan-wasm-factory.mjs', join(dir, 'titan-wasm-factory.mjs'));
  const test = join(dir, 'trace_host.mjs');
  copyFileSync('spec/compiler/runtime/trace_host.mjs', test);
  for (const engine of ['node', 'chromium']) {
    const flags = engine === 'chromium' && process.env.TITAN_CHROME ? ['--chrome', process.env.TITAN_CHROME] : [];
    run(process.execPath, ['titan-runtime/browser/titan-browser-run.mjs', '--engine', engine, ...flags,
      '--grace', '0', '--root', dir, '--js-test', test, '--', ...expected]);
  }
}

for (const profile of ['validation', 'production']) {
  const dir = join(source, `browser-${profile}`);
  const file = join(dir, 'program.wasm');
  const final = readFileSync(file);
  // The emission harness leaves the last linked program in this cell. A
  // source-free client has a different launcher, input identity and result.
  const client = existsSync(join(dir, 'consumer.o'));
  assert.equal(existsSync(join(dir, 'consumer-launcher.o')), client, 'incomplete client fixture');
  const launcher = readFileSync(join(dir, client ? 'consumer-launcher.o' : 'launcher.o'));
  const identities = launcher.toString('latin1').match(/[0-9a-f]{64}(?=\0)/g);
  assert.equal(identities?.length, 1, 'expected one launcher image identity');
  const [identity] = identities;
  assert.ok(final.includes(`${identity}\0`), 'linked image does not match the selected launcher');
  const code = execFileSync('llvm-objdump', ['--disassemble', '--line-numbers',
    '--disassemble-symbols=fixture_ℳ_adjust_titan', join(dir, 'fixture.o')], {encoding: 'utf8'});
  const lines = new Set(Array.from(code.matchAll(/fixture\.titan:(\d+)/g), match => match[1]));
  assert.ok(lines.size > 0, 'fixture.adjust has no object source locations');
  const expected = [client ? '14' : '63', ...lines];
  const data = await convert('build', identity, final);
  const summary = check(data, file, identity);
  deploy(join(root, profile), identity, data, expected);
  console.log(`${profile}: ${summary}; both compiler hosts, Lua oracle, Node and Chromium agree`);
  if (profile !== 'validation') continue;
  const linked = readFileSync(`${file}.in`);
  const before = await convert('prepare', identity, linked);
  assert.equal(before.gzip.length, 0);
  const input = join(root, 'stripped.wasm');
  const pre = join(root, 'initial.map');
  const output = join(root, 'mapped.wasm');
  const post = join(root, 'rewritten.map');
  writeFileSync(input, before.wasm);
  writeFileSync(pre, before.text);
  run(process.env.WASM_OPT || 'wasm-opt', [input, '--debuginfo', '--stack-check', '--enable-exception-handling',
    '--enable-multivalue', '--enable-bulk-memory', '--enable-mutable-globals', '--enable-sign-ext',
    '--enable-nontrapping-float-to-int', '--enable-reference-types', '-ism', pre, '-osm', post,
    '-osu', 'app.wasm.map', '-o', output]);
  const mapped = await convert('mapped', identity, readFileSync(output), readFileSync(post));
  const mappedSummary = check(mapped, output, identity, post);
  deploy(join(root, 'premapped'), identity, mapped, expected);
  console.log(`pre-mapped Binaryen: ${mappedSummary}; actual -ism/-osm image passed both engines`);
}
