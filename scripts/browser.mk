# Browser Lua, SDK and stdlib recipes shared by the two host Makefiles.
BROWSER_STDLIB_ROOTS := titan.test titan.coroutine titan.gc titan.math titan.iteration \
	titan.reflect titan.json titan.protobuf titan.transfer titan.peg titan.string titan.url titan.path titan.browser \
	titan.async titan.timer titan.os titan.io titan.fs titan.lua titan.sqlite3 titan.http titan.websocket titan.thread
BROWSER_LPEGLABEL_SOURCES ?= $(LPEGLABEL_SOURCES)
BROWSER_INSTALL_TREE ?= $(TITAN_INSTALL_TREE)
BROWSER_EXE_SUFFIX ?=
BROWSER_LUA_MODULE_SUFFIX ?= .so
BROWSER_NATIVE_PATH ?= $(abspath $(1))
BROWSER_RUNNER_SHELL ?=
BROWSER_LPEGLABEL_CPPFLAGS ?= $(LPEGLABEL_CPPFLAGS)
BROWSER_REMEDY_PREFIX ?= $(PREFIX)
BROWSER_REMEDY_ROCKS_TREE ?= $(ROCKS_TREE)
TITAN_BROWSER_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/browser-sdk
# The SDK's SQLite service compiles Makefile's pinned, checksum-verified
# SQLite amalgamation; the prerequisites fetch it there.
BROWSER_SQLITE3_SRC_DIR ?= $(SQLITE3_SRC_DIR)
BROWSER_SQLITE3_PREREQS ?= $(SQLITE3_SOURCES) $(SQLITE3_HEADER)
LUA_BROWSER_CC ?=
LUA_BROWSER_AR ?=
LUA_BROWSER_RANLIB ?=
LUA_BROWSER_MYCFLAGS ?= $(MYCFLAGS)
LUA_BROWSER_MYLDFLAGS ?= $(MYLDFLAGS)

.PHONY: lua-browser browser-sdk uninstall-browser-sdk titan-stdlib-browser-test titan-stdlib-browser-lint
lua-browser: ## Build and install the fork's WebAssembly Lua library with configuration + digest reuse
	+@$(RECURSIVE_WRAPPER_GUARD) \
	PREFIX=$(call make_shell_quote,$(PREFIX)) \
	LUA_DIR=$(call make_shell_quote,$(LUA_DIR)) \
	MAKE=$(call make_shell_quote,$(MAKE)) \
	FORK_REVISION=$(call make_shell_quote,$(FORK_REVISION)) \
	LUA_BROWSER_CC=$(call make_shell_quote,$(LUA_BROWSER_CC)) \
	LUA_BROWSER_AR=$(call make_shell_quote,$(LUA_BROWSER_AR)) \
	LUA_BROWSER_RANLIB=$(call make_shell_quote,$(LUA_BROWSER_RANLIB)) \
	LUA_BROWSER_MYCFLAGS=$(call make_shell_quote,$(LUA_BROWSER_MYCFLAGS)) \
	LUA_BROWSER_MYLDFLAGS=$(call make_shell_quote,$(LUA_BROWSER_MYLDFLAGS)) \
	sh scripts/lua_browser.sh

# Pool seeding belongs to the mixed Busted/native test launcher. Each build
# target invokes one compiler, which owns its module graph and local cap.
TITAN_JOBS_CHECK = case $(call make_shell_quote,$(TITAN_JOBS)) in ''|0*|*[!0-9]*|?????????*) \
	  echo 'TITAN_JOBS must be a positive integer' >&2; exit 2 ;; esac;

BROWSER_SDK_ENV = PREFIX=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PREFIX))) \
	TITAN_INSTALL_TREE=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)) \
	ROCKS_TREE=$(call make_shell_quote,$(if $(strip $(ROCKS_TREE)),$(call BROWSER_NATIVE_PATH,$(ROCKS_TREE)))) \
	TITAN_ROOT=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)) \
	TITAN_PATH$(TITAN_LIBRARY_VERSION_SUFFIX)=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) \
	TITAN_PATH= \
	CPPFLAGS= TITAN_EXTRA_CPPFLAGS=$(call make_shell_quote,$(BROWSER_LPEGLABEL_CPPFLAGS)) \
	TITAN_BUILD_PROFILE=$(call make_shell_quote,$(TITAN_BUILD_PROFILE)) \
	TITAN_VERBOSE=$(call make_shell_quote,$(TITAN_VERBOSE)) \
	$(if $(strip $(ROCKS_TREE)),LUA_PATH=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)/share/lua/5.5/?.lua;$(BROWSER_INSTALL_TREE)/share/lua/5.5/?/init.lua;;)) \
	$(if $(strip $(ROCKS_TREE)),LUA_CPATH=$(call make_shell_quote,$(BROWSER_INSTALL_TREE)/lib/lua/5.5/?$(BROWSER_LUA_MODULE_SUFFIX);;))

