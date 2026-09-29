#!/usr/bin/env bash
set -euo pipefail

REMOTE_HOST="${VOXLOOM_REMOTE_HOST:-30.21.200.104}"
REMOTE_USER="${VOXLOOM_REMOTE_USER:-flymj}"
REMOTE_DIR="${VOXLOOM_REMOTE_DIR:-/home/flymj/workspace/fly-family/voxloom}"
REMOTE_RUNTIME_DIR="${VOXLOOM_REMOTE_RUNTIME_DIR:-/home/flymj/workspace/fly-family/flyclaw-runtime}"
REMOTE_AERIE_DIR="${VOXLOOM_REMOTE_AERIE_DIR:-/home/flymj/workspace/fly-family/aerie}"
REMOTE_BIN="${VOXLOOM_REMOTE_BIN:-/home/flymj/bin/voxloom}"
REMOTE_AERIE_BIN="${VOXLOOM_REMOTE_AERIE_BIN:-/home/flymj/bin/aerie}"
REMOTE_DATA_DIR="${VOXLOOM_REMOTE_DATA_DIR:-/home/flymj/.voxloom/data}"
REMOTE_TMPDIR="${VOXLOOM_REMOTE_TMPDIR:-/home/flymj/tmp}"
BUN_VERSION="${VOXLOOM_BUILD_BUN_VERSION:-1.3.14}"
SSH_OPTS="-o ConnectTimeout=15 -o ControlPath=none -o ServerAliveInterval=10"

info() { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }

info "target: ${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}"

info "step 1/7 — local verify"
bun run verify

info "step 2/7 — KnowLoom contract preflight on the target"
# Per-Run knowledge scopes hard-fail every run whose captured KB set cannot be
# served, and the user only ever sees a generic "this turn did not finish"
# card. An upstream KnowLoom that ignores response_format=json (markdown
# catalog) or a missing endpoint are both deploy prerequisites, so probe them
# before anything on the target is pushed, pulled or restarted.
scp ${SSH_OPTS} scripts/knowloom-contract-probe.sh \
  "${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_TMPDIR}/knowloom-contract-probe.sh"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
chmod +x "${REMOTE_TMPDIR}/knowloom-contract-probe.sh"
"${REMOTE_TMPDIR}/knowloom-contract-probe.sh" "${REMOTE_DATA_DIR}"
EOF

info "step 3/7 — push to alibaba"
git push alibaba HEAD:master

info "step 4/7 — update exact VoxLoom and Runtime revisions and build candidate"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$PATH"
export TMPDIR="${REMOTE_TMPDIR}"
mkdir -p "\$TMPDIR"
for source_dir in "${REMOTE_RUNTIME_DIR}" "${REMOTE_AERIE_DIR}" "${REMOTE_DIR}"; do
  test -z "\$(git -C "\$source_dir" status --porcelain --untracked-files=normal)" || {
    echo "remote source checkout is dirty: \$source_dir" >&2
    exit 1
  }
  git -C "\$source_dir" pull --ff-only
done
cd "${REMOTE_AERIE_DIR}/cli-tui"
bunx bun@${BUN_VERSION} install --frozen-lockfile
cd "${REMOTE_AERIE_DIR}/cli"
bunx bun@${BUN_VERSION} install --frozen-lockfile
bunx bun@${BUN_VERSION} run install-local.ts --bin "${REMOTE_AERIE_BIN}.next"
cd "${REMOTE_DIR}"
bunx bun@${BUN_VERSION} install --frozen-lockfile
bunx bun@${BUN_VERSION} run typecheck
bunx bun@${BUN_VERSION} run compile
EOF

