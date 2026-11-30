#ifndef TITAN_THREAD_BROWSER_H
#define TITAN_THREAD_BROWSER_H

#include <stddef.h>
#include <stdint.h>
#include "titan/ffi.h"
#include "titan/browser.h"
#include "../transfer_native.h"

/* Process environment pointer in wasi-libc (snapshotted on browser thread spawn). */
extern char **environ;

/* Verified 64-hex image identity exported by the generated browser launcher. */
extern const char *titan_browser_trace_identity(void);

#define TITAN_BROWSER_THREAD_WIRE_MAGIC 0x54575002U
#define TITAN_BROWSER_THREAD_MAX_CAPACITY 1048576U
#define TITAN_BROWSER_THREAD_MAX_RESIZE_RETRIES 64
#define TITAN_BROWSER_THREAD_RETIRE_ABANDONED (-1073741824)
#define TITAN_BROWSER_THREAD_TRACE_OOM_BIT 1U

enum titan_browser_thread_rc {
  TITAN_BROWSER_THREAD_OK = 0,
  TITAN_BROWSER_THREAD_BUSY = 1,
  TITAN_BROWSER_THREAD_CLOSED = 2,
  TITAN_BROWSER_THREAD_OOM = 3,
  TITAN_BROWSER_THREAD_POISONED = 4,
  TITAN_BROWSER_THREAD_NEED_CAP = 5,
  TITAN_BROWSER_THREAD_SPAWN_FAILED = 6,
  TITAN_BROWSER_THREAD_NEED_IMPORTS_MODULE = 7
};

enum titan_browser_thread_state_kind {
  TITAN_BROWSER_THREAD_STATE_RUNNING = 0,
  TITAN_BROWSER_THREAD_STATE_SUCCEEDED = 1,
  TITAN_BROWSER_THREAD_STATE_FAILED = 2,
  TITAN_BROWSER_THREAD_STATE_CANCELLED = 3
};

enum titan_browser_thread_flags {
  TITAN_BROWSER_THREAD_FLAG_FINISHED = 1,
  TITAN_BROWSER_THREAD_FLAG_OBSERVED = 2,
  TITAN_BROWSER_THREAD_FLAG_ABANDONED = 4,
  TITAN_BROWSER_THREAD_FLAG_CANCEL_REQUESTED = 8,
  TITAN_BROWSER_THREAD_FLAG_RETIRED = 16
};

enum titan_browser_thread_cancellation_kind {
  TITAN_BROWSER_THREAD_CANCEL_DEFAULT = 0,
  TITAN_BROWSER_THREAD_CANCEL_SIMPLE = 1,
  TITAN_BROWSER_THREAD_CANCEL_COMPLEX = 2
};

enum titan_browser_thread_status_action {
  TITAN_BROWSER_THREAD_ACT_POLL = 0,
  TITAN_BROWSER_THREAD_ACT_OBSERVE = 1,
  TITAN_BROWSER_THREAD_ACT_POLL_RETIRE = 2,
  TITAN_BROWSER_THREAD_ACT_REGISTER_RETIRE = 3,
  TITAN_BROWSER_THREAD_ACT_UNREGISTER_RETIRE = 4,
  TITAN_BROWSER_THREAD_ACT_IS_POISONED = 5,
  TITAN_BROWSER_THREAD_ACT_GET_CAP_KEY = 6
};

/* Reviewed env.titan_browser_thread_* imports (scripts/browser_imports.lua). */
TITAN_WASM_IMPORT("titan_browser_thread_channel_create")
int32_t titan_browser_thread_channel_create(uint32_t capacity, uint32_t *out_chan);
TITAN_WASM_IMPORT("titan_browser_thread_channel_retain")
int32_t titan_browser_thread_channel_retain(uint32_t chan, int32_t kind);
TITAN_WASM_IMPORT("titan_browser_thread_channel_release")
int32_t titan_browser_thread_channel_release(uint32_t chan, int32_t kind, int32_t explicit_close);
TITAN_WASM_IMPORT("titan_browser_thread_channel_is_closed")
int32_t titan_browser_thread_channel_is_closed(uint32_t chan);
TITAN_WASM_IMPORT("titan_browser_thread_channel_try_send")
int32_t titan_browser_thread_channel_try_send(uint32_t chan, const uint8_t *pkt,
    uint32_t pkt_len, uint32_t *out_seq);
TITAN_WASM_IMPORT("titan_browser_thread_channel_try_recv")
int32_t titan_browser_thread_channel_try_recv(uint32_t chan, uint8_t *buf, uint32_t buf_cap,
    uint32_t *out_needed, uint32_t *out_seq);
TITAN_WASM_IMPORT("titan_browser_thread_spawn")
int32_t titan_browser_thread_spawn(const uint8_t *pkt, uint32_t pkt_len, uint32_t *out_ctrl);
TITAN_WASM_IMPORT("titan_browser_thread_take_entry")
int32_t titan_browser_thread_take_entry(uint32_t ctrl, uint8_t *buf, uint32_t buf_cap,
    uint32_t *out_needed);
TITAN_WASM_IMPORT("titan_browser_thread_complete")
int32_t titan_browser_thread_complete(uint32_t ctrl, uint32_t status_kind,
    const uint8_t *pkt, uint32_t pkt_len, uint32_t reason_kind,
    const uint8_t *trace_ptr, uint32_t trace_len);
TITAN_WASM_IMPORT("titan_browser_thread_status")
int32_t titan_browser_thread_status(uint32_t ctrl, uint32_t action,
    uintptr_t p1, uintptr_t p2, uintptr_t p3, uintptr_t p4);
TITAN_WASM_IMPORT("titan_browser_thread_take_outcome")
int32_t titan_browser_thread_take_outcome(uint32_t ctrl, uint32_t part,
    uint8_t *buf, uint32_t buf_cap, uint32_t *out_needed, uint32_t *out_meta);
TITAN_WASM_IMPORT("titan_browser_thread_cancel")
int32_t titan_browser_thread_cancel(uint32_t ctrl, const uint8_t *pkt, uint32_t pkt_len,
    uint32_t reason_kind);
TITAN_WASM_IMPORT("titan_browser_thread_take_cancel")
int32_t titan_browser_thread_take_cancel(uint32_t ctrl, uint8_t *buf, uint32_t buf_cap,
    uint32_t *out_needed, uint32_t *out_reason_kind);

/* One-expression pointer/offset bridges for SAB byte offsets stored in void *. */
static inline uint32_t titan_thread_ptr_to_u32(const void *p) {
  return (uint32_t)(uintptr_t)p;
}
static inline void *titan_thread_u32_to_ptr(uint32_t v) {
  return (void *)(uintptr_t)v;
}
TITAN_WASM_IMPORT("titan_browser_thread_release")
int32_t titan_browser_thread_release(uint32_t ctrl, uint32_t abandon);

#endif
