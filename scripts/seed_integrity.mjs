// Trusted runner code, outside the seed. No imports from the bundle are
// allowed until the full external manifest and every file have been checked.
import {createHash} from 'node:crypto';
import {closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, writeFileSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';

function requireSeed(ok, detail) {
  if (!ok) throw new Error(`seed integrity: ${detail}; restore the verified seed or run make bootstrap-full`);
}

function inventory(root) {
  const files = [], seen = new Set();
  function walk(directory, prefix) {
    const children = readdirSync(directory);
    requireSeed(children.length, `empty seed directory ${prefix}`);
    for (const name of children) {
      const path = prefix + name;
      requireSeed(/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(name) && !name.endsWith('.') &&
        path.length <= 1024 && !seen.has(path.toLowerCase()), `invalid asset name ${path}`);
      seen.add(path.toLowerCase());
      const full = join(directory, name);
      const info = lstatSync(full);
      if (info.isDirectory()) walk(full, path + '/');
      else {
        requireSeed(info.isFile() && info.nlink === 1, `not an ordinary asset: ${path}`);
        requireSeed(files.length < 65535, 'too many assets');
        files.push(path);
      }
    }
  }
  walk(root, '');
  return files.sort(); // Portable names above are ASCII and sort by byte.
}

const header = {format: 1, compiler: '0.7.3', abi: 3, protocols: ['TPK1', 'TCQ6', 'TLE2', 'TLK2']};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Write the manifest of a new bundle, check it, and return its digest. */
export function createSeedManifest(bundleDir, manifestPath) {
  const files = inventory(resolve(bundleDir)).map(name => {
    const bytes = readFileSync(join(bundleDir, name));
    return {name, bytes: bytes.length, sha256: digest(bytes)};
  });
  const manifest = JSON.stringify({...header, files}) + '\n';
  writeFileSync(manifestPath, manifest);
  const lock = digest(manifest);
  verifySeed(bundleDir, manifestPath, lock);
  return lock;
}

// The lock comes from the reviewed release, never from inside bundleDir.
export function verifySeed(bundleDir, manifestPath, expectedDigest) {
  const root = resolve(bundleDir);
  requireSeed(lstatSync(root).isDirectory(), 'invalid bundle root');
  const info = lstatSync(manifestPath);
  requireSeed(info.isFile() && info.nlink === 1, 'invalid manifest file');
  const rel = relative(realpathSync(root), realpathSync(manifestPath));
  requireSeed(isAbsolute(rel) || rel.startsWith('..' + sep), 'manifest inside bundle');
  const bytes = readFileSync(manifestPath);
  requireSeed(digest(bytes) === expectedDigest, 'manifest digest mismatch');
  const manifest = JSON.parse(bytes.toString('utf8'));
  requireSeed(Array.isArray(manifest?.files) && manifest.files.length <= 65535 &&
    bytes.equals(Buffer.from(JSON.stringify({...header, files: manifest.files}) + '\n')), 'format, compiler or protocol mismatch');
  const names = inventory(root);
  requireSeed(names.length === manifest.files.length, 'missing or unexpected asset');
  const required = new Set(['compiler.mjs', 'compiler.wasm', 'compiler.wasm.trace.gz']);
  const buffer = Buffer.allocUnsafe(65536);
  for (const [index, name] of names.entries()) {
    const row = manifest.files[index];
    requireSeed(row?.name === name && Object.keys(row).join(',') === 'name,bytes,sha256', `inventory mismatch at ${name}`);
    const hash = createHash('sha256');
    const fd = openSync(join(root, name), 'r');
    let size = 0;
    try {
      for (;;) {
        const n = readSync(fd, buffer, 0, buffer.length, null);
        if (!n) break;
        size += n;
        hash.update(buffer.subarray(0, n));
      }
    } finally { closeSync(fd); }
    requireSeed(size === row.bytes && (!required.has(name) || size > 0), `wrong length: ${name}`);
    requireSeed(hash.digest('hex') === row.sha256, `wrong digest: ${name}`);
    required.delete(name);
  }
  requireSeed(required.size === 0, `missing required seed: ${[...required].join(', ')}`);
  return manifest;
}

export async function importSeed(bundleDir, manifestPath, expectedDigest) {
  const root = resolve(bundleDir);
  verifySeed(root, manifestPath, expectedDigest);
  requireSeed(typeof WebAssembly.promising === 'function' && typeof WebAssembly.Suspending === 'function',
    'WebAssembly JSPI is required');
  // Reusing a staging pathname for a different verified release must not
  // return the previous release's ESM namespace from the Node module cache.
  const url = pathToFileURL(join(root, 'compiler.mjs'));
  url.searchParams.set('seed', expectedDigest);
  return import(url.href);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, bundleDir, manifestPath, expectedDigest, ...extra] = process.argv.slice(2);
  if (command !== 'verify' || !bundleDir || !manifestPath || !expectedDigest || extra.length) {
    console.error('usage: node scripts/seed_integrity.mjs verify BUNDLE_DIR MANIFEST_PATH EXPECTED_SHA256');
    process.exit(2);
  }
  verifySeed(bundleDir, manifestPath, expectedDigest);
}
