#ifndef TITAN_BROWSER_H
#define TITAN_BROWSER_H

#include <stddef.h>
#include <stdint.h>
#include <lua.h>
#include <titan/ffi.h>

/* The bridge is an in-process wasm32 ABI, not a serialized message format.
 * All counts and identities are unsigned 32-bit, operation ids unsigned 64-bit.
 * Zero is never a live state, slot, generation or operation id. */
enum titan_browser_kind {
  TITAN_BROWSER_NIL = 0,
  TITAN_BROWSER_BOOLEAN = 1,
  TITAN_BROWSER_INTEGER = 2,
  TITAN_BROWSER_FLOAT = 3,
  TITAN_BROWSER_STRING = 4,
  TITAN_BROWSER_BYTES = 5,
  TITAN_BROWSER_HANDLE = 6,
  TITAN_BROWSER_CALLABLE = 7,
  TITAN_BROWSER_REQUEST = 8,
  TITAN_BROWSER_SYNC_CALLABLE = 9,
  TITAN_BROWSER_OPTIONS = 10
};
enum titan_browser_status {
  TITAN_BROWSER_OK = 0,
  TITAN_BROWSER_TITAN_ERROR = 1,
  TITAN_BROWSER_JS_ERROR = 2,
  TITAN_BROWSER_STATE = 3,
  TITAN_BROWSER_MEMORY = 4
};
enum titan_browser_operation {
  TITAN_BROWSER_INITIALIZE = 1,
  TITAN_BROWSER_MAIN = 2,
  TITAN_BROWSER_INVOKE = 3,
  TITAN_BROWSER_CLOSE = 5
};
enum titan_browser_request_mode {
  TITAN_BROWSER_START = 0,
  TITAN_BROWSER_LISTEN = 1,
  TITAN_BROWSER_START_INVOKE_ASYNC = 2,
  TITAN_BROWSER_START_CALL_ASYNC = 3,
  TITAN_BROWSER_START_AWAIT_PROMISE = 4
};
enum titan_browser_op_kind {
  TITAN_BROWSER_OP_GET = 1,
  TITAN_BROWSER_OP_SET = 2,
  TITAN_BROWSER_OP_INVOKE = 3,
  TITAN_BROWSER_OP_CONSTRUCT = 4,
  TITAN_BROWSER_OP_INSTANCEOF = 5,
  TITAN_BROWSER_OP_GET_PATH = 6,
  TITAN_BROWSER_OP_SET_PATH = 7,
  TITAN_BROWSER_OP_INVOKE_PATH = 8
};
enum titan_browser_bytes_sink_op {
  TITAN_BROWSER_SINK_BLOB = 1,
  TITAN_BROWSER_SINK_IMAGE_DATA_RGBA = 2,
  TITAN_BROWSER_SINK_TYPED_ALLOC = 3,
  TITAN_BROWSER_SINK_TYPED_FROM_BYTES = 4,
  TITAN_BROWSER_SINK_TYPED_WRITE = 5,
  TITAN_BROWSER_SINK_TYPED_WRITE_BYTES = 6,
  TITAN_BROWSER_SINK_TYPED_READ = 7,
  TITAN_BROWSER_SINK_TYPED_BYTE_LENGTH = 8,
  TITAN_BROWSER_SINK_TYPED_LENGTH = 9,
  TITAN_BROWSER_SINK_TYPED_SUBARRAY = 10,
  TITAN_BROWSER_SINK_WEBGL_BUFFER_SUB = 11,
  TITAN_BROWSER_SINK_WEBGL_TEX_SUB_2D = 12,
  TITAN_BROWSER_SINK_WEBGL_BUFFER_DATA = 13,
  TITAN_BROWSER_SINK_WEBGL_TEX_IMAGE_2D = 14,
  TITAN_BROWSER_SINK_WEBGL_READ_PIXELS = 15,
  TITAN_BROWSER_SINK_CANVAS_PUT_IMAGE_DATA = 16
};
enum titan_browser_typed_kind {
  TITAN_BROWSER_TYPED_U8 = 1,
  TITAN_BROWSER_TYPED_U8_CLAMPED = 2,
  TITAN_BROWSER_TYPED_I8 = 3,
  TITAN_BROWSER_TYPED_I16 = 4,
  TITAN_BROWSER_TYPED_U16 = 5,
  TITAN_BROWSER_TYPED_I32 = 6,
  TITAN_BROWSER_TYPED_U32 = 7,
  TITAN_BROWSER_TYPED_F32 = 8,
  TITAN_BROWSER_TYPED_F64 = 9
};

