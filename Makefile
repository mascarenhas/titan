.DELETE_ON_ERROR:
.DEFAULT_GOAL := all

# Titan 0.7.3 (ABI 3) — self-hosted developer, build, packaging, and test tooling.
#
# Release and checkout builds delegate ABI 3 SDK construction to scripts/abi3.mk
# and scripts/bootstrap_sdk.mjs (pinned LLVM/Clang 23.1, LLD, wasi-sdk 34,
# Binaryen 134, Node 26 with JSPI, Lua 5.5.1). Native and browser test suites
# compile and execute directly through the installed ABI 3 `titanc` binary with
# zero Busted, zero LuaCov, and zero Python dependencies.
#
# Run `make help` to list the available targets.

make_shell_quote = '$(subst ','"'"',$(1))'
make_shell_quote_value = '$(subst ','"'"',$(value $(1)))'

TITAN_ABI_VERSION          := 3
TITAN_VERSION              := 0.7.3
TITAN_ROCK_VERSION         := $(TITAN_VERSION)-1
TITAN_VERSION_COMPONENTS   := $(subst ., ,$(TITAN_VERSION))
TITAN_LIBRARY_VERSION      := $(word 1,$(TITAN_VERSION_COMPONENTS)).$(word 2,$(TITAN_VERSION_COMPONENTS))
TITAN_LIBRARY_VERSION_SUFFIX := _$(subst .,_,$(TITAN_LIBRARY_VERSION))

TITAN_TEST_GOALS := test rock-test compiler-test compiler-test-build compiler-test-run \
	compiler-posix-test compiler-host-test compiler-browser-gates-test compiler-ffi-test \
	compiler-cli-test compiler-browser-test compiler-lint compiler-browser-lint compiler-test-inventory \
	runtime-check sanitizer-test browser-stdlib-audit \
	titan-stdlib-test titan-stdlib-test-build titan-stdlib-test-objects titan-stdlib-test-run \
	titan-stdlib-test-run-parallel titan-stdlib-browser-test titan-stdlib-lint titan-stdlib-browser-lint \
	titan-native-coverage titan-native-coverage-build titan-native-coverage-run
TITAN_BUILD_PROFILE ?= $(if $(filter $(TITAN_TEST_GOALS),$(MAKECMDGOALS)),validation,production)
ifneq ($(TITAN_BUILD_PROFILE),production)
  ifneq ($(TITAN_BUILD_PROFILE),validation)
    $(error TITAN_BUILD_PROFILE must be production or validation)
  endif
endif
export TITAN_BUILD_PROFILE

TITAN_VALIDATION_FLAGS := -O0 -fno-lto
TITAN_PROFILE_NATIVE_FLAGS = $(if $(filter validation,$(TITAN_BUILD_PROFILE)),$(TITAN_VALIDATION_FLAGS))
TITAN_PROFILE_HOST_FLAGS = $(if $(filter validation,$(TITAN_BUILD_PROFILE)),-O2 -fno-lto)

ifeq ($(origin PREFIX),undefined)
  _TITAN_PATH_PREFIX := $(shell sh $(call make_shell_quote,$(dir $(lastword $(MAKEFILE_LIST)))scripts/detect_lua_prefix.sh) 2>/dev/null)
  PREFIX := $(if $(filter validation,$(TITAN_BUILD_PROFILE)),$(CURDIR)/.lua-validation,$(if $(strip $(_TITAN_PATH_PREFIX)),$(_TITAN_PATH_PREFIX),/usr/local))
endif
override PREFIX := $(abspath $(PREFIX))
ROCKS_TREE ?= $(PREFIX)
TITAN_INSTALL_TREE := $(if $(strip $(ROCKS_TREE)),$(ROCKS_TREE),$(PREFIX))
TITAN_MAKEFILE_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))

HOST_OS   := $(shell uname -s)
HOST_ARCH := $(shell uname -m)

# Pinned host & bundled dependency versions / digests (audited by scripts/check_bundled_deps.lua
# and compiler_tests.bundled_deps_test against vendor/*/dependencies.tsv & scripts/bootstrap_inputs.tsv).
LUA_VERSION      := 5.5.1
LUA_ABI_VERSION  ?= 5.5
LUA_DIR          := lua-$(LUA_VERSION)
LUA_SOURCE_READY := $(LUA_DIR)/src/lua.h
LUA_BIN          := $(PREFIX)/bin/lua
ROCK_LUA         ?= $(LUA_BIN)
TITAN_LUA        ?= $(ROCK_LUA)

LUAROCKS_VERSION := 3.13.0
LUAROCKS_DIR     := luarocks-$(LUAROCKS_VERSION)
LUAROCKS_TARBALL := $(LUAROCKS_DIR).tar.gz
LUAROCKS_URL     := https://luarocks.github.io/luarocks/releases/$(LUAROCKS_TARBALL)
LUAROCKS_BIN     := $(PREFIX)/bin/luarocks

LIBUV_VERSION    := 1.53.0
LIBUV_SHA256     := cb0d6dd2128d5a95bd242c6cc982a24fe608fa93da57b6b4ec763b0018c53e64
LLHTTP_VERSION   := 9.4.4
LLHTTP_SHA256    := 5600adb1498f82a9c719b8eb19310021737388e0d92362a6d47be532710d3c96
SQLITE3_VERSION  := 3.54.1
SQLITE3_RELEASE  := 3540100
SQLITE3_SHA256   := 926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e
OPENSSL_MODE     ?= system
OPENSSL_VERSION  := 4.1.0
OPENSSL_MIN_VERSION := 3.0.0
OPENSSL_SHA256   := 50c17baf54cb008f6ce42d50deb4b28050a1aad711636cabd4b241c7e90cc2fd
LPEGLABEL_VERSION := 1.6.2-1
LPEGLABEL_COMMIT  := 912b0b9e8641074408ffc2259e069b188e0c717b

ifndef LUA_PLATFORM
  ifeq ($(HOST_OS),Darwin)
    LUA_PLATFORM := macosx
  else ifeq ($(HOST_OS),Linux)
    LUA_PLATFORM := linux-readline
  else
    LUA_PLATFORM := linux
  endif
endif

ifeq ($(origin CC),default)
  CC := clang
endif
CC           ?= clang
ifeq ($(origin AR),default)
  AR := llvm-ar
endif
AR           ?= llvm-ar
RANLIB       ?= llvm-ranlib
LUA_CC       ?= $(CC)
LUA_AR       ?= $(AR) rcu
LUA_RANLIB   ?= $(RANLIB)
LUA_MYCFLAGS ?= $(TITAN_PROFILE_HOST_FLAGS)
LUA_MYLDFLAGS ?= $(TITAN_PROFILE_HOST_FLAGS)
LUA_MYLIBS   ?=

TITAN_NODE   ?= node
TITAN_JOBS   ?= 4
TITAN_MAKE_HIDES_JOBS := $(filter 3.% 4.0 4.1,$(MAKE_VERSION))
TITAN_JOBS_SERIAL_DEFAULT := $(if $(TITAN_MAKE_HIDES_JOBS),$(filter file,$(origin TITAN_JOBS)))
ifneq ($(TITAN_JOBS_SERIAL_DEFAULT),)
TITAN_JOBS := 1
endif
TITAN_OUTPUT_DIR ?= out
TITAN_VERBOSE    ?=
TITAN_VERBOSE_FLAG = $(if $(filter 1,$(TITAN_VERBOSE)),-v)
ABI3_OUTPUT      ?= $(TITAN_OUTPUT_DIR)/abi3
ABI3_BUILDER     ?= scripts/bootstrap_sdk.mjs
ABI3_NATIVE_LABEL := $(if $(filter Darwin,$(HOST_OS)),darwin,linux)
DISTFILES        ?= distfiles

# Guard recursive Make/+ recipes against executing under -n, -q, or -t.
RECURSIVE_WRAPPER_GUARD = titan_mode=; set -f; set -- $$MAKEFLAGS; set +f; \
	for titan_word do case "$$titan_word" in --) break ;; --*) ;; \
	  *[!-BLRSdeijknpqrstvw]*) ;; *) titan_mode=$$titan_mode$$titan_word ;; esac; done; \
	case "$$titan_mode" in *q*) exit 1 ;; *n*|*t*) exit 0 ;; esac;

