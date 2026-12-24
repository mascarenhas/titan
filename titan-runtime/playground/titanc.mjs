// Browser- and Node-portable ABI 3 playground compiler adapter.
// Instantiates the compiled Titan playground runner (`titanc.wasm` via
// `titanc.runner.mjs`), streams `<I4>`-framed binary RPC requests over stdin/stdout,
// optionally loads the trusted pure-Lua `.d.ts` bundle (`dts-bundle.lua`),
// and converts between the editor's 0-based UTF-16 offsets and the compiler's
// UTF-8 byte positions. Zero Node-only imports.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function u32le(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function toBytes(part) {
  if (typeof part === 'string') return encoder.encode(part);
  if (part instanceof Uint8Array) return part;
  throw new TypeError('wire frame part must be a string or Uint8Array');
}

function encodeFrame(parts) {
  const chunks = parts.map(toBytes);
  let size = 4;
  for (const chunk of chunks) size += 4 + chunk.length;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, chunks.length, true);
  let at = 4;
  for (const chunk of chunks) {
    dv.setUint32(at, chunk.length, true);
    out.set(chunk, at + 4);
    at += 4 + chunk.length;
  }
  return out;
}

function decodeFrame(buf) {
  if (buf.length < 4) throw new Error('truncated wire reply');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(0, true);
  const parts = [];
  let at = 4;
  for (let i = 0; i < count; i++) {
    if (at + 4 > buf.length) throw new Error('truncated wire reply part');
    const len = dv.getUint32(at, true);
    at += 4;
    if (at + len > buf.length) throw new Error('truncated wire reply payload');
    parts.push(buf.subarray(at, at + len));
    at += len;
  }
  if (at !== buf.length) throw new Error('trailing bytes in wire reply');
  return parts;
}

function concatBytes(a, b) {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// Offsets of one file's text in both encodings.
class Text {
  constructor(text) {
    this.text = text;
    this.bytes = encoder.encode(text);
  }
  byteOffset(offset) {
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > this.text.length) {
      throw new RangeError(`invalid UTF-16 offset ${offset}`);
    }
    return encoder.encode(this.text.slice(0, offset)).length;
  }
  utf16Offset(byteOffset) {
    return decoder.decode(this.bytes.subarray(0, byteOffset)).length;
  }
  // A 1-based line and byte column.
  lineOffset(line, column) {
    let start = 0;
    for (let current = 1; current < line; current++) {
      const newline = this.bytes.indexOf(10, start);
      if (newline < 0) return null;
      start = newline + 1;
    }
    return this.utf16Offset(start + column - 1);
  }
}

function fileArguments(texts) {
  const parts = [];
  for (const [path, text] of texts) parts.push(path, text.bytes);
  return parts;
}

function canonicalLock(lock) {
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) {
    throw new TypeError('a provider lock must be an object');
  }
  const fields = Object.keys(lock).sort().map((key) => {
    if (typeof lock[key] !== 'string') throw new TypeError(`provider lock field ${key} must be a string`);
    return `${JSON.stringify(key)}:${JSON.stringify(lock[key])}`;
  });
  return `{${fields.join(',')}}`;
}

function checkStringOrBytes(value, message) {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new TypeError(message);
}

/**
 * Open a persistent ABI 3 playground compiler session.
 *
 * Options:
 * - `wasm`: `Uint8Array` or `WebAssembly.Module` of the compiled `titanc.wasm` runner
 * - `runner`: optional default export `create` from `titanc.runner.mjs` (defaults to dynamic import `./titanc.runner.mjs`)
 * - `targetPack`: `Uint8Array` of the browser `target.tpk`
 * - `catalog`: `Uint8Array` of `stdlib_catalog.bin` (`TPG\1`)
 * - `sdkSha256`: 64-char lowercase hex SHA-256 of raw `titan.a`
 * - `absentModules`: optional string or `Uint8Array` of newline-separated absent stdlib module names
 * - `dtsBundle`: optional string or `Uint8Array` of `dts-bundle.lua` for virtual `.d.ts` projects
 * - `providers`: optional array of `{ lock, catalog }` extra provider packages
 */