info "step 5/7 — stop readers, back up state, gate the candidate, and atomically restart"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$PATH"
export TMPDIR="${REMOTE_TMPDIR}"
mkdir -p "\$TMPDIR"
services_stopped=0
binary_replaced=0
aerie_replaced=0
backup_complete=0
rollback_on_failure() {
  status="\$?"
  trap - EXIT
  rm -f "${REMOTE_BIN}.next"
  rm -f "${REMOTE_AERIE_BIN}.next"
  if test "\$status" -ne 0; then
    if test "\$binary_replaced" -eq 1 || test "\$aerie_replaced" -eq 1; then
      systemctl --user stop voxloom-console.service voxloom.service || true
    fi
    if test "\$binary_replaced" -eq 1 && test -e "${REMOTE_BIN}.previous"; then
      cp -a "${REMOTE_BIN}.previous" "${REMOTE_BIN}"
    fi
    if test "\$aerie_replaced" -eq 1 && test -e "${REMOTE_AERIE_BIN}.previous"; then
      cp -a "${REMOTE_AERIE_BIN}.previous" "${REMOTE_AERIE_BIN}"
    fi
    if test "\${backup_complete:-0}" -eq 1 && test -d "\${backup_dir:-}"; then
      rm -f "${REMOTE_DATA_DIR}/registry.sqlite-wal" "${REMOTE_DATA_DIR}/registry.sqlite-shm"
      find "${REMOTE_DATA_DIR}/workspaces" -type f \( -name 'workspace.sqlite-wal' -o -name 'workspace.sqlite-shm' \) -delete 2>/dev/null || true
      for path in "\$backup_dir"/registry.sqlite "\$backup_dir"/registry.sqlite-wal "\$backup_dir"/registry.sqlite-shm; do
        test -e "\$path" || continue
        cp -a "\$path" "${REMOTE_DATA_DIR}/"
      done
      if test -d "\$backup_dir/workspaces"; then
        while IFS= read -r -d '' workspace_db; do
          relative="\${workspace_db#\$backup_dir/workspaces/}"
          target_dir="${REMOTE_DATA_DIR}/workspaces/\$(dirname "\$relative")"
          mkdir -p "\$target_dir"
          cp -a "\$workspace_db" "\$target_dir/"
        done < <(find "\$backup_dir/workspaces" -type f -name 'workspace.sqlite*' -print0)
      fi
      if test -d "\$backup_dir/users"; then
        if test -d "${REMOTE_DATA_DIR}/users"; then
          while IFS= read -r -d '' user_db; do
            relative="\${user_db#${REMOTE_DATA_DIR}/users/}"
            if test ! -e "\$backup_dir/users/\$relative"; then
              candidate_dir="\$backup_dir/candidate-only-users/\$(dirname "\$relative")"
              mkdir -p "\$candidate_dir"
              for suffix in '' '-wal' '-shm'; do
                test ! -e "\$user_db\$suffix" || mv "\$user_db\$suffix" "\$candidate_dir/"
              done
            fi
          done < <(find "${REMOTE_DATA_DIR}/users" -type f -name 'registry.sqlite' -print0)
        fi
        while IFS= read -r -d '' user_db; do
          relative="\${user_db#\$backup_dir/users/}"
          target_dir="${REMOTE_DATA_DIR}/users/\$(dirname "\$relative")"
          mkdir -p "\$target_dir"
          rm -f "\$target_dir/registry.sqlite-wal" "\$target_dir/registry.sqlite-shm"
        done < <(find "\$backup_dir/users" -type f -name 'registry.sqlite' -print0)
        while IFS= read -r -d '' user_db; do
          relative="\${user_db#\$backup_dir/users/}"
          target_dir="${REMOTE_DATA_DIR}/users/\$(dirname "\$relative")"
          cp -a "\$user_db" "\$target_dir/"
        done < <(find "\$backup_dir/users" -type f -name 'registry.sqlite*' -print0)
      fi
      if test -d "\$backup_dir/chat-sandboxes/users"; then
        # A candidate can create a new projected registry after the snapshot.
        # Keep it for inspection, but never let the older binary open v41 data.
        if test -d "${REMOTE_DATA_DIR}/chat-sandboxes/users"; then
          while IFS= read -r -d '' sandbox_db; do
            relative="\${sandbox_db#${REMOTE_DATA_DIR}/chat-sandboxes/users/}"
            if test ! -e "\$backup_dir/chat-sandboxes/users/\$relative"; then
              candidate_dir="\$backup_dir/candidate-only-chat-sandboxes/users/\$(dirname "\$relative")"
              mkdir -p "\$candidate_dir"
              for suffix in '' '-wal' '-shm'; do
                test ! -e "\$sandbox_db\$suffix" || mv "\$sandbox_db\$suffix" "\$candidate_dir/"
              done
            fi
          done < <(find "${REMOTE_DATA_DIR}/chat-sandboxes/users" -type f -name 'registry.sqlite' -print0)
        fi
        while IFS= read -r -d '' sandbox_db; do
          relative="\${sandbox_db#\$backup_dir/chat-sandboxes/users/}"
          target_dir="${REMOTE_DATA_DIR}/chat-sandboxes/users/\$(dirname "\$relative")"
          mkdir -p "\$target_dir"
          rm -f "\$target_dir/registry.sqlite-wal" "\$target_dir/registry.sqlite-shm"
        done < <(find "\$backup_dir/chat-sandboxes/users" -type f -name 'registry.sqlite' -print0)
        while IFS= read -r -d '' sandbox_db; do
          relative="\${sandbox_db#\$backup_dir/chat-sandboxes/users/}"
          target_dir="${REMOTE_DATA_DIR}/chat-sandboxes/users/\$(dirname "\$relative")"
          cp -a "\$sandbox_db" "\$target_dir/"
        done < <(find "\$backup_dir/chat-sandboxes/users" -type f -name 'registry.sqlite*' -print0)
      fi
    fi
    if test "\$services_stopped" -eq 1; then
      systemctl --user start voxloom.service voxloom-console.service || true
    fi
  fi
  exit "\$status"
}
trap rollback_on_failure EXIT
install -m 0755 "${REMOTE_DIR}/dist/voxloom" "${REMOTE_BIN}.next"
test -x "${REMOTE_AERIE_BIN}.next"
for unit in voxloom.service voxloom-console.service; do
  exec_start="\$(systemctl --user show "\$unit" -p ExecStart --value)"
  case "\$exec_start" in
    *"--data-dir ${REMOTE_DATA_DIR}"*) ;;
    *) echo "\$unit does not use the expected VoxLoom data directory" >&2; exit 1 ;;
  esac
