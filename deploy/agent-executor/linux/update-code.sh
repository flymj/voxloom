#!/usr/bin/env bash
# Refresh the root-owned executor code copy from a new voxloom binary, then restart the unit if
# (and only if) the binary changed. install.sh copies this script and common.sh into the code dir;
# run it from THERE (for example via sudo), never from an admin-writable checkout:
#
#   sudo /usr/local/lib/voxloom-agent/update-code.sh --source-binary /home/flymj/bin/voxloom
#
# The source is read AS the admin user recorded at install time (<code-dir>/admin-user), so root never
# opens the admin-chosen path; the copy is then validated, hashed and renamed into place by root.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ -f "$HERE/common.sh" ]]; then
  # shellcheck source=../common.sh
  source "$HERE/common.sh"
else
  # shellcheck source=../common.sh
  source "$HERE/../common.sh"
fi

UNIT_NAME=voxloom-agent-executor.service
CODE_DIR=/usr/local/lib/voxloom-agent
SOURCE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --source-binary) [[ $# -ge 2 && -n "$2" ]] || ae_usage_die "--source-binary needs a value"; SOURCE="$2"; shift 2 ;;
    --code-dir) [[ $# -ge 2 && -n "$2" ]] || ae_usage_die "--code-dir needs a value"; CODE_DIR="$2"; shift 2 ;;
    --dry-run) AE_DRY_RUN=1; shift ;;
    -h|--help) echo "usage: update-code.sh --source-binary <path> [--code-dir <path>] [--dry-run]"; exit 0 ;;
    *) ae_usage_die "unknown argument: $1" ;;
  esac
done
[[ -n "$SOURCE" ]] || ae_usage_die "--source-binary is required"
[[ "$SOURCE" == /* && "$SOURCE" =~ ^/[A-Za-z0-9._/+-]+$ && "$SOURCE" != *..* ]] || ae_usage_die "unsupported source path"
[[ "$CODE_DIR" == /* && "$CODE_DIR" =~ ^/[A-Za-z0-9._/+-]+$ && "$CODE_DIR" != *..* ]] || ae_usage_die "unsupported code dir"
if (( AE_DRY_RUN )); then :; elif [[ "$(uname -s)" != Linux ]]; then AE_EXIT=77 ae_die "this updater is for Linux"; fi
ae_require_root

AE_ADMIN_USER=""
if [[ -f "$CODE_DIR/admin-user" ]]; then AE_ADMIN_USER="$(tr -d '\n' <"$CODE_DIR/admin-user")"; fi
if (( ! AE_DRY_RUN )); then
  [[ "$AE_ADMIN_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$AE_ADMIN_USER" != root ]] || ae_die "no valid recorded admin user; was install.sh run?"
  ae_assert_private_dir "$CODE_DIR"
else
  AE_ADMIN_USER="${AE_ADMIN_USER:-<recorded admin user>}"
  ae_say "+ read $SOURCE as the recorded admin user, never as root"
fi

ae_refresh_code "$SOURCE" "$CODE_DIR"
if (( ! AE_CODE_CHANGED )); then exit 0; fi
ae_write_file "$CODE_DIR/voxloom.sha256" 0644 root root "$AE_STAGED_SHA  voxloom"
ae_run systemctl restart "$UNIT_NAME"
