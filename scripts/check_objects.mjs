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
function packet(bytes) { return concat(word(typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length), bytes); }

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
const cases = [];
function compare(target, op, primary, companion = [], pack = [], name = 'm') {
  const input = concat(...[primary, companion, pack].map(packet));
  const args = [op, name, target.label, target.triple];
  const reference = execFileSync(native, args, {input, maxBuffer: 16 * 1024 * 1024});
  cases.push({request: concat(...[...args, input].map(packet)), reference, op});
  return reference;
}

async function verifyBatch(label) {
  const input = Buffer.concat(cases.map(c => c.request));
  let sent = false;
  const chunks = [];
  const app = create({...bundle, requireTrace: true,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(data) { chunks.push(Buffer.from(data)); }, stderr(data) { process.stderr.write(data); },
  });
  try {
    const result = await app.run(['batch']);
    assert.equal(result.status, 0, `${label} batch`);
    const bytes = Buffer.concat(chunks);
    let pos = 0;
    for (const {reference, op} of cases) {
      const length = bytes.readUInt32LE(pos);
      pos += 4;
      assert.deepEqual(bytes.subarray(pos, pos + length), reference, `${label} ${op} host mismatch`);
      pos += length;
      count++;
    }
    assert.equal(pos, bytes.length, 'unexpected batch output');
  } finally { await app.dispose(); }
  cases.length = 0;
}

// Independent protobuf records. No consumer-provided section tags, graph
// indexes, expected symbol lists or checksums enter the format fixtures.
const length = n => n < 128 ? b([n]) : concat([(n & 127) | 128], length(n >>> 7));
const field = (number, blob) => concat([8 * number + 2], length(blob.length), blob);
const integer = (number, n) => concat([8 * number], length(2 * n));
const list = rows => concat(...rows.map(row => field(1, field(1, row))), [16, 1]);
function frame(triple, name = 'm', pages = [], abi = 'a'.repeat(32)) {
  const sections = pages.map(([section, rows]) => ({section, count: rows.length, bytes: field(1, list(rows))}));
  const refs = sections.map(({section, count, bytes}) =>
    concat(integer(1, section), integer(2, 1), integer(3, count), integer(4, bytes.length)));
  const directory = concat(field(1, name), field(2, '0.7'), field(3, triple), field(4, abi), field(7, list(refs)));
  const tail = concat(directory, ...sections.map(({bytes}) => bytes));
  const prefix = concat('TTMD', [1, 2, 3, 0], word(tail.length + 48), word(directory.length));
  return concat(prefix, hash(concat(prefix, tail)), tail);
}
function imports(triple, name, dependency) {
  return frame(triple, name, [[2, [dependency]], [7, [field(1, concat(integer(1, 1), [16, 0]))]]]);
}
function rawFrame(triple) {
  // Golden `int m.id(int x)` from compiler_tests.metadata_test.
  const int = field(13, field(1, field(3, [8, 6, 16, 64, 24, 1])));
  const prototype = Buffer.from('0a051a0102100112051a01061001180220002a020a0032021001', 'hex');
  const callee = field(13, field(1, field(10, field(1, prototype))));
  const key = Buffer.from('54414b01443f00000054414b0158030000000c0000004300690300000020000000011500000043004600000100000001000000010000000000000005000000780200000003000000010000000100000078', 'hex');
  const item = concat(field(1, 'id'), integer(2, 5), integer(3, 0), field(4, key));
  return frame(triple, 'm', [[2, ['id', 'm', 'x']], [4, [int, callee]], [5, [field(7, [8, 4, 16, 2, 24, 4])]], [8, [item]]]);
}
function changeABI(wire, revision) {
  const copy = b(wire);
  copy.writeUInt16LE(revision, 6);
  hash(concat(copy.subarray(0, 16), copy.subarray(48))).copy(copy, 16);
  return copy;
}

const files = items => concat(...items.map(([name, bytes]) => concat(packet(name), packet(bytes))));

