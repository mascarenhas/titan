#ifndef TITAN_UV_FOUNDATION_CALLBACK_H
#define TITAN_UV_FOUNDATION_CALLBACK_H
#include <stdint.h>
#include <string.h>
#include <uv.h>
#include <titan/ffi.h>

/* The fault queue of one loop: libuv completions and events whose delivery
** did not complete, kept in raw C (no allocation, no Lua state) until the
** next sweep of a publishing call. Implementation notes:
** doc/implementation/libuv-runtime.md#consumed-completions-and-the-fault-queue */

/* Outcome of one delivery attempt. */
#define TITAN_UV_RETRY 0       /* nothing consumed: deliver the same arguments again */
#define TITAN_UV_UNDELIVERED 1 /* consumed; the user call did not complete */
#define TITAN_UV_DELIVERED 2

/* Node slots of one owner: 4 delivery slots + 4 paired per-slot undelivered
** slots so distinct operations on one owner (e.g. process exit + close) never
** displace each other or collide on registration counters. */
#define TITAN_UV_SLOT_EVENT 0    /* ticks and per-callback data, coalesced */
#define TITAN_UV_SLOT_EVENT2 1   /* a second event source (stream reads) */
#define TITAN_UV_SLOT_TERMINAL 2 /* request completion or process exit */
#define TITAN_UV_SLOT_CLOSE 3    /* handle close */
#define TITAN_UV_UNDELIVERED_BASE 4
#define TITAN_UV_SLOTS 8

/* Family-specific raw-C cleanup tags for abandoned queued completions. */
#define TITAN_UV_CLEANUP_NONE 0
#define TITAN_UV_CLEANUP_FS 1
#define TITAN_UV_CLEANUP_ADDRINFO 2

typedef struct titan_uv_loop_control titan_uv_loop_control;
typedef struct titan_uv_node titan_uv_node;
typedef struct titan_uv_owner_nodes titan_uv_owner_nodes;
typedef int (*titan_uv_dispatch_fn)(titan_uv_loop_control *control,
                                    titan_uv_node *node);

struct titan_uv_node {
  titan_uv_node *next;
  titan_uv_owner_nodes *home;
  titan_uv_dispatch_fn dispatch; /* NULL for an undelivered node */
  int slot_kind;                 /* 0..3 operational slot this node belongs to */
  int cleanup_kind;              /* TITAN_UV_CLEANUP_* for loop finalizer */
  int queued;
  int count;                     /* coalesced events */
  lua_Integer registration;      /* the slot's registration this delivery belongs to */
  int status;
  int extra;
  int64_t wide;
  void *payload;
};

struct titan_uv_owner_nodes {
  void *owner;                   /* the owner record's Udata */
  titan_uv_node node[TITAN_UV_SLOTS];
  lua_Integer registration[4];
  int queued;                    /* nodes of this owner in the queue */
  int dispatching;               /* active dispatch frames holding this owner */
  int released;                  /* the owner's root waits for its last node */
  /* Callback-lent const pointers (filename, prev/curr stat, udp buf/addr). */
  const void *transient_a;
  const void *transient_b;
  /* Active directory pointer for raw-C abandoned FS READDIR cleanup. */
  uv_dir_t *transient_dir;
};

struct titan_uv_loop_control {
  titan_scope_token active_token; /* the delivering publication; zero when none */
  void *owner;                    /* the loop_t record's Udata */
  titan_uv_node *first, *last;
  int aborts;                     /* deliveries abandoned by a fault */
};

static inline titan_uv_loop_control *titan_uv_control(uv_loop_t *loop) {
  return (titan_uv_loop_control *)uv_loop_get_data(loop);
}

static inline void titan_uv_control_init(titan_uv_loop_control *control,
                                         uv_loop_t *loop, void *owner) {
  memset(control, 0, sizeof *control);
  control->owner = owner;
  uv_loop_set_data(loop, control);
}

static inline int titan_uv_has_queued(const titan_uv_loop_control *control) {
  return control->first != NULL;
}

static inline int titan_uv_owner_busy(const titan_uv_owner_nodes *nodes) {
  return nodes->queued > 0 || nodes->dispatching > 0;
}

static inline titan_uv_node *titan_uv_slot(titan_uv_owner_nodes *nodes,
                                           int slot) {
  return &nodes->node[slot];
}

