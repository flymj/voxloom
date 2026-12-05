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
REMOTE_BACKUP_ROOT="${VOXLOOM_REMOTE_BACKUP_ROOT:-${REMOTE_DATA_DIR}/backups}"
REMOTE_TMPDIR="${VOXLOOM_REMOTE_TMPDIR:-/home/flymj/tmp}"
manifest_path="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/package.json"
default_bun_version="$(bun -e 'const pin = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).packageManager; if (typeof pin !== "string" || !/^bun@[0-9]+\.[0-9]+\.[0-9]+$/.test(pin)) throw new Error("VoxLoom packageManager must pin an exact Bun version"); process.stdout.write(pin.slice(4));' "$manifest_path")"
BUN_VERSION="${VOXLOOM_BUILD_BUN_VERSION:-$default_bun_version}"
# Use an independent clean checkout through VOXLOOM_REMOTE_AERIE_DIR when the
# operator checkout has untracked work. Never clean/reset that checkout.
PIN_AERIE="${VOXLOOM_DEPLOY_AERIE_REVISION:-a8499874f8340c30ed5b84f5e662b5625a0b1edc}"
REQUIRED_RUNTIME="${VOXLOOM_DEPLOY_RUNTIME_REVISION:-9a55884cf0bce59cad1f21d497d63a128094093f}"
SSH_OPTS="-o ConnectTimeout=15 -o ControlPath=none -o ServerAliveInterval=10"

info() { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }

info "target: ${REMOTE_USER}@${REMOTE_HOST}:${REMOTE_DIR}"

info "step 1/7 — local verify"
local_bun_version="$(bun --version)"
if test "$local_bun_version" != "$BUN_VERSION"; then
  printf 'Deployment requires Bun %s on PATH for local verification (found %s).\n' "$BUN_VERSION" "$local_bun_version" >&2
  exit 1
fi
# The candidate embeds the Runtime revision it was built from, so the revisions
# in place while verify runs are the only ones this deploy may ship.
if test -n "${VOXLOOM_RUNTIME_SOURCE_ROOT:-}"; then
  RUNTIME_SOURCE_DIR="$(cd "${VOXLOOM_RUNTIME_SOURCE_ROOT}" && pwd -P)"
else
  # Resolve exactly like scripts/build.ts: the declared file: dependency, not the
  # installed copy under node_modules (which git attributes to this repository).
  runtime_package="$(bun -e 'const fs=require("node:fs");const manifest=JSON.parse(fs.readFileSync("package.json","utf8"));const declared=manifest.dependencies["@aerie/agent-core"];if(typeof declared!=="string"||!declared.startsWith("file:"))throw new Error("@aerie/agent-core must be a relative file dependency");process.stdout.write(fs.realpathSync(declared.slice("file:".length)))')"
  RUNTIME_SOURCE_DIR="$(git -C "${runtime_package}" rev-parse --show-toplevel)"
fi
verified_voxloom_before="$(git rev-parse HEAD)"
verified_runtime_before="$(git -C "${RUNTIME_SOURCE_DIR}" rev-parse HEAD)"
bun run verify
PIN_VOXLOOM="$(git rev-parse HEAD)"
PIN_RUNTIME="$(git -C "${RUNTIME_SOURCE_DIR}" rev-parse HEAD)"
if test "${PIN_VOXLOOM}" != "${verified_voxloom_before}"; then
  echo "VoxLoom moved during verify (${verified_voxloom_before} -> ${PIN_VOXLOOM}); re-run the deploy" >&2
  exit 1
fi
if test "${PIN_RUNTIME}" != "${verified_runtime_before}"; then
  echo "Runtime moved during verify (${verified_runtime_before} -> ${PIN_RUNTIME}); re-run the deploy" >&2
  exit 1
fi
test "${PIN_RUNTIME}" = "${REQUIRED_RUNTIME}" || { echo "Runtime does not match release pin" >&2; exit 1; }
info "verified revisions — voxloom ${PIN_VOXLOOM} runtime ${PIN_RUNTIME}"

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

