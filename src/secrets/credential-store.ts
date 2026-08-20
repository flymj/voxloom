import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

interface CredentialValue {
  value: string;
  generation: number;
}

interface CredentialDocument {
  schemaVersion: 1;
  values: Record<string, CredentialValue>;
}

function emptyDocument(): CredentialDocument {
  return { schemaVersion: 1, values: {} };
}

function parseDocument(text: string): CredentialDocument {
  const value = JSON.parse(text) as unknown;
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    typeof (value as { values?: unknown }).values !== "object" ||
    (value as { values?: unknown }).values === null
  ) {
    throw new Error("unsupported VoxLoom credential document");
  }

  const values: Record<string, CredentialValue> = {};
  for (const [key, candidate] of Object.entries(
    (value as { values: Record<string, unknown> }).values,
  )) {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      typeof (candidate as { value?: unknown }).value !== "string" ||
      !Number.isInteger((candidate as { generation?: unknown }).generation) ||
      Number((candidate as { generation: number }).generation) < 1
    ) {
      throw new Error(`invalid credential entry ${key}`);
    }
    values[key] = {
      value: (candidate as { value: string }).value,
      generation: (candidate as { generation: number }).generation,
    };
  }
  return { schemaVersion: 1, values };
}

export class CredentialStore {
  private constructor(private readonly path: string) {}

  static open(path: string): CredentialStore {
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    if (existsSync(path)) chmodSync(path, 0o600);
    return new CredentialStore(path);
  }

  private read(): CredentialDocument {
    return existsSync(this.path)
      ? parseDocument(readFileSync(this.path, "utf8"))
      : emptyDocument();
  }

  putDingTalkSecret(ref: string, secret: string): number {
    const normalizedRef = ref.trim();
    const normalizedSecret = secret.trim();
    if (!normalizedRef || normalizedRef.length > 512) {
      throw new Error("credential reference is invalid");
    }
    if (!normalizedSecret || normalizedSecret.length > 16_384) {
      throw new Error("DingTalk ClientSecret is invalid");
    }

    const document = this.read();
    const generation = (document.values[normalizedRef]?.generation ?? 0) + 1;
    document.values[normalizedRef] = { value: normalizedSecret, generation };

    const temporaryPath = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, JSON.stringify(document), {
        encoding: "utf8",
        mode: 0o600,
      });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, this.path);
      chmodSync(this.path, 0o600);
    } catch (error) {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
      throw error;
    }
    return generation;
  }

  getDingTalkSecret(ref: string): CredentialValue {
    const value = this.read().values[ref];
    if (value === undefined) throw new Error(`credential ${ref} is unavailable`);
    return { ...value };
  }
}

export function readInjectedDingTalkSecret(): string | null {
  const value = process.env.VOXLOOM_DINGTALK_CLIENT_SECRET?.trim();
  return value ? value : null;
}

export function redact(value: unknown, secrets: readonly string[]): unknown {
  const ordered = [...new Set(secrets.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );

  function visit(candidate: unknown): unknown {
    if (typeof candidate === "string") {
      return ordered.reduce(
        (text, secret) => text.split(secret).join("[REDACTED]"),
        candidate,
      );
    }
    if (Array.isArray(candidate)) return candidate.map(visit);
    if (candidate !== null && typeof candidate === "object") {
      return Object.fromEntries(
        Object.entries(candidate).map(([key, item]) => [key, visit(item)]),
      );
    }
    return candidate;
  }

  return visit(value);
}
