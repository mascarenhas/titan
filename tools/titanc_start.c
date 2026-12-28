/* The runtime can ask titanc for its first provider path. This image must
 * never load a provider, including the compiler, to answer that question. */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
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

/* titan-dts-gen has a launcher of its own on Windows. Only titanc answers
 * --print-root itself. */
#ifndef TITAN_START_NAME
#define TITAN_START_NAME "titanc"
#define TITAN_START_QUERY
#endif
#ifdef TITAN_START_QUERY
#define TITAN_START_IS_QUERY 1
#else
#define TITAN_START_IS_QUERY 0
#endif

/* Use the support module's exact rules, without loading any Lua libraries.
 * Keep both path lookup and construction of the sibling name protected. */
static int driver_path(lua_State *L) {
    int count = titan_path_lua_executable_dir(L);
    if (count != 1) return count;
#ifdef _WIN32
    lua_pushliteral(L, "\\" TITAN_START_NAME "-driver.exe");
#else
    lua_pushliteral(L, "/" TITAN_START_NAME "-driver");
#endif
    lua_concat(L, 2);
    return 1;
}

#ifdef _WIN32
#define TITAN_WIDEN_IMPL(s) L##s
#define TITAN_WIDEN(s) TITAN_WIDEN_IMPL(s)
#define TITAN_WIN_VERSIONED_PATH_VAR \
    TITAN_WIDEN(TITAN_PATH_VAR) TITAN_WIDEN(TITAN_LIBRARY_VERSION_SUFFIX)
#define TITAN_WIN_PLAIN_PATH_VAR TITAN_WIDEN(TITAN_PATH_VAR)
#define TITAN_WIN_CALLER_PATH_VAR L"TITAN_DRIVER_CALLER_PATH"
#define TITAN_WIN_DRIVER_PATH \
    L"!\\..\\lib\\titan\\" TITAN_WIDEN(TITAN_LIBRARY_VERSION)

/* Returns 1 with malloc'd *out (possibly empty), 0 if absent, -1 on error. */
static int read_win_env(const wchar_t *name, wchar_t **out) {
    DWORD capacity, length;
    *out = NULL;
    SetLastError(ERROR_SUCCESS);
    capacity = GetEnvironmentVariableW(name, NULL, 0);
    if (capacity == 0) {
        DWORD error = GetLastError();
        if (error == ERROR_ENVVAR_NOT_FOUND) return 0;
        if (error == ERROR_SUCCESS) {
            *out = _wcsdup(L"");
            if (!*out) {
                fputs(TITAN_START_NAME ": out of memory reading environment\n", stderr);
                return -1;
            }
            return 1;
        }
        fprintf(stderr, TITAN_START_NAME ": cannot read environment (Windows error %lu)\n", error);
        return -1;
    }
    for (;;) {
        wchar_t *buf = malloc((size_t)capacity * sizeof(*buf));
        if (!buf) {
            fputs(TITAN_START_NAME ": out of memory reading environment\n", stderr);
            return -1;
        }
        SetLastError(ERROR_SUCCESS);
        length = GetEnvironmentVariableW(name, buf, capacity);
        if (length == 0) {
            DWORD error = GetLastError();
            if (error == ERROR_ENVVAR_NOT_FOUND) {
                free(buf);
                return 0;
            }
            if (error == ERROR_SUCCESS) {
                buf[0] = L'\0';
                *out = buf;
                return 1;
            }
            free(buf);
            fprintf(stderr, TITAN_START_NAME ": cannot read environment (Windows error %lu)\n", error);
            return -1;
        }
        if (length < capacity) {
            *out = buf;
            return 1;
        }
        free(buf);
        capacity = length;
    }
}

/* Windows titanc-driver.exe dynamically links sibling titan/titan-compiler DLLs.
 * Record the caller's effective TITAN_PATH_0_7 / TITAN_PATH (distinguishing
 * unset from present-empty) and isolate TITAN_PATH_0_7 to the driver's own SDK. */
