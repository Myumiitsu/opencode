import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { isBridgeTool, offeredTools } from "../src/agent.ts"
import { readPluginOptions } from "../src/constants.ts"
import { questionsFor, type ToolCheck } from "../src/permissions.ts"
import { formatPrompt } from "../src/replay.ts"
import { AcpSessionManager, type StepEvent } from "../src/sessions.ts"

const agent = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url))
const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const tool = (name: string) => ({ type: "function" as const, name, inputSchema: { type: "object" as const } })

let dir: string
let managers: AcpSessionManager[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "opencode-acp-test-"))
  writeFileSync(join(dir, "log"), "")
  managers = []
})
afterEach(async () => {
  await Promise.all(managers.map((manager) => manager.disposeAll()))
  rmSync(dir, { recursive: true, force: true })
})

const log = () =>
  readFileSync(join(dir, "log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

function manage(allow = true) {
  const checks: ToolCheck[] = []
  const stored = new Map<string, unknown>()
  const options = readPluginOptions({ command: process.execPath, args: [agent], env: { FAKE_LOG: join(dir, "log") } })!
  const storage = {
    get: async (key: string) => stored.get(key),
    set: async (key: string, value: unknown) => void stored.set(key, value),
    remove: async (key: string) => void stored.delete(key),
  }
  const create = () => {
    const manager = new AcpSessionManager(dir, options, {
      storage,
      authorize: async (check) => {
        checks.push(check)
        return allow ? { decision: "allow" } : { decision: "deny", reason: "no" }
      },
    })
    managers.push(manager)
    return manager
  }
  return { create, checks }
}

async function step(manager: AcpSessionManager, prompt: LanguageModelV3Prompt, tools = [tool("grep_extra")]) {
  const events: StepEvent[] = []
  await manager.run({ sessionID: "s1", modelId: "default", prompt, tools, emit: (event) => events.push(event) })
  return events
}

describe("ACP sessions", () => {
  test("streams a reply without sending OpenCode's system prompt", async () => {
    const events = await step(manage().create(), [{ role: "system", content: "SECRET SYSTEM" }, user("hello")])
    expect(events).toContainEqual({ type: "text-delta", text: "done" })
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop", usage: { contextSize: 200000 } })
    expect(JSON.stringify(log())).not.toContain("SECRET SYSTEM")
  })

  test.each([
    [true, "yes"],
    [false, "no"],
  ])("asks OpenCode about the agent's own tools (allow=%p)", async (allow, outcome) => {
    const host = manage(allow)
    const events = await step(host.create(), [user('ask {"kind":"execute","rawInput":{"command":"ls"}}')])
    expect(host.checks).toMatchObject([{ name: "execute", args: { command: "ls" } }])
    expect(log()).toContainEqual({ method: "asked", outcome })
    expect(events).toContainEqual(expect.objectContaining({ type: "native-call", toolName: "shell" }))
  })

  test("runs OpenCode's tools through the MCP bridge and resumes the same turn", async () => {
    const manager = manage().create()
    const first = await step(manager, [user("use grep")])
    const call = first.find((event) => event.type === "tool-call")!
    expect(call).toMatchObject({ toolName: "grep_extra", input: '{"q":"x"}' })
    expect(first.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" })

    const second = await step(manager, [
      user("use grep"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "grep_extra", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: call.toolCallId,
            toolName: "grep_extra",
            output: { type: "text", value: "found" },
          },
        ],
      },
    ])
    expect(second.at(-1)).toMatchObject({ type: "finish", reason: "stop" })
    expect(log()).toContainEqual({ method: "tool-result", text: "found" })
  })

  test("reopens the saved agent session after a restart", async () => {
    const host = manage()
    const first = host.create()
    await step(first, [user("hello")])
    await first.disposeAll()
    await step(host.create(), [
      user("hello"),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      user("again"),
    ])
    expect(log().map((entry) => entry.method)).toContain("session/resume")
    expect(log().at(-1).prompt[0].text).not.toContain("hello")
  })
})

describe("permissions", () => {
  test("maps ACP tool kinds and refuses what it does not understand", () => {
    expect(questionsFor("edit", { paths: ["a.txt"] }, "/work")).toMatchObject([
      { action: "edit", resources: ["a.txt"] },
    ])
    expect(questionsFor("read", { paths: ["/etc/hosts"] }, "/work")!.map((q) => q.action)).toEqual([
      "external_directory",
      "read",
    ])
    expect(questionsFor("think", {}, "/work")).toEqual([])
    expect(questionsFor("other", {}, "/work")).toBeUndefined()
    expect(questionsFor("switch_mode", {}, "/work")).toBeUndefined()
    expect(questionsFor("execute", {}, "/work")).toBeUndefined()
  })

  test("only treats a call as OpenCode's own when it names the server and an offered tool", () => {
    const tools = [tool("skill")]
    expect(isBridgeTool({ title: "mcp__opencode__skill", kind: "other" }, tools)).toBe(true)
    expect(isBridgeTool({ title: "skill (opencode MCP Server)" }, tools)).toBe(true)
    expect(isBridgeTool({ title: "mcp__opencode__skill", kind: "execute" }, tools)).toBe(false)
    expect(isBridgeTool({ title: "mcp__opencode__skills_delete" }, tools)).toBe(false)
    expect(isBridgeTool({ title: "skill" }, tools)).toBe(false)
  })

  test("recognises Antigravity's MCP calls by the server and tool in their input", () => {
    const call = (rawInput: object) => ({ name: "call_mcp_tool", kind: "execute", title: "MCP Tool skill", rawInput })
    const tools = [tool("skill")]
    expect(isBridgeTool(call({ ServerName: "opencode", ToolName: "skill" }), tools)).toBe(true)
    expect(isBridgeTool(call({ ServerName: "other", ToolName: "skill" }), tools)).toBe(false)
    expect(isBridgeTool(call({ ServerName: "opencode", ToolName: "shell" }), tools)).toBe(false)
    expect(isBridgeTool({ ...call({ ServerName: "opencode", ToolName: "skill" }), name: "run_command" }, tools)).toBe(
      false,
    )
  })
})

test("keeps a replayed history within the byte limit and the newest message whole", () => {
  const history = Array.from({ length: 50 }, (_, i) => user(`${i} ${"é".repeat(500)}`))
  const blocks = formatPrompt({ name: "x", promptLimitBytes: 5_000 }, [...history, user("latest")], false)
  const text = blocks.map((block) => (block.type === "text" ? block.text : "")).join("")
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(5_000)
  expect(text.endsWith("latest")).toBe(true)
})

test("offers extra tools only, with the skill list on the skill tool", () => {
  const system = { role: "system" as const, content: "RULES\n<available_skills>pdf</available_skills>\nMORE" }
  const offered = offeredTools([tool("read"), tool("skill")], [system])
  expect(offered.map((item) => item.name)).toEqual(["skill"])
  expect(offered[0]!.description).toBe("<available_skills>pdf</available_skills>")
})

test("needs a command", () => {
  expect(readPluginOptions({})).toBeUndefined()
})
