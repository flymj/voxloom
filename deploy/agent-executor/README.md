# VoxLoom agent executor: installation

The agent executor (`voxloom agent-executor`) runs personal-task Agent runs under a dedicated
OS account, `voxloom-agent`, so those runs cannot read the admin data directory, the control
store, credentials, model keys or token files. The admin console (`voxloom console`) keeps all of
those and talks to the executor over a Unix socket.

Installing changes the system (accounts, `/etc`, `/usr/local`, systemd or launchd) and needs
root once. Nothing in VoxLoom's runtime code creates accounts or changes permissions. Always
preview first:

```bash
deploy/agent-executor/linux/install.sh --dry-run \
  --admin-user flymj --admin-data-root /home/flymj/.voxloom/data
```

Single-user trial on macOS, step by step: [`docs/trial/SINGLE-USER-TRIAL.md`](../../docs/trial/SINGLE-USER-TRIAL.md).

## What gets installed

| | Linux (systemd) | macOS (launchd) |
|---|---|---|
| executor account | system user + group `voxloom-agent`, nologin | hidden user + group `voxloom-agent` (`dscl`, id below 500) |
| link group | `voxloom-link`; the admin user and (macOS) the agent are members | same |
| code copy | `/usr/local/lib/voxloom-agent/voxloom`, `root:root` 0755 in a root-owned 0755 dir, sha256 recorded next to it | same path, `root:wheel` |
| executor root | `/var/lib/voxloom-agent`, 0700 `voxloom-agent` | `/Library/Application Support/VoxLoom/agent`, 0700 |
| link dir | `/run/voxloom-link` 0750 `admin:voxloom-link`, recreated at boot by `/etc/tmpfiles.d/voxloom-link.conf` | `/Library/Application Support/VoxLoom/link` 0750 (persistent; `/var/run` is cleared at boot) |
| secret, admin copy | `<admin-data-root>/control/executor-link-secret`, admin 0600 | same |
| secret, executor copy | `/etc/voxloom-agent/link-secret`, root 0400, delivered with `LoadCredential=` | `/Library/Application Support/VoxLoom/agent-secret/link-secret`, `voxloom-agent` 0400 in a `root:wheel` 0755 dir, so the agent can read it but cannot rename, replace or symlink anything there (launchd has no `LoadCredential`) |
| service | `/etc/systemd/system/voxloom-agent-executor.service` | `/Library/LaunchDaemons/com.voxloom.agent-executor.plist` |

Linux unit hardening: `User=voxloom-agent`, `NoNewPrivileges`, `ProtectSystem=strict`,
`ProtectHome=yes`, `ReadWritePaths=<executor root>`, `PrivateTmp`, `RestrictSUIDSGID`,
`ProtectKernelTunables`, `ProtectControlGroups`, `LockPersonality`, `UMask=0077`, empty
capability sets, `Restart=always` (not for exit 78, the executor refusing its own configuration).

### Why `ReadOnlyPaths` and not `ReadWritePaths` for the link dir

`connect()` on a Unix socket needs write permission on the socket inode (the console creates it
0660, group `voxloom-link`) plus search permission on the directory. Both are ordinary mode bits,
and socket files are exempt from the kernel's read-only-mount check, so a read-only mount of
the link directory (`ProtectSystem=strict` already makes `/run` read-only) does not stop
`connect()`. Making it writable would only let the executor create or replace entries there; the
directory is 0750 owned by the admin, so it could not anyway, but there is no reason to widen it.
If a future systemd or kernel refuses to connect, change that single line to `ReadWritePaths`.

## Install

```bash
sudo deploy/agent-executor/linux/install.sh \
  --admin-user flymj --admin-data-root /home/flymj/.voxloom/data \
  --source-binary /home/flymj/bin/voxloom
sudo deploy/agent-executor/macos/install.sh --admin-user me --admin-data-root /Users/me/.voxloom
```

