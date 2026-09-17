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
# usage: deploy/launchd/install.sh [--remove|--status] [--with-knowloom]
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
for argument in "$@"; do
  case "$argument" in
    --with-knowloom) WITH_KNOWLOOM=true ;;
    --remove|--status)
      if [[ "$ACTION" != install ]]; then
        echo "choose only one of --remove or --status" >&2
        exit 64
      fi
      ACTION="${argument#--}"
      ;;
    --help)
      echo "usage: $0 [--remove|--status] [--with-knowloom]"
      exit 0
      ;;
    *) echo "usage: $0 [--remove|--status] [--with-knowloom]" >&2; exit 64 ;;
  esac
done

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
        <key>VOXLOOM_CODING_EXECUTOR</key>
        <string>$(xml_escape "$CODING_EXECUTOR")</string>
$( [[ "$WITH_KNOWLOOM" == true ]] && printf '        <key>VOXLOOM_KNOWLOOM_SUPERVISE_URL</key>\n        <string>%s</string>\n' "$(xml_escape "http://127.0.0.1:${SUPERVISE_PORT}")" )
$( [[ -n "$AERIE_BIN" ]] && printf '        <key>VOXLOOM_AERIE_BINARY</key>\n        <string>%s</string>\n' "$(xml_escape "$AERIE_BIN")" )
$( [[ -n "$QCA_ENDPOINT" ]] && printf '        <key>VOXLOOM_QCA_ENDPOINT</key>\n        <string>%s</string>\n' "$(xml_escape "$QCA_ENDPOINT")" )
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

  local serve_args=() console_args=() supervise_args=()
  while IFS= read -r line; do serve_args+=("$line"); done < <(serve_command_args)
  serve_args=(/bin/bash "$QCA_ENV_SCRIPT" "$DATA_DIR" "${serve_args[@]}")
  console_args=(/bin/bash "$QCA_ENV_SCRIPT" "$DATA_DIR" /bin/bash "$WAIT_SCRIPT" \
    "http://127.0.0.1:${WORKBENCH_PORT}/" \
    "$VOXLOOM_BIN" --data-dir "$DATA_DIR" console --port "$CONSOLE_PORT")
  if [[ -n "$CONSOLE_HOST" ]]; then
    console_args+=(--host "$CONSOLE_HOST")
  fi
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
  render_plist "$CONSOLE_LABEL" \
    "VoxLoom administration console (loopback) on port ${CONSOLE_PORT}" \
    "$LOG_DIR/console.out.log" "$LOG_DIR/console.err.log" "${console_args[@]}" \
    > "$LAUNCH_AGENTS_DIR/$CONSOLE_LABEL.plist"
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
  install) install_agents ;;
esac
