rockspec_format = "3.0"
package = "titan"
version = "0.7.0-1"
source = {
   url = "file://titan-0.7.0-1.tar.gz",
   dir = "titan-0.7.0-1"
}
description = {
   summary = "The native Titan compiler, runtime and standard library",
   detailed = [[
      Builds the native compiler and providers from source using the verified
      portable compiler in this release. Requires Node 26 with JSPI, LLVM and
      Clang 23.1, LLD, CMake, pkg-config and system OpenSSL 3 or newer.
   ]],
   homepage = "https://titan-lang.dev",
   license = "MIT"
}
supported_platforms = { "linux" }
dependencies = {
   "lua ~> 5.5",
   "luafilesystem >= 1.9.0",
   "luv >= 1.52.1"
}
hooks = {
   post_install = '"$(LUA)" "$(PREFIX)/installer/titan_install.lua" publish "$(PREFIX)" "$(SCRIPTS_DIR)/.." "$(LUA_DIR)" "$(LUA_BINDIR)/luarocks"'
}
build = {
   type = "make",
   build_target = "all",
   install_target = "install",
   variables = {
      PREFIX = "$(LUA_DIR)",
      ROCKS_TREE = "$(SCRIPTS_DIR)/..",
      ROCK_LUA = "$(LUA)"
   },
   install_variables = {
      INST_PREFIX = "$(PREFIX)",
      INST_BINDIR = "$(BINDIR)",
      INST_LIBDIR = "$(LIBDIR)"
   },
   copy_directories = { "LICENSES" }
}
