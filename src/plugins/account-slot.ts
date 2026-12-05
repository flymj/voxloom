/** These opaque ids name owner-local DWS accounts. Never admit a plugin package with this id. */
export function isExtraDwsSlot(key: string): boolean {
  return /^dws-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key);
}
