// Progress of an SDK build. The build blocks its thread, in child processes and
// in the Wasm compiler, so a worker thread draws the terminal. A log gets one
// line per step and per compiled module instead.
import {writeSync} from 'node:fs';
import {isMainThread, parentPort, Worker, workerData} from 'node:worker_threads';

const seconds = ms => {
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.floor(s % 60)).padStart(2, '0')}s`;
};
const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

const pause = new Int32Array(new SharedArrayBuffer(4));

function write(text) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) {
    let written = 0;
    try { written = writeSync(2, bytes, at); }
    catch (error) {
      if (error.code !== 'EAGAIN') return; // Progress never fails a build.
      Atomics.wait(pause, 0, 0, 10);
      continue;
    }
    if (written === 0) return;
    at += written;
  }
}

// What `titanc` prints as plain progress. Anything else is a diagnostic.
const phase = /^(\S+) \.{3,} (?:(checking|lowering|compiling|linking|optimizing)|done (\d+\.\ds|\d+m\d\ds|\d+h\d\dm))$/;
const summary = /^Finished in (?:\d+\.\ds|\d+m\d\ds|\d+h\d\dm)(?:: .*)?$/;

let progress, watching = false;

// Ask here: a terminal stream in the worker would change the descriptor that
// this thread and its children write to.
const columns = () => process.stderr.getWindowSize()[0] || 80;

// Like titanc: a terminal of our own, not one shared with other make jobs.
function live() {
  const {TERM, MAKEFLAGS = ''} = process.env;
  return process.stderr.isTTY === true && TERM !== 'dumb' && !/jobserver-(?:auth|fds)/.test(MAKEFLAGS);
}

/** Report the steps of this process. Without this call, the others print nothing. */
export function startProgress(label) {
  finishProgress(true);
  progress = {label, started: Date.now(), rest: ''};
  if (live()) {
    const {LC_ALL, LC_CTYPE, LANG} = process.env;
    const unicode = process.platform !== 'win32' && /utf-?8/i.test(LC_ALL || LC_CTYPE || LANG || '');
    progress.done = new Int32Array(new SharedArrayBuffer(4));
    progress.worker = new Worker(new URL(import.meta.url), {workerData: {progress: progress.done, unicode, label}});
    progress.worker.unref();
    progress.worker.on('error', () => { if (progress) progress.worker = undefined; });
  }
  if (!watching) process.once('exit', code => finishProgress(code === 0));
  watching = true;
}

/** Finish the current step and begin another, which may compile `total` modules. */
export function step(name, total) {
  if (!progress) return;
  if (progress.worker) progress.worker.postMessage({step: name, total, columns: columns()});
  else write(`[${clock(Date.now() - progress.started)}] ${progress.label}: ${name}${total ? ` (${total} modules)` : ''}\n`);
}

// This does not go through the renderer, which may have died. The renderer draws
// its line again below it.
function diagnostic(bytes) {
  write(progress.worker ? Buffer.concat([Buffer.from('\r\x1b[K'), bytes]) : bytes);
}

/** Print a line, above the current step if there is one. */
export function note(text) {
  if (progress?.worker) diagnostic(Buffer.from(text + '\n'));
  else console.log(text);
}

/** Show stderr of a compiler that writes plain progress. Call without bytes at its end. */
export function compilerOutput(bytes) {
  if (!progress) return void (bytes && process.stderr.write(bytes));
  // Latin-1 keeps every byte, also of a character that two writes share.
  const lines = (progress.rest + (bytes ? Buffer.from(bytes).toString('latin1') : progress.rest && '\n')).split('\n');
  progress.rest = lines.pop();
  for (const line of lines) {
    const [, module, state, took] = phase.exec(line) || [];
    if (!module) {
      if (!summary.test(line)) diagnostic(Buffer.from(line + '\n', 'latin1'));
      continue;
    }
    const name = Buffer.from(module, 'latin1').toString();
    if (state === 'linking') progress.linked = name;
    if (progress.worker) progress.worker.postMessage({name, state, compiled: took && name !== progress.linked});
    else if (took) write(`        ${name} ${took}\n`);
  }
}

/** Leave the terminal clean. The build may have failed. */
export function finishProgress(succeeded) {
  if (!progress) return;
  compilerOutput();
  const {worker, done, label, started} = progress;
  progress = undefined;
  if (!worker) return write(`[${clock(Date.now() - started)}] ${label}: ${succeeded ? 'done' : 'failed'}\n`);
  worker.postMessage({finish: true, succeeded});
  Atomics.wait(done, 0, 0, 2000);
}

function render({progress: done, unicode, label}) {
  const spinner = unicode ? '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏' : '-\\|/';
  const [ok, failed] = unicode ? ['✓', '✗'] : ['ok', 'FAILED'];
  const started = Date.now();
  let frame = 0, width = 80, current;
  // One line, with the cursor after it: an interrupted build needs no cleanup.
  const draw = () => {
    if (!current) return;
    const count = current.total ? ` [${current.count}/${current.total}]` : '';
    const text = `  ${spinner[frame++ % spinner.length]} ${label}: ${current.name}${count}${current.active}  ${clock(Date.now() - started)}`;
    write(`\r\x1b[K${text.slice(0, Math.max(1, width - 1))}`);
  };
  const close = succeeded => {
    if (!current) return;
    const modules = current.total ? ` (${current.count} modules)` : '';
    write(`\r\x1b[K  ${succeeded ? ok : failed} ${label}: ${current.name}${modules}  ${seconds(Date.now() - current.started)}\n`);
    current = undefined;
  };
  setInterval(draw, 100);
  parentPort.on('message', message => {
    if (message.step) {
      close(true);
      width = message.columns;
      current = {name: message.step, total: message.total, count: 0, active: '', started: Date.now()};
    } else if (message.name) {
      if (current) {
        if (message.compiled) ++current.count;
        current.active = !message.state ? '' : ` ${message.name} ${message.state}`;
      }
    } else if (message.finish) {
      close(message.succeeded);
      Atomics.store(done, 0, 1);
      Atomics.notify(done, 0);
      return process.exit();
    }
    draw();
  });
}

if (!isMainThread && workerData?.progress) render(workerData);
