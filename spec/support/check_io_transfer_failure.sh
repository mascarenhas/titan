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
assert(not text:find("\0", 1, true), "shell words contain a NUL byte")
local words, word, started, mode, i, len = {}, {}, false, "plain", 1, #text
while i <= len do
  local ch = text:sub(i, i)
  if mode == "plain" then
    if ch:match("%s") then
      if started then
        words[#words + 1] = table.concat(word)
        word, started = {}, false
      end
    elseif ch == "'" then
      mode, started = "single", true
    elseif ch == '"' then
      mode, started = "double", true
    elseif ch == "\\" then
      i = i + 1
      assert(i <= len, "trailing backslash in shell words")
      word[#word + 1] = text:sub(i, i)
      started = true
    else
      word[#word + 1] = ch
      started = true
    end
  elseif mode == "single" then
    if ch == "'" then mode = "plain" else word[#word + 1] = ch end
  else
    if ch == '"' then
      mode = "plain"
    elseif ch == "\\" then
      local nextch = text:sub(i + 1, i + 1)
      assert(nextch ~= "", "trailing backslash in double-quoted shell word")
      if nextch == "$" or nextch == "`" or nextch == '"' or
         nextch == "\\" or nextch == "\n" then
        i = i + 1
        if nextch ~= "\n" then word[#word + 1] = nextch end
      else
        word[#word + 1] = ch
      end
    else
      word[#word + 1] = ch
    end
  end
  i = i + 1
end
assert(mode ~= "single", "unterminated single quote in shell words")
assert(mode ~= "double", "unterminated double quote in shell words")
if started then words[#words + 1] = table.concat(word) end
local handle = assert(io.open(destination, "wb"))
for _, item in ipairs(words) do assert(handle:write(item, "\0")) end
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
expect_val=""
for word in "${ldflags_raw[@]}"; do
  if [[ -n $expect_val ]]; then
    ldflag_argv+=("$word"); expect_val=""
  elif [[ $word == -L || $word == -l || $word == --library-dir || $word == --link || $word == --ldflag ]]; then
    ldflag_argv+=("$word"); expect_val=$word
  elif [[ $word == -L* || $word == -l* || $word == --library-dir=* || $word == --link=* || $word == --ldflag=* ]]; then
    ldflag_argv+=("$word")
  else
    ldflag_argv+=("--ldflag=$word")
  fi
done
if [[ -n $expect_val ]]; then
  printf 'missing argument for link flag: %s\n' "$expect_val" >&2
  exit 1
fi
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
