import { z } from "zod";

import type { RobotCredential, RobotSecurityMode } from "./dingtalk-robot.ts";

/**
 * Robot webhook credentials live only in the 0600 credential store, under a
 * server-derived reference. The registry keeps metadata plus a generation.
 */
export function notifyRobotSecretRef(robotId: string): string {
  const id = robotId.trim();
  if (!/^[a-zA-Z0-9-]{8,64}$/u.test(id)) throw new Error("robot id is invalid");
  return `notify-robot:${id}`;
}

const documentSchema = z.object({
  schemaVersion: z.literal(1),
  accessToken: z.string().trim().min(8).max(512),
  secret: z.string().trim().min(8).max(512).optional(),
  keyword: z.string().trim().min(1).max(64).optional(),
}).strict();

/** Accept a bare access_token or a full webhook URL and return the token. */
export function parseRobotAccessToken(value: string): string {
  const raw = value.trim();
  if (/^https?:\/\//iu.test(raw)) {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "oapi.dingtalk.com" || url.pathname !== "/robot/send") {
      throw new Error("webhook URL must be https://oapi.dingtalk.com/robot/send?access_token=…");
    }
    const token = url.searchParams.get("access_token")?.trim() ?? "";
    if (token === "") throw new Error("webhook URL has no access_token");
    return token;
  }
  if (!/^[A-Za-z0-9_-]{8,512}$/u.test(raw)) throw new Error("access token is invalid");
  return raw;
}

export function robotCredentialDocument(input: {
  mode: RobotSecurityMode;
  accessToken: string;
  secret?: string;
  keyword?: string;
}): string {
  const accessToken = parseRobotAccessToken(input.accessToken);
  const secret = input.secret?.trim() ?? "";
  const keyword = input.keyword?.trim() ?? "";
  if (input.mode === "sign" && !/^SEC[A-Za-z0-9]{8,}$/u.test(secret)) {
    throw new Error("sign mode requires the robot's SEC… signing secret");
  }
  if (input.mode === "keyword" && keyword === "") throw new Error("keyword mode requires a keyword");
  return JSON.stringify(documentSchema.parse({
    schemaVersion: 1,
    accessToken,
    ...(secret === "" ? {} : { secret }),
    ...(keyword === "" ? {} : { keyword }),
  }));
}

export function parseRobotCredential(value: string): RobotCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("robot credential is not valid JSON");
  }
  const document = documentSchema.parse(parsed);
  return {
    accessToken: document.accessToken,
    ...(document.secret === undefined ? {} : { secret: document.secret }),
    ...(document.keyword === undefined ? {} : { keyword: document.keyword }),
  };
}
