import { pluginDefinitionSchema, type PluginDefinition } from "./model.ts";

/** Declaration parsing never imports an adapter or invokes package code. */
export function parsePluginDefinition(value: unknown): PluginDefinition {
  return pluginDefinitionSchema.parse(value);
}
