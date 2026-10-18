import { enabledFeatures, withFeatures } from "../../src/config/features.ts";

/** The default build: the coding pipeline is off, so every Agent runs as a plain general run (no intake). */
export function withoutCodingPipeline<T>(fn: () => T): T {
  return withFeatures(enabledFeatures().filter((feature) => feature !== "coding-pipeline"), fn);
}
