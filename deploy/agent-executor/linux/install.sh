#!/usr/bin/env bash
# Install (or remove) the VoxLoom agent executor on Linux/systemd.
#
#   sudo deploy/agent-executor/linux/install.sh --admin-user flymj --admin-data-root /home/flymj/.voxloom/data
#   deploy/agent-executor/linux/install.sh --dry-run --admin-user ... --admin-data-root ...
#
# See deploy/agent-executor/README.md for the trust model. Real installation changes the system
# (accounts, /etc, /usr/local, systemd); run it only after reading the dry-run output.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=../common.sh
source "$HERE/../common.sh"

AE_AGENT_USER=voxloom-agent
AE_LINK_GROUP=voxloom-link
AE_EXECUTOR_ROOT=/var/lib/voxloom-agent
AE_LINK_DIR=/run/voxloom-link
AE_CODE_DIR=/usr/local/lib/voxloom-agent
ETC_DIR=/etc/voxloom-agent
UNIT_NAME=voxloom-agent-executor.service
UNIT_PATH="/etc/systemd/system/$UNIT_NAME"
TMPFILES_PATH=/etc/tmpfiles.d/voxloom-link.conf

ae_parse_args "$@"

if (( ! AE_DRY_RUN )) && [[ "$(uname -s)" != Linux ]]; then AE_EXIT=77 ae_die "this installer is for Linux"; fi
ae_require_root

SECRET_ROOT_COPY="$ETC_DIR/link-secret"

admin_home() {
  if [[ -n "$AE_ADMIN_HOME" ]]; then printf '%s' "$AE_ADMIN_HOME"; return; fi
  local entry
  entry="$(getent passwd "$AE_ADMIN_USER" 2>/dev/null || true)"
  if [[ -n "$entry" ]]; then printf '%s' "$(printf '%s' "$entry" | cut -d: -f6)"; else printf '/home/%s' "$AE_ADMIN_USER"; fi
}

has_user() { (( ! AE_DRY_RUN )) && id -u "$1" >/dev/null 2>&1; }
has_group() { (( ! AE_DRY_RUN )) && getent group "$1" >/dev/null 2>&1; }

as_agent() {
  if command -v runuser >/dev/null 2>&1; then runuser -u "$AE_AGENT_USER" -- "$@"; else sudo -n -u "$AE_AGENT_USER" -- "$@"; fi
}

# The agent account must not be able to see the admin's data or home. Never repairs: it reports and fails.
check_boundary() {
  local label="$1" home path failed=0 exposed=""
  home="$(admin_home)"
  ae_say "boundary check ($label): $AE_AGENT_USER must not read the admin data or home"
  if (( AE_DRY_RUN )); then
    for path in "$AE_ADMIN_DATA_ROOT" "$AE_ADMIN_DATA_ROOT/control" "$AE_ADMIN_DATA_ROOT/control/executor-link-secret" "$home"; do
      if [[ "$path" == "$home" ]]; then printf '+ runuser -u %s -- test -r %s (must fail)\n' "$AE_AGENT_USER" "$path"
      else printf '+ runuser -u %s -- test -r %s -o -x %s (must fail)\n' "$AE_AGENT_USER" "$path" "$path"; fi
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
  ae_run install -d -m 0755 -o root -g root "$AE_CODE_DIR"
  ae_refresh_code "$AE_SOURCE_BINARY" "$AE_CODE_DIR"
  ae_write_file "$AE_CODE_DIR/voxloom.sha256" 0644 root root "$AE_STAGED_SHA  voxloom"
  # The deploy-time updater lives in the root-owned code dir so a sudoers rule can point at a path
  # neither the admin nor the agent can edit (never at the admin-writable checkout).
  ae_run install -m 0755 -o root -g root "$HERE/update-code.sh" "$AE_CODE_DIR/update-code.sh"
  ae_run install -m 0644 -o root -g root "$HERE/../common.sh" "$AE_CODE_DIR/common.sh"
  ae_write_file "$AE_CODE_DIR/admin-user" 0644 root root "$AE_ADMIN_USER"
}

restart_unit() { ae_run systemctl restart "$UNIT_NAME"; }

