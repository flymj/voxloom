# macOS local self-use

Console and Runtime executor run as your login user in separate processes. This mode
explicitly trusts that user and does not claim OS isolation. User account bindings,
per-run credentials, permissions and the authenticated executor link remain in use.
Independent deployments can continue using the isolated executor installation.

With an existing Console LaunchAgent, build and start without sudo:

```sh
bun run compile
python3 deploy/agent-executor/local/install.py --dry-run
python3 deploy/agent-executor/local/install.py
```

The installer backs up the console plist, switches it to `VOXLOOM_EXECUTOR_MODE=local`,
and starts `com.voxloom.local-executor`. It keeps existing data and does not remove the
old system daemon. Data and connection secrets stay below the current user's data
root (`~/.voxloom` by default). No boundary verification report is needed in this
explicit mode. Missing or misspelled mode settings retain the isolated gate.

After rebuilding the binary, restart the two login services:

```sh
launchctl kickstart -k gui/$(id -u)/com.voxloom.console
launchctl kickstart -k gui/$(id -u)/com.voxloom.local-executor
```

To return to the old mode, restore the printed console plist backup, boot out the
local executor and reload the console using `bootout` followed by `bootstrap`.

## Native work accounts

The installer snapshots installed `a1` and `gh` binaries into the private data root
and pins their SHA-256 hashes in the Console environment. It preserves existing
explicit pins. Independent deployments can configure these pairs directly:

- `VOXLOOM_A1_BINARY` and `VOXLOOM_A1_SHA256`
- `VOXLOOM_GH_BINARY` and `VOXLOOM_GH_SHA256`

Use **Account → Work accounts → Connect**. A1 uses native BUC browser authorization;
GitHub uses `gh` device authorization at `https://github.com/login/device`. If an A1
browser callback points to a remote server's loopback address, paste the completed
callback URL into the same account panel. The server accepts only the active native
listener, matching OAuth state, once per session. Authorization URLs and device
codes are private to the initiating user.

Credentials live in `personal-auth/<user>/<provider>/generation-N`, with private
HOME/config directories. GitHub uses file storage inside this private directory,
not the shared OS keychain. Login verifies native `whoami`/`api user` before replacing
an existing binding. Check and disconnect affect only that user's provider. CLI
failures return bounded provider codes, for example `github_login_exit_7`; credentials
and raw provider output are not included in errors. This account lifecycle does not
add business command wrappers. Native Agent command transport is a separate layer.