STDLIB_MODULES := coroutine uv async timer io fs net ssl url http websocket \
	os path peg string math lua iteration gc test reflect sqlite3 json protobuf transfer thread
STDLIB_ROOTS := $(addprefix titan.,$(STDLIB_MODULES))
COMPILER_MODULES := source diagnostic sha256 target syntax parser cmodel bridge clang types \
	checker analysis abi tir verifier lower opt physical metaread metadata backend llvm objects \
	resolver browsertrace build driver lint
COMPILER_ROOTS := $(addprefix titan-compiler.,$(COMPILER_MODULES))

.PHONY: all help lua luarocks luarocks-deps distfiles bootstrap-distfiles sqlite3-sources \
	install install-local rock-build \
	bootstrap-full bootstrap-check bootstrap-update pack-source-rocks \
	compiler-lint compiler-browser-lint compiler-test-inventory \
	compiler-test-build compiler-test-run compiler-test \
	compiler-posix-test compiler-host-test compiler-browser-gates-test compiler-ffi-test \
	compiler-cli-test compiler-browser-test runtime-check sanitizer-test \
	check-titan-test-sdk titan-stdlib-lint titan-stdlib-test-objects \
	titan-stdlib-test-build titan-stdlib-test-run titan-stdlib-test-run-parallel titan-stdlib-test \
	titan-native-coverage-build titan-native-coverage-run titan-native-coverage \
	rock-test test clean clean-lua clean-luarocks distclean FORCE

FORCE:

help: ## Show this help
	@echo "Titan $(TITAN_VERSION) (ABI $(TITAN_ABI_VERSION)) developer tasks:"
	@grep -h -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
	  awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-26s\033[0m %s\n", $$1, $$2}'
	@echo
	@echo "Prerequisites: LLVM/Clang 23.1+, LLD, CMake, Node 26 (JSPI), OpenSSL >= $(OPENSSL_MIN_VERSION),"
	@echo "and for browser targets wasi-sdk 34 + Binaryen 134. Zero Python required."
	@echo "Standalone prefix setup:"
	@echo "  make lua luarocks PREFIX=/path"
	@echo "  export PATH=/path/bin:\$$PATH"
	@echo "  luarocks make titan-$(TITAN_ROCK_VERSION).rockspec"

lua: ## Build and install Lua 5.5.1 unless PREFIX/bin/lua already exists
	@$(RECURSIVE_WRAPPER_GUARD) set -e; if test ! -f "$(LUA_BIN)"; then \
	  test -f "$(LUA_SOURCE_READY)" || { \
	    echo "ERROR: Lua source is missing; initialize the Lua submodule." >&2; \
	    echo "Run: git submodule update --init --recursive" >&2; exit 1; \
	  }; \
	  $(MAKE) -C "$(LUA_DIR)" $(LUA_PLATFORM) PREFIX="$(PREFIX)" \
	    CC=$(call make_shell_quote,$(LUA_CC)) \
	    AR=$(call make_shell_quote,$(LUA_AR)) \
	    RANLIB=$(call make_shell_quote,$(LUA_RANLIB)) \
	    MYCFLAGS=$(call make_shell_quote,$(LUA_MYCFLAGS)) \
	    MYLDFLAGS=$(call make_shell_quote,$(LUA_MYLDFLAGS)) \
	    MYLIBS=$(call make_shell_quote,$(LUA_MYLIBS)); \
	  $(MAKE) -C "$(LUA_DIR)" install PREFIX="$(PREFIX)"; \
	fi

luarocks: lua ## Install LuaRocks 3.13.0 unless PREFIX/bin/luarocks already exists
	@$(RECURSIVE_WRAPPER_GUARD) set -e; if test ! -f "$(LUAROCKS_BIN)"; then \
	  if test ! -f "$(LUAROCKS_DIR)/configure"; then \
	    $(MAKE) --no-print-directory -f $(call make_shell_quote,$(firstword $(MAKEFILE_LIST))) "$(LUAROCKS_TARBALL)"; \
	    tar zxf "$(LUAROCKS_TARBALL)"; \
	  fi; \
	  (cd "$(LUAROCKS_DIR)" && ./configure --prefix="$(PREFIX)" \
	    --rocks-tree="$(PREFIX)" --with-lua="$(PREFIX)" --force-config); \
	  $(MAKE) -C "$(LUAROCKS_DIR)" LUA_DIR="$(PREFIX)"; \
	  $(MAKE) -C "$(LUAROCKS_DIR)" install LUA_DIR="$(PREFIX)"; \
	fi

$(LUAROCKS_TARBALL):
	@echo "==> Downloading $(LUAROCKS_URL)"
	@if command -v curl >/dev/null 2>&1; then \
	  curl -fL -o "$@" "$(LUAROCKS_URL)"; \
	elif command -v wget >/dev/null 2>&1; then \
	  wget -O "$@" "$(LUAROCKS_URL)"; \
	else \
	  echo "ERROR: need 'curl' or 'wget' to download LuaRocks" >&2; exit 1; \
	fi

luarocks-deps: luarocks ## Install pinned Lua rocks that only development scripts and tests use (luafilesystem, luv)
	@"$(LUAROCKS_BIN)" --lua-version=$(LUA_ABI_VERSION) --tree="$(TITAN_INSTALL_TREE)" install luafilesystem 1.9.0-1
	@"$(LUAROCKS_BIN)" --lua-version=$(LUA_ABI_VERSION) --tree="$(TITAN_INSTALL_TREE)" install luv 1.53.0-1

distfiles: ## Fetch and SHA-256-verify the pinned C SDK distfiles into DISTFILES (zero Python)
	@$(call make_shell_quote,$(TEST_LUA)) -E scripts/fetch_distfiles.lua sdk $(call make_shell_quote,$(DISTFILES))

bootstrap-distfiles: ## Fetch and SHA-256-verify all pinned historical S0 + C SDK bootstrap distfiles into DISTFILES
	@$(call make_shell_quote,$(TEST_LUA)) -E scripts/fetch_distfiles.lua bootstrap $(call make_shell_quote,$(DISTFILES))

sqlite3-sources: distfiles ## Extract verified sqlite-autoconf-$(SQLITE3_RELEASE)/sqlite3.c for browser storage unit tests
	@set -e; \
	if test ! -f "sqlite-autoconf-$(SQLITE3_RELEASE)/sqlite3.c"; then \
	  tar -xzf $(call make_shell_quote,$(DISTFILES)/sqlite-autoconf-$(SQLITE3_RELEASE).tar.gz); \
	fi; \
	test -f "sqlite-autoconf-$(SQLITE3_RELEASE)/sqlite3.c"

# ---------------------------------------------------------------------------
# ABI 3 SDK build, install, bootstrap proof, and release packaging
# ---------------------------------------------------------------------------
all: ## Build the native ABI 3 compiler, runtime, and standard library via scripts/abi3.mk
	+$(MAKE) -f scripts/abi3.mk all \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ROCK_LUA=$(call make_shell_quote,$(ROCK_LUA)) \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  TITAN_BUILD_PROFILE=$(call make_shell_quote,$(TITAN_BUILD_PROFILE)) \
	  TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  ABI3_BUILDER=$(call make_shell_quote,$(ABI3_BUILDER)) \
	  DISTFILES=$(call make_shell_quote,$(DISTFILES)) \
	  SEED_SHA256=$(call make_shell_quote,$(SEED_SHA256))

rock-build: all

ifneq ($(strip $(INST_PREFIX)),)
install: ## Stage the built ABI 3 native compiler, SDK, and standard library for LuaRocks
	+$(MAKE) -f scripts/abi3.mk install \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  INST_PREFIX=$(call make_shell_quote,$(INST_PREFIX)) \
	  INST_BINDIR=$(call make_shell_quote,$(INST_BINDIR)) \
	  INST_LIBDIR=$(call make_shell_quote,$(INST_LIBDIR))
else
install: ## Publish the built ABI 3 native compiler, SDK, and standard library into PREFIX
	rm -rf $(call make_shell_quote,$(ABI3_OUTPUT)/$(ABI3_NATIVE_LABEL)/pkg)
	+$(MAKE) -f scripts/abi3.mk install \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  INST_PREFIX=$(call make_shell_quote,$(ABI3_OUTPUT)/$(ABI3_NATIVE_LABEL)/pkg) \
	  INST_BINDIR=$(call make_shell_quote,$(TITAN_INSTALL_TREE)/bin) \
	  INST_LIBDIR=$(call make_shell_quote,$(TITAN_INSTALL_TREE)/lib/lua/5.5)
	$(call make_shell_quote,$(ROCK_LUA)) -E $(call make_shell_quote,$(ABI3_OUTPUT)/$(ABI3_NATIVE_LABEL)/pkg/installer/titan_install.lua) publish \
	  $(call make_shell_quote,$(ABI3_OUTPUT)/$(ABI3_NATIVE_LABEL)/pkg) $(call make_shell_quote,$(TITAN_INSTALL_TREE)) \
	  $(call make_shell_quote,$(PREFIX)) $(call make_shell_quote,$(LUAROCKS_BIN))
endif

install-local: ## Sequentially build and publish the native ABI 3 SDK into PREFIX (safe under -j)
	+@$(RECURSIVE_WRAPPER_GUARD) \
	$(MAKE) --no-print-directory all && $(MAKE) --no-print-directory install

bootstrap-full: ## Run the offline 7-stage ABI 3 fixed-point bootstrap proof (Linux x64)
	+$(MAKE) -f scripts/abi3.mk bootstrap-full \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  BOOTSTRAP_WORK=$(call make_shell_quote,$(BOOTSTRAP_WORK)) \
	  BOOTSTRAP_DISTFILES=$(call make_shell_quote,$(BOOTSTRAP_DISTFILES))

bootstrap-check: ## Verify a completed ABI 3 fixed-point bootstrap proof
	+$(MAKE) -f scripts/abi3.mk bootstrap-check \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  BOOTSTRAP_WORK=$(call make_shell_quote,$(BOOTSTRAP_WORK)) \
	  BOOTSTRAP_DISTFILES=$(call make_shell_quote,$(BOOTSTRAP_DISTFILES)) \
	  BOOTSTRAP_VERIFIED=$(call make_shell_quote,$(BOOTSTRAP_VERIFIED)) \
	  BOOTSTRAP_PROOF_SHA256=$(call make_shell_quote,$(BOOTSTRAP_PROOF_SHA256)) \
	  BOOTSTRAP_ROCKS=$(call make_shell_quote,$(BOOTSTRAP_ROCKS))

bootstrap-update: ## Promote a verified bootstrap bundle into BOOTSTRAP_DEST
	+$(MAKE) -f scripts/abi3.mk bootstrap-update \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  BOOTSTRAP_DEST=$(call make_shell_quote,$(BOOTSTRAP_DEST)) \
	  BOOTSTRAP_VERIFIED=$(call make_shell_quote,$(BOOTSTRAP_VERIFIED)) \
	  BOOTSTRAP_PROOF_SHA256=$(call make_shell_quote,$(BOOTSTRAP_PROOF_SHA256))

pack-source-rocks: ## Pack and audit titan-0.7.3-1.src.rock and titan-browser-0.7.3-1.src.rock (Linux x64)
	$(call make_shell_quote,$(TITAN_NODE)) scripts/pack_source_rocks.mjs pack \
	  $(call make_shell_quote,$(BOOTSTRAP_ROCKS)) \
	  $(call make_shell_quote,$(BOOTSTRAP_VERIFIED)) \
	  $(call make_shell_quote,$(BOOTSTRAP_PROOF_SHA256)) \
	  $(call make_shell_quote,$(BOOTSTRAP_DISTFILES)) \
	  $(call make_shell_quote,$(PREFIX)) \
	  $(call make_shell_quote,$(BOOTSTRAP_MIRROR))

include $(TITAN_MAKEFILE_DIR)scripts/browser.mk

# ---------------------------------------------------------------------------
# ABI 3 self-hosted compiler & stdlib test suites
# ---------------------------------------------------------------------------
TITAN_TEST_MODULE_MANIFEST := $(TITAN_MAKEFILE_DIR)spec/support/stdlib_test_modules.mk
include $(TITAN_TEST_MODULE_MANIFEST)
TITAN_COMPILER_TEST_MANIFEST := $(TITAN_MAKEFILE_DIR)spec/support/compiler_test_modules.mk
include $(TITAN_COMPILER_TEST_MANIFEST)

TEST_TITANC ?= $(if $(wildcard $(PREFIX)/bin/titanc),$(call make_shell_quote,$(PREFIX)/bin/titanc),titanc)
TEST_LUA    ?= $(if $(wildcard $(PREFIX)/bin/lua),$(PREFIX)/bin/lua,lua)
TITAN_TEST_INSTALL_ROOT ?= $(shell $(TEST_TITANC) --print-root 2>/dev/null)
TITAN_FILTER ?=
TITAN_TEST_TIMEOUT ?= 1200
TITAN_TEST_JOBS    ?= 4

TITAN_COMPILER_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/compiler-tests
TITAN_COMPILER_TEST_EXECUTABLE := $(TITAN_COMPILER_TEST_BUILD_DIR)/compiler_tests_bin
TITAN_COMPILER_BROWSER_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/compiler-browser-tests
TITAN_COMPILER_TEST_INCLUDES := -I $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests/execution))

