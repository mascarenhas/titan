// Use the same per-lane progress format as the native Titan runner. Write
// the start before executing a case; an interrupted job has no pass receipt.
import { appendFileSync, chmodSync, cpSync, lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function makeDirsWritable(dir) {
  chmodSync(dir, (lstatSync(dir).mode & 0o7777) | 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      makeDirsWritable(join(dir, entry.name));
    }
  }
}

// Copy a potentially read-only installed SDK pack without following target
// symlinks back into the SDK, restoring owner write/search on copied dirs only.
export function copyPackDir(src, dest) {
  cpSync(src, dest, { recursive: true, dereference: true });
  if (lstatSync(dest).isDirectory()) makeDirsWritable(dest);
}

export async function runCases(log, cases) {
  writeFileSync(log, '');
  const report = text => {
    appendFileSync(log, `${text}\n`);
    console.log(text);
  };
  for (const [id, run] of cases) {
    report(`[ RUN      ] ${id}`);
    const start = performance.now();
    try {
      await run();
    } catch (error) {
      report(`[  FAILED  ] ${id}`);
      throw error;
    }
    report(`[       OK ] ${id} (${(performance.now() - start).toFixed(2)} ms)`);
  }
  report(`[  PASSED  ] ${cases.length} tests.`);
}
