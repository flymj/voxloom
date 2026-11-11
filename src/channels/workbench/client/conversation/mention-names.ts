import { createContext, useContext } from "react";

const NONE: readonly string[] = [];

/** The names Markdown marks as `@mentions` in the open conversation: its colleagues, empty where nobody can be mentioned. */
export const MentionNames = createContext<readonly string[]>(NONE);

export function useMentionNames(): readonly string[] {
  return useContext(MentionNames);
}