TITAN_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/tests
TITAN_TEST_EXECUTABLE := $(TITAN_TEST_BUILD_DIR)/$(TITAN_STDLIB_TEST_PROGRAM_OUTPUT)
TITAN_TEST_RUN_LOG ?= $(TITAN_TEST_BUILD_DIR)/stdout.log
ifeq ($(origin TITAN_TEST_RUN_LOG),file)
TITAN_TEST_RUN_ROOTS := $(TITAN_TEST_BUILD_DIR)/roots.txt
else
TITAN_TEST_RUN_ROOTS = $(TITAN_TEST_RUN_LOG).roots
endif
TITAN_TEST_EXTRA_LINK_FLAGS ?=
TITAN_TEST_FEATURE_DEFINES := $(if $(filter Linux,$(HOST_OS)),-D_GNU_SOURCE)

TITAN_TEST_C_SOURCES := spec/fixtures/stdlib/native/async_foreign_work.c \
	spec/fixtures/stdlib/native/fs_fixture.c spec/fixtures/stdlib/native/uv_stdio_probe.c
TITAN_TEST_FIXTURE_HEADERS := async_foreign_work.h uv_stdio_probe.h \
	uv_coverage_threads.h uv_coverage_pty.h sqlite3_worker_fixture.h \
	ssl_allocator_fixture.h ssl_error_strings.h os_descriptor_limit.h
TITAN_TEST_FIXTURE_OUTPUTS := $(addprefix $(TITAN_TEST_BUILD_DIR)/,\
	async_foreign_work.h uv_stdio_probe.h uv_stdio_probe.o \
	uv_coverage_threads.h uv_coverage_pty.h \
	sqlite3_worker_fixture.h sqlite3_worker_fixture.o \
	ssl_allocator_fixture.h ssl_allocator_fixture.o \
	ssl_error_strings.h ssl_error_strings.o \
	os_descriptor_limit.h os_descriptor_limit.o os_process_host_child lua/titan_test_module.so)
TITAN_TEST_LUA_MODULE_PATTERN = $(abspath $(TITAN_TEST_BUILD_DIR))/lua/?.so
ifeq ($(HOST_OS),Linux)
TITAN_TEST_LINUX_FAULT_OBJECTS := $(addprefix $(TITAN_TEST_BUILD_DIR)/,\
	transfer_alloc_fault.o uv_sync_alloc_fault.o thread_retirement_fault.o)
TITAN_TEST_LINUX_FAULT_HEADERS := $(addprefix $(TITAN_TEST_BUILD_DIR)/,\
	transfer_alloc_fault_api.h uv_sync_alloc_fault_api.h thread_retirement_fault_api.h)
