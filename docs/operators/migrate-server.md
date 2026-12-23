# Moving a server to another computer

Everything a voxloom server knows is in one data directory: accounts, Agents, conversations, memory, artifacts, files the
Agents made, schedules, keys, and the model's own conversation contexts. `voxloom migrate copy` moves that directory as a
whole. Afterwards the same people have the same Agents, and a conversation goes on where it stopped. Server, account, Agent
and computer ids do not change.

## Before you start

- Install voxloom on the new computer, the same version or a newer one. An older one is refused.
- Make sure one computer can run voxloom on the other, usually over ssh: `ssh new-host voxloom --version`. The connection
  must not print a greeting. Nothing else is needed: no port, no shared disk.
- Have as much free disk space on the new computer as the data directory uses.

## Move

On the old computer:

```sh
voxloom migrate copy --to "ssh new-host voxloom" --stop-server
```

or, on the new one, `voxloom migrate copy --from "ssh old-host voxloom" --stop-server`. For another data directory add
`--data-dir PATH` before `migrate`, and inside the quotes for the other server.

1. The old server stops. Runs that are in progress end. Without `--stop-server`, a running server is refused. If something
   restarts voxloom by itself (Flybots, launchd, systemd), quit that first. `--stop-server` stops `voxloom up`; stop
   `voxloom console` or `serve` yourself.
2. Its databases are checked, and every file gets a checksum.
3. The files go to `<data directory>.incoming` on the new computer. Every file is compared with its checksum; a damaged one
   is sent again.
4. Only when all of them match, and this voxloom can read the data, does the new computer switch to it, by a rename.
5. The command prints how many files, messages, memories and artifacts are there. Start voxloom on the new computer.

If the connection breaks, run the same command again. It continues with what is missing. Until step 4 the new server's own
data is untouched.

If the new computer already has voxloom data, the command refuses. `--replace` sets that data aside as
`<data directory>.before-…`; it is not deleted or merged.

## Only one of the two runs

From step 2 on, the old data directory refuses every voxloom command (exit 8), except `migrate`, so that two servers never
act for the same people. It keeps all of its data. **A voxloom older than this feature does not know the mark: do not start one on it.**
`voxloom migrate status` says whether a directory was moved, and where to.

## Going back

```sh
voxloom migrate undo --to "ssh new-host voxloom"
```

Stop the new server first. Its copy is renamed, what was there before returns, and the old server can start again.

- If the new server has been used, `undo` refuses, because the old one lacks what was added. To keep the additions, move the
  data back with `migrate copy` from the new server to the old one. To give them up, add `--discard-new-data`.
- If the new computer is gone for good, use `voxloom migrate undo --without-new-server`. Be sure: if it does come back, both
  would run.

Delete the old copy only when you no longer want a way back. It still holds keys and private data.

## What does not move

- Folders outside the data directory that an Agent was allowed to work in. The command lists those that the new computer lacks.
- Sign-ins of command line tools on the old computer (`gh`, `dws`, ssh keys) and `~/.flyclaw`.
- The server's address. An account server keeps its id and name, so people's computers recognise it, but its public address
  (`voxloom account-server`) and the proxy or tunnel in front of it have to be set up for the new computer.
  If the address changes, each computer has to sign in, or connect, again once. Keeping the old host name avoids that.
- Tasks in Git worktrees that were still open: they are tied to the disk they were made on. The files arrive, but such a task
  has to be started anew. Commit before moving.
- A separately run executor (`serve` with an external executor) and its own state directory.
