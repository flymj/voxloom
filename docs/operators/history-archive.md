# Old Runs and disk space

The embedded Runtime keeps the files of every Run, several megabytes for a long one. One minute after voxloom starts, and then once a day, it packs
the files of Runs that finished more than 7 days ago into one small file each, below `archive/` in the Runtime's data folder. This happens in every process
that runs Agents: `voxloom up`, `serve`, `console`, and each account's executor for its own folder. An executor that never lives for a minute does not get to it.

| Environment variable | Meaning |
|---|---|
| `AERIE_ARCHIVE_DAYS` | Days since the Run finished, default 7. `off` turns it off. `restore` unpacks everything |
| `AERIE_ARCHIVE_DIR` | Another folder for the packed files. Under systemd it must be in `ReadWritePaths` |

**What Agents learn is not part of this.** After each completed personal or A2A task, VoxLoom already takes stable facts, and for a task of several steps how it was
done, into the memory of that account and Agent, where `memory_search` finds them. The Runtime writes no lessons in VoxLoom, so nothing can move between accounts.
Groups learn by themselves only with the `group-memory` feature.

**Going back.** A voxloom from before this change cannot read packed files, and one from before 0.1.9 cannot read the Run records that 0.1.9 stores in pieces;
old conversations may then fail to continue. Start the newer version once with `AERIE_ARCHIVE_DAYS=restore` and leave it open first: after a minute it makes
whole files again, about ten Runs a second. A Run that began in 0.1.9 and has not finished cannot go on in an older version.
