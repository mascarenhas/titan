import {mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const sourcePath = join(dirname(fileURLToPath(import.meta.url)), 'nss_trust.c');

export async function chromiumTrust(home, ca) {
  if (process.platform !== 'linux') return false;
  const cc = process.env.CC || 'cc';
  const db = join(home, '.pki', 'nssdb');
  await mkdir(db, {recursive: true});
  const helper = join(home, '.pki', 'nss_trust');
  const compiled = spawnSync(cc, ['-O2', '-Wall', '-Wextra', sourcePath, '-o', helper, '-ldl'],
    {encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL'});
  if (compiled.error || compiled.status !== 0) {
    throw new Error('Linux Chromium verified HTTPS failed to build nss_trust.c with ' + cc + ': '
      + (compiled.stderr || compiled.error));
  }
  for (const args of [[db, ca], [db]]) {
    const result = spawnSync(helper, args,
      {encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL'});
    if (result.error || result.status !== 0) {
      throw new Error('isolated Chromium NSS setup failed: ' + (result.stderr || result.error));
    }
  }
  return true;
}
