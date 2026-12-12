/* Test tooling only: dlopen("libnss3.so") avoids a dependency on certutil,
 * NSS headers, or Python ctypes when provisioning an isolated Linux Chromium
 * NSS trust database for HTTPS tests. */
#define _XOPEN_SOURCE 700
#include <dlfcn.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    unsigned int type;
    unsigned char *data;
    unsigned int len;
} SecItem;

typedef struct {
    unsigned int ssl;
    unsigned int email;
    unsigned int objects;
} CertTrust;

typedef char *(*Pk11PasswordFn)(void *slot, int retry, void *arg);

static char *empty_password(void *slot, int retry, void *arg) {
    (void)slot;
    (void)retry;
    (void)arg;
    return strdup("");
}

static void *must_sym(void *lib, const char *name) {
    void *sym = dlsym(lib, name);
    if (!sym) {
        fprintf(stderr, "nss_trust: missing symbol %s: %s\n", name, dlerror());
        exit(1);
    }
    return sym;
}

static void checked(const char *name, int rc) {
    if (rc != 0) {
        fprintf(stderr, "nss_trust: %s failed: %d\n", name, rc);
        exit(1);
    }
}

static unsigned char *read_pem_der(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "nss_trust: cannot open %s\n", path);
        exit(1);
    }
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    if (sz <= 0) {
        fclose(f);
        fprintf(stderr, "nss_trust: empty PEM file %s\n", path);
        exit(1);
    }
    fseek(f, 0, SEEK_SET);
    char *pem = (char *)malloc((size_t)sz + 1);
    if (!pem || fread(pem, 1, (size_t)sz, f) != (size_t)sz) {
        fclose(f);
        free(pem);
        fprintf(stderr, "nss_trust: failed reading %s\n", path);
        exit(1);
    }
    fclose(f);
    pem[sz] = '\0';

    const char *begin = strstr(pem, "-----BEGIN CERTIFICATE-----");
    const char *end = begin ? strstr(begin, "-----END CERTIFICATE-----") : NULL;
    if (!begin || !end) {
        free(pem);
        fprintf(stderr, "nss_trust: PEM certificate markers not found\n");
        exit(1);
    }
    begin += strlen("-----BEGIN CERTIFICATE-----");

    static int8_t dec[256];
    static int init_dec = 0;
    if (!init_dec) {
        memset(dec, -1, sizeof(dec));
        for (int i = 0; i < 26; i++) dec['A' + i] = (int8_t)i;
        for (int i = 0; i < 26; i++) dec['a' + i] = (int8_t)(26 + i);
        for (int i = 0; i < 10; i++) dec['0' + i] = (int8_t)(52 + i);
        dec['+'] = 62;
        dec['/'] = 63;
        init_dec = 1;
    }

    unsigned char *der = (unsigned char *)malloc((size_t)(end - begin));
    if (!der) {
        free(pem);
        fprintf(stderr, "nss_trust: out of memory\n");
        exit(1);
    }
    size_t n = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (const char *p = begin; p < end; p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '=' || c == '\r' || c == '\n' || c == ' ' || c == '\t') continue;
        int8_t v = dec[c];
        if (v < 0) {
            free(der);
            free(pem);
            fprintf(stderr, "nss_trust: invalid base64 byte 0x%02x\n", c);
            exit(1);
        }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            der[n++] = (unsigned char)((acc >> bits) & 0xffu);
        }
    }
    free(pem);
    *out_len = n;
    return der;
}

