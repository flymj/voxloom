import type { UserRunEvent } from "./model.ts";

export interface VisibilityFacts {
  conversationKind: "direct" | "group";
  /** Host-verified shared identity session; absent on legacy/private sessions. */
  publicGroupResult?: boolean;
  tainted: boolean;
  epoch: number;
  approvalActive: boolean;
  recipientAddressable: boolean;
}

export type Audience = "initiator" | "conversation" | null;

export function eventAudience(event: UserRunEvent, facts: VisibilityFacts): Audience {
  let audience: Audience;
  if (facts.conversationKind === "group") {
    if (event.kind === "body.start" || event.kind === "body.delta" || event.kind === "body.reset" || event.kind === "body.commit") {
      audience = null;
    } else if (event.kind === "question") {
      audience = facts.tainted ? null : "conversation";
    } else {
      audience = "conversation";
    }
  } else {
    audience = "initiator";
  }
  if (audience === "initiator" && !facts.recipientAddressable) return null;
  return audience;
}

export function recheckAllows(prev: VisibilityFacts, current: VisibilityFacts): boolean {
  return current.approvalActive && prev.epoch === current.epoch && prev.tainted === current.tainted;
}

export function robotAudience(event: UserRunEvent): null {
  void event;
  return null;
}
