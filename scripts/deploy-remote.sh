#!/usr/bin/env bash
set -euo pipefail

REMOTE_HOST="${VOXLOOM_REMOTE_HOST:-30.21.200.104}"
REMOTE_USER="${VOXLOOM_REMOTE_USER:-flymj}"
REMOTE_DIR="${VOXLOOM_REMOTE_DIR:-/home/flymj/workspace/fly-family/voxloom}"
REMOTE_BIN="${VOXLOOM_REMOTE_BIN:-/home/flymj/bin/voxloom}"
SSH_OPTS="-o ConnectTimeout=15 -o ControlPath=none -o ServerAliveInterval=10"

info() { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }

info "target: ${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}"

info "step 1/5 — local verify (typecheck + test + compile)"
bun run typecheck
bun test
bun run compile

info "step 2/5 — push to origin"
git push origin master

info "step 3/5 — remote pull + install + compile"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$PATH"
cd "${REMOTE_DIR}"
git pull --ff-only
bun install
bun run compile
EOF

info "step 4/5 — stop services, replace binary, start services"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
systemctl --user stop voxloom-console.service voxloom.service 2>/dev/null || true
sleep 1
pkill -f "${REMOTE_BIN}" 2>/dev/null || true
sleep 1
rm -f "${REMOTE_BIN}"
cp "${REMOTE_DIR}/dist/voxloom" "${REMOTE_BIN}"
chmod +x "${REMOTE_BIN}"
systemctl --user start voxloom.service voxloom-console.service
sleep 3
systemctl --user is-active voxloom.service voxloom-console.service
EOF

info "step 5/5 — verify"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "ps aux | grep '${REMOTE_BIN}' | grep -v grep"

info "done. console: http://${REMOTE_HOST}:47821/"
