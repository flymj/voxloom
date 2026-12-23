// `voxloom account-server`: makes the voxloom of this data directory one that other computers sign in to, and manages who can.
import { existsSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { CliResult } from "../cli-support.ts";
import { readMaskedSecret } from "../cli/prompt.ts";
import { readEndpointFile } from "../admin/endpoint-file.ts";
import type { AccountStore } from "../accounts/store.ts";
import { Registry } from "../storage/registry.ts";
import { accountServerOrigin, readAccountServer, writeAccountServer, type AccountServerConfig } from "./config.ts";
import { createInvite } from "./invites.ts";

export const ACCOUNT_SERVER_HELP = `account-server [status] [--json]  # whether other computers can sign in to this voxloom with an account, and where
  voxloom [--data-dir PATH] account-server open --origin https://HOST [--port N] [--name TEXT] [--registration closed|code]  # listens on 127.0.0.1:47825 (or N) for the HTTPS proxy or tunnel of HOST, from the next start of up, console or serve; only sign-in and the Agent API are served there (docs/account-server.md)
  voxloom [--data-dir PATH] account-server close  # nobody signs in from other computers any more, from the next start
  voxloom [--data-dir PATH] account-server password [--username USER] [--password-stdin]  # sets an account's password; computers signed in with the old one are signed out. Personal mode's only account needs no --username
  voxloom [--data-dir PATH] account-server invite [--days N]  # one code for one new account (registration: code), valid for 7 days unless N says otherwise`;

const HOURS = 3_600_000;

const openAccounts = (accounts: AccountStore) => accounts.listUsers().filter((user) => user.enabled && !accounts.isLinkedHistoryAccount(user.userId));

/** Personal mode's only account: the name to sign in with. */
function onlyUsername(paths: VoxLoomPaths): string | undefined {
  if (!existsSync(paths.registryDb)) return undefined;
  const registry = Registry.open(paths.registryDb);
  try { const users = openAccounts(registry.accounts()); return users.length === 1 ? users[0]!.username : undefined; } finally { registry.close(); }
}

/** The key of this computer itself, which a new password does not end: the running voxloom and its Flybots use it. */
function localKeyId(root: string, accountId: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(join(root, "control", "local-key.json"), "utf8")) as { tokenId?: unknown; accountId?: unknown };
    return value.accountId === accountId && typeof value.tokenId === "string" ? value.tokenId : undefined;
  } catch { return undefined; }
}

/** Whether the running voxloom answers on the port: it goes on without the account server when another program holds the port. */
const listening = ({ port, serverId }: AccountServerConfig): Promise<boolean> => new Promise((resolve) => {
  const request = get({ host: "127.0.0.1", port, path: "/api/auth/v1/server", timeout: 3_000, agent: false }, (response) => {
    let text = "";
    response.setEncoding("utf8").on("data", (chunk: string) => { text = (text + chunk).slice(0, 4_096); });
    response.on("error", () => resolve(false)).on("end", () => {
      try { resolve((JSON.parse(text) as { serverId?: unknown }).serverId === serverId); } catch { resolve(false); }
    });
  });
  request.on("timeout", () => request.destroy()).on("error", () => resolve(false)).on("close", () => resolve(false));
});

