import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process"
import readline from "node:readline"
import { readFileSync } from "node:fs"
import spawn from "cross-spawn"
import {
  agentEnv,
  agentName,
  record,
  toNativeUpdate,
  toolInput,
  type AcpToolCall,
  type NativeToolUpdate,
} from "./agent.ts"
import { PLUGIN_ID, type AcpOptions } from "./constants.ts"

export interface AcpMcpServerConfig {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource"
      readonly resource:
        | { readonly uri: string; readonly mimeType?: string; readonly text: string }
        | { readonly uri: string; readonly mimeType?: string; readonly blob: string }
    }

export interface AcpUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly contextUsed?: number
  readonly contextSize?: number
}

export type AcpUpdateEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "usage"; readonly usage: AcpUsage }
  | { readonly type: "native-tool"; readonly update: NativeToolUpdate }

export interface AgentToolCall {
  readonly id: string
  readonly name: string
  readonly args: Record<string, unknown>
}

export interface AcpClientHost {
  /** Whether a call goes to OpenCode's own tools, which OpenCode checks itself. */
  readonly isBridgeTool: (call: AcpToolCall) => boolean
  /** Decides a tool call that the agent itself asks about. */
  readonly approve: (call: AgentToolCall) => Promise<boolean>
}

export interface AcpPromptResult {
  readonly stopReason: string
  readonly usage?: AcpUsage
}

const START_TIMEOUT_MS = 60_000
const CLIENT_INFO = {
  name: PLUGIN_ID,
  title: "OpenCode",
  version: (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
    .version,
}
/** On Windows a `.cmd` wrapper is the child, so the whole tree has to go. */
function kill(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (process.platform === "win32" && child.pid) execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], () => {})
  else child.kill(signal)
}

/** `exitCode` stays null for a process killed by a signal. */
function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

interface PendingRpc {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

interface PermissionOption {
  readonly optionId: string
  readonly kind: string
}

/**
 * JSON-RPC 2.0 stdio client for an ACP agent.
 * Permission requests for tools served by the plugin's own `opencode` MCP bridge are approved,
 * because OpenCode gates their execution; the host decides about the agent's own tools.
 */
export class AcpClient {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private sessionId: string | undefined
  private resumedSession = false
  private currentModelKey: string | undefined
  private modelConfigId: string | undefined
  private onUpdate: ((event: AcpUpdateEvent) => void) | undefined
  private lines: readline.Interface | undefined
  private stderrTail = ""
  private closed = false

  private readonly cwd: string
  private readonly options: AcpOptions
  private readonly name: string
  private readonly toolCalls = new Map<string, AcpToolCall>()
  private promptCapabilities: { image?: boolean; audio?: boolean; embeddedContext?: boolean } = {}
  private readonly host: AcpClientHost

  constructor(cwd: string, options: AcpOptions, host: AcpClientHost) {
    this.host = host
    this.name = agentName(options)
    this.cwd = cwd
    this.options = options
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== undefined && !hasExited(this.child)
  }

  /** The ID under which the agent saves this conversation. */
  get agentSessionId(): string | undefined {
    return this.sessionId
  }

  /** Whether the agent reopened the requested conversation instead of starting an empty one. */
  get resumed(): boolean {
    return this.resumedSession
  }

  setUpdateHandler(handler: ((event: AcpUpdateEvent) => void) | undefined): void {
    this.onUpdate = handler
  }

