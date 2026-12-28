# Browser Lua, SDK, Playground, and stdlib recipes shared by Makefile and Makefile.win (ABI 3).
BROWSER_STDLIB_ROOTS := titan.test titan.coroutine titan.gc titan.math titan.iteration \
	titan.reflect titan.json titan.protobuf titan.transfer titan.peg titan.string titan.url titan.path titan.browser \
	titan.async titan.timer titan.os titan.io titan.fs titan.lua titan.sqlite3 titan.http titan.websocket titan.thread
BROWSER_INSTALL_TREE ?= $(TITAN_INSTALL_TREE)
BROWSER_EXE_SUFFIX ?=
BROWSER_LUA_MODULE_SUFFIX ?= .so
BROWSER_NATIVE_PATH ?= $(abspath $(1))
TITAN_NODE ?= node
TITAN_BROWSER_BUILD_DIR ?= $(ABI3_OUTPUT)/browser
TITAN_BROWSER_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/browser-stdlib
TITAN_BROWSER_TEST_SDK = $(BROWSER_INSTALL_TREE)/lib/titan-browser/$(TITAN_LIBRARY_VERSION)
LUA_BROWSER_CC ?=
LUA_BROWSER_AR ?=
LUA_BROWSER_RANLIB ?=
LUA_BROWSER_MYCFLAGS ?= $(MYCFLAGS)
LUA_BROWSER_MYLDFLAGS ?= $(MYLDFLAGS)

.PHONY: lua-browser browser-sdk install-browser-sdk install-browser-sdk-local uninstall-browser-sdk \
	browser-stdlib-audit playground-sdk playground-provider titan-stdlib-browser-test titan-stdlib-browser-lint

lua-browser: ## Build and install the fork's WebAssembly Lua library with configuration + digest reuse
	+@$(RECURSIVE_WRAPPER_GUARD) \
	PREFIX=$(call make_shell_quote,$(PREFIX)) \
	LUA_DIR=$(call make_shell_quote,$(LUA_DIR)) \
	TITAN_BROWSER_SDK=$(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	MAKE=$(call make_shell_quote,$(MAKE)) \
	FORK_REVISION=$(call make_shell_quote,$(FORK_REVISION)) \
	LUA_BROWSER_CC=$(call make_shell_quote,$(LUA_BROWSER_CC)) \
	LUA_BROWSER_AR=$(call make_shell_quote,$(LUA_BROWSER_AR)) \
	LUA_BROWSER_RANLIB=$(call make_shell_quote,$(LUA_BROWSER_RANLIB)) \
	LUA_BROWSER_MYCFLAGS=$(call make_shell_quote,$(LUA_BROWSER_MYCFLAGS)) \
	LUA_BROWSER_MYLDFLAGS=$(call make_shell_quote,$(LUA_BROWSER_MYLDFLAGS)) \
	sh scripts/lua_browser.sh

TITAN_JOBS_CHECK = case $(call make_shell_quote,$(TITAN_JOBS)) in ''|0*|*[!0-9]*|?????????*) \
	  echo 'TITAN_JOBS must be a positive integer' >&2; exit 2 ;; esac;

BROWSER_SDK_ENV = PREFIX=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PREFIX))) \
	TITAN_ROOT=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)) \
	TITAN_BROWSER_SDK=$(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	TITAN_PATH$(TITAN_LIBRARY_VERSION_SUFFIX)=$(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	TITAN_BUILD_PROFILE=$(call make_shell_quote,$(TITAN_BUILD_PROFILE)) \
	TITAN_VERBOSE=$(call make_shell_quote,$(TITAN_VERBOSE)) \
	TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE))