export async function runAccountServer(args: readonly string[], context: { paths: VoxLoomPaths; json: boolean; stdin?: () => Promise<string>; prompt?: (label: string) => Promise<string | null> }): Promise<CliResult> {
  const { root } = context.paths;
  const [verb = "status", ...rest] = args;
  const values = new Map<string, string>(), flags = new Set<string>();
  const known: Record<string, { values: string[]; flags: string[] }> = {
    status: { values: [], flags: [] }, close: { values: [], flags: [] }, open: { values: ["--origin", "--port", "--name", "--registration"], flags: [] },
    password: { values: ["--username"], flags: ["--password-stdin"] }, invite: { values: ["--days"], flags: [] },
  };
  const allowed = Object.hasOwn(known, verb) ? known[verb]! : null;
  if (allowed === null) throw new Error(`usage: voxloom ${ACCOUNT_SERVER_HELP}`);
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index]!;
    if (allowed.flags.includes(option)) flags.add(option);
    else if (allowed.values.includes(option) && rest[index + 1] !== undefined) values.set(option, rest[index += 1]!);
    else throw new Error(`unknown option ${option.startsWith("--password=") ? "--password" : option} for account-server ${verb}`);
  }
  const answer = (value: Record<string, unknown>, text: string): CliResult => ({ code: 0, stdout: `${context.json ? JSON.stringify(value) : text}\n`, stderr: "" });
  const restart = readEndpointFile(root) === null ? "" : "\nVoxLoom is running; the change applies when it starts again.";
  const username = verb === "password" || verb === "invite" ? undefined : onlyUsername(context.paths), signInAs = username === undefined ? {} : { username };
  const describe = (config: AccountServerConfig | null, note = "", state: { listening?: boolean } = {}): CliResult => answer(
    config === null ? { open: false, ...signInAs } : { open: config.publicOrigin !== null, ...config, ...signInAs, ...state },
    config === null || config.publicOrigin === null ? `Other computers cannot sign in to this voxloom.${note}`
      : `Other computers sign in at ${config.publicOrigin}${username === undefined ? "" : `\n  username:     ${username}`}\n  name:         ${config.name}\n  proxy target: http://127.0.0.1:${config.port}\n  new accounts: ${config.registration === "code" ? "with an invitation code" : "no"}\n  server id:    ${config.serverId}${note}`,
  );

  if (verb === "status") {
    const config = readAccountServer(root);
    if (config === null || config.publicOrigin === null || readEndpointFile(root) === null) return describe(config);
    const up = await listening(config);
    return describe(config, up ? "" : `\n  NOT RUNNING:  nothing of this voxloom answers on port ${config.port}. Start voxloom again; if another program uses the port, choose one with: account-server open --port N`, { listening: up });
  }
  if (verb === "close") return describe(readAccountServer(root) === null ? null : writeAccountServer(root, { publicOrigin: null }), restart);
  if (verb === "open") {
    const current = readAccountServer(root);
    const given = values.get("--origin") ?? current?.publicOrigin ?? null;
    const publicOrigin = given === null ? null : accountServerOrigin(given);
    if (publicOrigin === null) throw new Error("--origin must be https://HOST without a path (http only for this computer itself)");
    const port = values.get("--port"), registration = values.get("--registration"), name = values.get("--name");
    if (port !== undefined && (!/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65_535)) throw new Error("--port must be from 1 to 65535");
    if (registration !== undefined && registration !== "closed" && registration !== "code") throw new Error("--registration must be closed or code");
    if (name !== undefined && (name.trim() === "" || name.length > 80)) throw new Error("--name must have 1 to 80 characters");
    const moved = current?.publicOrigin != null && current.publicOrigin !== publicOrigin ? "\nThe address changed: every computer has to sign in once more." : "";
    return describe(writeAccountServer(root, { publicOrigin, ...(port === undefined ? {} : { port: Number(port) }), ...(registration === undefined ? {} : { registration }), ...(name === undefined ? {} : { name: name.trim() }) }), moved + restart);
  }
  if (verb === "invite") {
    const days = values.get("--days") ?? "7";
    if (!/^\d{1,3}$/u.test(days) || Number(days) < 1) throw new Error("--days must be from 1 to 999");
    if (readAccountServer(root)?.registration !== "code") throw new Error("this server does not take new accounts; first run: voxloom account-server open --registration code");
    const invite = createInvite(root, Number(days) * 24 * HOURS);
    return answer(invite, `${invite.code}\nOne new account, until ${new Date(invite.expiresAt).toISOString()}.`);
  }
  const registry = Registry.open(context.paths.registryDb);
  try {
    const accounts = registry.accounts();
    const users = openAccounts(accounts);
    const username = values.get("--username")?.toLowerCase();
    const user = username === undefined ? users.length === 1 ? users[0]! : null : users.find((candidate) => candidate.username.toLowerCase() === username) ?? null;
    if (user === null) throw new Error(username === undefined ? users.length === 0 ? "there is no account yet; start voxloom up once" : "there are several accounts; name one with --username" : `there is no enabled account ${username}`);
    const password = flags.has("--password-stdin") ? (await (context.stdin ?? (() => Bun.stdin.text()))()).replace(/\r?\n$/u, "") : await (context.prompt ?? readMaskedSecret)(`New password for ${user.username}: `);
    if (password === null) throw new Error("a terminal or --password-stdin is needed");
    if (password.length < 10 || password.length > 256) throw new Error("the password must have 10 to 256 characters");
    await accounts.resetPassword(user.userId, password, localKeyId(root, user.userId));
    return answer({ userId: user.userId, username: user.username }, `The password of ${user.username} is set. Computers that were signed in have to sign in again.`);
  } finally { registry.close(); }
}
