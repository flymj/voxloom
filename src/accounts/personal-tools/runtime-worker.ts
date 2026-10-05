import type { openPersonalWorkerConsumer } from "@aerie/agent-core/personal-worker-consumer";

/** The early entry has already taken the fixed descriptors and restored CLOEXEC.
 * These constant bytes attest only transport takeover, never task admission.
 * An exact eight-byte END frame commits terminal close. Extra bytes within the
 * received terminal frame refuse; after close no further frame is accepted. This
 * does not claim to classify bytes a peer attempts to send after terminal close.
 * No runtime journal, catalog, model or execution driver is created here. */
export async function runPersonalRuntimeWorker(channel: ReturnType<typeof openPersonalWorkerConsumer>): Promise<0 | 78> {
  const close = new TextEncoder().encode("VLW1END\n");
  try {
    await channel.write(new TextEncoder().encode("VLW1RDY\nVLW1NA!\n"));
    let offset = 0;
    while (offset < close.length) {
      const bytes = await channel.read();
      if (bytes.length === 0 || bytes.length > close.length - offset) return 78;
      for (const byte of bytes) if (byte !== close[offset++]) return 78;
    }
    return 0;
  } catch { return 78; }
  finally { channel.close(); }
}
