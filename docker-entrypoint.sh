#!/bin/sh
set -eu
state_dir="${OPENCODE2API_STATE_DIR:-/var/lib/opencode2api}"
key_file="${API_KEY_FILE:-${state_dir}/api-key}"
if [ ! -s "$key_file" ]; then
  mkdir -p "$(dirname "$key_file")"
  old_umask="$(umask)"
  umask 077
  if [ -n "${API_KEY:-}" ]; then
    printf '%s\n' "$API_KEY" > "$key_file"
  else
    key="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    printf '%s\n' "$key" > "$key_file"
  fi
  umask "$old_umask"
fi
chmod 600 "$key_file" 2>/dev/null || true
export API_KEY_FILE="$key_file"
log_file="${LOG_FILE:-${state_dir}/opencode2api.log}"
mkdir -p "$(dirname "$log_file")"
export LOG_FILE="$log_file"
exec /usr/local/bin/opencode2api "$@"
