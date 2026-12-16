// Executed by LuaRocks from the packed source tree, never from the checkout.
// Only final providers, package assets and C support inputs enter dist/.
import {execFileSync} from 'node:child_process';
import {copyFileSync, cpSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';

const [, , action, prefix] = process.argv;
if (action === 'build') {
  const {M19_DRIVER: driver, M19_LINUX: linux, M19_BROWSER: browser} = process.env;
  for (const [pack, dir, suffixes] of [[linux, 'modules', ['a', 'so']], [browser, 'browser', ['a']]]) {
    execFileSync(driver, ['--target-pack', pack, '-t', 'src', '-o', dir, 'orbit_bonus'], {stdio: 'inherit'});
    mkdirSync(join('dist', dir), {recursive: true});
    for (const suffix of suffixes) {
      const filename = `orbit_bonus.${suffix}`;
      copyFileSync(join(dir, filename), join('dist', dir, filename));
    }
  }
  mkdirSync('dist/lib', {recursive: true});
  execFileSync('clang', ['-x', 'c', '-c', '-o', 'support.o', '-'], {input: 'int package_value(void) { return 5; }\n'});
  execFileSync('llvm-ar', ['rcsD', "dist/lib/lib bonus '$(unexpanded).a", 'support.o']);
} else if (action === 'install') {
  cpSync('dist', join(prefix, 'dist'), {recursive: true});
} else {
  throw new Error(`unexpected action: ${action}`);
}
