#!/usr/bin/env bash
# Install or remove the per-user launchd agents on macOS:
#
#   com.voxloom.serve         voxloom serve   (DingTalk/Feishu loops + local workbench)
#   com.voxloom.console       voxloom console (loopback administration console)
#   com.knowloom.supervise    optional: --with-knowloom (per-account MCP sibling)
#
# The workbench is not a separate process: it is the local Channel that
# `serve` auto-creates and listens with, so starting the serve agent starts the
# workbench. KnowLoom is never started by VoxLoom; the supervise agent is a
# sibling that VoxLoom calls as a client.
#
# usage: deploy/launchd/install.sh [--remove|--status|--print-plists] [--with-knowloom] [--reset-console-env]
# --print-plists renders the serve and console plists on stdout and installs nothing.
# The default manages only VoxLoom. Pass --with-knowloom when installing,
# inspecting, or removing the managed KnowLoom supervisor as well.
#
# Environment overrides (defaults shown):
#   VOXLOOM_BIN            <repo>/dist/voxloom
#   VOXLOOM_DATA_DIR       $HOME/.voxloom
#   VOXLOOM_LOG_DIR        $HOME/Library/Logs/voxloom
#   VOXLOOM_WORKBENCH_PORT 47823
#   VOXLOOM_WORKBENCH_HOST (empty = loopback default; 0.0.0.0 for a trusted LAN)
#   VOXLOOM_CONSOLE_PORT   47821
#   VOXLOOM_CONSOLE_HOST   (empty = loopback default)
#   VOXLOOM_AERIE_BINARY   (auto-detected from PATH when possible)
#   VOXLOOM_CODING_EXECUTOR aerie (or "runtime" for the in-process Runtime)
#   VOXLOOM_QCA_ENDPOINT   (empty = QCA stays unused; usually already exported by
#                          the shell profile, so run this from an interactive shell)
#   Single-user trial (all optional; written to the CONSOLE agent only, paths/hash/mode, never secrets):
#   VOXLOOM_EXECUTOR_MODE         local for current-user self-use, isolated otherwise
#   VOXLOOM_EXECUTOR_LINK_GROUP_GID numeric gid (current gid for local mode)
#   VOXLOOM_EXECUTOR_LINK_DIR     absolute path of the executor link directory
#   VOXLOOM_EXECUTOR_LINK_GROUP   link group name (for example voxloom-link)
#   VOXLOOM_EXECUTOR_SECRET_FILE  absolute PATH of the 0600 secret file (the secret stays in the file)
#   VOXLOOM_EXECUTOR_CODE_DIR     only for a non-default executor code dir
#   VOXLOOM_A1_BINARY / VOXLOOM_A1_SHA256  pinned native a1 CLI
#   VOXLOOM_GH_BINARY / VOXLOOM_GH_SHA256  pinned native GitHub CLI
#   VOXLOOM_DWS_BINARY            absolute path of the pinned dws binary
#   VOXLOOM_DWS_SHA256            accepted for compatibility only; readiness no longer reads it
#   VOXLOOM_PERSONAL_PROVIDER_SANDBOX  empty or "required"
#   VOXLOOM_PERSONAL_REHEARSAL    empty or exactly "1" (rehearsal mode: sample data, no DWS, no credentials)
#   Re-running over an existing console plist KEEPS these managed keys: any of them the environment does not supply
#   (an empty-but-set variable counts as supplied, and clears the key; for example VOXLOOM_PERSONAL_REHEARSAL= turns
#   rehearsal off) is read back from the existing plist with plutil. Any other key in the existing console plist's
#   EnvironmentVariables that the rendering would not write is listed in a warning. --reset-console-env drops the
#   managed keys and every such key deliberately (the warning then lists what was dropped). With no variable set and
#   no existing console plist the rendering is unchanged.
#   KNOWLOOM_BIN           (with --with-knowloom: detect `knowloom` on PATH)
#   KNOWLOOM_SUPERVISE_PORT 8110 (with --with-knowloom only)
#
# VOXLOOM_CODING_EXECUTOR=aerie makes serve refuse to start unless the installed
# Aerie CLI passes its strict readiness probe, and that probe becomes mandatory
# as soon as any enabled Agent carries the "coding" capability pack. Use
# "runtime" when the installed CLI does not speak the contract this VoxLoom
# expects. Remote (qca) delegation is independent of this setting either way.
#
# There is deliberately no VOXLOOM_QCA_PAT override. The plists are mode 644, so
# the token is read at exec time from the mode 600 $VOXLOOM_DATA_DIR/qca-pat by
# load-qca-env.sh instead of being baked into anything world-readable.