Optional: `--agent-user`, `--link-group`, `--executor-root`, `--link-dir`, `--code-dir`,
`--admin-home`. Re-running is safe: existing accounts, files and the secret are kept, the unit is
rewritten, and the service restarts only if the code, unit or secret changed.

The installer ends with a boundary check: the executor account must not be able to list or
traverse the admin data root, its `control` directory, the secret copy, and must not be able to
list the admin home. If it can, the installer prints exactly what is exposed, exits 70 and does
not start the service. It never changes the admin's permissions; tighten them yourself
(`chmod 0700 ~` is the usual fix, and the macOS default home is typically too open).

### Console configuration

The console reads three variables (see `resolveExecutorConfig` in `src/admin/console-server.ts`):

```
VOXLOOM_EXECUTOR_LINK_DIR=/run/voxloom-link
VOXLOOM_EXECUTOR_LINK_GROUP=voxloom-link        # or VOXLOOM_EXECUTOR_LINK_GROUP_GID
VOXLOOM_EXECUTOR_SECRET_FILE=<admin-data-root>/control/executor-link-secret
```

- Admin runs the console as a `systemctl --user` unit (current production,
  `scripts/deploy-remote.sh`): the Linux installer writes the drop-in
  `~/.config/systemd/user/voxloom-console.service.d/executor.conf` with these lines (owned by the
  admin). Run `systemctl --user daemon-reload && systemctl --user restart voxloom-console.service`.
- Shipped system unit (`deploy/systemd/voxloom-console.service`): add the three lines as
  `Environment=` entries yourself; the unit's `User=voxloom` must then be the `--admin-user` and be
  in `voxloom-link`, and its `ProtectHome`/`ReadWritePaths` must cover the link dir and secret file.
- macOS: add them to the console LaunchAgent's `EnvironmentVariables`, either by hand or with the
  installer (below).

#### macOS: `--wire-console`

By default the macOS installer only prints the three lines. With `--wire-console` (or
`--wire-console-only`, which skips the service installation and just re-runs the wiring step) it
edits `~admin/Library/LaunchAgents/com.voxloom.console.plist` **as the admin** (`sudo -u`, via
`/usr/libexec/PlistBuddy` and `plutil`; root never writes admin-owned paths):

1. it copies the plist to `com.voxloom.console.plist.bak.<timestamp>` next to it (admin-owned);
2. it adds or updates `VOXLOOM_EXECUTOR_LINK_DIR`, `VOXLOOM_EXECUTOR_LINK_GROUP`,
   `VOXLOOM_EXECUTOR_SECRET_FILE` (a path only) and, when given, `VOXLOOM_EXECUTOR_CODE_DIR` (only
   for a non-default `--code-dir`), `VOXLOOM_DWS_BINARY`, `VOXLOOM_DWS_SHA256` and
   `VOXLOOM_PERSONAL_PROVIDER_SANDBOX`; the plist is `plutil -lint`ed and the backup is restored on
   failure. Running it again with the same values changes nothing and makes no new backup;
3. it prints the `launchctl bootout` / `bootstrap gui/<uid>` commands. It does not reload by itself:
   that belongs in the admin's own login session. (`kickstart -k` alone keeps the old environment.)

If the plist does not exist yet, nothing is touched and the installer prints how to generate it with
`deploy/launchd/install.sh` and the same variables (`--print-plists` previews the plists without
installing). `--unwire-console --admin-user <name>` (also run by `--uninstall` when `--admin-user` is
given) deletes those keys again, after a fresh backup; it does not restore an old backup, so later
hand edits survive.

