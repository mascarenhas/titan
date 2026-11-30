#include <stddef.h>
#include "malloc_fault.h"

/* Linked with -Wl,--wrap=malloc exclusively in the dedicated malloc_fault
 * browser thread fixture. Lua allocates via realloc, leaving C-heap malloc
 * sites (channel_try_recv_alloc resize, pack_trace_report_alloc, wire pack)
 * cleanly faultable without disturbing Lua GC. */
static int fail_malloc_remaining = 0;
static size_t fail_malloc_min = 0;
static int fail_malloc_hits = 0;

extern void *__real_malloc(size_t size);

void *__wrap_malloc(size_t size) {
  if (fail_malloc_remaining > 0 && size >= fail_malloc_min) {
    fail_malloc_remaining--;
    fail_malloc_hits++;
    return NULL;
  }
  return __real_malloc(size);
}

void titan_thread_fault_arm_malloc(size_t min_size, int count) {
  fail_malloc_min = min_size;
  fail_malloc_remaining = count;
}

int titan_thread_fault_hits(void) {
  return fail_malloc_hits;
}

void titan_thread_fault_reset(void) {
  fail_malloc_remaining = 0;
  fail_malloc_min = 0;
  fail_malloc_hits = 0;
}
