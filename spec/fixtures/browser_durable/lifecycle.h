#ifndef TITAN_BROWSER_LIFECYCLE_FIXTURE_H
#define TITAN_BROWSER_LIFECYCLE_FIXTURE_H

/* A genuine Wasm trap, reached only by the exported synchronous callback. */
static inline void lifecycle_trap(void) { __builtin_trap(); }

#endif