/* Bounded limits shared by Titan and the JavaScript loader. */
#define TITAN_BROWSER_MAX_OPTIONS_DEPTH 2u
#define TITAN_BROWSER_MAX_OPTIONS_PAIRS 64u
#define TITAN_BROWSER_MAX_OPTIONS_KEY_BYTES 256u
#define TITAN_BROWSER_MAX_SYNC_CALLBACK_DEPTH 16u

/* Flags in titan_browser_sync_result.reserved (0 for trusted C callers):
 * - bit 0: JS caller will expose a returned CallableView wrapper and own release/rollback.
 * - bit 1: JS caller may invoke ONLY PIN_SYNC (BrowserSyncCallback) pins, never PIN_SHARED. */
#define TITAN_BROWSER_SYNC_EXPOSE_CALLABLE 1u
#define TITAN_BROWSER_SYNC_REQUIRE_SYNC_PIN 2u
enum titan_browser_relinquish_mode {
  TITAN_BROWSER_TURN = 0,
  TITAN_BROWSER_WAIT = 1,
  /* The state holds its own wake source (an open BrowserPin); park even when
   * the loader has none. */
  TITAN_BROWSER_WAIT_HELD = 2
};
/* A wait with no wake source returns IDLE without suspending. The first
 * relinquish after dispose() began resolves DISPOSING once; afterwards every
 * resumed relinquish reports DISPOSING instead of RESUMED. */
enum titan_browser_relinquish_status {
  TITAN_BROWSER_RESUMED = 0,
  TITAN_BROWSER_IDLE = 1,
  TITAN_BROWSER_DISPOSING = 2
};
enum titan_browser_delivery_kind {
  TITAN_BROWSER_DELIVER_NONE = 0,
  TITAN_BROWSER_DELIVER_NOTIFY = 1,
  TITAN_BROWSER_DELIVER_CALL = 2,
  TITAN_BROWSER_DELIVER_UNDELIVERED = 4
};

typedef union titan_browser_scalar {
  int64_t integer;
  double number;
} titan_browser_scalar;
typedef struct titan_browser_value {
  uint32_t kind;
  uint32_t state;
  /* Scalar payload for BOOLEAN, INTEGER and FLOAT; unused for other kinds. */
  titan_browser_scalar scalar;
  const unsigned char *bytes;
  uint32_t length;
  uint32_t slot;
  uint32_t generation;
} titan_browser_value;

/* Outbound-only options bag entry: 40 bytes, alignment 8 on wasm32.
 * In titan_browser_value with kind == TITAN_BROWSER_OPTIONS:
 *   bytes  = (const unsigned char *)entries (8-byte aligned, or NULL when length == 0)
 *   length = entry_count (0..TITAN_BROWSER_MAX_OPTIONS_PAIRS) */
typedef struct titan_browser_option_entry {
  const unsigned char *key;
  uint32_t key_length;
  titan_browser_value value;
} titan_browser_option_entry;

/* Imports fill a zero-initialized response and always return normally.
 * status is independent of value kind; state is filled on every status.
 * thrown_slot/generation own the exact thrown JS value, even undefined/null/
 * false. The caller clears adopted slots; dispose releases remaining units.
 * Nonempty message and STRING/BYTES result
 * buffers are malloc-owned; dispose frees them even on a failed import.
 * JS must use current memory views after allocating. length is the exact
 * returned byte count. */
typedef struct titan_browser_response {
  uint32_t status;
  uint32_t state;
  titan_browser_value value;
  const unsigned char *message;
  uint32_t message_length;
  uint32_t thrown_slot;
  uint32_t thrown_generation;
} titan_browser_response;

/* complete copies all arrays, bytes and trace synchronously. Export promise
 * fulfillment means physical retirement only; this is the application result.
 * Each admitted entry emits exactly one record with its supplied id and kind. */
typedef struct titan_browser_completion {
  uint64_t operation_id;
  uint32_t operation;
  uint32_t status;
  int32_t application_status;
  uint32_t result_count;
  const titan_browser_value *results;
  const unsigned char *message;
  uint32_t message_length;
  const unsigned char *trace;
  uint32_t trace_length;
} titan_browser_completion;

