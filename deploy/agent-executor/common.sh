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
AE_WIRE_CONSOLE=0
AE_WIRE_ONLY=0
AE_UNWIRE_CONSOLE=0
AE_DWS_BINARY=""
AE_DWS_SHA256=""
AE_PROVIDER_SANDBOX=""

ae_say() { printf '%s\n' "$*"; }
ae_die() { printf 'agent-executor install: %s\n' "$*" >&2; exit "${AE_EXIT:-1}"; }
ae_usage_die() { AE_EXIT=64 ae_die "$*"; }

ae_usage() {
  cat <<'USAGE'
usage: install.sh --admin-user <name> --admin-data-root <path> [options]
       install.sh --unwire-console --admin-user <name> [--admin-home <path>]   (macOS)
       install.sh --uninstall [--purge] [--admin-user <name> --admin-data-root <path>]
options:
  --source-binary <path>    voxloom binary to install (default: command -v voxloom)
  --admin-home <path>       admin home (default: looked up from the account database)
  --agent-user <name>       executor account (default voxloom-agent)
  --link-group <name>       link group (default voxloom-link)
  --executor-root <path>    executor data dir
  --link-dir <path>         directory holding executor.sock
  --code-dir <path>         root-owned directory holding the executor binary copy
  --dws-binary <path>       also set VOXLOOM_DWS_BINARY for the console (absolute path)
  --dws-sha256 <hex>        also set VOXLOOM_DWS_SHA256 (64 lowercase hex)
  --provider-sandbox required  also set VOXLOOM_PERSONAL_PROVIDER_SANDBOX=required
  --wire-console            macOS: write the console variables into the admin's console LaunchAgent
                            (backup first, as the admin) and print the reload commands
  --wire-console-only       macOS: only the wiring step, no (re)installation of the service
  --unwire-console          macOS: remove those variables again (also done by --uninstall with --admin-user)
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
      --dws-binary) ae_need_value "$@"; AE_DWS_BINARY="$2"; shift 2 ;;
      --dws-sha256) ae_need_value "$@"; AE_DWS_SHA256="$2"; shift 2 ;;
      --provider-sandbox) ae_need_value "$@"; AE_PROVIDER_SANDBOX="$2"; shift 2 ;;
      --wire-console) AE_WIRE_CONSOLE=1; shift ;;
      --wire-console-only) AE_WIRE_CONSOLE=1; AE_WIRE_ONLY=1; shift ;;
      --unwire-console) AE_UNWIRE_CONSOLE=1; shift ;;
      --rotate-secret) AE_ROTATE=1; shift ;;
      --uninstall) AE_UNINSTALL=1; shift ;;
      --purge) AE_PURGE=1; shift ;;
      --dry-run) AE_DRY_RUN=1; shift ;;
      -h|--help) ae_usage; exit 0 ;;
      *) ae_usage_die "unknown argument: $1" ;;
    esac
  done
  if (( AE_PURGE && ! AE_UNINSTALL )); then ae_usage_die "--purge only applies with --uninstall"; fi
  if (( AE_WIRE_CONSOLE || AE_UNWIRE_CONSOLE )) && [[ "$AE_PLATFORM" != macos ]]; then
    ae_usage_die "--wire-console and --unwire-console are macOS options (the Linux installer writes the systemd drop-in itself)"
  fi
  if (( AE_WIRE_CONSOLE && AE_UNWIRE_CONSOLE )); then ae_usage_die "choose only one of --wire-console and --unwire-console"; fi
  if (( AE_UNWIRE_CONSOLE )); then
    [[ -n "$AE_ADMIN_USER" ]] || ae_usage_die "--unwire-console needs --admin-user"
  elif (( ! AE_UNINSTALL )); then
    [[ -n "$AE_ADMIN_USER" ]] || ae_usage_die "--admin-user is required"
    [[ -n "$AE_ADMIN_DATA_ROOT" ]] || ae_usage_die "--admin-data-root is required"
  fi
  if [[ -n "$AE_DWS_SHA256" && ! "$AE_DWS_SHA256" =~ ^[0-9a-f]{64}$ ]]; then ae_usage_die "--dws-sha256 must be 64 lowercase hex characters"; fi
  if [[ -n "$AE_PROVIDER_SANDBOX" && "$AE_PROVIDER_SANDBOX" != required ]]; then ae_usage_die "--provider-sandbox must be 'required'"; fi
  local name
  for name in "$AE_AGENT_USER" "$AE_LINK_GROUP" "$AE_ADMIN_USER"; do
    [[ -z "$name" || "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || ae_usage_die "invalid account name: $name"
  done
  if [[ -n "$AE_ADMIN_USER" && "$AE_ADMIN_USER" == "$AE_AGENT_USER" ]]; then ae_usage_die "agent user must differ from admin user"; fi
  [[ "$AE_AGENT_USER" != root && "$AE_ADMIN_USER" != root ]] || ae_usage_die "root is not allowed as agent or admin user"
  local path
  for path in "$AE_ADMIN_DATA_ROOT" "$AE_ADMIN_HOME" "$AE_SOURCE_BINARY" "$AE_EXECUTOR_ROOT" "$AE_LINK_DIR" "$AE_CODE_DIR" "$AE_DWS_BINARY"; do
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

# launchd's bootout returns before service removal is complete. A bootstrap in
# that interval fails with EIO (launchd logs "Operation already in progress").
# Wait for removal and bound retries of that transient bootstrap error.
ae_reload_launchdaemon() {
  local target="$1" plist="$2" attempt output="" status=1 unloaded=0
  if (( AE_DRY_RUN )); then
    ae_run launchctl bootout "$target"
    ae_say "+ wait for $target to finish unloading (bounded)"
    ae_run launchctl bootstrap "${target%%/*}" "$plist"
    ae_run launchctl enable "$target"
    return 0
  fi
  launchctl bootout "$target" >/dev/null 2>&1 || true
  for attempt in {1..50}; do
    if ! launchctl print "$target" >/dev/null 2>&1; then unloaded=1; break; fi
    sleep 0.2
  done
  if (( ! unloaded )); then
    printf 'agent-executor install: %s did not finish unloading\n' "$target" >&2
    return 1
  fi
  for attempt in {1..50}; do
    if output="$(launchctl bootstrap "${target%%/*}" "$plist" 2>&1)"; then
      launchctl enable "$target"
      return 0
    else
      status=$?
    fi
    # Preserve permanent errors. EIO can outlast the job's visible removal.
    if (( status != 5 || attempt == 50 )); then break; fi
    sleep 0.2
  done
  printf '%s\n' "$output" >&2
  return "$status"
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

# Who "root" is on this platform (macOS uses group wheel); tests that exercise the helpers as an
# ordinary user override these.
AE_ROOT_USER=root
AE_ROOT_GROUP=root
AE_PLATFORM=linux

# ae_as_user <user> <command...>: run a command as another account (dry-run prints it). Root uses this for
# EVERY read or write inside a path an unprivileged account controls, so the kernel enforces that
# account's own permissions and root never follows its symlinks.
ae_as_user() {
  local user="$1"
  shift
  local -a prefix
  if [[ "$AE_PLATFORM" == linux ]] && { (( AE_DRY_RUN )) || command -v runuser >/dev/null 2>&1; }; then
    prefix=(runuser -u "$user" --)
  else
    prefix=(sudo -n -u "$user" --)
  fi
  if (( AE_DRY_RUN )); then
    printf '+'
    printf ' %q' "${prefix[@]}" "$@"
    printf '\n'
    return 0
  fi
  "${prefix[@]}" "$@"
}

# ae_meta <path>: "<type>|<owner>|<octal mode>" of the path itself (never follows a symlink).
ae_meta() {
  local out
  if out="$(stat -c '%F|%U|%a' -- "$1" 2>/dev/null)"; then :; else out="$(stat -f '%HT|%Su|%Lp' -- "$1" 2>/dev/null)" || return 1; fi
  printf '%s' "$out" | tr '[:upper:]' '[:lower:]'
}

# ae_assert_private_dir <dir>: a real directory owned by root that nobody else can write.
ae_assert_private_dir() {
  local meta type owner mode
  meta="$(ae_meta "$1")" || ae_die "cannot stat $1"
  IFS='|' read -r type owner mode <<<"$meta"
  [[ "$type" == directory ]] || ae_die "$1 must be a real directory (found: $type)"
  [[ "$owner" == "$AE_ROOT_USER" ]] || ae_die "$1 must be owned by $AE_ROOT_USER (found: $owner)"
  (( (8#$mode & 8#022) == 0 )) || ae_die "$1 must not be group or world writable (mode $mode)"
}

# ae_secure_root_dir <dir> <mode>: make <dir> a root-owned directory. A pre-existing directory that is not
# root-owned (or is a symlink) may have been shaped by an unprivileged account, so it is renamed aside and
# deleted rather than adopted; AE_DIR_RESET=1 then tells the caller not to trust anything it contained.
AE_DIR_RESET=0
ae_secure_root_dir() {
  local dir="$1" mode="$2" meta type owner aside
  AE_DIR_RESET=0
  if (( ! AE_DRY_RUN )) && { [[ -e "$dir" ]] || [[ -L "$dir" ]]; }; then
    meta="$(ae_meta "$dir")" || ae_die "cannot stat $dir"
    IFS='|' read -r type owner _ <<<"$meta"
    if [[ "$type" != directory || "$owner" != "$AE_ROOT_USER" ]]; then
      aside="$(mktemp -u "$dir.stale.XXXXXX")"
      mv -- "$dir" "$aside"
      rm -rf -- "$aside"
      AE_DIR_RESET=1
    fi
  fi
  ae_run install -d -m "$mode" -o "$AE_ROOT_USER" -g "$AE_ROOT_GROUP" "$dir"
}

# ae_write_secret <path> <mode> <owner> <group>: writes $AE_SECRET; the value is never printed.
# The parent directory must be root-owned and closed to others, so the temp file can be chmod/chowned and
# renamed by name without any other account being able to swap what those names point at.
ae_write_secret() {
  local path="$1" mode="$2" owner="$3" group="$4"
  if (( AE_DRY_RUN )); then
    printf '+ write %s (mode %s, owner %s:%s)\n|   <registration secret: 32 random bytes as hex, not shown>\n' "$path" "$mode" "$owner" "$group"
    return 0
  fi
  ae_assert_private_dir "$(dirname -- "$path")"
  local tmp
  tmp="$(umask 077 && mktemp "$path.XXXXXX")"
  printf '%s\n' "$AE_SECRET" >"$tmp"
  chmod "$mode" "$tmp"
  chown "$owner:$group" "$tmp"
  mv -f -- "$tmp" "$path"
}

# ae_read_existing_secret <path> <owner> <mode>: prints the secret only when the file is a plain regular
# file (not a symlink) with exactly the expected owner and mode and a well-formed value; otherwise fails
# and the caller rotates. The parent directory must be root-owned.
ae_read_existing_secret() {
  local path="$1" want_owner="$2" want_mode="$3" meta type owner mode value
  ae_assert_private_dir "$(dirname -- "$path")"
  [[ -e "$path" || -L "$path" ]] || return 1
  meta="$(ae_meta "$path")" || return 1
  IFS='|' read -r type owner mode <<<"$meta"
  [[ "$type" == "regular file" && "$owner" == "$want_owner" && "$mode" == "${want_mode#0}" ]] || return 1
  value="$(tr -d '\n' <"$path")"
  [[ "$value" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$value"
}

# Writes into a path owned by the admin run AS the admin (see ae_as_user): root never opens those names.
# ae_admin_mkdirs <dir...>: create missing directories with the admin's default permissions.
ae_admin_mkdirs() { (umask 022; ae_as_user "$AE_ADMIN_USER" mkdir -p -- "$@"); }
# ae_admin_private_dir <dir>: create it and set mode 0700.
ae_admin_private_dir() {
  (umask 077; ae_as_user "$AE_ADMIN_USER" mkdir -p -- "$1")
  # BSD chmod treats -- after the mode as a filename; installer paths are absolute.
  ae_as_user "$AE_ADMIN_USER" chmod 0700 "$1"
}
# ae_admin_put <path> <mode>: stdin -> <path>, atomically, as the admin.
ae_admin_put() {
  ae_as_user "$AE_ADMIN_USER" sh -c 'umask 077; tmp="$(mktemp "$(dirname -- "$2")/.ae-put.XXXXXX")" || exit 1; if cat >"$tmp" && chmod "$1" "$tmp" && mv -f -- "$tmp" "$2"; then exit 0; fi; rm -f -- "$tmp"; exit 1' sh "$1" "$2"
}
# ae_admin_write_file <path> <mode> <content>
ae_admin_write_file() {
  local path="$1" mode="$2" content="$3"
  if (( AE_DRY_RUN )); then
    printf '+ write %s (mode %s, written as %s)\n' "$path" "$mode" "$AE_ADMIN_USER"
    printf '%s\n' "$content" | sed 's/^/|   /'
    return 0
  fi
  printf '%s\n' "$content" | ae_admin_put "$mode" "$path"
}
# ae_admin_write_secret <path> <mode>: writes $AE_SECRET as the admin; the value goes over stdin only.
ae_admin_write_secret() {
  local path="$1" mode="$2"
  if (( AE_DRY_RUN )); then
    printf '+ write %s (mode %s, written as %s)\n|   <registration secret: 32 random bytes as hex, not shown>\n' "$path" "$mode" "$AE_ADMIN_USER"
    return 0
  fi
  printf '%s\n' "$AE_SECRET" | ae_admin_put "$mode" "$path"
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
    # Bash 3.2 preserves quotes inside this substitution as literal output.
    text="${text//@$name@/$value}"
  done
  if [[ "$text" =~ @[A-Z_]+@ ]]; then ae_die "unrendered token in $file: ${BASH_REMATCH[0]}"; fi
  printf '%s' "$text"
}

# ae_resolve_source: sets AE_SOURCE_BINARY (root never inspects the path itself; see ae_stage_binary).
ae_resolve_source() {
  if [[ -z "$AE_SOURCE_BINARY" ]]; then AE_SOURCE_BINARY="$(command -v voxloom || true)"; fi
  if [[ -z "$AE_SOURCE_BINARY" ]]; then
    if (( AE_DRY_RUN )); then AE_SOURCE_BINARY="<voxloom binary>"; return 0; fi
    ae_die "no voxloom binary found; pass --source-binary"
  fi
}

# ae_check_binary_format <file>: cheap sanity check that a file looks like an executable (ELF, Mach-O or a
# #! script). Not a security control; the copy being root-owned is.
ae_check_binary_format() {
  local magic
  [[ -s "$1" ]] || ae_die "source binary is empty"
  magic="$(head -c 4 -- "$1" | od -An -tx1 | tr -d ' \n')"
  case "$magic" in
    7f454c46|feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|bebafeca|2321*) return 0 ;;
  esac
  ae_die "source does not look like an executable (unknown file format)"
}

# ae_stage_binary <source> <dest-dir>: copy an admin-supplied file into the root-owned <dest-dir>.
# The source is read AS the admin (root never opens the admin-chosen path, so a symlink swapped in after any
# check cannot make root copy a file the admin could not read); everything after is validated on the COPY,
# which only root can touch. Sets AE_STAGED (copy path, 0755 root) and AE_STAGED_SHA.
ae_stage_binary() {
  local src="$1" dir="$2" tmp
  if (( AE_DRY_RUN )); then
    AE_STAGED="$dir/voxloom.new"
    AE_STAGED_SHA="<sha256 of staged copy>"
    ae_as_user "$AE_ADMIN_USER" cat -- "$src"
    printf '+   (output goes to %q, created by root)\n' "$AE_STAGED"
    printf '+ validate, chmod 0755 and chown %s:%s %q\n' "$AE_ROOT_USER" "$AE_ROOT_GROUP" "$AE_STAGED"
    return 0
  fi
  ae_assert_private_dir "$dir"
  ae_as_user "$AE_ADMIN_USER" test -f "$src" || ae_die "source is not a readable regular file for $AE_ADMIN_USER: $src"
  tmp="$(umask 077 && mktemp "$dir/voxloom.new.XXXXXX")"
  if ! ae_as_user "$AE_ADMIN_USER" cat -- "$src" >"$tmp"; then
    rm -f -- "$tmp"
    ae_die "could not read the source as $AE_ADMIN_USER: $src"
  fi
  if ! (ae_check_binary_format "$tmp"); then
    rm -f -- "$tmp"
    exit "${AE_EXIT:-1}"
  fi
  chmod 0755 "$tmp"
  chown "$AE_ROOT_USER:$AE_ROOT_GROUP" "$tmp"
  AE_STAGED="$tmp"
  AE_STAGED_SHA="$(ae_sha256 "$tmp")"
}

# ae_refresh_code <source> <code-dir>: stage, and when the hash differs from the installed binary move the
# copy into place atomically. Sets AE_CODE_CHANGED and AE_STAGED_SHA.
ae_refresh_code() {
  local src="$1" dir="$2" installed_sha=""
  AE_CODE_CHANGED=0
  ae_stage_binary "$src" "$dir"
  if (( ! AE_DRY_RUN )) && [[ -f "$dir/voxloom" && ! -L "$dir/voxloom" ]]; then installed_sha="$(ae_sha256 "$dir/voxloom")"; fi
  if [[ "$installed_sha" != "$AE_STAGED_SHA" ]]; then
    AE_CODE_CHANGED=1
    ae_run mv -f "$AE_STAGED" "$dir/voxloom"
  else
    ae_run rm -f "$AE_STAGED"
    ae_say "executor code already current"
  fi
}