# A parallel session can push between the local verify and the remote pull. The
# target checkouts used to absorb that silently, so the deployed triple was
# whatever the target happened to fetch rather than what step 1 covered. Resolve
# both heads first and refuse to build an unverified combination.
deploy_voxloom="${PIN_VOXLOOM}"
deploy_runtime="${PIN_RUNTIME}"
remote_voxloom_head="$(ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "git -C '${REMOTE_DIR}' fetch --quiet origin && git -C '${REMOTE_DIR}' rev-parse '@{upstream}'")"
remote_runtime_head="$(ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "git -C '${REMOTE_RUNTIME_DIR}' fetch --quiet origin && git -C '${REMOTE_RUNTIME_DIR}' rev-parse '@{upstream}'")"
remote_aerie_head="$(ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "git -C '${REMOTE_AERIE_DIR}' fetch --quiet origin && git -C '${REMOTE_AERIE_DIR}' rev-parse '@{upstream}'")"
test "${remote_aerie_head}" = "${PIN_AERIE}" || { echo "Aerie target differs from release pin ${PIN_AERIE}: ${remote_aerie_head}" >&2; exit 1; }
drift=""
test "${remote_voxloom_head}" = "${PIN_VOXLOOM}" || drift="${drift}  voxloom: verified ${PIN_VOXLOOM}, target would build ${remote_voxloom_head}\n"
test "${remote_runtime_head}" = "${PIN_RUNTIME}" || drift="${drift}  runtime: verified ${PIN_RUNTIME}, target would build ${remote_runtime_head}\n"
if test -n "${drift}"; then
  printf 'the target is not at the revisions this run verified:\n%b' "${drift}" >&2
  echo "re-run the deploy; revision drift cannot be overridden" >&2
  exit 1
fi

info "step 4/7 — build the candidate at voxloom ${deploy_voxloom} / runtime ${deploy_runtime}"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="${REMOTE_BIN%/*}:\$HOME/.bun/bin:\$PATH"
export TMPDIR="${REMOTE_TMPDIR}"
mkdir -p "\$TMPDIR"
# BEGIN executor search preflight
# The synchronous fallback can starve executor heartbeats on large workspaces.
if ! command -v rg >/dev/null 2>&1 || ! rg --version >/dev/null 2>&1; then
  echo "working ripgrep (rg) is required on the executor PATH before deployment" >&2
  exit 1
fi
# END executor search preflight
for source_dir in "${REMOTE_RUNTIME_DIR}" "${REMOTE_AERIE_DIR}" "${REMOTE_DIR}"; do
  test -z "\$(git -C "\$source_dir" status --porcelain --untracked-files=normal)" || {
    echo "remote source checkout is dirty: \$source_dir" >&2
    exit 1
  }
  git -C "\$source_dir" pull --ff-only
done
actual_voxloom="\$(git -C "${REMOTE_DIR}" rev-parse HEAD)"
actual_runtime="\$(git -C "${REMOTE_RUNTIME_DIR}" rev-parse HEAD)"
built_aerie="\$(git -C "${REMOTE_AERIE_DIR}" rev-parse HEAD)"
if test "\$actual_voxloom" != "${deploy_voxloom}" || test "\$actual_runtime" != "${deploy_runtime}" || test "\$built_aerie" != "${PIN_AERIE}"; then
  echo "the target advanced while this deploy was running" >&2
  echo "  intended voxloom ${deploy_voxloom} runtime ${deploy_runtime}" >&2
  echo "  actual   voxloom \$actual_voxloom runtime \$actual_runtime" >&2
  exit 1
fi
echo "building voxloom \$actual_voxloom runtime \$actual_runtime aerie \$built_aerie"
# Aerie's unified build refuses to compile unless the Bun process matches the
# packageManager its own cli-tui/package.json declares (1.4.2 today), which is not
# VoxLoom's BUN_VERSION. Read the requirement from the revision just pulled
# instead of duplicating a number Aerie can bump at any time. The dependency
# installs deliberately stay on BUN_VERSION: Bun 1.4.2's installer rejects
# Aerie's nested file: links. The unified build itself stages the Runtime
# dependencies with the pinned Bun, and npm exec supplies that Bun for the build.
aerie_bun_version="\$(python3 -c 'import json,sys; declared=json.load(open(sys.argv[1])).get("packageManager") or "bun@1.3.14"; print(str(declared).split("@")[-1])' "${REMOTE_AERIE_DIR}/cli-tui/package.json")"
if test -z "\$aerie_bun_version"; then
  echo "cannot resolve the Aerie build Bun version from ${REMOTE_AERIE_DIR}/cli-tui/package.json" >&2
  exit 1
