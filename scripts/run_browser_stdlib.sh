#!/usr/bin/env bash
set -euo pipefail

stdout_log=${1:?stdout log required}
stderr_log=${2:?stderr log required}
shift 2

# Keep stderr diagnostics out of the runner's line-oriented test report.
status=0
"$@" >"$stdout_log" 2>"$stderr_log" || status=$?

# Upstream Node/libuv runs can leave O_NONBLOCK on CI's shared stdout pipe,
# making `cat` fail with EAGAIN. Stream sequentially through libuv via Node.
node_bin=${TITAN_NODE:-node}
if [[ $(basename -- "${1:-}") == node* ]]; then
  node_bin=$1
fi
emit_log() {
  local file=$1 target=$2
  if command -v "$node_bin" >/dev/null 2>&1; then
    "$node_bin" -e '
      const fs = require("node:fs");
      const [file, target] = process.argv.slice(1);
      const out = target === "stderr" ? process.stderr : process.stdout;
      const src = fs.createReadStream(file);
      src.on("error", err => { process.stderr.write(String(err) + "\n"); process.exit(1); });
      out.on("error", err => { process.stderr.write(String(err) + "\n"); process.exit(1); });
      src.pipe(out, { end: false });
      src.on("end", () => { out.write("", () => {}); });
    ' -- "$file" "$target"
  elif [[ $target == stderr ]]; then
    cat "$file" >&2
  else
    cat "$file"
  fi
}
emit_log "$stdout_log" stdout
emit_log "$stderr_log" stderr
exit "$status"