uninstall() {
  ae_say "uninstalling the agent executor"
  ae_run_ignore systemctl disable --now "$UNIT_NAME"
  ae_run rm -f "$UNIT_PATH" "$TMPFILES_PATH"
  ae_run systemctl daemon-reload
  ae_run rm -rf "$AE_CODE_DIR" "$ETC_DIR"
  # Admin-owned files are removed as the admin, so root never walks admin-controlled paths.
  if [[ -n "$AE_ADMIN_DATA_ROOT" && -n "$AE_ADMIN_USER" ]]; then ae_as_user "$AE_ADMIN_USER" rm -f -- "$AE_ADMIN_DATA_ROOT/control/executor-link-secret"; fi
  if [[ -n "$AE_ADMIN_USER" ]]; then
    ae_as_user "$AE_ADMIN_USER" rm -f -- "$(admin_home)/.config/systemd/user/voxloom-console.service.d/executor.conf"
  fi
  ae_run_ignore rmdir "$AE_LINK_DIR"
  if (( AE_PURGE )); then
    if [[ -n "$AE_ADMIN_USER" ]]; then ae_run_ignore gpasswd -d "$AE_ADMIN_USER" "$AE_LINK_GROUP"; fi
    ae_run_ignore userdel "$AE_AGENT_USER"
    ae_run_ignore groupdel "$AE_LINK_GROUP"
    ae_run_ignore groupdel "$AE_AGENT_USER"
    ae_run rm -rf "$AE_EXECUTOR_ROOT"
  else
    ae_say "kept account $AE_AGENT_USER, group $AE_LINK_GROUP and $AE_EXECUTOR_ROOT (use --purge to remove them)"
  fi
  ae_say "restart the admin console to drop its executor environment"
}

if (( AE_UNINSTALL )); then uninstall; exit 0; fi

# 1. Accounts.
ae_say "step 1: accounts"
if has_group "$AE_LINK_GROUP"; then ae_say "group $AE_LINK_GROUP exists"; else ae_run groupadd --system "$AE_LINK_GROUP"; fi
if has_group "$AE_AGENT_USER"; then ae_say "group $AE_AGENT_USER exists"; else ae_run groupadd --system "$AE_AGENT_USER"; fi
if has_user "$AE_AGENT_USER"; then
  ae_say "user $AE_AGENT_USER exists"
else
  ae_run useradd --system --gid "$AE_AGENT_USER" --home-dir "$AE_EXECUTOR_ROOT" --no-create-home --shell /usr/sbin/nologin "$AE_AGENT_USER"
fi
if (( ! AE_DRY_RUN )); then
  id -u "$AE_ADMIN_USER" >/dev/null 2>&1 || ae_die "admin user does not exist: $AE_ADMIN_USER"
  [[ -d "$AE_ADMIN_DATA_ROOT" ]] || ae_die "admin data root does not exist: $AE_ADMIN_DATA_ROOT"
  # The agent account must hold only its own group and the link group.
  extra="$(id -nG "$AE_AGENT_USER" | tr ' ' '\n' | grep -vxF -e "$AE_AGENT_USER" -e "$AE_LINK_GROUP" || true)"
  [[ -z "$extra" ]] || ae_die "$AE_AGENT_USER belongs to unexpected groups: $(printf '%s' "$extra" | tr '\n' ' ')"
fi
ae_run usermod -aG "$AE_LINK_GROUP" "$AE_ADMIN_USER"
ae_run usermod -aG "$AE_LINK_GROUP" "$AE_AGENT_USER"

check_boundary preflight

# 2. Code copy: root-owned so neither the agent nor the admin uid can replace the executor code.
ae_say "step 2: code copy"
install_code

# 3. Executor root.
ae_say "step 3: executor root"
ae_run install -d -m 0700 -o "$AE_AGENT_USER" -g "$AE_AGENT_USER" "$AE_EXECUTOR_ROOT"

# 4. Link directory (recreated at boot by tmpfiles).
ae_say "step 4: link directory"
tmpfiles_text="$(ae_render "$HERE/voxloom-link.tmpfiles.conf" "LINK_DIR=$AE_LINK_DIR" "ADMIN_USER=$AE_ADMIN_USER" "LINK_GROUP=$AE_LINK_GROUP")"
ae_write_file "$TMPFILES_PATH" 0644 root root "$tmpfiles_text"
ae_run systemd-tmpfiles --create "$TMPFILES_PATH"

