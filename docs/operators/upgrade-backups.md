# Upgrades, backups and going back

A newer voxloom opens the data directory of an older one as it is. There is nothing to export or import.

Before `voxloom up` opens data that another build used last, it copies what it keeps about accounts, Agents, conversations,
memory, schedules, groups, contacts, settings and keys to `<data directory>/backups/<id>/`. This happens once per build, while
nothing else uses the directory. With `--json` it prints `{"event":"backup","bytes":…,"total":…}` until it is through; whoever
waits for `ready` should wait longer after each of them.

- Not copied: files the Agents made (`workspaces`, `agent-homes`, `projects`, `home`), delivered and uploaded files
  (`artifacts`, `uploads`, `personal-inbound-files`), logs and temporary files. Upgrades and restores leave them as they are.
- The two newest backups are kept and, for 90 days, the oldest. A backup holds keys, and also what was forgotten or deleted
  since; `voxloom backup delete ID` removes one.
- Where the file system can (APFS, Btrfs, XFS), a copy shares its space with the original.
- Without enough free space voxloom starts without a backup, and `voxloom backup list` says so. Only if older versions could
  not read the data after this start does it refuse until there is space.

## Go back

First try the older version on the data as it is. It refuses if the newer one changed the format (`unsupported registry schema
version`); 0.1.7 builds since 10 December 2026 read what 0.1.8 leaves. Nothing is lost that way. From 0.1.9 on, first make
its Run records readable for the older version: "Going back" in [history-archive.md](history-archive.md).

To get the data back as it was before the upgrade, stop voxloom, then:

```sh
voxloom backup list
voxloom backup restore 20261224-034000-a1b2c3
```

Conversations and changes since that moment are gone afterwards, but not lost: what the restore replaces becomes a backup
too. If the restore is interrupted, start voxloom or run it again; it finishes first. A sign-in to another service that was
renewed since may have to be repeated.

## Data of older versions in the tests

`tests/old-data.test.ts` opens data directories that were filled by released versions. After a release, add one with
`tests/fixtures/old-data/make.ts`.
