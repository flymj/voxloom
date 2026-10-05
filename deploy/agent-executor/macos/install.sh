#!/usr/bin/env bash
# Install (or remove) the VoxLoom agent executor on macOS as a LaunchDaemon.
#
#   sudo deploy/agent-executor/macos/install.sh --admin-user me --admin-data-root "$HOME/.voxloom"
#   deploy/agent-executor/macos/install.sh --dry-run --admin-user me --admin-data-root /Users/me/.voxloom
#
# See deploy/agent-executor/README.md for the trust model. Real installation creates a hidden
# account and a system LaunchDaemon; run it only after reading the dry-run output.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=../common.sh
source "$HERE/../common.sh"

AE_ALLOW_SPACES=1
AE_PLATFORM=macos
AE_ROOT_GROUP=wheel
SUPPORT_DIR="/Library/Application Support/VoxLoom"
AE_AGENT_USER=voxloom-agent
AE_LINK_GROUP=voxloom-link
AE_EXECUTOR_ROOT="$SUPPORT_DIR/agent"
AE_LINK_DIR="$SUPPORT_DIR/link"
AE_CODE_DIR=/usr/local/lib/voxloom-agent
LABEL=com.voxloom.agent-executor
PLIST_PATH="/Library/LaunchDaemons/$LABEL.plist"
DEFAULT_CODE_DIR="$AE_CODE_DIR"
CONSOLE_LABEL=com.voxloom.console
PLISTBUDDY="${AE_PLISTBUDDY:-/usr/libexec/PlistBuddy}"

ae_parse_args "$@"

if (( ! AE_DRY_RUN )) && [[ "$(uname -s)" != Darwin ]]; then AE_EXIT=77 ae_die "this installer is for macOS"; fi
ae_require_root

ADMIN_SECRET="$AE_ADMIN_DATA_ROOT/control/executor-link-secret"

# The agent's own secret copy: only the agent can read it (launchd has no LoadCredential).
SECRET_DIR="$SUPPORT_DIR/agent-secret"
AGENT_SECRET="$SECRET_DIR/link-secret"

admin_home() {
  if [[ -n "$AE_ADMIN_HOME" ]]; then printf '%s' "$AE_ADMIN_HOME"; return; fi
  local home=""
  if command -v dscl >/dev/null 2>&1; then
    home="$(dscl . -read "/Users/$AE_ADMIN_USER" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p' || true)"
  fi
  printf '%s' "${home:-/Users/$AE_ADMIN_USER}"
}

# ---- console LaunchAgent wiring (--wire-console / --wire-console-only / --unwire-console) -----------------------
# Everything inside the admin's home runs AS the admin (ae_as_user); root never opens those paths. Only paths, a
# group name, a hash and a mode are written: the secret itself stays in its 0600 file.
WIRE_KEYS=()
WIRE_VALUES=()
wire_add() { [[ -z "$2" ]] || { WIRE_KEYS+=("$1"); WIRE_VALUES+=("$2"); }; }
wire_collect() {
  WIRE_KEYS=()
  WIRE_VALUES=()
  wire_add VOXLOOM_EXECUTOR_LINK_DIR "$AE_LINK_DIR"
  wire_add VOXLOOM_EXECUTOR_LINK_GROUP "$AE_LINK_GROUP"
  wire_add VOXLOOM_EXECUTOR_SECRET_FILE "$ADMIN_SECRET"
  if [[ "$AE_CODE_DIR" != "$DEFAULT_CODE_DIR" ]]; then wire_add VOXLOOM_EXECUTOR_CODE_DIR "$AE_CODE_DIR"; fi
  wire_add VOXLOOM_DWS_BINARY "$AE_DWS_BINARY"
  wire_add VOXLOOM_DWS_SHA256 "$AE_DWS_SHA256"
  wire_add VOXLOOM_PERSONAL_PROVIDER_SANDBOX "$AE_PROVIDER_SANDBOX"
}
# Every key --unwire-console removes. VOXLOOM_PERSONAL_REHEARSAL is here for unwire ONLY: this installer never writes it
# (wire_collect does not know it; deploy/launchd/install.sh owns it), but it is meaningless without the executor wiring
# being removed here, and a rehearsal flag left behind would keep the Console expecting an executor that is gone.
WIRE_ALL_KEYS=(VOXLOOM_EXECUTOR_LINK_DIR VOXLOOM_EXECUTOR_LINK_GROUP VOXLOOM_EXECUTOR_SECRET_FILE VOXLOOM_EXECUTOR_CODE_DIR
  VOXLOOM_DWS_BINARY VOXLOOM_DWS_SHA256 VOXLOOM_PERSONAL_PROVIDER_SANDBOX VOXLOOM_PERSONAL_REHEARSAL)