TITAN_TEST_FIXTURE_HEADERS += $(notdir $(TITAN_TEST_LINUX_FAULT_HEADERS))
TITAN_TEST_FIXTURE_OUTPUTS += $(TITAN_TEST_LINUX_FAULT_OBJECTS) $(TITAN_TEST_LINUX_FAULT_HEADERS)
endif
TITAN_TEST_CONFIG_STAMP := $(TITAN_TEST_BUILD_DIR)/native-flags.config

check-titan-test-sdk:
	@test -n $(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) && \
	  test -f $(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)/target.tpk) && \
	  test -f $(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)/titan.so) || { \
	  echo "ERROR: ABI 3 tests require an installed Titan $(TITAN_VERSION) SDK (TEST_TITANC=$(TEST_TITANC))" >&2; exit 1; \
	}
	@mkdir -p $(call make_shell_quote,$(TITAN_TEST_BUILD_DIR))

compiler-lint: | check-titan-test-sdk ## Lint the self-hosted Titan compiler, CLI tools, and compiler test suite under every rule
	+@$(RECURSIVE_WRAPPER_GUARD) unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	status=0; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath tools)) \
	  -I vendor/lpeglabel $(COMPILER_ROOTS) titanc titan_installer dts_gen || status=1; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) --test \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) || status=1; \
	test "$$status" = 0

compiler-browser-lint: | check-titan-test-sdk ## Strict -T browser lint of the compiler, browser runner, and portable compiler tests
	+@$(RECURSIVE_WRAPPER_GUARD) unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	status=0; \
	$(BROWSER_SDK_ENV) $(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) --target browser \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath tools)) \
	  $(COMPILER_ROOTS) titanc_runner || status=1; \
	$(BROWSER_SDK_ENV) $(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) --target browser --test \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) || status=1; \
	test "$$status" = 0

compiler-test-inventory: ## Verify every compiler test module belongs to exactly one disjoint partition (zero dropped)
	@$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua inventory \
	  spec/compiler/titan/compiler_tests \
	  --native-only $(TITAN_COMPILER_TEST_PORTABLE_NATIVE_ONLY_ROOTS) \
	  --ffi $(TITAN_COMPILER_TEST_FFI_HARNESS_ROOTS) \
	  --posix-host $(TITAN_COMPILER_TEST_POSIX_HOST_ROOTS) \
	  --linux-host $(TITAN_COMPILER_TEST_LINUX_HOST_ROOTS) \
	  --browser-gate $(TITAN_COMPILER_TEST_BROWSER_GATE_ROOTS)

compiler-test-build: compiler-test-inventory | check-titan-test-sdk ## Build cross-OS portable ABI 3 compiler tests into one executable
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	mkdir -p $(call make_shell_quote,$(TITAN_COMPILER_TEST_BUILD_DIR)); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_BUILD_DIR))) \
	  --test --incremental -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  $(TITAN_COMPILER_TEST_INCLUDES) $(TITAN_TEST_EXTRA_LINK_FLAGS) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) \
	  $(TITAN_COMPILER_TEST_PORTABLE_EXCLUDES) \
	  --exe $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_EXECUTABLE)))

compiler-test-run: ## Run the cross-OS portable compiler test executable and verify non-empty passing IDs
	@set -e; \
	test -x $(call make_shell_quote,$(TITAN_COMPILER_TEST_EXECUTABLE)) || { \
	  echo "ERROR: run 'make compiler-test-build' first" >&2; exit 1; \
	}; \
	log=$(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_BUILD_DIR)/native.log)); \
	ids=$(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_BUILD_DIR)/native.ids)); \
	LUA_PATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.path)' )" \
	LUA_CPATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_ABI3_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_LUA_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	TITAN_NODE="$$(command -v $(call make_shell_quote,$(TITAN_NODE)) || printf '%s' $(call make_shell_quote,$(TITAN_NODE)))" \
	TITAN_FILTER=$(call make_shell_quote_value,TITAN_FILTER) \
	bash -o pipefail -c ' \
	  if [[ -n $${TITAN_FILTER:-} ]]; then \
	    "$$1" -v "--filter=$$TITAN_FILTER" | "$$TITAN_NODE" scripts/tee_log.mjs "$$2"; \
	  else \
	    "$$1" -v | "$$TITAN_NODE" scripts/tee_log.mjs "$$2"; \
	  fi' -- $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_EXECUTABLE))) "$$log"; \
	$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua output "$$log" --ids "$$ids"

compiler-test: compiler-test-build ## Build and run cross-OS portable ABI 3 compiler tests
	+$(MAKE) --no-print-directory compiler-test-run

TITAN_HOST_TOOL_ENV = \
	LUA_PATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.path)' )" \
	LUA_CPATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
	TITAN_CLANG="$$(command -v $(call make_shell_quote,$(CC)) || printf '%s' $(call make_shell_quote,$(CC)))" \
	TITAN_AR="$$(command -v $(call make_shell_quote,$(AR)) || printf '%s' $(call make_shell_quote,$(AR)))" \
	TITAN_LLVM_AR="$$(command -v $(call make_shell_quote,$(AR)) || printf '%s' $(call make_shell_quote,$(AR)))" \
	$(if $(filter Linux,$(HOST_OS)),TITAN_LLD="$$(command -v ld.lld 2>/dev/null || true)" TITAN_LD_LLD="$$(command -v ld.lld 2>/dev/null || true)") \
	TITAN_NODE="$$(command -v $(call make_shell_quote,$(TITAN_NODE)) || printf '%s' $(call make_shell_quote,$(TITAN_NODE)))"

compiler-posix-test: compiler-test-inventory | check-titan-test-sdk ## Build and run POSIX-host compiler tests (Linux & macOS)
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	out=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/compiler-posix-tests)); \
	mkdir -p "$$out"; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output "$$out" --test --incremental -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --exe "$$out/compiler_posix_tests" $(TITAN_COMPILER_TEST_POSIX_HOST_ROOTS); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_EXEC_TITANC=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/bin/titanc) \
	TITAN_ABI3_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_LUA_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	$(TITAN_HOST_TOOL_ENV) \
	bash -o pipefail -c '"$$1" -v | "$$TITAN_NODE" scripts/tee_log.mjs "$$2"' -- "$$out/compiler_posix_tests" "$$out/posix.log"; \
	$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua output "$$out/posix.log"

compiler-host-test: compiler-test-inventory | check-titan-test-sdk ## Build and run Linux ELF/DSO/installer compiler host tests
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	out=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/compiler-host-tests)); \
	mkdir -p "$$out"; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output "$$out" --test --incremental -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --exe "$$out/compiler_host_tests" $(TITAN_COMPILER_TEST_LINUX_HOST_ROOTS); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_ABI3_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_LUA_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	TITAN_DISTFILES=$(call make_shell_quote,$(abspath $(DISTFILES))) \
	$(TITAN_HOST_TOOL_ENV) \
	bash -o pipefail -c '"$$1" -v | "$$TITAN_NODE" scripts/tee_log.mjs "$$2"' -- "$$out/compiler_host_tests" "$$out/host.log"; \
	$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua output "$$out/host.log"

compiler-browser-gates-test: compiler-test-inventory | check-titan-test-sdk ## Build and run browser-SDK/WASI/Chrome compiler gate suites
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	out=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/compiler-browser-gates)); \
	mkdir -p "$$out"; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output "$$out" --test --incremental -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --exe "$$out/compiler_browser_gates" $(TITAN_COMPILER_TEST_BROWSER_GATE_ROOTS); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_ABI3_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_LUA_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	TITAN_QUERY_WORKER=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/libexec/titan/$(TITAN_LIBRARY_VERSION)/query) \
	$(TITAN_HOST_TOOL_ENV) \
	bash -o pipefail -c '"$$1" -v | "$$TITAN_NODE" scripts/tee_log.mjs "$$2"' -- "$$out/compiler_browser_gates" "$$out/browser-gates.log"; \
	$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua output "$$out/browser-gates.log"