static int isolate_driver_path(void) {
    wchar_t *caller = NULL;
    int status = read_win_env(TITAN_WIN_VERSIONED_PATH_VAR, &caller);
    if (status == 0) status = read_win_env(TITAN_WIN_PLAIN_PATH_VAR, &caller);
    if (status < 0) return 0;
    int ok = 0;
    DWORD error = ERROR_SUCCESS;
    if (status == 0) {
        ok = SetEnvironmentVariableW(TITAN_WIN_CALLER_PATH_VAR, L"unset") != 0;
        if (!ok) error = GetLastError();
    } else {
        size_t len = wcslen(caller);
        if (len > SIZE_MAX / sizeof(wchar_t) - 5) {
            fputs(TITAN_START_NAME ": environment value is too large\n", stderr);
            free(caller);
            return 0;
        }
        wchar_t *tagged = malloc((4 + len + 1) * sizeof(*tagged));
        if (!tagged) {
            fputs(TITAN_START_NAME ": out of memory preparing driver environment\n", stderr);
            free(caller);
            return 0;
        }
        wmemcpy(tagged, L"set:", 4);
        wmemcpy(tagged + 4, caller, len + 1);
        ok = SetEnvironmentVariableW(TITAN_WIN_CALLER_PATH_VAR, tagged) != 0;
        if (!ok) error = GetLastError();
        free(tagged);
        free(caller);
    }
    if (!ok) {
        fprintf(stderr, TITAN_START_NAME ": cannot record caller Titan path (Windows error %lu)\n", error);
        return 0;
    }
    if (!SetEnvironmentVariableW(TITAN_WIN_VERSIONED_PATH_VAR, TITAN_WIN_DRIVER_PATH)) {
        fprintf(stderr, TITAN_START_NAME ": cannot isolate driver Titan path (Windows error %lu)\n", GetLastError());
        return 0;
    }
    return 1;
}

static int forward(const char *driver) {
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, driver, -1, NULL, 0);
    wchar_t *program = size > 0 ? malloc((size_t)size * sizeof(*program)) : NULL;
    wchar_t *command = _wcsdup(GetCommandLineW());
    STARTUPINFOW startup = { .cb = sizeof(startup) };
    PROCESS_INFORMATION child;
    DWORD code = EXIT_FAILURE;
    if (!command || !program ||
        !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, driver, -1, program, size)) {
        fputs(TITAN_START_NAME ": cannot prepare the driver command line\n", stderr);
    } else if (!isolate_driver_path()) {
        /* Diagnostic already printed. */
    } else if (!CreateProcessW(program, command, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &child)) {
        fprintf(stderr, TITAN_START_NAME ": cannot start '%s' (Windows error %lu)\n", driver, GetLastError());
    } else {
        CloseHandle(child.hThread);
        if (WaitForSingleObject(child.hProcess, INFINITE) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(child.hProcess, &code)) {
            fprintf(stderr, TITAN_START_NAME ": cannot wait for driver (Windows error %lu)\n", GetLastError());
            code = EXIT_FAILURE;
        }
        CloseHandle(child.hProcess);
    }
    free(command);
    free(program);
    return (int)code;
}

int wmain(int argc, wchar_t **argv) {
    int query = TITAN_START_IS_QUERY && argc == 2 && wcscmp(argv[1], L"--print-root") == 0;
#else
int main(int argc, char **argv) {
    int query = TITAN_START_IS_QUERY && argc == 2 && strcmp(argv[1], "--print-root") == 0;
#endif
    lua_State *L = luaL_newstate();
    if (!L) {
        fputs(TITAN_START_NAME ": cannot initialize path lookup\n", stderr);
        return EXIT_FAILURE;
    }
    int result = EXIT_FAILURE;
    lua_pushcfunction(L, query ? titan_path_lua_compiler_root : driver_path);
    if (lua_pcall(L, 0, LUA_MULTRET, 0) != LUA_OK || lua_gettop(L) != 1 || !lua_isstring(L, 1)) {
        const char *message = lua_tostring(L, -1);
        fprintf(stderr, "cannot locate the Titan %s: %s\n", query ? "installation root" : TITAN_START_NAME " driver",
                message ? message : "path lookup failed");
    } else if (query) {
        if (puts(lua_tostring(L, 1)) >= 0 && fflush(stdout) == 0) result = EXIT_SUCCESS;
    } else {
        const char *driver = lua_tostring(L, 1);
#ifdef _WIN32
        result = forward(driver);
#else
        execv(driver, argv);
        fprintf(stderr, TITAN_START_NAME ": cannot start '%s': %s\n", driver, strerror(errno));
#endif
    }
    lua_close(L);
    return result;
}
