# WebAssembly and the Browser Target

`titanc --target browser` compiles Titan programs, tests, and libraries directly to WebAssembly object files through LLVM 23.1, links them with `wasi-sdk` 34 (`wasm-ld`), and optimizes them with Binaryen `version_134.a` so they run in web pages, bundled web apps, and Node 26+. The compiler itself also compiles to a portable WebAssembly image (`compiler.mjs` / `compiler.wasm`), used to bootstrap both `titan-0.7.5-1.src.rock` and `titan-browser-0.7.5-1.src.rock`. A compiled program consists of an ES module (`.mjs`), its WebAssembly binary (`.wasm`), and its gzip-compressed trace table (`.wasm.trace.gz`), plus a source map (`.wasm.map`) for browser developer tools; programs that use the browser filesystem or SQLite also emit companion runtime files (`.worker.mjs` and, for SQLite, `.sqlite3.wasm`). Pages run the program through Titan's embedded JavaScript [loader](#the-loader-api); command-line tests run the same files through [`titan-browser-run`](#testing-from-the-command-line) under Node or headless Chrome.

## A first web page

This walk-through builds a small Titan program, embeds it in a web page, and serves it to a browser. It assumes the toolchain from [Prerequisites](#prerequisites) is installed, `wasi-sdk` and Binaryen are configured in the shell, and Titan's `bin` directory is on `PATH`. `/path/to/titan` denotes the Titan source checkout.

Write `hello.titan`:

<!-- doc-check: file=hello.titan -->
```titan
local io = import "io"

local function greeting(name: string): string
  return "Hello, " .. name .. ", from Titan!"
end

function main(args: {string}): integer
  io.print(greeting(args[1] or "web page"))
  for count = 1, 3 do
    io.print("Titan counts " .. count)
  end
  return 0
end
```

Build it for the browser into its own output directory:

<!-- doc-check: run -->
```sh
titanc --target browser -o out hello
```

This emits `out/hello.mjs`, `out/hello.wasm`, `out/hello.wasm.trace.gz`, and `out/hello.wasm.map`. The generated ES module embeds Titan's loader, so those first three files are the complete deployable image. Copy them into `site/`:

<!-- doc-check: run -->
```sh
mkdir -p site
cp out/hello.mjs out/hello.wasm out/hello.wasm.trace.gz site/
```

Write the host page `site/index.html`:

<!-- doc-check: file=site/index.html -->
```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Hello from Titan</title>
</head>
<body>
  <pre id="output"></pre>
  <script type="module">
    import create from "./hello.mjs";

    const output = document.getElementById("output");
    const text = new TextDecoder();
    function show(chunk) {
      output.textContent += text.decode(chunk, { stream: true });
    }

    const instance = create({ stdout: show, stderr: show, requireTrace: true });
    try {
      const result = await instance.run(["browser"]);
      output.textContent += `(${result.kind}, status ${result.status})\n`;
    } finally {
      await instance.dispose();
    }
  </script>
</body>
</html>
```

`create(options)` constructs an isolated program instance whose `stdout` and `stderr` sinks receive copied `Uint8Array` chunks. `requireTrace: true` waits for `hello.wasm.trace.gz` and fails initialization if it is missing, malformed, or mismatched rather than loading the trace table in the background. `run(["browser"])` initializes the image and calls `main` with `args[1] == "browser"`. Always `await instance.dispose()` in `finally` to close Lua, run finalizers, flush output, and free the image.

### Serving the page

Browsers block ES module scripts and `fetch` requests from `file://` URLs, so serve `site/` over HTTP. Titan includes a small native development server, [`http-dev-server.titan`](http-dev-server.titan). Build it in a separate native output directory:

<!-- doc-check: run -->
```sh
cp /path/to/titan/doc/language/http-dev-server.titan .
titanc -o out-native --exe http-dev-server http-dev-server
```

Serve `site/` on port 8000:

```sh
./http-dev-server site 8000
```

Opening `http://127.0.0.1:8000/` displays:

<!-- doc-check: expect=page -->
```text
Hello, browser, from Titan!
Titan counts 1
Titan counts 2
Titan counts 3
(returned, status 0)
```

Any static HTTP server works provided it serves `.mjs` as JavaScript (such as `text/javascript`), `.wasm` as `application/wasm` (for streaming compilation), and `.wasm.trace.gz` as `application/octet-stream` (no `Content-Encoding` header is required, though `Content-Encoding: gzip` with a matching gzip stream also works). `http-dev-server` listens on `127.0.0.1`, sends `Cache-Control: no-store`, and serves `.wasm.trace.gz` as `application/octet-stream`; use a production web server for public deployments.

### Asset location

By default `hello.mjs` loads `hello.wasm` and `hello.wasm.trace.gz` relative to its own `import.meta.url`. To serve them from another folder or CDN, pass a `locateFile(name, directory)` callback to `create`:

<!-- doc-check: run -->
```sh
mkdir -p site-assets/assets
cp out/hello.mjs site-assets/
cp out/hello.wasm out/hello.wasm.trace.gz site-assets/assets/
```

<!-- doc-check: file=site-assets/index.html -->
```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Hello from Titan</title>
</head>
<body>
  <pre id="output"></pre>
  <script type="module">
    import create from "./hello.mjs";

    const output = document.getElementById("output");
    const text = new TextDecoder();
    function show(chunk) {
      output.textContent += text.decode(chunk, { stream: true });
    }

    const instance = create({
      stdout: show,
      stderr: show,
      requireTrace: true,
      locateFile: (name, directory) => new URL(`assets/${name}`, directory).href,
    });
    try {
      const result = await instance.run(["browser"]);
      output.textContent += `(${result.kind}, status ${result.status})\n`;
    } finally {
      await instance.dispose();
    }
  </script>
</body>
</html>
```

`directory` is the URL of the folder holding the `.mjs`. A module evaluated from an opaque URL, such as a `blob:` or `data:` URL that a page builds from fetched bytes, has no folder: there `create` (and `compile`) requires a `locateFile`, which then receives an empty `directory`, except that supplying both `wasmModule` and `traceBytes` to `create` avoids default URL resolution for the main `<stem>.wasm` and `<stem>.wasm.trace.gz` assets (images that also link storage or SQLite companions still require `locateFile` to resolve those companions).

### Using a bundler

Generated images reference `hello.wasm` and `hello.wasm.trace.gz` through standard `new URL(..., import.meta.url)` expressions recognized by bundlers such as [Vite](https://vite.dev/):

<!-- doc-check: run -->
```sh
mkdir -p vite-app
cp site/index.html out/hello.mjs out/hello.wasm out/hello.wasm.trace.gz vite-app/
(cd vite-app && npm install --save-dev vite)
```

Configure `vite-app/vite.config.mjs` with `assetsInlineLimit: 0` so Vite keeps small trace tables as separate files instead of inlining them as `data:` URLs:

<!-- doc-check: file=vite-app/vite.config.mjs -->
```javascript
export default {
  base: "./",
  build: {
    assetsInlineLimit: 0,
  },
};
```

Build into `vite-app/dist/`:

<!-- doc-check: run -->
```sh
(cd vite-app && npx vite build)
```

### Deploying

Serve `hello.mjs`, `hello.wasm`, and `hello.wasm.trace.gz` from the **same build** together (plus `hello.wasm.map` if you want browser DevTools source mapping). `.wasm.trace.gz` holds the gzip-compressed binary TTRC trace table, not a compressed source map. Serve it as `application/octet-stream` without `Content-Encoding`, or with `Content-Encoding: gzip` if the server supplies a matching gzip stream—the loader checks gzip magic bytes so it does not double-inflate a body the browser already decoded. Mixing `.mjs` and `.wasm` from different links fails immediately with `TITAN_BROWSER_PROTOCOL`. Cross-origin assets require `Access-Control-Allow-Origin`, and pages using a Content Security Policy need `script-src 'wasm-unsafe-eval'`.

## A complete application

[`browser-app/`](browser-app/) contains a complete browser program ([`app.titan`](browser-app/app.titan), [`index.html`](browser-app/index.html), and [`greeting.txt`](browser-app/greeting.txt)) exercising:

- streaming `http.get` over browser `fetch`;
- typed record exchange with JavaScript via `titan-protobuf.mjs` ([`titan.browser`](standard-library-browser.md));
- passing a Titan callback closure to JavaScript and invoking it back while sharing captured state;
- five concurrent sleeping `async` Tasks joined with `async.all_five` alongside a recurring `timer.ticker`;
- handling `async.OperationError` (`ENOSYS`) from an unconfigured `os.stdin:read()`; and
- unified Titan + Lua stack traces written to `stderr`.

Build and stage it (with `PREFIX` set to your Titan installation root):

<!-- doc-check: run -->
```sh
cp -R /path/to/titan/doc/language/browser-app .
cd browser-app
titanc --target browser -o out app
mkdir -p site
cp index.html greeting.txt out/app.mjs out/app.wasm out/app.wasm.trace.gz out/app.worker.mjs site/
cp "$PREFIX/lib/titan-browser/0.7/titan-protobuf.mjs" site/
```

Because `app.titan` imports `lua`, `titanc` links the browser filesystem runtime and emits `out/app.worker.mjs` beside `out/app.mjs`. The page fetches `app.worker.mjs` lazily only when durable mounts or SQLite are used, but staging it with the other outputs keeps the deployment complete.

Serve with `../http-dev-server site 8000`. The first panel displays standard output:

<!-- doc-check: expect=app -->
```text
GET greeting.txt: 200 Hello from greeting.txt
The page sent back "HELLO FROM GREETING.TXT", visits 2
The page called back twice, and the count is 3
Task 5 woke after 50 ms
Task 4 woke after 100 ms
Task 3 woke after 150 ms
Task 2 woke after 200 ms
Task 1 woke after 250 ms
All five Tasks returned 1, 2, 3, 4, 5
The ticker ticked while they slept
os.stdin:read() raised ENOSYS in os.InputStream.read
(returned, status 0)
```

The second panel displays standard error, showing unified Titan and Lua frames (on Safari/WebKit, Titan frames omit line numbers):

<!-- doc-check: expect=app-errors -->
```text
This line goes to standard error.
caught: an error raised by Titan code that Lua called
app.titan:132: in app.fail
relay.lua:3: in local 'relay'
relay.lua:5: in main chunk
app.titan:144: in app.report_lua_error
app.titan:156: in app.main
```

## Prerequisites

- **Host OS:** Linux, macOS, or Windows (MSYS2 CLANG64 shell; native PowerShell/`cmd` is unsupported).
- **`wasi-sdk` 34 (any `34.x` release, LLVM 23.1):** Installing `titan-browser` [downloads it](installation.md#the-browser-lua-and-sdk) if it is missing, unless `TITAN_OFFLINE=1`. To use your own, unpack a `wasi-sdk-34` release (for example `wasi-sdk-34.0`), then set `WASI_SDK_PATH` (or put `<wasi-sdk>/bin` on `PATH` after your normal LLVM):

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-34.0
```

  The browser target-pack build verifies `wasi-sdk` 34 (`<root>/VERSION`). When `WASI_SDK_PATH` is set, `titanc` resolves browser `clang`, `wasm-ld`, and `llvm-ar` under `$WASI_SDK_PATH/bin/` (`TITAN_AR` still overrides `llvm-ar`, archive indexing uses `llvm-ar rcsD`, and `$WASI_SDK_PATH/bin/{clang,wasm-ld}` take precedence over `TITAN_CLANG` and `TITAN_LLD` on `--target browser`). When both `WASI_SDK_PATH` and `TITAN_CLANG` are unset, `titanc --target browser` uses the downloaded one in `<PREFIX>/lib/titan-browser/0.7/toolchain/wasi-sdk-34`, then `wasi-sdk` 34 on `PATH`, which it recognizes by its sibling `../VERSION` (keeping host LLVM first for native builds), then `/opt/wasi-sdk` on Linux and macOS. `CC`, `AR`, and `RANLIB` are ignored for browser builds.

- **Binaryen `version_134.a` (exact):** Installing `titan-browser` downloads it as well. To use your own, unpack Binaryen `version_134.a`, then set `BINARYEN_ROOT` (or `WASM_OPT`, or put `wasm-opt` on `PATH`):

```sh
export BINARYEN_ROOT=/path/to/binaryen-version_134.a
```

  Titan checks `WASM_OPT`, then `$BINARYEN_ROOT/bin/wasm-opt`, then the downloaded one in `<PREFIX>/lib/titan-browser/0.7/toolchain/binaryen-134`, then `PATH`, and verifies `wasm-opt --version` reports `134`.
- **Node 26+ with WebAssembly JSPI:** Used for bootstrapping `titan-browser-0.7.5-1.src.rock` and by `titan-browser-run`. `titanc` itself does not invoke Node, and hosted browser applications do not need Node at runtime. Set `TITAN_NODE` or put Node 26+ on `PATH`.
- **JSPI-capable browser:** Chrome/Chromium 137+, Firefox 153+, or Safari 27+ (the loader checks `WebAssembly.promising` and `WebAssembly.Suspending`). For `titan-browser-run --engine chromium`, set `TITAN_CHROME` or put Chrome/Chromium on `PATH`.
- **Browser Lua and Browser SDK:** Installed into your Titan `PREFIX` via LuaRocks:

```sh
luarocks install titan-browser
```

  `titan-browser` (`titan-browser-0.7.5-1.src.rock`) depends on the matching `titan` release (`titan == 0.7.5-1`), whose `titanc` compiles `titan-dts-gen`, and inherits `TITAN_BUILD_PROFILE` (`production` by default; pass `TITAN_BUILD_PROFILE=validation` for a validation prefix). See [Appendix A.1](installation.md#the-browser-lua-and-sdk) for separate `ROCKS_TREE` and uninstall commands.

### Wasm-EH longjmp contract

Browser Lua, Titan's runtime, LLVM-compiled Titan modules, and authored C helpers all compile and link with standard WebAssembly `exnref` exceptions (`-mexception-handling`) and `-lsetjmp`, and final images run Binaryen `wasm-opt --stack-check`. Protected calls preserve `catch`, `defer`, and coroutine cleanup across JSPI suspensions. Lua's C-call limit is 100; WebAssembly engine traps and engine stack overflow remain fatal rather than catchable Titan errors.

### Installing the browser SDK

`luarocks install titan-browser` installs `bin/titan-dts-gen` and publishes the browser SDK pack under `<PREFIX>/lib/titan-browser/0.7/`:

| File | Purpose |
| --- | --- |
| `target.tpk`, `sdk-files`, `build-profile` | Sealed browser target-pack manifest (`TPK\1`) with embedded ABI facts, runtime archives, headers, and SHA-256 digests; installed-file receipt; and profile (`production`/`validation`) |
| `titan.a` | The 24-module [browser standard library](#the-browser-standard-library) archive |
| `titan-compiler.a` | The 28-module self-hosted Titan compiler library archive for WebAssembly |
| `titan-browser.mjs`, `titan-wasm-factory.mjs` | Embedded loader and zero-dependency WebAssembly factory (inlined into each `<stem>.mjs`, not copied separately to pages) |
| `titan-browser-vfs.mjs`, `titan-browser-sql.mjs`, `titan-browser-process.mjs`, `titan-browser-thread.mjs` | Embedded browser filesystem, SQLite transport, virtual-process, and thread runtime modules (inlined into `<stem>.mjs` only when linked) |
| `titan-storage-worker.mjs`, `titan-sqlite3-service.wasm` | Storage worker and standalone SQLite service Wasm reactor (copied beside `<stem>.mjs` as `<stem>.worker.mjs` and `<stem>.sqlite3.wasm` only when linked) |
| `titan-protobuf.mjs` | Standalone JavaScript peer for typed `protobuf` record exchange |
| `titan-browser-run`, `titan-browser-run.mjs`, `titan-browser-page.mjs`, `titan-browser-node-worker.mjs` | Command-line runner for Node and Chromium |

Every browser link verifies the sealed SHA-256 asset digests in `<PREFIX>/lib/titan-browser/0.7/target.tpk` and verifies that `wasm-opt --version` reports Binaryen `134`.

### Editor type checking

Editors such as `vscode-titan` type-check browser projects (`target = "browser"` in `titan-config.lua`) using `target.tpk` and `titan.a` from `<PREFIX>/lib/titan-browser/0.7/`—no `wasi-sdk` or Binaryen installation is needed unless a source module requires real C header probes (`foreign import`).

## One target per output directory

`--target browser` (or `TITAN_TARGET=browser`) always requires `-o`/`--output`. The first browser build into an empty output directory writes `<output>/.titan-target` containing `browser`:

- Browser builds refuse nonempty directories without a `browser` marker.
- Native builds refuse directories marked `browser`.

Keep separate output directories for native and browser builds (such as `out/` and `out-browser/`), and separate directories for `production` vs `validation` profiles.

## Build profiles

Browser builds follow `TITAN_BUILD_PROFILE` (`production` by default, or `validation`), which must match the installed browser SDK:

| Profile | Compile & Link | Stack traces |
| --- | --- | --- |
| `production` | LLVM `default<O2>` (and `-O2` for `--c-source`) plus Binaryen `wasm-opt -O2 --stack-check` | Exact `.titan` files/lines for surviving frames; inlined functions merge into their caller |
| `validation` | LLVM `default<O0>` (and `-O0 -g` for `--c-source`) plus Binaryen `wasm-opt --stack-check --coalesce-locals` | Every frame preserved |

Both profiles emit DWARF 4 line tables. After `wasm-opt`, `titanc` derives `<stem>.wasm.map` and the gzip-compressed binary TTRC table `<stem>.wasm.trace.gz` from the DWARF line data; the published `.wasm` omits `.debug_*` sections. Under `production`, `titanc --target browser --test` skips Binaryen's `inlining-optimizing` and `duplicate-function-elimination` passes so test failure locations remain exact.

## Building programs, tests, libraries, and C helpers

```sh
titanc --target browser -o out --exe out/app.mjs app             # program (.mjs/.wasm/.wasm.trace.gz/.wasm.map)
titanc --target browser --test -o out --exe out/tests.mjs m_test # browser test image
titanc --target browser -o out-lib geom.shapes geom.area         # browser library archive (geom.a)
titanc --target browser -o out-obj -c app.widgets                # object-only compilation
```

- **Programs:** Explicit `--exe` paths must end in `.mjs`. `main` uses the standard signature `function main(args: {string}): integer`, with `args[1]` as the first user argument. `titanc` automatically links the browser storage runtime whenever a program statically imports `titan.fs`, `titan.sqlite3`, or `titan.lua`, or references `os.cwd` or `os.chdir`, publishing `<stem>.worker.mjs` (and `<stem>.sqlite3.wasm` when `titan.sqlite3` is linked) alongside the four base outputs. Programs that do not use those modules carry zero VFS overhead and emit no companion files. All published outputs are written atomically.
- **Library archives:** Non-`main` builds emit only a static archive `<prefix>.a` (no `.so` or Lua loaders). A browser library archive contains only its own authored modules and explicit `-X` / `--c-source` payloads: both installed source-only modules and compiled browser archive dependencies (including the SDK's `titan.a` and other installed browser providers) stay external rather than being copied into the archive. Before publishing, `titanc` validates the archive structurally against the target pack and ABI 3 provider metadata. When a browser program or `--test` image imports prebuilt browser libraries, `titanc` resolves both their transitive compiled browser archive dependencies and any recorded installed-source dependencies once through ordinary browser lookup—selecting an eligible WebAssembly `.a` archive (standalone or canonical prefix bundle) or compiling `.browser.titan`/shared `.titan` source once into the image (never native host binaries or dynamic loading)—and binds those libraries without rebuilding them; see [Source-only modules](modules.md#source-only-modules).
- **Browser dependency path:** Imports resolve in order from (1) `--binary-root` directories and `TITAN_PATH_0_7` / `TITAN_PATH` (browser archives only; native ELF/Mach-O/COFF archives are rejected), (2) `<PREFIX>/lib/titan-browser/0.7/` (`TITAN_BROWSER_SDK` overrides), and (3) source from authored `--tree` roots followed by the read-only installed source fallback `<PREFIX>/lib/titan/0.7/` (searched for `.titan` source only, selecting `.browser.titan` and shared `.titan` variants; native compiled providers there are never eligible). Browser builds define `TITAN_TARGET_BROWSER=1` and `TITAN_COROUTINE_STACK_SIZE=262144`.
- **Browser link flags:** `-L`, `-l`, `--export-lib`, and `--export-framework` are rejected on `--target browser`. Target-owned, code-generation, debug, and optimization `--ldflag` switches are also rejected on browser links: `-fPIC`/`-fpic`/`-fPIE`/`-fpie`/`-pie`, `-shared`/`-dynamiclib`/`-rdynamic`, `-pthread`, `-m32`/`-m64`, `-flto`/`-flto=*`/`-ffat-lto-objects`, `-march=*`/`-mcpu=*`/`-mtune=*`, `-mllvm`/`-mllvm=*`, `-Xclang*`, `-target`/`--target`/`--target=*`, `--sysroot*`, `-mexec-model*`, `--config*`, `@*`, `-fwasm-exceptions`/`-fno-wasm-exceptions`, `-mexception-handling`/`-mno-exception-handling`, `-mlegacy-exception-handling`/`-mno-legacy-exception-handling`, `-O*`, `-g*`, `-finline*`/`-fno-inline*`, `-foptimize-sibling-calls*`/`-fno-optimize-sibling-calls*`, and `-fomit-frame-pointer*`/`-fno-omit-frame-pointer*`. Safe target-compatible linker flags (such as `--ldflag=-Wl,--wrap=...`) are permitted on the native compiler host; the browser-hosted compiler rejects all `--ldflag` arguments.

### C helpers and host WebAssembly imports

Pass `--c-source helper.c` to compile authored C helpers with Titan's `wasi-sdk` (`wasm32-wasip1`) flags and link them into the browser image. To call host JavaScript directly from C, declare the imported function with `TITAN_WASM_IMPORT("name")` (from `titan/browser.h`, expanding to `__attribute__((import_module("env"), import_name("name")))` on `__wasm__`) or an explicit `__attribute__((import_module(...), import_name(...)))`, and supply the JavaScript implementation through `create({ imports })`.

`imports` may be a plain object (ordinary or null-prototype, from any realm) or a factory `(context) => importObject` called once before WebAssembly instantiation; each module map inside it must also be a plain object (arrays, `Map`s, class instances, and promises from an async factory are refused with `TypeError` `"must be a plain object …"`). `context` exposes `memory`, `table` (the exported `__indirect_function_table` for invoking C function pointers), `exports`, `HEAPU8` / `HEAPU32` getters that survive memory growth, `readCString(ptr)`, `readBytes(ptr, len)`, `writeBytes(ptr, bytes)`, `trace`, and `abort(msg)`. User imports may use `new WebAssembly.Suspending(asyncFn)` for host suspension (outside synchronous C callbacks). Names under `wasi_snapshot_preview1.*`, `env.titan_browser_*`, and `env.titan_mco_*` are reserved for the Titan runtime: for the object form, invalid shapes or reserved names throw `TypeError` synchronously in `create()`; for the function form, `initialize()`/`run()` reject with `TITAN_BROWSER_PROTOCOL` whose `cause` is that `TypeError`.

Generated `.mjs` modules are strictly **self-contained** and embed zero external `import` statements. For ordinary application JavaScript and ES modules, prefer `create({ bindings })` and [`import "browser"`](standard-library-browser.md) over custom C imports.

## The loader API

Every compiled `.mjs` image exports a lazy default `create(options = {})` function (no Wasm or trace fetch starts until `initialize()` or the first `run()`) and a named `compile(options = {})` helper that work in browsers, bundlers, and Node 26+:

```javascript
import create from "./out/app.mjs";

const instance = create({
  stdout: chunk => process.stdout.write(chunk),
  stderr: chunk => process.stderr.write(chunk),
  requireTrace: true,
});
try {
  const result = await instance.run(["first", new Uint8Array([0, 255])]);
  console.error(result.kind, result.status);
} finally {
  await instance.dispose();
}
```

### Instance methods

All async methods (`initialize`, `run`, `call`, `callTask`, `drain`, `dispose`) return promises and begin in a microtask rather than re-entering synchronously:

- **`initialize(): Promise<void>`** — Instantiates Wasm, verifies `.mjs` against `.wasm` before running C constructors, starts loading `<stem>.wasm.trace.gz` alongside Wasm, creates the Lua state, and runs module initializers without running `main`. With the default `requireTrace: false`, initialization does not wait for trace download, decompression, or indexing; with `requireTrace: true`, it waits and rejects with `TITAN_BROWSER_TITAN` (status `1`) before Lua initialization if the table is missing, malformed, or mismatched.
- **`run(args = []): Promise<{kind, status, bytes, trace}>`** — Initializes if needed and runs `main` once. Strings in `args` are UTF-8 encoded; `Uint8Array` arguments are copied raw. `kind` is `"returned"`, `"failed"`, or `"exited"`; `status` is a signed 32-bit integer; `bytes` and `trace` hold copied error and traceback bytes when failed.
- **`call(callable, ...args)`** (or `callable.call(...args)`) — Invokes a callable exported via `BrowserValue.is_callable` ([`titan.browser`](standard-library-browser.md)). Arguments and the return value marshal by runtime type (`null`, `boolean`, `BigInt` for `integer`, `number` for `float`, `string`, `Uint8Array` for `is_bytes`, `BrowserHandle` for arbitrary JS objects). Byte/string arguments are snapshotted synchronously before returning the promise.
- **`callTask(callable, args = [], { signal } = {})`** (or `callable.callTask(...)`) — Runs a callable as an `async.Task` ([Task-form calls](#task-form-calls)).
- **`notify(callable, ...args)`** — Synchronously snapshots arguments and enqueues a notification without entering Wasm; throws `TypeError` or `TitanBrowserError` immediately on invalid arguments or state.
- **`drain(): Promise<void>`** — Delivers one detached FIFO batch of queued notifications. Handler failures report through `onNotificationError` without skipping remaining notifications.
- **`dispose(options = {}): Promise<void>`** — Closes admission immediately, cancels active Tasks (if an `async` Runtime is active), retires host requests, runs Lua finalizers, flushes output and durable mounts, stops any storage worker, virtual-process Workers, and thread Workers, and releases the instance permanently without waiting for an optional background trace download. Pass `{ force: true }` to terminate the storage worker, virtual-process Workers, and thread Workers immediately (abandoning any active `titan.thread` shared-memory domain) without waiting for in-flight durable writes or SQLite work (see [Filesystem and durable storage](#filesystem-and-durable-storage)).
- **`callable.release()`** — Synchronously and idempotently invalidates a callable wrapper and drops Titan's pin immediately without running user Titan code or finalizers.
- **`instance.trace`** — Fresh frozen `{ state, reason }` snapshot of the trace table's status (`"created"`, `"loading"`, `"ready"`, or `"degraded"`; `reason` is `null` except on degradation). A disposed instance retains its last snapshot.

For cleanup and write durability, await `instance.dispose()` **before** navigating away. [Page unload](#page-unload) can interrupt even a disposal already in progress.

### Precompiling an image (`compile`)

When an application creates multiple instances of the same image (for example, isolated sessions or test runs), call the named `compile(options = {})` export once to fetch and compile `<stem>.wasm` (using streaming compilation for `application/wasm`) and optionally fetch and inflate `<stem>.wasm.trace.gz` concurrently without allocating an owner, Lua state, or VFS:

```javascript
import create, { compile } from "./out/app.mjs";

const bundle = await compile();
const first = create({ ...bundle, stdout: showA });
const second = create({ ...bundle, stdout: showB });
```

`compile` accepts `{ locateFile?, trace?: boolean }` (`trace` defaults to `true`) and returns a `Promise` resolving to a frozen `{ wasmModule, traceBytes }` bundle. With `trace: true`, `compile` waits for the reusable bundle and sets `traceBytes` to an inflated plain `Uint8Array`, or `null` when the trace file is absent or unreadable; `trace: false` skips the trace lookup and sets `traceBytes` to `null`. Spreading `{ ...bundle }` into `create(...)` reuses the compiled module and inflated trace bytes directly without refetching, decompressing, or recompiling.

### Loader options

| Option | Purpose |
| --- | --- |
| `stdout`, `stderr` | Output sinks receiving copied `Uint8Array` chunks (may return `undefined` or a Promise; absent discards output). |
| `stdin` | Function called per `os.stdin` read, returning a `Uint8Array`, `null`/`undefined`, or a Promise of one. |
| `stdinKind`, `stdoutKind`, `stderrKind` | Optional declared stream kind strings reported by `os.InputStream:kind()` / `OutputStream:kind()`. |
| `stdoutEnd`, `stderrEnd` | Optional hooks called when Titan finishes (`shutdown()`) `os.stdout` or `os.stderr`. |
| `locateFile(name, directory)` | Custom URL resolver for `<stem>.wasm`, `<stem>.wasm.trace.gz`, `<stem>.worker.mjs`, and `<stem>.sqlite3.wasm`; `directory` is the module's folder URL, or `""` for a module evaluated from an opaque (`blob:` or `data:`) URL (omittable on opaque URLs for the main `.wasm`/`.wasm.trace.gz` assets when both `wasmModule` and `traceBytes` are provided; linked storage/SQLite companions still need resolution). |
| `wasmModule` | Optional precompiled `WebAssembly.Module` (for example from `compile()`). Validated synchronously; skips fetching and compiling `<stem>.wasm` and never invokes `locateFile` for it. |
| `traceBytes` | Optional preloaded trace bytes (`Uint8Array`, `ArrayBuffer`, or `null`), accepting either raw TTRC bytes or gzip-compressed bytes. `undefined` requests `<stem>.wasm.trace.gz` as usual; explicit `null` disables the lookup without invoking `locateFile`; a `Uint8Array` or `ArrayBuffer` snapshots its exact byte range synchronously without detaching or aliasing caller memory. |
| `requireTrace` | If `true` (default `false`), wait for `<stem>.wasm.trace.gz` during initialization; if it is missing, malformed, or mismatched, stop before Lua initialization (`initialize()` rejects with `TITAN_BROWSER_TITAN`, status `1`; `run()` when initializing instead resolves with `kind: "failed"`, `status: 1` without running `main`). When `false`, trace loading runs in the background without blocking initialization; a missing, malformed, or mismatched table emits one warning and `instance.trace.state` becomes `"degraded"`. |
| `bindings` | Object of explicit per-instance JS functions/values for `browser.binding(name)` (names starting with `titan:` are reserved). |
| `reflection` | Optional version-1 [reflection manifest](standard-library-browser.md#reflection-manifest-schema) object or non-empty array of version-1 manifests authorizing `BrowserHandle` reflection, argument/return policies, and async Promise wrappers (closed by default; manifest-only). |
| `directBlobBorrow` | Optional boolean (default `false`). When `true` and linear Wasm memory is a non-shared `ArrayBuffer`, `browser.blob_from_*` constructs `Blob` directly from a transient Wasm memory view; otherwise it copies into a fresh `ArrayBuffer` first. `titan-browser-run --engine chromium` defaults `directBlobBorrow` to `true` unless overridden; Node runs keep `false`. |
| `imports` | Plain object (ordinary or null-prototype, from any realm; module maps must also be plain objects) or `(context) => importObject` supplying user WebAssembly imports declared by `--c-source` or C headers (`wasi_snapshot_preview1.*`, `env.titan_browser_*`, and `env.titan_mco_*` are reserved; invalid/reserved object forms throw `TypeError` synchronously in `create()`, while invalid/reserved function forms reject `initialize()`/`run()` with `TITAN_BROWSER_PROTOCOL` whose `cause` is that `TypeError`). |
| `importsModule` | Optional module URL string whose default export supplies custom `imports` to spawned [`titan.thread`](standard-library-thread.md#on-the-browser) Workers when an image declares custom non-SDK WebAssembly imports (non-string throws `TypeError`). |
| `env` | Initial instance environment map (string keys/values; default empty; isolated from host and peers). |
| `vfs` | Optional [filesystem and durable-mount configuration](#filesystem-and-durable-storage) (`{ mounts, maxHydratedBytes }`) for images that link the browser storage runtime. |
| `processes` | Optional [virtual-process registry](#virtual-processes) mapping binary names to module URLs, `{ module, export }`, or `{ worker: () => Worker }` factories for images that link `os.spawn`. |
| `onNotificationError({ kind, operation, error })` | Observes errors that cannot return to a caller (notification callback failures, secondary cleanup errors); defaults to `console.error`. |
| `requestDrain()` | Coalesced hook notified whenever work is queued while idle. |
| `onEngineFailure({ kind, cause })` | Observes terminal `"abort"`, `"trap"`, or `"protocol"` engine failures that poison the instance. |

### Error codes (`TitanBrowserError`)

| `code` | Meaning |
| --- | --- |
| `TITAN_BROWSER_TITAN` | Ordinary Titan error from initialization or a call (`bytes`, `trace`, `status`); instance remains usable. |
| `TITAN_BROWSER_REENTRY` | Concurrent entry or immediate reverse call from inside a binding or output sink. |
| `TITAN_BROWSER_STATE` | Wrong lifecycle state (`call`/`drain`/`notify` before init, second `run`, `callTask` without `async` Runtime). |
| `TITAN_BROWSER_CANCELLED` | `callTask` cancelled by `AbortSignal` or Titan cancellation (`reason` holds signal reason or text). |
| `TITAN_BROWSER_EXITED` | Operation rejected because the instance latched an exit status (`status`). |
| `TITAN_BROWSER_DISPOSED` | Operation refused or interrupted by disposal. From `dispose()` itself, cleanup was cut short by [page unload](#page-unload) or buffered output could not be delivered. |
| `TITAN_BROWSER_DISPOSED_DIRTY` | Forced storage shutdown (`dispose({ force: true })` or [page unload](#page-unload)) risked losing unapplied guest changes, in-flight requests, unflushed durable writes, a prior failed writeback, or an open SQLite write transaction. |
| `TITAN_BROWSER_HANDLE` | Released or foreign callable wrapper, or handle of a closed Lua state. |
| `TITAN_BROWSER_SINK` | Output sink threw, rejected, or returned an invalid value (`stream` names the stream). |
| `TITAN_BROWSER_HOST` | Host cleanup hook (`cancel`, `unregister`, `onNotificationError`) threw. |
| `TITAN_BROWSER_CAPABILITY` | Host lacks WebAssembly JSPI, lacks `titan.thread` prerequisites (`crossOriginIsolated`, growable `SharedArrayBuffer`, `Atomics.waitAsync`, or Workers), or a reflection/buffer/DOM capability check denied an operation. |
| `TITAN_BROWSER_OVERFLOW` | Discrete DOM event queue exceeded `max_queue` (`limit` and `dropped` carry the configured cap and dropped count). |
| `TITAN_BROWSER_ABORT`, `TITAN_BROWSER_TRAP`, `TITAN_BROWSER_PROTOCOL` | Fatal Wasm abort, trap, or protocol mismatch; instance is permanently poisoned. |

Invalid `create` options, out-of-range `BigInt` values (outside signed 64-bit), and ill-formed UTF-16 strings (lone surrogates) throw or reject with `TypeError`.

### Calls during a drive

Only one logical operation owns an instance at a time. Calling back into the instance synchronously from inside a JS binding or output sink rejects with `TITAN_BROWSER_REENTRY` (use `notify()` instead).

While an `async` Runtime is actively driving Tasks (yielding between browser macrotasks):

| JS call during a drive | Inside binding or sink | Outside binding/sink (e.g. DOM event / timer) |
| --- | --- | --- |
| `call()` | Rejects `TITAN_BROWSER_REENTRY` | Queued and executed at the driver's next turn |
| `callTask()` | Rejects `TITAN_BROWSER_REENTRY` | Queued to start as a Task in the running drive |
| `notify()` | Queued for the driver | Queued for the driver |
| `drain()`, `run()` | Rejects `TITAN_BROWSER_REENTRY` | Rejects `TITAN_BROWSER_REENTRY` |
| `dispose()` | Closes admission and wakes drive | Closes admission and wakes drive |

Buffered `stdout`/`stderr` chunks flush whenever the drive relinquishes the event loop as well as when the operation ends. Calls targeting a child `lua.new()` state are rejected with `TITAN_BROWSER_REENTRY` while the owner state drives.

### Task-form calls

`instance.callTask(callable, args = [], { signal } = {})` starts `callable` as an `async.Task` and resolves to its decoded result (driving the Runtime if idle, or joining an active drive). Passing an `AbortSignal` cancels the Task when aborted (passing `String(signal.reason)` to Titan and rejecting the promise with `TITAN_BROWSER_CANCELLED` carrying `signal.reason`). Images without `async` or callables from a child `lua.new()` state reject with `TITAN_BROWSER_STATE`.

### Exit

Calling `os.exit(code)` / `async.request_exit(code)` inside a browser Task latches the instance as exited without terminating the page or Node process: `run()` resolves `{ kind: "exited", status, bytes }`, active `call`/`callTask` calls reject with `TITAN_BROWSER_EXITED`, and subsequent calls reject with `TITAN_BROWSER_EXITED`. `dispose()` remains available to run finalizers and release memory.

### Disposal with a running Runtime

Calling `dispose()` closes application admission immediately, rejects unsettled queued calls with `TITAN_BROWSER_DISPOSED`, drops queued application notifications, and wakes the `async` Runtime to cancel all running Tasks with `"instance disposed"`. Host requests already started before `dispose()` continue delivering settlements so `defer` cleanup can finish; new host requests fail with `"browser state is closing"`. Once cleanup completes, remaining requests are cancelled, Lua closes, and any storage worker finishes pending work and persists durable mounts before stopping. For forced termination with `dispose({ force: true })`, see [Filesystem and durable storage](#filesystem-and-durable-storage).

### Page unload

On a reload or navigation, the browser can stop delivering timers and messages
as soon as it dispatches `pagehide`. A suspended Wasm stack can then keep the
old document alive. In a Window, the loader listens for a browser-generated
`pagehide` on its own page. When `event.persisted === false`, it closes
admission and stops storage, virtual-process, and thread workers immediately,
even if a graceful `dispose()` has already started. There is no `beforeunload`
hook. Node and Worker instances still require explicit disposal.

The loader abandons the instance synchronously during `pagehide`, rejecting
every suspended drive and coroutine gate so no JSPI stack remains rooted after
the event, cancelling host sources, and releasing owner state immediately. **Do
not rely on `defer`, Lua finalizers, output, or durable writes finishing during
unload.** Stop the application and await graceful disposal while the page can
still run. Calling `dispose({ force: true })` outside unload stops workers
immediately but still allows cooperative cleanup and waits for retained host
requests.

After nonpersisted page unload, the instance is disposed. Its `trace` still
reports the last trace-table status. `call`, `callTask`, and `drain` reject with
`TITAN_BROWSER_DISPOSED`; `notify` silently drops notifications. Repeated `dispose()`
calls return the same promise. It rejects with `TITAN_BROWSER_DISPOSED` if
unload cut cleanup short or `TITAN_BROWSER_DISPOSED_DIRTY` if forced storage
shutdown risked data loss. Intentional abandonment does not call
`onEngineFailure`. The rejected internal gates do not generate
`unhandledrejection` events. The host must still handle rejections from
operations it started. C or C++ objects linked into the image can run
their own exception cleanup handlers during unwinding.

When `event.persisted === true`, the browser may restore the page from its
back/forward cache. The loader leaves the instance alive. An explicit
`dispose()` still takes effect, so skip it on persisted events if you want
to resume the same instance on `pageshow`. If you always dispose instead,
recreate the instance on restoration. A cache eviction need not send another
event. An earlier listener calling `stopImmediatePropagation()` can also
prevent the loader from seeing `pagehide`.

### Filesystem and durable storage

`titanc --target browser` links the browser filesystem runtime automatically—with no extra CLI flag—whenever a program statically imports `fs`, `sqlite3`, or `lua`, or references `os.cwd` or `os.chdir`. Programs that do not reach those modules embed no filesystem code, emit no companion files, and incur zero VFS overhead; passing `vfs` to `create()` on such an image throws `TypeError`.

**Default ephemeral filesystem.** When the filesystem runtime is linked and `options.vfs` is omitted, `create()` mounts an isolated ephemeral in-memory filesystem at `/` with empty `/tmp` and `/home` directories. Ephemeral mounts require no browser storage APIs and spawn no worker unless the image also links `titan.sqlite3`.

**Opt-in durable OPFS mounts.** Pass `options.vfs` to mount persistent Origin Private File System (OPFS) directories or additional in-memory mounts:

```javascript
const instance = create({
  vfs: {
    mounts: {
      "/data": { backend: "opfs", directory: "titan.data" },
      "/scratch": { backend: "memory" },
    },
    maxHydratedBytes: 64 * 1024 * 1024, // default (64 MiB)
  },
});
```

- **Backends and mount paths:** Each mount selects `backend: "opfs"` (durable) or `backend: "memory"` (ephemeral). Mount paths must be normalized absolute paths other than `/`, outside `/dev`, and non-nested. On an `"opfs"` mount, `directory` names the single OPFS subdirectory (default `"titan"` plus the mount path with `/` replaced by `.`, such as `"titan.data"`). Invalid options throw `TypeError` synchronously from `create()`.
- **Hydration cap (`maxHydratedBytes`):** Bounds the total resident file bytes stored on durable `"opfs"` mounts (default `67,108,864` bytes, 64 MiB; ephemeral root and `"memory"` mounts are not counted). At `initialize()`, durable mounts hydrate into the instance's resident tree; exceeding `maxHydratedBytes` rejects `initialize()` with `RangeError` without poisoning the instance. While SQLite statements are in flight, free capacity is split between guest growth (failing with `ENOSPC`) and SQLite (failing with `SQLITE_FULL`).
- **Exclusive locking and browser context:** Durable `"opfs"` mounts require a secure context with OPFS `FileSystemSyncAccessHandle` support inside a dedicated Web Worker. Only one instance may hold an OPFS directory at a time; a concurrent open rejects `initialize()` with a plain `Error` whose `name` is `"OPFSStoreBusyError"` (check `error.name` rather than `instanceof`).
- **Cross-mount rules:** Hard links on durable mounts fail with `ENOTSUP`, renames across mounts or between a mount and `/` fail with `EXDEV`, and removing or renaming a mount root or an ancestor of a mount fails with `EBUSY`.

**Companion files and Content Security Policy.** Linked images publish `<stem>.worker.mjs` (whenever the filesystem runtime is linked) and `<stem>.sqlite3.wasm` (whenever `titan.sqlite3` is linked) beside `<stem>.mjs`. The default `locateFile` resolves both with literal `new URL("<file>", import.meta.url)` expressions so static hosts and bundlers work under strict CSP (`worker-src 'self'`, without `blob:` URLs or `unsafe-eval`). Before compiling `<stem>.sqlite3.wasm`, the storage worker verifies its SHA-256 digest embedded in `<stem>.mjs`.

**Disposal and durability.** Graceful `await instance.dispose()` waits for accepted SQLite operations and queued storage updates, flushes and persists every durable mount, and stops the worker. Calling `await instance.dispose({ force: true })` terminates the worker immediately (rejecting in-flight requests with `"browser storage worker was terminated"`) and rejects with `TITAN_BROWSER_DISPOSED_DIRTY` if unapplied guest changes, unanswered requests, unflushed durable writes (regardless of SQLite `PRAGMA synchronous` or `journal_mode`), a prior storage writeback failure, or an open SQLite write transaction may have been lost. In both cases, all instance storage is released afterwards.

**Stock Lua filesystem APIs.** When the filesystem runtime is linked, stock Lua `io.open`, `io.lines`, `io.input`, `io.output`, `io.tmpfile` (creating an immediately unlinked file under `/tmp`), `os.tmpname` (creating a unique path under `/tmp`), `os.remove`, `os.rename`, `dofile`, `loadfile`, and `package.path` operate directly against the instance's VFS. Without a linked filesystem runtime, `wasi-libc` has no preopened directory, so path calls (`io.open`, `io.lines`, `os.remove`, `os.rename`, `dofile`, `loadfile`) fail with `ENOENT` (`"No such file or directory"`).

### Virtual processes

`titanc --target browser` links the browser virtual-process runtime automatically—with no extra CLI flag—whenever a program references `os.spawn` or statically imports `lua`. Programs that do not reach either embed **0 bytes** of `titan-browser-process.mjs`, emit no extra companion files, and incur zero process-runtime overhead; passing `processes` to `create()` on such an image throws `TypeError` synchronously.

**Registering virtual binaries.** Supply `options.processes` to `create()` as a plain object mapping non-empty, NUL-free binary names to one of three entry forms:

```javascript
const instance = create({
  processes: {
    // 1. Module URL string or URL instance (imports its default export)
    echo: new URL("./bins/echo.mjs", import.meta.url),
    // 2. Module URL with an explicit named export (defaults to "default")
    upper: { module: "./bins/tools.mjs", export: "upper" },
    // 3. Explicit Worker factory (for bundlers or custom protocol Workers)
    custom: {
      worker: () => new Worker(new URL("./bins/custom-worker.mjs", import.meta.url), { type: "module" }),
    },
  },
});
```

Passing a raw JavaScript function (such as `{ echo: () => 0 }`) throws `TypeError` synchronously: every spawned process executes in an isolated Worker rather than on the host thread. Relative URLs resolve against `document.baseURI` (falling back to the image module URL); absolute filesystem paths under Node convert to `file:` URLs.

**Guest virtual-binary Worker contract.** Module entries (`url` or `{ module, export }`) run inside the image's built-in Worker harness and invoke the exported function as `async function (ctx)` with a frozen `ctx` object:

| Property | Type / Behavior |
| --- | --- |
| `args` | Frozen string array `[file, ...args]` (`args[0]` is the spawned binary name). |
| `env` | Frozen null-prototype object mapping environment variable names to UTF-8 strings. |
| `cwd` | Current working directory string (`"/"` when the image links no browser VFS). |
| `stdin` | WHATWG `ReadableStream` yielding `Uint8Array` chunks (`cancel()` signals peer close to the parent). |
| `stdout`, `stderr` | WHATWG `WritableStream` sinks accepting `Uint8Array`, `ArrayBufferView`, `ArrayBuffer`, or UTF-8 `string` chunks with backpressure; writes reject with an `Error` having `code === "EPIPE"` if the parent closes its read end. |
| `signal` | `AbortSignal` aborted when the parent sends a cooperative signal (`"hup"`, `"int"`, `"quit"`, `"term"`, `"usr1"`, `"usr2"`) with an `AbortError` carrying `.signal` and `.signalNumber`. |
| `onSignal(handler)` | Registers `(name, num) => void` for cooperative signals and returns an unsubscribe function. |

Return a safe integer exit code (or `undefined` for `0`; non-safe-integer values become `1`). Calling `Process:kill("kill")` in Titan terminates the Worker unconditionally via `worker.terminate()` without invoking `onSignal` or `AbortSignal`.

**Isolation and Content Security Policy.** Virtual processes use standard dedicated module Workers (`type: "module"`) and a single `MessageChannel` with transferred buffers—they require **no** `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers and **no** `SharedArrayBuffer`. Images run under strict CSP `worker-src 'self'` without `blob:` URLs or `unsafe-eval`. Under `worker-src 'none'` (or a policy blocking the Worker), module-URL entries correlate the enforced `worker-src`/`child-src` violation against the exact Worker URL and raise `async.OperationError` with `EACCES`; opaque `{ worker }` factories map a synchronous `SecurityError` from the factory to `EACCES` and conservatively map unattributable asynchronous Worker startup errors to `EIO`.


### Web Worker threads

`titanc --target browser` links the browser thread runtime (`titan-browser-thread.mjs`) automatically whenever an image reaches `titan.thread`. Images that do not use `titan.thread` embed **0 bytes** of thread JavaScript, emit no extra files, and require no cross-origin isolation. Linked thread images emit **no** extra `.worker.mjs` companion file: spawned Workers self-load the image's own `.mjs` URL via `import.meta.url` as a dedicated module Worker (`type: "module"`), compatible with strict CSP `worker-src 'self'`.

- **Required isolation headers:** Browser pages running a `titan.thread` image must be cross-origin isolated (`crossOriginIsolated === true`) by serving the document with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (and serving the `.mjs`/`.wasm` assets with `Cross-Origin-Resource-Policy: same-origin`). Node 26+ hosts use `node:worker_threads` with growable `SharedArrayBuffer` and `Atomics.waitAsync`. Unisolated browser pages fail fast at initialization with `TitanBrowserError` code `TITAN_BROWSER_CAPABILITY`; there is no `MessagePort` fallback.
- **Custom WebAssembly imports in Workers:** If a `titan.thread` image also declares custom non-SDK WebAssembly imports (`--c-source` / `TITAN_WASM_IMPORT`), pass `importsModule` (an ES module URL string whose default export provides the `imports` object or factory) to `create(options)` so each spawned Worker can load the same imports.
- **Trace tables in Workers:** Spawned thread Workers never refetch or decompress `<stem>.wasm.trace.gz`; the owner forwards the decoded trace bytes (or `null`) at Worker boot, or delivers them over the same private channel once available for Workers started while an optional trace load is still pending.
- **Runtime contract:** See [`titan.thread` on the browser](standard-library-thread.md#on-the-browser) for child Worker environment rules (fresh Worker per spawn, isolated ephemeral VFS/SQLite, `os.stdin` `ENOSYS`, raw `environ` preservation), non-destructive cross-worker handle rejection, and per-thread vs. shared-memory abandonment failure domains.

### Synchronous C callbacks

Host JavaScript imports can invoke a C function pointer synchronously through `context.table.get(fnPtr)`. A C callback that invokes pinned Titan code via `titan_browser_call_sync` runs immediately whenever the instance is open (refused after `dispose()`, exit, or engine failure). Inside any JS binding called from that callback, `call`/`callTask`/`drain`/`run` reject with `TITAN_BROWSER_REENTRY`; outside a binding, they queue until after the callback returns. See [`titan.browser` synchronous C callbacks](standard-library-browser.md#synchronous-c-callbacks).

## Generating typed bindings from `.d.ts`

`titan-dts-gen` (installed in your Titan tree's `bin/titan-dts-gen`) translates ambient TypeScript `.d.ts` declarations into typed, lint-clean `.browser.titan` wrappers and least-privilege `.bindings.mjs` JavaScript modules backed by [`titan.browser`](standard-library-browser.md). The same pure-Lua compiler pipeline ([offline `.d.ts` binding generator internals](../implementation/browser-target.md#offline-dts-binding-generator)) runs offline in `titan-dts-gen` and in memory inside the browser playground (`titanc.wasm`), with no Node or npm dependency at generation time.

### Command-line interface (`titan-dts-gen`)

```sh
titan-dts-gen -o src/gen canvas.d.ts
titan-dts-gen -o src/gen --combined-bindings bindings.gen.mjs dom.d.ts canvas.d.ts
titan-dts-gen -o src/gen --check canvas.d.ts
```

| Option | Purpose |
| --- | --- |
| `-o`, `--out-dir DIR` | Output directory (default `.`). Every output path is verified to stay strictly within `DIR` and never overwrite a symlink or input file. |
| `-m`, `--module NAME` | Explicit portable Titan logical module name (valid only with a single `.d.ts` input). Otherwise derived from the normalized input path stem (excluding `.d.ts`; absolute or `..`-escaping inputs are made relative to the longest common parent directory of all inputs, or reduced to their file names if they share none but the root). Portable module names refuse reserved target suffixes (such as `.browser.d.ts`), exact `titan`, and `titan.*`. |
| `--combined-bindings PATH` | Emit one self-contained `.bindings.mjs` merging all input `.d.ts` files (must resolve beneath `--out-dir`; cannot combine with `--no-js`). |
| `--no-js` | Emit only `.browser.titan` modules, omitting `.bindings.mjs` files. |
| `--check` | Verify byte-for-byte parity between generated output and existing files on disk without modifying disk. |
| `-q`, `--quiet` | Suppress informational `wrote ...` / `up to date` lines on stdout. |
| `--version` | Print `titan-dts-gen <version>` and exit `0`. |

**Exit codes:** `0` on success (or up-to-date `--check`), `1` on `.d.ts` diagnostics, policy/collision errors, symlink/escape/alias/non-generated-file refusals, or `--check` drift, and `2` on CLI usage or host I/O errors (including an output directory blocked by a non-directory).

**Generator ownership and atomic writes:** Every emitted `.browser.titan` begins on line 1 with `-- Generated by titan-dts-gen`, and every emitted `.bindings.mjs` begins on line 1 with `// Generated by titan-dts-gen`. `titan-dts-gen` refuses to overwrite existing files lacking that line-1 sentinel, refuses symlinks and non-regular files, and replaces outputs atomically via a sibling temporary file and rename (preserving existing Unix file permissions).

### Ambient TypeScript subset and naming

`titan-dts-gen` accepts ambient TypeScript declarations: `declare interface`, `declare class`, `declare function`, `declare const`/`var`, `declare type` aliases (including string-literal unions), `declare namespace`, `import * as ns from "pkg"` (bare package specifiers only; relative, absolute, and URL-scheme specifiers are refused), constructors, properties, getters/setters, static members, methods, and overload signatures.

- **Primitive and built-in types:** TypeScript `number`, `string`, `boolean`, `bigint`, `void`, `undefined`, `null`, `Uint8Array`, `Promise<T>`, function callbacks, and standard DOM/WebGL/TypedArray handle types map directly to `titan.browser` primitives. Use `TitanInt` for exact IEEE-754 safe integers (`±(2^53 - 1)`), marshalled via `BrowserValue.safe_int` / `as_safe_int`.
- **Automatic `snake_case` naming:** JavaScript `camelCase` identifiers convert automatically to Titan `snake_case` (`fillRect` → `fill_rect`, `drawImage` → `draw_image`) unless overridden with `@titan-rename`. Post-conversion collisions are diagnosed deterministically citing both source locations (no silent `_1`/`_2` suffixes). Parameter names that collide with Titan keywords or `self` (on methods) escape with a trailing `_` (or `_param` if that collides).
- **Overloads and literal tags:** Attach `/** @titan-rename <name> */` per overload signature to assign distinct valid non-keyword Titan identifiers. Literal-tag factory overloads (such as `getContext(id: "2d", ...)`) elide the fixed literal parameter once disambiguated. Remaining JSDoc prose, `@param`, and `@return` text emit as `---` Titan doc comments.
- **Synthesized wrapper surface:** Generated handle wrapper records pre-reserve `from_handle`, `borrow_handle`, `raw_handle`, `is_owned`, and `close`. Plain options interfaces (`@titan-options` or inferred flat option shapes) emit Titan records with a `to_browser_options()` method.

For example, given `canvas.d.ts`:

```typescript
/** @titan-root roots.ctx */
declare const ctx: CanvasRenderingContext2D;

declare interface CanvasRenderingContext2D {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
}
```

Running `titan-dts-gen -o gen canvas.d.ts` generates `gen/canvas.browser.titan` and `gen/canvas.bindings.mjs`, letting Titan code use typed `snake_case` methods directly:

```titan
local canvas = import "gen.canvas"

function draw_banner()
  local ctx = canvas.ctx()
  defer ctx:close()
  ctx:set_fill_style("#336699")
  ctx:fill_rect(10.0, 10.0, 120.0, 40.0)
end
```

### Companion JSDoc annotations

Unknown `@titan-*` tags are diagnosed immediately as errors. All 18 supported directives map directly to [`titan.browser`](standard-library-browser.md) runtime policies:

| Annotation | Valid on | Purpose |
| --- | --- | --- |
| `@titan-rename <name>` | Declarations, members, overloads | Use `<name>` verbatim as the Titan identifier (must be a legal non-keyword identifier). |
| `@titan-sync` | Callback parameters, callback type aliases | Marshal callback as a restricted non-yielding [`BrowserSyncCallback`](standard-library-browser.md#synchronous-javascript-callbacks) (mutually exclusive with `@titan-async-callback`). |
| `@titan-async-callback` | Callback parameters of custom `declare function` bindings, callback type aliases | Marshal callback as an async `BrowserValue.is_callable` wrapper (mutually exclusive with `@titan-sync`). |
| `@titan-retained` | `Promise`-returning methods or `declare function` | Set manifest async ownership to `"retained"` instead of default `"detachable"`. |
| `@titan-signal <paramName> [propName]` | `Promise`-returning methods or `declare function` | Wire `AbortController` injection (`signalArg`, plus optional `signalProp`, default `"signal"`) for `invoke_async` / `call_async`. |
| `@titan-caps <cap...>` | Return types / roots / members | Grant one or more [capability names](standard-library-browser.md#reflection-manifest-schema) (`bufferRead`, `bufferWrite`, `domObserve`, `domPrevent`, `domExtract`, `construct`, `await`). |
| `@titan-param-caps <paramName> <cap...>` | Methods, constructors, functions | Require named capabilities on argument `<paramName>` (`argCaps`). |
| `@titan-opaque` | Return types / declarations | Mark returned handles as `opaqueReturn: true` (zero reflection/call rights; mutually exclusive with `@titan-caps` and `@titan-callable-return`). |
| `@titan-accepts-opaque` | Top-level custom `declare function` bindings or their parameters | Allow passing opaque handles into this custom binding (`acceptsOpaque: true`). |
| `@titan-callable-return` | Methods, properties, functions | Allow returning callable JS function handles (`callableReturn: true`). |
| `@titan-own` | Class/interface methods, mutable properties, or setters | Dispatch as an own method (`own: true`) or allow creating a new own data property (`createOwn: true`). |
| `@titan-accessor` | Properties, getters, setters | Declare `accessor: true` for own accessors on `target`-anchored brands. |
| `@titan-nominal` | `interface` | Emit a `nominal`-anchored brand rather than a prototype/target brand (cannot combine with `@titan-options`). |
| `@titan-options` | `interface` | Emit a Titan options record lowering to [`BrowserOptions`](standard-library-browser.md#outbound-options-bags) (cannot combine with `@titan-nominal`). |
| `@titan-path <get\|set\|call> <prop>.<member>` | Interface/class methods, properties, getters, setters | Lower to a zero-intermediate-handle 1-hop path (`get_path`, `set_path`, `invoke_path`). |
| `@titan-root <path>` | `declare const`/`var`, `declare class`, or `interface` | Bind a host root or constructor anchor (`roots.<prop>`, `globalThis.<prop>`, or `<importAlias>.<prop>`, max depth 8; bare `globalThis` and `roots` are forbidden). |
| `@titan-binding <key>` | Top-level `declare function` | Bind to custom JS binding key `<key>` in `create({ bindings })` (non-empty, NUL-free, cannot start with `titan:`). |
| `@titan-module <bare-specifier>` | `declare namespace` | Import the namespace from a bare ES module specifier (for example `"three"` or `"@scope/pkg"`). |

### Composing generated and custom bindings

Each generated `.bindings.mjs` exports:

| Export | Purpose |
| --- | --- |
| `requestedImports`, `requestedRoots`, `requestedGlobalAnchors`, `requiredCustomBindings` | Frozen string arrays declaring host-approval metadata (bare ES module imports, host roots, ambient global anchors, and required custom binding names). |
| `createReflection(roots = {}, options = {})` | Builds the version-1 reflection manifest. Single-segment ambient anchors may be delegated via `roots`; otherwise reading `globalThis` requires `options.allowAmbient = true` or an `Array`/`Set` of approved anchor names (default `false`). |
| `createGeneratedBindings(roots = {}, options = {})` | Builds the generated internal bindings map using the same `roots` and `options.allowAmbient` rules. |
| `createGenerated(roots = {}, options = {})` | Convenience wrapper returning `{ bindings, reflection, requiredCustomBindings }`. |
| `reflection` | Eager reflection manifest when all anchors are self-contained, or `null` when host roots or ambient globals are required. |
| `bindingsEnvelope(bindings, reflection?)` | Brands a `{ bindings, reflection }` pair with `Symbol.for("titan.browser.bindingsEnvelope")` so custom factories can return both without ambiguity. |
| `composeBindings(generated, customBindings?, customReflection?)` | Merges one `createGenerated()` entry (or an array of them) with optional custom bindings (plain object or `bindingsEnvelope(...)`) and optional custom reflection manifest(s), returning `{ bindings, reflection }`. Throws `TypeError` on reserved `titan:` keys, duplicate binding keys, missing/non-function `requiredCustomBindings`, or passing both a `bindingsEnvelope` and a third `customReflection` argument. |

Three composition workflows are supported:

1. **Generated only:** Pass `createGenerated(roots, { allowAmbient: true })` directly to `create(...)` when `requiredCustomBindings` is empty (no hand-written `bindings.js`; `create()` ignores `requiredCustomBindings`, which only `composeBindings` and `titan-browser-run` enforce).
2. **Custom only:** Pass `{ bindings, reflection? }` directly to `create(...)` (backward compatible with plain `bindings` objects).
3. **Generated + custom:** Combine one or more generated modules with custom bindings via `composeBindings(...)` and pass `{ ...composed, ... }` to `create(...)`:

```javascript
import create from "./out/app.mjs";
import { createGenerated, composeBindings } from "./gen/canvas.bindings.mjs";
import customBindings, { reflection as customReflection } from "./bindings.js";

const host = { ctx: document.querySelector("#stage").getContext("2d") };
const composed = composeBindings(
  createGenerated(host, { allowAmbient: true }),
  typeof customBindings === "function" ? customBindings(host) : customBindings,
  customReflection,
);
const instance = create({ ...composed, directBlobBorrow: true });
```

## Testing from the command line

`titan-browser-run` (installed at `<PREFIX>/lib/titan-browser/0.7/titan-browser-run`) runs any browser `.mjs` program or `--test` image under Node 26+ or headless Chrome/Chromium through the same loader used by web pages:

```sh
titanc --target browser --test -o out --exe out/app_tests.mjs app.calc_test
titan-browser-run out/app_tests.mjs -- --filter='zero$' --verbose
titan-browser-run --engine chromium out/app_tests.mjs
```

Pass program or test-runner arguments after `--`. Key options:

| Option | Meaning |
| --- | --- |
| `--engine node\|chromium` | Execution engine (default `node`, requiring Node 26+ via `TITAN_NODE` or `PATH`). |
| `--timeout MS`, `--grace MS` | Wall-clock run timeout (default 30000 ms) and post-completion watch window (default 1500 ms). |
| `--chrome PATH`, `--cdp pipe\|port` | Headless Chrome/Chromium binary (overrides `TITAN_CHROME`) and DevTools transport. |
| `--root DIR` | Served directory containing `.mjs`, `.wasm`, and `.wasm.trace.gz` (default: directory of `.mjs`). |
| `--imports FILE` | Regular `.mjs` ES module under `--root` whose default export is passed as `create({ imports })` for direct images (and passed to `--js-test` harnesses as `context.imports` so the harness can forward it to `create`) on both Node and Chromium. |
| `--processes FILE` | Regular `.mjs` ES module under `--root` whose default export is a plain object mapping binary names to virtual-process entries, passed as `create({ processes })` for direct images (and exposed as `context.processes` to `--js-test` harnesses). Module specifiers resolve relative to `FILE` and must stay beneath `--root` (escaping `--root` fails before execution). |
| `--bindings FILE` | Repeatable. Regular `.mjs` or `.js` ES module under `--root` exporting `createGenerated()` (from `titan-dts-gen`) or a default bindings factory/object (optionally returning `bindingsEnvelope(bindings, reflection)` or exporting named `reflection` / `createReflection`). Modules are merged in order with `{ allowAmbient: true }` and a runner host `{ root, canvas, signal }`, passed as `create({ bindings, reflection })` for direct images, and exposed as `context.bindings` / `context.reflection` to `--js-test` harnesses. |
| `--import-map FILE` | Regular `.json` file under `--root` containing only a top-level `"imports"` object mapping valid bare package specifiers (no relative, absolute, or URL-scheme specifiers) to relative `.mjs` or `.js` files beneath `--root`. Injected as `<script type="importmap">` in Chromium and registered via Node 26 `node:module` `registerHooks` in Node. |
| `--allow-degraded-trace` | Opt out of the runner's default `requireTrace: true`, allowing background loading and missing, malformed, or mismatched `.wasm.trace.gz` (`requireTrace: false`). |
| `--cross-origin-isolated` | Serve Chromium pages and assets with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cross-Origin-Resource-Policy: same-origin` so `titan.thread` images run in cross-origin-isolated mode. |
| `--probe` | Print JSON describing the discovered Node and Chrome binaries without running an image. |

Exit statuses: `status & 255` for normal completion (0/1/2 for test suites), `2` for CLI option-parsing misuse (printed with usage), `70` abort, `71` Wasm trap, `72` timeout, `73` trap/abort during grace period, `74` unhandled Promise rejection, `75` runner/environment error (including `--imports`, `--processes`, `--bindings`, and `--import-map` file or manifest validation failures, reported as `harness failure:` without usage), and `76` sink error. Set `TITAN_BROWSER_ROOT_NO_SANDBOX=1` when running Chromium as `root` inside a container.

### Traces

At link time, `titanc` derives a binary TTRC trace table from the DWARF line table and writes it deterministically gzip-compressed as `<stem>.wasm.trace.gz` (no external gzip tool or Node is needed at link time or runtime). Serve `<stem>.wasm.trace.gz`
 alongside `<stem>.mjs` and `<stem>.wasm` from the same link as `application/octet-stream` (no `Content-Encoding` header needed; `Content-Encoding: gzip` also works with a matching gzip stream). The loader detects the gzip magic bytes (`1f 8b`) before inflating via `DecompressionStream("gzip")` in browsers or `node:zlib` in Node, so it never double-inflates a body the browser already decoded.

`create()` is lazy; `initialize()` or the first `run()` starts the `<stem>.wasm.trace.gz` request alongside `<stem>.wasm`, and nothing is ever fetched on an error path.

- **Background vs. required loading:** With the default `requireTrace: false`, initialization verifies `.mjs` against `.wasm` before running C constructors and does not wait for trace download, decompression, or indexing; a missing, malformed, or mismatched optional table emits one warning and `instance.trace.state` becomes `"degraded"` without failing initialization. With `requireTrace: true`, initialization waits for the trace table and stops before Lua initialization if the table is invalid or unavailable: `initialize()` rejects with `TITAN_BROWSER_TITAN` (status `1`), whereas `run()` when initializing resolves with `kind: "failed"`, `status: 1` and does not run `main`. `titan-browser-run` enables `requireTrace: true` by default (`--allow-degraded-trace` opts out).
- **Status snapshots and pending captures:** `instance.trace` returns a frozen `{ state, reason }` snapshot with `state` in `"created"`, `"loading"`, `"ready"`, or `"degraded"` (`reason` is `null` unless degraded); disposal retains the last snapshot without waiting for an optional download. While a background load is still pending, the loader still captures raw Wasm PCs. Tracebacks formatted before indexing completes keep Lua frames and append `(native Titan frames unavailable: trace table not loaded)`, and error strings already returned are never rewritten later. Use `requireTrace: true` for full early Titan frames, including module initializer failures.
- **Workers:** Thread Workers never refetch or decompress `<stem>.wasm.trace.gz`; the owner passes the decoded bytes (or `null`) at boot, or delivers them over the same private channel once available for Workers started during a pending load.
- **Chrome, Chromium, Firefox, and Node:** Full unified Titan + Lua tracebacks (`file.titan:line: in module.func`), identical to native builds. Under `production`, frames inlined by the optimizer merge into their caller; build with `validation` to keep every frame.
- **Safari / WebKit:** Function-level fidelity (`file.titan: in module.func`, without line numbers) in the same interleaved order.
- **Capture limits:** Browser captures hold up to 512 WebAssembly records (Firefox caps synchronous captures at 128 frames), appending `(...native frames truncated...)` if cut short.

## The browser standard library

The browser SDK's `titan.a` provides **24 standard modules**: **17 complete shared modules** (14 identical plus 3 browser-adapted with the full native API: `timer`, `sqlite3`, and `thread`), **6 browser-adapted subset modules**, and **1 browser-only module** (`browser`):

| Module | Browser support | Notes |
| --- | --- | --- |
| [`coroutine`](coroutines.md), [`gc`](standard-library-gc.md), [`io`](standard-library-io.md), [`iteration`](standard-library-iteration.md), [`json`](standard-library-json.md), [`math`](standard-library-math.md), [`path`](standard-library-path.md), [`peg`](standard-library-peg.md), [`protobuf`](standard-library-protobuf.md), [`reflect`](standard-library-reflect.md), [`string`](standard-library-string.md), [`test`](standard-library-test.md), [`transfer`](standard-library-transfer.md), [`url`](standard-library-url.md) | **Complete** (14 modules) | Full native public API. `path` uses POSIX rules (`/`). |
| [`timer`](standard-library-timer.md#on-the-browser) | **Browser-adapted** (complete API) | `monotonic_ns`, `sleep`, `yield`, and coalescing `Ticker` backed by WASI monotonic time and JavaScript timers (subject to browser clamping/throttling). |
| [`sqlite3`](standard-library-sqlite3.md#on-the-browser) | **Browser-adapted** (complete API) | All 26 members: cooperative async SQLite connections, statements, cursors, transactions, and `Connection` transfer over the worker-hosted SQLite service. |
| [`thread`](standard-library-thread.md#on-the-browser) | **Browser-adapted** (complete API) | All 53 members: Web Worker threads, bounded `SharedArrayBuffer` MPMC channels, `Thread:task()`, `thread.Group`, and `thread.map`. Requires `crossOriginIsolated` (COOP/COEP) in browsers or Node 26+ `worker_threads`. |
| [`fs`](standard-library-fs.md#on-the-browser) | **Browser-adapted** (subset) | 27 of 35 members: binary files, metadata, directories, `realpath`, `tmpname`, `File` transfer, and all seven `io` Interfaces over the browser VFS. `Watcher`, `WatcherEvent`, and `watcher` are absent. |
| [`async`](async-io.md#the-browser-target) | **Browser-adapted** (subset) | Tasks, cancellation, `async.channel`, `reader_writer_channel`, combinators, subscriptions, and pre-armed `prepare_native_retirement` / `ExternalWait` cleanup barriers on the owner state. Libuv waits, `run_foreign`, `Receiver`, and `current_loop` are absent. |
| [`os`](standard-library-os.md#on-the-browser) | **Browser-adapted** (subset) | Calendars, wall time, locale, per-instance `getenv`/`setenv`/`unsetenv`, `cwd`/`chdir`/`homedir`/`tmpdir`, Task `exit`, embedding `stdin`/`stdout`/`stderr`, and Web Worker virtual processes (`spawn`, `Process`, `ExitStatus`, `SpawnConfig`, `SpawnOption`, `with_*`). CPU `clock`, host identity (`hostname`, `exepath`, `pid`, `ppid`), `wait_signal`, `popen`, and `InputOutputStream` are absent. |
| [`lua`](standard-library-lua.md#on-the-browser) | **Browser-adapted** (subset) | `load`, `load_from_reader`, `dofile`, `require` (including `package.path` VFS search), and synchronous `lua.new()` states. `Lua:run_async` and `Lua:run_async_from_loader` are absent. |
| [`http`](standard-library-http.md#on-the-browser) | **Browser-adapted** (subset) | Streaming HTTP client (`Client`, `get`, `request`, `Headers`, `RequestOptions`) over browser `fetch` (follows redirects by default; respects browser CORS/cookies/cache). Servers and upgrades are absent. |
| [`websocket`](standard-library-websocket.md#on-the-browser) | **Browser-adapted** (subset) | Message-oriented client over host `WebSocket`. Server upgrades, `ping`, custom dial headers/`ca_file`, and transfer hooks are absent. |
| [`browser`](standard-library-browser.md) | **Browser only** (1 module) | JavaScript `bindings`, `BrowserValue` marshalling, capability-attenuated reflection, `BrowserOptions`, bulk `TypedArray`/zero-copy sinks, `Promise` wrappers, sync/async callbacks, coalescing DOM events, `HandleScope`, tracked requests/listeners, and synchronous C callbacks. |

Every retained declaration in a subset module keeps its exact native signature; absent declarations fail at compile time. Operations that depend on optional host setup—such as reading `os.stdin` without an embedding `stdin` sink, or calling `os.exit` outside a Task—raise a documented `OperationError` (`ENOSYS`) or availability error rather than silently failing.

C target differences on WebAssembly (`wasm32`): `size_t` and C `long` are 4 bytes (affecting `string.pack` `T`/`l`/`L`; `lua_Integer` `j`/`J` stays 8 bytes, little-endian), the C locale always uses `.` as decimal point, and coroutine C stacks are 256 KiB instead of 2 MiB.

### Modules that are not available

Three native standard-library modules are absent on the browser target and fail at compile time with `module 'titan.<name>' is not available for target 'browser': <reason>`:

| Module | Reason |
| --- | --- |
| `net` | requires native sockets |
| `ssl` | requires OpenSSL and native sockets |
| `uv` | requires libuv |

## Limits

**Build-time WebAssembly bounds:** `titanc` enforces the WebAssembly JavaScript Interface limits before publishing any image: at most **7,654,321 bytes** for a single function body and **1 GiB** (`1,073,741,824` bytes) for the complete `.wasm` file.

**Runtime memory and stacks:**

| Resource | Limit | Behavior at limit |
| --- | --- | --- |
| Main linear C stack | 1 MiB | Checked overflow aborts rather than corrupting memory |
| Coroutine linear C stack | 256 KiB per coroutine | Same checked bounds across suspension and memory growth |
| Linear Wasm memory | ~16 MiB initial, growing up to 2 GiB (never shrinks) | Allocation failure raises a Lua memory error if recoverable; engine OOM is fatal |
| Engine JS/Wasm call stack | Engine-managed | Exhaustion is fatal (not catchable in Titan) |

**Other target constraints:**

- `async` Tasks run only in the instance's owner Lua state, not in child `lua.new()` states.
- A loader instance runs `main` at most once (exported `call` / `callTask` / `drain` remain usable afterward until `dispose()` or exit).
- Native line coverage (`--coverage`) is not supported on `--target browser`.

### Lua's C-call limit

Browser Lua sets `LUAI_MAXCCALLS` to **100** (native Lua uses 200). Exceeding it raises a catchable `C stack overflow` error. This counter is shared across mixed Titan↔Lua recursion, nested `pcall`, metamethod chains, Lua coroutine resume chains, and runtime Lua chunk parsing depth (about 100 nested expressions/blocks). Within two counts of the limit, error capture may report `C stack overflow` directly and finalizers are postponed until calls unwind.

### Nesting limits

Library serialization and parsing nesting limits match native targets:

- `protobuf` and `transfer` nominal/field codecs enforce the shared **128-level** nesting limit (`protobuf: nesting exceeds 128 levels`).
- `json.encode` and `json.decode` enforce their configured `max_depth` (default 32), regular expressions allow up to 512 groups / 200 captures, and `peg` grammars default to 400 matching-stack entries / 200 nested captures.

For compiler internals, the browser SDK build pipeline, and engine benchmarks, see [Browser target internals](../implementation/browser-target.md).