# 5. Registration secret: a root copy loaded as a unit credential, and the admin's copy for the console.
ae_say "step 5: registration secret"
AE_SECRET=""
ae_run install -d -m 0700 -o root -g root "$ETC_DIR"
SECRET_ROTATED=1
if (( ! AE_DRY_RUN )) && (( ! AE_ROTATE )) && AE_SECRET="$(ae_read_existing_secret "$SECRET_ROOT_COPY" root 400)"; then
  ae_say "keeping the existing secret (use --rotate-secret to replace it)"
  SECRET_ROTATED=0
else
  AE_SECRET=""
  (( AE_DRY_RUN )) || AE_SECRET="$(ae_new_secret)"
fi
ae_write_secret "$SECRET_ROOT_COPY" 0400 root root
ADMIN_CONTROL="$AE_ADMIN_DATA_ROOT/control"
ADMIN_SECRET="$ADMIN_CONTROL/executor-link-secret"
# The admin's copy lives in admin-owned paths: create and write it AS the admin.
ae_admin_private_dir "$ADMIN_CONTROL"
ae_admin_write_secret "$ADMIN_SECRET" 0600
AE_SECRET=""
check_boundary final

# 6. System unit.
ae_say "step 6: system unit"
unit_text="$(ae_render "$HERE/voxloom-agent-executor.service" \
  "AGENT_USER=$AE_AGENT_USER" "LINK_GROUP=$AE_LINK_GROUP" "EXECUTOR_ROOT=$AE_EXECUTOR_ROOT" \
  "LINK_DIR=$AE_LINK_DIR" "CODE_DIR=$AE_CODE_DIR" "SECRET_FILE=$SECRET_ROOT_COPY")"
ae_write_file "$UNIT_PATH" 0644 root root "$unit_text"
UNIT_CHANGED=$AE_FILE_CHANGED
ae_run systemctl daemon-reload
ae_run systemctl enable --now "$UNIT_NAME"
if (( SECRET_ROTATED || UNIT_CHANGED || AE_CODE_CHANGED )); then
  # enable --now does not restart an already running service.
  restart_unit
fi

# 7. Console configuration for the admin's user unit (current production).
ae_say "step 7: console environment"
HOME_DIR="$(admin_home)"
DROPIN_DIR="$HOME_DIR/.config/systemd/user/voxloom-console.service.d"
dropin_text="[Service]
Environment=VOXLOOM_EXECUTOR_LINK_DIR=$AE_LINK_DIR
Environment=VOXLOOM_EXECUTOR_LINK_GROUP=$AE_LINK_GROUP
Environment=VOXLOOM_EXECUTOR_SECRET_FILE=$ADMIN_SECRET"
[[ -z "$AE_DWS_BINARY" ]] || dropin_text+=$'\n'"Environment=VOXLOOM_DWS_BINARY=$AE_DWS_BINARY"
[[ -z "$AE_DWS_SHA256" ]] || dropin_text+=$'\n'"Environment=VOXLOOM_DWS_SHA256=$AE_DWS_SHA256"
[[ -z "$AE_PROVIDER_SANDBOX" ]] || dropin_text+=$'\n'"Environment=VOXLOOM_PERSONAL_PROVIDER_SANDBOX=$AE_PROVIDER_SANDBOX"
ae_admin_mkdirs "$DROPIN_DIR"
ae_admin_write_file "$DROPIN_DIR/executor.conf" 0644 "$dropin_text"

cat <<EOF

Installed. Console environment (already written as the drop-in above for a user-unit console;
add the same lines to a system-unit console instead):
  VOXLOOM_EXECUTOR_LINK_DIR=$AE_LINK_DIR
  VOXLOOM_EXECUTOR_LINK_GROUP=$AE_LINK_GROUP
  VOXLOOM_EXECUTOR_SECRET_FILE=$ADMIN_SECRET

Next, as $AE_ADMIN_USER:
  The new group membership is not visible to running sessions. The console must run with the
  $AE_LINK_GROUP group, so start a new login session, or restart the user manager:
    sudo systemctl restart user@\$(id -u $AE_ADMIN_USER).service
  then:
    systemctl --user daemon-reload && systemctl --user restart voxloom-console.service
  (Restarting the user manager stops all of $AE_ADMIN_USER's user units, voxloom.service included.)
EOF
