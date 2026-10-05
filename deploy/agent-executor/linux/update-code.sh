#!/usr/bin/env bash
# Refresh the root-owned executor code copy from a new voxloom binary, then restart the unit if
# (and only if) the binary changed. install.sh copies this script and common.sh into the code dir;
# run it from THERE (for example via sudo), never from an admin-writable checkout:
#
#   sudo /usr/local/lib/voxloom-agent/update-code.sh --source-binary /home/flymj/bin/voxloom
#
# The source must be a regular file (not a symlink) owned by the admin user recorded at install
# time (<code-dir>/admin-user) or by root.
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

ADMIN_USER=""
if [[ -f "$CODE_DIR/admin-user" ]]; then ADMIN_USER="$(tr -d '\n' <"$CODE_DIR/admin-user")"; fi
if (( ! AE_DRY_RUN )); then
  [[ -n "$ADMIN_USER" ]] || ae_die "no recorded admin user; was install.sh run?"
  [[ -f "$SOURCE" && ! -L "$SOURCE" && -x "$SOURCE" ]] || ae_die "source must be an executable regular file, not a symlink: $SOURCE"
  owner="$(stat -c %U "$SOURCE")"
  [[ "$owner" == root || "$owner" == "$ADMIN_USER" ]] || ae_die "source must be owned by root or $ADMIN_USER"
  [[ "$(stat -Lc %u "$CODE_DIR")" == 0 && "$(stat -Lc %a "$CODE_DIR")" == 755 ]] || ae_die "code dir must be root-owned mode 0755: $CODE_DIR"
else
  ae_say "+ verify $SOURCE is a regular file (not a symlink) owned by root or the recorded admin user (${ADMIN_USER:-<recorded at install>})"
fi

# Copy into the root-owned dir first and hash that copy, so what is recorded is what will run.
TMP="$CODE_DIR/voxloom.new"
ae_run install -m 0755 -o root -g root "$SOURCE" "$TMP"
if (( AE_DRY_RUN )); then
  NEW_SHA="<sha256 of $TMP>"
  OLD_SHA=""
else
  NEW_SHA="$(ae_sha256 "$TMP")"
  OLD_SHA=""
  if [[ -f "$CODE_DIR/voxloom" ]]; then OLD_SHA="$(ae_sha256 "$CODE_DIR/voxloom")"; fi
fi
if [[ "$NEW_SHA" == "$OLD_SHA" ]]; then
  ae_run rm -f "$TMP"
  ae_say "executor code already current"
  exit 0
fi
ae_run mv -f "$TMP" "$CODE_DIR/voxloom"
ae_write_file "$CODE_DIR/voxloom.sha256" 0644 root root "$NEW_SHA  voxloom"
ae_run systemctl restart "$UNIT_NAME"