set -euo pipefail

WITH_KNOWLOOM=false
ACTION=install
USAGE_LINE="usage: $0 [--remove|--status|--print-plists] [--with-knowloom] [--reset-console-env]"
RESET_CONSOLE_ENV=false
for argument in "$@"; do
  case "$argument" in
    --with-knowloom) WITH_KNOWLOOM=true ;;
    --reset-console-env) RESET_CONSOLE_ENV=true ;;
    --remove|--status|--print-plists)
      if [[ "$ACTION" != install ]]; then
        echo "choose only one of --remove, --status or --print-plists" >&2
        exit 64
      fi
      ACTION="${argument#--}"
      ;;
    --help)
      echo "$USAGE_LINE"
      exit 0
      ;;
    *) echo "$USAGE_LINE" >&2; exit 64 ;;
  esac
done
if [[ "$ACTION" == print-plists && "$WITH_KNOWLOOM" == true ]]; then
  echo "--print-plists does not support --with-knowloom" >&2
  exit 64
fi

if [[ "$RESET_CONSOLE_ENV" == true && "$ACTION" != install && "$ACTION" != print-plists ]]; then
  echo "--reset-console-env only applies to an install or --print-plists" >&2
  exit 64
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VOXLOOM_BIN="${VOXLOOM_BIN:-$REPO_ROOT/dist/voxloom}"
DATA_DIR="${VOXLOOM_DATA_DIR:-$HOME/.voxloom}"
LOG_DIR="${VOXLOOM_LOG_DIR:-$HOME/Library/Logs/voxloom}"
WORKBENCH_PORT="${VOXLOOM_WORKBENCH_PORT:-47823}"
WORKBENCH_HOST="${VOXLOOM_WORKBENCH_HOST:-}"
CONSOLE_PORT="${VOXLOOM_CONSOLE_PORT:-47821}"
CONSOLE_HOST="${VOXLOOM_CONSOLE_HOST:-}"
AGENT_PATH="${VOXLOOM_AGENT_PATH:-$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
AERIE_BIN="${VOXLOOM_AERIE_BINARY:-}"
CODING_EXECUTOR="${VOXLOOM_CODING_EXECUTOR:-aerie}"
QCA_ENDPOINT="${VOXLOOM_QCA_ENDPOINT:-}"
KNOWLOOM_BIN="${KNOWLOOM_BIN:-}"
SUPERVISE_PORT="${KNOWLOOM_SUPERVISE_PORT:-8110}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DOMAIN="gui/$(id -u)"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
SERVE_LABEL="com.voxloom.serve"
CONSOLE_LABEL="com.voxloom.console"
SUPERVISE_LABEL="com.knowloom.supervise"
WAIT_SCRIPT="$SCRIPT_DIR/wait-then-exec.sh"
QCA_ENV_SCRIPT="$SCRIPT_DIR/load-qca-env.sh"
KNOWLOOM_ENV_SCRIPT="$SCRIPT_DIR/load-knowloom-env.sh"

if [[ -z "$AERIE_BIN" ]]; then
  AERIE_BIN="$(PATH="$AGENT_PATH:$PATH" command -v aerie 2>/dev/null || true)"
