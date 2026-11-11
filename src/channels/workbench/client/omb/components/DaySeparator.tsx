// Adapted from OpenMausBot src/components/DaySeparator.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// The day line between a conversation's days.
export function DaySeparator({ label }: { label: string }) {
  return <div role="separator" className="pt-5 pb-1 text-center text-[13px] leading-[18px] text-ink-secondary">{label}</div>;
}
