export default () => ({
  env: {
    custom_thread_add: (a, b) => ((a | 0) + (b | 0)) | 0,
  },
});
