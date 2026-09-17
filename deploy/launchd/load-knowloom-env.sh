#!/bin/bash
# Give launchd-started VoxLoom / KnowLoom processes the supervise token without
# writing it into a mode-644 plist. The token lives in $DATA_DIR/knowloom-supervise-token
# (mode 600), matching load-qca-env.sh.
#
# usage: load-knowloom-env.sh DATA_DIR COMMAND [ARG...]

set -euo pipefail

data_dir="${1:-}"
if [[ -z "$data_dir" || $# -lt 2 ]]; then
  echo "usage: load-knowloom-env.sh DATA_DIR COMMAND [ARG...]" >&2
  exit 64
fi
shift

token_file="$data_dir/knowloom-supervise-token"
if [[ -L "$token_file" || ! -f "$token_file" || ! -r "$token_file" ]]; then
  echo "KnowLoom supervise token must be a readable regular file, not a symlink" >&2
  exit 1
fi
# BSD stat on macOS; GNU stat keeps isolated deployment tests portable.
metadata="$(stat -f '%u:%Lp' "$token_file" 2>/dev/null)" ||
  metadata="$(stat -c '%u:%a' "$token_file" 2>/dev/null)"
if [[ "$metadata" != "$(id -u):600" && "$metadata" != "$(id -u):400" ]]; then
  echo "KnowLoom supervise token must be owned by this user with mode 600 or 400" >&2
  exit 1
fi
KNOWLOOM_SUPERVISE_TOKEN="$(cat "$token_file")"
if [[ ${#KNOWLOOM_SUPERVISE_TOKEN} -lt 32 || "$KNOWLOOM_SUPERVISE_TOKEN" == *[^A-Za-z0-9_-]* ]]; then
  echo "KnowLoom supervise token must contain at least 32 URL-safe characters" >&2
  exit 1
fi
export KNOWLOOM_SUPERVISE_TOKEN
export VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN="$KNOWLOOM_SUPERVISE_TOKEN"
if [[ -z "${VOXLOOM_KNOWLOOM_SUPERVISE_URL:-}" ]]; then
  export VOXLOOM_KNOWLOOM_SUPERVISE_URL="http://127.0.0.1:8110"
fi

exec "$@"
