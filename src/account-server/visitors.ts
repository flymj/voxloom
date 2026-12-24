// Visitor accounts: other people's accounts on somebody's own voxloom (`voxloom up`). Its Agents run as the owner's own OS user, so
// a visitor owns and runs nothing here: they use the Agents that the owner opened to a team, and those requests only chat; and find friends.
// The list holds usernames, which never change, and is written before the account exists: a crash in between cannot leave a full account.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const schema = z.object({ v: z.literal(1), usernames: z.array(z.string().regex(/^[a-z0-9][a-z0-9_.-]{2,63}$/u)).max(10_000) }).strict();

/** The first path segments under the Agent API a visitor may call. Everything else, present and future, is refused. */
export const VISITOR_ROUTES: ReadonlySet<string> = new Set(["events", "friends", "teams"]);
export const VISITOR_REFUSAL = "This is a visitor account: it can use the Agents that were opened to its teams, and has none of its own here.";

export class Visitors {
  readonly #file: string;
  readonly #names: Set<string>;

  /** A list that cannot be read is an error: without it, visitors would be full accounts. */
  constructor(root: string) {
    this.#file = join(resolve(root), "control", "visitors.json");
    let text: string | null = null;
    try { text = readFileSync(this.#file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { this.#names = new Set(text === null ? [] : schema.parse(JSON.parse(text)).usernames); } catch { throw new Error(`${this.#file} is not a valid visitor list; restore it from a backup`); }
  }

  has(username: string): boolean { return this.#names.has(username.toLowerCase()); }

  add(username: string): void {
    const name = username.toLowerCase();
    if (this.#names.has(name)) return;
    this.#write([...this.#names, name]);
    this.#names.add(name);
  }

  /** Only for a name whose account was not made. */
  remove(username: string): void {
    const name = username.toLowerCase();
    if (!this.#names.has(name)) return;
    this.#write([...this.#names].filter((other) => other !== name));
    this.#names.delete(name);
  }

  #write(usernames: string[]): void {
    mkdirSync(join(this.#file, ".."), { recursive: true, mode: 0o700 });
    const temp = `${this.#file}.${randomBytes(6).toString("hex")}.tmp`;
    try { writeFileSync(temp, `${JSON.stringify(schema.parse({ v: 1, usernames }), null, 2)}\n`, { flag: "wx", mode: 0o600 }); renameSync(temp, this.#file); }
    catch (error) { try { unlinkSync(temp); } catch { /* not created */ } throw error; }
  }
}
