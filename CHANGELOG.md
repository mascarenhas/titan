# Titan changelog

## 0.6.7

Rebuild and redeploy browser images to pick up the new JavaScript loader.
The Wasm interface and reflection manifests are unchanged.

- [Browser shutdown](doc/language/browser-target.md#page-unload): reloading or
  leaving a page no longer leaves a suspended Titan drive holding the old
  document in memory. The loader skips automatic shutdown when the browser
  keeps the page in its back/forward cache. **Await `instance.dispose()` before
  navigation** if cleanup or durable writes must finish. On a nonpersisted
  `pagehide`, the loader stops workers immediately and can cut cleanup short.
- [Browser reflection](doc/language/standard-library-browser.md#capability-attenuated-reflection):
  repeated calls such as WebGL draw submissions allocate fewer temporary
  JavaScript objects and avoid repeated UTF-8 decoding of common member names.
  Each call still checks the target and its permissions.