browser-sdk: ## Build the ABI 3 browser SDK (runtime, SQLite service, 24 stdlib modules, loader/runner) via scripts/abi3.mk
	+$(MAKE) -f scripts/abi3.mk browser-sdk \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ROCKS_TREE=$(call make_shell_quote,$(TITAN_INSTALL_TREE)) \
	  ROCK_LUA=$(call make_shell_quote,$(ROCK_LUA)) \
	  TITAN_NODE=$(call make_shell_quote,$(TITAN_NODE)) \
	  TITAN_BUILD_PROFILE=$(call make_shell_quote,$(TITAN_BUILD_PROFILE)) \
	  TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  ABI3_BUILDER=$(call make_shell_quote,$(ABI3_BUILDER)) \
	  DISTFILES=$(call make_shell_quote,$(DISTFILES)) \
	  SEED_SHA256=$(call make_shell_quote,$(SEED_SHA256))

ifneq ($(strip $(INST_PREFIX)),)
install-browser-sdk: ## Stage the built ABI 3 browser SDK for LuaRocks
	+$(MAKE) -f scripts/abi3.mk install-browser-sdk \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  INST_PREFIX=$(call make_shell_quote,$(INST_PREFIX)) \
	  INST_BINDIR=$(call make_shell_quote,$(INST_BINDIR)) \
	  INST_LUADIR=$(call make_shell_quote,$(INST_LUADIR)) \
	  INST_LIBDIR=$(call make_shell_quote,$(INST_LIBDIR))
else
install-browser-sdk: ## Publish the built ABI 3 browser SDK into PREFIX
	rm -rf $(call make_shell_quote,$(ABI3_OUTPUT)/browser/pkg)
	+$(MAKE) -f scripts/abi3.mk install-browser-sdk \
	  PREFIX=$(call make_shell_quote,$(PREFIX)) \
	  ABI3_OUTPUT=$(call make_shell_quote,$(ABI3_OUTPUT)) \
	  INST_PREFIX=$(call make_shell_quote,$(ABI3_OUTPUT)/browser/pkg) \
	  INST_BINDIR=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin) \
	  INST_LUADIR=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)/share/lua/5.5) \
	  INST_LIBDIR=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)/lib/lua/5.5)
	$(call make_shell_quote,$(ROCK_LUA)) -E $(call make_shell_quote,$(ABI3_OUTPUT)/browser/pkg/installer/titan_install.lua) publish \
	  $(call make_shell_quote,$(ABI3_OUTPUT)/browser/pkg) $(call make_shell_quote,$(BROWSER_INSTALL_TREE)) \
	  $(call make_shell_quote,$(PREFIX)) \
	  $(call make_shell_quote,$(PREFIX)/bin/luarocks$(BROWSER_EXE_SUFFIX))
endif

install-browser-sdk-local: ## Sequentially build and publish the ABI 3 browser SDK into PREFIX (safe under -j)
	+@$(RECURSIVE_WRAPPER_GUARD) \
	$(MAKE) --no-print-directory browser-sdk && $(MAKE) --no-print-directory install-browser-sdk

PLAYGROUND_OUT ?= $(TITAN_OUTPUT_DIR)/playground
TITAN_PLAYGROUND_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/playground-build
# Implementation notes: doc/implementation/playground-bundle.md
# Wired cleanly for ABI 3 Node-based scripts/playground_sdk.mjs (Stage M6-C Playground).
playground-sdk: ## Build the ABI 3 browser playground compiler and link-only SDK bundle into PLAYGROUND_OUT
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	$(BROWSER_SDK_ENV) TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	$(call make_shell_quote,$(TITAN_NODE)) scripts/playground_sdk.mjs \
	  --build-dir $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_PLAYGROUND_BUILD_DIR))) \
	  --out $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PLAYGROUND_OUT))) \
	  --sdk $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	  --repo $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) \
	  $(BROWSER_STDLIB_ROOTS)

