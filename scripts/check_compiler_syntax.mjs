// node scripts/check_compiler_syntax.mjs OUTPUT_DIR [SOURCE_ROOT]
// Parse physical files individually, including both target variants and folder
// contributors. Neither compiler host needs a filesystem service for the input.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const [output, source = 'src/titan-compiler'] = process.argv.slice(2);
assert(output && process.env.TITAN_S0_PREFIX, 'pass an output directory and set TITAN_S0_PREFIX');
const paths = readdirSync(source, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.titan'))
  .map(entry => join(entry.parentPath, entry.name).split(sep).join('/')).sort();
assert(paths.length > 0, 'no compiler sources');
const expected = execFileSync(join(process.env.TITAN_S0_PREFIX, 'bin', 'lua'),
  ['-E', 'scripts/compiler_syntax_oracle.lua'], { input: paths.join('\n') + '\n', encoding: 'utf8', maxBuffer: 8 << 20 })
  .replaceAll('\r\n', '\n').trimEnd().split('\n');
const frames = [];
let size = 0;
for (const path of paths) {
  const bytes = readFileSync(path);
  size += bytes.length;
  for (const part of [Buffer.from(path), bytes]) {
    const count = Buffer.alloc(4);
    count.writeUInt32LE(part.length);
    frames.push(count, part);
  }
}
const input = Buffer.concat(frames);
const fixture = 'compiler_tests.self_parse';
for (const host of ['native', 'browser']) {
  const out = resolve(output, host);
  const args = ['-q', '-t', 'src;spec/compiler/titan', ...(host === 'browser' ? ['-T', 'browser'] : [])];
  const image = join(out, host === 'browser' ? 'self-parse.mjs' : 'self-parse');
  execFileSync('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.syntax', 'titan-compiler.parser', fixture], { stdio: 'inherit' });
  execFileSync('titanc', [...args, '--incremental', '-j4', '-o', out, '--exe', image, fixture], { stdio: 'inherit' });
  let report;
  if (host === 'native') {
    report = execFileSync(image, [], { input, encoding: 'utf8', maxBuffer: 8 << 20 });
  } else {
    const factory = await import(pathToFileURL(image));
    let sent = false;
    const chunks = [];
    const app = factory.default({ ...await factory.compile(), requireTrace: true,
      stdin() { if (sent) return null; sent = true; return input; },
      stdout(bytes) { chunks.push(Buffer.from(bytes)); }, stderr(bytes) { process.stderr.write(bytes); },
    });
    try {
      const run = await app.run([]);
      assert.equal(run.kind, 'returned');
      assert.equal(run.status, 0);
      report = Buffer.concat(chunks).toString();
    } finally { await app.dispose(); }
  }
  const rows = report.replaceAll('\r\n', '\n').trimEnd().split('\n');
  let file;
  for (let i = 0; i < expected.length; ++i) {
    if (!expected[i].includes('\t')) file = expected[i];
    assert.equal(rows[i], expected[i], `${host} declaration mismatch in ${file} at row ${i + 1}`);
  }
  assert.equal(rows.length, expected.length, `extra ${host} parser output`);
  console.log(`${host}: ${paths.length} sources (${size} bytes), ${expected.length - paths.length} written declarations and initializers match S0`);
}
