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
  if (cmd === 'close-out-then-read') {
    // OS-2: close stdout explicitly while staying alive waiting on stdin, then write stderr.
    const w = stdout.getWriter();
    await w.write(encoder.encode('header-before-eof'));
    await w.close();
    w.releaseLock();
    const chunks = [];
    for await (const c of stdin) chunks.push(c);
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { merged.set(c, at); at += c.byteLength; }
    await writeAll(stderr, encoder.encode(`reply:${new TextDecoder().decode(merged)}`));
    return 0;
  }
  if (cmd === 'close-merged-ends') {
    // OS-2: close stdout first (must NOT send premature EOF), write stderr, close stderr, then read stdin.
    const wo = stdout.getWriter();
    await wo.write(encoder.encode('part1:'));
    await wo.close();
    wo.releaseLock();
    const we = stderr.getWriter();
    await we.write(encoder.encode('part2'));
    await we.close();
    we.releaseLock();
    const reader = stdin.getReader();
    const first = await reader.read();
    reader.releaseLock();
    return first.done ? 2 : 0;
  }
  if (cmd === 'abort-stderr-then-read') {
    // OS-2: abort stderr while staying alive waiting on stdin.
    await stderr.abort('done');
    const reader = stdin.getReader();
    const first = await reader.read();
    reader.releaseLock();
    return first.done ? 3 : 0;
  }
  if (cmd === 'held-parent-exit') {
    // OS-4: write to parent stdout then exit immediately with code 7 while parent sink is held.
    await writeAll(stdout, encoder.encode('held-chunk\n'));
    return 7;
  }
  if (cmd === 'read-one-chunk') {
    // OS-5: read exactly one chunk from inherited stdin and exit immediately.
    const reader = stdin.getReader();
    const first = await reader.read();
    reader.releaseLock();
    await writeAll(stdout, first.done ? encoder.encode('EMPTY') : first.value);
    return 0;
  }
  if (cmd === 'read-until-kill') {
    // OS-5: repeatedly pull from stdin (e.g. empty-chunk or pending source).
    const reader = stdin.getReader();
    try {
      while (true) {
        const r = await reader.read();
        if (r.done) break;
      }
    } finally {
      reader.releaseLock();
    }
    return 0;
  }
  if (cmd === 'return-value') {
    // OS-7: test exact exit code values and invalid returns.
    const kind = args[2];
    if (kind === 'large') return 4294967296;
    if (kind === 'neg') return -7;
    if (kind === 'frac') return 1.5;
    if (kind === 'nan') return Number.NaN;
    if (kind === 'inf') return Number.POSITIVE_INFINITY;
    if (kind === 'str') return '0';
    return 0;
  }
  if (cmd === 'signal-removed-handler') {
    // OS-7: register onSignal, remove it, then wait for abort and return undefined.
    const off = onSignal(() => {});
    off();
    await writeAll(stdout, encoder.encode('ready\n'));
    await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return undefined;
  }
  if (cmd === 'signal-unrelated-throw') {
    // OS-7: receive signal, then throw an unrelated error (must be ExitStatus(1, nil, 0)).
    await writeAll(stdout, encoder.encode('ready\n'));
    await new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('unrelated-cleanup-failure');
  }
  if (cmd === 'bom-and-env') {
    // OS-8 & OS-9: verify BOM preservation, distinct keys, unoverridden/setenv/unsetenv, and cwd.
    const bomKey = '\uFEFFBOM_K';
    const lines = [
      `arg2_codes:${[...(args[2] || '')].map(c => c.codePointAt(0)).join(',')}`,
      `plain_k:${env.BOM_K ?? '<nil>'}`,
      `bom_k:${env[bomKey] ?? '<nil>'}`,
      `from_create:${env.FROM_CREATE ?? '<nil>'}`,
      `from_setenv:${env.FROM_SETENV ?? '<nil>'}`,
      `to_unset:${env.TO_UNSET ?? '<nil>'}`,
      `to_override:${env.TO_OVERRIDE ?? '<nil>'}`,
      `cwd:${cwd}`,
    ].join('\n') + '\n';
    await writeAll(stdout, encoder.encode(lines));
    return 0;
  }
  if (cmd === 'abort-merged-blocked') {
    // OS-2: fill merged 64 KiB window with an 80 KiB stdout write, abort stdout
    // BEFORE parent drains (must settle immediately without sending the 14,464 B
    // suffix), wait for stdin 'go', then write 'sibling-ok' on stderr and close it.
    const wo = stdout.getWriter();
    const writePromise = wo.write(new Uint8Array(80000).fill(65));
    let writeRejected = false;
    writePromise.catch(() => { writeRejected = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    await wo.abort('merged-stop');
    wo.releaseLock();
    if (!writeRejected) throw new Error('aborted merged write did not reject');
    const reader = stdin.getReader();
    const first = await reader.read();
    reader.releaseLock();
    if (first.done) throw new Error('expected stdin handshake after abort');
    const we = stderr.getWriter();
    await we.write(encoder.encode('sibling-ok'));
    await we.close();
    we.releaseLock();
    return 0;
  }
  if (cmd === 'held-parent-kill') {
    // OS-4: write to inherited stdout (sink held by embedder), then stay alive waiting on stdin.
    await writeAll(stdout, encoder.encode('held-before-kill\n'));
    const reader = stdin.getReader();
    try { await reader.read(); } finally { reader.releaseLock(); }
    return 0;
  }
  if (cmd === 'parent-detach-write') {
    // OS-13: write 65,537 B to BOTH inherited stdout and inherited stderr while
    // embedder sinks transfer/detach each delivered Uint8Array buffer.
    await Promise.all([
      writeAll(stdout, new Uint8Array(65537).fill(83)),
      writeAll(stderr, new Uint8Array(65537).fill(69)),
    ]);
    return 0;
  }
  throw new Error(`unknown fixture command ${cmd}`);
}
