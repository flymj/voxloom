/** Only the entire final answer can suppress delivery; mentions in prose are ordinary replies. */
export const TWIN_NO_REPLY = "NO_REPLY";
export function isTwinSilentResult(text: string): boolean { return text.trim() === TWIN_NO_REPLY; }
