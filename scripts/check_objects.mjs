// Run from the checkout root: node scripts/check_objects.mjs OUTPUT_DIR [LLVM_FIXTURE_ROOT]
// Only the native and Wasm compiler consumers execute. Foreign providers are
// cross-compiled and linked, but read exclusively as inert stdin bytes.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

assert(process.argv[2], 'pass an isolated output directory');
const root = resolve(process.argv[2]);
const native = join(root, 'native/check');
const browser = join(root, 'browser/check.mjs');
const run = (program, args) => execFileSync(program, args, {stdio: 'inherit'});
const hash = bytes => createHash('sha256').update(bytes).digest();
const b = value => Buffer.from(value);
const concat = (...items) => Buffer.concat(items.map(b));
function word(value) {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}
function packet(bytes) { return concat(word(bytes.length), bytes); }

for (const host of ['native', 'browser']) {
  const out = join(root, host);
  mkdirSync(out, {recursive: true});
  const args = ['-q', '-t', 'src;spec/compiler/runtime', ...(host === 'browser' ? ['-T', 'browser'] : [])];
  run('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.objects', 'objects_check']);
  run('titanc', [...args, '-j5', '--incremental', '-o', out, '--exe', host === 'native' ? native : browser,
    'objects_check']);
}
const {default: create, compile} = await import(pathToFileURL(browser));
const bundle = await compile();
let count = 0;

async function compare(target, op, primary, companion = [], pack = [], name = 'm') {
  const input = concat(...[primary, companion, pack].map(packet));
  const args = [op, name, target.label, target.triple];
  const reference = execFileSync(native, args, {input, maxBuffer: 16 * 1024 * 1024});
  let sent = false;
  const chunks = [];
  const app = create({...bundle, requireTrace: true,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(data) { chunks.push(Buffer.from(data)); }, stderr(data) { process.stderr.write(data); },
  });
  try {
    const result = await app.run(args);
    assert.equal(result.status, 0, `${target.label} ${op}`);
    assert.deepEqual(Buffer.concat(chunks), reference, `${target.label} ${op} host mismatch`);
  } finally { await app.dispose(); }
  count++;
  return reference;
}

// Independent empty public TTMD. Every target has the same semantic view;
// the directory and checksum still bind it to that particular triple.
function frame(triple, name = 'm') {
  const directory = concat([10, name.length], name, [18, 3], '0.7', [26, triple.length], triple,
    [34, 32], 'a'.repeat(32), [58, 2, 16, 1]);
  const prefix = concat('TTMD', [1, 2, 3, 0], word(directory.length + 48), word(directory.length));
  return concat(prefix, hash(concat(prefix, directory)), directory);
}

function required(data, label) {
  if (data[0] === 33) throw new Error(`${label}: ${data}`);
  assert.ok(data.length, label);
  return data;
}
function refused(data, pattern) {
  assert.equal(data[0], 33, `accepted invalid input (${pattern})`);
  assert.match(data.toString(), pattern);
}
function altered(data, index) {
  const copy = Buffer.from(data);
  assert.ok(index >= 0 && index < copy.length);
  copy[index] ^= 1;
  return copy;
}

