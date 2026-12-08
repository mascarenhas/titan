#ifndef TITAN_UV_FOUNDATION_CALLBACK_H
#define TITAN_UV_FOUNDATION_CALLBACK_H
#include <string.h>
#include <uv.h>
#include <titan/ffi.h>

/* Per-loop state-scope control block stored in uv_loop_get_data(loop).
 * The publishing call (uv.run, uv.walk, or an inline Windows TTY call)
 * stores its active titan_scope_token here so synchronous libuv callbacks
 * adopt the caller's state scope directly without raw Lua C API trampolines. */
typedef struct titan_uv_loop_control {
  titan_scope_token active_token;
  void *owner; /* loop_t Udata */
  int aborts;
} titan_uv_loop_control;

static inline titan_uv_loop_control *titan_uv_control(uv_loop_t *loop) {
  return (titan_uv_loop_control *)uv_loop_get_data(loop);
}

static inline void titan_uv_control_init(titan_uv_loop_control *control,
                                         uv_loop_t *loop, void *owner) {
  memset(control, 0, sizeof *control);
  control->owner = owner;
  uv_loop_set_data(loop, control);
}

/* Best-effort raw-C release of an OS fd/dir if scope adoption fails inside
 * fs_callback (only reachable on an unrecoverable OOM / stack fault). */
static inline void titan_uv_release_abandoned_fs(uv_fs_t *req) {
  uv_fs_type kind;
  ssize_t res;
  if (req == NULL) return;
  kind = uv_fs_get_type(req);
  if (kind == UV_FS_UNKNOWN) return;
  res = uv_fs_get_result(req);
  if (res >= 0) {
    uv_fs_t cleanup;
    memset(&cleanup, 0, sizeof cleanup);
    if (kind == UV_FS_OPEN || kind == UV_FS_MKSTEMP) {
      uv_fs_close(NULL, &cleanup, (uv_file)res, NULL);
      uv_fs_req_cleanup(&cleanup);
    } else if (kind == UV_FS_OPENDIR) {
      uv_dir_t *opened = (uv_dir_t *)uv_fs_get_ptr(req);
      if (opened != NULL) {
        uv_fs_closedir(NULL, &cleanup, opened, NULL);
        cleanup.ptr = NULL;
        uv_fs_req_cleanup(&cleanup);
      }
    }
  }
  if (kind == UV_FS_CLOSEDIR) req->ptr = NULL;
  uv_fs_req_cleanup(req);
  req->fs_type = UV_FS_UNKNOWN;
}
#endif