export async function openCompiler(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('openCompiler requires an options object');
  }
  const {
    wasm,
    runner,
    targetPack,
    catalog,
    sdkSha256,
    absentModules = '',
    dtsBundle,
    providers = [],
  } = options;
  if ('requireTrace' in options) {
    throw new TypeError('openCompiler does not support requireTrace (compiler bundle does not ship a trace table)');
  }

  if (!(wasm instanceof Uint8Array) && !(wasm instanceof WebAssembly.Module)) {
    throw new TypeError('openCompiler requires wasm bytes or a WebAssembly.Module');
  }
  if (!(targetPack instanceof Uint8Array)) {
    throw new TypeError('openCompiler requires targetPack bytes');
  }
  if (!(catalog instanceof Uint8Array)) {
    throw new TypeError('openCompiler requires catalog bytes');
  }
  if (typeof sdkSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sdkSha256)) {
    throw new TypeError('openCompiler requires a 64-character lowercase hex sdkSha256');
  }
  checkStringOrBytes(absentModules, 'absentModules must be a string or Uint8Array');
  if (dtsBundle !== undefined) checkStringOrBytes(dtsBundle, 'dtsBundle must be a string or Uint8Array');
  if (!Array.isArray(providers)) throw new TypeError('providers must be an array');

  const extra = [];
  for (const provider of providers) {
    if (!provider || typeof provider !== 'object' || !(provider.catalog instanceof Uint8Array)) {
      throw new TypeError('each provider must have { lock, catalog: Uint8Array }');
    }
    extra.push(canonicalLock(provider.lock), provider.catalog);
  }

  let runnerCreate = runner;
  if (typeof runnerCreate !== 'function') {
    const mod = await import('./titanc.runner.mjs');
    runnerCreate = mod.default;
  }
  if (typeof runnerCreate !== 'function') {
    throw new TypeError('playground runner module did not export a default create function');
  }

  const wasmModule = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);

  const inQueue = [];
  let inWaiter = null;
  let outBuf = new Uint8Array(0);
  let replyWaiter = null;
  let disposed = false;
  let exited = false;
  let exitError = null;
  const stderrChunks = [];

  function pushStdin(chunk) {
    if (inWaiter) {
      const resolve = inWaiter;
      inWaiter = null;
      resolve(chunk);
    } else {
      inQueue.push(chunk);
    }
  }

  function deliverIfReady() {
    if (!replyWaiter || outBuf.length < 4) return;
    const len = new DataView(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength).getUint32(0, true);
    if (outBuf.length < 4 + len) return;
    const total = 4 + len;
    const frame = outBuf.subarray(4, total);
    outBuf = total === outBuf.length ? new Uint8Array(0) : outBuf.subarray(total);
    const { resolve } = replyWaiter;
    replyWaiter = null;
    resolve(frame);
  }

  const image = runnerCreate({
    wasmModule,
    requireTrace: false,
    traceBytes: null,
    stdin() {
      if (inQueue.length > 0) return inQueue.shift();
      return new Promise((resolve) => { inWaiter = resolve; });
    },
    stdout(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      outBuf = concatBytes(outBuf, bytes);
      deliverIfReady();
    },
    stderr(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      stderrChunks.push(decoder.decode(bytes, { stream: true }));
    },
  });

  const running = Promise.resolve(image.run([])).then(
    (res) => {
      exited = true;
      if (replyWaiter) {
        const { reject } = replyWaiter;
        replyWaiter = null;
        const tail = stderrChunks.join('').trim();
        const detail = tail || `playground runner exited with status ${res?.status ?? 'unknown'}`;
        exitError = new Error(detail);
        reject(exitError);
      }
      return res;
    },
    (err) => {
      exited = true;
      exitError = err instanceof Error ? err : new Error(String(err));
      if (replyWaiter) {
        const { reject } = replyWaiter;
        replyWaiter = null;
        reject(exitError);
      }
      return { status: 1, error: exitError };
    },
  );

  let chain = Promise.resolve();

  function sendRaw(payloadBytes) {
    const task = chain.then(async () => {
      if (disposed || exited) {
        throw exitError || new Error('the playground compiler is disposed');
      }
      const replyPromise = new Promise((resolve, reject) => {
        replyWaiter = { resolve, reject };
      });
      const header = u32le(payloadBytes.length);
      const packet = new Uint8Array(4 + payloadBytes.length);
      packet.set(header, 0);
      packet.set(payloadBytes, 4);
      pushStdin(packet);
      deliverIfReady();
      const rawReply = await replyPromise;
      return decodeFrame(rawReply);
    });
    // Keep the serialization chain alive even if one request rejects.
    chain = task.then(() => {}, () => {});
    return task;
  }

  async function rpc(parts) {
    const [statusBytes, payloadBytes, ...rest] = await sendRaw(encodeFrame(parts));
    const status = decoder.decode(statusBytes);
    if (status !== 'ok') {
      throw new Error(decoder.decode(payloadBytes || new Uint8Array(0)) || 'playground compiler error');
    }
    return { value: JSON.parse(decoder.decode(payloadBytes)), rest };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      pushStdin(null);
      await running;
    } catch (_) {
      // Ignore shutdown errors after trap/exit.
    }
    try {
      await image.dispose();
    } catch (_) {
      // Idempotent teardown.
    }
  }

  // Boot handshake: Frame 1 = browser target.tpk; optional load_dts; then open.
  try {
    const bootReply = await sendRaw(targetPack);
    if (decoder.decode(bootReply[0] || new Uint8Array(0)) !== 'ok') {
      throw new Error(decoder.decode(bootReply[1] || new Uint8Array(0)) || 'failed to initialize browser target pack');
    }
    if (dtsBundle !== undefined) {
      await rpc(['load_dts', dtsBundle]);
    }
    await rpc(['open', catalog, sdkSha256, absentModules, ...extra]);
  } catch (err) {
    await dispose();
    throw err;
  }

  const texts = (files) => {
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
      throw new TypeError('project files must be an object');
    }
    const result = new Map();
    for (const [path, contents] of Object.entries(files)) {
      if (typeof contents !== 'string') throw new TypeError(`project file ${path} is not text`);
      result.set(path, new Text(contents));
    }
    return result;
  };

  const span = (known, value) => (value && known.has(value.path)
    ? {
        path: value.path,
        from: known.get(value.path).utf16Offset(value.from),
        to: known.get(value.path).utf16Offset(value.to),
      }
    : undefined);

  const diagnostic = (known, value) => {
    const result = { message: value.message, severity: value.severity };
    const text = value.path !== undefined && known.get(value.path);
    const offset = text && value.line !== undefined && value.col !== undefined
      ? text.lineOffset(value.line, value.col)
      : null;
    if (offset !== null && offset !== undefined && offset !== false) {
      result.at = { path: value.path, from: offset, to: offset };
    }
    return result;
  };

  // Offsets into a generated `.browser.titan` file would index text the caller
  // did not supply, so such a span keeps only its line and byte column.
  const inspectedSpan = (known, value) => {
    if (value === null) return null;
    const { path, line, col } = value;
    return { path, ...span(known, value), line, col };
  };

  const inspectedFunction = (known, fn) => ({
    ...fn,
    blocks: fn.blocks.map((block) => ({ ...block, span: inspectedSpan(known, block.span) })),
    span: inspectedSpan(known, fn.span),
  });

  const inspection = (known, value) => ({
    ...value,
    diagnostics: value.diagnostics.map((item) => diagnostic(known, item)),
    semantic: value.semantic.map((fn) => inspectedFunction(known, fn)),
    physical: value.physical.map((fn) => inspectedFunction(known, fn)),
  });

  const cursorArguments = (known, at) => {
    if (!at || typeof at !== 'object') throw new TypeError('cursor must be { path, offset }');
    const text = known.get(at.path);
    if (!text) throw new TypeError(`no project file ${at.path}`);
    return [at.path, String(text.byteOffset(at.offset))];
  };

  return {
    async check(files) {
      const known = texts(files);
      const { value } = await rpc(['check', ...fileArguments(known)]);
      return value.map((item) => diagnostic(known, item));
    },

    async hover(files, at) {
      const known = texts(files);
      const { value } = await rpc(['hover', ...cursorArguments(known, at), ...fileArguments(known)]);
      if (!value) return null;
      const result = { at: span(known, value.at), signature: value.signature };
      if (value.summary !== undefined) result.summary = value.summary;
      if (value.description !== undefined) result.description = value.description;
      if (Array.isArray(value.sections) && value.sections.length > 0) result.sections = value.sections;
      if (Array.isArray(value.tags) && value.tags.length > 0) result.tags = value.tags;
      if (value.origin && typeof value.origin.path === 'string') {
        const origin = { path: value.origin.path, line: value.origin.line, col: value.origin.col };
        if (value.origin.end_col !== undefined) origin.endCol = value.origin.end_col;
        result.origin = origin;
      }
      const declaration = span(known, value.declaration);
      if (declaration) result.declaration = declaration;
      return result;
    },

    async complete(files, at) {
      const known = texts(files);
      const { value } = await rpc(['complete', ...cursorArguments(known, at), ...fileArguments(known)]);
      if (!value) return null;
      return {
        replace: span(known, value.replace),
        items: value.items.map((item) => {
          const out = { label: item.label, kind: item.kind };
          if (item.detail !== undefined) out.detail = item.detail;
          if (item.summary !== undefined) out.summary = item.summary;
          return out;
        }),
      };
    },

    async emit(files, identity) {
      if (typeof identity !== 'string') throw new TypeError('emit identity must be a string');
      const known = texts(files);
      const { value, rest } = await rpc(['emit', identity, ...fileArguments(known)]);
      const diagnostics = value.diagnostics.map((item) => diagnostic(known, item));
      const launcherPayload = rest.length > 0 ? rest[0].slice() : new Uint8Array(0);
      const units = value.units.map((name, idx) => ({
        name,
        payload: rest[idx + 1] ? rest[idx + 1].slice() : new Uint8Array(0),
      }));
      return {
        diagnostics,
        launcher: { name: value.launcher, payload: launcherPayload },
        units,
        providers: value.providers.map((p) => ({ name: p.name, archiveSha256: p.archive_sha256 })),
      };
    },

    // One module's Semantic and Physical SSA TIR. Fields keep their wire names;
    // `tlb` and any `span` may be null.
    async inspect_tir(files, moduleName = '') {
      if (typeof moduleName !== 'string') throw new TypeError('inspect_tir module name must be a string');
      const known = texts(files);
      const { value } = await rpc(['inspect_tir', moduleName, ...fileArguments(known)]);
      return inspection(known, value);
    },

    // The same, before or after Titan's own optimizer, with `optimized`,
    // `opt_ms` and one `{ name, count }` in `opt_stats` per kind of rewrite.
    async inspect_tir_opt(files, moduleName = '', optimize = true) {
      if (typeof moduleName !== 'string') throw new TypeError('inspect_tir_opt module name must be a string');
      if (typeof optimize !== 'boolean') throw new TypeError('inspect_tir_opt optimize must be a boolean');
      const known = texts(files);
      const { value } = await rpc(['inspect_tir_opt', moduleName, optimize ? '1' : '0', ...fileArguments(known)]);
      return inspection(known, value);
    },

    async generate_dts(files) {
      const known = texts(files);
      const { value } = await rpc(['generate_dts', ...fileArguments(known)]);
      return {
        files: value.files,
        bindings: value.bindings,
        combined_bindings: value.combined_bindings ?? null,
        imports: value.imports,
        requested_roots: value.requested_roots,
        requested_global_anchors: value.requested_global_anchors,
        diagnostics: value.diagnostics.map((item) => diagnostic(known, item)),
      };
    },

    async prepare_trace(linked) {
      if (!(linked instanceof Uint8Array)) {
        throw new TypeError('prepare_trace linked image must be bytes');
      }
      const { value, rest } = await rpc(['prepare_trace', linked]);
      return { wasm: rest[0].slice(), map: rest[1].slice(), capabilities: value };
    },

    async build_trace({ linked, map: preMap, identity, factory, loader, vfs, sql, worker, sqlite, process, threads }) {
      if (!(linked instanceof Uint8Array)) {
        throw new TypeError('build_trace linked image must be bytes');
      }
      if (typeof identity !== 'string') throw new TypeError('build_trace identity must be a string');
      checkStringOrBytes(factory, 'build_trace factory must be a string or bytes');
      checkStringOrBytes(loader, 'build_trace loader must be a string or bytes');
      const parts = [vfs, sql, worker, sqlite];
      const hasStorage = parts.some((p) => p !== undefined);
      if (hasStorage && parts.some((p) => typeof p !== 'string' && !(p instanceof Uint8Array))) {
        throw new TypeError('build_trace storage sources are vfs, sql, worker and sqlite, each a string or bytes');
      }
      if (process !== undefined) checkStringOrBytes(process, 'build_trace process source must be a string or bytes');
      if (threads !== undefined) checkStringOrBytes(threads, 'build_trace threads source must be a string or bytes');
      if (preMap !== undefined) checkStringOrBytes(preMap, 'build_trace source map must be a string or bytes');

      const optional = hasStorage ? ['storage', ...parts] : [];
      if (process !== undefined) optional.push('process', process);
      if (threads !== undefined) optional.push('threads', threads);
      if (preMap !== undefined) optional.push('map', preMap);
      const { value, rest } = await rpc(['build_trace', linked, identity, factory, loader, ...optional]);
      const [mjs, wasmBytes, trace, mapBytes, ...companionFiles] = rest;
      const companions = Object.fromEntries(
        value.companions.map((name, idx) => [name, companionFiles[idx].slice()]),
      );
      return {
        mjs: decoder.decode(mjs),
        wasm: wasmBytes.slice(),
        trace: trace.slice(),
        map: decoder.decode(mapBytes),
        companions,
        capabilities: value.capabilities,
      };
    },

    dispose,
  };
}
