// node scripts/provider_support.mjs PACK NEW_DIRECTORY titan.peg=liblpeglabel.a [titan.uv=libuv.a ...]
// Physical member order, not the original basename, defines the plan. Two
// dependency archives can both contain `util.o` without shadowing each other.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const owners = ['titan.peg', 'titan.uv', 'titan.http', 'titan.sqlite3', 'titan.ssl'];
const limit = 512 * 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest();

function* members(file, archiver, remaining) {
  const size = statSync(file).size;
  if (!size || size > limit) throw new Error(`invalid support file extent: ${file}`);
  const bytes = readFileSync(file);
  if (bytes.subarray(0, 8).toString() !== '!<arch>\n') {
    if (!/\.(?:o|obj)$/.test(file)) throw new Error(`expected regular support archive or object: ${file}`);
    yield bytes;
    return;
  }
  // LLVM handles GNU, BSD and COFF names and skips linker index members.
  // O prints each payload offset; never extract into a shared name space.
  const listing = execFileSync(archiver, ['tvO', resolve(file)], { encoding: 'utf8', maxBuffer: 16 << 20 });
  let end = 8;
  for (const line of listing.trimEnd().split(/\r?\n/)) {
    const item = /^[rwx-]{9}\s+\d+\/\d+\s+(\d+)\s+.+\s+0x([0-9a-f]+)$/i.exec(line);
    if (!item) throw new Error(`invalid LLVM member inventory: ${file}`);
    const count = Number(item[1]), start = Number.parseInt(item[2], 16);
    if (!count || count > remaining || start < end || count > bytes.length - start) {
      throw new Error(`invalid support member extent: ${file}`);
    }
    end = start + count;
    remaining -= count;
    yield bytes.subarray(start, end);
  }
}

// Returns exactly the files to mount together for --provider-support. The
// compiler checks each digest and physical object before any link operation.
export function providerSupport(pack, groups, archiver = 'llvm-ar') {
  const manifest = readFileSync(join(pack, 'target.tpk'));
  if (manifest.length < 68 || manifest.toString('latin1', 0, 4) !== 'TPK\x01') throw new Error('invalid target pack');
  const files = new Map();
  const rows = [];
  let previous = 0, remaining = limit;
  for (const { owner, file } of groups) {
    const code = owners.indexOf(owner) + 1;
    if (!code || code < previous) throw new Error(`invalid or unordered support owner: ${owner}`);
    previous = code;
    for (const bytes of members(file, archiver, remaining)) {
      if (files.size >= 65535 || bytes.length > remaining) throw new Error('support inventory limit exceeded');
      remaining -= bytes.length;
      const magic = bytes.toString('latin1', 0, 8);
      if (magic === '!<arch>\n' || magic === '!<thin>\n') throw new Error('nested or thin support archive');
      files.set(`support.${owner}.${files.size + 1}.o`, bytes);
      rows.push(Buffer.from([code]), hash(bytes));
    }
  }
  if (!files.size) throw new Error('empty support inventory');
  const count = Buffer.alloc(4);
  count.writeUInt32LE(files.size);
  const payload = Buffer.concat([Buffer.from('TPS\x01'), manifest.subarray(36, 68), count, ...rows]);
  files.set('provider.tps', Buffer.concat([payload, hash(payload)]));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , pack, directory, ...inputs] = process.argv;
  if (!inputs.length) throw new Error('usage: provider_support.mjs PACK NEW_DIRECTORY OWNER=FILE ...');
  const groups = inputs.map(input => {
    const equal = input.indexOf('=');
    if (equal <= 0 || equal === input.length - 1) throw new Error('expected OWNER=FILE');
    return { owner: input.slice(0, equal), file: input.slice(equal + 1) };
  });
  const files = providerSupport(pack, groups, process.env.TITAN_AR);
  mkdirSync(directory);
  for (const [name, data] of files) writeFileSync(join(directory, name), data, { flag: 'wx' });
  console.log(join(directory, 'provider.tps'));
}
