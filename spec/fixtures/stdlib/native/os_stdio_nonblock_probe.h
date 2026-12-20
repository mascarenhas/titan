#ifndef TITAN_TEST_OS_STDIO_NONBLOCK_PROBE_H
#define TITAN_TEST_OS_STDIO_NONBLOCK_PROBE_H

/* mode: 0 = blocking write, 1 = nonblocking write, 2 = exit-meta, 3 = exit-write. */
int run_stdio_nonblock_probe(const char *child_path, int mode);
int fd_is_nonblock(int fd);

#endif