fi

# resolvePaths rejects any other value, and these agents are KeepAlive-supervised,
# so a typo baked into a plist crash-loops every ThrottleInterval instead of
# failing here once.
if [[ "$CODING_EXECUTOR" != "aerie" && "$CODING_EXECUTOR" != "runtime" ]]; then
  echo "VOXLOOM_CODING_EXECUTOR must be aerie or runtime, got: $CODING_EXECUTOR" >&2
  exit 64
fi

# Optional single-user-trial variables for the console agent. Only paths, a group name, a hash and a mode
# are accepted; the character sets exclude anything that could break the plist or smuggle a secret value.
A1_BINARY="${VOXLOOM_A1_BINARY:-}"
A1_SHA256="${VOXLOOM_A1_SHA256:-}"
GH_BINARY="${VOXLOOM_GH_BINARY:-}"
GH_SHA256="${VOXLOOM_GH_SHA256:-}"
EXECUTOR_MODE="${VOXLOOM_EXECUTOR_MODE:-}"
EXECUTOR_LINK_GROUP_GID="${VOXLOOM_EXECUTOR_LINK_GROUP_GID:-}"
EXECUTOR_LINK_DIR="${VOXLOOM_EXECUTOR_LINK_DIR:-}"
EXECUTOR_LINK_GROUP="${VOXLOOM_EXECUTOR_LINK_GROUP:-}"
EXECUTOR_SECRET_FILE="${VOXLOOM_EXECUTOR_SECRET_FILE:-}"
EXECUTOR_CODE_DIR="${VOXLOOM_EXECUTOR_CODE_DIR:-}"
DWS_BINARY="${VOXLOOM_DWS_BINARY:-}"
DWS_SHA256="${VOXLOOM_DWS_SHA256:-}"
PROVIDER_SANDBOX="${VOXLOOM_PERSONAL_PROVIDER_SANDBOX:-}"
REHEARSAL="${VOXLOOM_PERSONAL_REHEARSAL:-}"
CONSOLE_PLIST="$LAUNCH_AGENTS_DIR/$CONSOLE_LABEL.plist"

# The environment variable name of every console key this installer manages, and the global that holds its value.
MANAGED_CONSOLE_KEYS=(VOXLOOM_A1_BINARY VOXLOOM_A1_SHA256 VOXLOOM_GH_BINARY VOXLOOM_GH_SHA256 VOXLOOM_EXECUTOR_MODE VOXLOOM_EXECUTOR_LINK_GROUP_GID VOXLOOM_EXECUTOR_LINK_DIR VOXLOOM_EXECUTOR_LINK_GROUP VOXLOOM_EXECUTOR_SECRET_FILE VOXLOOM_EXECUTOR_CODE_DIR
  VOXLOOM_DWS_BINARY VOXLOOM_DWS_SHA256 VOXLOOM_PERSONAL_PROVIDER_SANDBOX VOXLOOM_PERSONAL_REHEARSAL)
managed_global() {
  case "$1" in
    VOXLOOM_A1_BINARY) echo A1_BINARY ;;
    VOXLOOM_A1_SHA256) echo A1_SHA256 ;;
    VOXLOOM_GH_BINARY) echo GH_BINARY ;;
    VOXLOOM_GH_SHA256) echo GH_SHA256 ;;
    VOXLOOM_EXECUTOR_MODE) echo EXECUTOR_MODE ;;
    VOXLOOM_EXECUTOR_LINK_GROUP_GID) echo EXECUTOR_LINK_GROUP_GID ;;
    VOXLOOM_EXECUTOR_LINK_DIR) echo EXECUTOR_LINK_DIR ;;
    VOXLOOM_EXECUTOR_LINK_GROUP) echo EXECUTOR_LINK_GROUP ;;
    VOXLOOM_EXECUTOR_SECRET_FILE) echo EXECUTOR_SECRET_FILE ;;
    VOXLOOM_EXECUTOR_CODE_DIR) echo EXECUTOR_CODE_DIR ;;
    VOXLOOM_DWS_BINARY) echo DWS_BINARY ;;
    VOXLOOM_DWS_SHA256) echo DWS_SHA256 ;;
    VOXLOOM_PERSONAL_PROVIDER_SANDBOX) echo PROVIDER_SANDBOX ;;
    VOXLOOM_PERSONAL_REHEARSAL) echo REHEARSAL ;;
  esac
}

