import { t } from "@/lib/i18n";
import { defaultAddressee } from "../state/cards.ts";
import type { SessionAgent, WorkbenchSessionTeam } from "../transport/types.ts";

/** `@name ` added after what is typed, with a space between unless the text ends in white space already. */
export function withMention(text: string, name: string): string {
  const prefix = text && !text.endsWith(" ") && !text.endsWith("\n") ? " " : "";
  return `${text}${prefix}@${name} `;
}

export function composerPlaceholder(agent: SessionAgent | null, team: WorkbenchSessionTeam | null): string {
  if (!agent) return t("wb.composer.placeholderNone");
  if (agent.isRoom) {
    const answerer = defaultAddressee(agent);
    return answerer ? t("wb.composer.placeholderRoomDefault", { name: answerer.displayName }) : t("wb.composer.placeholderRoom", { name: agent.displayName });
  }
  const target = team ? t("wb.composer.targetTeam", { name: team.name }) : agent.displayName;
  return t("wb.composer.placeholderPlain", { target });
}
