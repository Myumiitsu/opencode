#!/usr/bin/env node
// A minimal ACP agent. The prompt text decides what it does.
import { appendFileSync } from "node:fs"
import readline from "node:readline"

const log = (entry) => appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(entry)}\n`)
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const update = (entry) => send({ method: "session/update", params: { sessionId: "fake", update: entry } })
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const waiting = new Map()
let env

const ask = (id, toolCall) =>
  new Promise((resolve) => {
    waiting.set(id, resolve)
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId: "fake",
        toolCall,
        options: [
          { optionId: "yes", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ],
      },
    })
  })

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) return waiting.get(id)?.(result.outcome)
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
  }
  if (method === "session/new" || method === "session/resume") {
    env = Object.fromEntries((params.mcpServers[0]?.env ?? []).map(({ name, value }) => [name, value]))
    log({ method })
    return send({ id, result: { sessionId: params.sessionId ?? "fake" } })
  }
  if (method !== "session/prompt") return send({ id, result: {} })

  log({ method, prompt: params.prompt })
  const text = params.prompt.map((block) => block.text ?? "").join("\n")
  const tool = /ask (\{.*\})/.exec(text)
  if (tool) {
    const call = { toolCallId: "t1", ...JSON.parse(tool[1]) }
    // As agents do, announce the call first and ask with only its ID.
    update({ sessionUpdate: "tool_call", status: "pending", ...call })
    const outcome = await ask("p1", { toolCallId: "t1" })
    log({ method: "asked", outcome: outcome.optionId })
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "ran" })
  }
  if (env.OPENCODE_ACP_BRIDGE_URL && text.includes("use grep")) {
    const reply = await fetch(`${env.OPENCODE_ACP_BRIDGE_URL}/tools/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.OPENCODE_ACP_BRIDGE_TOKEN}` },
      body: JSON.stringify({ name: "grep_extra", arguments: { q: "x" } }),
    }).then((response) => response.json())
    log({ method: "tool-result", text: reply.content[0].text })
  }
  update({ sessionUpdate: "usage_update", used: 10, size: 200000 })
  say("done")
  send({ id, result: { stopReason: "end_turn" } })
})
