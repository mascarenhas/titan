/* A file-format fixture, not a loader: inspect names and bytes, never run it.
** The build supplies an independently encoded TTMD array for the target. */
#if defined(__APPLE__)
#define SECTION "__TEXT,__titanmeta"
#elif defined(_WIN32)
#define SECTION ".ttmeta"
#else
#define SECTION ".titan.meta"
#endif
#ifdef _WIN32
#define API __declspec(dllexport)
#else
#define API __attribute__((visibility("default")))
#endif

#ifndef PAYLOAD
#define PAYLOAD 42
#endif

#ifdef AUXILIARY
#ifdef FORBIDDEN
extern int dlopen(void);
API int fixture_helper(void) { return dlopen(); }
#else
API int fixture_helper(void) { return PAYLOAD; }
#endif
#else
#ifndef NO_METADATA
__attribute__((aligned(1), section(SECTION)))
const unsigned char fixture_record[] = {TTMD_DATA};
#endif

API const char *m_abi_value(void) { return "3"; }
API int m_abi(void *state) { return state != 0; }
#ifndef NO_METADATA
API const void *m_types(void) { return fixture_record; }
API const void *m_layouts(void) { return fixture_record; }
#endif
#ifndef PARTIAL
#ifdef RAW_ENTRY
API int m_\u2133_id_titan(int x) { return x; }
#endif
#if defined(DATA_ENTRY)
API int m_init = PAYLOAD;
API int luaopen_m(void *state) { return state ? m_init : 0; }
static int *const slot = &m_init;
#else
#ifdef WEAK_ENTRY
__attribute__((weak))
#endif
API int m_init(void) { return PAYLOAD; }
API int luaopen_m(void *state) { return state ? m_init() : 0; }
static int (*const slot)(void) = m_init;
#endif
API const void *m_runtime(void) { return &slot; }
API const void *m_symbols(void) { return &m_runtime; }
#if defined(EXTRA_TYPES) || defined(SECOND_PROTOCOL)
API int z_types(void) { return 99; }
#endif
#ifdef SECOND_PROTOCOL
API const char *z_abi_value(void) { return "3"; }
API int z_abi(void *state) { return m_abi(state); }
API const void *z_layouts(void) { return fixture_record; }
API int z_init(void) { return PAYLOAD; }
API int luaopen_z(void *state) { return luaopen_m(state); }
API const void *z_runtime(void) { return &slot; }
API const void *z_symbols(void) { return &z_runtime; }
#endif
#endif
#endif