/* One host item that deliver() runs inside a drive. id names the item for
 * item_done and settle; args stay host-owned until titan_browser_host_item_done.
 * UNDELIVERED has identity zero, no arguments, settlement or item_done. */
typedef struct titan_browser_delivery {
  uint64_t id;
  uint32_t kind;
  uint32_t slot;
  uint32_t generation;
  uint32_t argc;
  const titan_browser_value *args;
} titan_browser_delivery;

/* A pinned callable's identity, which C keeps as callback user data. Copy it
 * from BrowserPin:identity(); a stale identity is refused by generation. */
typedef struct titan_browser_identity {
  uint32_t state;
  uint32_t slot;
  uint32_t generation;
} titan_browser_identity;

/* The caller zero-initializes the result. After any status it frees message,
 * trace and a STRING/BYTES value's bytes, all malloc-owned when present. A
 * HANDLE value stays valid while its Titan BrowserHandle is open, a CALLABLE
 * one while a BrowserPin or a live JavaScript wrapper holds the function.
 * MEMORY, which also reports a result, message, trace or refusal copy that
 * could not be allocated, carries no message, trace or value. */
typedef struct titan_browser_sync_result {
  uint32_t status;
  uint32_t reserved;
  titan_browser_value value;
  const unsigned char *message;
  uint32_t message_length;
  const unsigned char *trace;
  uint32_t trace_length;
} titan_browser_sync_result;

/* titan_browser_callback_enter fills L, the callback thread to run on, and
 * depth; titan_browser_callback_leave takes the same frame back. */
typedef struct titan_browser_callback_frame {
  lua_State *L;
  uint32_t state;
  uint32_t depth;
} titan_browser_callback_frame;

typedef struct titan_browser_state_record {
  lua_State *L;
  uint32_t token;
  int closing;
  int configured;
  TValue invoke_handler;
  TValue release_handler;
  titan_browser_completion *fallback;
  /* Synchronous C callbacks: entries like invoke_handler, the thread the next
   * callback level runs on (NULL while it is being prepared), and the depth. */
  TValue callback_handler;
  TValue call_sync_handler;
  lua_State *callback_next;
  uint32_t callback_depth;
} titan_browser_state_record;

