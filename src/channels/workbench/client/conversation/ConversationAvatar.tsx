import { Users } from "lucide-react";
import { InitialsAvatar } from "@/components/InitialsAvatar";
import { cn } from "@/lib/cn";
import { avatarMark, avatarTone } from "../state/selectors.ts";

export type AvatarKind = "agent" | "room" | "team";

export function ConversationAvatar({ kind, id, name, busy = false, size = 24 }: { kind: AvatarKind; id: string; name: string; busy?: boolean; size?: number }) {
  if (kind === "team") {
    return <InitialsAvatar initials="" size={size} fallback={<Users size={Math.round(size * 0.66)} strokeWidth={1.75} />} className="bg-accent/15 text-accent-text" />;
  }
  if (kind === "room") {
    return <InitialsAvatar initials="#" size={size} className="rounded-md bg-inset text-ink-secondary ring-1 ring-inset ring-hairline/60 font-bold" />;
  }
  return (
    <InitialsAvatar
      initials={avatarMark(name)}
      size={size}
      fontSize={Math.round(size * 0.5)}
      className={cn("font-bold text-app", busy && "ring-2 ring-accent")}
      style={{ background: avatarTone(id) }}
    />
  );
}