compiler-ffi-test: compiler-test-inventory | check-titan-test-sdk ## Run dedicated checker_ffi_test, tir_ffi_test, and clang_test harnesses on both hosts
	@set -e; \
	work=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/compiler-ffi-tests)); \
	mkdir -p "$$work"; \
	worker=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/libexec/titan/$(TITAN_LIBRARY_VERSION)/query); \
	test -x "$$worker" || worker="-"; \
	linux_pack=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)); \
	browser_pack=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan-browser/$(TITAN_LIBRARY_VERSION)); \
	PATH=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/bin):$$PATH \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	$(call make_shell_quote,$(TITAN_NODE)) scripts/check_frontend_ffi.mjs "$$work/checker" "$$worker" "$$linux_pack" "$$browser_pack"; \
	PATH=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/bin):$$PATH \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	$(call make_shell_quote,$(TITAN_NODE)) scripts/check_frontend_ffi.mjs "$$work/tir" "$$worker" "$$linux_pack" "$$browser_pack" --tir; \
	PATH=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/bin):$$PATH \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	$(call make_shell_quote,$(TITAN_NODE)) scripts/check_clang_bridge.mjs "$$work/clang"

TITAN_CLI_SHARD ?= all

compiler-cli-test: | check-titan-test-sdk ## Run migrated M4 ABI 3 CLI harnesses (TITAN_CLI_SHARD=all|batches|toolchain|browser)
	@set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH TITAN_PATH_0_6 TITAN_PATH_0_7; \
	shard=$(call make_shell_quote,$(TITAN_CLI_SHARD)); \
	case "$$shard" in all|batches|toolchain|browser) ;; *) echo "ERROR: unknown TITAN_CLI_SHARD '$$shard' (expected all|batches|toolchain|browser)" >&2; exit 1 ;; esac; \
	sdk=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)); \
	work=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/compiler-cli-tests)); \
	mkdir -p "$$work"; \
	driver="$$sdk/bin/titanc-driver"; \
	test -x "$$driver" || driver="$$sdk/bin/titanc"; \
	linux_pack="$$sdk/lib/titan/$(TITAN_LIBRARY_VERSION)"; \
	browser_sdk="$$sdk/lib/titan-browser/$(TITAN_LIBRARY_VERSION)"; \
	llvm_worker="$$sdk/libexec/titan/$(TITAN_LIBRARY_VERSION)/llvm-worker"; \
	query_worker="$$sdk/libexec/titan/$(TITAN_LIBRARY_VERSION)/query"; \
	repo_root=$(call make_shell_quote,$(CURDIR)); \
	fixtures_json=$(call make_shell_quote,$(abspath scripts/lint_fixtures_data.json)); \
	node_bin=$(call make_shell_quote,$(TITAN_NODE)); \
	test -x "$$driver" || { echo "ERROR: missing driver in $$sdk/bin" >&2; exit 1; }; \
	test -x "$$llvm_worker" || { echo "ERROR: missing llvm-worker at $$llvm_worker" >&2; exit 1; }; \
	test -x "$$query_worker" || { echo "ERROR: missing query worker at $$query_worker" >&2; exit 1; }; \
	test -f "$$browser_sdk/target.tpk" || { echo "ERROR: missing browser SDK at $$browser_sdk" >&2; exit 1; }; \
	test -n "$${WASI_SDK_PATH:-}" || { echo "ERROR: WASI_SDK_PATH must be set for compiler-cli-test" >&2; exit 1; }; \
	linux_profile="$$(tr -d '[:space:]' < "$$linux_pack/build-profile")"; \
	browser_profile="$$(tr -d '[:space:]' < "$$browser_sdk/build-profile")"; \
	test "$$linux_profile" = validation || { echo "ERROR: compiler-cli-test requires a validation Linux SDK (got '$$linux_profile')" >&2; exit 1; }; \
	test "$$browser_profile" = validation || { echo "ERROR: compiler-cli-test requires a validation Browser SDK (got '$$browser_profile')" >&2; exit 1; }; \
	val_sdk="$$sdk"; \
	prod_sdk="$$work/companion-linux-prod"; \
	browser_val_pack="$$browser_sdk"; \
	browser_prod_pack="$$work/companion-browser-prod"; \
	if test "$$shard" = all || test "$$shard" = batches; then \
	  rm -rf "$$prod_sdk"; \
	  TITAN_S0_PREFIX="$$sdk" LLVM_CONFIG="$(or $(LLVM_CONFIG),llvm-config)" \
	    "$$node_bin" scripts/target_pack.mjs "$$prod_sdk/lib/titan/$(TITAN_LIBRARY_VERSION)" linux production; \
	fi; \
	if test "$$shard" = all || test "$$shard" = browser; then \
	  rm -rf "$$browser_prod_pack"; \
	  TITAN_S0_PREFIX="$$sdk" WASI_SDK_PATH="$$WASI_SDK_PATH" LLVM_CONFIG="$(or $(LLVM_CONFIG),llvm-config)" \
	    "$$node_bin" scripts/target_pack.mjs "$$browser_prod_pack" browser production; \
	fi; \
	run_cli() { \
	  PATH="$$sdk/bin:$$PATH" \
	  TITAN_ROOT="$$sdk" \
	  TITAN_HOST_ROOT="$$sdk" \
	  TITAN_NODE="$$node_bin" \
	  WASI_SDK_PATH="$$WASI_SDK_PATH" \
	  "$$node_bin" "$$@"; \
	}; \
	if test "$$shard" = all || test "$$shard" = batches; then \
	  run_cli scripts/check_batch6a_cli.mjs "$$work/batch6a" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_batch6b_cli.mjs "$$work/batch6b" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_batch7a_cli.mjs "$$work/batch7a" "$$driver" "$$val_sdk" "$$prod_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_batch7b_cli.mjs "$$work/batch7b" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_batch8a_cli.mjs "$$work/batch8a" "$$driver" "$$val_sdk" "$$browser_val_pack" "$$llvm_worker" "$$query_worker" "$$fixtures_json"; \
	  run_cli scripts/check_batch8b_cli.mjs "$$work/batch8b" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_batch9a_cli.mjs "$$work/batch9a" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker" "$$repo_root"; \
	fi; \
	if test "$$shard" = all || test "$$shard" = toolchain; then \
	  run_cli scripts/check_coverage_cli.mjs "$$work/coverage" "$$driver" "$$llvm_worker" "$$query_worker" "$$val_sdk"; \
	  run_cli scripts/check_driver_cli.mjs "$$work/driver" "$$driver" "$$linux_pack" "$$browser_sdk" "$$llvm_worker" "$$query_worker" "$$repo_root" "$$browser_sdk"; \
	  run_cli scripts/check_incremental_cli.mjs "$$work/incremental" "$$driver" "$$linux_pack" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_opt_cli.mjs "$$work/opt" "$$driver" "$$val_sdk"; \
	  run_cli scripts/check_opt_modules_cli.mjs "$$work/opt-modules" "$$driver" "$$val_sdk"; \
	  run_cli scripts/check_opt_sidecars_cli.mjs "$$work/opt-sidecars" "$$driver" "$$val_sdk"; \
	  run_cli scripts/check_private_entries_cli.mjs "$$work/private-entries" "$$driver" "$$val_sdk"; \
	  run_cli scripts/check_lint_cli.mjs "$$work/lint" "$$driver" "$$linux_pack" "$$browser_sdk" "$$query_worker" "$$llvm_worker"; \
	  run_cli scripts/check_progress_cli.mjs "$$work/progress" "$$driver" "$$val_sdk" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_final_link_cert.mjs "$$work/final-link-cert" "$$driver" "$$linux_pack" "$$browser_sdk" "$$llvm_worker" "$$query_worker" "$$browser_sdk"; \
	  run_cli scripts/check_link_cert.mjs "$$work/link-cert" "$$driver" "$$linux_pack" "$$llvm_worker" "$$query_worker"; \
	  run_cli scripts/check_titanc_orchestration.mjs "$$work/titanc-orchestration" "$$driver" "$$linux_pack" "$$llvm_worker" "$$query_worker"; \
	fi; \
	if test "$$shard" = all || test "$$shard" = browser; then \
	  run_cli scripts/check_browser_toolchain.mjs "$$work/browser-toolchain"; \
	  run_cli scripts/check_browser_target.mjs "$$work/browser-target" "$$driver" "$$linux_pack" "$$browser_val_pack" "$$browser_prod_pack" "$$llvm_worker" "$$query_worker" "$$browser_sdk" "$$repo_root"; \
	  run_cli scripts/check_browser_isolation.mjs "$$work/browser-isolation" "$$driver" "$$linux_pack" "$$browser_val_pack" "$$browser_prod_pack" "$$llvm_worker" "$$query_worker" "$$browser_sdk"; \
	  run_cli scripts/check_path_grammar.mjs "$$work/path-grammar" "$$driver" "$$linux_pack" "$$browser_sdk" "$$llvm_worker" "$$query_worker" "$$repo_root"; \
	  if test -n "$${TITAN_WASM_LLVM_WORKER:-}"; then \
	    test -f "$$TITAN_WASM_LLVM_WORKER" || { echo "ERROR: TITAN_WASM_LLVM_WORKER not found: $$TITAN_WASM_LLVM_WORKER" >&2; exit 1; }; \
	    run_cli scripts/check_playground_sdk.mjs "$$work/playground-sdk" "$$browser_sdk" "$$sdk/bin/titanc" "$$TITAN_WASM_LLVM_WORKER" "$$WASI_SDK_PATH"; \
	  elif test "$${TITAN_REQUIRE_PLAYGROUND_SDK:-0}" = 1; then \
	    echo "ERROR: TITAN_WASM_LLVM_WORKER must be set when TITAN_REQUIRE_PLAYGROUND_SDK=1" >&2; exit 1; \
	  else \
	    echo "SKIP: scripts/check_playground_sdk.mjs (TITAN_WASM_LLVM_WORKER unset)"; \
	  fi; \
	fi

