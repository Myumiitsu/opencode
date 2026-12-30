# ACP agents for OpenCode

Use a local [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent as a model in OpenCode. The
agent runs its own loop, with its own system prompt, tools and sign-in. OpenCode is the client.

## Setup

Install and sign in to the agent with its own tools first. Then add the plugin from a Git URL or a local path
to your OpenCode config:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode/packages/plugins/acp",
      "options": {
        "command": "my-agent",
        "args": ["--acp"],
      },
    },
  ],
}
```

| Option             | Default     | Meaning                                                             |
| ------------------ | ----------- | ------------------------------------------------------------------- |
| `command`          | required    | The ACP agent to run                                                |
| `args`             | `[]`        | Its arguments                                                       |
| `env`              | `{}`        | Extra environment variables                                         |
| `name`             | `ACP agent` | Provider name shown in OpenCode                                     |
| `models`           | `[]`        | Model IDs the agent accepts; without any, its current model is used |
| `input`            | `["text"]`  | Input types to declare, such as `["text", "image", "pdf"]`          |
| `promptLimitBytes` | `200000`    | Largest first prompt when a conversation is replayed                |
| `startTimeoutMs`   | `60000`     | Time allowed to start a session                                     |
| `idleTimeoutMs`    | `600000`    | Idle time before the agent process is stopped (its session is kept) |

## What it does

- Keeps one agent process per OpenCode session, and reopens the agent's session after a restart when the agent
  supports `session/resume`.
- Replays the conversation, limited by size, when a new agent session is needed, for example after compaction.
- Streams text, reasoning, the agent's own tool calls and usage.
- Offers OpenCode's extra tools (skills, subagents, MCP servers, Code Mode) to the agent over a local MCP server.

OpenCode's system prompt is not sent. The only parts passed on are the skill and Code Mode lists, inside those
tools' descriptions. The plugin does not read, store or forward the agent's credentials.

Titles and compaction summaries each start a short-lived agent process, which uses the agent's quota.

## Permissions

When the agent asks permission for one of its own tools, OpenCode's rules decide, and you are prompted where
they say so. Calls whose ACP kind cannot be checked (`other`, `switch_mode`) are refused.

**This only covers what the agent asks about.** ACP cannot force an agent to ask. An agent configured to
auto-approve, or one that does not ask for some tools, runs them without OpenCode's rules. Check your agent's
own permission settings.

**File edits are a common case.** Antigravity (`agy` 1.6.5) edits files in the working folder without asking, so
OpenCode's `edit` rules are never consulted: an `ask` or `deny` rule does not stop those edits. Do not rely on
this plugin to protect files; use version control or a disposable copy.

OpenCode's MCP tools are recognised in a permission request by a title naming both the `opencode` server and
the tool, or by Antigravity's `call_mcp_tool` input. An agent that reports them another way has those requests
checked or refused like its own tools.

## Terms of service

Check that your agent's terms allow using it from a third-party ACP client. Running it through this plugin does
not change what your account is allowed to do.

## Status

Tested on macOS against a scripted ACP agent and against Antigravity 1.6.5 (`gemini-4-neon-low`): chat, a file
edit, approving and denying a shell command, an OpenCode tool, and resuming after a restart. No other real agent
has been tried, and nothing on Linux or Windows.

To try it with Antigravity, set `command` to `agy` and `args` to `["acp", "--include-default-customizations=false"]`.

```bash
bun test
bun typecheck
```
