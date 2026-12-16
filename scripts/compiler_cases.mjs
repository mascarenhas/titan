// Use the same per-lane progress format as the native Titan runner. Write
// the start before executing a case; an interrupted job has no pass receipt.
import { appendFileSync, writeFileSync } from 'node:fs';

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
