#!/usr/bin/env bash
# Admin-run boundary verification for the VoxLoom agent executor (Linux and macOS).
#
#   scripts/verify-agent-boundary.sh --admin-root ~/.voxloom/data [--dry-run] [--for-user <uuid> --agent-user <name>]
#
# Runs `voxloom agent-executor verify-boundary` AS the executor account (the only privileged step is
# `sudo -u voxloom-agent` on the root-owned code copy). The probe prints its report on STDOUT, so no directory
# is shared with the executor account (no world-writable temp dir, nothing it could forge or race). The script
# captures stdout into a file in a private admin-only directory and installs it as
# <admin-root>/control/executor-boundary-report.json (admin-owned, 0600) ONLY if the probe exited 0 and the
# output parses as JSON. On any other outcome nothing is installed and a stale report is removed, so personal
# tasks stay unavailable. The console reads that file to decide whether personal tasks may run. Run it as the admin user, not root. It never changes permissions on the admin
# root or home. Exit: 0 verified, 1 boundary not verified, 64 usage, 69 prerequisite missing.
set -euo pipefail

AGENT_USER=voxloom-agent
CODE_DIR=/usr/local/lib/voxloom-agent
ADMIN_ROOT=""
ADMIN_HOME="${HOME:-}"
LINK=""
CONSOLE_PID=""
EXECUTOR_ROOT=""
DRY_RUN=0
FOR_USER=""

say() { printf '%s\n' "$*"; }
die() { local code="$1"; shift; printf 'verify-agent-boundary: %s\n' "$*" >&2; exit "$code"; }
usage() {
  cat <<'USAGE'
usage: verify-agent-boundary.sh --admin-root <path> [options]
options:
  --admin-home <path>       admin home (default $HOME)
  --link <socket>           executor link socket (default: /run/voxloom-link/executor.sock on Linux,
                            /Library/Application Support/VoxLoom/link/executor.sock on macOS)
  --console-pid <pid>       console process id (default: systemctl --user MainPID of voxloom-console.service, else pgrep)
  --agent-user <name>       executor account (default voxloom-agent)
  --code-dir <path>         root-owned code directory (default /usr/local/lib/voxloom-agent)
  --executor-root <path>    executor data dir (default: the account's home as recorded by the OS)
  --for-user <uuid>         verify the DEDICATED executor of that user (use with --agent-user and its own --link):
                            the report is stored as executor-boundary-report.<uuid>.json instead of the shared one
  --dry-run                 print what would run, change nothing
USAGE
}
need() { [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || { usage >&2; die 64 "$1 needs a value"; }; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --admin-root) need "$@"; ADMIN_ROOT="$2"; shift 2 ;;
    --admin-home) need "$@"; ADMIN_HOME="$2"; shift 2 ;;
    --link) need "$@"; LINK="$2"; shift 2 ;;
    --console-pid) need "$@"; CONSOLE_PID="$2"; shift 2 ;;
    --agent-user) need "$@"; AGENT_USER="$2"; shift 2 ;;
    --code-dir) need "$@"; CODE_DIR="$2"; shift 2 ;;
    --executor-root) need "$@"; EXECUTOR_ROOT="$2"; shift 2 ;;
    --for-user) need "$@"; FOR_USER="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die 64 "unknown argument: $1" ;;
  esac
done

