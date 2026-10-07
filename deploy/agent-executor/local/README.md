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
