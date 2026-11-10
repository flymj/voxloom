import { readFileSync } from "node:fs";
import { join } from "node:path";
import { log, setLogWriterForTest } from "../../src/observability/logger.ts";
import { installProcessLogMirror, processLogFile } from "../../src/observability/process-log.ts";
import { CredentialStore, installRedactingConsole } from "../../src/secrets/credential-store.ts";

// Process-wide console and mirror state must start fresh for this integration fixture.
const root = process.argv[2]!;
const lines: string[] = [];
const restore = setLogWriterForTest(line => lines.push(line));
const store = CredentialStore.open(join(root, "credentials.json"));
store.putMcpCredential("srv", { kind: "bearer", accessToken: "mcp-bearer-SECRET-0001", headers: { "X-Key": "header-SECRET-0002" } });
store.putMcpCredential("oauth", { kind: "oauth", accessToken: "oauth-access-SECRET-0003", refreshToken: "oauth-refresh-SECRET-0004" });
const secrets = store.secretValues();
installRedactingConsole(secrets);
const uninstall = installProcessLogMirror(root);
try {
  log("error", "worker", "upstream said mcp-bearer-SECRET-0001 and oauth-refresh-SECRET-0004", { account_id: "acct" });
} finally { uninstall(); restore(); }
process.stdout.write(JSON.stringify({ secrets, lines, file: readFileSync(processLogFile(root), "utf8") }));
