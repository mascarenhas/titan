// Executed by check_clang_bridge.mjs after compiling the same native bridge
// as the independent C clients. No LLVM shared library enters a Titan provider.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function dataLayout(driver, triple) {
  const ir = execFileSync(driver, ['-target', triple, '-ffreestanding', '-x', 'c',
    '-S', '-emit-llvm', '-o', '-', '-'], { input: '', encoding: 'utf8' });
  return ir.match(/^target datalayout = "([^"]+)"/m)[1];
}

function checkResults(text) {
  process.stdout.write(text);
  assert.match(text, /\[  PASSED  \] 17 tests\./);
  for (const name of ['linux_c_environment', 'wasm_c_environment', 'query_lifetime',
                       'rejection_and_recovery', 'header_only_query', 'quoted_header_owner', 'foreign_type_lookup',
                       'character_identity', 'target_header_authority', 'value_names_and_promotions', 'ordered_typed_aliases',
                       'nested_layout_closure', 'declaration_attributes', 'enum_carriers', 'dotted_field_projection',
                       'sibling_header_origin', 'prototype_parameter_names']) {
    assert(text.includes(`[       OK ] compiler_tests.clang_test.test_${name} `), name);
  }
}

export async function checkQueries(root, worker, driver, version) {
  const env = {
    TITAN_QUERY_DRIVER: driver, TITAN_QUERY_WORKER: worker, TITAN_QUERY_VERSION: version,
    TITAN_QUERY_ROOT: realpathSync('spec/backend/queries'),
    TITAN_QUERY_RUNTIME: realpathSync('titan-runtime'),
    TITAN_QUERY_WASI: realpathSync(join(process.env.WASI_SDK_PATH, 'share/wasi-sysroot')),
    TITAN_QUERY_CHOICE_SHA256: createHash('sha256').update(readFileSync('spec/backend/queries/second/choice.h')).digest('hex'),
    TITAN_QUERY_RESOURCES: execFileSync(driver, ['-print-resource-dir'], { encoding: 'utf8' }).trim(),
    TITAN_QUERY_SYSTEM: process.env.TITAN_SYSTEM_INCLUDES ||
      ['/usr/include/x86_64-linux-gnu', '/usr/include'].filter(existsSync).join(';'),
    TITAN_QUERY_LINUX_LAYOUT: dataLayout(driver, 'x86_64-unknown-linux-gnu'),
    TITAN_QUERY_WASM_LAYOUT: dataLayout(driver, 'wasm32-unknown-wasip1'),
  };
  for (const kind of ['native', 'browser']) {
    const out = join(root, kind);
    const args = ['-q', '-t', 'src;spec/compiler/titan', ...(kind === 'browser' ? ['-T', 'browser'] : [])];
    const suite = 'compiler_tests.clang_test';
    const image = join(out, 'tests');
    execFileSync('titanc', [...args, '--test', '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
      'titan-compiler.clang', 'titan-compiler.cmodel', suite]);
    execFileSync('titanc', [...args, '-j2', '--incremental', '-o', out, '--test', '--exe',
      kind === 'native' ? image : `${image}.mjs`, suite]);
    console.log(`${kind} Clang queries:`);
    if (kind === 'native') {
      const run = spawnSync(image, [], { env: { ...process.env, ...env }, encoding: 'utf8' });
      if (run.error) throw run.error;
      checkResults(run.stdout + run.stderr);
      assert.equal(run.status, 0);
    } else {
      const { default: create, compile } = await import(pathToFileURL(`${image}.mjs`));
      const chunks = [];
      const sink = bytes => { chunks.push(Buffer.from(bytes)); };
      let request;
      const app = create({
        ...await compile(), requireTrace: true,
        env, stdout: sink, stderr: sink,
        bindings: { 'compiler.clang': input => {
          assert(input instanceof Uint8Array);
          request ??= Buffer.from(input);
          return new Uint8Array(execFileSync(worker, [], { input, maxBuffer: (16 << 20) + 4 }));
        } },
      });
      try {
        const run = await app.run([]);
        checkResults(Buffer.concat(chunks).toString());
        assert.equal(run.kind, 'returned');
        assert.equal(run.status, 0);
      } finally {
        await app.dispose();
      }
      const wrongVersion = Buffer.from(request);
      wrongVersion[7]++;
      const excessive = Buffer.from(request);
      excessive.writeUInt32LE((16 << 20) + 1);
      for (const input of [wrongVersion, excessive, request.subarray(0, -1),
                           Buffer.concat([request, Buffer.from([0])])]) {
        const outcome = spawnSync(worker, [], { input });
        assert.equal(outcome.status, 2);
        assert.equal(outcome.stdout.length, 0);
        assert.match(outcome.stderr.toString(), /Clang frame/);
      }
      console.log('Rejected wrong-version, oversized, partial and trailing query requests');
    }
  }
}