done
test ! -e "${REMOTE_BIN}" || cp -a "${REMOTE_BIN}" "${REMOTE_BIN}.previous"
test ! -e "${REMOTE_AERIE_BIN}" || cp -a "${REMOTE_AERIE_BIN}" "${REMOTE_AERIE_BIN}.previous"
systemctl --user stop voxloom-console.service voxloom.service
services_stopped=1
test "\$(systemctl --user is-active voxloom.service || true)" != active
test "\$(systemctl --user is-active voxloom-console.service || true)" != active
registry_continuity_before="\$(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/registry-continuity.ts "${REMOTE_DATA_DIR}/registry.sqlite")"
backup_dir="${REMOTE_DATA_DIR}/backups/deploy-\$(date +%Y%m%d-%H%M%S)"
mkdir -p "\$backup_dir"
for path in "${REMOTE_DATA_DIR}"/registry.sqlite*; do
  test -e "\$path" || continue
  cp -a "\$path" "\$backup_dir/"
done
mkdir -p "\$backup_dir/workspaces"
if test -d "${REMOTE_DATA_DIR}/workspaces"; then
  while IFS= read -r -d '' workspace_db; do
    relative="\${workspace_db#${REMOTE_DATA_DIR}/workspaces/}"
    target_dir="\$backup_dir/workspaces/\$(dirname "\$relative")"
    mkdir -p "\$target_dir"
    cp -a "\$workspace_db" "\$target_dir/"
  done < <(find "${REMOTE_DATA_DIR}/workspaces" -type f -name 'workspace.sqlite*' -print0)
fi
mkdir -p "\$backup_dir/users"
if test -d "${REMOTE_DATA_DIR}/users"; then
  while IFS= read -r -d '' user_db; do
    relative="\${user_db#${REMOTE_DATA_DIR}/users/}"
    target_dir="\$backup_dir/users/\$(dirname "\$relative")"
    mkdir -p "\$target_dir"
    cp -a "\$user_db" "\$target_dir/"
  done < <(find "${REMOTE_DATA_DIR}/users" -type f -name 'registry.sqlite*' -print0)
fi
mkdir -p "\$backup_dir/chat-sandboxes/users"
if test -d "${REMOTE_DATA_DIR}/chat-sandboxes/users"; then
  while IFS= read -r -d '' sandbox_db; do
    relative="\${sandbox_db#${REMOTE_DATA_DIR}/chat-sandboxes/users/}"
    target_dir="\$backup_dir/chat-sandboxes/users/\$(dirname "\$relative")"
    mkdir -p "\$target_dir"
    cp -a "\$sandbox_db" "\$target_dir/"
  done < <(find "${REMOTE_DATA_DIR}/chat-sandboxes/users" -type f -name 'registry.sqlite*' -print0)
