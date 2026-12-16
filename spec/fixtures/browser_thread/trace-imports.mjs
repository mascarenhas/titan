// The child enters the ordinary custom-app operation before the owner can
// finish its trace request. Only this call can release the HTTP response.
const entered = new URL(import.meta.url).searchParams.get('entered');

export default context => ({
  env: {
    custom_thread_add: new WebAssembly.Suspending(async (a, b) => {
      const before = context.trace.state;
      const response = await fetch(entered);
      await context.traceReady;
      if (!response.ok || before !== 'loading' || context.trace.state !== 'ready') {
        throw new Error(`worker trace: ${before} -> ${context.trace.state}`);
      }
      return a + b;
    }),
  },
});
