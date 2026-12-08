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

/* Node slots of one owner. Different slots never displace each other. */
#define TITAN_UV_SLOT_EVENT 0    /* ticks and per-callback data, coalesced */
#define TITAN_UV_SLOT_EVENT2 1   /* a second event source (stream reads) */
#define TITAN_UV_SLOT_TERMINAL 2 /* request completion or process exit */
#define TITAN_UV_SLOT_CLOSE 3    /* handle close */
#define TITAN_UV_SLOT_UNDELIVERED 4
#define TITAN_UV_SLOTS 5

typedef struct titan_uv_loop_control titan_uv_loop_control;
typedef struct titan_uv_node titan_uv_node;
typedef struct titan_uv_owner_nodes titan_uv_owner_nodes;
typedef int (*titan_uv_dispatch_fn)(titan_uv_loop_control *control,
                                    titan_uv_node *node);

struct titan_uv_node {
  titan_uv_node *next;
  titan_uv_owner_nodes *home;
  titan_uv_dispatch_fn dispatch; /* NULL for an undelivered node */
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
  lua_Integer registration[TITAN_UV_SLOTS];
  int queued;                    /* nodes of this owner in the queue */
  int released;                  /* the owner's root waits for its last node */
  /* Callback-lent const pointers (filename, prev/curr stat, udp buf/addr). */
  const void *transient_a;
  const void *transient_b;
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
  node->home->queued--;
}

static inline void titan_uv_undelivered(titan_uv_loop_control *control,
                                        titan_uv_owner_nodes *nodes,
                                        lua_Integer registration) {
  titan_uv_node *node = &nodes->node[TITAN_UV_SLOT_UNDELIVERED];
  /* An owner with a queued node delivers nothing else, so at most one; a
  ** nested delivery of the same owner may have queued it already. */
  if (node->queued) return;
  node->home = nodes;
  node->dispatch = NULL;
  node->registration = registration;
  titan_uv_link(control, node);
}

/* Deliver the event of `slot`, or queue it. A slot already queued merges
** the event into its node (`merge` 1 ORs `extra`, 0 keeps the latest
** arguments) and counts it; an owner with any queued node queues behind it,
** so its deliveries keep libuv's order. A failed delivery queues the node
** for exact redelivery (TITAN_UV_RETRY) or the owner's undelivered node, and
** stops the loop so the publishing call sweeps the queue soon. Returns the
** outcome; a queued event reports TITAN_UV_RETRY. */
static inline int titan_uv_deliver(uv_loop_t *loop, titan_uv_owner_nodes *nodes,
                                   void *owner, int slot,
                                   titan_uv_dispatch_fn dispatch, int merge,
                                   int status, int extra, int64_t wide,
                                   void *payload) {
  titan_uv_loop_control *control = titan_uv_control(loop);
  titan_uv_node *node = &nodes->node[slot];
  int outcome;
  if (node->queued) {
    node->count++;
    node->status = status;
    node->extra = merge ? (node->extra | extra) : extra;
    node->wide = wide;
    node->payload = payload;
    return TITAN_UV_RETRY;
  }
  nodes->owner = owner;
  node->home = nodes;
  node->dispatch = dispatch;
  node->registration = nodes->registration[slot];
  node->count = 1;
  node->status = status;
  node->extra = extra;
  node->wide = wide;
  node->payload = payload;
  if (nodes->queued > 0) {
    titan_uv_link(control, node);
    return TITAN_UV_RETRY;
  }
  outcome = dispatch(control, node);
  if (outcome == TITAN_UV_DELIVERED) {
    node->count = 0;
    return outcome;
  }
  if (outcome == TITAN_UV_RETRY) {
    if (!node->queued) titan_uv_link(control, node);
  } else {
    node->count = 0;
    titan_uv_undelivered(control, nodes, node->registration);
  }
  uv_stop(loop);
  return outcome;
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
** front; otherwise it is removed, and an undelivered outcome queues the
** owner's undelivered node behind the queue. */
static inline int titan_uv_redeliver(titan_uv_loop_control *control) {
  titan_uv_node *node = control->first;
  int outcome = node->dispatch(control, node);
  if (outcome == TITAN_UV_RETRY) return outcome;
  titan_uv_pop(control);
  if (outcome == TITAN_UV_UNDELIVERED)
    titan_uv_undelivered(control, node->home, node->registration);
  return outcome;
}

/* The outcome of a dispatch from its two commit points. */
static inline int titan_uv_outcome(int committed, int delivered) {
  if (!committed) return TITAN_UV_RETRY;
  return delivered ? TITAN_UV_DELIVERED : TITAN_UV_UNDELIVERED;
}

#endif
