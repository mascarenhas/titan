// node scripts/check_frontend_ffi.mjs OUTPUT_DIR QUERY_WORKER_OR_- LINUX_PACK WASM_PACK [--tir]
// Each compiler host checks both destinations against the same target packs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildQuery } from './llvm_worker.mjs';

const [output, query, linux, wasm, mode] = process.argv.slice(2);
assert(mode === undefined || mode === '--tir', 'expected --tir or no mode');
assert(output && query && linux && wasm, 'pass an output directory, worker or -, and Linux and Wasm pack roots');
const root = resolve(output);
const worker = query === '-' ? buildQuery(join(root, 'worker')) : realpathSync(query);
const tool = (...args) => execFileSync('llvm-config', args, { encoding: 'utf8' }).trim();
const driver = join(tool('--bindir'), 'clang');
const settings = {
  TITAN_FFI_DRIVER: driver, TITAN_FFI_WORKER: worker, TITAN_FFI_VERSION: tool('--version'),
  TITAN_FFI_RESOURCES: execFileSync(driver, ['-print-resource-dir'], { encoding: 'utf8' }).trim(),
  TITAN_FFI_FIXTURES: realpathSync('spec/compiler/titan/compiler_tests/checker_ffi'),
  TITAN_FFI_BACKEND: realpathSync('spec/backend'),
};
const suite = mode ? 'compiler_tests.tir_ffi_test' : 'compiler_tests.checker_ffi_test';
const cases = mode
  ? ['aggregate_snapshot', 'alias_and_enumerator_authority', 'aliased_recovery', 'automatic_and_counted_storage', 'borrowed_call_owners',
    'borrowed_literal_owners',
    'canonical_and_copied_entries', 'captured_const_address', 'checked_index_order', 'closed_catalog', 'fam_lowering_and_verifier', 'headerless_entry',
    'inline_storage_in_lexical_order', 'lua_storage_bridges',
    'mismatched_adapter_and_storage', 'no_hidden_state_in_raw_body', 'numeric_cast_modes', 'numeric_option_equality',
    'original_interior_owners_survive_reassignment', 'owned_copies', 'plain_character', 'projected_call_owners', 'projections_of_wide_c_numbers_raise',
    'promoted_storage',
    'raw_automatic_extent_and_character_array', 'raw_numeric_loop', 'rvalue_field_const_address', 'scope_adoption',
    'stable_subobject_address', 'uncounted_array_views', 'variadic_witness']
  : ['aggregate_plans', 'bool_logic_types', 'c_completion', 'c_ffi_cases', 'c_numeral_operands', 'c_operator_cases', 'callable_c_boundaries',
    'callback_and_aliases', 'character_identity', 'checker_c_cases', 'closed_completion', 'constant_conversion_cases',
    'counted_string_cases', 'counter_calls', 'declaration_compatibility_cases', 'errors_before_c_answers', 'flexible_provenance',
    'foreign_diagnostics', 'foreign_function_cases', 'foreign_type_alias_cases', 'generic_transient_argument',
    'initializer_c_cases', 'interface_c_signatures', 'macro_aggregate_cases', 'named_available', 'named_bad_labels',
    'named_indirect', 'named_positional_arity', 'named_record_omissions', 'named_unavailable', 'named_variadic',
    'nominal_storage_cases', 'optional_string_borrows', 'owned_copies', 'owned_type_cases', 'owner_decay_cases', 'pointer_conversion_cases',
    'pointer_equality_decisions', 'public_c_export_cases', 'qualified_storage', 'qualified_value_identity', 'query_recovery',
    'required_layouts', 'same_spelled_tags_are_distinct', 'scope_builtin_cases', 'semantic_c_cases', 'source_import_layouts',
    'stack_object_cases', 'string_pointer_cases', 'struct_literal_cases', 'surface_type_cases',
    'tag_name_cases', 'target_constant', 'target_profile_cases', 'transitive_copies', 'uncounted_array_views',
    'variadic_and_layout_closure', 'variadic_array_decay',
    'wide_enum_carriers'];
const expected = cases.map(name => `${suite}.test_${name}`);

function check(host, destination, status, output) {
  process.stdout.write(output);
  assert.equal(status, 0, `${host} -> ${destination}`);
  const observed = [...output.matchAll(/^\[ +OK \] (\S+)/gm)].map(hit => hit[1]);
  assert.deepEqual(observed.sort(), expected);
  writeFileSync(join(root, host, `${destination}.log`), output);
  console.log(`${host} -> ${destination}: ${expected.length} FFI cases passed`);
}

for (const host of ['native', 'browser']) {
  const out = join(root, host);
  const args = ['-q', '-t', 'src;spec/compiler/titan', ...(host === 'browser' ? ['-T', 'browser'] : [])];
  const image = join(out, host === 'browser' ? 'tests.mjs' : 'tests');
  // --lint rejects --source-first (check_lint_cli.mjs:68); --test enables source-first resolution without changing lint rules on non-test modules.
  execFileSync('titanc', [...args, '--test', '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.parser', 'titan-compiler.checker', 'titan-compiler.analysis', suite,
    ...(mode ? ['titan-compiler.tir', 'titan-compiler.lower', 'titan-compiler.verifier', 'titan-compiler.resolver'] : [])], { stdio: 'inherit' });
  execFileSync('titanc', [...args, '--incremental', '--test', '-j4', '-o', out, '--exe', image, suite],
    { stdio: 'inherit' });
  const factory = host === 'browser' ? await import(pathToFileURL(image)) : undefined;
  const bundle = factory && await factory.compile();
  for (const [destination, pack] of [['linux', linux], ['browser', wasm]]) {
    const env = { ...settings, TITAN_FFI_PACK: realpathSync(pack), TITAN_FFI_DESTINATION: destination };
    if (destination === 'linux') env.TITAN_FFI_SYSTEM = process.env.TITAN_SYSTEM_INCLUDES ||
      ['/usr/local/include', '/usr/include/x86_64-linux-gnu', '/usr/include'].filter(existsSync).join(';');
    const input = readFileSync(join(pack, 'target.tpk'));
    if (!factory) {
      const run = spawnSync(image, ['-v'], { env: { ...process.env, ...env }, input, encoding: 'utf8' });
      if (run.error) throw run.error;
      check(host, destination, run.status, run.stdout + run.stderr);
      continue;
    }
    const chunks = [];
    const sink = bytes => { chunks.push(Buffer.from(bytes)); };
    let sent = false;
    const app = factory.default({ ...bundle, requireTrace: true, env, stdout: sink, stderr: sink,
      stdin() { if (sent) return null; sent = true; return input; },
      bindings: { 'compiler.clang': frame => {
        assert(frame instanceof Uint8Array);
        return new Uint8Array(execFileSync(worker, [], { input: frame, maxBuffer: (16 << 20) + 4 }));
      } },
    });
    try {
      const run = await app.run(['-v']);
      check(host, destination, run.status, Buffer.concat(chunks).toString());
      assert.equal(run.kind, 'returned');
    } finally { await app.dispose(); }
  }
}