int main(int argc, char **argv) {
    if (argc != 2 && argc != 3) {
        fprintf(stderr, "usage: nss_trust DB_DIR [CA_PEM]\n");
        return 2;
    }
    char abs_db[PATH_MAX];
    if (!realpath(argv[1], abs_db)) {
        fprintf(stderr, "nss_trust: cannot resolve %s\n", argv[1]);
        return 1;
    }
    char spec[PATH_MAX + 8];
    snprintf(spec, sizeof(spec), "sql:%s", abs_db);

    void *nss = dlopen("libnss3.so", RTLD_LAZY | RTLD_LOCAL);
    if (!nss) {
        fprintf(stderr, "nss_trust: cannot load libnss3.so: %s\n", dlerror());
        return 1;
    }

    int (*NSS_InitReadWrite)(const char *) = must_sym(nss, "NSS_InitReadWrite");
    int (*NSS_Shutdown)(void) = must_sym(nss, "NSS_Shutdown");
    void *(*CERT_GetDefaultCertDB)(void) = must_sym(nss, "CERT_GetDefaultCertDB");
    void *(*CERT_NewTempCertificate)(void *, SecItem *, char *, int, int) =
        must_sym(nss, "CERT_NewTempCertificate");
    void *(*PK11_GetInternalKeySlot)(void) = must_sym(nss, "PK11_GetInternalKeySlot");
    void (*PK11_FreeSlot)(void *) = must_sym(nss, "PK11_FreeSlot");
    int (*PK11_NeedUserInit)(void *) = must_sym(nss, "PK11_NeedUserInit");
    int (*PK11_InitPin)(void *, const char *, const char *) = must_sym(nss, "PK11_InitPin");
    int (*PK11_Authenticate)(void *, int, void *) = must_sym(nss, "PK11_Authenticate");
    int (*PK11_ImportCert)(void *, void *, unsigned long, const char *, int) =
        must_sym(nss, "PK11_ImportCert");
    void *(*CERT_FindCertByNickname)(void *, const char *) =
        must_sym(nss, "CERT_FindCertByNickname");
    int (*CERT_ChangeCertTrust)(void *, void *, CertTrust *) =
        must_sym(nss, "CERT_ChangeCertTrust");
    int (*CERT_GetCertTrust)(void *, CertTrust *) = must_sym(nss, "CERT_GetCertTrust");
    void (*CERT_DestroyCertificate)(void *) = must_sym(nss, "CERT_DestroyCertificate");
    void (*PK11_SetPasswordFunc)(Pk11PasswordFn) = must_sym(nss, "PK11_SetPasswordFunc");

    PK11_SetPasswordFunc(empty_password);
    checked("NSS_InitReadWrite", NSS_InitReadWrite(spec));
    void *db = CERT_GetDefaultCertDB();
    char nickname[] = "Titan browser network test CA";

    if (argc == 3) {
        size_t der_len = 0;
        unsigned char *der = read_pem_der(argv[2], &der_len);
        SecItem item = { 0, der, (unsigned int)der_len };
        void *cert = CERT_NewTempCertificate(db, &item, nickname, 0, 1);
        free(der);
        if (!cert) {
            fprintf(stderr, "nss_trust: NSS did not decode the test CA\n");
            return 1;
        }
        void *slot = PK11_GetInternalKeySlot();
        if (PK11_NeedUserInit(slot)) {
            checked("PK11_InitPin", PK11_InitPin(slot, NULL, NULL));
        }
        checked("PK11_Authenticate", PK11_Authenticate(slot, 1, NULL));
        checked("PK11_ImportCert", PK11_ImportCert(slot, cert, 0, nickname, 0));
        CERT_DestroyCertificate(cert);
        PK11_FreeSlot(slot);

        cert = CERT_FindCertByNickname(db, nickname);
        if (!cert) {
            fprintf(stderr, "nss_trust: NSS did not persist the test CA\n");
            return 1;
        }
        CertTrust trust = { 0x18u, 0u, 0u };
        checked("CERT_ChangeCertTrust", CERT_ChangeCertTrust(db, cert, &trust));
        CERT_DestroyCertificate(cert);
    } else {
        void *cert = CERT_FindCertByNickname(db, nickname);
        if (!cert) {
            fprintf(stderr, "nss_trust: NSS test CA is missing on read-back\n");
            return 1;
        }
        CertTrust trust = { 0u, 0u, 0u };
        checked("CERT_GetCertTrust", CERT_GetCertTrust(cert, &trust));
        if ((trust.ssl & 0x18u) != 0x18u) {
            fprintf(stderr, "nss_trust: NSS test CA is not trusted\n");
            return 1;
        }
        CERT_DestroyCertificate(cert);
    }
    checked("NSS_Shutdown", NSS_Shutdown());
    return 0;
}
