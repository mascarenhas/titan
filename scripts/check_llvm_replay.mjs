// Independent wire client for TLB 1. The C caller observes actual generated
// loads, stores, indirect calls, sign extension and both incoming PHI paths.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildWorker, dataLayout } from './llvm_worker.mjs';

const wasi = process.env.WASI_SDK_PATH;
assert(wasi && process.argv.length === 3, 'set WASI_SDK_PATH and pass an output directory');
const root = resolve(process.argv[2]);
const worker = buildWorker(root);
const linux = 'x86_64-unknown-linux-gnu', wasm = 'wasm32-unknown-wasip1';
const bytes = (...xs) => Buffer.from(xs);
const concat = (...xs) => Buffer.concat(xs);
function words(...xs) {
  const data = Buffer.alloc(xs.length * 4);
  xs.forEach((x, i) => data.writeUInt32LE(x, i * 4));
  return data;
}
const field = value => concat(words(value.length), Buffer.from(value));
const op = (tag, ...args) => concat(bytes(tag), field(concat(...args)));
const ptr = 1, i1 = 2, i8 = 3, i32 = 5;
const fun = (id, name, linkage, params) => op(1, words(id), field(name), bytes(linkage, 3, i32, 0),
                                            words(params.length / 2), params);
const param = (id, i) => op(2, words(id, 1, i));
const block = (id, owner) => op(3, words(id, owner));
const position = id => op(5, words(id));
const location = (id, scope, inline, line) => op(29, words(id, scope, inline, line, 3));
const debug = id => op(30, words(id));
const value = (id, n) => op(7, words(id), bytes(i32), words(n));
const payload = Buffer.from('TTMD\0opaque\0bytes');
const commands = {
  update: fun(1, 'update_1', 0, bytes(ptr, 0, ptr, 0, i8, 1, i1, 2)),
  callback: fun(2, 'adjust', 1, bytes(i8, 1, i1, 2)),
  a: param(1, 0), b: param(2, 1), c: param(3, 2), d: param(4, 3),
  entry: block(1, 1), yes: block(2, 1), no: block(3, 1), join: block(4, 1), helper: block(5, 2),
  file: op(26, words(1), field('sink.titan'), field('/src')),
  scope: op(27, words(2, 1, 1), field('update_1'), words(10)),
  other: op(27, words(3, 2, 1), field('adjust'), words(30)),
  lex: op(28, words(4, 2, 1, 12, 3)),
  first: location(5, 2, 0, 11), site: location(6, 4, 0, 13), inline: location(7, 3, 6, 31),
  last: location(8, 2, 0, 17), callbackLine: location(9, 3, 0, 31),
  offset: value(5, 4), zero: value(6, 0), phi: op(4, words(7, 4), bytes(i32)),
  begin: position(1), atEntry: debug(5), gep: op(17, words(8, 1, 5)),
  load: op(19, words(9, 8), bytes(i32), words(4)), branch: op(23, words(4, 2, 3)),
  positive: position(2), atCall: debug(7), call: op(21, words(10, 2, 2, 2, 3, 4)),
  plus: op(8, words(11, 9, 10)), jump: op(22, words(4)),
  negative: position(3), atSub: debug(6), extend: op(14, words(12, 3), bytes(i32)),
  minus: op(9, words(13, 9, 12)), jump2: op(22, words(4)),
  merge: position(4), atReturn: debug(8), store: op(20, words(8, 7, 4)), ret: op(24, words(7)),
  incoming: op(6, words(7, 2, 2, 11, 3, 13)),
  helperBody: position(5), helperLine: debug(9), helperRet: op(24, words(6)),
  blob: op(32, words(14), field(payload)), meta: op(35, words(15, 14), field('public_bytes'), bytes(0, 1), words(1)),
  fn: op(31, words(16, 1)), row: op(33, words(17, 2, 6, 16)), table: op(34, words(18, 2, 17, 17)),
  data: op(35, words(19, 18), field('rows'), bytes(0, 0), words(8)),
  accessor: op(1, words(3), field('fixture_types'), bytes(0, 0, ptr, 0), words(0)),
  readBlock: block(6, 3), readPosition: position(6), readReturn: op(24, words(15)),
};
const identity = concat(Buffer.from('TLE\x02'), words(17), Buffer.alloc(32, 0xa5));
function module(changes = {}, counts = words(3, 6, 19, 9)) {
  const code = Object.values({ ...commands, ...changes });
  return concat(Buffer.from('TLB\x01'), words(23 | (1 << 16)), field('fixture'), counts, words(code.length), ...code);
}
function frame(triple, layout, optimized, dump, stream, unit = Buffer.alloc(0)) {
  return field(concat(identity, field(triple), field('generic'), field(''), field(layout),
                      bytes(optimized, dump), field(stream), field(unit)));
}
function emit(input) {
  const result = execFileSync(worker, [], { input, maxBuffer: 8 << 20 });
  assert.equal(result.readUInt32LE(), result.length - 4);
  assert.deepEqual(result.subarray(4, 44), identity);
  const end = 49 + result.readUInt32LE(45);
  assert(end <= result.length);
  if (result[44] === 1) {
    assert.equal(end, result.length);
    return { error: result.toString('utf8', 49) };
  }
  assert.equal(result[44], 0);
  assert.equal(end + 4 + result.readUInt32LE(end), result.length);
  return { object: result.subarray(49, end), ir: result.toString('utf8', end + 4) };
}

