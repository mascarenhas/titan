/* The runtime can ask titanc for its first provider path. This image must
 * never load a provider, including the compiler, to answer that question. */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wchar.h>
#else
#include <unistd.h>
#endif
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "lauxlib.h"
#include "titan.h"

/* Use the support module's exact rules, without loading any Lua libraries.
 * Keep both path lookup and construction of the sibling name protected. */
static int driver_path(lua_State *L) {
    int count = titan_path_lua_executable_dir(L);
    if (count != 1) return count;
#ifdef _WIN32
    lua_pushliteral(L, "\\titanc-driver.exe");
#else
    lua_pushliteral(L, "/titanc-driver");
#endif
    lua_concat(L, 2);
    return 1;
}

#ifdef _WIN32
static int forward(const char *driver) {
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, driver, -1, NULL, 0);
    wchar_t *program = size > 0 ? malloc((size_t)size * sizeof(*program)) : NULL;
    wchar_t *command = _wcsdup(GetCommandLineW());
    STARTUPINFOW startup = { .cb = sizeof(startup) };
    PROCESS_INFORMATION child;
    DWORD code = EXIT_FAILURE;
    if (!command || !program ||
        !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, driver, -1, program, size)) {
        fputs("titanc: cannot prepare the driver command line\n", stderr);
    } else if (!CreateProcessW(program, command, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &child)) {
        fprintf(stderr, "titanc: cannot start '%s' (Windows error %lu)\n", driver, GetLastError());
    } else {
        CloseHandle(child.hThread);
        if (WaitForSingleObject(child.hProcess, INFINITE) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(child.hProcess, &code)) {
            fprintf(stderr, "titanc: cannot wait for driver (Windows error %lu)\n", GetLastError());
            code = EXIT_FAILURE;
        }
        CloseHandle(child.hProcess);
    }
    free(command);
    free(program);
    return (int)code;
}

int wmain(int argc, wchar_t **argv) {
    int query = argc == 2 && wcscmp(argv[1], L"--print-root") == 0;
#else
int main(int argc, char **argv) {
    int query = argc == 2 && strcmp(argv[1], "--print-root") == 0;
#endif
    lua_State *L = luaL_newstate();
    if (!L) {
        fputs("titanc: cannot initialize path lookup\n", stderr);
        return EXIT_FAILURE;
    }
    int result = EXIT_FAILURE;
    lua_pushcfunction(L, query ? titan_path_lua_compiler_root : driver_path);
    if (lua_pcall(L, 0, LUA_MULTRET, 0) != LUA_OK || lua_gettop(L) != 1 || !lua_isstring(L, 1)) {
        const char *message = lua_tostring(L, -1);
        fprintf(stderr, "cannot locate the Titan %s: %s\n", query ? "installation root" : "compiler driver",
                message ? message : "path lookup failed");
    } else if (query) {
        if (puts(lua_tostring(L, 1)) >= 0 && fflush(stdout) == 0) result = EXIT_SUCCESS;
    } else {
        const char *driver = lua_tostring(L, 1);
#ifdef _WIN32
        result = forward(driver);
#else
        execv(driver, argv);
        fprintf(stderr, "titanc: cannot start '%s': %s\n", driver, strerror(errno));
#endif
    }
    lua_close(L);
    return result;
}