fi
backup_complete=1
repair_report="\$(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/coding-projection-repair.ts --data-dir "${REMOTE_DATA_DIR}" --json)"
printf '%s' "\$repair_report" | bunx bun@${BUN_VERSION} -e '
  const report = JSON.parse(await Bun.stdin.text());
  if (report.schemaVersion !== "voxloom.coding-projection-repair.v2") throw new Error("coding projection repair schema mismatch");
  if (report.matches !== true) throw new Error("coding projection repair failed");
  if (!Number.isSafeInteger(report.repairedDeliveryCount) || report.repairedDeliveryCount < 0) throw new Error("coding delivery repair evidence is invalid");
  if (!Number.isSafeInteger(report.repairedLegacyScheduleCount) || report.repairedLegacyScheduleCount < 0) throw new Error("legacy coding schedule repair evidence is invalid");
'
projection_report="\$(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/coding-projection-verify.ts --data-dir "${REMOTE_DATA_DIR}" --json)"
printf '%s' "\$projection_report" | bunx bun@${BUN_VERSION} -e '
  const report = JSON.parse(await Bun.stdin.text());
  if (report.schemaVersion !== "voxloom.coding-projection-release-gate.v1") throw new Error("coding projection gate schema mismatch");
  if (report.matches !== true) throw new Error("coding projection gate failed");
  if ((report.reports || []).some((item) => item.lag !== 0 || item.matches !== true)) throw new Error("coding projection lag or divergence remains");
  if ((report.reports || []).some((item) => item.intakeProjection?.lag !== 0 || item.intakeProjection?.matches !== true)) throw new Error("intake projection lag or divergence remains");
'
expected_runtime="\$(git -C "${REMOTE_RUNTIME_DIR}" rev-parse HEAD)"
effective_executor="\$(systemctl --user show voxloom.service -p Environment --value | tr ' ' '\n' | sed -n 's/^VOXLOOM_CODING_EXECUTOR=//p' | head -1)"
effective_executor="\${effective_executor:-runtime}"
if test "\$effective_executor" = aerie; then
  candidate_report="\$(VOXLOOM_CODING_EXECUTOR=aerie VOXLOOM_AERIE_BINARY="${REMOTE_AERIE_BIN}.next" "${REMOTE_BIN}.next" --data-dir "${REMOTE_DATA_DIR}" doctor --json || true)"
else
  candidate_report="\$(VOXLOOM_CODING_EXECUTOR="\$effective_executor" "${REMOTE_BIN}.next" --data-dir "${REMOTE_DATA_DIR}" doctor --json || true)"
fi
printf '%s' "\$candidate_report" | EXPECTED_RUNTIME="\$expected_runtime" EFFECTIVE_EXECUTOR="\$effective_executor" bunx bun@${BUN_VERSION} -e '
  const report = JSON.parse(await Bun.stdin.text());
  const coding = report.codingExecutor;
  const expected = process.env.EFFECTIVE_EXECUTOR;
  if (coding?.kind !== expected || coding?.status !== "ready") throw new Error("staged coding executor is not ready for " + expected);
  if (expected === "aerie" && !String(coding.runtimeBuildId || "").startsWith("git:" + process.env.EXPECTED_RUNTIME + ":")) throw new Error("staged Aerie Runtime revision mismatch");
  if (coding.pathFirewall !== "passed" || (coding.issues?.length ?? 0) !== 0) throw new Error("staged coding executor readiness gate failed");
  const release = report.codingProtocolRelease;
  if (release?.eventSchemaSupport !== "ready") throw new Error("candidate does not support stored coding events");
  if (release?.projection?.lag !== 0 || release?.projection?.divergenceCount !== 0) throw new Error("candidate projection gate failed");
  const intake = report.intakeRouting;
  if (intake?.eventSchemaSupport !== "ready") throw new Error("candidate does not support stored intake events");
  if (intake?.projection?.lag !== 0 || intake?.projection?.divergenceCount !== 0) throw new Error("candidate intake projection gate failed");
  if (release?.legacySenderState !== "disabled_for_protocol_v3") throw new Error("legacy coding sender is still active for protocol v3");
  if (release?.providerPresentationCapability !== "verified") throw new Error("provider presentation capability is not verified");
  if (release?.aerieContractCompatible !== true) throw new Error("Aerie result contract is incompatible");
'
mv -f "${REMOTE_BIN}.next" "${REMOTE_BIN}"
binary_replaced=1
mv -f "${REMOTE_AERIE_BIN}.next" "${REMOTE_AERIE_BIN}"
aerie_replaced=1
systemctl --user start voxloom.service voxloom-console.service
for attempt in \$(seq 1 30); do
  service_state="\$(systemctl --user is-active voxloom.service || true)"
  console_state="\$(systemctl --user is-active voxloom-console.service || true)"
  if test "\$service_state" = active && test "\$console_state" = active; then
    break
  fi
  if test "\$service_state" = failed || test "\$console_state" = failed; then
    echo "VoxLoom service startup failed" >&2
    exit 1
  fi
  sleep 1