# Keys the existing console plist holds; the managed ones the environment does not supply are carried over
# (unless --reset-console-env). Reads go through plutil only, so nothing is ever written here.
plist_env_value() { plutil -extract "EnvironmentVariables.$1" raw -o - "$CONSOLE_PLIST" 2>/dev/null || true; }
inherit_console_env() {
  [[ "$RESET_CONSOLE_ENV" == false && -f "$CONSOLE_PLIST" ]] || return 0
  local key global value kept=()
  for key in "${MANAGED_CONSOLE_KEYS[@]}"; do
    [[ -z "${!key+x}" ]] || continue # the environment supplies it (an empty value clears it)
    global="$(managed_global "$key")"
    value="$(plist_env_value "$key")"
    [[ -n "$value" ]] || continue
    printf -v "$global" '%s' "$value"
    kept+=("$key")
  done
  if (( ${#kept[@]} )); then echo "keeping from the existing console plist: ${kept[*]}" >&2; fi
}
# Lists every key of the existing console plist that this rendering will not write.
warn_dropped_console_keys() {
  [[ -f "$CONSOLE_PLIST" ]] || return 0
  local json key global dropped=()
  json="$(plutil -extract EnvironmentVariables json -o - "$CONSOLE_PLIST" 2>/dev/null || true)"
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    case "$key" in
      PATH|HOME|VOXLOOM_CODING_EXECUTOR|VOXLOOM_LAUNCHD_STDOUT|VOXLOOM_LAUNCHD_STDERR) continue ;;
      VOXLOOM_KNOWLOOM_SUPERVISE_URL) [[ "$WITH_KNOWLOOM" == true ]] && continue ;;
      VOXLOOM_AERIE_BINARY) [[ -n "$AERIE_BIN" ]] && continue ;;
      VOXLOOM_QCA_ENDPOINT) [[ -n "$QCA_ENDPOINT" ]] && continue ;;
      *)
        global="$(managed_global "$key")"
        if [[ -n "$global" && -n "${!global}" ]]; then continue; fi
        ;;
    esac
    dropped+=("$key")
  done < <(printf '%s' "$json" | grep -oE '[{,][[:space:]]*"[A-Za-z_][A-Za-z0-9_]*"[[:space:]]*:' | sed -E 's/^[{,][[:space:]]*"//; s/".*$//' || true)
  (( ${#dropped[@]} )) || return 0
  if [[ "$RESET_CONSOLE_ENV" == true ]]; then
    echo "--reset-console-env: dropping from the console plist: ${dropped[*]}" >&2
  else
    echo "warning: re-rendering the console plist would drop these existing keys: ${dropped[*]}" >&2
    echo "         set them in the environment to keep them, or pass --reset-console-env to drop them deliberately" >&2
  fi
}

validate_console_env() {
  local name value
  for name in VOXLOOM_A1_BINARY VOXLOOM_GH_BINARY VOXLOOM_EXECUTOR_LINK_DIR VOXLOOM_EXECUTOR_SECRET_FILE VOXLOOM_EXECUTOR_CODE_DIR VOXLOOM_DWS_BINARY; do
    value="${!name:-}"
    [[ -z "$value" ]] && continue
    if [[ ! "$value" =~ ^/[A-Za-z0-9._/+\ -]*$ || "$value" == *..* || "$value" == */ ]]; then
      echo "$name must be an absolute path without '..' or unusual characters, got: $value" >&2
      exit 64
    fi
  done
  if [[ -n "$EXECUTOR_MODE" && "$EXECUTOR_MODE" != local && "$EXECUTOR_MODE" != isolated ]]; then
    echo "VOXLOOM_EXECUTOR_MODE must be local or isolated" >&2
    exit 64
  fi
  if [[ -n "$EXECUTOR_LINK_GROUP_GID" && ! "$EXECUTOR_LINK_GROUP_GID" =~ ^[0-9]+$ ]]; then
    echo "VOXLOOM_EXECUTOR_LINK_GROUP_GID must be numeric" >&2
    exit 64
  fi
  if [[ -n "$EXECUTOR_LINK_GROUP" && ! "$EXECUTOR_LINK_GROUP" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
    echo "VOXLOOM_EXECUTOR_LINK_GROUP must be a group name like voxloom-link, got: $EXECUTOR_LINK_GROUP" >&2
    exit 64
  fi
  for value in "$A1_SHA256" "$GH_SHA256"; do
    if [[ -n "$value" && ! "$value" =~ ^[0-9a-f]{64}$ ]]; then
      echo "Native CLI SHA256 must be 64 lowercase hex characters" >&2
      exit 64
    fi
  done
  # VOXLOOM_DWS_SHA256 is carried through untouched: nothing gates DWS readiness on it any more.
  if [[ -n "$PROVIDER_SANDBOX" && "$PROVIDER_SANDBOX" != required ]]; then
    echo "VOXLOOM_PERSONAL_PROVIDER_SANDBOX must be empty or 'required', got: $PROVIDER_SANDBOX" >&2
    exit 64
  fi
  if [[ -n "$REHEARSAL" && "$REHEARSAL" != 1 ]]; then
    echo "VOXLOOM_PERSONAL_REHEARSAL must be empty or exactly '1', got: $REHEARSAL" >&2
    exit 64
  fi
}
prepare_console_env() { inherit_console_env; validate_console_env; warn_dropped_console_keys; }

# Set to "true" only while rendering the console plist.
RENDER_CONSOLE_ENV=false
console_env_xml() {
  [[ "$RENDER_CONSOLE_ENV" == true ]] || return 0
  local pair name value
  for pair in "VOXLOOM_A1_BINARY=$A1_BINARY" "VOXLOOM_A1_SHA256=$A1_SHA256" "VOXLOOM_GH_BINARY=$GH_BINARY" "VOXLOOM_GH_SHA256=$GH_SHA256" \
              "VOXLOOM_EXECUTOR_MODE=$EXECUTOR_MODE" "VOXLOOM_EXECUTOR_LINK_GROUP_GID=$EXECUTOR_LINK_GROUP_GID" \
              "VOXLOOM_EXECUTOR_LINK_DIR=$EXECUTOR_LINK_DIR" "VOXLOOM_EXECUTOR_LINK_GROUP=$EXECUTOR_LINK_GROUP" \
              "VOXLOOM_EXECUTOR_SECRET_FILE=$EXECUTOR_SECRET_FILE" "VOXLOOM_EXECUTOR_CODE_DIR=$EXECUTOR_CODE_DIR" \
              "VOXLOOM_DWS_BINARY=$DWS_BINARY" "VOXLOOM_DWS_SHA256=$DWS_SHA256" \
              "VOXLOOM_PERSONAL_PROVIDER_SANDBOX=$PROVIDER_SANDBOX" "VOXLOOM_PERSONAL_REHEARSAL=$REHEARSAL"; do
    name="${pair%%=*}"
    value="${pair#*=}"
    [[ -n "$value" ]] || continue
    printf '        <key>%s</key>\n        <string>%s</string>\n' "$name" "$(xml_escape "$value")"
  done
}

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  printf '%s' "$value"
}

xml_strings() {
  local item
  for item in "$@"; do
    printf '        <string>%s</string>\n' "$(xml_escape "$item")"
  done
}

render_plist() {
  local label="$1"
  local blurb="$2"
  local out_path="$3"
  local err_path="$4"
  shift 4
  local args=("$@")

  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${label}</string>
    <key>Comment</key>
    <string>${blurb}</string>
    <key>ProgramArguments</key>
    <array>
$(xml_strings "${args[@]}")
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>$(xml_escape "$AGENT_PATH")</string>
        <key>HOME</key>
        <string>$(xml_escape "$HOME")</string>
        <key>VOXLOOM_LAUNCHD_STDOUT</key>
        <string>$(xml_escape "$out_path")</string>
        <key>VOXLOOM_LAUNCHD_STDERR</key>
        <string>$(xml_escape "$err_path")</string>
        <key>VOXLOOM_CODING_EXECUTOR</key>
        <string>$(xml_escape "$CODING_EXECUTOR")</string>
$( [[ "$WITH_KNOWLOOM" == true ]] && printf '        <key>VOXLOOM_KNOWLOOM_SUPERVISE_URL</key>\n        <string>%s</string>\n' "$(xml_escape "http://127.0.0.1:${SUPERVISE_PORT}")" )
$( [[ -n "$AERIE_BIN" ]] && printf '        <key>VOXLOOM_AERIE_BINARY</key>\n        <string>%s</string>\n' "$(xml_escape "$AERIE_BIN")" )
$( [[ -n "$QCA_ENDPOINT" ]] && printf '        <key>VOXLOOM_QCA_ENDPOINT</key>\n        <string>%s</string>\n' "$(xml_escape "$QCA_ENDPOINT")"; console_env_xml )
    </dict>
    <key>WorkingDirectory</key>
    <string>$(xml_escape "$HOME")</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ExitTimeOut</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>$(xml_escape "$out_path")</string>
    <key>StandardErrorPath</key>
    <string>$(xml_escape "$err_path")</string>
</dict>
</plist>
PLIST
}

serve_command_args() {
  local args=("$VOXLOOM_BIN" --data-dir "$DATA_DIR" serve --workbench-port "$WORKBENCH_PORT")
  if [[ -n "$WORKBENCH_HOST" ]]; then
    args+=(--workbench-host "$WORKBENCH_HOST")
  fi
  printf '%s\n' "${args[@]}"
}

# Sets serve_args and console_args (globals) for the VoxLoom agents.
build_base_args() {
  serve_args=()
  console_args=()
  while IFS= read -r line; do serve_args+=("$line"); done < <(serve_command_args)
  serve_args=(/bin/bash "$QCA_ENV_SCRIPT" "$DATA_DIR" "${serve_args[@]}")
  console_args=(/bin/bash "$QCA_ENV_SCRIPT" "$DATA_DIR" /bin/bash "$WAIT_SCRIPT" \
    "http://127.0.0.1:${WORKBENCH_PORT}/" \
    "$VOXLOOM_BIN" --data-dir "$DATA_DIR" console --port "$CONSOLE_PORT")
  if [[ -n "$CONSOLE_HOST" ]]; then
    console_args+=(--host "$CONSOLE_HOST")
  fi
}

render_console_plist() {
  RENDER_CONSOLE_ENV=true
  render_plist "$CONSOLE_LABEL" \
    "VoxLoom administration console (loopback) on port ${CONSOLE_PORT}" \
    "$LOG_DIR/console.out.log" "$LOG_DIR/console.err.log" "${console_args[@]}"
  RENDER_CONSOLE_ENV=false
}

print_plists() {
  build_base_args
  echo "<!-- $SERVE_LABEL.plist -->"
  render_plist "$SERVE_LABEL" \
    "VoxLoom message service: channel loops plus the local workbench on port ${WORKBENCH_PORT}" \
    "$LOG_DIR/serve.out.log" "$LOG_DIR/serve.err.log" "${serve_args[@]}"
  echo "<!-- $CONSOLE_LABEL.plist -->"
  render_console_plist
}

install_agents() {
  if [[ ! -x "$VOXLOOM_BIN" ]]; then
    echo "VoxLoom binary is missing or not executable: $VOXLOOM_BIN" >&2
    echo "run 'bun run compile' first" >&2
    exit 1
  fi
  if [[ "$WITH_KNOWLOOM" == true ]]; then
    if [[ ! "$SUPERVISE_PORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$SUPERVISE_PORT < 1 || 10#$SUPERVISE_PORT > 65535 )); then
      echo "KNOWLOOM_SUPERVISE_PORT must be an integer from 1 to 65535" >&2
      exit 64
    fi
    SUPERVISE_PORT="$((10#$SUPERVISE_PORT))"
    if [[ -z "$KNOWLOOM_BIN" ]]; then
      KNOWLOOM_BIN="$(PATH="$AGENT_PATH:$PATH" command -v knowloom 2>/dev/null || true)"
    fi
    if [[ -z "$KNOWLOOM_BIN" || ! -x "$KNOWLOOM_BIN" ]]; then
      echo "knowloom is missing or not executable. Set KNOWLOOM_BIN or install knowloom on PATH." >&2
      exit 1
    fi
    # launchd starts from HOME, which may differ from the installer cwd.
    KNOWLOOM_BIN="$(cd "$(dirname "$KNOWLOOM_BIN")" && pwd)/$(basename "$KNOWLOOM_BIN")"
    local supervise_help
    if ! supervise_help="$("$KNOWLOOM_BIN" supervise --help 2>/dev/null)" ||
       [[ "$supervise_help" != *--voxloom-data-dir* ]]; then
      echo "KNOWLOOM_BIN must support 'supervise --voxloom-data-dir'" >&2
      exit 1
    fi
    AGENT_PATH="$(dirname "$KNOWLOOM_BIN"):$AGENT_PATH"
  fi
  mkdir -p "$DATA_DIR" "$LOG_DIR" "$LAUNCH_AGENTS_DIR"
  chmod 700 "$LOG_DIR"
  touch "$LOG_DIR/serve.out.log" "$LOG_DIR/serve.err.log" \
        "$LOG_DIR/console.out.log" "$LOG_DIR/console.err.log"
  if [[ "$WITH_KNOWLOOM" == true ]]; then
    touch "$LOG_DIR/supervise.out.log" "$LOG_DIR/supervise.err.log"
  fi
  chmod 600 "$LOG_DIR"/*.log
  chmod 700 "$WAIT_SCRIPT" "$QCA_ENV_SCRIPT" "$KNOWLOOM_ENV_SCRIPT"
  if [[ -f "$SCRIPT_DIR/voxloom-dev.sh" ]]; then
    chmod 700 "$SCRIPT_DIR/voxloom-dev.sh"
  fi

  if [[ "$WITH_KNOWLOOM" == true ]]; then
    local token_file="$DATA_DIR/knowloom-supervise-token"
    if [[ -L "$token_file" || ( -e "$token_file" && ! -f "$token_file" ) ]]; then
      echo "KnowLoom supervise token must be a regular file, not a symlink" >&2
      exit 1
    fi
    if [[ ! -f "$token_file" ]]; then
      # Exclusive creation with private permissions from the first byte;
      # openssl is supplied by macOS and does not require Python.
      (umask 077; set -o noclobber; openssl rand -hex 32 > "$token_file")
    fi
    chmod 600 "$token_file"
    /bin/bash "$KNOWLOOM_ENV_SCRIPT" "$DATA_DIR" /usr/bin/true
  fi

  local supervise_args=()
  build_base_args
  if [[ "$WITH_KNOWLOOM" == true ]]; then
    serve_args=(/bin/bash "$KNOWLOOM_ENV_SCRIPT" "$DATA_DIR" "${serve_args[@]}")
    console_args=(/bin/bash "$KNOWLOOM_ENV_SCRIPT" "$DATA_DIR" "${console_args[@]}")
    supervise_args=(/bin/bash "$KNOWLOOM_ENV_SCRIPT" "$DATA_DIR" \
      "$KNOWLOOM_BIN" supervise --voxloom-data-dir "$DATA_DIR" --host 127.0.0.1 --port "$SUPERVISE_PORT")
  fi

  render_plist "$SERVE_LABEL" \
    "VoxLoom message service: channel loops plus the local workbench on port ${WORKBENCH_PORT}" \
    "$LOG_DIR/serve.out.log" "$LOG_DIR/serve.err.log" "${serve_args[@]}" \
    > "$LAUNCH_AGENTS_DIR/$SERVE_LABEL.plist"
  render_console_plist > "$LAUNCH_AGENTS_DIR/$CONSOLE_LABEL.plist"
  local labels=("$SERVE_LABEL" "$CONSOLE_LABEL")
  if [[ "$WITH_KNOWLOOM" == true ]]; then
    render_plist "$SUPERVISE_LABEL" \
      "KnowLoom per-account MCP supervisor on port ${SUPERVISE_PORT}" \
      "$LOG_DIR/supervise.out.log" "$LOG_DIR/supervise.err.log" "${supervise_args[@]}" \
      > "$LAUNCH_AGENTS_DIR/$SUPERVISE_LABEL.plist"
    labels=("$SUPERVISE_LABEL" "${labels[@]}")
  fi

  local label plist
  for label in "${labels[@]}"; do
    plist="$LAUNCH_AGENTS_DIR/$label.plist"
    chmod 644 "$plist"
    plutil -lint "$plist" >/dev/null
    launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$plist"
    launchctl kickstart -k "$DOMAIN/$label" || true
    echo "installed $label"
  done

  echo
  echo "logs: $LOG_DIR"
  echo "open URLs (each contains a token; do not share them):"
  echo "  workbench: grep -h '^VoxLoom workbench:' '$LOG_DIR/serve.out.log' | tail -1"
  echo "  console:   grep -h '^VoxLoom console:'    '$LOG_DIR/console.out.log' | tail -1"
}

remove_agents() {
  local label
  local labels=("$CONSOLE_LABEL" "$SERVE_LABEL")
  if [[ "$WITH_KNOWLOOM" == true ]]; then labels+=("$SUPERVISE_LABEL"); fi
  for label in "${labels[@]}"; do
    launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
    rm -f "$LAUNCH_AGENTS_DIR/$label.plist"
    echo "removed $label"
  done
}

show_status() {
  local label
  local labels=("$SERVE_LABEL" "$CONSOLE_LABEL")
  if [[ "$WITH_KNOWLOOM" == true ]]; then labels+=("$SUPERVISE_LABEL"); fi
  for label in "${labels[@]}"; do
    echo "== $label"
    launchctl print "$DOMAIN/$label" 2>&1 | grep -E "state =|pid =|last exit code|program =" || true
  done
  echo "== listeners"
  lsof -nP -iTCP:"$WORKBENCH_PORT" -sTCP:LISTEN 2>/dev/null || echo "workbench port $WORKBENCH_PORT: not listening"
  lsof -nP -iTCP:"$CONSOLE_PORT" -sTCP:LISTEN 2>/dev/null || echo "console port $CONSOLE_PORT: not listening"
  if [[ "$WITH_KNOWLOOM" == true ]]; then
    lsof -nP -iTCP:"$SUPERVISE_PORT" -sTCP:LISTEN 2>/dev/null || echo "supervise port $SUPERVISE_PORT: not listening"
  fi
}

case "$ACTION" in
  remove) remove_agents ;;
  status) show_status ;;
  print-plists) prepare_console_env; print_plists ;;
  install) prepare_console_env; install_agents ;;
esac
