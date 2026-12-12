import {mkdir} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const sourcePath = join(dirname(fileURLToPath(import.meta.url)), 'nss_trust.c');

function splitCommand(spec) {
  const words = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < spec.length) {
        current += spec[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

export async function chromiumTrust(home, ca) {
  if (process.platform !== 'linux') return false;
  const ccWords = splitCommand(process.env.CC || 'cc');
  if (ccWords.length === 0) {
    throw new Error('Linux Chromium verified HTTPS requires a C compiler (CC)');
  }
  const [ccBin, ...ccArgs] = ccWords;
  const db = join(home, '.pki', 'nssdb');
  await mkdir(db, {recursive: true});
  const helper = join(home, '.pki', 'nss_trust');
  const compiled = spawnSync(ccBin, [...ccArgs, '-O2', '-Wall', '-Wextra', sourcePath, '-o', helper, '-ldl'],
    {encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL'});
  if (compiled.error || compiled.status !== 0) {
    throw new Error('Linux Chromium verified HTTPS failed to build nss_trust.c with ' + ccWords.join(' ') + ': '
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