const run = (command, args, input) => execFileSync(command, args, { input });
const stream = module();
for (const triple of [linux, wasm, 'arm64-apple-macosx14.0.0', 'x86_64-w64-windows-gnu']) {
  const layout = dataLayout(triple);
  for (const optimized of [0, 1]) {
    const id = `${triple}-O${optimized * 2}`;
    const result = emit(frame(triple, layout, optimized, 1, stream));
    assert.equal(result.error, undefined);
    assert.match(result.ir, /call i32 %\d+\(i8 signext %\d+, i1 zeroext (?:%\d+|true)\)/);
    assert.match(result.ir, /!DILexicalBlock/);
    const noPrint = emit(frame(triple, layout, optimized, 0, stream));
    assert.equal(noPrint.ir, '');
    assert.deepEqual(noPrint.object, result.object);
    const dwarf = run('llvm-dwarfdump', ['--debug-info', '--debug-line', '-'], result.object).toString();
    assert.match(dwarf, /DW_TAG_inlined_subroutine/);
    assert.match(dwarf, /sink\.titan/);
    assert(result.object.includes(payload));
    const section = triple.includes('-apple-') ? '__TEXT,__titanmeta' :
      triple.includes('-windows-') ? '.ttmeta' : '.titan.meta';
    assert(result.ir.includes(`section "${section}", align 1`));
    assert(result.object.includes(Buffer.from(section.split(',').at(-1))));
    const obj = join(root, `${id}.o`);
    writeFileSync(obj, result.object);
    const exe = join(root, id);
    if (triple === linux) {
      run('clang', ['-std=c11', '-O2', '-Wl,--gc-sections', 'spec/backend/llvm_check.c', obj, '-o', exe]);
      assert(!readFileSync(exe).includes(payload), 'compiler-only metadata retained in executable');
      run(exe, []);
    } else if (triple === wasm) {
      const driver = join(wasi, 'bin/clang');
      const caller = join(root, 'caller.o');
      run(driver, ['-std=c11', '-O2', '-c', 'spec/backend/llvm_check.c', '-o', caller]);
      run(driver, ['-nostdlib', '-Wl,--no-entry', '-Wl,--export=check', caller, obj, '-o', `${exe}.wasm`]);
      const linked = readFileSync(`${exe}.wasm`);
      assert(!linked.includes(payload), 'compiler-only metadata retained in Wasm');
      const { instance } = await WebAssembly.instantiate(linked);
      assert.equal(instance.exports.check(), 0);
    }
    console.log(`${id}: ${result.object.length} B, identical with/without IR, DWARF${[wasm, linux].includes(triple) ? ', executed' : ''}`);
  }
}

