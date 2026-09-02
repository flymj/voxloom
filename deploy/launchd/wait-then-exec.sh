#!/bin/bash
# Wait for one local HTTP surface to answer, then replace this process with the
# real command. Used by the console agent so the two processes that share one
# data directory never race on first-start Registry migrations.
#
# usage: wait-then-exec.sh PROBE_URL COMMAND [ARG...]

set -u

probe_url="${1:-}"
if [[ -z "$probe_url" || $# -lt 2 ]]; then
  echo "usage: wait-then-exec.sh PROBE_URL COMMAND [ARG...]" >&2
  exit 64
fi
shift

deadline=$((SECONDS + 120))
while [[ $SECONDS -lt $deadline ]]; do
  if curl -s -o /dev/null --max-time 2 "$probe_url"; then
    break
  fi
  sleep 1
done

exec "$@"
