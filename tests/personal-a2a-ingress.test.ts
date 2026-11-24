import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalA2aIngress, personalSshA2aIngress } from "../src/personal/a2a-ingress.ts";

test("personal A2A uses a loopback listener for a loopback origin and preserves LAN sharing", () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-a2a-ingress-"));
  try {
    const cert = join(dir, "cert.pem");
    const key = join(dir, "key.pem");
    writeFileSync(cert, "test certificate");
    writeFileSync(key, "test key");
    const env = { VOXLOOM_PERSONAL_A2A_CERT: cert, VOXLOOM_PERSONAL_A2A_KEY: key };
    for (const [host, bind] of [["127.0.0.1", "127.0.0.1"], ["192.168.1.2", "0.0.0.0"]]) {
      expect(personalA2aIngress({ ...env, VOXLOOM_PERSONAL_A2A_ORIGIN: `https://${host}:47822` })).toMatchObject({ hostname: bind, port: 47822 });
    }
    const sshEnv = { ...env, VOXLOOM_PERSONAL_A2A_ORIGIN: "https://192.168.1.2:47822", VOXLOOM_PERSONAL_SSH_A2A_ORIGIN: "https://127.0.0.1:47823" };
    expect(personalSshA2aIngress(sshEnv)).toMatchObject({ origin: "https://127.0.0.1:47823", hostname: "127.0.0.1", port: 47823 });
    expect(() => personalSshA2aIngress({ ...sshEnv, VOXLOOM_PERSONAL_SSH_A2A_ORIGIN: "https://192.168.1.2:47823" })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