// One real TLE2 job links a typed, forward counter call and a reverse C
// entry around a pointer-only implementation built by the ordinary replay.
const rawCommands = [
  op(1, words(1), field('raw_counter'), bytes(0, 0, 0, 0), words(1), bytes(ptr, 0)),
  op(1, words(2), field('call_counter'), bytes(2, 0, 0, 0), words(1), bytes(ptr, 0)),
  param(1, 0), block(1, 1), position(1), op(21, words(0, 2, 0, 1, 1)), op(24, words(0)),
];
function addressJob(ordinal, asCall = false) {
  const body = [
    op(62, words(2, ordinal)), op(33, words(3, 1, 2)),
    op(35, words(4, 3), field('raw_descriptor'), bytes(0, 0), words(8)),
    ...rawCommands,
  ];
  if (asCall) body[body.length - 2] = op(21, words(0, 2, 2, 1, 1));
  return concat(Buffer.from('TLB\x01'), words(23 | (1 << 16)), field('counters'),
                words(2, 1, 4, 0, body.length), ...body);
}
const rawBody = addressJob(2);
const driver = join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim(), 'clang');
function clangUnit(width, direction = 3) {
  const expected = field(concat(bytes(1, 0, 0, 2, 3), words(width), bytes(1), words(0, 0)));
  return concat(field(driver), field('counters.ffi.h'), field('#include <adapter.h>\n'),
                words(2), field('-nostdinc'), field('-Ispec/backend'), words(2),
                bytes(0), field('next_count'), field('call_counter'), expected,
                bytes(direction), field('read_counter'), field('raw_counter'), expected);
}
for (const triple of [linux, wasm]) {
  const layout = dataLayout(triple);
  const result = emit(frame(triple, layout, 1, 1, rawBody, clangUnit(32)));
  assert.equal(result.error, undefined);
  assert.match(result.ir, /define .*@read_counter[(]/);
  assert.match(result.ir, /@raw_descriptor = .*constant \{ ptr \} \{ ptr @read_counter \}/);
  assert(!result.ir.includes('.titan.pending.'));
  for (const ordinal of [0, 1, 3])
    assert.match(emit(frame(triple, layout, 0, 0, addressJob(ordinal), clangUnit(32))).error, /C address ordinal/);
  assert.match(emit(frame(triple, layout, 0, 0, rawBody, clangUnit(32, 2))).error, /C address ordinal/);
  assert.match(emit(frame(triple, layout, 0, 0, rawBody)).error, /C address ordinal/);
  assert.match(emit(frame(triple, layout, 0, 0, addressJob(2, true), clangUnit(32))).error, /callee/);
  const object = join(root, `${triple}-counter.o`);
  writeFileSync(object, result.object);
  if (triple === linux) {
    const exe = join(root, 'counter');
    run(driver, ['-O2', 'spec/backend/adapter_counter.c', object, '-o', exe]);
    run(exe, []);
  } else {
    const exe = join(root, 'counter.wasm');
    run(join(wasi, 'bin/clang'), ['-nostdlib', '-Wl,--no-entry,--export=run_counter',
                                  'spec/backend/adapter_counter.c', object, '-o', exe]);
    const { instance } = await WebAssembly.instantiate(readFileSync(exe));
    assert.equal(instance.exports.run_counter(), 0);
  }
  const bad = emit(frame(triple, layout, 0, 0, rawBody, clangUnit(16)));
  assert.match(bad.error, /invalid C adapter signature/);
  console.log(`${triple}: typed adapter unit, mismatched signature rejection and shared state executed`);
}

const layout = dataLayout(linux);
const invalid = [
  ['opcode', module({ offset: op(255) }), /opcode/],
  ['hidden internal', module({ callback: op(1, words(2), field('adjust'), bytes(1, 16, i32, 0), words(0)) }), /function flags/],
  ['float sum on pointers', module({ plus: op(49, words(11, 1, 2)) }), /floating operands/],
  ['float minus on integer', module({ plus: op(53, words(11, 10)) }), /floating operand/],
  ['unsigned comparison width', module({ plus: op(57, words(11, 3, 10)) }), /equal-width integer/],
  ['unordered pointer compare', module({ plus: op(59, words(11, 9, 1)) }), /floating operands/],
  ['count', module({}, words(2, 5, 0xffffffff, 9)), /count/],
  ['parameter', module({ a: param(1, 4) }), /parameter/],
  ['repeated value', module({ b: param(1, 1) }), /parameter/],
  ['forward reference', module({ plus: op(8, words(11, 9, 13)) }), /binary operands/],
  ['bad call arity', module({ call: op(21, words(10, 2, 2, 1, 3)) }), /arity/],
  ['bad call type', module({ call: op(21, words(10, 2, 2, 2, 5, 4)) }), /type mismatch/],
  ['wrong owner', module({ jump: op(22, words(5)) }), /target/],
  ['bad alignment', module({ store: op(20, words(8, 7, 3)) }), /store/],
  ['snapshot size', module({ plus: op(36, words(11, 0, 8)) }), /snapshot/],
  ['missing snapshot source', module({ plus: op(39, words(1, 4, 8)) }), /snapshot source/],
  ['zero beyond budget', module({ plus: op(40, words(1, 0xffffffff)) }), /memory operation/],
  ['duplicate binding', module({ plus: op(41, words(1)) }), /binding cell/],
  ['float conversion width', module({ plus: op(42, words(11, 8)) }), /double/],
  ['float representation', module({ plus: op(43, words(11, 4)) }), /float bits/],
  ['unsigned cast of pointer', module({ plus: op(44, words(11, 1)) }), /unsigned integer/],
  ['integer from non-float', module({ plus: op(45, words(11, 4), bytes(5)) }), /floating conversion/],
  ['snapshot alignment', module({ plus: op(36, words(11, 128, 6)) }), /snapshot/],
  ['invalid global element', module({ selector: op(38, words(20, 19, 2)) }, words(3, 6, 20, 9)), /global array index/],
  ['constant not global', module({ selector: op(38, words(20, 18, 1)) }, words(3, 6, 20, 9)), /global array reference/],
  ['wrong metadata class', module({ atCall: debug(4) }), /location/],
  ['metadata origin', module({ inline: location(7, 3, 1, 31) }), /inline origin/],
  ['wrong PHI type', module({ incoming: op(6, words(7, 2, 2, 4, 3, 13)) }), /PHI input/],
  ['missing predecessor', module({ incoming: op(6, words(7, 1, 2, 11)) }), /PHINode/],
  ['heterogeneous data', module({ table: op(34, words(18, 2, 17, 16)) }), /heterogeneous/],
  ['invalid section', module({ meta: op(35, words(15, 14), field('public_bytes'), bytes(0, 1), words(4)) }), /metadata section/],
  ['truncated', stream.subarray(0, -1), /truncated/],
  ['trailing', concat(stream, bytes(0)), /trailing/],
  ['wrong dialect', concat(stream.subarray(0, 4), words(22), stream.subarray(8)), /dialect/],
];
for (const [name, data, pattern] of invalid) {
  const { error } = emit(frame(linux, layout, 0, 0, data));
  assert.match(error, pattern, `${name}: ${error}`);
}
assert.match(emit(frame(linux, 'e-p:32:32', 0, 0, stream)).error, /data layout/);
const good = frame(linux, layout, 0, 0, stream);
for (const input of [good.subarray(0, -1), concat(good, bytes(0)), words(0xffffffff),
                     frame(linux, layout, 0, 0, stream, words(0xffffffff))]) {
  const result = spawnSync(worker, [], { input });
  assert.equal(result.status, 2);
  assert.equal(result.stdout.length, 0);
}
const wasmLayout = dataLayout(wasm);
const wasmGood = emit(frame(wasm, wasmLayout, 0, 1, module({
  accessor: op(1, words(3), field('exported_entry'), bytes(0, 32, ptr, 0), words(0)),
  imp: op(1, words(4), field('host_marker'), bytes(2, 64, i32, 0), words(0)),
}, words(4, 6, 19, 9))));
assert.equal(wasmGood.error, undefined);
assert.match(wasmGood.ir, /"wasm-export-name"="exported_entry"/);
assert.match(wasmGood.ir, /"wasm-import-module"="env"/);
assert.match(wasmGood.ir, /"wasm-import-name"="host_marker"/);
const fakeWasm = 'x86_64-wasm-linux-gnu';
const wasmInvalid = [
  ['wasm export on linux', linux, layout, module({ accessor: op(1, words(3), field('fixture_types'), bytes(0, 32, ptr, 0), words(0)) })],
  ['wasm import on linux', linux, layout, module({ imp: op(1, words(4), field('host_marker'), bytes(2, 64, i32, 0), words(0)) }, words(4, 6, 19, 9))],
  ['wasm export on spoofed triple', fakeWasm, layout, module({ accessor: op(1, words(3), field('fixture_types'), bytes(0, 32, ptr, 0), words(0)) })],
  ['wasm import on spoofed triple', fakeWasm, layout, module({ imp: op(1, words(4), field('host_marker'), bytes(2, 64, i32, 0), words(0)) }, words(4, 6, 19, 9))],
  ['wasm export on internal', wasm, wasmLayout, module({ callback: op(1, words(2), field('adjust'), bytes(1, 32, i32, 0), words(0)) })],
  ['wasm export with hidden', wasm, wasmLayout, module({ accessor: op(1, words(3), field('fixture_types'), bytes(0, 48, ptr, 0), words(0)) })],
  ['wasm import on export', wasm, wasmLayout, module({ accessor: op(1, words(3), field('fixture_types'), bytes(0, 64, ptr, 0), words(0)) })],
];
for (const [name, triple, dl, data] of wasmInvalid) {
  const { error } = emit(frame(triple, dl, 0, 0, data));
  assert.match(error, /function flags/, `${name}: ${error}`);
}
console.log(`Rejected ${invalid.length + wasmInvalid.length} malformed command streams, a different layout and four broken transports`);
