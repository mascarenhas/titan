.DELETE_ON_ERROR:
.DEFAULT_GOAL := all

# Titan 0.7.0 (ABI 3) — self-hosted developer, build, packaging, and test tooling.
#
# Release and checkout builds delegate ABI 3 SDK construction to scripts/abi3.mk
# and scripts/bootstrap_sdk.mjs (pinned LLVM/Clang 23.1, LLD, wasi-sdk 34,
# Binaryen 133, Node 26 with JSPI, Lua 5.5.1). Native and browser test suites
# compile and execute directly through the installed ABI 3 `titanc` binary with
# zero Busted, zero LuaCov, and zero Python dependencies.
#
# Run `make help` to list the available targets.

make_shell_quote = '$(subst ','"'"',$(1))'
make_shell_quote_value = '$(subst ','"'"',$(value $(1)))'

TITAN_ABI_VERSION          := 3
TITAN_VERSION              := 0.7.0
TITAN_ROCK_VERSION         := $(TITAN_VERSION)-1
TITAN_VERSION_COMPONENTS   := $(subst ., ,$(TITAN_VERSION))
TITAN_LIBRARY_VERSION      := $(word 1,$(TITAN_VERSION_COMPONENTS)).$(word 2,$(TITAN_VERSION_COMPONENTS))
TITAN_LIBRARY_VERSION_SUFFIX := _$(subst .,_,$(TITAN_LIBRARY_VERSION))

TITAN_TEST_GOALS := test rock-test compiler-test compiler-test-build compiler-test-run \
	compiler-browser-test compiler-lint runtime-check \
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

# Guard recursive Make/+ recipes against executing under -n, -q, or -t.
RECURSIVE_WRAPPER_GUARD = titan_mode=; set -f; set -- $$MAKEFLAGS; set +f; \
	for titan_word do case "$$titan_word" in --) break ;; --*) ;; \
	  *[!-BLRSdeijknpqrstvw]*) ;; *) titan_mode=$$titan_mode$$titan_word ;; esac; done; \
	case "$$titan_mode" in *q*) exit 1 ;; *n*|*t*) exit 0 ;; esac;

STDLIB_MODULES := coroutine uv async timer io fs net ssl url http websocket \
	os path peg string math lua iteration gc test reflect sqlite3 json protobuf transfer thread
STDLIB_ROOTS := $(addprefix titan.,$(STDLIB_MODULES))
COMPILER_MODULES := source diagnostic sha256 target syntax parser cmodel bridge clang types \
	checker analysis abi tir verifier lower physical metaread metadata backend llvm objects \
	resolver browsertrace build driver lint
COMPILER_ROOTS := $(addprefix titan-compiler.,$(COMPILER_MODULES))

.PHONY: all help lua luarocks install rock-build \
	bootstrap-full bootstrap-check bootstrap-update pack-source-rocks \
	compiler-lint compiler-test-build compiler-test-run compiler-test compiler-browser-test runtime-check \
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
	@echo "and for browser targets wasi-sdk 34 + Binaryen 133. Zero Python required."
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

pack-source-rocks: ## Pack and audit titan-0.7.0-1.src.rock and titan-browser-0.7.0-1.src.rock (Linux x64)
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

TEST_TITANC ?= $(if $(wildcard $(PREFIX)/bin/titanc),$(call make_shell_quote,$(PREFIX)/bin/titanc),titanc)
TEST_LUA    ?= $(if $(wildcard $(PREFIX)/bin/lua),$(PREFIX)/bin/lua,lua)
TITAN_TEST_INSTALL_ROOT ?= $(shell $(TEST_TITANC) --print-root 2>/dev/null)
TITAN_FILTER ?=
TITAN_TEST_TIMEOUT ?= 600
TITAN_TEST_JOBS    ?= 4

TITAN_COMPILER_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/compiler-tests
TITAN_COMPILER_TEST_EXECUTABLE := $(TITAN_COMPILER_TEST_BUILD_DIR)/compiler_tests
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
	os_descriptor_limit.h os_descriptor_limit.o os_process_host_child)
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
	  $(COMPILER_ROOTS) titanc || status=1; \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) -q --lint $(TITAN_LINT_FLAGS) --test \
	  $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) || status=1; \
	test "$$status" = 0

compiler-test-build: | check-titan-test-sdk ## Build all self-hosted ABI 3 Titan compiler test suites into one executable
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	mkdir -p $(call make_shell_quote,$(TITAN_COMPILER_TEST_BUILD_DIR)); \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	$(TEST_TITANC) --output $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_BUILD_DIR))) \
	  --test --incremental --no-uv-bootstrap -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) \
	  $(TITAN_COMPILER_TEST_INCLUDES) $(TITAN_TEST_EXTRA_LINK_FLAGS) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) \
	  --exe $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_EXECUTABLE)))

compiler-test-run: ## Run the built ABI 3 compiler test executable, optionally with TITAN_FILTER
	@test -x $(call make_shell_quote,$(TITAN_COMPILER_TEST_EXECUTABLE)) || { \
	  echo "ERROR: run 'make compiler-test-build' first" >&2; exit 1; \
	}
	@TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_ABI3_PREFIX=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_LUA_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	TITAN_FILTER=$(call make_shell_quote_value,TITAN_FILTER) \
	bash -o pipefail -c ' \
	  if [[ -n $${TITAN_FILTER:-} ]]; then \
	    exec "$$1" -v "--filter=$$TITAN_FILTER"; \
	  else \
	    exec "$$1" -v; \
	  fi' -- $(call make_shell_quote,$(abspath $(TITAN_COMPILER_TEST_EXECUTABLE)))

