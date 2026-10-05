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
SUPPORT_DIR="/Library/Application Support/VoxLoom"
AE_AGENT_USER=voxloom-agent
AE_LINK_GROUP=voxloom-link
AE_EXECUTOR_ROOT="$SUPPORT_DIR/agent"
AE_LINK_DIR="$SUPPORT_DIR/link"
AE_CODE_DIR=/usr/local/lib/voxloom-agent
LABEL=com.voxloom.agent-executor
PLIST_PATH="/Library/LaunchDaemons/$LABEL.plist"

ae_parse_args "$@"

if (( ! AE_DRY_RUN )) && [[ "$(uname -s)" != Darwin ]]; then AE_EXIT=77 ae_die "this installer is for macOS"; fi
ae_require_root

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
  local installed_sha=""
  AE_CODE_CHANGED=0
  ae_resolve_source
  ae_say "executor code: $AE_SOURCE_BINARY (sha256 $AE_SOURCE_SHA) -> $AE_CODE_DIR/voxloom"
  ae_run install -d -m 0755 -o root -g wheel "$AE_CODE_DIR"
  if (( ! AE_DRY_RUN )) && [[ -f "$AE_CODE_DIR/voxloom" ]]; then installed_sha="$(ae_sha256 "$AE_CODE_DIR/voxloom")"; fi
  if [[ "$installed_sha" != "$AE_SOURCE_SHA" ]]; then
    AE_CODE_CHANGED=1
    ae_run install -m 0755 -o root -g wheel "$AE_SOURCE_BINARY" "$AE_CODE_DIR/voxloom.new"
    ae_run mv -f "$AE_CODE_DIR/voxloom.new" "$AE_CODE_DIR/voxloom"
  else
    ae_say "executor code already current"
  fi
  ae_write_file "$AE_CODE_DIR/voxloom.sha256" 0644 root wheel "$AE_SOURCE_SHA  voxloom"
}

uninstall() {
  ae_say "uninstalling the agent executor"
  ae_run_ignore launchctl bootout "system/$LABEL"
  ae_run rm -f "$PLIST_PATH"
  ae_run rm -rf "$AE_CODE_DIR" "$SECRET_DIR"
  if [[ -n "$AE_ADMIN_DATA_ROOT" ]]; then ae_run rm -f "$AE_ADMIN_DATA_ROOT/control/executor-link-secret"; fi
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
  ae_say "restart the admin console to drop its executor environment"
}

if (( AE_UNINSTALL )); then uninstall; exit 0; fi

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
ae_run install -d -m 0700 -o "$AE_AGENT_USER" -g "$AE_AGENT_USER" "$SECRET_DIR"

# 4. Registration secret: the agent's copy (only it can read) and the admin's copy.
ae_say "step 4: registration secret"
AE_SECRET=""
SECRET_ROTATED=1
if (( ! AE_DRY_RUN )) && [[ -s "$AGENT_SECRET" ]] && (( ! AE_ROTATE )); then
  AE_SECRET="$(tr -d '\n' <"$AGENT_SECRET")"
  SECRET_ROTATED=0
  ae_say "keeping the existing secret (use --rotate-secret to replace it)"
elif (( ! AE_DRY_RUN )); then
  AE_SECRET="$(ae_new_secret)"
fi
ae_write_secret "$AGENT_SECRET" 0400 "$AE_AGENT_USER" "$AE_AGENT_USER"
ADMIN_GROUP="$(id -gn "$AE_ADMIN_USER" 2>/dev/null || printf 'staff')"
ADMIN_CONTROL="$AE_ADMIN_DATA_ROOT/control"
ADMIN_SECRET="$ADMIN_CONTROL/executor-link-secret"
ae_run install -d -m 0700 -o "$AE_ADMIN_USER" -g "$ADMIN_GROUP" "$ADMIN_CONTROL"
ae_write_secret "$ADMIN_SECRET" 0600 "$AE_ADMIN_USER" "$ADMIN_GROUP"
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

cat <<EOF

Installed. Add these to the environment of the admin console (a LaunchAgent plist
EnvironmentVariables dictionary, or the shell that starts it), then restart the console:
  VOXLOOM_EXECUTOR_LINK_DIR=$AE_LINK_DIR
  VOXLOOM_EXECUTOR_LINK_GROUP=$AE_LINK_GROUP
  VOXLOOM_EXECUTOR_SECRET_FILE=$ADMIN_SECRET

Group membership for $AE_ADMIN_USER takes effect in new login sessions; log out and back in, or
restart the console from a fresh session.
EOF
