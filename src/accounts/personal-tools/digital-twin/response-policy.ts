import { NO_REPLY, isSilentResult } from "../run-outcome-kind.ts";

/** Only the entire final answer can suppress delivery; mentions in prose are ordinary replies. The rule lives in the core's outcome vocabulary. */
export const TWIN_NO_REPLY = NO_REPLY;
export const isTwinSilentResult = isSilentResult;