browser-sdk: $(BROWSER_SQLITE3_PREREQS) ## Build and install the browser target runtime, tools, SQLite service and core stdlib provider
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	$(BROWSER_SDK_ENV) TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	TITAN_BROWSER_SQLITE3_SRC_DIR=$(call make_shell_quote,$(if $(strip $(BROWSER_SQLITE3_SRC_DIR)),$(call BROWSER_NATIVE_PATH,$(BROWSER_SQLITE3_SRC_DIR)))) \
	TITAN_BROWSER_REMEDY_PREFIX=$(call make_shell_quote,$(BROWSER_REMEDY_PREFIX)) \
	TITAN_BROWSER_REMEDY_ROCKS_TREE=$(call make_shell_quote,$(BROWSER_REMEDY_ROCKS_TREE)) \
	BROWSER_STDLIB_ROOTS=$(call make_shell_quote,$(BROWSER_STDLIB_ROOTS)) \
	sh scripts/build_browser_sdk.sh $(call make_shell_quote,$(TITAN_LUA)) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_BROWSER_BUILD_DIR))) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) $(TITAN_LIBRARY_VERSION) \
	  $(call make_shell_quote,$(BROWSER_EXE_SUFFIX)) TITAN_PATH$(TITAN_LIBRARY_VERSION_SUFFIX) \
	  $(call make_shell_quote,$(BROWSER_COMPILER_REMEDY)) \
	  $(foreach source,$(TITAN_RUNTIME_SOURCES) $(BROWSER_LPEGLABEL_SOURCES),--c-source $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(source))))

PACK_PYTHON ?= python3
PACK_GIT_ROOT ?= .
BROWSER_PACK_PREFIX ?= $(PREFIX)
BROWSER_PACK_LUA ?= $(TITAN_LUA)
# Python resolves POSIX paths itself without Make splitting on spaces.
BROWSER_PACK_PATH ?= $(1)
.PHONY: browser-semantic-pack
browser-semantic-pack: ## Package an installed browser SDK's semantic assets and source-rock provenance
	@test -n $(call make_shell_quote,$(strip $(SOURCE_ROCK))) || { echo 'browser-semantic-pack: SOURCE_ROCK is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(TITAN_COMMIT))) || { echo 'browser-semantic-pack: TITAN_COMMIT is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PACK_OUTPUT))) || { echo 'browser-semantic-pack: PACK_OUTPUT is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(BROWSER_PACK_PREFIX))) || { echo 'browser-semantic-pack: PREFIX is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(BROWSER_PACK_LUA))) || { echo 'browser-semantic-pack: TITAN_LUA is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PACK_GIT_ROOT))) || { echo 'browser-semantic-pack: PACK_GIT_ROOT is required' >&2; exit 2; }
	$(call make_shell_quote,$(PACK_PYTHON)) scripts/browser_semantic_pack.py \
	  --lua $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(BROWSER_PACK_LUA))) \
	  --prefix $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(BROWSER_PACK_PREFIX))) \
	  --rocks-tree $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(if $(strip $(ROCKS_TREE)),$(ROCKS_TREE),$(BROWSER_PACK_PREFIX)))) \
	  --rock $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(SOURCE_ROCK))) \
	  --commit $(call make_shell_quote,$(TITAN_COMMIT)) \
	  --output $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(PACK_OUTPUT))) \
	  --git-root $(call make_shell_quote,$(call BROWSER_PACK_PATH,$(PACK_GIT_ROOT))) \
	  --profile $(call make_shell_quote,$(TITAN_BUILD_PROFILE))

