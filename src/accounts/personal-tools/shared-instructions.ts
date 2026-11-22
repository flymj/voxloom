export const GET_SHARED_INSTRUCTIONS = "get_shared_instructions";
export const SET_SHARED_INSTRUCTIONS = "set_shared_instructions";
export const SHARED_INSTRUCTIONS_TOOLS = [GET_SHARED_INSTRUCTIONS, SET_SHARED_INSTRUCTIONS] as const;
export const SHARED_INSTRUCTIONS_FIELD = "sharedInstructions";
// Every approval surface, including the task page, can show this much text in one row.
export const SHARED_INSTRUCTIONS_MAX = 1_200;
export const SHARED_INSTRUCTIONS_SCOPE = "本账号的自我 Agent 和当前及未来的所有自有 Agent，仅限本人私有会话";