// Redirect the exact m_abi index entry to a valid but unrelated member,
// without damaging the member itself or relying on the archiver's sort order.
function misindex(library, darwin) {
  const broken = b(library);
  if (darwin) {
    const attached = Number(library.toString('ascii', 11, 24).trim());
    const start = 8 + 60 + attached;
    const end = start + 4 + library.readUInt32LE(start);
    const labels = end + 4;
    const target = library.indexOf('_m_abi\0', labels) - labels;
    const aux = library.indexOf('_fixture_helper\0', labels) - labels;
    const locations = new Map();
    for (let pos = start + 4; pos < end; pos += 8) locations.set(library.readUInt32LE(pos), pos + 4);
    assert.ok(locations.has(target) && locations.has(aux));
    broken.writeUInt32LE(library.readUInt32LE(locations.get(aux)), locations.get(target));
  } else {
    const count = library.readUInt32BE(68);
    const names = library.toString('ascii', 72 + 4 * count, 68 + Number(library.toString('ascii', 56, 66))).split('\0');
    const target = names.indexOf('m_abi'), aux = names.indexOf('fixture_helper');
    assert.ok(target >= 0 && aux >= 0);
    broken.writeUInt32BE(library.readUInt32BE(72 + 4 * aux), 72 + 4 * target);
  }
  return broken;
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
  const emit = (name, metadata, ...flags) => {
    const output = join(dir, `${name}.o`);
    run(label === 'browser' ? tool('clang') : clang, ['-target', triple, '-c', '-O1', '-gdwarf-4',
      '-gline-tables-only', '-ffunction-sections', '-fdata-sections', '-fno-ident', '-Wall', '-Werror',
      `-DTTMD_DATA=${metadata.join(',')}`,
      ...(label === 'browser' ? ['-mexception-handling'] : []),
      ...flags, 'spec/compiler/runtime/object_provider.c', '-o', output]);
    return {output, bytes: readFileSync(output)};
  };
  const object = (name, ...flags) => emit(name, name === 'sibling' ? frame(triple, 'sibling') : wire, ...flags);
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
  const validate = (items, plan = [], mode = 'check', prefix = '/modules') =>
    compare(target, mode, files(items), files(plan), [], prefix);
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
  const check = (name, bytes) => validate([[name, bytes]]);
  const rootPair = [['aux.o', aux.bytes], ['module-with-a-long-name.o', main.bytes]];
  assert.deepEqual(await check('m.o', main.bytes), b('m\0'));
  assert.deepEqual(await check('package.a', several), b('sibling\0m\0'));
  assert.deepEqual(await validate([['lib.a', library]], rootPair), b('m\0'));
  refused(await validate([['lib.a', library]], rootPair.slice(1)), /order|name/);
  refused(await validate([['lib.a', library]], [...rootPair, rootPair[0]]), /missing planned/);
  refused(await validate([['lib.a', library]], [['aux.o', altered(aux.bytes, 19)], rootPair[1]]), /bytes mismatch/);
  refused(await validate([['lib.a', library]], [...rootPair].reverse()), /order|name/);
  refused(await check('lib.a', b('!<arch>\n')), /empty/);
  refused(await check('lib.a', aux.bytes), /container kind/);
  refused(await check('lib.o', library), /container kind/);
  refused(await check('lib.a', archive('support', aux.output)), /no public/);
  assert.deepEqual(await validate([['lib.a', readFileSync(join(dir, 'support.a'))]], [], 'support'), b(''));
  refused(await validate([['lib.a', library]], [], 'support'), /support-only/);
  refused(await validate([['m.o', marker.bytes]], [], 'support'), /orphan/);
  const ordinary = object('ordinary');
  const unrelated = object('unrelated', '-DAUXILIARY', '-DUNRELATED');
  assert.deepEqual(await validate([['unrelated.o', unrelated.bytes]], [], 'support'), b(''));
  assert.deepEqual(await check('with-extra.a', archive('with-extra', ordinary.output, unrelated.output)), b('m\0'));
  const orphans = [object('data-orphan', '-DAUXILIARY', '-DDATA_ORPHAN'),
    object('opener-orphan', '-DAUXILIARY', '-DOPENER_ORPHAN')];
  if (label !== 'windows') orphans.push(object('weak-orphan', '-DAUXILIARY', '-DWEAK_ORPHAN'));
  for (const bad of orphans) {
    refused(await validate([['bad.o', bad.bytes]], [], 'support'), /orphan Titan protocol/);
    refused(await check('orphan.a', archive('orphan', ordinary.output, bad.output)), /orphan Titan protocol/);
  }
  refused(await check('weak.o', object('weak', '-DWEAK_ENTRY').bytes), /missing m_init/);
  refused(await check('data.o', object('data', '-DDATA_ENTRY').bytes), /missing m_init/);
  for (const revision of [2, 4]) {
    const changed = emit(`abi${revision}`, changeABI(wire, revision));
    refused(await check('installed.a', archive(`badabi${revision}`, aux.output, changed.output)), /format or ABI/);
  }
  const foreignKey = emit('foreign-key', frame(triple, 'm', [], 'b'.repeat(32)));
  refused(await check('wrong.o', foreignKey.bytes), /incompatible metadata target/);
  const noGraph = emit('decl-malformed', frame(triple, 'm', [[4, [field(7, integer(1, 1))]]]));
  refused(await check('broken.a', archive('broken', sibling.output, noGraph.output)), /recursive metadata/);
  const otherTarget = targets[(targets.indexOf(target) + 1) % targets.length];
  refused(await compare(otherTarget, 'check', files([['foreign.a', library]])), /header|target/);
  const raw = rawFrame(triple);
  if (label === 'linux') assert.equal(hash(raw).toString('hex'), '22cbba2815a70c528c1ac9392ae107377ad97c1052d24492bb3cb42943f31db2');
  const rawEntry = emit('raw', raw, '-DRAW_ENTRY');
  assert.deepEqual(await check('named.a', archive('raw', rawEntry.output)), b('m\0'));
  refused(await check('raw.o', emit('missing-entry', raw).bytes), /raw entry/);

  const renamed = name => [`-Dluaopen_m=luaopen_${name}`, `-Dfixture_record=${name}_record`,
    ...['abi', 'abi_value', 'types', 'layouts', 'runtime', 'init', 'symbols'].map(k => `-Dm_${k}=${name}_${k}`)];
  const a = emit('one', imports(triple, 'pkg.one', 'helper'), ...renamed('pkg_one'));
  const z = emit('two', frame(triple, 'pkg.two'), ...renamed('pkg_two'));
  const helper = emit('helper', imports(triple, 'helper', 'm'), ...renamed('helper'));
  const roots = archive('group', z.output, main.output, helper.output, a.output);
  const installed = (filename, bytes) => validate([[filename, bytes]], [], 'installed');
  // An opener may end in any protocol suffix. Its spelling is not a claim
  // for luaopen_pkg, but independently exported markers for that stem are.
  const suffixes = ['abi', 'types', 'abi_value'];
  const openers = suffixes.map(suffix => emit(`opener-${suffix}`, frame(triple, `pkg.${suffix}`),
    ...renamed(`pkg_${suffix}`)).output);
  const openerGroup = archive('openers', ...openers);
  const ownerNames = b(suffixes.map(suffix => `pkg.${suffix}\0`).join(''));
  assert.deepEqual(await installed('/modules/pkg.a', openerGroup), ownerNames);
  assert.equal(compare(target, 'archive', openerGroup, [], [], 'luaopen_pkg').toString(), 'absent');
  const prefixed = emit('prefixed', frame(triple, 'luaopen_pkg'), ...renamed('luaopen_pkg'));
  assert.deepEqual(await check('prefixed.o', prefixed.bytes), b('luaopen_pkg\0'));
  const stray = emit('stray-opener', frame(triple, 'pkg.abi'), ...renamed('pkg_abi'),
    '-DEXTRA_TYPES', '-Dz_types=luaopen_pkg_abi_value');
  refused(await check('stray-opener.o', stray.bytes), /orphan Titan protocol/);
  refused(compare(target, 'lookup', stray.bytes, [], [], 'luaopen_pkg'), /incomplete/);
  assert.deepEqual(await installed('/modules/pkg.a', roots), b('pkg.two\0m\0helper\0pkg.one\0'));
  refused(await installed('/modules/p.a', roots), /prefix/);
  refused(await installed('/elsewhere/pkg.a', roots), /outside/);
  refused(await installed('/modules/wrong/../pkg.a', roots), /outside/);
  refused(await installed('/modules/pkg.a', archive('stray', a.output, helper.output, sibling.output)), /unrelated/);
  refused(await validate([['first.a', roots], ['second.a', library]]), /duplicate provider/);
  refused(await check('broken-index.a', misindex(library, label === 'darwin')), /extraction target/);
  if (label === 'browser') {
    const illegal = object('forbidden', '-DAUXILIARY', '-DFORBIDDEN');
    refused(await check('imports.a', archive('bad-import', main.output, illegal.output)), /forbidden symbol/);
  }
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
  refused(await check('private.o', sealed), /private metadata/);
  // Keep the differential oracle's original answer immutable.
  const swapped = b(required(await query('seal', other.bytes, aux.bytes), `${label} second seal`));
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
    const ext = label === 'windows' ? '.dll' : label === 'darwin' ? '.dylib' : '.so';
    const pair = (dll, lib) => validate([[`stage${ext}`, dll], ['stage.a', lib]]);
    assert.deepEqual(await pair(shared, library), b('m\0'));
    refused(await pair(shared, several), /pair module count/);
    refused(await pair(shared, archive('mismatch', rawEntry.output)), /pair mismatch/);
    refused(await validate([['wrong.a', library], [`stage${ext}`, shared]]), /duplicate provider/);
    refused(await check('bad.o', shared), /relocatable/);
    refused(await check(`bad${ext}`, main.bytes), /expected shared/);
    refused(await check(`corrupt${ext}`, altered(shared, shared.indexOf(wire) + 16)), /checksum/);
    const images = (name, ...inputs) => {
      const file = join(dir, name + ext);
      if (label === 'linux') run(tool('ld.lld'), ['-shared', '-Bsymbolic', '-o', file, ...inputs]);
      else if (label === 'darwin') run(tool('ld64.lld'), ['-dylib', '-arch', 'arm64', '-platform_version',
        'macos', '14.0', '14.0', '-o', file, ...inputs]);
      else run(tool('lld-link'), ['/dll', '/noentry', '/nodefaultlib', `/out:${file}`, ...inputs]);
      return readFileSync(file);
    };
    assert.deepEqual(await check(`mixed${ext}`, images('mixed', ordinary.output, unrelated.output)), b('m\0'));
    assert.deepEqual(await validate([['/modules/pkg.a', openerGroup],
      [`/modules/pkg${ext}`, images('openers', ...openers)]], [], 'installed'), ownerNames);
    refused(await check(`stray${ext}`, images('stray', stray.output, openers[1])), /orphan Titan protocol/);
    for (const bad of orphans) {
      refused(await check(`orphan${ext}`, images('orphan', ordinary.output, bad.output)), /orphan Titan protocol/);
    }
    const siblingGroup = images('paired', a.output, helper.output, link, z.output);
    assert.deepEqual(await validate([['/modules/pkg.a', roots], [`/modules/pkg${ext}`, siblingGroup]], [], 'installed'),
      b('pkg.two\0m\0helper\0pkg.one\0'));
    refused(await check(`broken${ext}`, images('data', join(dir, 'data.o'))), /missing m_init/);
    assert.deepEqual(await check(`raw${ext}`, images('exported', rawEntry.output)), b('m\0'));
    if (label !== 'windows') {
      refused(await check(`weak${ext}`, images('weak', join(dir, 'weak.o'))), /missing m_init/);
    }
  } else refused(await query('lookup', readFileSync(image)), /linking section/);
  await verifyBatch(label);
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
      await verifyBatch(`LLVM ${label}-${profile}`);
      console.log(`LLVM ${label}-${profile}: ${primary.length} B, checked before and after sealing`);
    }
  }
}
console.log(`${count} independent object checks agree on native and Node Wasm`);