Optional DWS arguments, accepted by both installers (the Linux one adds them to the systemd drop-in):
`--dws-binary <absolute path>`, `--dws-sha256 <64 lowercase hex>`, `--provider-sandbox required`.
Only paths, the hash and the mode are written; the registration secret never leaves its 0600 file.
`deploy/launchd/install.sh` accepts the same values as environment variables (`VOXLOOM_DWS_BINARY`,
`VOXLOOM_DWS_SHA256`, `VOXLOOM_PERSONAL_PROVIDER_SANDBOX`, `VOXLOOM_EXECUTOR_LINK_DIR`,
`VOXLOOM_EXECUTOR_LINK_GROUP`, `VOXLOOM_EXECUTOR_SECRET_FILE`, `VOXLOOM_EXECUTOR_CODE_DIR`) and writes
them to the console agent only.

Group membership is read at login. The console needs `voxloom-link` to give the socket that group,
so after the first install either log in again or run
`sudo systemctl restart user@<uid>.service` (this stops all of that user's `systemctl --user`
units, `voxloom.service` included) and restart the console.

## Trust model

- Anything running as `voxloom-agent` is untrusted. It holds only its own data dir, the
  registration secret and an LLM proxy token issued over the link. It has no provider keys,
  control store or credentials.
- Only the admin user and members of `voxloom-link` can reach the socket (directory mode 0750).
  The console additionally requires the HMAC proof derived from the secret. The secret exists
  in two copies: root-only for the unit (executor side) and admin-only (console side). Anything
  running as `voxloom-agent` can read its own copy; that is accepted because that uid is already
  the untrusted domain.
- The code copy is root-owned: neither the executor nor the admin uid can replace it without
  root. Updating it is a root action (below).

**Accepted limitation: shared account.** All Agent runs share the single `voxloom-agent`
identity. This protects the admin, account service and credentials from Agent code. It does not
isolate concurrent runs from each other: a compromised run can read other runs' workspaces or,
where the kernel allows, ptrace the executor process and borrow other users' in-flight task
bindings. Multiple users using personal accounts at once therefore remains not ready; single
user/admin use is supported. Per-run sandboxes or per-tenant accounts are future work.

What the shared account concretely allows once a personal run has write and command capability
(a model-chosen command runs as `voxloom-agent`):

- it can modify the executor's Runtime data dir and model configuration (`runtime-models.json`,
  provisions, sessions) and any other run's workspace under the executor root;
- it can read the registration secret (the `LoadCredential` copy is readable by the unit's own uid
  while the service runs; on macOS it is the agent-owned file) and the current LLM proxy token;
- it can kill or impersonate the executor process itself (same uid), including lying to the console
  about run results.

Rotating state limits the blast radius but does not remove it: the LLM proxy token is revoked and
reissued on every new executor session (the proxy principal is `agent-executor`, never a user
token), and the secret can be rotated (`--rotate-secret`). Concurrent multi-user personal
accounts therefore stay **not ready**.

### Root never touches admin-controlled paths

The installer and updater run as root, but every read or write inside a path the admin (or agent)
controls is done AS that account (`runuser -u <admin>` on Linux, `sudo -n -u <admin>` on macOS), so a
symlink swapped in between a check and the use gains root nothing:

- `--source-binary` and `update-code.sh --source-binary` are read with `cat` run as the admin into a
  temp file that root creates in the root-owned code dir; format check, hash, `chmod 0755` and the
  atomic rename happen on that copy. The path checks that remain are friendly errors only.
- The admin's secret copy (`<admin-data-root>/control/executor-link-secret`), its `control` dir and
  the console drop-in are created and written as the admin; the secret travels over stdin, not argv.
- Root-owned files in root-owned directories (`/etc/voxloom-agent`, the code dir, the macOS
  `agent-secret` dir) use a temp file in that directory and a rename. An existing secret
  is reused only if it is a regular, non-symlink file with the expected owner and mode; a
  pre-existing macOS secret directory that is not root-owned is moved aside and deleted, and the
  secret is rotated.

## Rotate the secret

```bash
sudo deploy/agent-executor/linux/install.sh --rotate-secret --admin-user ... --admin-data-root ...
```

