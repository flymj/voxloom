---
name: usage
description: Use the local Echo Work fixture
---

Use `echo-work whoami` for the connected synthetic identity and
`echo-work echo <text>` to repeat text locally. Version 2 also supports
`echo-work summarize`, returning `summary: fixture`.

Authentication is a local simulation. At the current device-code step, submit
`complete` through the host's current-session input API. The displayed `.invalid`
URL is a label; it does not require visiting a site or sending credentials.

This checkout is fixture source, not an installable directory package. Use
`assembleEchoWorkFixture` from the test helper before installation. It builds
self-contained JavaScript, hashes the CLI asset, and returns a separate host-only
binding for the test runtime executable. Production startup never builds this
fixture or fetches dependencies. The qualified Skill ID is `echo-work:usage`.
