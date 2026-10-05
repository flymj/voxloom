#!/usr/bin/env bash
# Shared helpers for the agent-executor installers (sourced by linux/ and macos/ install.sh).
# Callers set the AE_* defaults first, then call ae_parse_args "$@".
#
# Exit codes: 64 usage, 77 not root / wrong platform, 70 boundary exposed, 1 other failure.

AE_DRY_RUN=0
AE_UNINSTALL=0
AE_PURGE=0
AE_ROTATE=0
AE_ADMIN_USER=""
AE_ADMIN_DATA_ROOT=""
AE_ADMIN_HOME=""
AE_SOURCE_BINARY=""

ae_say() { printf '%s\n' "$*"; }
ae_die() { printf 'agent-executor install: %s\n' "$*" >&2; exit "${AE_EXIT:-1}"; }
ae_usage_die() { AE_EXIT=64 ae_die "$*"; }

ae_usage() {
  cat <<'USAGE'
usage: install.sh --admin-user <name> --admin-data-root <path> [options]
       install.sh --uninstall [--purge] [--admin-user <name> --admin-data-root <path>]
options:
  --source-binary <path>    voxloom binary to install (default: command -v voxloom)
  --admin-home <path>       admin home (default: looked up from the account database)
  --agent-user <name>       executor account (default voxloom-agent)
  --link-group <name>       link group (default voxloom-link)
  --executor-root <path>    executor data dir
  --link-dir <path>         directory holding executor.sock
  --code-dir <path>         root-owned directory holding the executor binary copy
  --rotate-secret           replace the registration secret
  --uninstall [--purge]     remove service, code and secrets; --purge also removes account, group, executor root
  --dry-run                 print every command and file, change nothing (works without root)
USAGE
}

