// Virtual binary module fixture for browser titan.os process tests.
const encoder = new TextEncoder();

async function writeAll(stream, data) {
  const writer = stream.getWriter();
  try { await writer.write(data); }
  finally { writer.releaseLock(); }
}

export async function namedExport({ args, stdout }) {
  await writeAll(stdout, encoder.encode(`named:${args.join(',')}`));
  return 11;
}

export default async function ({ args, env, cwd, stdin, stdout, stderr, signal, onSignal }) {
  const cmd = args[1] || 'echo';
  if (cmd === 'echo') {
    const writer = stdout.getWriter();
    try {
      for await (const chunk of stdin) {
        await writer.write(chunk);
      }
    } finally {
      writer.releaseLock();
    }
    return 0;
  }
  if (cmd === 'inspect') {
    const lines = [
      `args:${args.join('|')}`,
      `env_child:${env.TITAN_CHILD_ENV ?? ''}`,
      `env_parent:${env.TITAN_PARENT_ENV ?? ''}`,
      `cwd:${cwd}`,
      'stderr_marker',
    ].join('\n') + '\n';
    await writeAll(stdout, encoder.encode(lines));
    await writeAll(stderr, encoder.encode('diag-from-inspect\n'));
    return 7;
  }
  if (cmd === 'exit-code') {
    return Number(args[2] || 0);
  }
  if (cmd === 'throw') {
    throw new Error('intentional guest failure');
  }
  if (cmd === 'merge') {
    const bigOut = encoder.encode('OUT:chunk-1\n' + 'o'.repeat(40000) + '\nOUT:chunk-2\n');
    const bigErr = encoder.encode('ERR:chunk-1\n' + 'e'.repeat(40000) + '\nERR:chunk-2\n');
    await Promise.all([writeAll(stdout, bigOut), writeAll(stderr, bigErr)]);
    return 0;
  }
  if (cmd === 'parent-io') {
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { merged.set(c, at); at += c.byteLength; }
    await writeAll(stdout, encoder.encode(`from-child-out:${new TextDecoder().decode(merged)}\n`));
    await writeAll(stderr, encoder.encode('from-child-err\n'));
    // Also exercise parent sink backpressure (> 64 KiB across chunks).
    if (args[2] === 'backpressure') {
      await writeAll(stdout, new Uint8Array(80000).fill(66));
    }
    return 0;
  }
  if (cmd === 'signal-trap' || cmd === 'signal-trap-unwind') {
    let caught = null;
    const done = new Promise(resolve => {
      onSignal((name, num) => {
        caught = `${name}:${num}`;
        resolve();
      });
    });
    await writeAll(stdout, encoder.encode('ready\n'));
    await done;
    await writeAll(stdout, encoder.encode(`caught:${caught}\n`));
    return 42;
  }
  if (cmd === 'signal-abort') {
    await writeAll(stdout, encoder.encode('ready\n'));
    await new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return 0;
  }
  if (cmd === 'spin-forever') {
    await writeAll(stdout, encoder.encode('spinning\n'));
    // Let the message flush onto the MessagePort before entering a tight CPU loop.
    await new Promise(resolve => setTimeout(resolve, 10));
    while (true) { /* Uncooperative CPU loop stopped by worker.terminate(). */ }
  }
  if (cmd === 'buffer-aliasing') {
    const writer = stdout.getWriter();
    try {
      // 1. Pooled small Node Buffer (or Uint8Array in browser).
      const small = typeof Buffer === 'function' ? Buffer.from('hi') : encoder.encode('hi');
      const smallLen = small.byteLength;
      await writer.write(small);
      if (small.byteLength !== smallLen) throw new Error('small buffer was detached');

      // 2. Subarray over sentinel-filled ArrayBuffer (0xAA before, 0x55 after).
      const backing = new Uint8Array(64);
      backing.fill(0xAA, 0, 16);
      const mid = encoder.encode('|SUBARRAY_SLICE_OK|');
      backing.set(mid, 16);
      backing.fill(0x55, 16 + mid.byteLength);
      const view = backing.subarray(16, 16 + mid.byteLength);
      await writer.write(view);
      if (backing.byteLength !== 64 || view.byteLength !== mid.byteLength) {
        throw new Error('subarray backing buffer was detached');
      }

      // 3. Dedicated Uint8Array must remain non-detached after transfer copy.
      const dedicated = encoder.encode('DEDICATED_OK');
      const dedicatedLen = dedicated.byteLength;
      await writer.write(dedicated);
      if (dedicated.byteLength !== dedicatedLen) throw new Error('dedicated buffer was detached');
    } finally {
      writer.releaseLock();
    }
    return 0;
  }
  if (cmd === 'credit-write') {
    const size = Number(args[2]);
    const writer = stdout.getWriter();
    try {
      // Zero-length write completes immediately and consumes zero credit.
      await writer.write(new Uint8Array(0));
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) buf[i] = i & 0xff;
      if (size === 65537) {
        let settled = false;
        const pending = writer.write(buf).then(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 40));
        const note = settled ? 'zero-ok|did-not-pause\n' : 'zero-ok|paused\n';
        await writeAll(stderr, encoder.encode(note));
        await pending;
      } else {
        await writer.write(buf);
      }
    } finally {
      writer.releaseLock();
    }
    return 0;
  }
  if (cmd === 'credit-frames') {
    const total = Number(args[2]);
    const writer = stdout.getWriter();
    const one = new Uint8Array([97]);
    try {
      for (let i = 0; i < total; i++) {
        if (i === 256) {
          let settled = false;
          const p = writer.write(one).then(() => { settled = true; });
          await new Promise(resolve => setTimeout(resolve, 40));
          await writeAll(stderr, encoder.encode(`frame-paused:${settled ? -1 : i}\n`));
          await p;
        } else {
          await writer.write(one);
        }
      }
    } finally {
      writer.releaseLock();
    }
    return 0;
  }
  if (cmd === 'big-writer') {
    const writer = stdout.getWriter();
    const huge = new Uint8Array(100 * 1024 * 1024);
    try {
      await writer.write(huge);
      await writeAll(stderr, encoder.encode('no-error'));
      return 1;
    } catch (err) {
      await writeAll(stderr, encoder.encode(`caught:${err?.code || err?.message}`));
      return 0;
    } finally {
      writer.releaseLock();
    }
  }
  if (cmd === 'early-stdin-cancel') {
    const reader = stdin.getReader();
    await reader.cancel();
    return 0;
  }
  if (cmd === 'locked-writer-return') {
    const writer = stdout.getWriter();
    await writer.write(encoder.encode('locked-ok'));
    // Deliberately leave writer locked without releaseLock() or close().
    return 0;
  }
  if (cmd === 'locked-writer-full-throw') {
    const writer = stdout.getWriter();
    // Fill the full 64 KiB window, then start an unawaited blocking write and throw.
    await writer.write(new Uint8Array(65536).fill(88));
    writer.write(new Uint8Array(65536).fill(89)); // deliberately unawaited & locked
    throw new Error('throw with locked full writer');
  }
  throw new Error(`unknown fixture command ${cmd}`);
}
