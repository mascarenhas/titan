# Release sources supply the lock from the reviewed rockspec, not from the
# loader or the asset list. LuaRocks runs build and install in the same tree.
TITAN_NODE ?= node
ROCK_LUA ?= $(PREFIX)/bin/lua
TITAN_BUILD_PROFILE ?= production
TITAN_JOBS ?= 4
ABI3_OUTPUT ?= .abi3
ABI3_BUILDER ?= scripts/bootstrap_sdk.mjs
export TITAN_BUILD_PROFILE TITAN_JOBS

.PHONY: all browser-sdk install install-browser-sdk bootstrap-full bootstrap-check bootstrap-update
all: private label := linux
browser-sdk: private label := browser
all browser-sdk:
	@test -n "$(SEED_SHA256)" || { echo 'Missing seed lock: use a verified source rock or make bootstrap-full' >&2; exit 1; }
	LUA="$(ROCK_LUA)" "$(TITAN_NODE)" "$(ABI3_BUILDER)" build "$(label)" "$(ABI3_OUTPUT)/$(label)" "$(SEED_SHA256)"

install: private label := linux
install-browser-sdk: private label := browser
install install-browser-sdk:
	@test -n "$(INST_PREFIX)" && test -s "$(ABI3_OUTPUT)/$(label)/receipt.json"
	mkdir -p "$(INST_PREFIX)/installer" "$(INST_PREFIX)/titan-sdk"
	install -m 0644 scripts/titan_install.lua "$(INST_PREFIX)/installer/titan_install.lua"
	cp -R "$(ABI3_OUTPUT)/$(label)/prefix/." "$(INST_PREFIX)/titan-sdk/"
	@if test "$(label)" = linux; then \
	  set -e; test -n "$(INST_BINDIR)" && test -n "$(INST_LIBDIR)"; \
	  mkdir -p "$(INST_BINDIR)" "$(INST_LIBDIR)"; \
	  install -m 0755 scripts/titan-install scripts/titan-uninstall "$(INST_BINDIR)/"; \
	  mv "$(INST_PREFIX)/titan-sdk/lib/lua/5.5/titan.so" "$(INST_LIBDIR)/titan.so"; \
	  rmdir "$(INST_PREFIX)/titan-sdk/lib/lua/5.5" "$(INST_PREFIX)/titan-sdk/lib/lua"; \
	else \
	  set -e; test -n "$(INST_BINDIR)" && test -n "$(INST_LUADIR)"; \
	  mkdir -p "$(INST_BINDIR)" "$(INST_LUADIR)/titan-compiler/dts"; \
	  install -m 0755 scripts/titan-dts-gen "$(INST_BINDIR)/titan-dts-gen"; \
	  install -m 0644 titan-compiler/dts.lua titan-compiler/path.lua "$(INST_LUADIR)/titan-compiler/"; \
	  install -m 0644 titan-compiler/dts/*.lua "$(INST_LUADIR)/titan-compiler/dts/"; \
	fi
	install -m 0644 THIRD_PARTY_NOTICES.md LICENSE "$(INST_PREFIX)/"

# No release installation ever depends on a bootstrap or promotes a seed.
bootstrap-full:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs full "$(BOOTSTRAP_WORK)" "$(BOOTSTRAP_DISTFILES)"
bootstrap-check:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs check "$(BOOTSTRAP_WORK)" "$(BOOTSTRAP_DISTFILES)" "$(BOOTSTRAP_VERIFIED)" "$(BOOTSTRAP_PROOF_SHA256)" "$(BOOTSTRAP_ROCKS)"
bootstrap-update:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs update "$(BOOTSTRAP_DEST)" "$(BOOTSTRAP_VERIFIED)" "$(BOOTSTRAP_PROOF_SHA256)"