#if defined(__wasm__) || defined(TITAN_TARGET_BROWSER)
_Static_assert(sizeof(void *) == 4, "browser bridge requires wasm32");
_Static_assert(sizeof(titan_browser_scalar) == 8, "browser scalar layout");
_Static_assert(sizeof(titan_browser_value) == 32, "browser value layout");
_Static_assert(offsetof(titan_browser_value, state) == 4, "browser state offset");
_Static_assert(offsetof(titan_browser_value, scalar) == 8, "browser scalar offset");
_Static_assert(offsetof(titan_browser_value, bytes) == 16, "browser bytes offset");
_Static_assert(offsetof(titan_browser_value, length) == 20, "browser length offset");
_Static_assert(offsetof(titan_browser_value, slot) == 24, "browser slot offset");
_Static_assert(offsetof(titan_browser_value, generation) == 28, "browser generation offset");
_Static_assert(sizeof(titan_browser_response) == 56, "browser response layout");
_Static_assert(offsetof(titan_browser_response, state) == 4, "browser response state offset");
_Static_assert(offsetof(titan_browser_response, value) == 8, "browser response value offset");
_Static_assert(offsetof(titan_browser_response, message) == 40, "browser response message offset");
_Static_assert(offsetof(titan_browser_response, message_length) == 44, "browser response message length offset");
_Static_assert(offsetof(titan_browser_response, thrown_slot) == 48, "browser response thrown offset");
_Static_assert(offsetof(titan_browser_response, thrown_generation) == 52, "browser response thrown generation offset");
_Static_assert(sizeof(titan_browser_completion) == 48, "browser completion layout");
_Static_assert(offsetof(titan_browser_completion, operation) == 8, "browser completion operation offset");
_Static_assert(offsetof(titan_browser_completion, status) == 12, "browser completion status offset");
_Static_assert(offsetof(titan_browser_completion, application_status) == 16, "browser completion app status offset");
_Static_assert(offsetof(titan_browser_completion, result_count) == 20, "browser completion count offset");
_Static_assert(offsetof(titan_browser_completion, results) == 24, "browser completion results offset");
_Static_assert(offsetof(titan_browser_completion, message) == 28, "browser completion message offset");
_Static_assert(offsetof(titan_browser_completion, message_length) == 32, "browser completion length offset");
_Static_assert(offsetof(titan_browser_completion, trace) == 36, "browser completion trace offset");
_Static_assert(offsetof(titan_browser_completion, trace_length) == 40, "browser completion trace length offset");
_Static_assert(sizeof(titan_browser_delivery) == 32, "browser delivery layout");
_Static_assert(offsetof(titan_browser_delivery, kind) == 8, "browser delivery kind offset");
_Static_assert(offsetof(titan_browser_delivery, slot) == 12, "browser delivery slot offset");
_Static_assert(offsetof(titan_browser_delivery, generation) == 16, "browser delivery generation offset");
_Static_assert(offsetof(titan_browser_delivery, argc) == 20, "browser delivery count offset");
_Static_assert(offsetof(titan_browser_delivery, args) == 24, "browser delivery arguments offset");
_Static_assert(sizeof(titan_browser_identity) == 12, "browser identity layout");
_Static_assert(offsetof(titan_browser_identity, slot) == 4, "browser identity slot offset");
_Static_assert(offsetof(titan_browser_identity, generation) == 8, "browser identity generation offset");
_Static_assert(sizeof(titan_browser_sync_result) == 56, "browser sync result layout");
_Static_assert(offsetof(titan_browser_sync_result, value) == 8, "browser sync result value offset");
_Static_assert(offsetof(titan_browser_sync_result, message) == 40, "browser sync result message offset");
_Static_assert(offsetof(titan_browser_sync_result, message_length) == 44, "browser sync result length offset");
_Static_assert(offsetof(titan_browser_sync_result, trace) == 48, "browser sync result trace offset");
_Static_assert(offsetof(titan_browser_sync_result, trace_length) == 52, "browser sync result trace length offset");
_Static_assert(sizeof(titan_browser_callback_frame) == 12, "browser callback frame layout");
_Static_assert(offsetof(titan_browser_callback_frame, state) == 4, "browser callback frame state offset");
_Static_assert(offsetof(titan_browser_callback_frame, depth) == 8, "browser callback frame depth offset");
_Static_assert(sizeof(titan_browser_option_entry) == 40, "browser option entry layout");
_Static_assert(offsetof(titan_browser_option_entry, key_length) == 4, "browser option key length offset");
_Static_assert(offsetof(titan_browser_option_entry, value) == 8, "browser option value offset");
_Static_assert(sizeof(signed char) == 1 && sizeof(unsigned char) == 1, "wasm32 8-bit primitive width");
_Static_assert(sizeof(short) == 2 && sizeof(unsigned short) == 2, "wasm32 16-bit primitive width");
_Static_assert(sizeof(int) == 4 && sizeof(unsigned int) == 4, "wasm32 32-bit primitive width");
_Static_assert(sizeof(float) == 4 && sizeof(double) == 8, "wasm32 float primitive widths");
#endif

/* Stateful promised exports. The private engine entry is not a gateway. */
int titan_browser_initialize(uint64_t operation_id);
int titan_browser_entry(uint64_t operation_id, int argc,
    const unsigned char *const *argv, const size_t *lengths);
int titan_browser_invoke(uint64_t operation_id, uint32_t state, uint32_t slot,
    uint32_t generation, uint32_t argc, const titan_browser_value *args);
int titan_browser_close(uint64_t operation_id);
int titan_browser_invalid_entry(uint64_t operation_id, uint32_t operation,
    const char *message);
/* Generated launcher: the owner state's main thread. It is set before any
 * module initializer runs and cleared before lua_close. */
lua_State *titan_browser_owner_thread(void);

/* The generated launcher owns this shared conversion, including native main.
 * Needs two temporary API slots beyond an indexed error rooted in this state.
 * May allocate, invoke nonyieldable __tostring, or raise; protection and stack
 * cleanup depend on the caller. The returned string stays in its original slot
 * or a newly pushed slot, which must stay rooted until the result is retained. */
TValue titan_entry_error_message(lua_State *L, int index);

