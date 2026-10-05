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

## What gets installed

| | Linux (systemd) | macOS (launchd) |
|---|---|---|
| executor account | system user + group `voxloom-agent`, nologin | hidden user + group `voxloom-agent` (`dscl`, id below 500) |
| link group | `voxloom-link`; the admin user and (macOS) the agent are members | same |
| code copy | `/usr/local/lib/voxloom-agent/voxloom`, `root:root` 0755 in a root-owned 0755 dir, sha256 recorded next to it | same path, `root:wheel` |
| executor root | `/var/lib/voxloom-agent`, 0700 `voxloom-agent` | `/Library/Application Support/VoxLoom/agent`, 0700 |
| link dir | `/run/voxloom-link` 0750 `admin:voxloom-link`, recreated at boot by `/etc/tmpfiles.d/voxloom-link.conf` | `/Library/Application Support/VoxLoom/link` 0750 (persistent; `/var/run` is cleared at boot) |
| secret, admin copy | `<admin-data-root>/control/executor-link-secret`, admin 0600 | same |
| secret, executor copy | `/etc/voxloom-agent/link-secret`, root 0400, delivered with `LoadCredential=` | `/Library/Application Support/VoxLoom/agent-secret/link-secret`, `voxloom-agent` 0400 in a 0700 dir (launchd has no `LoadCredential`) |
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
- macOS: add them to the console LaunchAgent's `EnvironmentVariables`.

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

It requires the source to be an executable regular file, not a symlink, owned by the admin or root;
copies it into the root-owned dir (temp file, then rename); records the sha256 of that copy; and
restarts the unit only if the binary changed. `--dry-run` previews it.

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
`--console-pid`), lets the probe write its report to a private temp dir, and installs it as
`<admin-root>/control/executor-boundary-report.json` (admin-owned, 0600). It never changes
permissions on the admin root or home. Exit 0 means every probe matched; 1 means the boundary is not
verified (the failing report is still stored, and overwrites any earlier passing one). The probe can
also be run directly: `voxloom agent-executor verify-boundary --admin-root P --admin-home P --link
SOCKET --console-pid N --out FILE [--executor-root P]`.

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
`VOXLOOM_EXECUTOR_CODE_DIR`); and it is younger than 30 days (`VOXLOOM_EXECUTOR_BOUNDARY_MAX_AGE_DAYS`).
Updating the code copy therefore closes the gate until the check is rerun. Any error closes it.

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
  does not detect later changes to modes, groups or the unit (rerun after any such change).
- Group membership and `/proc` visibility (`hidepid`) are host properties: a hidden `/proc` entry
  reports ENOENT and is treated as not passed.
