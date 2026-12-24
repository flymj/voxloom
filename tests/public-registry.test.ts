import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

test("dependencies install from the public npm registry", () => {
  // An empty address in bun.lock means the configured registry, which .npmrc sets to the public one. A spelled-out
  // address is one from some other registry: CI and outside machines hang or fail trying to reach a company-internal host.
  const hosts = readFileSync(join(root, "bun.lock"), "utf8").match(/https?:\/\/[^/"]+/g) ?? []
  expect([...new Set(hosts)]).toEqual([])
  expect(readFileSync(join(root, ".npmrc"), "utf8")).toMatch(/^registry=https:\/\/registry\.npmjs\.org\/$/m)
})