/* JS imports. All host_* potentially throwing boundaries catch at the import
 * and fill response; C/Titan raises only after their normal return. Trusted
 * state/metadata/release imports are nonthrowing and never enter Lua or sinks.
 * Every JS slot unit is charged to state, including allocations during close. */
TITAN_WASM_IMPORT("titan_browser_entry_allowed")
int titan_browser_entry_allowed(uint64_t operation_id, uint32_t operation);
TITAN_WASM_IMPORT("titan_browser_complete")
void titan_browser_complete(const titan_browser_completion *completion);
TITAN_WASM_IMPORT("titan_browser_host_state_open")
uint32_t titan_browser_host_state_open(titan_browser_state_record *record);
TITAN_WASM_IMPORT("titan_browser_host_state_record")
titan_browser_state_record *titan_browser_host_state_record(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_state_closing")
void titan_browser_host_state_closing(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_state_closed")
void titan_browser_host_state_closed(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_callable")
int titan_browser_host_callable(uint32_t state, uint32_t slot,
    uint32_t generation);
TITAN_WASM_IMPORT("titan_browser_host_callable_closed")
int titan_browser_host_callable_closed(uint32_t state, uint32_t slot,
    uint32_t generation);
TITAN_WASM_IMPORT("titan_browser_host_sync_callable_close")
void titan_browser_host_sync_callable_close(uint32_t state, uint32_t slot,
    uint32_t generation);
TITAN_WASM_IMPORT("titan_browser_host_release")
void titan_browser_host_release(uint32_t state, uint32_t slot, uint32_t generation);
/* Transfer a marshaling temporary to its fully constructed Titan owner. */
TITAN_WASM_IMPORT("titan_browser_host_adopt")
void titan_browser_host_adopt(uint32_t state, uint32_t slot, uint32_t generation);
/* One more unit of a live value slot, for a Titan owner of a borrowed slot (a
 * call_sync HANDLE argument): its close releases only its own unit. */
TITAN_WASM_IMPORT("titan_browser_host_retain")
void titan_browser_host_retain(uint32_t state, uint32_t slot, uint32_t generation);
/* Pure logical liveness: ordinary stale data returns false, never poisons.
 * No Lua, user callback or sink can run between final validation and copying. */
TITAN_WASM_IMPORT("titan_browser_host_identity_live")
int titan_browser_host_identity_live(uint32_t state, uint32_t slot,
    uint32_t generation, uint32_t kind);
TITAN_WASM_IMPORT("titan_browser_host_binding")
void titan_browser_host_binding(uint32_t state, const unsigned char *name,
    uint32_t length, titan_browser_response *response);
TITAN_WASM_IMPORT("titan_browser_host_call")
void titan_browser_host_call(uint32_t state, uint32_t slot, uint32_t generation,
    uint32_t argc, const titan_browser_value *args,
    titan_browser_response *response);
TITAN_WASM_IMPORT("titan_browser_host_start")
void titan_browser_host_start(uint32_t state, uint32_t slot, uint32_t generation,
    uint32_t argc, const titan_browser_value *args, uint32_t completion_slot,
    uint32_t completion_generation, uint32_t failure_slot,
    uint32_t failure_generation, uint32_t mode, titan_browser_response *response);
TITAN_WASM_IMPORT("titan_browser_host_cancel")
void titan_browser_host_cancel(uint32_t state, uint32_t slot, uint32_t generation,
    titan_browser_response *response);
TITAN_WASM_IMPORT("titan_browser_host_op")
void titan_browser_host_op(uint32_t state, uint32_t op, uint32_t slot,
    uint32_t generation, const unsigned char *member, uint32_t member_length,
    const unsigned char *sub, uint32_t sub_length, uint32_t argc,
    const titan_browser_value *args, titan_browser_response *response);
TITAN_WASM_IMPORT("titan_browser_host_bytes_sink")
void titan_browser_host_bytes_sink(uint32_t state, uint32_t op, uint32_t slot,
    uint32_t generation, const unsigned char *src, uint32_t src_length,
    const unsigned char *text, uint32_t text_length, uint32_t argc,
    const uint32_t *params, titan_browser_response *response);

/* Host calendar for the launcher's localtime_r, localtime and mktime, which
 * replace wasi-libc's UTC-only ones. localtime fills tm_sec..tm_isdst and
 * __tm_gmtoff for the host's local time zone, returning 0 when the time is
 * outside the host calendar. mktime normalizes tm the same way, including
 * tm_wday, tm_yday and a nonnegative tm_isdst, and returns -1 on failure. */
struct tm;
TITAN_WASM_IMPORT("titan_browser_localtime")
int titan_browser_localtime(int64_t seconds, struct tm *out);
TITAN_WASM_IMPORT("titan_browser_mktime")
int64_t titan_browser_mktime(struct tm *tm);

/* Driver imports. titan_browser_relinquish is the bridge's only suspending
 * import: it returns a titan_browser_relinquish_status after one turn-source
 * macrotask (TURN), or after a wake (WAIT or WAIT_HELD); a WAIT with no wake
 * source returns IDLE at once. The others are trusted and nonthrowing.
 * host_item marshals arguments into host allocations. A request's
 * unmarshallable success event becomes its failure event, appended to the live
 * queue; an unmarshallable failure event returns UNDELIVERED with its target
 * identity and no arguments, settlement or item_done. Other unmarshallable
 * items are reported and skipped. It returns 0 once the batch is exhausted.
 * host_settle receives the delivered item's completion. */
TITAN_WASM_IMPORT("titan_browser_relinquish")
uint32_t titan_browser_relinquish(uint32_t state, uint32_t mode);
TITAN_WASM_IMPORT("titan_browser_host_owner")
void titan_browser_host_owner(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_drive_begin")
void titan_browser_host_drive_begin(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_drive_end")
void titan_browser_host_drive_end(uint32_t state, int32_t exit_status, uint32_t exited);
/* The async bootstrap's main Task failed: run() resolves failed, status 1,
 * with this message and raw trace, unless the entry failed or a drive latched
 * an exit. The loader copies the bytes; it marks only a pending run entry. */
TITAN_WASM_IMPORT("titan_browser_host_main_failed")
void titan_browser_host_main_failed(uint32_t state, const char *message, size_t message_len,
    const char *trace, size_t trace_len);
TITAN_WASM_IMPORT("titan_browser_host_wake")
void titan_browser_host_wake(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_batch")
uint32_t titan_browser_host_batch(uint32_t state);
TITAN_WASM_IMPORT("titan_browser_host_item")
int titan_browser_host_item(uint32_t state, titan_browser_delivery *out);
TITAN_WASM_IMPORT("titan_browser_host_item_done")
void titan_browser_host_item_done(uint32_t state, uint64_t id);
TITAN_WASM_IMPORT("titan_browser_host_settle")
void titan_browser_host_settle(const titan_browser_completion *record);

/* Synchronous entries. titan_browser_release_callable is an export, not an
 * import: the loader calls it from wrapper.release(), with no operation id
 * and no completion. It drops only the wrapper's hold. It returns STATE when
 * the entry is refused and MEMORY when the callback thread's stack cannot be
 * reserved; an unapplied release leaves the pin until state close.
 * host_callback(state, 1) is the trusted import that admits a synchronous
 * entry unless the instance is closing, exited or poisoned, returning 0 when
 * it refuses; host_callback(state, -1) ends the entry. */
int titan_browser_release_callable(uint32_t state, uint32_t slot, uint32_t generation);
TITAN_WASM_IMPORT("titan_browser_host_callback")
int titan_browser_host_callback(uint32_t state, int32_t delta);

/* Generated forwards to titan.browser's public foreign functions, for C in the
 * image (not JavaScript exports). call_sync runs a pinned callable on a
 * callback thread and returns the result status; it refuses with STATE
 * without entering Lua when the state is closed or closing, the instance is
 * disposing, exited or poisoned, or no callback thread can be prepared. Its
 * HANDLE arguments are borrowed: C keeps each slot it passes, and the
 * callable receives its own reference, whose close or collection never
 * retires C's slot. callback_enter/callback_leave bracket a hand-written
 * trampoline that runs on frame->L. Without titan.browser, call_sync and
 * enter return STATE. */
int titan_browser_call_sync(const titan_browser_identity *callable, uint32_t argc,
    const titan_browser_value *args, titan_browser_sync_result *result);
int titan_browser_callback_enter(uint32_t state, titan_browser_callback_frame *frame);
void titan_browser_callback_leave(titan_browser_callback_frame *frame);

#endif