done
systemctl --user is-active --quiet voxloom.service
systemctl --user is-active --quiet voxloom-console.service
(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/registry-continuity.ts "${REMOTE_DATA_DIR}/registry.sqlite" "\$registry_continuity_before")
services_stopped=0
trap - EXIT
EOF

info "step 6/7 — verify embedded source revisions and registry identity"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$PATH"
export TMPDIR="${REMOTE_TMPDIR}"
mkdir -p "\$TMPDIR"
expected_voxloom="\$(git -C "${REMOTE_DIR}" rev-parse HEAD)"
expected_runtime="\$(git -C "${REMOTE_RUNTIME_DIR}" rev-parse HEAD)"
doctor_status=0
set +e
report="\$("${REMOTE_BIN}" --data-dir "${REMOTE_DATA_DIR}" doctor --json)"
doctor_status="\$?"
set -e
if test "\$doctor_status" -ne 0; then
  echo "doctor reported non-release diagnostics; validating release-critical fields" >&2
fi
printf '%s' "\$report" | EXPECTED_VOXLOOM="\$expected_voxloom" EXPECTED_RUNTIME="\$expected_runtime" bunx bun@${BUN_VERSION} -e '
  const report = JSON.parse(await Bun.stdin.text());
  if (report.voxloomSourceRevision !== process.env.EXPECTED_VOXLOOM) throw new Error("VoxLoom build revision mismatch");
  if (report.runtimeSourceRevision !== process.env.EXPECTED_RUNTIME) throw new Error("Runtime build revision mismatch");
  if (report.voxloomSourceDirty || report.runtimeSourceDirty) throw new Error("deployed binary has dirty source provenance");
  const coding = report.codingExecutor;
  if (coding?.status !== "ready" || (coding.kind !== "runtime" && coding.kind !== "aerie")) throw new Error("coding executor is not ready");
  if (coding.kind === "aerie" &&
      !String(coding.runtimeBuildId || "").startsWith("git:" + process.env.EXPECTED_RUNTIME + ":")) throw new Error("Aerie Runtime revision mismatch");
  if (coding.pathFirewall !== "passed" || (coding.issues?.length ?? 0) !== 0) throw new Error("coding executor readiness gate failed");
  const release = report.codingProtocolRelease;
  if (release?.eventSchemaSupport !== "ready") throw new Error("coding event schema gate failed");
  if (release?.projection?.lag !== 0 || release?.projection?.divergenceCount !== 0) throw new Error("coding projection gate failed");
  const intake = report.intakeRouting;
  if (intake?.eventSchemaSupport !== "ready") throw new Error("intake event schema gate failed");
  if (intake?.projection?.lag !== 0 || intake?.projection?.divergenceCount !== 0) throw new Error("intake projection gate failed");
  if (release?.legacySenderState !== "disabled_for_protocol_v3") throw new Error("legacy protocol-v3 sender gate failed");
  if (release?.providerPresentationCapability !== "verified") throw new Error("provider presentation gate failed");
  if (release?.aerieContractCompatible !== true) throw new Error("Aerie contract gate failed");
'
registry_identity=""
for unit in voxloom.service voxloom-console.service; do
  current=""
  for attempt in \$(seq 1 30); do
    pid="\$(systemctl --user show "\$unit" -p MainPID --value)"
    for fd in /proc/"\$pid"/fd/*; do
      target="\$(readlink "\$fd" 2>/dev/null || true)"
      case "\$target" in
        *registry.sqlite) current="\$(stat -Lc '%d:%i' "\$fd")"; break ;;
      esac
    done
    test -z "\$current" || break
    sleep 1
  done
  test -n "\$current" || { echo "\$unit has no open registry" >&2; exit 1; }
  if test -z "\$registry_identity"; then registry_identity="\$current"; fi
  test "\$current" = "\$registry_identity" || {
    echo "VoxLoom service and console opened different registry identities" >&2
    exit 1
  }
done
disk_identity="\$(stat -Lc '%d:%i' "${REMOTE_DATA_DIR}/registry.sqlite")"
test "\$disk_identity" = "\$registry_identity"
EOF

info "step 7/7 — process health"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "systemctl --user --no-pager --full status voxloom.service voxloom-console.service | sed -n '1,32p'"

info "done. console: http://${REMOTE_HOST}:47821/"
