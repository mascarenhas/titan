# Release sources supply the lock from the reviewed rockspec, not from the
# loader or the asset list. LuaRocks runs build and install in the same tree.
TITAN_NODE ?= node
ROCK_LUA ?= $(PREFIX)/bin/lua
TITAN_BUILD_PROFILE ?= production
TITAN_JOBS ?= 4
ABI3_OUTPUT ?= .abi3
ABI3_BUILDER ?= scripts/bootstrap_sdk.mjs
DISTFILES ?= distfiles
export TITAN_BUILD_PROFILE TITAN_JOBS

ifeq ($(OS),Windows_NT)
  SHELL := bash.exe
  ABI3_NATIVE_LABEL := windows
  ABI3_SUPPORT_EXT := dll
else
  ABI3_HOST_OS := $(shell uname -s)
  ifeq ($(ABI3_HOST_OS),Darwin)
    ABI3_NATIVE_LABEL := darwin
  else ifneq (,$(filter MINGW% MSYS% CYGWIN%,$(ABI3_HOST_OS)))
    ABI3_NATIVE_LABEL := windows
  else
    ABI3_NATIVE_LABEL := linux
  endif
  ABI3_SUPPORT_EXT := $(if $(filter windows,$(ABI3_NATIVE_LABEL)),dll,so)
endif
ABI3_EXE := $(if $(filter windows,$(ABI3_NATIVE_LABEL)),.exe)

.PHONY: all browser-sdk install install-browser-sdk bootstrap-full bootstrap-check bootstrap-update
all: label := $(ABI3_NATIVE_LABEL)
browser-sdk: label := browser
all browser-sdk:
	@test -n "$(SEED_SHA256)" || { echo 'Missing seed lock: use a verified source rock or make bootstrap-full' >&2; exit 1; }
	rm -rf "$(ABI3_OUTPUT)/$(label)"
	ROCKS_TREE="$(ROCKS_TREE)" PREFIX="$(PREFIX)" LUA="$(ROCK_LUA)" TITAN_DISTFILES="$(DISTFILES)" "$(TITAN_NODE)" "$(ABI3_BUILDER)" build "$(label)" "$(ABI3_OUTPUT)/$(label)" "$(SEED_SHA256)"
	@if test "$(label)" = browser; then \
	  ROCKS_TREE="$(ROCKS_TREE)" PREFIX="$(PREFIX)" "$(TITAN_NODE)" scripts/dts_gen.mjs "$(ABI3_OUTPUT)/dts-gen"; \
	fi

install: label := $(ABI3_NATIVE_LABEL)
install-browser-sdk: label := browser
install: install_directories := INST_PREFIX INST_BINDIR INST_LIBDIR
install-browser-sdk: install_directories := INST_PREFIX INST_BINDIR INST_LIBDIR INST_LUADIR
install install-browser-sdk:
	$(foreach name,$(install_directories),$(if $($(name)),,$(error $(name) is not set)))
	@test -s "$(ABI3_OUTPUT)/$(label)/receipt.json"
	mkdir -p "$(INST_PREFIX)/installer" "$(INST_PREFIX)/titan-sdk"
	install -m 0644 scripts/titan_install.lua "$(INST_PREFIX)/installer/titan_install.lua"
	cp -R "$(ABI3_OUTPUT)/$(label)/prefix/." "$(INST_PREFIX)/titan-sdk/"
	@if test "$(label)" != browser; then \
	  set -e; \
	  mkdir -p "$(INST_BINDIR)" "$(INST_LIBDIR)"; \
	  install -m 0755 scripts/titan-install scripts/titan-uninstall "$(INST_BINDIR)/"; \
	  mv "$(INST_PREFIX)/titan-sdk/lib/lua/5.5/titan.$(ABI3_SUPPORT_EXT)" "$(INST_LIBDIR)/titan.$(ABI3_SUPPORT_EXT)"; \
	  rmdir "$(INST_PREFIX)/titan-sdk/lib/lua/5.5" "$(INST_PREFIX)/titan-sdk/lib/lua"; \
	else \
	  set -e; \
	  mkdir -p "$(INST_BINDIR)" "$(INST_LUADIR)/titan-compiler" "$(INST_LIBDIR)"; \
	  install -m 0755 "$(ABI3_OUTPUT)/dts-gen/titan-dts-gen$(ABI3_EXE)" "$(INST_BINDIR)/"; \
	  install -m 0644 "$(ABI3_OUTPUT)/dts-gen/lua/titan-compiler/dts.lua" "$(INST_LUADIR)/titan-compiler/"; \
	  install -m 0755 "$(ABI3_OUTPUT)/dts-gen/lua/titan_dts_lpeglabel.$(ABI3_SUPPORT_EXT)" "$(INST_LIBDIR)/"; \
	  if test -n "$(ABI3_EXE)"; then \
	    mkdir -p "$(INST_PREFIX)/titan-sdk/bin"; \
	    install -m 0755 "$(ABI3_OUTPUT)/dts-gen/titan-dts-gen-driver.exe" "$(INST_PREFIX)/titan-sdk/bin/"; \
	  fi; \
	fi
	install -m 0644 THIRD_PARTY_NOTICES.md LICENSE "$(INST_PREFIX)/"

# No release installation ever depends on a bootstrap or promotes a seed.
bootstrap-full:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs full "$(BOOTSTRAP_WORK)" "$(BOOTSTRAP_DISTFILES)"
bootstrap-check:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs check "$(BOOTSTRAP_WORK)" "$(BOOTSTRAP_DISTFILES)" "$(BOOTSTRAP_VERIFIED)" "$(BOOTSTRAP_PROOF_SHA256)" "$(BOOTSTRAP_ROCKS)"
bootstrap-update:
	"$(TITAN_NODE)" scripts/bootstrap_stage.mjs update "$(BOOTSTRAP_DEST)" "$(BOOTSTRAP_VERIFIED)" "$(BOOTSTRAP_PROOF_SHA256)"
