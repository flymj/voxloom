export function parentLinkRunEventsSink(service: { pushRunUserEvents(runRef: string, envelope: unknown): void }) {
  return (envelope: { taskId: string; runRound: number; events: unknown }): void => {
    service.pushRunUserEvents(envelope.taskId, envelope);
  };
}

let runEventsSinkBound: ReturnType<typeof parentLinkRunEventsSink> | null = null;
/**
 * The serve root binds this once its personal service exists; account-worker envelopes then reach pushRunUserEvents.
 * A repeat bind warns and keeps the first binding: two services must never silently steal each other's envelopes.
 * Pass null to unbind before rebinding.
 */
export function bindParentLinkRunEventsSink(service: { pushRunUserEvents(runRef: string, envelope: unknown): void } | null): void {
  if (service === null) { runEventsSinkBound = null; return; }
  if (runEventsSinkBound !== null) {
    console.warn("VoxLoom run events sink is already bound; keeping the first binding (unbind with null first)");
    return;
  }
  runEventsSinkBound = parentLinkRunEventsSink(service);
}

export function parentLinkRunEventsSinkBound(): ReturnType<typeof parentLinkRunEventsSink> | null {
  return runEventsSinkBound;
}
