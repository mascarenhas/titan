// §4.3 isolated host harness: the putImageData sink (op 16) over a shared Wasm
// memory. No Titan image has a shared linear memory, so this drives the
// bridge's sink directly over WebAssembly.Memory objects the harness owns. Run
// in a cross-origin-isolated Chromium page next to the SDK's titan-browser.mjs.
import { create } from './titan-browser.mjs';

const CAP_REFLECT = 1 << 9;
const SINK_CANVAS_PUT_IMAGE_DATA = 16;
const encode = text => new TextEncoder().encode(text);

// A bridge owner whose instantiation stops at its factory: the harness keeps
// the owner and supplies only the memory the sink reads.
async function owner(context, memory) {
  let bridge;
  const instance = create(captured => {
    bridge = captured;
    throw new Error('shared heap harness: no image');
  }, { reflection: { version: 1, brands: [{ ctor: CanvasRenderingContext2D, invoke: ['putImageData'] }] } },
  { identity: '0'.repeat(64), wasm: 'shared-heap-harness.wasm' });
  try { await instance.initialize(); } catch {}
  context.assert(bridge !== undefined, 'the bridge did not reach its factory');
  bridge.module = { memory };
  return bridge;
}

function putImageData(bridge, memory, ctx2d) {
  const params = 64, pixels = 256;
  new Uint32Array(memory.buffer, params, 9).set([2, 2, 0, 0, 0, 0, 0, 0, 0]);
  new Uint8Array(memory.buffer, pixels, 16).fill(255);
  const state = 1;
  const { slot, generation } = bridge.newSlot(state, ctx2d, 'value', false, { rights: CAP_REFLECT });
  return bridge.hostBytesSink(state, SINK_CANVAS_PUT_IMAGE_DATA, slot, generation, pixels, 16, 0, 0, 9, params);
}

export async function run(context) {
  context.assert(typeof document === 'object', 'the shared heap harness needs a page');
  context.assert(globalThis.crossOriginIsolated === true, 'the shared heap harness needs a cross-origin-isolated page');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 2;
  const ctx2d = canvas.getContext('2d');

  // Control: a non-shared memory is drawn from in place.
  const plain = new WebAssembly.Memory({ initial: 1, maximum: 2 });
  putImageData(await owner(context, plain), plain, ctx2d);
  context.assert(Array.from(ctx2d.getImageData(0, 0, 2, 2).data).every(value => value === 255),
    'putImageData over a non-shared memory did not draw');

  // A shared memory is refused: ImageData cannot wrap it, and a copy would
  // only snapshot bytes another agent may be changing.
  const shared = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
  context.assert(shared.buffer instanceof SharedArrayBuffer, 'the harness memory is not shared');
  ctx2d.clearRect(0, 0, 2, 2);
  let refused;
  try { putImageData(await owner(context, shared), shared, ctx2d); } catch (err) { refused = err; }
  context.assert(refused instanceof TypeError && /non-shared Wasm memory/.test(refused.message),
    `putImageData over a shared memory was not refused: ${refused?.message}`);
  context.assert(Array.from(ctx2d.getImageData(0, 0, 2, 2).data).every(value => value === 0),
    'a refused shared-memory putImageData drew');
  context.stdout(encode(`SHARED-HEAP ${JSON.stringify({ verdict: 'PASS', engine: context.engine })}\n`));
}
