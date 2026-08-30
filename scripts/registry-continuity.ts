import { registryContinuityDigest } from "../src/deploy/registry-continuity.ts";

const registryPath = process.argv[2];
if (registryPath === undefined || registryPath.trim() === "") {
  console.error(
    "usage: bun scripts/registry-continuity.ts REGISTRY_PATH [EXPECTED_DIGEST]",
  );
  process.exit(2);
}

const digest = registryContinuityDigest(registryPath);
const expectedDigest = process.argv[3];
if (expectedDigest !== undefined && digest !== expectedDigest) {
  console.error(
    `effective registry configuration changed during deployment: expected ${expectedDigest}, received ${digest}`,
  );
  process.exit(1);
}

console.log(digest);