  async start(mcpServers: readonly AcpMcpServerConfig[], resumeSessionId?: string): Promise<void> {
    if (this.child) return
    const child = spawn(this.options.command, [...this.options.args], {
      cwd: this.cwd,
      env: agentEnv(this.options),
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams
    this.child = child

    // A write to a process that just died raises EPIPE, which would otherwise crash the host.
    child.stdin.on("error", () => {})

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on("line", (line) => this.handleLine(line))
    this.lines = rl
    // "close" rather than "exit", so replies still in the pipe are read first.
    child.once("close", () => rl.close())

    // Always drain stderr into a small ring buffer so the child process can never block on a full pipe.
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })

    child.on("exit", (code, signal) => {
      this.closed = true
      const detail = this.stderrTail.trim().slice(-240)
      const suffix = detail ? `: ${detail}` : ""
      const reason = new Error(
        `${this.name} acp exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
      )
      for (const entry of this.pending.values()) {
        entry.reject(reason)
      }
      this.pending.clear()
    })

    child.on("error", (error) => {
      this.closed = true
      for (const entry of this.pending.values()) {
        entry.reject(error instanceof Error ? error : new Error(String(error)))
      }
      this.pending.clear()
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      const limit = this.options.startTimeoutMs ?? START_TIMEOUT_MS
      timer = setTimeout(
        () => reject(new Error(`${this.name} acp did not start within ${limit / 1000} seconds`)),
        limit,
      )
    })
    try {
      await Promise.race([this.handshake(mcpServers, resumeSessionId), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private async handshake(mcpServers: readonly AcpMcpServerConfig[], resumeSessionId?: string): Promise<void> {
    const init = (await this.rpc("initialize", {
      protocolVersion: 1,
      clientInfo: CLIENT_INFO,
      clientCapabilities: {},
    })) as {
      protocolVersion?: number
      agentCapabilities?: {
        sessionCapabilities?: { resume?: unknown }
        promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }
      }
    }
    if (init?.protocolVersion !== 1) {
      throw new Error(`Unsupported ${this.name} ACP protocolVersion: ${String(init?.protocolVersion)}`)
    }

    this.promptCapabilities = init.agentCapabilities?.promptCapabilities ?? {}

    if (resumeSessionId && init.agentCapabilities?.sessionCapabilities?.resume) {
      try {
        const resumed = await this.rpc("session/resume", {
          sessionId: resumeSessionId,
          cwd: this.cwd,
          mcpServers,
        })
        this.sessionId = resumeSessionId
        this.modelConfigId = (
          resumed as { configOptions?: ReadonlyArray<{ id?: string; category?: string }> } | undefined
        )?.configOptions?.find((option) => option.category === "model")?.id
        this.resumedSession = true
        return
      } catch {
        // The saved conversation is gone or unreadable; start a new one.
      }
    }

    const created = (await this.rpc("session/new", {
      cwd: this.cwd,
      mcpServers,
    })) as { sessionId?: string; configOptions?: ReadonlyArray<{ id?: string; category?: string }> }
    if (!created?.sessionId) {
      throw new Error(`${this.name} ACP session/new did not return a sessionId`)
    }
    this.sessionId = created.sessionId
    this.modelConfigId = created.configOptions?.find((option) => option.category === "model")?.id
  }

  /** Selects a model through the session's `model` option, or the older `session/set_model`. */
  async ensureModel(modelId: string): Promise<void> {
    if (!this.sessionId) throw new Error("ACP session not started")
    if (this.currentModelKey === modelId) return
    if (this.modelConfigId) {
      await this.rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.modelConfigId,
        value: modelId,
      })
    } else {
      await this.rpc("session/set_model", { sessionId: this.sessionId, modelId })
    }
    this.currentModelKey = modelId
  }

  cancel(): void {
    if (this.sessionId && this.isAlive) {
      this.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId },
      })
    }
  }

  async prompt(prompt: string | readonly AcpContentBlock[], signal?: AbortSignal): Promise<AcpPromptResult> {
    if (!this.sessionId) throw new Error("ACP session not started")
    if (signal?.aborted) {
      throw new Error("Aborted")
    }

    const given: readonly AcpContentBlock[] = typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt
    const supported = given.map((block) => this.accepted(block))
    const blocks: readonly AcpContentBlock[] = supported.length > 0 ? supported : [{ type: "text", text: "" }]

    const onAbort = () => {
      this.cancel()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const result = (await this.rpc("session/prompt", {
        sessionId: this.sessionId,
        prompt: blocks,
      })) as { stopReason?: string; usage?: Record<string, unknown> }
      return {
        stopReason: result?.stopReason ?? "end_turn",
        usage: parseAcpUsage(result?.usage),
      }
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  /** Agents reject content they did not advertise, which would fail the whole turn. */
  private accepted(block: AcpContentBlock): AcpContentBlock {
    if (block.type === "text") return block
    if (block.type === "image" && this.promptCapabilities.image) return block
    if (block.type === "audio" && this.promptCapabilities.audio) return block
    if (block.type === "resource") {
      if (this.promptCapabilities.embeddedContext) return block
      if ("text" in block.resource) return { type: "text", text: `${block.resource.uri}:\n${block.resource.text}` }
    }
    return { type: "text", text: `[Attachment omitted: ${this.name} does not accept ${block.type} input]` }
  }

  async stop(): Promise<void> {
    this.closed = true
    const child = this.child
    this.child = undefined
    if (!child) return

    try {
      child.stdin.end()
    } catch {
      // ignore
    }

    await new Promise<void>((resolve) => {
      let killTimer: ReturnType<typeof setTimeout> | undefined
      if (hasExited(child)) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        try {
          kill(child, "SIGTERM")
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            kill(child, "SIGKILL")
          } catch {
            // ignore
          }
          resolve()
        }, 2_000)
        killTimer.unref?.()
      }, 1_500)
      timer.unref?.()
      child.once("exit", () => {
        clearTimeout(timer)
        clearTimeout(killTimer)
        resolve()
      })
    })
    this.lines?.close()
    this.lines = undefined
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.child || this.closed) return
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`Cannot send ACP ${method}: worker is closed`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject })
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: Record<string, unknown>
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      return
    }
    if (message.jsonrpc !== "2.0") return

    // Incoming request or notification from the agent
    if (typeof message.method === "string") {
      if (message.id !== undefined && message.id !== null) {
        this.handleServerRequest(message.id, message.method, (message.params ?? {}) as Record<string, unknown>)
      } else {
        this.handleNotification(message.method, (message.params ?? {}) as Record<string, unknown>)
      }
      return
    }

    // Response to our RPC call
    const id = typeof message.id === "number" ? message.id : undefined
    if (id === undefined) return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)

    if (message.error && typeof message.error === "object") {
      const err = message.error as { code?: number; message?: string }
      const detail = `ACP ${entry.method} failed (${err.code ?? "unknown"}): ${err.message ?? "error"}`
      const signedOut = /authentication required/i.test(err.message ?? "")
      entry.reject(
        new Error(signedOut ? `Sign in with ${this.name} in your terminal, then try again. (${detail})` : detail),
      )
      return
    }
    entry.resolve(message.result)
  }

  private handleServerRequest(id: unknown, method: string, params: Record<string, unknown>): void {
    if (method === "session/request_permission") {
      const toolCall = this.mergeToolCall(params.toolCall)
      const options = Array.isArray(params.options) ? (params.options as PermissionOption[]) : []
      const answer = (allowed: boolean) => {
        const chosen = options.find((opt) => opt.kind === (allowed ? "allow_once" : "reject_once"))
        const outcome = chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" }
        this.send({ jsonrpc: "2.0", id, result: { outcome } })
      }
      if (this.host.isBridgeTool(toolCall)) return answer(true)
      this.host
        .approve({ id: toolCall.toolCallId ?? "", name: toolCall.kind ?? "other", args: toolInput(toolCall) })
        .then(answer, () => answer(false))
      return
    }

    this.send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    })
  }

  /** Updates and permission requests carry only the fields that changed. */
  private mergeToolCall(value: unknown): AcpToolCall {
    const next = record(value) as AcpToolCall
    if (!next.toolCallId) return next
    const known = Object.fromEntries(Object.entries(next).filter(([, field]) => field !== null && field !== undefined))
    const merged: AcpToolCall = { ...this.toolCalls.get(next.toolCallId), ...known }
    this.toolCalls.set(next.toolCallId, merged)
    return merged
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return
    if (this.sessionId && params.sessionId !== this.sessionId) return
    const update = (params.update ?? {}) as {
      sessionUpdate?: string
      content?: { type?: string; text?: string }
      used?: unknown
      size?: unknown
    }

    if (update.sessionUpdate === "usage_update") {
      const usage = parseAcpUsage(undefined, update.used, update.size)
      if (usage) {
        this.onUpdate?.({ type: "usage", usage })
      }
      return
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const call = this.mergeToolCall(update)
      if (this.host.isBridgeTool(call)) return
      const native = toNativeUpdate(call)
      if (native) this.onUpdate?.({ type: "native-tool", update: native })
      return
    }

    const text = update.content?.text
    if (typeof text !== "string" || text.length === 0) return

    if (update.sessionUpdate === "agent_message_chunk") {
      this.onUpdate?.({ type: "text-delta", text })
    } else if (
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "thought_chunk" ||
      update.sessionUpdate === "reasoning_chunk"
    ) {
      this.onUpdate?.({ type: "reasoning-delta", text })
    }
  }
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

export function parseAcpUsage(
  raw: Record<string, unknown> | undefined,
  contextUsedRaw?: unknown,
  contextSizeRaw?: unknown,
): AcpUsage | undefined {
  const inputTokens = asNonNegativeInt(raw?.inputTokens)
  const outputTokens = asNonNegativeInt(raw?.outputTokens)
  const cachedReadTokens = asNonNegativeInt(raw?.cachedReadTokens)
  const cachedWriteTokens = asNonNegativeInt(raw?.cachedWriteTokens)
  const thoughtTokens = asNonNegativeInt(raw?.thoughtTokens)
  const totalTokens = asNonNegativeInt(raw?.totalTokens)
  const contextUsed = asNonNegativeInt(contextUsedRaw)
  const contextSize = asNonNegativeInt(contextSizeRaw)

  const hasTurnCounts =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cachedReadTokens !== undefined ||
    cachedWriteTokens !== undefined ||
    thoughtTokens !== undefined ||
    totalTokens !== undefined

  if (!hasTurnCounts && (contextUsed === undefined || contextUsed === 0)) {
    return undefined
  }

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    contextUsed,
    contextSize,
  }
}
