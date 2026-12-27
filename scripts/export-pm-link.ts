/** Build only the PM client. Run from the VoxLoom root with a pinned Bun and lockfile. */
import { createHash } from "node:crypto"
import { join, resolve } from "node:path"
import { mkdirSync } from "node:fs"

const root = resolve(import.meta.dir, "..")
const source = join(root, "sdk", "pm-link")
const builds = await Bun.build({
  entrypoints: [join(source, "helper.ts")], target: "bun", format: "esm", root,
})
if (!builds.success || builds.outputs.length !== 1) throw new AggregateError(builds.logs, "PM helper bundle failed")
const files: Record<string, string> = { "helper.mjs": await builds.outputs[0]!.text() }
if (/flyclaw-runtime|agent-core|\/Users\/|\/home\//.test(files["helper.mjs"]!)) throw new Error("Unreviewed PM dependency or local path")
for (const name of ["contracts.ts", "desktop.ts", "view-model.ts", "Panel.tsx", "Panel.css"]) files[name] = await Bun.file(join(source, name)).text()
const licenses = []
for (const [pkg, license] of [["qrcode", "license"], ["dijkstrajs", "LICENSE.md"], ["pngjs", "LICENSE"]] as const) {
  const folder = join(root, "node_modules", pkg)
  const {version} = await Bun.file(join(folder, "package.json")).json()
  licenses.push(pkg + " " + version + "\n\n" + (await Bun.file(join(folder, license)).text()).trimEnd())
}
files["THIRD_PARTY.txt"] = licenses.join("\n\n") + "\n"
for (const name in files) files[name] = files[name]!.replace(/[ \t]+$/gm, "").trimEnd() + "\n"
const sha256 = Object.fromEntries(Object.entries(files).map(([key, text]) => [key, createHash("sha256").update(text).digest("hex")]))
files["manifest.json"] = JSON.stringify({protocol: "fly.pm.v1", generator: "voxloom/scripts/export-pm-link.ts", bun: Bun.version, sha256}, null, 2) + "\n"
const args = process.argv.slice(2)
const check = args[0] === "--check"
if (check) args.shift()
if (!args.length) throw new Error("Pass [--check] <destination>/vendor/pm-link ...")
for (const dir of args) {
  const path = resolve(dir)
  if (!path.endsWith("/vendor/pm-link")) throw new Error("Destination must be a vendor/pm-link directory")
  if (!check) mkdirSync(path, {recursive:true})
  for (const [name, body] of Object.entries(files)) {
    const dest = join(path, name)
    if (!check) await Bun.write(dest, body)
    else if ((await Bun.file(dest).text()) !== body) throw new Error("Stale SDK: " + dest)
  }
  console.log(check ? "Verified" : "Generated", dir, sha256["helper.mjs"])
}
