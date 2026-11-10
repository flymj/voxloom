import type { FeatureContext } from "../types.ts";

/** Retry a transient catalog GET once. Wait briefly before recovery; never replay commands, authentication failures or malformed receipts. */
export async function readCatalog(ctx: Pick<FeatureContext, "request">, path: string, guard: () => void): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    guard();
    try {
      const value = await ctx.request(path); guard(); return value;
    } catch (error) {
      guard();
      const status = (error as { status?: number } | null)?.status;
      const code = (error as { code?: string } | null)?.code;
      if (attempt > 0 || !([408, 502, 503, 504].includes(status ?? -1) || status === 0 && code === "network_error")) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 300));
      guard();
    }
  }
}