compiler-test: compiler-test-build ## Build and run all self-hosted ABI 3 Titan compiler tests
	+$(MAKE) --no-print-directory compiler-test-run

compiler-browser-test: | check-titan-test-sdk ## Build and run portable ABI 3 compiler tests on Browser Node 26 JSPI
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	build_dir=$(call make_shell_quote,$(abspath $(TITAN_COMPILER_BROWSER_TEST_BUILD_DIR))); \
	mkdir -p "$$build_dir/images"; \
	$(BROWSER_SDK_ENV) \
	  $(TEST_TITANC) --target browser --test --incremental --no-uv-bootstrap \
	  -j$(TITAN_JOBS) $(TITAN_VERBOSE_FLAG) $(TITAN_COMPILER_TEST_INCLUDES) \
	  --tree $(call make_shell_quote,$(abspath src);$(abspath spec/compiler/titan)) \
	  --test-dir $(call make_shell_quote,$(abspath spec/compiler/titan/compiler_tests)) \
	  --output "$$build_dir/objects" --exe "$$build_dir/images/compiler_tests.mjs"; \
	filter=$(call make_shell_quote_value,TITAN_FILTER); \
	set --; \
	if test -n "$$filter"; then set -- "--filter=$$filter"; fi; \
	$(TITAN_BROWSER_TEST_RUNNER) --engine node --timeout 300000 --grace 2000 \
	  --root "$$build_dir/images" "$$build_dir/images/compiler_tests.mjs" -- -v "$$@"

runtime-check: lua-browser | check-titan-test-sdk ## Run ABI 3 C runtime, reflection, target-pack, and Clang bridge verifiers
	@set -e; \
	work=$(call make_shell_quote,$(abspath $(TITAN_OUTPUT_DIR)/runtime-check)); \
	mkdir -p "$$work"; \
	runtime_env() { \
	  TITAN_S0_PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  LIBBT_DIR=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)/include/deps) \
	  TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  $(call make_shell_quote,$(TITAN_NODE)) "$$@"; \
	}; \
	runtime_env scripts/check_runtime_views.mjs "$$work/views"; \
	runtime_env scripts/check_runtime_reflect.mjs "$$work/reflect"; \
	runtime_env scripts/check_runtime_closures.mjs "$$work/closures"; \
	runtime_env scripts/check_runtime_protect.mjs "$$work/protect"; \
	runtime_env scripts/check_target_pack.mjs "$$work/pack"; \
	runtime_env scripts/check_clang_bridge.mjs "$$work/bridge"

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
	LUA_CPATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
	TITAN_PATH_0_7=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)/lib/titan/$(TITAN_LIBRARY_VERSION)) \
	TITAN_TEST_BUILD_DIR=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR))) \
	TITAN_TEST_SOURCE_ROOT=$(call make_shell_quote,$(CURDIR)) \
	TITAN_TEST_SDK_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_ROOT=$(call make_shell_quote,$(TITAN_TEST_INSTALL_ROOT)) \
	TITAN_PROCESS_CHILD=$(call make_shell_quote,$(abspath $(TITAN_TEST_BUILD_DIR)/os_process_host_child)) \
	TITAN_FILTER=$(call make_shell_quote_value,TITAN_FILTER) \
	bash -o pipefail -c ' \
	  log=$$1; shift; \
	  if [[ -n $${TITAN_FILTER:-} ]]; then \
	    set -- "$$@" "--filter=$$TITAN_FILTER"; \
	  fi; \
	  bash spec/support/run_with_timeout.sh "$$@" 2>&1 | tee "$$log"' -- \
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
	LUA_CPATH_5_5="$$( $(call make_shell_quote,$(TEST_LUA)) -E -e 'io.write(package.cpath)' )" \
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
	+$(MAKE) --no-print-directory titan-stdlib-test-run TITAN_TEST_EXECUTABLE=$(call make_shell_quote,$(TITAN_COVERAGE_EXECUTABLE))

titan-native-coverage: titan-native-coverage-build ## Compile and run ABI 3 native coverage tests
	+$(MAKE) --no-print-directory titan-native-coverage-run

rock-test: ## Run ABI 3 self-hosted compiler tests and native stdlib tests (zero Busted)
	+@$(RECURSIVE_WRAPPER_GUARD) \
	compiler_status=0; stdlib_status=0; \
	$(MAKE) --no-print-directory compiler-test || compiler_status=$$?; \
	$(MAKE) --no-print-directory titan-stdlib-test || stdlib_status=$$?; \
	test "$$compiler_status" = 0 || echo "compiler test phase failed (status $$compiler_status)" >&2; \
	test "$$stdlib_status" = 0 || echo "native stdlib phase failed (status $$stdlib_status)" >&2; \
	test "$$compiler_status" = 0 && test "$$stdlib_status" = 0

test: ## Run the ABI 3 compiler and native stdlib suites against the prepared SDK
	+$(MAKE) --no-print-directory rock-test

clean: ## Remove generated ABI 3 build and test artifacts (keeps Lua and distfiles)
	rm -rf $(call make_shell_quote,$(TITAN_OUTPUT_DIR)) $(call make_shell_quote,$(ABI3_OUTPUT))

clean-lua: ## Remove Lua build artifacts and checkout-local installs; preserve the submodule
	@if test -f "$(LUA_DIR)/Makefile"; then $(MAKE) -C "$(LUA_DIR)" clean; fi
	rm -rf .lua .lua-validation

clean-luarocks: ## Remove downloaded LuaRocks source tree and tarball
	rm -rf $(LUAROCKS_DIR) $(LUAROCKS_TARBALL)

distclean: clean clean-lua clean-luarocks ## Remove all build artifacts and downloaded tool trees
