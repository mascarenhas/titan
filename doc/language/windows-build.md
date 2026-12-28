# Installing and using Titan on Windows

Build on native x64 Windows from an MSYS2 **CLANG64** shell with LLVM/Clang
23.1, LLD (`ld.lld`), `llvm-ar`, UCRT toolchain, Node 26+ (with JSPI), native
GNU Make 4.3+ (`mingw32-make`), CMake, Ninja, Git, Bash, `tar`, `curl`, and
`unzip`. Keep Windows outputs separate from Unix outputs. For build-system
internals and validation gates, see
[Windows build](../implementation/windows-build.md).

## Install from source

Choose an absolute SDK prefix. On Windows, the Lua SDK and LuaRocks tree must
be the same physical directory:

```sh
git submodule update --init --recursive
mingw32-make -f Makefile.win lua PREFIX=/c/Titan/sdk
mingw32-make -f Makefile.win luarocks PREFIX=/c/Titan/sdk
mingw32-make -f Makefile.win compiler PREFIX=/c/Titan/sdk
```

- **OpenSSL:** Defaults to an installed compatible x64 UCRT/GNU OpenSSL 3+
  binary SDK, normally MSYS2's `pacman -S mingw-w64-clang-x86_64-openssl`
  under `/clang64` (including OpenSSL 4.x; override with `OPENSSL_PREFIX`).
  The build discovers and stages the exact `libcrypto` and `libssl` DLL
  basenames referenced by the SDK's `libcrypto.dll.a` and `libssl.dll.a`
  import libraries. Pass `OPENSSL_MODE=bundled` to build pinned OpenSSL 4.1.0
  from source (`libcrypto-4-x64.dll` and `libssl-4-x64.dll`; also requires
  MSYS GNU Make: `pacman -S make`).
- **Build profiles:** Default is `production` (`WINDOWS_BUILD_ROOT` defaults
  to `out/windows` for `production` and `out/windows-validation` for
  `validation`). Use separate prefixes and build roots for each profile.
- **Rebuilds:** `lua` and `luarocks` targets skip rebuilding if the installed
  executable already exists; remove it and clean its build outputs when
  changing flags or tools. Close running Titan programs before replacing a
  mapped provider DLL.

## Invoke standalone LuaRocks

Make targets pass the SDK's LuaRocks configuration automatically. For direct
`luarocks.exe` commands, set `LUAROCKS_CONFIG`:

```sh
# MSYS2 Bash
export LUAROCKS_CONFIG="$(cygpath -m /c/Titan/sdk/etc/luarocks/config-5.5.lua)"
/c/Titan/sdk/bin/luarocks.exe install titan-0.7.3-1.src.rock
```

```powershell
# PowerShell
$env:LUAROCKS_CONFIG = "C:/Titan/sdk/etc/luarocks/config-5.5.lua"
```

## The Lua DLL and C helpers

Titan builds `lua55.dll` from unmodified Lua 5.5.1 sources with
`-DLUA_BUILD_AS_DLL` and `-Wl,--export-all-symbols` so generated Titan code
can import both public and internal Lua symbols. Any Lua 5.5.1 DLL built the
same way with default numeric settings is compatible.

Titan's own generated code, probes, and runtime compile with explicit
`__declspec(dllimport)` definitions for `LUAI_FUNC` and `LUAI_DDEC`. Your
`--c-source` C helpers do **not** receive those definitions and compile under
stock Lua conventions:

- Public `lua_*` / `luaL_*` calls work out of the box.
- To export a `luaopen_*` or other `LUALIB_API` symbol from a `--c-source`
  helper, define `LUA_LIB` or mark it `__declspec(dllexport)` (without
  `LUA_LIB`, stock `LUAMOD_API` expands to `dllimport`).

## Compile and distribute programs

The installed compiler launcher is `bin/titanc.exe`, which resolves its sibling
`bin/titanc-driver.exe` and SDK root relative to its own executable path
(ignoring `LUA_INIT`, `LUA_PATH`, and `LUA_CPATH`), so a moved SDK reports its
new root from `titanc --print-root` when `TITAN_ROOT` is unset.

```sh
titanc --incremental -o out/app --exe out/app/bin/app.exe app.main
```

Windows output layout and limits:

| Build kind | Outputs under `-o out` |
| --- | --- |
| Library (`titanc -o out a.b`) | Single DLL provider `out/a/b.dll` (no `.a` provider; `--static` is unsupported; external installed-source dependencies are checked without being embedded). |
| Standalone or `--test` program | Single executable `out/bin/<logical-module>.exe` (folder roots add `__main`), with all app-owned source modules (including dependencies compiled from installed source for prebuilt library DLLs) linked directly into the `.exe`—no per-app `.dll` is emitted. External compiled library DLLs (such as `titan.dll` and installed third-party `.dll` providers) load lazily along the runtime Titan path. |
| Program with `--exe PATH` | Single executable at `PATH` (`.exe` appended case-insensitively if missing); no companion application DLL is created. |

