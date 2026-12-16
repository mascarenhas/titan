#!/usr/bin/env bash
# Focused fresh-process regression; no production fixture hooks are installed.
set -euo pipefail
if [[ $(uname -s) != Linux ]]; then
  printf 'SKIP: controlled dup wrapping requires Linux syscall support\n'
  exit 0
fi
if [[ $# != 2 || $1 != /* || $2 != /* ]]; then
  printf 'usage: %s ABSOLUTE_SDK_PREFIX ABSOLUTE_NEW_OUTPUT_DIRECTORY\n' "$0" >&2
  exit 2
fi
sdk=$1
output=$2
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
if [[ -e $output ]]; then
  printf 'refusing to reuse an existing output directory: %s\n' "$output" >&2
  exit 2
fi
mkdir -p "$output"

split_words() {
  local -n target=$1
  local text=$2
  target=()
  [[ -n $text ]] || return 0
  local tokens_file="$output/.split-words.nul"
  env -u LUA_PATH -u LUA_CPATH -u LUA_PATH_5_5 -u LUA_CPATH_5_5 \
    "$sdk/bin/lua" -E - "$text" "$tokens_file" <<'LUA'
local text, destination = ...
local i, len, words = 1, #text, {}
while i <= len do
  while i <= len and text:sub(i, i):match("%s") do i = i + 1 end
  if i > len then break end
  local parts = {}
  while i <= len do
    local ch = text:sub(i, i)
    if ch:match("%s") then break
    elseif ch == "'" then
      local close = text:find("'", i + 1, true)
      assert(close, "unterminated single-quoted word")
      parts[#parts + 1] = text:sub(i + 1, close - 1)
      i = close + 1
    elseif ch == '"' then
      i = i + 1
      local closed = false
      while i <= len do
        local c = text:sub(i, i)
        if c == '"' then closed = true; i = i + 1; break
        elseif c == "\\" and i < len and text:sub(i + 1, i + 1):match('[\\"$`]') then
          parts[#parts + 1] = text:sub(i + 1, i + 1); i = i + 2
        else
          parts[#parts + 1] = c; i = i + 1
        end
      end
      assert(closed, "unterminated double-quoted word")
    elseif ch == "\\" then
      assert(i < len, "trailing escape in word")
      parts[#parts + 1] = text:sub(i + 1, i + 1); i = i + 2
    else
      parts[#parts + 1] = ch; i = i + 1
    end
  end
  words[#words + 1] = table.concat(parts)
end
local handle = assert(io.open(destination, "wb"))
for _, word in ipairs(words) do assert(handle:write(word, "\0")) end
assert(handle:close())
LUA
  mapfile -d '' -t target < "$tokens_file"
  rm -f "$tokens_file"
}

cc_argv=()
cppflags_argv=()
cflags_argv=()
ldflags_raw=()
split_words cc_argv "${CC:-${TITAN_CLANG:-cc}}"
split_words cppflags_argv "${TITAN_EXTRA_CPPFLAGS:-}"
split_words cflags_argv "${TITAN_EXTRA_CFLAGS:-}"
split_words ldflags_raw "${TITAN_EXTRA_LDFLAGS:-}"
[[ ${#cc_argv[@]} -gt 0 ]] || { printf 'empty C compiler command\n' >&2; exit 1; }
"${cc_argv[@]}" -c -fPIC -std=c99 -Wall -Wextra -Werror \
  "${cppflags_argv[@]}" "${cflags_argv[@]}" \
  "$root/spec/fixtures/stdlib/native/io_transfer_dup_failure.c" \
  -o "$output/io_transfer_dup_failure.o"

ldflag_argv=()
expect_val=0
for word in "${ldflags_raw[@]}"; do
  if [[ $expect_val == 1 ]]; then
    ldflag_argv+=("$word"); expect_val=0
  elif [[ $word == -L || $word == -l || $word == --library-dir || $word == --link || $word == --ldflag ]]; then
    ldflag_argv+=("$word"); expect_val=1
  elif [[ $word == -L* || $word == -l* || $word == --library-dir=* || $word == --link=* || $word == --ldflag=* ]]; then
    ldflag_argv+=("$word")
  else
    ldflag_argv+=("--ldflag=$word")
  fi
done
ldflag_argv+=("--ldflag=-Wl,--wrap=dup,--wrap=close")

# Link-time wrapping keeps the fault injection inside this child executable and
# preserves sanitizer runtime ordering without LD_PRELOAD.
env -u LUA_PATH -u LUA_CPATH -u LUA_PATH_5_5 -u LUA_CPATH_5_5 \
  TITAN_ROOT="$sdk" "$sdk/bin/titanc" \
  --tree "$root/spec/fixtures/stdlib/titan" --output "$output/native" \
  --exe "$output/native/io_transfer_failure_app" \
  --static "${ldflag_argv[@]}" io_transfer_failure_app \
  -X "$output/io_transfer_dup_failure.o" \
  > "$output/build.log" 2>&1 || { cat "$output/build.log" >&2; exit 1; }
executable="$output/native/io_transfer_failure_app"
env -u TITAN_IO_DUP_FAILURE -u TITAN_IO_EXIT_PROBE \
  "$executable" > "$output/recovery.log" 2>&1 || { cat "$output/recovery.log" >&2; exit 1; }
grep -Fqx 'PASS: second-pipe failure retained write/retry/close ownership' \
  "$output/recovery.log" || { cat "$output/recovery.log" >&2; exit 1; }
grep -Fqx 'PASS: terminal close error consumed retained ownership without retry' \
  "$output/recovery.log" || { cat "$output/recovery.log" >&2; exit 1; }
grep -Fqx 'PASS: endpoint disposers returned terminal close errors without adoption' \
  "$output/recovery.log" || { cat "$output/recovery.log" >&2; exit 1; }
env -u TITAN_IO_DUP_FAILURE TITAN_IO_EXIT_PROBE=1 \
  "$executable" > "$output/exit.log" 2>&1 || { cat "$output/exit.log" >&2; exit 1; }
grep -Fqx 'PASS: exit cleanup discarded retained pipe with adoption still closed' \
  "$output/exit.log" || { cat "$output/exit.log" >&2; exit 1; }
[[ $(grep -Fxc 'PASS: staged descriptor retired' "$output/exit.log") == 1 ]] || \
  { cat "$output/exit.log" >&2; exit 1; }
cat "$output/recovery.log" "$output/exit.log"
