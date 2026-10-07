export interface NativeCliPumpState { pending: Uint8Array | null; endAfterDrain: boolean }
export interface NativeCliPumpSocket { write(data: Uint8Array): number; end(): unknown; data: NativeCliPumpState }

/** Bun does not buffer the unwritten tail of a partial write: keep it here and continue from `drain`. */
export function pumpWrite(socket: NativeCliPumpSocket, payload: string, endAfter: boolean): void {
  const state = socket.data;
  let bytes = new TextEncoder().encode(payload);
  if (state.pending === null) {
    const written = Math.max(0, socket.write(bytes));
    if (written >= bytes.length) { if (endAfter) socket.end(); return; }
    bytes = bytes.subarray(written);
  } else {
    const merged = new Uint8Array(state.pending.length + bytes.length);
    merged.set(state.pending, 0);
    merged.set(bytes, state.pending.length);
    bytes = merged;
  }
  state.pending = bytes;
  if (endAfter) state.endAfterDrain = true;
}
export function pumpDrain(socket: NativeCliPumpSocket): void {
  const state = socket.data;
  while (state.pending !== null) {
    const written = Math.max(0, socket.write(state.pending));
    if (written <= 0) return;
    state.pending = written >= state.pending.length ? null : state.pending.subarray(written);
  }
  if (state.endAfterDrain) { state.endAfterDrain = false; socket.end(); }
}
