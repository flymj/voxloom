const marker = Buffer.from("VOXLOOM_BUILD_PATH", "utf8");
const machOMagic = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

function replacement(length: number): Buffer {
  const output = Buffer.alloc(length, 0x5f);
  marker.copy(output, 0, 0, Math.min(marker.length, length));
  return output;
}

function privatePathNeedles(paths: readonly string[]): Buffer[] {
  return [...new Set(paths.map((path) => path.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length)
    .map((path) => Buffer.from(path, "utf8"));
}

export function neutralizeBinaryPaths(
  input: Uint8Array,
  paths: readonly string[],
): { binary: Buffer; replacements: number } {
  const binary = Buffer.from(input);
  let replacements = 0;
  for (const needle of privatePathNeedles(paths)) {
    let offset = 0;
    while (offset <= binary.length - needle.length) {
      const found = binary.indexOf(needle, offset);
      if (found < 0) break;
      replacement(needle.length).copy(binary, found);
      replacements += 1;
      offset = found + needle.length;
    }
  }
  return { binary, replacements };
}

export function embeddedBinaryPaths(
  binary: Uint8Array,
  paths: readonly string[],
): string[] {
  const bytes = Buffer.from(binary);
  return [...new Set(paths.map((path) => path.trim()).filter(Boolean))]
    .filter((path) => bytes.includes(Buffer.from(path, "utf8")));
}

export function isMachOBinary(binary: Uint8Array): boolean {
  if (binary.byteLength < 4) return false;
  return machOMagic.has(Buffer.from(binary).subarray(0, 4).toString("hex"));
}