PROVIDER_PATH ?=
PROVIDER_C_SOURCES ?=
playground-provider: ## Package one extra playground provider (PROVIDER_NAME, PROVIDER_TREE, PROVIDER_ROOTS) for PLAYGROUND_OUT into PROVIDER_OUT
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_NAME))) || { echo 'playground-provider: PROVIDER_NAME is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_TREE))) || { echo 'playground-provider: PROVIDER_TREE is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_ROOTS))) || { echo 'playground-provider: PROVIDER_ROOTS is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_OUT))) || { echo 'playground-provider: PROVIDER_OUT is required' >&2; exit 2; }
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	$(BROWSER_SDK_ENV) TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	$(call make_shell_quote,$(TITAN_NODE)) scripts/playground_sdk.mjs \
	  --provider $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PLAYGROUND_OUT))) \
	  --build-dir $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_PLAYGROUND_BUILD_DIR))) \
	  --out $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PROVIDER_OUT))) \
	  --sdk $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	  --name $(call make_shell_quote,$(PROVIDER_NAME)) \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PROVIDER_TREE))) \
	  $(foreach directory,$(PROVIDER_PATH),--provider-path $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(directory)))) \
	  $(foreach source,$(PROVIDER_C_SOURCES),--c-source $(call make_shell_quote,$(source))) \
	  $(PROVIDER_ROOTS)

uninstall-browser-sdk: ## Remove the files browser-sdk installed, keeping other files in their directory
	$(call make_shell_quote,$(TITAN_INSTALL_TREE)/bin/titan-installer$(BROWSER_EXE_SUFFIX)) uninstall-browser-sdk \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)) $(TITAN_LIBRARY_VERSION)

# The engines that run the image, and the command that invokes the installed runner.
# Invoking node directly on titan-browser-run.mjs works identically on Linux, macOS, and Windows.
TITAN_BROWSER_TEST_ENGINES ?= node chromium
TITAN_BROWSER_TEST_RUNNER ?= $(call make_shell_quote,$(TITAN_NODE)) $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)/titan-browser-run.mjs)

browser-stdlib-audit: ## Verify ABI 3 native-vs-browser TTMD provider inventory parity and archive symbol closure
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	native_archive=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(BROWSER_INSTALL_TREE)/lib/titan/$(TITAN_LIBRARY_VERSION)/titan.a)); \
	if test -f "$$native_archive"; then \
	  audit_dir=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_BROWSER_TEST_BUILD_DIR)/audit)); \
	  mkdir -p "$$audit_dir"; \
	  TITAN_ROOT=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(BROWSER_INSTALL_TREE))) \
	  TITAN_PATH_0_7=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(BROWSER_INSTALL_TREE)/lib/titan/$(TITAN_LIBRARY_VERSION))) \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) -q --test --incremental \
	    -j$(TITAN_JOBS) --output "$$audit_dir" \
	    --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,src);$(call BROWSER_NATIVE_PATH,spec/compiler/titan)) \
	    --exe "$$audit_dir/browser_stdlib_audit$(BROWSER_EXE_SUFFIX)" \
	    compiler_tests.browser_stdlib_audit_test; \
	  TITAN_ABI3_PREFIX=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(BROWSER_INSTALL_TREE))) \
	  TITAN_LUA_PREFIX=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PREFIX))) \
	  TITAN_CLANG="$$(command -v $(call make_shell_quote,$(CC)) || printf '%s' $(call make_shell_quote,$(CC)))" \
	  TITAN_NODE="$$(command -v $(call make_shell_quote,$(TITAN_NODE)) || printf '%s' $(call make_shell_quote,$(TITAN_NODE)))" \
	  "$$audit_dir/browser_stdlib_audit$(BROWSER_EXE_SUFFIX)" -v; \
	fi

BROWSER_NATIVE_PARITY ?= $(MAKE) -f $(firstword $(MAKEFILE_LIST)) --no-print-directory browser-stdlib-audit