fi
echo "aerie compiles with bun \$aerie_bun_version, voxloom with bun ${BUN_VERSION}"
cd "${REMOTE_AERIE_DIR}/cli-tui"
bunx bun@${BUN_VERSION} install --frozen-lockfile --force
npm exec --yes --package=bun@\$aerie_bun_version -- sh -c 'AERIE_TUI_BUILD_BUN=\$(command -v bun) exec node ../scripts/build-tui-unified.mjs'
# The target is not a family publish host; installing the candidate must not
# write an OTA artifact.
bunx bun@\$aerie_bun_version run install-local.ts --bin "${REMOTE_AERIE_BIN}.next" --no-publish
cd "${REMOTE_DIR}"
bunx bun@${BUN_VERSION} install --frozen-lockfile --force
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
control_upgrade_started=0
# Capture enablement and activity independently: disabled-but-running is valid.
units=(voxloom.service voxloom-console.service voxloom-local-executor.service)
declare -A unit_enabled unit_active
for unit in "\${units[@]}"; do
  unit_enabled[\$unit]="\$(systemctl --user show "\$unit" -p UnitFileState --value)"
  unit_active[\$unit]="\$(systemctl --user is-active "\$unit" || true)"
  case "\${unit_enabled[\$unit]}" in enabled|enabled-runtime|disabled|masked|masked-runtime) ;; *) echo "unsupported unit enablement: \$unit" >&2; exit 1 ;; esac
