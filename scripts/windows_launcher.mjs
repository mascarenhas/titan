// Builds tools/titanc_start.c for Windows: `NAME.exe` runs `NAME-driver.exe`
// beside it, which then loads Titan's DLLs from its own SDK and no other.
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

/** `pack` is lib/titan/0.7, and `work` a scratch directory. */
export function windowsLauncher({clang, pack, work, name, out, query = false, resources = 'titan-app.rc'}) {
  const vendor = resolve('vendor/windows-compiler'), res = join(work, name + '.res');
  mkdirSync(work, {recursive: true});
  execFileSync(join(dirname(clang), 'llvm-rc.exe'), ['/FO', res, join(vendor, resources)], {cwd: vendor});
  execFileSync(clang, ['-std=c11', '-municode', '-DLUA_BUILD_AS_DLL',
    '-DLUAI_FUNC=__declspec(dllimport) extern', '-DLUAI_DDEC(dec)=__declspec(dllimport) extern dec',
    '-DLUAI_DDEF=', '-DTITAN_BUILD_ABI3', `-DTITAN_START_NAME="${name}"`, ...(query ? ['-DTITAN_START_QUERY'] : []),
    '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections', '-O2',
    `-I${pack}/include/runtime`, `-I${pack}/include/lua`, 'tools/titanc_start.c', res,
    join(pack, 'lib/titan-runtime.a'), join(pack, 'lib/liblua55.a'), '-static-libgcc', '-lm', '-o', out]);
}