compiler-browser-test: compiler-test-inventory | check-titan-test-sdk ## Build and run portable ABI 3 compiler tests on Browser Node 26 JSPI with exact-ID parity
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	build_dir=$(call make_shell_quote,$(abspath $(TITAN_COMPILER_BROWSER_TEST_BUILD_DIR))); \
	mkdir -p "$$build_dir/images"; \
	$(BROWSER_SDK_ENV) \
	  $(TEST_TITANC) --target browser --test --incremental \
	  -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan);$(abspath tools)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) \
	  $(TITAN_COMPILER_TEST_BROWSER_EXCLUDES) \
	  --output "$$build_dir/objects" --exe "$$build_dir/images/compiler_tests.mjs"; \
	filter=$(call make_shell_quote_value,TITAN_FILTER); \
	set --; \
	if test -n "$$filter"; then set -- "--filter=$$filter"; fi; \
	TITAN_NODE="$$(command -v $(call make_shell_quote,$(TITAN_NODE)) || printf '%s' $(call make_shell_quote,$(TITAN_NODE)))" \
	TITAN_LOG="$$build_dir/browser.log" bash -o pipefail -c '"$$@" | "$$TITAN_NODE" scripts/tee_log.mjs "$$TITAN_LOG"' _ \
	  $(TITAN_BROWSER_TEST_RUNNER) --engine node --timeout 300000 --grace 2000 \
	  --root "$$build_dir/images" "$$build_dir/images/compiler_tests.mjs" -- -v "$$@"; \
	$(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua output \
	  "$$build_dir/browser.log" --ids "$$build_dir/browser.ids"; \
	native_ids=$(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_BUILD_DIR)/native.ids)); \
	if test -z "$$filter" && test -f "$$native_ids"; then \
	  $(call make_shell_quote,$(TEST_LUA)) -E scripts/check_compiler_tests.lua compare-ids \
	    "$$native_ids" "$$build_dir/browser.ids" \
	    --native-only $(TITAN_COMPILER_TEST_PORTABLE_NATIVE_ONLY_ROOTS); \
	fi

runtime-check: | check-titan-test-sdk ## Run ABI 3 C runtime, reflection, target-pack, and Clang bridge verifiers against sealed SDK
	@set -e; \
	work=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/runtime-check)); \
	mkdir -p "$$work"; \
	runtime_env() { \
	  PATH=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/bin):$$PATH \
	  TITAN_S0_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	  TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  CC=$(call make_shell_quote,$(CC)) AR=$(call make_shell_quote,$(AR)) \
	  $(call make_shell_quote,$(TITAN_NODE)) "$$@"; \
	}; \
	runtime_env scripts/check_runtime_views.mjs "$$work/views"; \
	runtime_env scripts/check_runtime_reflect.mjs "$$work/reflect"; \
	runtime_env scripts/check_runtime_closures.mjs "$$work/closures"; \
	runtime_env scripts/check_runtime_protect.mjs "$$work/protect"; \
	runtime_env scripts/check_target_pack.mjs "$$work/pack"; \
	runtime_env scripts/check_clang_bridge.mjs "$$work/bridge"

sanitizer-test: | check-titan-test-sdk ## Build and run genuinely ASan+UBSan-instrumented ABI 3 runtime, coroutine, and dense-array suites
	@set -e; \
	work=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/sanitizer-check)); \
	mkdir -p "$$work"; \
	sdk=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)); \
	san_flags="-O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=all"; \
	for script in check_runtime_views check_runtime_reflect check_runtime_closures check_runtime_protect; do \
	  PATH="$$sdk/bin:$$PATH" TITAN_S0_PREFIX="$$sdk" TITAN_ROOT="$$sdk" \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) CC=$(call make_shell_quote,$(CC)) AR=$(call make_shell_quote,$(AR)) \
	    $(call make_shell_quote,$(TITAN_NODE)) "scripts/$${script}.mjs" "$$work/$$script"; \
	done; \
	$(call make_shell_quote,$(CC)) -std=c99 $$san_flags -D_GNU_SOURCE -DLUA_USE_LINUX -DTITAN_BUILD_ABI3 \
	  -Ititan-runtime -I"$$sdk/lib/titan/$(TITAN_LIBRARY_VERSION)/include/lua" \
	  -I"$$sdk/lib/titan/$(TITAN_LIBRARY_VERSION)/include/deps" \
	  spec/compiler/runtime/dense_array_harness.c titan-runtime/titan.c titan-runtime/titan_path.c \
	  "$$sdk/lib/titan/$(TITAN_LIBRARY_VERSION)/lib/liblua.a" \
	  "$$sdk/lib/titan/$(TITAN_LIBRARY_VERSION)/lib/libbacktrace.a" \
	  -lm -ldl -pthread -o "$$work/dense_array_asan"; \
	llvm-nm --defined-only "$$work/dense_array_asan" | grep -q '__asan_init'; \
	ASAN_OPTIONS="detect_leaks=1" UBSAN_OPTIONS="halt_on_error=1" "$$work/dense_array_asan"; \
	$(call make_shell_quote,$(CC)) -std=c99 $$san_flags -D_GNU_SOURCE -I. \
	  spec/compiler/runtime/minicoro_suite.c \
	  -lm -ldl -pthread -o "$$work/minicoro_asan"; \
	llvm-nm --defined-only "$$work/minicoro_asan" | grep -q '__asan_init'; \
	ASAN_OPTIONS="detect_leaks=1" UBSAN_OPTIONS="halt_on_error=1" "$$work/minicoro_asan"

$(TITAN_TEST_CONFIG_STAMP): FORCE | check-titan-test-sdk
	@set -e; tmp="$@.tmp"; \
	printf '%s\n' $(call make_shell_quote,CC=$(CC)) \
	  $(call make_shell_quote,PROFILE=$(TITAN_BUILD_PROFILE)) \
	  $(call make_shell_quote,FLAGS=$(TITAN_PROFILE_NATIVE_FLAGS)) > "$$tmp"; \
	if test -r "$@" && cmp -s "$$tmp" "$@"; then rm -f "$$tmp"; else mv -f "$$tmp" "$@"; fi

$(addprefix $(TITAN_TEST_BUILD_DIR)/,$(TITAN_TEST_FIXTURE_HEADERS)): $(TITAN_TEST_BUILD_DIR)/%: spec/fixtures/stdlib/native/% | check-titan-test-sdk
	cp "$<" "$@"