ae_need_value() { [[ $# -ge 2 && -n "$2" ]] || ae_usage_die "$1 needs a value"; }

# ae_parse_args "$@": AE_AGENT_USER AE_LINK_GROUP AE_EXECUTOR_ROOT AE_LINK_DIR AE_CODE_DIR must already hold defaults.
ae_parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --admin-user) ae_need_value "$@"; AE_ADMIN_USER="$2"; shift 2 ;;
      --admin-data-root) ae_need_value "$@"; AE_ADMIN_DATA_ROOT="$2"; shift 2 ;;
      --admin-home) ae_need_value "$@"; AE_ADMIN_HOME="$2"; shift 2 ;;
      --source-binary) ae_need_value "$@"; AE_SOURCE_BINARY="$2"; shift 2 ;;
      --agent-user) ae_need_value "$@"; AE_AGENT_USER="$2"; shift 2 ;;
      --link-group) ae_need_value "$@"; AE_LINK_GROUP="$2"; shift 2 ;;
      --executor-root) ae_need_value "$@"; AE_EXECUTOR_ROOT="$2"; shift 2 ;;
      --link-dir) ae_need_value "$@"; AE_LINK_DIR="$2"; shift 2 ;;
      --code-dir) ae_need_value "$@"; AE_CODE_DIR="$2"; shift 2 ;;
      --rotate-secret) AE_ROTATE=1; shift ;;
      --uninstall) AE_UNINSTALL=1; shift ;;
      --purge) AE_PURGE=1; shift ;;
      --dry-run) AE_DRY_RUN=1; shift ;;
      -h|--help) ae_usage; exit 0 ;;
      *) ae_usage_die "unknown argument: $1" ;;
    esac
  done
  if (( AE_PURGE && ! AE_UNINSTALL )); then ae_usage_die "--purge only applies with --uninstall"; fi
  if (( ! AE_UNINSTALL )); then
    [[ -n "$AE_ADMIN_USER" ]] || ae_usage_die "--admin-user is required"
    [[ -n "$AE_ADMIN_DATA_ROOT" ]] || ae_usage_die "--admin-data-root is required"
  fi
  local name
  for name in "$AE_AGENT_USER" "$AE_LINK_GROUP" "$AE_ADMIN_USER"; do
    [[ -z "$name" || "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || ae_usage_die "invalid account name: $name"
  done
  if [[ -n "$AE_ADMIN_USER" && "$AE_ADMIN_USER" == "$AE_AGENT_USER" ]]; then ae_usage_die "agent user must differ from admin user"; fi
  [[ "$AE_AGENT_USER" != root && "$AE_ADMIN_USER" != root ]] || ae_usage_die "root is not allowed as agent or admin user"
  local path
  for path in "$AE_ADMIN_DATA_ROOT" "$AE_ADMIN_HOME" "$AE_SOURCE_BINARY" "$AE_EXECUTOR_ROOT" "$AE_LINK_DIR" "$AE_CODE_DIR"; do
    [[ -z "$path" ]] && continue
    [[ "$path" == /* ]] || ae_usage_die "paths must be absolute: $path"
    [[ "$path" =~ ^/[A-Za-z0-9._/+\ -]*$ ]] || ae_usage_die "unsupported character in path: $path"
    [[ "$path" =~ ^/[^/]+/[^/]+ && "$path" != */ ]] || ae_usage_die "path must be at least two levels deep, without a trailing slash: $path"
    [[ "$path" != *..* ]] || ae_usage_die "path must not contain '..': $path"
    # Paths are interpolated into unit and plist files; keep them free of spaces unless the platform quotes them.
    if [[ "$path" == *" "* && "${AE_ALLOW_SPACES:-0}" != 1 ]]; then ae_usage_die "spaces in paths are not supported here: $path"; fi
  done
  [[ "$AE_EXECUTOR_ROOT" != "$AE_ADMIN_DATA_ROOT" && "$AE_EXECUTOR_ROOT" != "$AE_ADMIN_HOME" ]] || ae_usage_die "executor root must differ from the admin data root and home"
}

# Refuse to change anything unless root; dry-run needs nothing.
ae_require_root() {
  if (( AE_DRY_RUN )); then return 0; fi
  if [[ "$(id -u)" != 0 ]]; then AE_EXIT=77 ae_die "must run as root (re-run with --dry-run to preview)"; fi
}

# Print a command; execute it unless dry-run.
ae_run() {
  if (( AE_DRY_RUN )); then
    printf '+'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

# ae_run_ignore: like ae_run but a failure is tolerated (stop/disable of something that may not exist).
ae_run_ignore() {
  if (( AE_DRY_RUN )); then ae_run "$@"; return 0; fi
  "$@" || true
}

AE_FILE_CHANGED=0
# ae_write_file <path> <mode> <owner> <group> <content>   (atomic; sets AE_FILE_CHANGED)
ae_write_file() {
  local path="$1" mode="$2" owner="$3" group="$4" content="$5"
  AE_FILE_CHANGED=1
  if (( AE_DRY_RUN )); then
    printf '+ write %s (mode %s, owner %s:%s)\n' "$path" "$mode" "$owner" "$group"
    printf '%s\n' "$content" | sed 's/^/|   /'
    return 0
  fi
  if [[ -f "$path" && ! -L "$path" ]] && [[ "$(cat "$path")" == "$content" ]]; then
    AE_FILE_CHANGED=0
  fi
  local tmp
  tmp="$(umask 077 && mktemp "$path.XXXXXX")"
  printf '%s\n' "$content" >"$tmp"
  chmod "$mode" "$tmp"
  chown "$owner:$group" "$tmp"
  mv -f "$tmp" "$path"
}

# ae_write_secret <path> <mode> <owner> <group>: writes $AE_SECRET; the value is never printed.
ae_write_secret() {
  local path="$1" mode="$2" owner="$3" group="$4"
  if (( AE_DRY_RUN )); then
    printf '+ write %s (mode %s, owner %s:%s)\n|   <registration secret: 32 random bytes as hex, not shown>\n' "$path" "$mode" "$owner" "$group"
    return 0
  fi
  local tmp
  tmp="$(umask 077 && mktemp "$path.XXXXXX")"
  printf '%s\n' "$AE_SECRET" >"$tmp"
  chmod "$mode" "$tmp"
  chown "$owner:$group" "$tmp"
  mv -f "$tmp" "$path"
}

ae_new_secret() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

ae_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# ae_render <template-file> NAME=value ...: replaces @NAME@ tokens; refuses leftovers.
ae_render() {
  local file="$1" text pair name value
  shift
  text="$(cat "$file")"
  for pair in "$@"; do
    name="${pair%%=*}"
    value="${pair#*=}"
    text="${text//"@$name@"/"$value"}"
  done
  if [[ "$text" =~ @[A-Z_]+@ ]]; then ae_die "unrendered token in $file: ${BASH_REMATCH[0]}"; fi
  printf '%s' "$text"
}

# ae_resolve_source: sets AE_SOURCE_BINARY; dry-run tolerates a missing binary with a placeholder.
ae_resolve_source() {
  if [[ -z "$AE_SOURCE_BINARY" ]]; then AE_SOURCE_BINARY="$(command -v voxloom || true)"; fi
  if [[ -z "$AE_SOURCE_BINARY" ]]; then
    if (( AE_DRY_RUN )); then AE_SOURCE_BINARY="<voxloom binary>"; AE_SOURCE_SHA="<sha256 of source binary>"; return 0; fi
    ae_die "no voxloom binary found; pass --source-binary"
  fi
  if [[ -f "$AE_SOURCE_BINARY" && -x "$AE_SOURCE_BINARY" ]]; then
    AE_SOURCE_SHA="$(ae_sha256 "$AE_SOURCE_BINARY")"
  elif (( AE_DRY_RUN )); then
    AE_SOURCE_SHA="<sha256 of source binary>"
  else
    ae_die "source binary is not an executable file: $AE_SOURCE_BINARY"
  fi
}
