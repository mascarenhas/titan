// Usage: node scripts/tee_log.mjs LOG_PATH
// Copies stdin to LOG_PATH and stdout using libuv-backed streams so writes
// never fail with EAGAIN when stdout shares an O_NONBLOCK pipe (e.g. CI logs).
import { createWriteStream } from 'node:fs';

const logPath = process.argv[2];
if (!logPath) {
  process.stderr.write('usage: tee_log.mjs LOG_PATH\n');
  process.exit(2);
}

const log = createWriteStream(logPath);
let failed = false;
let logClosed = false;
let stdoutFlushed = false;

const finish = () => {
  if (failed) process.exit(1);
  if (logClosed && stdoutFlushed) process.exit(0);
};
const fail = err => {
  if (failed) return;
  failed = true;
  process.stderr.write(`tee_log: ${err && err.message ? err.message : err}\n`);
  log.destroy();
  process.exit(1);
};

log.on('error', fail);
process.stdout.on('error', fail);
process.stdin.on('error', fail);
log.on('finish', () => {
  logClosed = true;
  finish();
});

process.stdin.pipe(log);
process.stdin.pipe(process.stdout, { end: false });
process.stdin.on('end', () => {
  process.stdout.write('', () => {
    stdoutFlushed = true;
    finish();
  });
});