[[ -n "$ADMIN_ROOT" ]] || { usage >&2; die 64 "--admin-root is required"; }
for path in "$ADMIN_ROOT" "$ADMIN_HOME" "$CODE_DIR" "$LINK" "$EXECUTOR_ROOT"; do
  [[ -z "$path" ]] && continue
  [[ "$path" == /* && "$path" != *..* ]] || die 64 "paths must be absolute without '..': $path"
done
[[ "$AGENT_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die 64 "invalid account name: $AGENT_USER"
[[ -z "$FOR_USER" || "$FOR_USER" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die 64 "--for-user must be a lowercase uuid"
[[ -z "$FOR_USER" || "$AGENT_USER" != voxloom-agent ]] || die 64 "--for-user needs --agent-user naming that user's own executor account"
[[ -n "$ADMIN_HOME" ]] || die 64 "--admin-home is required when HOME is unset"
if [[ -z "$LINK" ]]; then
  if [[ "$(uname -s)" == Darwin ]]; then LINK="/Library/Application Support/VoxLoom/link/executor.sock"; else LINK=/run/voxloom-link/executor.sock; fi
fi
if (( ! DRY_RUN )) && [[ "$(id -u)" == 0 ]]; then die 64 "run as the admin user, not root"; fi

# json_ok <file>: the file holds exactly one JSON object (parsed with whichever of bun/python3/node exists).
json_ok() {
  local file="$1"
  if command -v python3 >/dev/null 2>&1; then python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if isinstance(d, dict) else 1)' "$file" 2>/dev/null; return; fi
  if command -v node >/dev/null 2>&1; then node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d&&typeof d==="object"&&!Array.isArray(d)?0:1)' "$file" 2>/dev/null; return; fi
  if command -v bun >/dev/null 2>&1; then bun -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d&&typeof d==="object"&&!Array.isArray(d)?0:1)' "$file" 2>/dev/null; return; fi
  return 1
}

detect_console_pid() {
  local pid=""
  if command -v systemctl >/dev/null 2>&1; then
    pid="$(systemctl --user show voxloom-console.service -p MainPID --value 2>/dev/null || true)"
  fi
  if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]] && command -v pgrep >/dev/null 2>&1; then
    pid="$(pgrep -u "$(id -u)" -f 'voxloom.* console' 2>/dev/null | head -1 || true)"
  fi
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] && printf '%s' "$pid"
  return 0
}
if [[ -z "$CONSOLE_PID" ]]; then
  if (( DRY_RUN )); then CONSOLE_PID="<console pid>"; else CONSOLE_PID="$(detect_console_pid)"; fi
fi
if (( ! DRY_RUN )); then
  [[ "$CONSOLE_PID" =~ ^[1-9][0-9]*$ ]] || die 69 "console process not found; start the console or pass --console-pid"
  [[ -x "$CODE_DIR/voxloom" ]] || die 69 "$CODE_DIR/voxloom is missing; run the installer first"
  [[ -d "$ADMIN_ROOT/control" ]] || die 69 "$ADMIN_ROOT/control does not exist"
fi

if [[ -n "$FOR_USER" ]]; then DEST="$ADMIN_ROOT/control/executor-boundary-report.$FOR_USER.json"; else DEST="$ADMIN_ROOT/control/executor-boundary-report.json"; fi
CAPTURE="<private temp file>"
if (( ! DRY_RUN )); then
  # Private (0700) directory owned by this admin, under the admin control dir: only the admin can reach it.
  SCRATCH="$(mktemp -d "$ADMIN_ROOT/control/.verify-boundary.XXXXXX")"
  trap 'rm -rf "$SCRATCH"' EXIT
  chmod 0700 "$SCRATCH"
  CAPTURE="$SCRATCH/report.json"
fi

PROBE=(sudo -H -u "$AGENT_USER" -- "$CODE_DIR/voxloom" agent-executor verify-boundary
  --admin-root "$ADMIN_ROOT" --admin-home "$ADMIN_HOME" --link "$LINK" --console-pid "$CONSOLE_PID" --out -)
if [[ -n "$EXECUTOR_ROOT" ]]; then PROBE+=(--executor-root "$EXECUTOR_ROOT"); fi

say "probe: (cd / && ${PROBE[*]}) > $CAPTURE"
say "install: $CAPTURE -> $DEST (0600, owner $(id -un)), only when the probe exits 0 and the output is JSON"
if (( DRY_RUN )); then say "dry-run: nothing was run or changed"; exit 0; fi

status=0
# Start from / so the executor account never inherits a working directory it cannot enter.
(cd / && "${PROBE[@]}" >"$CAPTURE") || status=$?
if (( status != 0 )); then
  rm -f -- "$DEST"
  die 1 "boundary NOT verified (probe exit $status); nothing was installed and any previous report was removed"
fi
if ! json_ok "$CAPTURE"; then
  rm -f -- "$DEST"
  die 1 "the probe output is not valid JSON; nothing was installed and any previous report was removed"
fi
install -m 0600 "$CAPTURE" "$DEST.new.$$"
mv -f "$DEST.new.$$" "$DEST"
say "boundary verified; report stored"