- **Deployment:** Ship `lua55.dll` and native dependency DLLs—including the
  two OpenSSL runtime DLLs installed in your SDK's `bin/` directory (for
  example `libcrypto-4-x64.dll`/`libssl-4-x64.dll` for MSYS2 OpenSSL 4 and
  `OPENSSL_MODE=bundled`, or `libcrypto-3-x64.dll`/`libssl-3-x64.dll` for
  OpenSSL 3)—in `bin/` beside executables, and external Titan library DLLs
  (including `titan.dll` and any third-party library `.dll` providers) in
  `lib/titan/0.7/` next to `bin/` (matched by the default runtime
  [Titan path](toolchain.md#the-titan-path), `!;!/../lib/titan/0.7`). During
  development, the SDK fallback runs `titanc.exe` (or `TITANC`) resolved from
  `PATH` only, never the current directory.
- **Two test binaries in one `-o`:** Because Windows test builds link a single
  `.exe` with no per-app provider DLL, test binaries sharing a first root can
  share one `-o` directory when given distinct `--exe` paths.
- **UTF-8 and long paths:** Every program gets a default manifest that selects the
  UTF-8 code page, so command-line arguments and Windows ANSI APIs use UTF-8, and
  that declares support for long paths. (Paths of 260 characters or more also need
  the `LongPathsEnabled` setting in Windows, which is off by default.)
  To use your own manifest, compile it with
  `llvm-rc` and pass the result, for example `--ldflag=app.res`; it replaces the
  default. Resources without a manifest, such as an icon, are added to the default.
- **Rebuilding a running program:** `titanc` can replace a program while it runs.
  The old one keeps running, and its file stays in a `.titan-stage-*` directory
  beside the new one until you build again after it exits. Close programs that use
  a provider DLL before replacing the DLL.
- **Staging directories:** An interrupted build may also leave `.titan-stage-*`
  directories. The next build with the same output removes them. Directories left
  by Titan 0.7.0 have to be deleted by hand, once no build is running.
- **Packaging and uninstalling:** Run `mingw32-make -f Makefile.win binary-rock
  PREFIX=/c/Titan/sdk` to package a Titan binary rock, and `titan-uninstall`
  (after closing Titan consumers) to remove Titan while preserving Lua and
  LuaRocks. Third-party Titan module rocks stage only provider DLLs under
  `dist/modules/` (no `.lib` Titan provider; optional native link inputs go
  under `dist/lib/`), invoke `titan-install.bat --path "$(PREFIX)"` in their
  Windows `post_install` hook, and remove cleanly with
  `titan-uninstall ROCK [VERSION]` after closing consumers holding mapped DLLs;
  see [Packaging and distributing modules with LuaRocks](modules.md#packaging-and-distributing-modules-with-luarocks).

## Build for the browser

Run browser builds from the MSYS2 CLANG64 shell (not `cmd` or PowerShell).
Install Node 26+, and set `TITAN_NODE` (or put Node 26+ first on `PATH`).
Installing `titan-browser` [downloads](installation.md#the-browser-lua-and-sdk)
`wasi-sdk` 34 and Binaryen `version_134.a`, unless `WASI_SDK_PATH` and
`BINARYEN_ROOT` or `WASM_OPT` name yours. Their programs need the
[Microsoft Visual C++ Redistributable](https://aka.ms/vs/17/release/vc_redist.x64.exe)
for x64, which Windows does not include; without it, the build stops before the
download and says so. With
`LUAROCKS_CONFIG` pointing at your SDK's `config-5.5.lua`, install
`titan-browser-0.7.3-1.src.rock` with LuaRocks:

```sh
export LUAROCKS_CONFIG="$(cygpath -m "$PREFIX/etc/luarocks/config-5.5.lua")"
"$PREFIX/bin/luarocks.exe" --lua-version=5.5 --tree="$PREFIX" install titan-browser-0.7.3-1.src.rock
titanc --target browser -o out-browser --exe out-browser/app.mjs app
sh "$PREFIX/lib/titan-browser/0.7/titan-browser-run" out-browser/app.mjs
```

From a Titan source checkout, you can run the underlying Make targets directly:

```sh
make -f Makefile.win lua-browser PREFIX="$PREFIX"
make -f Makefile.win browser-sdk PREFIX="$PREFIX"
```

Keep `TITAN_BUILD_PROFILE` consistent between `luarocks.exe install titan-browser`
(or `make -f Makefile.win browser-sdk`) and consumer links. For Chromium runs,
set `TITAN_CHROME` to the headless browser executable. See
[WebAssembly and the browser target](browser-target.md).

## Long double on worker threads

Windows initializes new OS threads with 53-bit x87 precision rather than the
main thread's 64-bit `long double` precision. Titan automatically restores
64-bit precision before each work item in
[`Lua:run_async`](standard-library-lua.md#asynchronous-execution),
[`sqlite3`](standard-library-sqlite3.md), and
[`thread`](standard-library-thread.md) / `Group` workers. A raw C callback
passed to `async.run_foreign`, `uv.queue_work`, or `uv.thread_create` runs
with the thread's native state; call `_fpreset()` from `<float.h>` at entry if
it relies on 64-bit `long double`.

## Symbolic links

Creating symbolic links on Windows requires Developer Mode or the symlink
privilege. Some Windows builds also block following links created by
non-administrator accounts: `fs.stat`, `fs.realpath`, and `fs.open` then raise
`async.OperationError` (`UNKNOWN`), while `fs.lstat` still inspects the link
itself.

## Validate an installation

Use a separate validation prefix on a local NTFS drive and set
`LC_ALL=C.UTF-8` so MSYS2 path utilities preserve non-ASCII paths:

```sh
export LC_ALL=C.UTF-8
mingw32-make -f Makefile.win test PREFIX=/c/Titan/sdk-validation
```

This builds and runs the native standard-library test suite and compiler specs
under the `validation` profile (`TITAN_JOBS` defaults to `4` and `MAKEFLAGS`
is ignored). For separate build/run targets, filtering, and known platform
boundaries, see [Windows build](../implementation/windows-build.md).
