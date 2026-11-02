// Top-level login is a thin alias of the complete personal login workflow.
import type { CliResult } from "../cli-support.ts";
import { runMy, type MyContext } from "./my/commands.ts";

export interface LoginContext extends MyContext {}

export function runLogin(args: readonly string[], context: LoginContext): Promise<CliResult> {
  return runMy(["login", ...args], context);
}