PLAYGROUND_OUT ?= $(TITAN_OUTPUT_DIR)/playground
TITAN_PLAYGROUND_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/playground-build
.PHONY: playground-sdk
# Implementation notes: doc/implementation/playground-bundle.md
playground-sdk: ## Build the browser playground compiler and its link-only SDK bundle into PLAYGROUND_OUT
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	$(BROWSER_SDK_ENV) TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	$(call make_shell_quote,$(TITAN_LUA)) -E scripts/playground_sdk.lua \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_PLAYGROUND_BUILD_DIR))) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PLAYGROUND_OUT))) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) \
	  $(foreach source,$(TITAN_RUNTIME_SOURCES),--runtime-source $(call make_shell_quote,$(source))) \
	  $(foreach source,$(BROWSER_LPEGLABEL_SOURCES),--lpeglabel-source $(call make_shell_quote,$(source))) \
	  $(BROWSER_STDLIB_ROOTS)

# Implementation notes: doc/implementation/playground-bundle.md
# Builds PROVIDER_ROOTS from PROVIDER_TREE (plus PROVIDER_C_SOURCES, relative
# to the tree, and dependency providers from PROVIDER_PATH) against the SDK the
# bundle PLAYGROUND_OUT was built from, then writes PROVIDER_OUT/<stem>.a.gz,
# <stem>_catalog.bin and <stem>.lock.json for PROVIDER_NAME (e.g. cui.a).
PROVIDER_PATH ?=
PROVIDER_C_SOURCES ?=
.PHONY: playground-provider
playground-provider: ## Package one extra playground provider (PROVIDER_NAME, PROVIDER_TREE, PROVIDER_ROOTS) for PLAYGROUND_OUT into PROVIDER_OUT
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_NAME))) || { echo 'playground-provider: PROVIDER_NAME is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_TREE))) || { echo 'playground-provider: PROVIDER_TREE is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_ROOTS))) || { echo 'playground-provider: PROVIDER_ROOTS is required' >&2; exit 2; }
	@test -n $(call make_shell_quote,$(strip $(PROVIDER_OUT))) || { echo 'playground-provider: PROVIDER_OUT is required' >&2; exit 2; }
	+@$(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	$(BROWSER_SDK_ENV) TITAN_JOBS=$(call make_shell_quote,$(TITAN_JOBS)) \
	$(call make_shell_quote,$(TITAN_LUA)) -E scripts/playground_sdk.lua \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_PLAYGROUND_BUILD_DIR))) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PROVIDER_OUT))) \
	  $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) \
	  --provider $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PLAYGROUND_OUT))) \
	  $(call make_shell_quote,$(PROVIDER_NAME)) $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(PROVIDER_TREE))) \
	  $(foreach directory,$(PROVIDER_PATH),--provider-path $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(directory)))) \
	  $(foreach source,$(PROVIDER_C_SOURCES),--c-source $(call make_shell_quote,$(source))) \
	  $(PROVIDER_ROOTS)

# Implementation notes: doc/implementation/build-script-audit.md#installation-and-publication
uninstall-browser-sdk: ## Remove the files browser-sdk installed, keeping other files in their directory
	$(call make_shell_quote,$(TITAN_LUA)) -E scripts/titan_install.lua uninstall-browser-sdk \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)) $(TITAN_LIBRARY_VERSION)

TITAN_BROWSER_TEST_BUILD_DIR ?= $(TITAN_OUTPUT_DIR)/browser-stdlib
TITAN_BROWSER_TEST_SDK = $(BROWSER_INSTALL_TREE)/lib/titan-browser/$(TITAN_LIBRARY_VERSION)
# The engines that run the image, and the shell command that runs it there.
# The Playwright CI cells pass their own engine and spec/browser/playwright-run.mjs --image.
TITAN_BROWSER_TEST_ENGINES ?= node chromium
TITAN_BROWSER_TEST_RUNNER ?= $(BROWSER_RUNNER_SHELL) $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)/titan-browser-run)
BROWSER_NATIVE_PARITY ?= $(BROWSER_SDK_ENV) $(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_stdlib.lua inventory \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/lib/titan/$(TITAN_LIBRARY_VERSION)/titan.a) \
	  $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)/titan.a) "$$build_dir/members.md"

