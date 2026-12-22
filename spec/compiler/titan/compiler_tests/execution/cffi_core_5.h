            #define UV_ERRNO_MAP(XX) \
                XX(EIO, -5) XX(EOF, -4095) XX(ECANCELED, -125)
            #define XX(code, value) UV_ ## code = value,
            typedef enum { UV_ERRNO_MAP(XX) } ffi_uv_errno_t;
            #undef XX
            static int ffi_uv_eio(void) { return UV_EIO; }