const targets = [
  {label: 'linux', triple: 'x86_64-unknown-linux-gnu', source: '.titan.source'},
  {label: 'darwin', triple: 'arm64-apple-macosx14.0.0', source: '__src'},
  {label: 'windows', triple: 'x86_64-w64-windows-gnu', source: '.ttsrc'},
  {label: 'browser', triple: 'wasm32-unknown-wasip1', source: '.titan.source'},
];
const sourceHeader = concat('TTMD', [2, 4, 3, 0]);
const recipe = hash('private-object-recipe');
const clang = join(process.env.LLVM_PREFIX, 'bin/clang');
const ar = join(process.env.LLVM_PREFIX, 'bin/llvm-ar');
const nm = join(process.env.LLVM_PREFIX, 'bin/llvm-nm');
const readobj = join(process.env.LLVM_PREFIX, 'bin/llvm-readobj');
const tool = name => join(process.env.WASI_SDK_PATH, 'bin', name);
const symbols = file => execFileSync(nm, ['--defined-only', '-j', file], {encoding: 'utf8'}).trim().split('\n').sort();
for (const target of targets) {
  const {label, triple} = target;
  const dir = join(root, `inputs-${label}`);
  mkdirSync(dir, {recursive: true});
  const wire = frame(triple);
  const object = (name, ...flags) => {
    const output = join(dir, `${name}.o`);
    run(label === 'browser' ? tool('clang') : clang, ['-target', triple, '-c', '-O1', '-gdwarf-4',
      '-gline-tables-only', '-ffunction-sections', '-fdata-sections', '-fno-ident', '-Wall', '-Werror',
      `-DTTMD_DATA=${(name === 'sibling' ? frame(triple, 'sibling') : wire).join(',')}`,
      ...(label === 'browser' ? ['-mexception-handling'] : []),
      ...flags, 'spec/compiler/runtime/object_provider.c', '-o', output]);
    return {output, bytes: readFileSync(output)};
  };
  const main = object('module-with-a-long-name', '-DEXTRA_TYPES');
  const other = object('other', '-DEXTRA_TYPES', '-DPAYLOAD=43');
  const conflicting = object('multiple', '-DSECOND_PROTOCOL');
  const sibling = object('sibling', '-Dluaopen_m=luaopen_sibling', '-Dfixture_record=sibling_record',
    ...['abi', 'abi_value', 'types', 'layouts', 'runtime', 'init', 'symbols'].map(k => `-Dm_${k}=sibling_${k}`));
  const aux = object('aux', '-DAUXILIARY');
  const partial = object('partial', '-DPARTIAL');
  const marker = object('marker', '-DNO_METADATA');
  const archive = (name, ...files) => {
    const output = join(dir, `${name}.a`);
    rmSync(output, {force: true});
    run(ar, [label === 'darwin' ? '--format=darwin' : '--format=gnu', 'rcsD', output, ...files]);
    return readFileSync(output);
  };
  const query = (op, bytes, extra) => compare(target, op, bytes, extra);
  assert.deepEqual(required(await query('lookup', main.bytes), label), wire);
  assert.ok(symbols(main.output).some(name => name === 'z_types' || name === '_z_types'));
  for (const op of ['lookup', 'seal', 'strip']) {
    refused(await query(op, conflicting.bytes), /multiple Titan protocols/);
  }
  assert.equal((await query('lookup', aux.bytes)).toString(), 'absent');
  assert.equal((await query('cancel', main.bytes)).toString(), '!cancelled');
  refused(await query('lookup', partial.bytes), /incomplete/);
  refused(await query('lookup', marker.bytes), /incomplete|mismatched/);
  refused(await query('lookup', altered(main.bytes, main.bytes.indexOf(wire) + 32)), /checksum/);
  refused(await query('lookup', main.bytes.subarray(0, 19)), /object|header|section|offset|target|extent/);
  refused(await compare(targets[(targets.indexOf(target) + 1) % 4], 'lookup', main.bytes), /target|header/);
  const library = archive('regular', aux.output, main.output);
  const several = archive('several', sibling.output, aux.output, main.output);
  const names = concat('sibling\0', hash(frame(triple, 'sibling')), 'm\0', hash(wire));
  assert.deepEqual(required(await query('index', several), `${label} index`), names);
  refused(await query('index', archive('conflict', main.output, marker.output)), /incomplete/);
  assert.deepEqual(required(await query('archive', library), `${label} archive`), wire);
  if (label === 'darwin') {
    const universal = join(dir, 'universal.a');
    run(join(process.env.LLVM_PREFIX, 'bin/llvm-lipo'), ['-create', join(dir, 'regular.a'), '-output', universal]);
    const fat = readFileSync(universal);
    assert.deepEqual(required(await query('archive', fat), 'universal archive'), wire);
    const wrong = Buffer.from(fat);
    wrong.writeUInt32BE(0x01000007, 8);
    refused(await query('archive', wrong), /architecture/);
  }
  refused(await query('shared', library), /container kind/);
  refused(await query('archive', main.bytes), /container kind/);
  refused(await query('archive', library.subarray(0, -1)), /extent|padding|range/);
  refused(await query('archive', archive('duplicate', main.output, other.output)), /duplicate/);

  const sealed = required(await query('seal', main.bytes, aux.bytes), `${label} seal`);
  assert.ok(sealed.includes(recipe) && sealed.includes(wire));
  const source = sealed.indexOf(sourceHeader);
  assert.ok(source >= 0 && sealed.includes(Buffer.from(target.source)));
  assert.deepEqual(required(await query('companions', sealed), `${label} companions`),
    concat('aux.o\0', hash(aux.bytes)));
  assert.deepEqual(required(await query('restore', sealed, aux.bytes), `${label} restore`), recipe);
  // A correct object digest does not authorize a private declaration to
  // reference a missing owner from the corresponding public projection.
  const orphan = required(await query('orphan', main.bytes, aux.bytes), `${label} private owner`);
  refused(await query('restore', orphan, aux.bytes), /missing nominal definition/);
  refused(await query('restore', sealed), /binding mismatch/);
  refused(await query('restore', altered(sealed, source + 16), aux.bytes), /checksum/);
  refused(await query('escape', main.bytes, aux.bytes), /companion path/);
  refused(await query('lookup', sealed), /private metadata/);
  const swapped = required(await query('seal', other.bytes, aux.bytes), `${label} second seal`);
  const second = swapped.indexOf(sourceHeader);
  const length = sealed.readUInt32LE(source + 8);
  assert.ok(second >= 0 && length === swapped.readUInt32LE(second + 8));
  sealed.copy(swapped, second, source, source + length);
  refused(await query('restore', swapped, aux.bytes), /binding mismatch/);
  const stripped = required(await query('strip', sealed, aux.bytes), `${label} strip`);
  assert.ok(!stripped.includes(recipe) && !stripped.includes(sourceHeader) && stripped.includes(wire));
  assert.deepEqual(await query('strip', stripped, aux.bytes), stripped);
  const link = join(dir, 'link.o');
  const cached = join(dir, 'sealed.o');
  writeFileSync(cached, sealed);
  writeFileSync(link, stripped);
  assert.deepEqual(symbols(link), symbols(main.output));
  for (const [file, privateData] of [[cached, true], [link, false]]) {
    const sections = execFileSync(readobj, ['--sections', '--relocations', file], {encoding: 'utf8'});
    assert.equal(sections.includes(target.source), privateData, file);
    assert.ok(sections.includes('debug_line'), file);
  }
  assert.deepEqual(await query('archive', archive('clean', link, aux.output)), wire);
  const image = join(dir, 'shared');
  if (label === 'linux') run(tool('ld.lld'), ['-shared', '-Bsymbolic', '-o', image, link]);
  if (label === 'darwin') run(tool('ld64.lld'), ['-dylib', '-arch', 'arm64', '-platform_version',
    'macos', '14.0', '14.0', '-o', image, link]);
  if (label === 'windows') run(tool('lld-link'), ['/dll', '/noentry', '/nodefaultlib', `/out:${image}.dll`, link]);
  if (label === 'browser') run(tool('wasm-ld'), ['--no-entry', '--export=m_init', '-o', image, link]);
  if (label !== 'browser') {
    const shared = readFileSync(label === 'windows' ? `${image}.dll` : image);
    assert.deepEqual(required(await query('shared', shared), `${label} shared image`), wire);
    refused(await query('archive', shared), /container kind/);
  } else refused(await query('lookup', readFileSync(image)), /linking section/);
  console.log(`${label}: ${main.bytes.length} B -> ${sealed.length} B -> ${stripped.length} B; ` +
    'archive, symbols, DWARF, link, ownership and swap controls passed');
}

if (process.argv[3]) {
  for (const label of ['linux', 'browser']) {
    for (const profile of ['validation', 'production']) {
      const dir = join(process.argv[3], `${label}-${profile}`);
      const primary = readFileSync(join(dir, 'fixture.o'));
      const manifest = readFileSync(join(dir, 'target.tpk'));
      const target = targets.find(t => t.label === label);
      const query = (op, bytes) => compare(target, op, bytes, [], manifest, 'fixture');
      const wire = required(await query('lookup', primary), 'LLVM public envelope');
      assert.ok(primary.includes(wire) && wire.subarray(0, 4).toString() === 'TTMD');
      const sealed = required(await query('seal', primary), 'LLVM seal');
      assert.deepEqual(await query('restore', sealed), recipe);
      const stripped = required(await query('strip', sealed), 'LLVM strip');
      assert.ok(stripped.includes(wire) && !stripped.includes(recipe));
      assert.deepEqual(await query('lookup', stripped), wire);
      console.log(`LLVM ${label}-${profile}: ${primary.length} B, checked before and after sealing`);
    }
  }
}
console.log(`${count} independent object checks agree on native and Node Wasm`);
