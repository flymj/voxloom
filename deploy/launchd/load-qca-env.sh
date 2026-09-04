#!/bin/bash
# Give a launchd-started VoxLoom process the QCA credential without ever writing
# it into a plist. launchd does not source a shell profile, and the agent plists
# are mode 644, so the token stays in the mode 600 file the shell profile also
# reads and is exported only into this process tree.
#
# The endpoint is not a secret and arrives from the plist. When the two disagree
# this warns rather than hiding the mismatch: VoxLoom treats "endpoint configured
# but tokenless" as a reported failure (src/qca/readiness.ts), and a service that
# is supposed to delegate should say so loudly instead of looking merely unused.
#
# usage: load-qca-env.sh DATA_DIR COMMAND [ARG...]

set -u

data_dir="${1:-}"
if [[ -z "$data_dir" || $# -lt 2 ]]; then
  echo "usage: load-qca-env.sh DATA_DIR COMMAND [ARG...]" >&2
  exit 64
fi
shift

pat_file="$data_dir/qca-pat"
if [[ -r "$pat_file" ]]; then
  VOXLOOM_QCA_PAT="$(cat "$pat_file")"
  export VOXLOOM_QCA_PAT
  if [[ -z "${VOXLOOM_QCA_ENDPOINT:-}" ]]; then
    echo "load-qca-env: $pat_file is readable but VOXLOOM_QCA_ENDPOINT is unset, so QCA stays unused" >&2
  fi
elif [[ -n "${VOXLOOM_QCA_ENDPOINT:-}" ]]; then
  echo "load-qca-env: VOXLOOM_QCA_ENDPOINT is set but $pat_file is not readable, so QCA is configured but tokenless" >&2
fi

exec "$@"