define titan_test_native_rule
$(TITAN_TEST_BUILD_DIR)/$(1).o: spec/fixtures/stdlib/native/$(1).c FORCE | check-titan-test-sdk
	+@$$(RECURSIVE_WRAPPER_GUARD) $$(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	native_output=$$(call make_shell_quote,$$(abspath $$(TITAN_TEST_BUILD_DIR)/native/$(1).o)); \
	native_object=$$$$(TITAN_ROOT=$$(call make_shell_quote,$$(TITAN_TEST_INSTALL_ROOT)) \
	  TITAN_PATH_0_7=$$(call make_shell_quote,$$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$$(TITAN_LIBRARY_VERSION)) \
	  $$(TEST_TITANC) -c --incremental --output "$$$$native_output" -j$$(TITAN_JOBS) $$(TITAN_VERBOSE_FLAG) \
	    --print-c-objects -I spec/fixtures/stdlib/native $(2) --c-source "$$<"); \
	case "$$$$native_object" in /*) ;; *) echo 'ERROR: expected one absolute certified native fixture object' >&2; exit 1 ;; esac; \
	test -f "$$$$native_object" || { echo 'ERROR: missing reported native fixture object' >&2; exit 1; }; \
	if ! cmp -s "$$$$native_object" "$$@"; then cp -p "$$$$native_object" "$$@"; fi
endef
$(eval $(call titan_test_native_rule,uv_stdio_probe))
$(eval $(call titan_test_native_rule,sqlite3_worker_fixture))
$(eval $(call titan_test_native_rule,ssl_allocator_fixture))
$(eval $(call titan_test_native_rule,ssl_error_strings))
$(eval $(call titan_test_native_rule,os_descriptor_limit))
ifeq ($(HOST_OS),Linux)
$(eval $(call titan_test_native_rule,transfer_alloc_fault,-I titan))
$(eval $(call titan_test_native_rule,uv_sync_alloc_fault))
$(eval $(call titan_test_native_rule,thread_retirement_fault,-D_GNU_SOURCE))
endif

$(TITAN_TEST_BUILD_DIR)/lua/titan_test_module.so: spec/fixtures/stdlib/native/titan_test_module.c $(TITAN_TEST_CONFIG_STAMP) | check-titan-test-sdk
	mkdir -p "$(@D)"
	$(CC) -std=c99 -Wall -Wextra -Werror $(TITAN_PROFILE_NATIVE_FLAGS) -fPIC \
	  $(if $(filter Darwin,$(HOST_OS)),-bundle -undefined dynamic_lookup,-shared) \
	  -I $(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)/include/lua) "$<" -o "$@"

$(TITAN_TEST_BUILD_DIR)/os_process_host_child: spec/fixtures/stdlib/native/os_process_host_child.c $(TITAN_TEST_CONFIG_STAMP)
	$(CC) -std=c99 -Wall -Wextra -Werror $(TITAN_PROFILE_NATIVE_FLAGS) "$<" -o "$@"

titan-stdlib-lint: $(filter %.h,$(TITAN_TEST_FIXTURE_OUTPUTS)) | check-titan-test-sdk ## Lint the native stdlib and its tests under every rule
	+@$(RECURSIVE_WRAPPER_GUARD) unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	status=0; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) \
	  -I $(call make_shell_quote,$(abspath vendor/lpeglabel)) $(TITAN_TEST_FEATURE_DEFINES) \
	  --tree $(call make_shell_quote,$(CURDIR)) $(STDLIB_ROOTS) || status=1; \
	cd $(call make_shell_quote,$(TITAN_TEST_BUILD_DIR)) && \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) --test \
	  -I . $(TITAN_TEST_FEATURE_DEFINES) \
	  --tree $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  $(TITAN_STDLIB_TEST_PROGRAM_ROOT) $(TITAN_STDLIB_NATIVE_HELPER_ROOTS) || status=1; \
	test "$$status" = 0

titan-stdlib-test-objects: $(filter %.h,$(TITAN_TEST_FIXTURE_OUTPUTS)) | check-titan-test-sdk ## Compile native stdlib test objects without linking
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	cd $(call make_shell_quote,$(TITAN_TEST_BUILD_DIR)); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output . --test --incremental -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) -c \
	  -I . $(TITAN_TEST_FEATURE_DEFINES) \
	  --tree $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/stdlib/titan)) $(TITAN_STDLIB_TEST_PROGRAM_ROOT) \
	  $(foreach source,$(TITAN_TEST_C_SOURCES),--c-source $(call make_shell_quote,$(abspath $(source))))

titan-stdlib-test-build: $(TITAN_TEST_FIXTURE_OUTPUTS) | check-titan-test-sdk ## Build all native Titan stdlib tests into one incremental executable
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	cd $(call make_shell_quote,$(TITAN_TEST_BUILD_DIR)); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output . --test --incremental --no-uv-bootstrap -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  -I . $(TITAN_TEST_FEATURE_DEFINES) $(TITAN_TEST_EXTRA_LINK_FLAGS) \
	  --tree $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  --exe $(call make_shell_quote,$(abspath $(TITAN_TEST_EXECUTABLE))) $(TITAN_STDLIB_TEST_PROGRAM_ROOT) \
	  $(foreach source,$(TITAN_TEST_C_SOURCES),--c-source $(call make_shell_quote,$(abspath $(source))))

titan-stdlib-test-run: ## Run the built native stdlib suite, optionally with TITAN_FILTER and TITAN_TEST_RUN_LOG
	@test -x $(call make_shell_quote,$(TITAN_TEST_EXECUTABLE)) || { \
	  echo "ERROR: run 'make titan-stdlib-test-build' first" >&2; exit 1; \
	}
	@mkdir -p "$$(dirname $(call make_shell_quote,$(TITAN_TEST_RUN_LOG)))" \
	  "$$(dirname $(call make_shell_quote,$(TITAN_TEST_RUN_ROOTS)))"
	@printf '%s\n' $(TITAN_STDLIB_TEST_ROOTS) > $(call make_shell_quote,$(TITAN_TEST_RUN_ROOTS))
	@status=0; \
	LUA_PATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.path)' )" \
	LUA_CPATH_5_5=$(call make_shell_quote,$(TITAN_TEST_LUA_MODULE_PATTERN))";$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_TEST_BUILD_DIR=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR))) \
	TITAN_TEST_SOURCE_ROOT=$(call make_shell_quote,$(CURDIR)) \
	TITAN_TEST_SDK_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PROCESS_CHILD=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR)/os_process_host_child)) \
	TITAN_NODE="$$(command -v $(call make_shell_quote,$(TITAN_NODE)) || printf '%s' $(call make_shell_quote,$(TITAN_NODE)))" \
	TITAN_FILTER=$(call make_shell_quote_value,TITAN_FILTER) \
	bash -o pipefail -c ' \
	  log=$$1; shift; \
	  if [[ -n $${TITAN_FILTER:-} ]]; then \
	    set -- "$$@" "--filter=$$TITAN_FILTER"; \
	  fi; \
	  bash spec/support/run_with_timeout.sh "$$@" 2>&1 | "$$TITAN_NODE" scripts/tee_log.mjs "$$log"' -- \
	  $(call make_shell_quote,$(TITAN_TEST_RUN_LOG)) \
	  $(call make_shell_quote,$(TITAN_TEST_TIMEOUT)) \
	  $(call make_shell_quote,$(TITAN_TEST_EXECUTABLE)) || status=$$?; \
	$(call make_shell_quote,$(TEST_LUA)) -E spec/support/check_stdlib_test_output.lua \
	  $(call make_shell_quote,$(TITAN_TEST_RUN_LOG)) \
	  $(call make_shell_quote,$(TITAN_TEST_RUN_ROOTS)) \
	  $(call make_shell_quote_value,TITAN_FILTER); \
	audit=$$?; test "$$status" = 0 || exit "$$status"; exit "$$audit"

titan-stdlib-test: titan-stdlib-test-build ## Build and run all native Titan stdlib tests
	@if test -n $(call make_shell_quote_value,TITAN_FILTER); then \
	  $(MAKE) --no-print-directory titan-stdlib-test-run; \
	else \
	  $(MAKE) --no-print-directory titan-stdlib-test-run-parallel; \
	fi

titan-stdlib-test-run-parallel: ## Run the built native stdlib suite in parallel owner groups
	@if test -n $(call make_shell_quote_value,TITAN_FILTER); then \
	  echo 'ERROR: titan-stdlib-test-run-parallel runs the complete inventory; use titan-stdlib-test-run with TITAN_FILTER' >&2; \
	  exit 2; \
	fi
	@$(RECURSIVE_WRAPPER_GUARD) \
	LUA_PATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.path)' )" \
	LUA_CPATH_5_5=$(call make_shell_quote,$(TITAN_TEST_LUA_MODULE_PATTERN))";$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TEST_LUA=$(call make_shell_quote,$(TEST_LUA)) \
	MAKE=$(call make_shell_quote,$(MAKE)) \
	TITAN_TEST_MODULE_MANIFEST=$(call make_shell_quote,$(TITAN_TEST_MODULE_MANIFEST)) \
	TITAN_TEST_EXECUTABLE=$(call make_shell_quote,$(TITAN_TEST_EXECUTABLE)) \
	TITAN_TEST_TIMEOUT=$(call make_shell_quote,$(TITAN_TEST_TIMEOUT)) \
	TITAN_TEST_JOBS=$(call make_shell_quote,$(TITAN_TEST_JOBS)) \
	TITAN_TEST_RUN_LOG=$(call make_shell_quote,$(TITAN_TEST_RUN_LOG)) \
	TITAN_TEST_RUN_ROOTS=$(call make_shell_quote,$(TITAN_TEST_RUN_ROOTS)) \
	TITAN_TEST_BUILD_DIR=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR))) \
	TITAN_TEST_SOURCE_ROOT=$(call make_shell_quote,$(CURDIR)) \
	TITAN_TEST_SDK_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PROCESS_CHILD=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR)/os_process_host_child)) \
	bash spec/support/run_parallel_stdlib_tests.sh

# ABI 3 built-in native source coverage (zero gcov, zero Python gcovr).
TITAN_COVERAGE_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/coverage
TITAN_COVERAGE_REPORT_DIR ?= $(TITAN_COVERAGE_BUILD_DIR)/report
TITAN_COVERAGE_FORMATS ?= lcov
TITAN_COVERAGE_EXTRA_OBJECTS ?=
TITAN_COVERAGE_TIMEOUT ?= 1800
TITAN_COVERAGE_EXECUTABLE = $(abspath $(TITAN_COVERAGE_BUILD_DIR))/$(TITAN_STDLIB_TEST_PROGRAM_OUTPUT)

titan-native-coverage-build: $(TITAN_TEST_FIXTURE_OUTPUTS) | check-titan-test-sdk ## Compile source-linked native tests with ABI 3 built-in line coverage
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	mkdir -p $(call make_shell_quote,$(TITAN_COVERAGE_BUILD_DIR)/support); \
	support_archive=$(call make_shell_quote,$(abspath $(TITAN_COVERAGE_BUILD_DIR))/libtitan-support.a); \
	stdlib_archive=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)/titan.a); \
	( cd $(call make_shell_quote,$(TITAN_COVERAGE_BUILD_DIR)/support) && \
	  rm -f ./*.o "$$support_archive" && \
	  members=$$($(call make_shell_quote,$(AR)) t "$$stdlib_archive" | grep '^support\.titan\.' || true) && \
	  test -n "$$members" && \
	  $(call make_shell_quote,$(AR)) x "$$stdlib_archive" $$members && \
	  $(call make_shell_quote,$(AR)) rcsD "$$support_archive" $$members ); \
	cd $(call make_shell_quote,$(TITAN_COVERAGE_BUILD_DIR)); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output . --test --incremental --no-uv-bootstrap --coverage \
	  -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  --coverage-module 'titan.*' --coverage-root $(call make_shell_quote,$(CURDIR)) \
	  --coverage-output $(call make_shell_quote,$(abspath $(TITAN_COVERAGE_REPORT_DIR))) \
	  $(foreach format,$(TITAN_COVERAGE_FORMATS),--coverage-format $(format)) \
	  -I $(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR))) \
	  -I $(call make_shell_quote,$(abspath vendor/lpeglabel)) \
	  $(TITAN_TEST_FEATURE_DEFINES) $(if $(filter Linux,$(HOST_OS)),--ldflag=-rdynamic -lrt) \
	  -L $(call make_shell_quote,$(abspath $(TITAN_COVERAGE_BUILD_DIR))) -ltitan-support -lssl -lcrypto \
	  --tree $(call make_shell_quote,$(abspath spec/stdlib/titan);$(CURDIR)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/stdlib/titan)) \
	  --exe $(call make_shell_quote,$(TITAN_COVERAGE_EXECUTABLE)) $(TITAN_STDLIB_TEST_PROGRAM_ROOT) \
	  $(foreach source,$(TITAN_TEST_C_SOURCES),--c-source $(call make_shell_quote,$(abspath $(source)))) \
	  $(if $(strip $(TITAN_COVERAGE_EXTRA_OBJECTS)),-X $(TITAN_COVERAGE_EXTRA_OBJECTS))

titan-native-coverage-run: ## Run native coverage tests and emit built-in ABI 3 reports
	+$(MAKE) --no-print-directory titan-stdlib-test-run \
	  TITAN_TEST_EXECUTABLE=$(call make_shell_quote,$(TITAN_COVERAGE_EXECUTABLE)) \
	  TITAN_TEST_TIMEOUT=$(call make_shell_quote,$(TITAN_COVERAGE_TIMEOUT))

titan-native-coverage: titan-native-coverage-build ## Compile and run ABI 3 native coverage tests
	+$(MAKE) --no-print-directory titan-native-coverage-run

rock-test: ## Run the full local ABI 3 lint, compiler partitions, native stdlib, and (when installed) browser suites
	+@$(RECURSIVE_WRAPPER_GUARD) set -e; \
	$(MAKE) --no-print-directory compiler-lint; \
	$(MAKE) --no-print-directory compiler-test; \
	$(MAKE) --no-print-directory compiler-posix-test; \
	if test $(call make_shell_quote,$(HOST_OS)) = Linux; then \
	  $(MAKE) --no-print-directory compiler-host-test; \
	fi; \
	$(MAKE) --no-print-directory titan-stdlib-lint; \
	$(MAKE) --no-print-directory titan-stdlib-test; \
	if test -f $(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan-browser/$(TITAN_LIBRARY_VERSION)/titan.a); then \
	  $(MAKE) --no-print-directory compiler-browser-lint; \
	  $(MAKE) --no-print-directory compiler-browser-test; \
	  $(MAKE) --no-print-directory compiler-ffi-test; \
	  $(MAKE) --no-print-directory titan-stdlib-browser-lint; \
	  $(MAKE) --no-print-directory titan-stdlib-browser-test; \
	  if test $(call make_shell_quote,$(HOST_OS)) = Linux && test -n "$${TITAN_CHROME:-}" && test -x "$${TITAN_CHROME:-}"; then \
	    $(MAKE) --no-print-directory compiler-browser-gates-test; \
	  fi; \
	fi

test: ## Run the full local ABI 3 verification suite against the prepared SDK
	+$(MAKE) --no-print-directory rock-test

clean: ## Remove generated ABI 3 build and test artifacts (keeps Lua and distfiles)
	rm -rf $(call make_shell_quote,$(TITAN_OUTPUT_DIR)) $(call make_shell_quote,$(ABI3_OUTPUT))

clean-lua: ## Remove Lua build artifacts and checkout-local installs; preserve the submodule
	@if test -f "$(LUA_DIR)/Makefile"; then $(MAKE) -C "$(LUA_DIR)" clean; fi
	rm -rf .lua .lua-validation

clean-luarocks: ## Remove downloaded LuaRocks source tree and tarball
	rm -rf $(LUAROCKS_DIR) $(LUAROCKS_TARBALL)

distclean: clean clean-lua clean-luarocks ## Remove all build artifacts and downloaded tool trees
