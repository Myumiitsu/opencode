import { Model, Provider, type Plugin } from "@opencode/plugin"
import { DEFAULT_MODEL, PLUGIN_ID, PROVIDER_ID, type AcpOptions } from "./constants.ts"

const providerID = Provider.ID.make(PROVIDER_ID)
const SIZES_KEY = "context-sizes"
const DEFAULT_CONTEXT = 200_000

/** Lists the configured models, and keeps the context windows the agent reports. */
export async function registerProvider(ctx: Plugin.Context, options: AcpOptions) {
  const stored = await ctx.storage.get(SIZES_KEY)
  const sizes: Record<string, number> =
    stored && typeof stored === "object" ? { ...(stored as Record<string, number>) } : {}

  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: providerID,
        name: options.name,
        // The agent holds its own sign-in, so there is nothing to connect.
        activation: "enabled",
        package: `aisdk:${PLUGIN_ID}`,
      },
      models: (options.models.length > 0 ? options.models : [DEFAULT_MODEL]).map((id) => ({
        ...Model.Info.default(providerID, Model.ID.make(id)),
        name: id === DEFAULT_MODEL ? options.name : id,
        limit: { context: sizes[id] ?? DEFAULT_CONTEXT, output: 65_536 },
        capabilities: { tools: true, input: [...options.input], output: ["text"] },
        cost: [],
      })),
    })
  })

  return {
    async observeContextSize(modelID: string, size: number): Promise<void> {
      if (sizes[modelID] === size) return
      sizes[modelID] = size
      await ctx.storage.set(SIZES_KEY, { ...sizes })
      await ctx.provider.reload()
    },
  }
}
