import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID, PROVIDER_ID, readPluginOptions, REQUEST_KIND_HEADER, SESSION_ID_HEADER } from "./src/constants.ts"
import { AcpLanguageModel } from "./src/language-model.ts"
import { createAuthorizer } from "./src/permissions.ts"
import { registerProvider } from "./src/provider.ts"
import { AcpSessionManager } from "./src/sessions.ts"

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const options = readPluginOptions(ctx.options as Record<string, unknown> | undefined)
    if (!options) {
      console.warn(`[${PLUGIN_ID}] set the "command" option to the ACP agent to run`)
      return
    }

    const provider = await registerProvider(ctx, options)
    const sessions = new AcpSessionManager(ctx.location.directory, options, {
      storage: ctx.storage,
      authorize: createAuthorizer(ctx),
      onContextSize: (modelID, size) => {
        void provider.observeContextSize(modelID, size).catch((error) => {
          console.warn(`[${PLUGIN_ID}] could not save the context size:`, error)
        })
      },
    })

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PLUGIN_ID) return
        event.sdk = { languageModel: (modelID: string) => new AcpLanguageModel(modelID, sessions) }
      },
      { providerID: PROVIDER_ID },
    )
    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers[REQUEST_KIND_HEADER] = event.kind
        if (event.sessionID) event.headers[SESSION_ID_HEADER] = event.sessionID
      },
      { providerID: PROVIDER_ID },
    )
    // Replaying a whole agent turn on a sign-in or quota error would only repeat it.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    const controller = new AbortController()
    void (async () => {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.inbox.enqueued",
          ],
          signal: controller.signal,
        })
        for await (const event of stream) {
          if (controller.signal.aborted) break
          if (event.type === "session.inbox.enqueued") {
            if (event.data.item.type === "user" && event.data.item.delivery === "steer")
              sessions.steer(event.data.sessionID)
          } else if (event.type === "session.deleted") void sessions.forget(event.data.sessionID)
          else if (event.type === "session.execution.interrupted") void sessions.interrupted(event.data.sessionID)
          else sessions.idle(event.data.sessionID)
        }
      } catch {
        // Subscription closed on plugin unload.
      }
    })()

    return async () => {
      controller.abort()
      await sessions.disposeAll()
    }
  },
})