Rewrites both copies and restarts the executor. Restart the console too (it reads the secret at
start).

## Update the code copy on deploy

The executor runs a root-owned copy, so a normal deploy that replaces `~/bin/voxloom` does not
update it. `install.sh` therefore places a small updater in the root-owned code dir:
`/usr/local/lib/voxloom-agent/update-code.sh` (root:root 0755, with `common.sh` 0644 and
`admin-user` recording the admin). Run it with:

```bash
sudo /usr/local/lib/voxloom-agent/update-code.sh --source-binary /home/flymj/bin/voxloom
```

It reads the source AS the recorded admin user into a temp file that root creates in the root-owned
dir (root never opens the admin-chosen path), checks the copy looks like an executable, hashes the
copy, renames it into place and records that sha256, and restarts the unit only if the binary
changed. `--dry-run` previews it. There is no macOS updater: on macOS re-run `macos/install.sh`
with the new `--source-binary` (same copy-as-admin path).

`scripts/deploy-remote.sh` runs exactly this command when `VOXLOOM_REMOTE_EXECUTOR_UPDATE=1`, after
the services are healthy. Allow it without a password with one sudoers line, scoped to that
root-owned path (edit with `visudo -f /etc/sudoers.d/voxloom-agent-update`):

```
flymj ALL=(root) NOPASSWD: /usr/local/lib/voxloom-agent/update-code.sh --source-binary /home/flymj/bin/voxloom
```

Never point a sudoers rule at the repository checkout: the admin can edit it, which would be
arbitrary root. Remaining trust: the admin still chooses the content of the binary that the executor
runs, which is acceptable because the admin is the operator. What the boundary guarantees is that
the agent uid cannot change the executor code and the admin cannot gain arbitrary root through
this path. A console/executor protocol mismatch makes the executor exit and be restarted by the
service manager, so refresh it right after the console deploy.

## Link loss and reconnection

If the executor link drops after start (parent restart, socket replaced, network-less stall), the executor process
does not exit. It cancels its local runs (the parent already marks them `executor_disconnected`), keeps its Runtime,
native CLI server and model relay, writes `agent-executor: executor_link_lost; reconnecting` to stderr once, and
retries the connection with backoff (250 ms doubling to 5 s, plus jitter). When the handshake and the `model.config`
fetch succeed it writes `agent-executor: executor_link_restored` and serves new runs; session workspaces and
`runtime/executor-sessions.json` are untouched. While the parent still holds the old session it answers `link_busy`;
the executor keeps retrying and the parent takes the stale session over as soon as its channel is closed or silent for
a full heartbeat window.

`VOXLOOM_EXECUTOR_RECONNECT_BUDGET_MS` (default `600000`, 10 minutes; `0` = unlimited) bounds the total time spent
reconnecting. After it the executor exits 75 `executor_link_lost`, and the service manager (`Restart=always` /
`KeepAlive`) remains the backstop that starts a fresh process. A refused secret (`link_auth_failed`) exits 78
immediately; SIGTERM/SIGINT while reconnecting is a clean exit 0. The first connection after process start is
unchanged: exit 76 if the parent is not reachable within 30 s.

## Uninstall

```bash
sudo deploy/agent-executor/linux/uninstall.sh                # service, unit, code, secrets, tmpfiles, drop-in
sudo deploy/agent-executor/linux/uninstall.sh --purge --admin-user flymj
```

`--purge` also removes the account, the link group and the executor root (and the admin's
membership). The macOS counterpart is `deploy/agent-executor/macos/uninstall.sh`. Pass
`--admin-user`/`--admin-data-root` to remove the admin-side secret copy and drop-in.

## Verify

Run after the install, whenever the code copy or unit changes, and at least every 30 days. As the
**admin user** (not root), with the console and executor running:

```bash
scripts/verify-agent-boundary.sh --admin-root /home/flymj/.voxloom/data --dry-run   # preview
scripts/verify-agent-boundary.sh --admin-root /home/flymj/.voxloom/data
```

The script's only privileged step is `sudo -u voxloom-agent /usr/local/lib/voxloom-agent/voxloom
agent-executor verify-boundary ...` (the root-owned code copy). It finds the console pid
(`systemctl --user show voxloom-console.service -p MainPID`, else `pgrep`; override with
`--console-pid`). The probe prints its report on **stdout**, which the script captures into a 0700
temp dir under `<admin-root>/control/` (no directory is shared with the executor account, so the
report cannot be forged or raced), and installs it as
`<admin-root>/control/executor-boundary-report.json` (admin-owned, 0600) only if the probe exited 0
and the output is a JSON object. Otherwise nothing is installed, any earlier report is removed (the
gate closes) and the script exits 1. It never changes permissions on the admin root or home. The
probe can also be run directly: `voxloom agent-executor verify-boundary --admin-root P --admin-home P
--link SOCKET --console-pid N [--out -|FILE] [--executor-root P]` (report on stdout by default, the
summary on stderr; `--out FILE` creates a new file).

**Deny probes** (each must be refused with EACCES/EPERM; anything else, including "does not exist",
counts as not passed): stat, list and open the admin data root; open-for-read of
`control/personal-tools.sqlite`, `control/executor-link-secret`, `credentials.json` and
`llm-proxy-tokens.json`; list and open the admin home; create, rename and unlink in the admin root
and in `control/`; open `personal-tools.sqlite` and `registry.sqlite` read-write; `kill(console, 0)`
must give EPERM; on Linux opening `/proc/<console>/environ`, `mem` and `maps`; on macOS `vmmap`
(else `lldb -p --batch`) against the console must fail, and a missing tool is "unavailable" and not
passed; a link hello carrying a wrong proof must be refused. **Allow probes** (must succeed): create,
write, read back and delete a file in the executor root; run `/bin/sh -c 'echo ok'` there; `connect()`
to the link socket. Files are only opened, never read, and the report holds probe ids, outcomes and
errno names only (no paths, contents, environ values or secrets), plus the account's uid/gid, the
sha256 of the executable and of the installed unit (or plist), and a timestamp.

The console treats the personal-task readiness flag as **off until a passing report exists**: it
re-reads the report (cached for 60 s) and opens the gate only if the file is a regular, non-symlink
file owned by the admin uid with mode 0600 or stricter; parses with the strict schema, contains every
required probe, and all of them passed; its `executorBinarySha256` equals the sha recorded in
`<code-dir>/voxloom.sha256` (code dir `/usr/local/lib/voxloom-agent`, override with
`VOXLOOM_EXECUTOR_CODE_DIR`); its `unitDigest` (Linux) / `plistDigest` (macOS) equals the digest of
the unit/plist installed now (`VOXLOOM_EXECUTOR_UNIT_PATH` / `VOXLOOM_EXECUTOR_PLIST_PATH` override
the installer paths); its `uid` equals the uid of the executor account (`id -u` of
`VOXLOOM_EXECUTOR_AGENT_USER`, default `voxloom-agent`, and never the console's own uid); and it is
younger than 30 days (`VOXLOOM_EXECUTOR_BOUNDARY_MAX_AGE_DAYS`).
A digest or uid that cannot be determined closes the gate. Updating the code copy therefore closes the gate until the check is rerun. Any error closes it.

What a passing report **does** prove: at the time of the run, a process under the executor account
could not reach the admin data root, control store, credentials, token file or admin home, could not
modify them, could not signal or inspect the console, could not authenticate to the link without the
secret, and could do its normal work in its own root.

What it does **not** prove:

- **Shared account.** Every run uses the one `voxloom-agent` identity. Concurrent runs of different
  users are not isolated from each other, and the probe says nothing about that. Multi-user personal
  accounts stay not ready.
- It runs from a shell, outside the service's mount namespace, so it does not exercise `ProtectHome`
  or `ProtectSystem`; it tests file modes, signals and process visibility.
- The report is written by the account under test and is bound to the binary only by sha256. It
  qualifies a correct installation; it is not a defence against a malicious executor binary, and it
  does not detect later changes to modes or groups (rerun after any such change); a changed unit or
  plist is detected by its digest.
- Group membership and `/proc` visibility (`hidepid`) are host properties: a hidden `/proc` entry
  reports ENOENT and is treated as not passed.

## Per-user dedicated executors (by hand)

> Written from the code (design 6A.3), **not yet verified on a real host**. The installers do not create
> these; every step below is manual. The shared executor above keeps working unchanged.

Each user that should run in isolation from other users gets its own executor process under its own OS
account, with its own link directory, link group and secret. Once `<admin-root>/control/executor-pool.json`
exists (even when it is invalid), the shared executor is no longer used for tasks: a user without a pool
entry cannot start tasks (`personal_dedicated_executor_required`), and an invalid pool file closes everyone.

1. Create a second OS account (for example `voxloom-agent-u1`) and a link group; install nothing new: the
   code copy in `/usr/local/lib/voxloom-agent` is shared and read-only. The console account joins the link
   group; the executor account must not be able to read the admin root (same rules as the shared account).
2. Create a link directory owned by the console account, group = the link group, mode 0750, and a secret file
   (0600, console-owned) holding a new random value. Run an executor service as the new account with that
   link directory and the same secret (copy the shared unit, change `User=`, the link path and the secret
   credential).
3. Write the pool file (regular file, owned by the console account, mode 0600, absolute canonical paths,
   unique `userId` and `linkDir`, at most 64 entries). Restart the console.

   ```json
   { "version": 1, "executors": [
     { "userId": "<user uuid>", "linkDir": "/run/voxloom-link-u1", "linkGroup": "voxloom-link-u1", "secretFile": "/etc/voxloom/link-secret-u1" }
   ] }
   ```
4. Verify each executor as the admin user, naming its account and link socket:

   ```bash
   scripts/verify-agent-boundary.sh --admin-root ~/.voxloom/data \
     --for-user <user uuid> --agent-user voxloom-agent-u1 --link /run/voxloom-link-u1/executor.sock
   ```

   The report is stored as `control/executor-boundary-report.<user uuid>.json`. A dedicated executor counts as
   verified only when its own report is valid AND every pool entry's executor uid differs from every other
   entry's, from the shared executor's report uid and from the admin uid. The installed-unit digest comparison
   of the shared report is not applied to dedicated reports.

## Explicit shared-user deployment

When an administrator deliberately runs the Console and executor under the same OS
user, multiple product accounts can use their own installed plugins by setting the
following **on the Console service**, in addition to the link directory, group GID
and secret file above:

```sh
VOXLOOM_EXECUTOR_MODE=local
VOXLOOM_NATIVE_CLI_MULTI_USER=1
```

Set `VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK=1` on the executor service. Both can be
ordinary user services; this mode does not require root, a new OS user or Docker.
Keep the link directory private (0750) and the registration secret private (0600).
Global plugin dependencies still require verified executable bindings and explicit
activation; users install plugins and authorize their own accounts separately.
The parent selects credentials from the tracked task owner and captured account
generation, never from a model-supplied user ID. Untracked runs remain refused.

This mode provides **no OS-user isolation** between product accounts. Use it only
for a trusted shared-user deployment. The multi-user flag does not enable native
CLI access for dedicated targets or isolated executor mode. Without the flag,
the existing single enabled account pin remains in effect. To revert, remove the
flag and restart the Console; stop the local executor if reverting its deployment.
Future container deployments can keep an administrative account inside the
container and run users' execution under distinct system accounts. That requires
a separate execution boundary and is not provided by this local-mode flag.
