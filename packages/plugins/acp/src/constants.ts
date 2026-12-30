export const MCP_SERVER_NAME = "opencode"
export const PLUGIN_ID = "opencode-acp"
export const PROVIDER_ID = "acp"

export const REQUEST_KIND_HEADER = "x-acp-request-kind"
export const SESSION_ID_HEADER = "x-acp-session-id"

export interface AcpOptions {
  /** The ACP agent to run, such as a binary on PATH or an absolute path. */
  readonly command: string
  readonly args: readonly string[]
  /** Added to the environment the agent is started with. */
  readonly env: Readonly<Record<string, string>>
  /** Provider name shown in OpenCode. */
  readonly name: string
  /** Models to list. Without any, the agent's own default is offered. */
  readonly models: readonly string[]
  /** Input types to declare for those models. */
  readonly input: readonly string[]
  /** Largest first prompt, in bytes, when a conversation is replayed to the agent. */
  readonly promptLimitBytes: number
  /** Idle timeout in ms before retiring an inactive session process (default: 10 min). */
  readonly idleTimeoutMs?: number
  /** Time allowed for the agent to start a session (default: 60 s). */
  readonly startTimeoutMs?: number
}

export const DEFAULT_MODEL = "default"

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : []
const positive = (value: unknown) => (typeof value === "number" && value > 0 ? value : undefined)

export function readPluginOptions(raw: Record<string, unknown> = {}): AcpOptions | undefined {
  const command = typeof raw.command === "string" ? raw.command.trim() : ""
  if (!command) return undefined
  const env = raw.env && typeof raw.env === "object" ? Object.entries(raw.env) : []
  const input = strings(raw.input)
  return {
    command,
    args: strings(raw.args),
    env: Object.fromEntries(env.filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "ACP agent",
    models: strings(raw.models),
    input: input.length > 0 ? input : ["text"],
    promptLimitBytes: positive(raw.promptLimitBytes) ?? 200_000,
    idleTimeoutMs: positive(raw.idleTimeoutMs),
    startTimeoutMs: positive(raw.startTimeoutMs),
  }
}
