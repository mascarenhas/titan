#include "os_stdio_nonblock_probe.h"
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

int fd_is_nonblock(int fd) {
  int flags;
  do { flags = fcntl(fd, F_GETFL); } while (flags < 0 && errno == EINTR);
  return flags < 0 ? -1 : ((flags & O_NONBLOCK) != 0 ? 1 : 0);
}

int run_stdio_nonblock_probe(const char *child_path, int mode) {
  int start_nonblock = mode == 1 ? 1 : 0;
  int check_stdin = mode == 2 ? 1 : 0;
  int in_fds[2] = { -1, -1 };
  int fds[2];
  if (pipe(fds) != 0) return 10;
  if (check_stdin && pipe(in_fds) != 0) {
    close(fds[0]); close(fds[1]); return 10;
  }
  if (start_nonblock) {
    int flags = fcntl(fds[1], F_GETFL);
    if (flags < 0 || fcntl(fds[1], F_SETFL, flags | O_NONBLOCK) != 0) {
      close(fds[0]); close(fds[1]); return 11;
    }
  }
  int before = fd_is_nonblock(fds[1]);
  int in_before = check_stdin ? fd_is_nonblock(in_fds[0]) : 0;
  if (before != start_nonblock || (check_stdin && in_before != 0)) {
    if (check_stdin) { close(in_fds[0]); close(in_fds[1]); }
    close(fds[0]); close(fds[1]); return 12;
  }
  posix_spawn_file_actions_t actions;
  if (posix_spawn_file_actions_init(&actions) != 0) {
    if (check_stdin) { close(in_fds[0]); close(in_fds[1]); }
    close(fds[0]); close(fds[1]); return 13;
  }
  int setup_rc =
    posix_spawn_file_actions_adddup2(&actions, fds[1], STDOUT_FILENO) != 0 ||
    posix_spawn_file_actions_addclose(&actions, fds[0]) != 0 ||
    posix_spawn_file_actions_addclose(&actions, fds[1]) != 0;
  if (check_stdin) {
    setup_rc = setup_rc ||
      posix_spawn_file_actions_adddup2(&actions, in_fds[0], STDIN_FILENO) != 0 ||
      posix_spawn_file_actions_addclose(&actions, in_fds[0]) != 0 ||
      posix_spawn_file_actions_addclose(&actions, in_fds[1]) != 0;
  }
  if (setup_rc) {
    posix_spawn_file_actions_destroy(&actions);
    if (check_stdin) { close(in_fds[0]); close(in_fds[1]); }
    close(fds[0]); close(fds[1]); return 14;
  }
  const char *arg = "write";
  const char *expected = "ok\n";
  if (mode == 2) {
    arg = "exit-meta";
    expected = "exit-meta-ok\n";
  } else if (mode == 3) {
    arg = "exit-write";
    expected = "exit-write-cancelled\n";
  }
  char *argv[3] = { (char *)child_path, (char *)arg, NULL };
  pid_t pid = 0;
  int rc = posix_spawn(&pid, child_path, &actions, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&actions);
  if (rc != 0) {
    if (check_stdin) { close(in_fds[0]); close(in_fds[1]); }
    close(fds[0]); close(fds[1]); return 15;
  }
  int status = 0;
  pid_t waited;
  do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
  int after = fd_is_nonblock(fds[1]);
  int in_after = check_stdin ? fd_is_nonblock(in_fds[0]) : 0;
  close(fds[1]);
  if (check_stdin) { close(in_fds[0]); close(in_fds[1]); }
  char buf[256];
  size_t total = 0;
  for (;;) {
    ssize_t n = read(fds[0], buf + total, sizeof(buf) - 1 - total);
    if (n > 0) {
      total += (size_t)n;
      if (total == sizeof(buf) - 1) break;
    } else if (n < 0 && errno == EINTR) {
      continue;
    } else {
      break;
    }
  }
  close(fds[0]);
  buf[total] = '\0';
  if (waited != pid || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 16;
  if (strcmp(buf, expected) != 0) return 17;
  if (after != before) return 20 + (after < 0 ? 9 : after);
  if (check_stdin && in_after != in_before) return 30 + (in_after < 0 ? 9 : in_after);
  return 0;
}