# Keep compiler-owned output separate from the image and logs: a cold suite
# leaves browser output initialization and its marker to titanc.
titan-stdlib-browser-test: ## Build one complete browser stdlib image, audit all owners, and run it on each test engine
	+@$(strip $(TITAN_STDLIB_BROWSER_TEST_ROOTS_CHECK)) $(RECURSIVE_WRAPPER_GUARD) $(TITAN_JOBS_CHECK) set -e; \
	unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	build_dir=$(call make_shell_quote,$(call BROWSER_NATIVE_PATH,$(TITAN_BROWSER_TEST_BUILD_DIR))); \
	compiler_dir="$$build_dir/objects"; \
	mkdir -p "$$build_dir/images"; \
	printf '%s\n' $(TITAN_STDLIB_BROWSER_TEST_ROOTS) > "$$build_dir/roots.txt"; \
	set --; \
	while IFS= read -r owner; do set -- "$$@" "$$owner"; done < "$$build_dir/roots.txt"; \
	echo "Browser stdlib building image: stdlib"; \
	started=$$(date +%s); \
	$(BROWSER_SDK_ENV) TITAN_PATH$(TITAN_LIBRARY_VERSION_SUFFIX)=$(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)) \
	  $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  $(if $(filter 1,$(TITAN_VERBOSE)),-v,-q) --target browser --test --incremental --no-uv-bootstrap \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	  --output "$$compiler_dir" --exe "$$build_dir/images/stdlib.mjs" -j$(TITAN_JOBS) \
	  --c-source $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/fixtures/browser_runtime/close.c)) "$$@"; \
	elapsed=$$(($$(date +%s) - $$started)); \
	echo "Browser stdlib image stdlib build_seconds=$$elapsed"; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_stdlib.lua closure \
	  "$$compiler_dir" $(call make_shell_quote,$(TITAN_BROWSER_TEST_SDK)/titan.a) "$$build_dir/images/stdlib.wasm"; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_stdlib.lua imports \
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
	  $(BROWSER_SDK_ENV) $(call make_shell_quote,$(TITAN_LUA)) -E scripts/check_browser_stdlib.lua output \
	    "$$build_dir/roots.txt" "$$filter" "$$build_dir/stdlib.$$engine.log" || overall=1; \
	done; \
	test "$$overall" = 0

# Implementation notes: doc/implementation/driver.md#lint-analysis-driverlint_modules
# Both stdlib lint gates enable every rule and fail on any diagnostic that no
# in-source `-- titan-lint: allow(...)` exception names. TITAN_LINT_FLAGS
# replaces the rule switches, for example '--lint-enable=all --lint-format=json'.
TITAN_LINT_FLAGS ?= --lint-enable=all --lint-deny=warnings --lint-deny=hints
# The browser gate also proves that the native and browser lint roots cover
# every test-tree source (it needs the installed browser SDK's selection).
TITAN_STDLIB_LINT_ROOTS_CHECK = $(BROWSER_SDK_ENV) $(call make_shell_quote,$(TITAN_LUA)) -E \
	scripts/check_browser_stdlib.lua lint-roots $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	--native $(TITAN_STDLIB_TEST_ROOTS) $(TITAN_STDLIB_NATIVE_HELPER_ROOTS) \
	--browser $(TITAN_STDLIB_BROWSER_TEST_ROOTS) $(TITAN_STDLIB_BROWSER_ONLY_TEST_ROOTS) \
	$(TITAN_STDLIB_BROWSER_HELPER_ROOTS)

# The browser stdlib as the browser SDK builds it, then every browser test
# owner and helper as their images build them.
titan-stdlib-browser-lint: ## Lint the browser stdlib, test owners and helpers under every rule
	+@$(RECURSIVE_WRAPPER_GUARD) unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET; \
	status=0; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  -q --lint $(TITAN_LINT_FLAGS) --target browser \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,.)) $(BROWSER_STDLIB_ROOTS) || status=1; \
	$(BROWSER_SDK_ENV) $(call make_shell_quote,$(BROWSER_INSTALL_TREE)/bin/titanc$(BROWSER_EXE_SUFFIX)) \
	  -q --lint $(TITAN_LINT_FLAGS) --target browser \
	  --tree $(call make_shell_quote,$(call BROWSER_NATIVE_PATH,spec/stdlib/titan)) \
	  $(TITAN_STDLIB_BROWSER_TEST_ROOTS) $(TITAN_STDLIB_BROWSER_ONLY_TEST_ROOTS) \
	  $(TITAN_STDLIB_BROWSER_HELPER_ROOTS) || status=1; \
	$(TITAN_STDLIB_LINT_ROOTS_CHECK) || status=1; \
	test "$$status" = 0
