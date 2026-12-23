# Disjoint compiler test partition manifest (ABI 3).
# Every test module under spec/compiler/titan/compiler_tests belongs to
# exactly one partition, enforced by scripts/check_compiler_tests.lua:
#   1. Cross-OS portable aggregate (`make compiler-test` on Linux/macOS/Windows;
#      portable `.titan` subset also runs on Browser Node 26 JSPI via
#      `make compiler-browser-test` with exact-ID parity against native).
#   2. Dedicated FFI / Clang bridge harnesses (`make compiler-ffi-test` via
#      scripts/check_frontend_ffi.mjs and scripts/check_clang_bridge.mjs),
#      which supply stdin target.tpk, TITAN_FFI_* / TITAN_QUERY_* settings,
#      and JSPI `compiler.clang`.
#   3. POSIX host suites (`make compiler-posix-test` on Linux & macOS),
#      requiring POSIX symlinks (`ln -s`) or `.so` dynamic libraries.
#   4. Linux ELF / DSO / SDK host suites (`make compiler-host-test` on Linux).
#   5. Browser-SDK / WASI / Binaryen / Chrome native compiler gates
#      (`make compiler-browser-gates-test`), requiring Browser SDK + Chrome.

# Cross-OS portable `.native.titan` modules that run in `make compiler-test`
# on Linux, macOS, and Windows but do not have browser targets. Listed
# explicitly so `scripts/check_compiler_tests.lua compare-ids` never exempts
# missing portable browser owners by survivor filtering.
TITAN_COMPILER_TEST_PORTABLE_NATIVE_ONLY_ROOTS := \
	compiler_tests.depfile_test \
	compiler_tests.driver_stdlib_test \
	compiler_tests.execution.cffi_core_native_test \
	compiler_tests.execution.closures_ffi_file_test \
	compiler_tests.execution.variadic_deep_test \
	compiler_tests.path_surface_test

TITAN_COMPILER_TEST_FFI_HARNESS_ROOTS := \
	compiler_tests.checker_ffi_test \
	compiler_tests.tir_ffi_test \
	compiler_tests.clang_test

TITAN_COMPILER_TEST_POSIX_HOST_ROOTS := \
	compiler_tests.build_coordination_test \
	compiler_tests.compiler_io_migration_test \
	compiler_tests.discovery_migration_test \
	compiler_tests.execution.backtrace_parity_test \
	compiler_tests.execution.backtrace_test \
	compiler_tests.execution.cffi_shadowed_incremental_test \
	compiler_tests.execution.cli_apps_test \
	compiler_tests.execution.da_dso_test \
	compiler_tests.execution.dense_arrays_cli_test \
	compiler_tests.execution.error_native_test \
	compiler_tests.execution.foreign_dso_test \
	compiler_tests.execution.nom_provider_test \
	compiler_tests.execution.patch066_cli_test \
	compiler_tests.toolchain_discovery_test

TITAN_COMPILER_TEST_LINUX_HOST_ROOTS := \
	compiler_tests.abi_runtime_test \
	compiler_tests.binary_compat_dso_test \
	compiler_tests.bundled_deps_test \
	compiler_tests.container_real_test \
	compiler_tests.dense_array_runtime_test \
	compiler_tests.doc_check_test \
	compiler_tests.execution.foreign_scope_runtime_test \
	compiler_tests.installer_test \
	compiler_tests.packaging_test \
	compiler_tests.root_launcher_test \
	compiler_tests.so_trace_names_test

TITAN_COMPILER_TEST_BROWSER_GATE_ROOTS := \
	compiler_tests.browser_gates_test \
	compiler_tests.browser_images_test \
	compiler_tests.browser_incremental_closure_test \
	compiler_tests.browser_providers_test \
	compiler_tests.browser_runtime_gates_test \
	compiler_tests.browser_sdk_test \
	compiler_tests.browser_stdlib_audit_test \
	compiler_tests.browser_toolchain_test \
	compiler_tests.c_model_semantics_test \
	compiler_tests.c_types_defines_foreign_test \
	compiler_tests.cdriver_env_facade_test \
	compiler_tests.clang_cpp_test \
	compiler_tests.dts_suite_test \
	compiler_tests.minicoro_test \
	compiler_tests.playground_publication_test

TITAN_COMPILER_TEST_PORTABLE_EXCLUDES := \
	$(foreach m,$(TITAN_COMPILER_TEST_FFI_HARNESS_ROOTS) $(TITAN_COMPILER_TEST_POSIX_HOST_ROOTS) $(TITAN_COMPILER_TEST_LINUX_HOST_ROOTS) $(TITAN_COMPILER_TEST_BROWSER_GATE_ROOTS),--test-exclude $(m))

TITAN_COMPILER_TEST_BROWSER_EXCLUDES := \
	$(foreach m,$(TITAN_COMPILER_TEST_FFI_HARNESS_ROOTS),--test-exclude $(m))
