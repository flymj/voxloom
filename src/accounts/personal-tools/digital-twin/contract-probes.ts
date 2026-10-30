/** Exhaustive read-only bootstrap contract. No profile, account or business arguments. */
export const DWS_CONTRACT_PROBES = [
  ["version"], ["event", "consume", "--help"], ["event", "stop", "--help"],
  ["event", "schema", "user_im_message_receive_group", "--flatten"],
  ["event", "schema", "user_im_message_receive_at", "--flatten"],
  ["schema", "--cli-path", "chat +chat-search", "--compact"],
  ["schema", "--cli-path", "chat +messages-reply", "--compact"],
  ["schema", "--cli-path", "contact user search", "--compact"],
] as const;