static inline void titan_uv_link(titan_uv_loop_control *control,
                                 titan_uv_node *node) {
  node->queued = 1;
  node->next = NULL;
  if (control->last != NULL) control->last->next = node;
  else control->first = node;
  control->last = node;
  node->home->queued++;
}

static inline void titan_uv_link_front(titan_uv_loop_control *control,
                                       titan_uv_node *node) {
  node->queued = 1;
  node->next = control->first;
  control->first = node;
  if (control->last == NULL) control->last = node;
  node->home->queued++;
}

/* The front node of the queue and its fields, for the sweep. */
static inline titan_uv_node *titan_uv_front(titan_uv_loop_control *control) {
  return control->first;
}

static inline Udata *titan_uv_front_owner(titan_uv_loop_control *control) {
  return (Udata *)control->first->home->owner;
}

static inline titan_uv_owner_nodes *titan_uv_front_home(
    titan_uv_loop_control *control) {
  return control->first->home;
}

static inline int titan_uv_front_undelivered(titan_uv_loop_control *control) {
  return control->first->dispatch == NULL;
}

static inline int titan_uv_front_slot(titan_uv_loop_control *control) {
  return control->first->slot_kind;
}

static inline lua_Integer titan_uv_front_registration(
    titan_uv_loop_control *control) {
  return control->first->registration;
}

/* Remove the front node; the caller has finished with it. */
static inline void titan_uv_pop(titan_uv_loop_control *control) {
  titan_uv_node *node = control->first;
  control->first = node->next;
  if (control->first == NULL) control->last = NULL;
  node->next = NULL;
  node->queued = 0;
  node->count = 0;
  node->cleanup_kind = TITAN_UV_CLEANUP_NONE;
  node->home->queued--;
}

static inline void titan_uv_undelivered(titan_uv_loop_control *control,
                                        titan_uv_owner_nodes *nodes,
                                        int slot, lua_Integer registration,
                                        int to_front) {
  titan_uv_node *node = &nodes->node[TITAN_UV_UNDELIVERED_BASE + slot];
  if (node->queued) return;
  node->home = nodes;
  node->dispatch = NULL;
  node->slot_kind = slot;
  node->cleanup_kind = TITAN_UV_CLEANUP_NONE;
  node->registration = registration;
  if (to_front) titan_uv_link_front(control, node);
  else titan_uv_link(control, node);
}

/* Deliver the event of `slot`, or queue it. Coalescing checks the active
** registration so superseded queued payloads are replaced rather than merged.
** Callback-lent transient pointers are always cleared on every disposition. */
static inline int titan_uv_deliver_tagged(uv_loop_t *loop,
                                          titan_uv_owner_nodes *nodes,
                                          void *owner, int slot,
                                          titan_uv_dispatch_fn dispatch,
                                          int merge, int cleanup_kind,
                                          int status, int extra, int64_t wide,
                                          void *payload) {
  titan_uv_loop_control *control = titan_uv_control(loop);
  titan_uv_node *node = &nodes->node[slot];
  lua_Integer active_reg = nodes->registration[slot];
  int outcome;
  if (node->queued) {
    if (node->registration != active_reg) {
      node->registration = active_reg;
      node->count = 1;
      node->status = status;
      node->extra = extra;
      node->wide = wide;
      node->payload = payload;
      node->cleanup_kind = cleanup_kind;
    } else {
      node->count++;
      node->status = status;
      node->extra = merge ? (node->extra | extra) : extra;
      node->wide = wide;
      node->payload = payload;
      node->cleanup_kind = cleanup_kind;
    }
    nodes->transient_a = NULL;
    nodes->transient_b = NULL;
    return TITAN_UV_RETRY;
  }
  nodes->owner = owner;
  node->home = nodes;
  node->dispatch = dispatch;
  node->slot_kind = slot;
  node->cleanup_kind = cleanup_kind;
  node->registration = active_reg;
  node->count = 1;
  node->status = status;
  node->extra = extra;
  node->wide = wide;
  node->payload = payload;
  if (nodes->queued > 0) {
    titan_uv_link(control, node);
    nodes->transient_a = NULL;
    nodes->transient_b = NULL;
    return TITAN_UV_RETRY;
  }
  nodes->dispatching++;
  outcome = dispatch(control, node);
  nodes->dispatching--;
  nodes->transient_a = NULL;
  nodes->transient_b = NULL;
  if (outcome == TITAN_UV_DELIVERED) {
    node->count = 0;
    node->cleanup_kind = TITAN_UV_CLEANUP_NONE;
    return outcome;
  }
  if (outcome == TITAN_UV_RETRY) {
    if (!node->queued) titan_uv_link(control, node);
  } else {
    node->count = 0;
    node->cleanup_kind = TITAN_UV_CLEANUP_NONE;
    titan_uv_undelivered(control, nodes, slot, node->registration, 0);
  }
  uv_stop(loop);
  return outcome;
}