done
restore_units() {
  for unit in "\${units[@]}"; do
    case "\${unit_enabled[\$unit]}" in
      enabled) systemctl --user enable "\$unit" ;;
      enabled-runtime) systemctl --user enable --runtime "\$unit" ;;
      masked)
        if test "\${unit_active[\$unit]}" = active; then
          systemctl --user unmask "\$unit"
          systemctl --user start "\$unit"
        fi
        systemctl --user mask "\$unit"; continue ;;
      masked-runtime)
        if test "\${unit_active[\$unit]}" = active; then
          systemctl --user unmask --runtime "\$unit"
          systemctl --user start "\$unit"
        fi
        systemctl --user mask --runtime "\$unit"; continue ;;
    esac
    if test "\${unit_active[\$unit]}" = active; then systemctl --user start "\$unit"; fi
  done
}
rollback_on_failure() {
  status="\$?"
  trap - EXIT
  rm -f "${REMOTE_BIN}.next"
  rm -f "${REMOTE_AERIE_BIN}.next"
  if test "\$status" -ne 0; then
    if test "\$control_upgrade_started" -eq 1; then
      systemctl --user disable --now "\${units[@]}" || { echo "cannot stop upgraded readers; manual recovery required" >&2; exit "\$status"; }
    fi
    if test "\$binary_replaced" -eq 1 || test "\$aerie_replaced" -eq 1; then
      systemctl --user stop voxloom-console.service voxloom.service voxloom-local-executor.service || true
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
    if test "\$services_stopped" -eq 1 && test "\$control_upgrade_started" -eq 0; then
      restore_units || true
    elif test "\$control_upgrade_started" -eq 1; then
      # Never automatically undo quarantine revocation. The complete control
      # snapshot is for reviewed recovery only; old binaries stay stopped.
      echo "control upgrade attempted; services remain disabled. Review \$backup_dir/control and quarantine receipts before recovery" >&2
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
services_stopped=1
systemctl --user stop voxloom-console.service voxloom.service voxloom-local-executor.service
systemctl --user disable --now "\${units[@]}"
test "\$(systemctl --user is-active voxloom.service || true)" != active
test "\$(systemctl --user is-active voxloom-console.service || true)" != active
registry_continuity_before="\$(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/registry-continuity.ts "${REMOTE_DATA_DIR}/registry.sqlite")"
backup_dir="${REMOTE_BACKUP_ROOT}/deploy-\$(date +%Y%m%d-%H%M%S)"
mkdir -p "\$backup_dir"
chmod 0700 "\$backup_dir"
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
# personal-tools.sqlite and every sidecar/receipt must survive rollback review.
if test -d "${REMOTE_DATA_DIR}/control"; then cp -a "${REMOTE_DATA_DIR}/control" "\$backup_dir/control"; fi
backup_complete=1
# Later candidate commands may initialize control even on a fresh installation.
control_upgrade_started=1
if test -f "${REMOTE_DATA_DIR}/control/personal-tools.sqlite"; then
  target_control_schema="\$(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} -e 'import {personalTwinQuarantineMigration} from "./src/accounts/personal-tools/control-store.ts"; const version=personalTwinQuarantineMigration.policy.targetVersion; if(!Number.isSafeInteger(version)||version<1)throw Error("invalid control migration target"); process.stdout.write(String(version));')"
  # Current quarantined data intentionally retains occupied claims. Inspect its
  # header without opening SQLite; there is no legacy migration to repeat.
  control_schema="\$(python3 -c 'import sys; h=open(sys.argv[1],"rb").read(100); assert len(h)==100 and h[:15]==b"SQLite format 3" and h[15]==0, "invalid control header"; print(int.from_bytes(h[60:64],"big"))' "${REMOTE_DATA_DIR}/control/personal-tools.sqlite")"
  if test "\$control_schema" != "\$target_control_schema"; then
    if test "\$target_control_schema" = 38 && { test "\$control_schema" = 36 || test "\$control_schema" = 37; }; then
      "${REMOTE_BIN}.next" --data-dir "${REMOTE_DATA_DIR}" personal twin-upgrade --preserve-runtime-fences
    else
      "${REMOTE_BIN}.next" --data-dir "${REMOTE_DATA_DIR}" personal twin-upgrade
    fi
  fi
fi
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
expected_runtime="${deploy_runtime}"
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
  // Runtime with no configured coding Agents is legitimately unused, provided
  // no resumable coding task depends on an executor being ready.
  const unusedRuntime = coding?.kind === "runtime" && coding?.status === "unused" && coding?.resumableTaskCount === 0;
  if (coding?.kind !== expected || (coding.kind !== "runtime" && coding.kind !== "aerie") || (coding.status !== "ready" && !unusedRuntime)) throw new Error("staged coding executor is not ready for " + expected);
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
restore_units
for attempt in \$(seq 1 30); do
  all_started=1
  for unit in "\${units[@]}"; do
    test "\${unit_active[\$unit]}" = active || continue
    state="\$(systemctl --user is-active "\$unit" || true)"
    test "\$state" = active || all_started=0
    if test "\$state" = failed; then echo "VoxLoom service startup failed: \$unit" >&2; exit 1; fi
  done
  test "\$all_started" -eq 0 || break
  sleep 1
done
for unit in "\${units[@]}"; do
  if test "\${unit_active[\$unit]}" = active; then systemctl --user is-active --quiet "\$unit"; fi
done
(cd "${REMOTE_DIR}" && bunx bun@${BUN_VERSION} scripts/registry-continuity.ts "${REMOTE_DATA_DIR}/registry.sqlite" "\$registry_continuity_before")
services_stopped=0
trap - EXIT
# Opt-in: refresh the root-owned agent-executor code copy (and restart that unit)
# from the binary just installed, via the updater the installer placed in the root-owned code dir (never
# the admin-writable checkout). Needs the sudoers rule in deploy/agent-executor/README.md.
if test -n "${VOXLOOM_REMOTE_EXECUTOR_UPDATE:-}"; then
  sudo -n /usr/local/lib/voxloom-agent/update-code.sh --source-binary "${REMOTE_BIN}"
fi
EOF

info "step 6/7 — verify embedded source revisions and registry identity"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" bash -s <<EOF
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$PATH"
export TMPDIR="${REMOTE_TMPDIR}"
mkdir -p "\$TMPDIR"
expected_voxloom="${deploy_voxloom}"
expected_runtime="${deploy_runtime}"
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
  if (report.voxloomSourceRevision !== process.env.EXPECTED_VOXLOOM) throw new Error("VoxLoom build revision mismatch: deployed " + report.voxloomSourceRevision + ", verified " + process.env.EXPECTED_VOXLOOM);
  if (report.runtimeSourceRevision !== process.env.EXPECTED_RUNTIME) throw new Error("Runtime build revision mismatch: deployed " + report.runtimeSourceRevision + ", verified " + process.env.EXPECTED_RUNTIME);
  if (report.voxloomSourceDirty || report.runtimeSourceDirty) throw new Error("deployed binary has dirty source provenance");
  const coding = report.codingExecutor;
  const unusedRuntime = coding?.kind === "runtime" && coding?.status === "unused" && coding?.resumableTaskCount === 0;
  if ((coding?.status !== "ready" && !unusedRuntime) || (coding.kind !== "runtime" && coding.kind !== "aerie")) throw new Error("coding executor is not ready");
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
  systemctl --user is-active --quiet "\$unit" || continue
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
test -z "\$registry_identity" || test "\$disk_identity" = "\$registry_identity"
EOF

info "step 7/7 — process health"
ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "systemctl --user --no-pager --full status voxloom.service voxloom-console.service | sed -n '1,32p'"

deployed_aerie="$(ssh ${SSH_OPTS} "${REMOTE_USER}@${REMOTE_HOST}" "git -C '${REMOTE_AERIE_DIR}' rev-parse HEAD")"
test "${deployed_aerie}" = "${PIN_AERIE}" || { echo "Aerie changed after build" >&2; exit 1; }
info "done. console: http://${REMOTE_HOST}:47821/"
info "deployed — voxloom ${deploy_voxloom} runtime ${deploy_runtime} aerie ${deployed_aerie}"
