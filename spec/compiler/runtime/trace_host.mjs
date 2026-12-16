// Hosted beside the real emitted app and its matching SDK factory by
// scripts/check_browsertrace.mjs. Exercise the shipped loaders, not a map shim.
export async function run(context) {
  const {create, locateFile} = await context.image('app.mjs');
  const image = create({locateFile, stderr: context.stderr});
  try {
    await image.initialize();
    context.assert(image.trace.state === 'ready', 'required trace did not load');
    const result = await image.run(['one', '', '\0three']);
    context.assert(result.kind === 'returned' && result.status === Number(context.args[0]), 'wrong launcher result');
  } finally { await image.dispose(); }

  const {createTrace} = await import('./titan-wasm-factory.mjs');
  const map = JSON.parse(new TextDecoder().decode(await context.bytes('app.wasm.map')));
  const heap = new Uint8Array(256).fill(0xde);
  const words = new Uint32Array(heap.buffer);
  const trace = createTrace({HEAPU8: heap, HEAPU32: words});
  const loaded = await trace.load(await context.bytes('app.wasm.trace.gz'), map.x_titan_image);
  context.assert(loaded.state === 'ready', 'invalid runtime table');
  const entry = trace.index.pcs.find(pc => {
    const row = trace.lookup(pc, 0, 1);
    return row.base === 'fixture.titan' && /adjust_titan$/.test(row.symbol) && row.line > 0;
  });
  context.assert(entry !== undefined, 'missing a real fixture.adjust source line');
  const row = trace.lookup(entry, 0, 1);
  context.assert(context.args.slice(1).includes(String(row.line)), 'misattributed fixture.adjust instruction');
  words.set([entry, 0, 1]);
  context.assert(trace.symbolize(0, 32, 8, 64, 10, 16) === 1 && words[4] === row.line,
    'bounded C-symbolizer handoff lost the line');
  const decode = new TextDecoder('utf-8', {fatal: true});
  context.assert(decode.decode(heap.subarray(32, 39)) === 'fixture' && heap[39] === 0 && heap[40] === 0xde,
    'basename overran the destination');
  const end = heap.indexOf(0, 64);
  context.assert(end < 74 && decode.decode(heap.subarray(64, end)) === 'fixture_' && heap[74] === 0xde,
    'function name split a multibyte character or overran the destination');
}
