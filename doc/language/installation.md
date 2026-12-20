# Installing Titan on Linux and macOS

The default installation puts three components under one absolute `PREFIX`
directory chosen for your project:

- **Lua 5.5.1 from Titan's fork** ([release `v5.5.1-1`](https://github.com/mascarenhas/lua-5.5.1/releases/tag/v5.5.1-1)),
  which installs `liblua.a` built with `-fPIC` alongside matching internal and
  public headers.
- **Stock LuaRocks 3.13.0**, configured for that Lua and prefix.
- **Titan**, built and installed via `luarocks install titan`.

For Windows, see [Installing and using Titan on Windows](windows-build.md).

## The default installation

Install the packages in [Requirements](#requirements) first, then build Lua
and LuaRocks into your prefix and install Titan. On macOS, replace
`linux-readline` with `macosx` (see [Readline on macOS](#readline-on-macos)):

```sh
export PREFIX="$HOME/.local/titan/my-project"

# 1. Lua 5.5.1 from Titan's fork
curl -fL -o lua-titan.tar.gz https://github.com/mascarenhas/lua-5.5.1/archive/refs/tags/v5.5.1-1.tar.gz
tar zxf lua-titan.tar.gz
(cd lua-5.5.1-5.5.1-1 &&
  make linux-readline PREFIX="$PREFIX" &&
  make install PREFIX="$PREFIX")

# 2. Stock LuaRocks 3.13.0
curl -fLO https://luarocks.github.io/luarocks/releases/luarocks-3.13.0.tar.gz
tar zxf luarocks-3.13.0.tar.gz
(cd luarocks-3.13.0 &&
  ./configure --prefix="$PREFIX" --rocks-tree="$PREFIX" --with-lua="$PREFIX" --force-config &&
  make && make install)

# 3. Titan from LuaRocks
export PATH="$PREFIX/bin:$PATH"
luarocks install titan
titanc --print-root
```

Keep `$PREFIX/bin` first on `PATH` so `lua`, `luarocks`, and `titanc` all come
from the same installation. `titanc --print-root` prints `$PREFIX` when the
installation is ready.

### Why Titan uses a Lua fork

Titan's runtime and LLVM-compiled modules bind directly against Lua 5.5.1's
internal object layout and link against `liblua.a`. Titan's fork of Lua 5.5.1
makes two packaging changes:

1. **Installed internals and `-fPIC`:** `make install` installs the matching
   `.c`/`.h` sources in `$PREFIX/src/lua-5.5.1/` alongside `liblua.a`, and
   compiles with `-fPIC` on Unix even when `MYCFLAGS` is set so `liblua.a` can
   link into shared objects.
2. **Executable-relative `!` paths on Unix:** As stock Lua does on Windows,
   the fork expands `!` in Lua module paths to the running executable's
   directory (resolved via `/proc/self/exe` on Linux or `_NSGetExecutablePath`
   on macOS) and roots defaults at `!/../`. `<root>/bin/lua` therefore finds
   its modules under `<root>/share/lua/5.5` and `<root>/lib/lua/5.5` even
   through symlinks.

LuaRocks itself is unmodified.

### Requirements

| Requirement | Needed for |
| --- | --- |
| LLVM and Clang 23.1, LLD (`ld.lld`), `llvm-ar`, `llvm-ranlib`, `make` | Building Titan (`llvm-worker` and `query` host bridges), compiling C helpers (`--c-source`), and linking native executables and providers. |
| Node 26+ with WebAssembly JSPI | Bootstrapping `titan-0.7.0-1.src.rock` and `titan-browser-0.7.0-1.src.rock` from the embedded portable compiler, and `titan-browser-run` (`TITAN_NODE` or `PATH`). |
| CMake | Building bundled libuv. |
| `curl` or `wget`, `tar`, `sha256sum` or `shasum` | Downloading, verifying, and unpacking sources. |
| Readline development files | Lua's `linux-readline` and `macosx` targets. |
| OpenSSL 3.0+ development files and `pkg-config` | System OpenSSL 3+ mode for `titan.ssl`. |
| `git` | Cloning checkouts and updating the `lua-5.5.1` submodule. |
| `wasi-sdk` 34 and Binaryen `version_133` | Only for `--target browser` and [the browser Lua and SDK](#the-browser-lua-and-sdk). |
| JSPI-capable Chrome or Chromium headless shell | Only for browser-engine runs via `titan-browser-run`. |

Package-manager commands for the core prerequisites (plus LLVM/Clang 23.1,
LLD, and Node 26+ from your distribution, Homebrew, or upstream toolchains):

```sh
# Ubuntu/Debian
sudo apt-get install build-essential cmake curl git libreadline-dev libssl-dev pkg-config

# Fedora
sudo dnf install clang lld llvm-devel clang-devel make cmake curl git readline-devel openssl-devel pkgconf-pkg-config

# macOS (curl, tar, shasum, and git come with Xcode Command Line Tools)
xcode-select --install
brew install llvm cmake readline openssl@3 pkgconf
```

The `titan-0.7.0-1.src.rock` source rock bundles the SHA-256-verified portable
WebAssembly bootstrap compiler (`bootstrap/verified/bundle/`) together with
its pinned C dependency tarballs (libuv 1.53.0, llhttp 9.4.4, SQLite 3.54.1,
and libbacktrace) and builds the self-hosted native compiler, runtime, and
standard library offline without requiring a prior Titan installation.
`titan-0.7.0-1.rockspec` depends only on `lua ~> 5.5`,
`luafilesystem >= 1.9.0`, and `luv >= 1.52.1`—it requires **no** legacy Lua
compiler rocks (`lpeglabel`, `inspect`, or `argparse`).

## Choosing the prefix

`PREFIX` must be an absolute, writable path. Use a separate prefix per project
or build configuration, and keep `PREFIX` (Lua and LuaRocks) equal to
`ROCKS_TREE` (Titan's rock, SDK, and standard library) for the standard
layout.

- **Moving a prefix:** `bin/titanc` is a native launcher that resolves its
  sibling `bin/titanc-driver` and default SDK root relative to its own
  executable path, so executable-relative `!` paths follow a moved directory
  when `TITAN_ROOT` is unset. Set `TITAN_ROOT` explicitly if you split the
  compiler binary from its rocks tree.
- **Versions and ABI 3:** Titan `0.7.0` uses library series `0.7` in paths
  such as `lib/titan/0.7` and `TITAN_PATH_0_7`, and uses **ABI 3**. Patch
  releases in the same series share that namespace and stay compatible when
  the ABI (`TITAN_ABI_VERSION`), target-pack facts, and (for browser
  companions) the pinned `wasi-sdk` and Binaryen versions do not change.
  `--incremental` objects compiled from source rebuild after a compiler or
  target-pack change because their certificates hash the compiler and pack
  build keys. Upgrading from `0.6.x` (ABI 2) to `0.7.0` (ABI 3) requires a
  fresh prefix and recompiling installed providers (Titan `0.7.0` compiles
  existing `0.6.7` source modules without source changes).
- **Reinstalling:** Reinstall with `luarocks install --force titan` to replace
  installed compiler files, target packs, and SDK receipts atomically. Always
  install into a fresh prefix when upgrading across ABI-breaking releases.

## Other installation types

### From a Git checkout

There are two ways to build Titan 0.7.0 from source:

1. **Packed release source rocks (recommended on Linux, macOS, and Windows):**
   `titan-0.7.0-1.src.rock` and `titan-browser-0.7.0-1.src.rock` (installed via
   `luarocks install titan` / `luarocks install titan-browser` or from local
   `.src.rock` archives) embed the verified `bootstrap/verified/` portable seed,
   pinned `SEED_SHA256` lock, and C dependency tarballs, so they build offline
   with no separate bootstrap step.
2. **A bare Git checkout:** Git tracks only the minimal S1 bootstrap sources
   (`bootstrap/s1/`), never the compiled `bootstrap/verified/` bundle or
   downloaded `distfiles/`. On Linux x64 (with LLVM/Clang 23.1, LLD, `wasi-sdk`
   34 in `WASI_SDK_PATH`, Binaryen 133 in `BINARYEN_ROOT`, and Node 26+
   configured), export `WASI_SDK_PATH` and `WASM_OPT`, run the out-of-tree
   7-stage bootstrap (`make bootstrap-full`) into an external temporary
   workspace, copy and verify `bootstrap/verified/`, and pass its `SEED_SHA256`
   lock to `make all` / `make install` (on macOS or Windows, supply a verified
   `bootstrap/verified/` bundle + `SEED_SHA256` + `make distfiles` instead, as
   in `.github/workflows/ci.yml`):

<!-- doc-check: setup=checkout -->
```sh
git clone --recurse-submodules https://github.com/mascarenhas/titan
cd titan
export PREFIX="$HOME/.local/titan/my-project"
export WASI_SDK_PATH="${WASI_SDK_PATH:?set WASI_SDK_PATH to wasi-sdk 34}"
export WASM_OPT="${WASM_OPT:-${BINARYEN_ROOT:?set BINARYEN_ROOT or WASM_OPT to Binaryen 133}/bin/wasm-opt}"
make lua PREFIX="$PREFIX"
export PATH="$PREFIX/bin:$PATH"
make luarocks luarocks-deps luarocks-browser-deps PREFIX="$PREFIX"
make bootstrap-distfiles PREFIX="$PREFIX"
work="$(mktemp -d)"
make bootstrap-full BOOTSTRAP_PATH="$PATH" BOOTSTRAP_WORK="$work/proof" BOOTSTRAP_DISTFILES="$PWD/distfiles"
rm -rf bootstrap/verified && mkdir -p bootstrap/verified
cp -a "$work/proof/verified/." bootstrap/verified/
export SEED_SHA256="$(node -p 'JSON.parse(require("fs").readFileSync("bootstrap/verified/proof.json","utf8")).manifest')"
node scripts/seed_integrity.mjs verify bootstrap/verified/bundle bootstrap/verified/manifest.json "$SEED_SHA256"
make all PREFIX="$PREFIX" SEED_SHA256="$SEED_SHA256"
make install PREFIX="$PREFIX"
```

- `make lua` selects `linux-readline` on Linux, `macosx` on macOS, and `linux`
  elsewhere (`LUA_PLATFORM` overrides). Pass custom Lua build flags via
  `LUA_MYCFLAGS`, `LUA_MYLDFLAGS`, `LUA_MYLIBS`, `LUA_CC`, `LUA_AR`, and
  `LUA_RANLIB`.
- `make lua` and `make luarocks` skip rebuilding if `$PREFIX/bin/lua` or
  `$PREFIX/bin/luarocks` already exists. Clean Lua's objects and remove the
  installed binary before rebuilding Lua with different flags or tools.
- `BOOTSTRAP_WORK` must be a nonexistent path outside the Git checkout;
  `make bootstrap-update` is an optional separate target for exporting the
  verified bundle to another external directory. To pack release `.src.rock`
  archives from the verified bundle, see `scripts/pack_source_rocks.mjs`.

### OpenSSL

`titan.ssl` links against system OpenSSL 3.0+ discovered through `pkg-config`
(`OPENSSL_PKG_CONFIG` overrides the `pkg-config` binary) and records the
exported system libraries (`ssl`, `crypto`, `rt`) in `titan.a`'s provider
metadata so `--static` executables link them automatically. With no CA
override, TLS clients use OpenSSL's compiled default certificate paths; see
[TLS standard library](standard-library-ssl.md) for explicit CA files.

### Readline on macOS

Homebrew's `readline` formula is keg-only. Supply its include and library
paths when building Lua (the fork adds `-fPIC` automatically):

```sh
(cd lua-5.5.1-5.5.1-1 &&
  make macosx PREFIX="$PREFIX" \
    MYCFLAGS="-I$(brew --prefix readline)/include" \
    MYLDFLAGS="-L$(brew --prefix readline)/lib" &&
  make install PREFIX="$PREFIX")
```

In a Git checkout, pass the same flags to `make lua` as `LUA_MYCFLAGS` and
`LUA_MYLDFLAGS`.

### Without Readline

On Linux, build Lua's `linux` target instead of `linux-readline` (or pass
`LUA_PLATFORM=linux` to `make lua` in a checkout).

### A stock Lua tree

On Linux and macOS, compiled Titan modules load in an unmodified stock Lua
5.5.1 interpreter built with default numeric settings; see
[Running with a stock Lua](toolchain.md#running-with-a-stock-lua). When
building a standalone `liblua.a` to link into shared objects, compile it with
`MYCFLAGS=-fPIC` (Titan's fork adds `-fPIC` automatically).

### Toolchain overrides and parallelism

Titan 0.7.0 uses LLVM/Clang 23.1, LLD (`ld.lld`), and `llvm-ar` for C FFI
queries, `--c-source` C helpers, and linking. Override tool locations with
`TITAN_CLANG`, `TITAN_LLD`, `TITAN_AR`, `TITAN_CLANG_RESOURCES`,
`TITAN_LLVM_WORKER`, `TITAN_CLANG_WORKER`, and `TITAN_SYSTEM_INCLUDES` (see
[Environment variables](toolchain.md#environment-variables) and
[Build profiles](toolchain.md#build-profiles)).

`TITAN_JOBS` (or `titanc -j N`, default `4`) bounds concurrent module
compilations within one `titanc` invocation.

### A separate rocks tree

On Unix, you can install Titan into a separate `ROCKS_TREE` while keeping Lua
and LuaRocks in `PREFIX`:

```sh
luarocks --tree "$HOME/titan-tree" install titan
```

Because Lua's default paths point to `PREFIX`, configure the environment as
shown in [How Titan finds its installation](#how-titan-finds-its-installation).
In a checkout, pass `ROCKS_TREE=...` to Make publishing targets as well.
Windows requires `PREFIX` and `ROCKS_TREE` to be identical.

### A debug (validation) installation

The `validation` profile compiles Titan modules at LLVM `O0`, compiles C
helpers with `-O0 -g`, and emits frame-preserving traces. Always give it its
own prefix:

```sh
TITAN_BUILD_PROFILE=validation make lua luarocks PREFIX="$PWD/.lua-validation"
TITAN_BUILD_PROFILE=validation .lua-validation/bin/luarocks install --force titan-0.7.0-1.src.rock
```

The installed target pack (`lib/titan/0.7/target.tpk`) and
`lib/titan/0.7/build-profile` record the active profile. See
[Build profiles](toolchain.md#build-profiles).

### The browser Lua and SDK

Targeting WebAssembly (`titanc --target browser`) requires **`wasi-sdk` 34**
(LLVM 23.1), **Binaryen `version_133`** (`wasm-opt`), Node 26+ with JSPI, and
the `titan-browser` SDK in the same prefix as Titan (plus headless
Chrome/Chromium for browser-engine runs with `titan-browser-run`). Plain
`luarocks install titan` never requires `wasi-sdk` or Binaryen.

After installing `titan` and making `wasi-sdk` 34, Binaryen `version_133`, and
Node 26+ available (for example, by setting `WASI_SDK_PATH` and
`BINARYEN_ROOT`, or placing their `bin` directories on `PATH`), install
`titan-browser`:

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-34.0
export BINARYEN_ROOT=/path/to/binaryen-version_133
luarocks install titan-browser
```

From a seeded Git checkout (with `bootstrap/verified/`, `SEED_SHA256`,
`luarocks-browser-deps`, `WASI_SDK_PATH`, `BINARYEN_ROOT`, and Node 26+
configured), build and publish the ABI 3 browser SDK into `$PREFIX`
(`bootstrap_sdk.mjs` builds the browser Lua archive via `scripts/lua_browser.sh`
inside its own isolated base; `make lua-browser` is also available as an
optional standalone target):

<!-- doc-check: run -->
```sh
make browser-sdk PREFIX="$PREFIX" SEED_SHA256="$SEED_SHA256"
make install-browser-sdk PREFIX="$PREFIX"
```

`titan-browser` (`titan-browser-0.7.0-1.src.rock`) depends on the matching
`titan` release (`titan == 0.7.0-1`) plus `lpeglabel >= 1.6.2` and
`argparse >= 0.7.0` for the bundled `titan-dts-gen` `.d.ts` binding generator.
It inherits `TITAN_BUILD_PROFILE` (`production` by default; set
`TITAN_BUILD_PROFILE=validation` for a validation prefix) and installs into
the active rocks tree (pass `--tree "$ROCKS_TREE"` for a
[separate rocks tree](#a-separate-rocks-tree)).

- Building the browser target pack verifies `wasi-sdk` **34** (any `34.x`
  point release). When `WASI_SDK_PATH` is set, `titanc` locates `clang`,
  `wasm-ld`, and `llvm-ar` under `$WASI_SDK_PATH/bin` (`TITAN_AR` still
  overrides `llvm-ar`, and archive indexing uses `llvm-ar rcsD`). `titanc`
  locates `wasm-opt` from `WASM_OPT`, then `$BINARYEN_ROOT/bin/wasm-opt`,
  then `PATH`, and verifies exact Binaryen **133** (`version_133`).

- `titan-browser-0.7.0-1.src.rock` builds the browser Lua archive, browser
  runtime, `target.tpk` pack, loader, storage worker, SQLite service, runner,
  24-module browser standard library (`titan.a`), and 27-module browser
  compiler library (`titan-compiler.a`) into `lib/titan-browser/0.7/`, and
  installs `bin/titan-dts-gen` (and its `titan-compiler/dts*.lua` modules).
- Reinstall with `luarocks install --force titan-browser` after updating
  `wasi-sdk`, Binaryen, or Titan. Use `luarocks remove titan-browser` to
  unregister the browser rock; removing the installed pack files in
  `lib/titan-browser/0.7/` is tracked by `lib/titan-browser/0.7/sdk-files`.

## What gets installed

All paths live under `ROCKS_TREE` (`PREFIX` in the default layout):

| Path | Contents |
| --- | --- |
| `bin/titanc`, `bin/titanc-driver` | Lightweight native launcher (answers `--print-root` directly without loading providers) and the self-hosted `titanc` compiler driver. |
| `bin/titan-install`, `bin/titan-uninstall` | Module rock publisher and uninstaller. |
| `libexec/titan/0.7/llvm-worker`, `libexec/titan/0.7/query` | Native LLVM 23.1 object/IR worker and Clang 23.1 C-FFI query worker. |
| `lib/titan/0.7/target.tpk` | Sealed target-pack manifest (`TPK\1`) carrying target ABI facts, build profile, runtime archives, startup objects, headers, and SHA-256 asset digests. |
| `lib/titan/0.7/sdk-files` | Plain-text ownership receipt recording every path published for the native SDK pack (used for atomic upgrades and clean removal). |
| `lib/titan/0.7/build-profile` | Installed build profile (`production` or `validation`). |
| `lib/titan/0.7/titan.so`, `lib/titan/0.7/titan.a` | Dynamic and static standard-library providers holding all 26 native standard modules and their private native payloads (`libuv`, `llhttp`, `SQLite`, `LPegLabel`). |
| `lib/titan/0.7/titan-compiler.so`, `lib/titan/0.7/titan-compiler.a` | Dynamic and static providers for the 27-module self-hosted Titan compiler library (usable from Titan or Lua via `require "titan-compiler.*"`). |
| `lib/lua/5.5/titan.so` | Lua support module loaded by `require "titan"` (installs Titan's package searcher; exports only `luaopen_titan`). |
| `src/lua-5.5.1/`, `lib/liblua.a`, `include/` | Matching Lua 5.5.1 sources, static archive, and public headers from the Lua prefix. |
| `share/titan/LICENSE`, `THIRD_PARTY_NOTICES.md`, `LICENSES/` | Titan and third-party license notices. |

Optional `titan-browser` installs add `bin/titan-dts-gen` (plus its Lua
modules under `share/lua/5.5/titan-compiler/`) and `lib/titan-browser/0.7/`
(`target.tpk`, `sdk-files`, `build-profile`, `titan.a`, `titan-compiler.a`,
embedded loader and bridge `.mjs` assets, storage worker, SQLite Wasm service,
`titan-protobuf.mjs`, and `titan-browser-run`), kept separate from
`lib/titan/0.7/`.

## How Titan finds its installation

For an interpreter at `$PREFIX/bin/lua`, Lua expands `!` to `$PREFIX/bin`:

- `package.path` searches `$PREFIX/share/lua/5.5`.
- `package.cpath` searches `$PREFIX/lib/lua/5.5`, where `require "titan"`
  loads Titan's support module and installs Titan's package searcher.
- Titan's runtime default path (`!;!/../lib/titan/0.7`) searches
  `$PREFIX/lib/titan/0.7`, so standard modules load immediately:

```sh
lua -e 'require "titan"; assert(require("titan.string"))'
```

`titanc` selects its SDK root from `TITAN_ROOT` when non-empty, otherwise from
the parent directory of the `titanc` binary (resolved through symlinks).
Compiled programs search `!;!/../lib/titan/0.7` and then fall back once per
Lua state to `TITAN_ROOT` or `titanc --print-root`; see
[The Titan path](toolchain.md#the-titan-path).

When using a [separate rocks tree](#a-separate-rocks-tree), point Lua and
Titan at `ROCKS_TREE` without putting `lib/titan/0.7` on `LUA_CPATH_5_5`:

```sh
export TITAN_ROOT="$ROCKS_TREE"
export LUA_PATH_5_5="$ROCKS_TREE/share/lua/5.5/?.lua;$ROCKS_TREE/share/lua/5.5/?/init.lua;;"
export LUA_CPATH_5_5="$ROCKS_TREE/lib/lua/5.5/?.so;;"
```

See [Running with a stock Lua](toolchain.md#running-with-a-stock-lua) for
unmodified Lua 5.5.1 interpreters, and
[Environment variables](toolchain.md#environment-variables) for `TITAN_ROOT`,
`TITAN_PATH_0_7`, `TITANC`, `TITAN_TARGET_PACK`, and tool overrides.

## Native dependencies

### libuv

Titan builds a pinned, patched static PIC libuv 1.53.0 and carries it inside
`titan.so` and `titan.a`. `titan.so` compiles libuv with `-fvisibility=hidden`
while preserving `UV_EXTERN` default visibility, so public `uv_*` symbols are
exported for dynamic Titan and Lua extensions while internal `uv__*` symbols
stay private.

A compiled Titan extension that uses `foreign import "uv.h"` must import
`"uv"` and leave `uv_*` symbols unresolved—never link `-luv` or embed a second
copy of `libuv.a`:

```text
local uv = import "uv"
foreign import "uv.h"

function libuv_version(): integer
  return ffi.uv_version()
end
```

On Linux, C FFI header queries run Clang in C99 mode (`-std=c99`), so
extensions that directly include `<uv.h>` may need `-D _POSIX_C_SOURCE=200809L`
(or `-D _GNU_SOURCE`) on the `titanc` command line.


Titan opens compiled providers with `RTLD_LAZY | RTLD_GLOBAL`, so the module
initializer loads `titan.so` globally before any Titan call executes `uv_*`.
If Lua loads such an extension directly, preload `titan.uv` first:

```lua
require "titan"
local uv = require "titan.uv"
local extension = require "my.libuv_extension"
```

### llhttp, SQLite, and OpenSSL

`titan.http` and `titan.sqlite3` bundle pinned private builds of llhttp 9.4.4
and SQLite 3.54.1 inside `titan.so` and `titan.a`, keeping their symbols
private. `titan.ssl` links against system OpenSSL 3.0+ (discovered through
`pkg-config`).

## Uninstalling

Run `titan-uninstall` with no arguments from the installation to remove Titan
itself (plain `luarocks remove titan` leaves external SDK and provider files
behind). If `titan-browser` is installed, remove it first with
`luarocks remove titan-browser` so LuaRocks' dependency check allows `titan` to
be removed. `titan-uninstall` asks LuaRocks to remove all installed Titan rock
versions in the tree and, on success, deletes every path recorded in the
`lib/titan/0.7/sdk-files` and `lib/titan-browser/0.7/sdk-files` receipts—leaving
Lua, LuaRocks, dependency rocks, and user archives intact. Pass
`--luarocks PATH` to select a specific LuaRocks executable.

To remove a Titan module rock installed through `titan-install`, pass its rock
name (and optional full rock version) as `titan-uninstall ROCK [VERSION]`; see
[Uninstalling modules](modules.md#uninstalling).

## What each command removes

| Command | Removes |
| --- | --- |
| `titan-uninstall` | Titan rock, native SDK/provider files tracked by `lib/titan/0.7/sdk-files`, and browser SDK files tracked by `lib/titan-browser/0.7/sdk-files` (run `luarocks remove titan-browser` first if `titan-browser` is installed). |
| `titan-uninstall ROCK [VERSION]` | Selected Titan module rock and its `titan-install`-published files under `lib/titan/0.7/`, `lib/titan-browser/0.7/`, `include/`, and `lib/` ([Uninstalling modules](modules.md#uninstalling)). |
| `luarocks remove titan-browser` | The `titan-browser` LuaRocks registration and `bin/titan-dts-gen` (`lib/titan-browser/0.7/` files tracked by `sdk-files` are removed by `titan-uninstall` or `uninstall-browser-sdk`). |
