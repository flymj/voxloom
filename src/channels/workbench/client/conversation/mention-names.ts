import { createContext, useContext } from "react";

const NONE: readonly string[] = [];

/** The names Markdown marks as `@mentions` in the open conversation: a room's Agent handles, empty in a one-to-one chat. */
export const MentionNames = createContext<readonly string[]>(NONE);

export function useMentionNames(): readonly string[] {
  return useContext(MentionNames);
}