static inline int titan_uv_deliver(uv_loop_t *loop, titan_uv_owner_nodes *nodes,
                                   void *owner, int slot,
                                   titan_uv_dispatch_fn dispatch, int merge,
                                   int status, int extra, int64_t wide,
                                   void *payload) {
  return titan_uv_deliver_tagged(loop, nodes, owner, slot, dispatch, merge,
                                 TITAN_UV_CLEANUP_NONE, status, extra, wide,
                                 payload);
}

/* A queued event whose data libuv lends only for the callback: the caller
** stopped its source, and the queued delivery becomes one UV_ECANCELED
** report without data. */
static inline void titan_uv_cancel_payload(titan_uv_owner_nodes *nodes,
                                           int slot) {
  titan_uv_node *node = &nodes->node[slot];
  node->status = UV_ECANCELED;
  node->extra = 0;
  node->wide = UV_ECANCELED;
  node->payload = NULL;
  nodes->transient_a = NULL;
  nodes->transient_b = NULL;
}

/* Redeliver the front node from a sweep. On TITAN_UV_RETRY it stays at the
** front; otherwise it is removed, and an undelivered outcome links its
** per-slot undelivered node at the FRONT so exact settlement runs before any
** later queued event on the same owner. */
static inline int titan_uv_redeliver(titan_uv_loop_control *control) {
  titan_uv_node *node = control->first;
  titan_uv_owner_nodes *home = node->home;
  int slot = node->slot_kind;
  lua_Integer reg = node->registration;
  int outcome;
  home->dispatching++;
  outcome = node->dispatch(control, node);
  home->dispatching--;
  home->transient_a = NULL;
  home->transient_b = NULL;
  if (outcome == TITAN_UV_RETRY) return outcome;
  titan_uv_pop(control);
  if (outcome == TITAN_UV_UNDELIVERED)
    titan_uv_undelivered(control, home, slot, reg, 1);
  return outcome;
}

/* Raw-C, allocation-free, idempotent release of an abandoned uv_fs_t request
** (including OPEN/MKSTEMP descriptor, OPENDIR handle, CLOSEDIR detach, and
** READDIR dirent detach). Safe to call from a loop finalizer or abandoned
** completion with zero Lua/Titan allocations. */
static inline void titan_uv_release_abandoned_fs(uv_fs_t *req, uv_dir_t *dir) {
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
  if (dir != NULL && kind == UV_FS_READDIR) {
    dir->dirents = NULL;
    dir->nentries = 0;
  }
  req->fs_type = UV_FS_UNKNOWN;
}

/* Raw-C finalizer drain for a loop collected with queued fault nodes:
** releases every independently owned native resource without entering Titan. */
static inline void titan_uv_drain_abandoned(titan_uv_loop_control *control) {
  while (control->first != NULL) {
    titan_uv_node *node = control->first;
    if (node->dispatch != NULL) {
      if (node->cleanup_kind == TITAN_UV_CLEANUP_FS) {
        titan_uv_release_abandoned_fs((uv_fs_t *)node->payload,
                                      node->home->transient_dir);
        node->home->transient_dir = NULL;
      } else if (node->cleanup_kind == TITAN_UV_CLEANUP_ADDRINFO) {
        if (node->payload != NULL) {
          uv_freeaddrinfo((struct addrinfo *)node->payload);
        }
      }
    }
    titan_uv_pop(control);
  }
}

/* The outcome of a dispatch from its two commit points. */
static inline int titan_uv_outcome(int committed, int delivered) {
  if (!committed) return TITAN_UV_RETRY;
  return delivered ? TITAN_UV_DELIVERED : TITAN_UV_UNDELIVERED;
}

#endif
