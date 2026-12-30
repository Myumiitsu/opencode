import path from "node:path"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { MCP_SERVER_NAME, type AcpOptions } from "./constants.ts"
import { toBridgeToolName } from "./tool-bridge.ts"

export type NativeStatus = "running" | "completed" | "failed"

/** A call to one of the agent's own tools, as reported over ACP. */
export interface NativeToolUpdate {
  readonly id: string
  /** The ACP tool kind, such as `edit` or `execute`. */
  readonly name: string
  readonly input: Record<string, unknown>
  readonly status: NativeStatus
  readonly output: string
}

/** The fields of an ACP tool call, merged over its updates. */
export interface AcpToolCall {
  readonly toolCallId?: string
  /** Not part of ACP, but some agents send their own name for the tool. */
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: ReadonlyArray<{ readonly path?: string }>
  readonly content?: ReadonlyArray<{
    readonly type?: string
    readonly path?: string
    readonly content?: { readonly text?: string }
  }>
}

/** OpenCode tools that every coding agent has its own version of. */
const REPLACED = new Set([
  "read",
  "write",
  "edit",
  "patch",
  "apply_patch",
  "grep",
  "glob",
  "shell",
  "bash",
  "websearch",
  "webfetch",
])

/** Calls of these kinds are waited for, so a step shows them beside OpenCode's own calls. */
export const STEP_HOLDING_KINDS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "fetch",
])

/**
 * OpenCode's extra tools. It lists skills and Code Mode functions in its system prompt, which is not
 * sent to the agent, so those two lists go into the descriptions of the tools that use them.
 */
export function offeredTools(
  tools: readonly LanguageModelV3FunctionTool[],
  prompt: LanguageModelV3Prompt,
): LanguageModelV3FunctionTool[] {
  const system = prompt.flatMap((message) => (message.role === "system" ? [message.content] : [])).join("\n\n")
  const lists: Record<string, string | undefined> = {
    skill: /<available_skills>[\s\S]*?<\/available_skills>/.exec(system)?.[0],
    execute: /^# Code Mode\n[\s\S]*?(?=\nSkills provide |\nInstructions from: |\n# |(?![\s\S]))/m.exec(system)?.[0],
  }
  return tools
    .filter((tool) => !REPLACED.has(tool.name))
    .map((tool) =>
      lists[tool.name] ? { ...tool, description: `${tool.description ?? ""}\n\n${lists[tool.name]}`.trim() } : tool,
    )
}

/**
 * Whether a call goes to OpenCode's own MCP server, where OpenCode checks and runs the tool itself.
 * ACP has no field for the server, so the title has to name both the server and an offered tool.
 * Antigravity (`agy`) instead reports a `call_mcp_tool` call that names them in its input.
 */
export function isBridgeTool(call: AcpToolCall, tools: readonly LanguageModelV3FunctionTool[]): boolean {
  if (call.name === "call_mcp_tool") {
    const input = record(call.rawInput)
    return input.ServerName === MCP_SERVER_NAME && tools.some((tool) => toBridgeToolName(tool.name) === input.ToolName)
  }
  if (call.kind !== undefined && call.kind !== "other") return false
  const title = call.title ?? ""
  return tools.some((tool) => {
    const name = toBridgeToolName(tool.name)
    const forms = [
      `mcp__${MCP_SERVER_NAME}__${name}`,
      `mcp_${MCP_SERVER_NAME}_${name}`,
      `${name} (${MCP_SERVER_NAME} MCP Server)`,
      `${MCP_SERVER_NAME}.${name}`,
    ]
    return forms.some((form) => title === form || title.startsWith(`${form}:`) || title.startsWith(`${form} `))
  })
}

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** Gives a call the fields OpenCode's permission checks and interface know. */
export function toolInput(call: AcpToolCall): Record<string, unknown> {
  const raw = record(call.rawInput)
  const paths = (call.locations ?? []).flatMap((location) => (location.path ? [location.path] : []))
  return { ...raw, title: call.title ?? "", paths }
}

export function toNativeUpdate(call: AcpToolCall): NativeToolUpdate | undefined {
  if (!call.toolCallId) return undefined
  const status = call.status === "completed" || call.status === "failed" ? call.status : "running"
  return {
    id: call.toolCallId,
    name: call.kind ?? "other",
    input: toolInput(call),
    status,
    output: status === "running" ? "" : renderOutput(call),
  }
}

export function displayTool(kind: string, input: Record<string, unknown>) {
  const paths = Array.isArray(input.paths) ? input.paths : []
  const file = String(paths[0] ?? input.path ?? input.file_path ?? input.title ?? "")
  if (kind === "read") return { toolName: "read", input: { path: file } }
  if (kind === "execute") return { toolName: "shell", input: { command: commandOf(input) } }
  return { toolName: kind, input: file ? { path: file, ...input } : input }
}

export function commandOf(input: Record<string, unknown>): string {
  const command = input.command ?? input.cmd
  if (Array.isArray(command)) return command.join(" ")
  return typeof command === "string" && command ? command : String(input.title ?? "")
}

function renderOutput(call: AcpToolCall): string {
  if (typeof call.rawOutput === "string") return call.rawOutput
  const texts = (call.content ?? [])
    .map((item) => (item.type === "diff" ? `Updated ${item.path}` : (item.content?.text ?? "")))
    .filter(Boolean)
  if (texts.length > 0) return texts.join("\n")
  return call.rawOutput ? JSON.stringify(call.rawOutput) : "Done"
}

/** The environment the agent is started with. */
export const agentEnv = (options: AcpOptions): NodeJS.ProcessEnv => ({ ...process.env, ...options.env })

/** The command's short name, used in messages. */
export const agentName = (options: AcpOptions) => path.basename(options.command).replace(/\.(exe|cmd|bat)$/i, "")
