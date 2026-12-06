/** The sidebar needs only the public, read-only group-search shortcut. */
export const DWS_GROUP_PAGE_PROBE = ["schema", "--cli-path", "chat search", "--compact"] as const;
export const DWS_GROUP_SEARCH_PROBE = ["schema", "--cli-path", "chat +chat-search", "--compact"] as const;

/** Exhaustive read-only bootstrap contract. No profile, account or business arguments. */
export const DWS_CONTRACT_PROBES = [
  ["event", "consume", "--help"], ["event", "stop", "--help"],
  ["event", "schema", "user_im_message_receive_group", "--flatten"],
  ["event", "schema", "user_im_message_receive_at", "--flatten"],
  DWS_GROUP_SEARCH_PROBE,
  ["schema", "--cli-path", "chat +messages-reply", "--compact"],
  ["schema", "--cli-path", "contact user search", "--compact"],
] as const;

/** Older engines could leave an armed cleanup metadata intent for `version`. Its hash must
 * remain recognizable when reconciling that intent, without issuing a new probe today. */
export const DWS_RECORDED_CLEANUP_PROBES = [...DWS_CONTRACT_PROBES, ["version"]] as const;

/** Only this metadata can run before a twin contract is proven; never a business verb. */
export function isDwsTwinContractProbe(argv:readonly string[]):boolean {
  return [...DWS_CONTRACT_PROBES,DWS_GROUP_PAGE_PROBE].some(row=>row.length===argv.length && row.every((arg,i)=>arg===argv[i]));
}