titan-stdlib-browser-test: ## Build one complete ABI 3 browser stdlib image, audit closure/imports/inventory & output, and run on each test engine
	+@$(strip $(TITAN_STDLIB_BROWSER_TEST_ROOTS_CHECK)) $(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	build_dir=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_BROWSER_TEST_BUILD_DIR))); \
	compiler_dir="$$build_dir/objects"; \
	mkdir -p "$$build_dir/images"; \
	printf '%s\n' $(TITAN_STDLIB_BROWSER_TEST_ROOTS) > "$$build_dir/roots.txt"; \
	set --; \
	while IFS= read -r owner; do set -- "$$@" "$$owner"; done < "$$build_dir/roots.txt"; \
	echo "Browser stdlib building image: stdlib"; \
	started=$$(date +%s); \
	$(BROWSER_SDK_ENV) \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  $(if $(filter 1,$(TITAN_VERBOSE)),-v,-q) --target browser --test --incremental --no-uv-bootstrap \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	  --output "$$compiler_dir" --exe "$$build_dir/images/stdlib.mjs" -j$(TITAN_JOBS) \
	  --c-source $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/fixtures/browser_runtime/close.c)) "$$@"; \
	elapsed=$$(($$(date +%s) - $$started)); \
	echo "Browser stdlib image stdlib build_seconds=$$elapsed"; \
	$(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_gate.lua closure "$$build_dir/images/stdlib.wasm"; \
	$(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_gate.lua imports \
	  entry,vfs,sqlite3,process "$$build_dir/images/stdlib.wasm"; \
	$(BROWSER_NATIVE_PARITY); \
	filter=$(call make_shell_quote_value,TITAN_FILTER); \
	overall=0; \
	for engine in $(TITAN_BROWSER_TEST_ENGINES); do \
	  echo "Browser stdlib engine: $$engine image: stdlib"; \
	  set --; \
	  if test -n "$$filter"; then set -- "--filter=$$filter"; fi; \
	  status=0; \
	  bash scripts/run_browser_stdlib.sh "$$build_dir/stdlib.$$engine.log" "$$build_dir/stdlib.$$engine.stderr.log" \
	    $(TITAN_BROWSER_TEST_RUNNER) \
	    --engine "$$engine" --timeout 300000 --grace 2000 --root "$$build_dir/images" \
	    "$$build_dir/images/stdlib.mjs" -- "$$@" || status=$$?; \
	  if test "$$status" != 0; then \
	    echo "Browser stdlib image stdlib failed under $$engine (status $$status)" >&2; \
	    overall=1; \
	  fi; \
	  $(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_gate.lua output \
	    "$$build_dir/roots.txt" "$$filter" "$$build_dir/stdlib.$$engine.log" || overall=1; \
	done; \
	test "$$overall" = 0

TITAN_LINT_FLAGS ?= --lint-enable=all --lint-deny=warnings --lint-deny=hints
TITAN_STDLIB_LINT_ROOTS_CHECK = $(call make_shell_quote,$(TITAN_LUA)) -E \
	scripts/check_browser_gate.lua lint-roots $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	--native $(TITAN_STDLIB_TEST_ROOTS) $(TITAN_STDLIB_NATIVE_HELPER_ROOTS) \
	--browser $(TITAN_STDLIB_BROWSER_TEST_ROOTS) $(TITAN_STDLIB_BROWSER_ONLY_TEST_ROOTS) \
	$(TITAN_STDLIB_BROWSER_HELPER_ROOTS)

titan-stdlib-browser-lint: ## Lint the browser stdlib, test owners and helpers under every rule
	+@$(RECURSIVE_WRAPPER_GUARD) unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET TITAN_PATH; \
	status=0; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  -q --lint $(TITAN_LINT_FLAGS) --target browser \
	  -I $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,vendor/lpeglabel)) \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) $(BROWSER_STDLIB_ROOTS) || status=1; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  -q --lint $(TITAN_LINT_FLAGS) --target browser \
	  -I $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/fixtures/browser_runtime)) \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	  $(TITAN_STDLIB_BROWSER_TEST_ROOTS) $(TITAN_STDLIB_BROWSER_ONLY_TEST_ROOTS) \
	  $(TITAN_STDLIB_BROWSER_HELPER_ROOTS) || status=1; \
	$(TITAN_STDLIB_LINT_ROOTS_CHECK) || status=1; \
	test "$$status" = 0