console_plist() { printf '%s/Library/LaunchAgents/%s.plist' "$(admin_home)" "$CONSOLE_LABEL"; }
admin_pb() { ae_as_user "$AE_ADMIN_USER" "$PLISTBUDDY" "$@"; }
plist_get() { admin_pb -c "Print :EnvironmentVariables:$1" "$2" 2>/dev/null || true; }

print_reload() {
  local plist="$1" uid
  uid="$(id -u "$AE_ADMIN_USER" 2>/dev/null || printf '<uid of %s>' "$AE_ADMIN_USER")"
  cat <<EOF

Reload the console so it picks up the new environment (run as $AE_ADMIN_USER, in that user's login session):
  launchctl bootout gui/$uid/$CONSOLE_LABEL
  launchctl bootstrap gui/$uid $plist
(launchctl kickstart -k gui/$uid/$CONSOLE_LABEL restarts the process but keeps the old environment, so use it only
when the plist did not change.) Not reloaded automatically: that has to happen in $AE_ADMIN_USER's own session.
EOF
}

print_missing_plist_help() {
  local plist="$1" i line=""
  for i in "${!WIRE_KEYS[@]}"; do line+="$(printf '%s=%q ' "${WIRE_KEYS[$i]}" "${WIRE_VALUES[$i]}")"; done
  cat <<EOF

No console LaunchAgent at $plist yet. Generate it as $AE_ADMIN_USER from the VoxLoom checkout
(add --print-plists to preview first), then re-run this installer with --wire-console-only if you want:
  ${line}deploy/launchd/install.sh
EOF
}

wire_apply() {
  local plist="$1" i key value
  if (( AE_DRY_RUN )); then
    admin_pb -c "Add :EnvironmentVariables dict" "$plist"
  else
    admin_pb -c "Print :EnvironmentVariables" "$plist" >/dev/null 2>&1 || admin_pb -c "Add :EnvironmentVariables dict" "$plist" || return 1
  fi
  for i in "${!WIRE_KEYS[@]}"; do
    key="${WIRE_KEYS[$i]}"
    value="${WIRE_VALUES[$i]}"
    if (( AE_DRY_RUN )); then
      admin_pb -c "Add :EnvironmentVariables:$key string \"$value\"" "$plist"
      continue
    fi
    if [[ "$(plist_get "$key" "$plist")" == "$value" ]]; then continue; fi
    admin_pb -c "Set :EnvironmentVariables:$key \"$value\"" "$plist" 2>/dev/null ||
      admin_pb -c "Add :EnvironmentVariables:$key string \"$value\"" "$plist" || return 1
  done
  ae_as_user "$AE_ADMIN_USER" plutil -lint "$plist" || return 1
}

wire_console() {
  local plist backup i pending=0
  plist="$(console_plist)"
  wire_collect
  ae_say "wiring the console LaunchAgent: $plist"
  if (( ! AE_DRY_RUN )); then
    if ! ae_as_user "$AE_ADMIN_USER" test -f "$plist"; then print_missing_plist_help "$plist"; return 0; fi
    admin_pb -c "Print :EnvironmentVariables" "$plist" >/dev/null 2>&1 || pending=1
    for i in "${!WIRE_KEYS[@]}"; do
      [[ "$(plist_get "${WIRE_KEYS[$i]}" "$plist")" == "${WIRE_VALUES[$i]}" ]] || pending=1
    done
    if (( ! pending )); then ae_say "console LaunchAgent already wired; nothing to change"; return 0; fi
  else
    ae_say "(dry-run assumes the plist exists; when it does not, the installer prints how to generate it instead)"
  fi
  backup="$plist.bak.$(date +%Y%m%d%H%M%S)"
  ae_say "backup: $backup"
  ae_as_user "$AE_ADMIN_USER" cp -p -- "$plist" "$backup"
  ae_say "setting the variables as $AE_ADMIN_USER (Add, or Set when the key already exists):"
  if ! wire_apply "$plist"; then
    ae_as_user "$AE_ADMIN_USER" cp -p -- "$backup" "$plist" || true
    AE_EXIT=1 ae_die "could not update $plist; restored $backup"
  fi
  print_reload "$plist"
  if (( AE_DRY_RUN )); then print_missing_plist_help "$plist"; fi
}

unwire_console() {
  local plist backup key present=0
  plist="$(console_plist)"
  ae_say "removing the executor/DWS variables from the console LaunchAgent: $plist"
  if (( ! AE_DRY_RUN )); then
    if ! ae_as_user "$AE_ADMIN_USER" test -f "$plist"; then ae_say "no console LaunchAgent at $plist; nothing to remove"; return 0; fi
    for key in "${WIRE_ALL_KEYS[@]}"; do [[ -z "$(plist_get "$key" "$plist")" ]] || present=1; done
    if (( ! present )); then ae_say "none of the variables are set; nothing to remove"; return 0; fi
  fi
  backup="$plist.bak.$(date +%Y%m%d%H%M%S)"
  ae_say "backup: $backup"
  ae_as_user "$AE_ADMIN_USER" cp -p -- "$plist" "$backup"
  for key in "${WIRE_ALL_KEYS[@]}"; do
    if (( AE_DRY_RUN )); then admin_pb -c "Delete :EnvironmentVariables:$key" "$plist"
    else admin_pb -c "Delete :EnvironmentVariables:$key" "$plist" >/dev/null 2>&1 || true; fi
  done
  ae_as_user "$AE_ADMIN_USER" plutil -lint "$plist"
  print_reload "$plist"
}

as_agent() { sudo -n -u "$AE_AGENT_USER" -- "$@"; }

has_user() { (( ! AE_DRY_RUN )) && dscl . -read "/Users/$1" UniqueID >/dev/null 2>&1; }
has_group() { (( ! AE_DRY_RUN )) && dscl . -read "/Groups/$1" PrimaryGroupID >/dev/null 2>&1; }

# Lowest id in 200..499 that is free as both a UID and a GID; the IDs must stay below 500 so the
# account is hidden from the login window.
free_id() {
  if (( AE_DRY_RUN )); then printf '<free id below 500>'; return; fi
  local used candidate
  used="$( { dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; } | awk '{print $2}')"
  for candidate in $(seq 499 -1 200); do
    if ! grep -qx "$candidate" <<<"$used"; then printf '%s' "$candidate"; return; fi
  done
  ae_die "no free id below 500"
}

check_boundary() {
  local label="$1" home path failed=0 exposed=""
  home="$(admin_home)"
  ae_say "boundary check ($label): $AE_AGENT_USER must not read the admin data or home"
  if (( AE_DRY_RUN )); then
    for path in "$AE_ADMIN_DATA_ROOT" "$AE_ADMIN_DATA_ROOT/control" "$AE_ADMIN_DATA_ROOT/control/executor-link-secret" "$home"; do
      if [[ "$path" == "$home" ]]; then printf '+ sudo -u %s test -r %s (must fail)\n' "$AE_AGENT_USER" "$path"
      else printf '+ sudo -u %s test -r %s -o -x %s (must fail)\n' "$AE_AGENT_USER" "$path" "$path"; fi
    done
    return 0
  fi
  for path in "$AE_ADMIN_DATA_ROOT" "$AE_ADMIN_DATA_ROOT/control" "$AE_ADMIN_DATA_ROOT/control/executor-link-secret" "$home"; do
    [[ -e "$path" ]] || continue
    # The home only matters if it can be listed; the data root and below also if they can be traversed.
    if as_agent test -r "$path" || { [[ "$path" != "$home" ]] && as_agent test -x "$path"; }; then
      failed=1
      exposed+="  $AE_AGENT_USER can access: $(ls -ld "$path")"$'\n'
    fi
  done
  if (( failed )); then
    {
      printf 'BOUNDARY NOT ESTABLISHED: the executor account can reach admin data.\n%s' "$exposed"
      printf 'Nothing was changed on the admin side. Tighten these yourself (for example chmod 0700 on the home), then re-run.\n'
    } >&2
    AE_EXIT=70 ae_die "boundary check failed ($label); the executor service was not started"
  fi
  ae_say "boundary check ($label): ok"
}

install_code() {
  ae_resolve_source
  ae_say "executor code: $AE_SOURCE_BINARY -> $AE_CODE_DIR/voxloom (copied as $AE_ADMIN_USER, validated and hashed on the root-owned copy)"
  ae_run install -d -m 0755 -o root -g wheel "$AE_CODE_DIR"
  ae_refresh_code "$AE_SOURCE_BINARY" "$AE_CODE_DIR"
  ae_write_file "$AE_CODE_DIR/voxloom.sha256" 0644 root wheel "$AE_STAGED_SHA  voxloom"
}

uninstall() {
  ae_say "uninstalling the agent executor"
  ae_run_ignore launchctl bootout "system/$LABEL"
  ae_run rm -f "$PLIST_PATH"
  ae_run rm -rf "$AE_CODE_DIR" "$SECRET_DIR"
  if [[ -n "$AE_ADMIN_DATA_ROOT" && -n "$AE_ADMIN_USER" ]]; then ae_as_user "$AE_ADMIN_USER" rm -f -- "$AE_ADMIN_DATA_ROOT/control/executor-link-secret"; fi
  ae_run_ignore rm -rf "$AE_LINK_DIR"
  if (( AE_PURGE )); then
    if [[ -n "$AE_ADMIN_USER" ]]; then ae_run_ignore dseditgroup -o edit -d "$AE_ADMIN_USER" -t user "$AE_LINK_GROUP"; fi
    ae_run_ignore dscl . -delete "/Users/$AE_AGENT_USER"
    ae_run_ignore dscl . -delete "/Groups/$AE_LINK_GROUP"
    ae_run_ignore dscl . -delete "/Groups/$AE_AGENT_USER"
    ae_run rm -rf "$AE_EXECUTOR_ROOT"
  else
    ae_say "kept account $AE_AGENT_USER, group $AE_LINK_GROUP and $AE_EXECUTOR_ROOT (use --purge to remove them)"
  fi
  if [[ -n "$AE_ADMIN_USER" ]]; then unwire_console; fi
  ae_say "restart the admin console to drop its executor environment"
}

if (( AE_UNWIRE_CONSOLE )); then unwire_console; exit 0; fi
if (( AE_UNINSTALL )); then uninstall; exit 0; fi
if (( AE_WIRE_ONLY )); then wire_console; exit 0; fi

# 1. Hidden accounts, ids below 500.
ae_say "step 1: accounts"
if has_group "$AE_LINK_GROUP"; then
  ae_say "group $AE_LINK_GROUP exists"
else
  gid="$(free_id)"
  ae_run dscl . -create "/Groups/$AE_LINK_GROUP"
  ae_run dscl . -create "/Groups/$AE_LINK_GROUP" PrimaryGroupID "$gid"
  ae_run dscl . -create "/Groups/$AE_LINK_GROUP" RealName "VoxLoom link"
fi
if has_group "$AE_AGENT_USER"; then
  ae_say "group $AE_AGENT_USER exists"
else
  agid="$(free_id)"
  ae_run dscl . -create "/Groups/$AE_AGENT_USER"
  ae_run dscl . -create "/Groups/$AE_AGENT_USER" PrimaryGroupID "$agid"
  ae_run dscl . -create "/Groups/$AE_AGENT_USER" RealName "VoxLoom agent"
fi
if has_user "$AE_AGENT_USER"; then
  ae_say "user $AE_AGENT_USER exists"
else
  # The group is created before the user so its id is known; the user takes the same free id when possible.
  uid="$(free_id)"
  agid="$(dscl . -read "/Groups/$AE_AGENT_USER" PrimaryGroupID 2>/dev/null | awk '{print $2}' || true)"
  (( AE_DRY_RUN )) && agid='<agent group id>'
  ae_run dscl . -create "/Users/$AE_AGENT_USER"
  ae_run dscl . -create "/Users/$AE_AGENT_USER" UniqueID "$uid"
  ae_run dscl . -create "/Users/$AE_AGENT_USER" PrimaryGroupID "$agid"
  ae_run dscl . -create "/Users/$AE_AGENT_USER" UserShell /usr/bin/false
  ae_run dscl . -create "/Users/$AE_AGENT_USER" RealName "VoxLoom agent"
  ae_run dscl . -create "/Users/$AE_AGENT_USER" NFSHomeDirectory "$AE_EXECUTOR_ROOT"
  ae_run dscl . -create "/Users/$AE_AGENT_USER" IsHidden 1
fi
if (( ! AE_DRY_RUN )); then
  id -u "$AE_ADMIN_USER" >/dev/null 2>&1 || ae_die "admin user does not exist: $AE_ADMIN_USER"
  [[ -d "$AE_ADMIN_DATA_ROOT" ]] || ae_die "admin data root does not exist: $AE_ADMIN_DATA_ROOT"
fi
ae_run dseditgroup -o edit -a "$AE_ADMIN_USER" -t user "$AE_LINK_GROUP"
# launchd resolves supplementary groups from the account, so the agent joins the link group too.
ae_run dseditgroup -o edit -a "$AE_AGENT_USER" -t user "$AE_LINK_GROUP"

check_boundary preflight

# 2. Code copy.
ae_say "step 2: code copy"
install_code

# 3. Directories. /var/run is cleared at boot, so the link directory is persistent.
ae_say "step 3: directories"
ae_run install -d -m 0755 -o root -g wheel "$SUPPORT_DIR"
ae_run install -d -m 0700 -o "$AE_AGENT_USER" -g "$AE_AGENT_USER" "$AE_EXECUTOR_ROOT"
ae_run install -d -m 0750 -o "$AE_ADMIN_USER" -g "$AE_LINK_GROUP" "$AE_LINK_DIR"
# Root-owned, so the agent can read its secret file but cannot rename, replace or symlink anything in here.
ae_secure_root_dir "$SECRET_DIR" 0755
SECRET_DIR_RESET=$AE_DIR_RESET

# 4. Registration secret: the agent's copy (only it can read) and the admin's copy.
ae_say "step 4: registration secret"
AE_SECRET=""
SECRET_ROTATED=1
if (( ! AE_DRY_RUN )) && (( ! AE_ROTATE )) && (( ! SECRET_DIR_RESET )) && AE_SECRET="$(ae_read_existing_secret "$AGENT_SECRET" "$AE_AGENT_USER" 400)"; then
  SECRET_ROTATED=0
  ae_say "keeping the existing secret (use --rotate-secret to replace it)"
else
  AE_SECRET=""
  (( AE_DRY_RUN )) || AE_SECRET="$(ae_new_secret)"
fi
ae_write_secret "$AGENT_SECRET" 0400 "$AE_AGENT_USER" "$AE_AGENT_USER"
ADMIN_CONTROL="$AE_ADMIN_DATA_ROOT/control"
ADMIN_SECRET="$ADMIN_CONTROL/executor-link-secret"
# The admin's copy lives in admin-owned paths: create and write it AS the admin.
ae_admin_private_dir "$ADMIN_CONTROL"
ae_admin_write_secret "$ADMIN_SECRET" 0600
AE_SECRET=""
check_boundary final

# 5. LaunchDaemon.
ae_say "step 5: LaunchDaemon"
plist_text="$(ae_render "$HERE/$LABEL.plist" \
  "AGENT_USER=$AE_AGENT_USER" "EXECUTOR_ROOT=$AE_EXECUTOR_ROOT" "LINK_DIR=$AE_LINK_DIR" \
  "CODE_DIR=$AE_CODE_DIR" "SECRET_FILE=$AGENT_SECRET")"
ae_write_file "$PLIST_PATH" 0644 root wheel "$plist_text"
# bootout + bootstrap always restarts the daemon, so a new secret or binary is picked up.
ae_run_ignore launchctl bootout "system/$LABEL"
ae_run launchctl bootstrap system "$PLIST_PATH"
ae_run launchctl enable "system/$LABEL"

dws_lines=""
[[ -z "$AE_DWS_BINARY" ]] || dws_lines+="  VOXLOOM_DWS_BINARY=$AE_DWS_BINARY"$'\n'
[[ -z "$AE_DWS_SHA256" ]] || dws_lines+="  VOXLOOM_DWS_SHA256=$AE_DWS_SHA256"$'\n'
[[ -z "$AE_PROVIDER_SANDBOX" ]] || dws_lines+="  VOXLOOM_PERSONAL_PROVIDER_SANDBOX=$AE_PROVIDER_SANDBOX"$'\n'
if (( AE_WIRE_CONSOLE )); then
  printf '\nInstalled. Wiring the admin console (--wire-console).\n'
  wire_console
else
  cat <<EOF

Installed. Add these to the environment of the admin console (a LaunchAgent plist
EnvironmentVariables dictionary, or the shell that starts it), then restart the console:
  VOXLOOM_EXECUTOR_LINK_DIR=$AE_LINK_DIR
  VOXLOOM_EXECUTOR_LINK_GROUP=$AE_LINK_GROUP
  VOXLOOM_EXECUTOR_SECRET_FILE=$ADMIN_SECRET
${dws_lines}Or re-run with --wire-console (or --wire-console-only) to have this installer write them into
$(console_plist) as $AE_ADMIN_USER, with a backup. A console plist generated by
deploy/launchd/install.sh accepts the same variables in its environment.
EOF
fi
cat <<EOF

Group membership for $AE_ADMIN_USER takes effect in new login sessions; log out and back in, or
restart the console from a fresh session.
EOF
