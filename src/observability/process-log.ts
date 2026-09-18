import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

const MAX_LOG_BYTES = 4 * 1024 * 1024;

export function processLogFile(root: string): string {
  return join(root, "logs", "voxloom.log");
}

export function appendProcessLog(root: string, line: string): void {
  try {
    const dir = join(root, "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = processLogFile(root);
    if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
      renameSync(file, `${file}.1`);
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    return;
  }
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function installProcessLogMirror(root: string): void {
  const originalLog = console.log.bind(console);
  const originalError = console.error.bind(console);
  console.log = (...args: unknown[]) => {
    appendProcessLog(root, `INFO ${args.map(stringify).join(" ")}`);
    originalLog(...args);
  };
  console.error = (...args: unknown[]) => {
    appendProcessLog(root, `ERROR ${args.map(stringify).join(" ")}`);
    originalError(...args);
  };
}

export function tailProcessLog(root: string, lines: number): string[] {
  const file = processLogFile(root);
  if (!existsSync(file)) return [];
  const wanted = Math.max(1, Math.min(2000, Math.floor(lines)));
  const content = readFileSync(file, "utf8");
  const all = content.split("\n");
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  return all.slice(-wanted);
}
