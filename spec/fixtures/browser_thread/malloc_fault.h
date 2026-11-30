#ifndef TITAN_BROWSER_THREAD_MALLOC_FAULT_H
#define TITAN_BROWSER_THREAD_MALLOC_FAULT_H

#include <stddef.h>

void titan_thread_fault_arm_malloc(size_t min_size, int count);
int titan_thread_fault_hits(void);
void titan_thread_fault_reset(void);

#endif
