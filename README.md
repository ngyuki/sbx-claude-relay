# sbx-claude-relay

English | [日本語](README_jp.md)

A stdio MCP server that lets Claude Code on the host use Claude Code running inside Docker Sandboxes (`sbx`) as a persistent sub agent.

The Claude Code on the host (the main agent) hands work to the Claude Code inside the sandbox (the sub agent) just by calling MCP tools. The sub agent stays running with its conversation context, so you can have multi-turn exchanges with it: follow-up instructions, questions, reviews, and discussions.

## How it works

```text
Host
  Claude Code (Main Agent)
      |
      | MCP (stdio)
      v
  sbx-claude-relay (MCP server, Node + Claude Agent SDK)
      |
      | sbx exec -i ... claude -p --input-format stream-json --output-format stream-json
      | (stdin / stdout only)
      v
  Docker Sandbox (sbx)
    Claude Code (Sub Agent, persistent process)
```

- Claude Code on the host starts this MCP server as a child process
- The MCP server drives the sub agent with the Claude Agent SDK. It replaces the SDK's process launch with `spawnClaudeCodeProcess` and starts claude inside the sandbox through `sbx exec -i`
- The sub agent's claude stays running in stream-json mode and handles multiple turns in a single process
- The only channel between the host and the sandbox is the stdin/stdout of `sbx exec`

## Security

Keeping the isolation provided by sbx comes first.

- The host and the sandbox communicate only through the stdin/stdout of `sbx exec`. No ports are published, and sbx's network restrictions are not relaxed
- There is no path for the sandbox to call commands on the host. Agent SDK hooks and in-process MCP tools run on the host, so they are not used
- The host's environment variables, credentials, and `~/.claude/` are not passed to the sandbox. claude inside the sandbox uses sbx's standard authentication
- The sub agent can modify the directories mounted into the sandbox. See "Creating the sandbox" for what to watch out for when the mounts contain things the host runs
- Output from the sub agent is treated as untrusted data
    - MCP responses return it in `untrusted_sub_agent_output`, and the MCP tool descriptions say so
    - It is never run as a host command
    - The watch pane strips control characters before displaying it
- The MCP server's `canUseTool` decides on the sub agent's tool use. By default everything is allowed (isolation is left to sbx), and only the tools listed in `SBX_RELAY_DENY_TOOLS` are denied
    - Listed tools are also removed from the sub agent's tool list
    - Even with a tool denied, the same thing can be done with another tool such as `Bash`. To reliably prevent writes, use sbx's mount settings
- The main agent reads and acts on the sub agent's answers. The risk of prompt injection through instructions in those answers remains

## Installation

Node.js 22.18 or later is required. With [mise](https://mise.jdx.dev/), you can install it from the GitHub release.

```sh
mise use -g github:ngyuki/sbx-claude-relay
```

To install it manually, download `sbx-claude-relay-<tag>.tar.gz` from the [releases page](https://github.com/ngyuki/sbx-claude-relay/releases), extract it, and put the `sbx-claude-relay` inside it in a directory on your `PATH`.

```sh
tar -xzf sbx-claude-relay-v0.0.1.tar.gz -C ~/.local/bin sbx-claude-relay
```

Either way installs the `sbx-claude-relay` command, a single JavaScript file that runs with the `node` on `PATH`. The file bundles the dependencies, including Anthropic's Claude Agent SDK. The bundled third-party code is subject to its own licenses, which are included in `THIRD_PARTY_LICENSES` in the archive.

## Creating the sandbox

Put an `sbxenv.yaml` in the repository where you want to run the sub agent, and run the following command at the root of that repository.

```sh
sbx env create
```

An example `sbxenv.yaml`:

```yaml
schemaVersion: "1"
agent: claude
workspace: ${{ env.projectDir }}
additionalWorkspaces:
  # Mount what the host runs on top of the workspace as read-only
  - path: ${{ env.projectDir }}/.mcp.json
    readOnly: true
  - path: ${{ env.projectDir }}/.claude
    readOnly: true
  - path: ${{ env.projectDir }}/.git/hooks
    readOnly: true
```

- Log in to claude inside the sandbox once beforehand

When writing `sbxenv.yaml`, keep the following in mind.

- Specify `agent: claude`. The sub agent is started with the `claude` command inside the sandbox
- You can omit `name`. Without it, the sandbox name becomes `<agent>-<directory name>` (for example `claude-myrepo`). The MCP server determines the sandbox name with the same rule (see "Registration")
- The sub agent can modify mounted directories. If things the host runs (sbx-claude-relay itself, `.mcp.json`, `.claude/`, git hooks, npm scripts, and so on) are inside a mount, changes made by the sub agent may end up running on the host
    - Always keep sbx-claude-relay itself outside the mounts, because the host runs it directly as an MCP server. When installed with mise, it is placed in mise's install directory
    - If you mount the whole repository, the sub agent can also modify `.mcp.json`, `.claude/`, git hooks, and npm scripts. Mount them on top with `readOnly: true` under `additionalWorkspaces` as in the example above, or review the changes before using them on the host. You can also mount only the directories that need to be writable as writable
    - The paths listed under `additionalWorkspaces` must exist on the host. Remove the ones your repository does not have from the example
    - Mount directories the sub agent only needs to read under `additionalWorkspaces` with `readOnly: true`

### Clone mode

With the following `workspace` (or `sbx env create --clone`), the sub agent works on a private clone inside the sandbox instead of the files on the host.

```yaml
workspace:
  path: ${{ env.projectDir }}
  clone: true
```

- The clone is placed at the same path as on the host, so you can pass a host path as `cwd` of `start`
- The clone contains only what was committed when the sandbox was created. Uncommitted changes and worktrees created on the host later are not in it
- Changes made by the sub agent do not appear in the working tree on the host. Have it commit them, then run `git fetch sandbox-<sandbox name>` on the host to receive them. Review the changes before merging them
- The host repository is mounted read-only at `/run/sandbox/source`. The sub agent can also read untracked files and files listed in `.gitignore` (such as `.env`)
- Paths inside the clone cannot be listed under `additionalWorkspaces`
- Using a `path` other than the repository root has not been tested

## Registration

Register the MCP server in `.mcp.json` of the repository where you want to use the sub agent.

```json
{
  "mcpServers": {
    "sbx-claude-relay": {
      "type": "stdio",
      "command": "sbx-claude-relay",
      "env": {
        "SBX_RELAY_SANDBOX": "example-project"
      }
    }
  }
}
```

- Claude Code must find the `sbx-claude-relay` command on its `PATH`. When installed with mise, start Claude Code from a shell where mise is activated, or add mise's shims directory to `PATH`
- The example sets the target sandbox name with `SBX_RELAY_SANDBOX`. If `SBX_RELAY_SANDBOX` is unset or empty, the `name` in `sbxenv.yaml` in the directory where Claude Code was started (or `CLAUDE_PROJECT_DIR` if it is not empty) is used. If there is no `name` or no `sbxenv.yaml`, the name is `<agent>-<directory name>`, the same rule as `sbx env create`
    - If you changed the name with `sbx env create --name`, or `name` uses an expression (`${{ ... }}`), set it with `SBX_RELAY_SANDBOX`
    - The chosen name can be checked in `sandbox` and `sandbox_source` of the `status` MCP tool

Settings can be changed with environment variables. When a variable is unset or empty, the default is used.

| Variable                     | Default             | Description                                                                                |
|------------------------------|---------------------|--------------------------------------------------------------------------------------------|
| `SBX_RELAY_SANDBOX`          | (automatic)         | Target sandbox name                                                                        |
| `SBX_RELAY_MODEL`            | `claude-sonnet-5-5` | Default model of the sub agent                                                             |
| `SBX_RELAY_DENY_TOOLS`       | (none)              | Tool names the sub agent may not use (comma-separated, for example `WebFetch,WebSearch`)   |
| `SBX_RELAY_MAX_WAIT_SECONDS` | `600`               | Upper limit in seconds that `send` and `wait` wait                                         |
| `SBX_RELAY_WATCH_SPLIT_ARGS` | `-d -v -l 30% -b`   | Options for the `tmux split-window` that opens the watch pane (for example `-d -h -l 40%`) |

The command also takes these arguments.

| Argument      | Description                                          |
|---------------|------------------------------------------------------|
| `--no-skills` | Do not serve the [skill](#skill) from the MCP server |
| `--version`   | Print the version and exit                           |

## Skill

A skill (`skills/sbx-claude-relay/SKILL.md`) is provided so that the main agent uses the MCP tools correctly. It covers how to wait, how to handle results, what to do on errors, and so on.

The MCP server serves this skill itself, so there is nothing to install. In Claude Code it appears as `/sbx-claude-relay:sbx-claude-relay` (the part before the colon is the server name in the registration).

- It needs Claude Code v2.1.331 or later
- It is not available in `claude -p`, the Agent SDK, or when `ANTHROPIC_BASE_URL` points elsewhere. On Team and Enterprise plans it is off by default
- Depending on the permission mode, Claude Code asks for confirmation when Claude loads the skill
- To turn it off, add `--no-skills` to the arguments (`"args": ["--no-skills"]`)

Where the skill cannot be served over MCP, install it with `npx skills` or `gh skill`. If you install it this way in Claude Code as well, the same skill shows up twice, so add `--no-skills`.

```sh
npx skills add ngyuki/sbx-claude-relay -g
# or
gh skill install ngyuki/sbx-claude-relay --all --scope user --agent claude-code
```

## MCP tools

| MCP tool    | Description                                                                                                                      |
|-------------|----------------------------------------------------------------------------------------------------------------------------------|
| `start`     | Starts the sub agent. `cwd` sets the working directory, and `resume_session_id` or `resume_last` resumes a previous conversation |
| `send`      | Sends a message and waits up to `wait_seconds` seconds for the result                                                            |
| `wait`      | Waits up to `wait_seconds` seconds for the turn to finish and returns the result                                                 |
| `interrupt` | Interrupts the running turn. `clear_queue` also cancels the queue                                                                |
| `status`    | Returns the state of the sub agents                                                                                              |
| `stop`      | Stops the sub agent                                                                                                              |
| `watch`     | Opens a tmux pane that shows what the sub agent is doing                                                                         |

- Cancelling the MCP call does not stop the sub agent's turn. Use `interrupt` to stop it

## Watch pane

If Claude Code runs inside tmux, a watch pane that shows what the sub agent is doing opens automatically on `start`. Closing the pane does not affect the sub agent. A closed pane can be opened again with the `watch` MCP tool. How the pane opens can be changed with `SBX_RELAY_WATCH_SPLIT_ARGS`.

## Cleanup and resuming

- When the host session ends (the MCP server's stdin closes), the sub agent is stopped too
- If the MCP server was killed, the next `start` stops the claude left in the sandbox before starting
- While another Claude Code session is using the same sub agent, `start` returns an error
- The last session_id is saved per sandbox under `$XDG_RUNTIME_DIR/sbx-claude-relay/<sandbox name>/` and used by `resume_last` of `start`. If `XDG_RUNTIME_DIR` is unset or empty, `sbx-claude-relay-<UID>/` in the OS temporary directory (usually `/tmp`) is used instead of `$XDG_RUNTIME_DIR/sbx-claude-relay/`

## Why the built-in features are not enough

Claude Code has several features that connect sessions or agents. All of them assume a file system shared with the host, so they cannot connect to Claude Code inside sbx, which runs in a microVM.

| Feature                      | Why it does not work                                                                                                                              |
|------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------|
| Cross-session messaging      | Communicates over a Unix domain socket on the host. sbx is a microVM with its own kernel, so the socket cannot be reached from inside the sandbox |
| Agent Teams                  | Communicates through files in `~/.claude/teams/` on the host. How teammates are started cannot be replaced either                                 |
| Subagents                    | Run inside the parent Claude Code process                                                                                                         |
| Background sessions (`--bg`) | A local-only feature where a host process manages them as child processes                                                                         |
| Remote Control               | Can relay through claude.ai, but requires signing in inside the sandbox, which puts credentials inside it                                         |

So this server starts claude in stream-json mode with `sbx exec -i` and reads and writes its stdin/stdout from the host.

## Why this approach

- **Keep it running**: restarting with `claude -p --resume` for every instruction adds about 1.5 seconds per turn. A persistent process takes 20 to 30 ms
- **Make it an MCP server**: the MCP server holds the process, orders the turns, and passes the results, so the main agent only has to call MCP tools. There is no separate daemon, and the sub agent stops when the host session ends
- **Use the Agent SDK**: interrupting a running turn and allowing or denying the sub agent's tool use are handled through the SDK's official API. Neither is documented as part of the CLI protocol

The alternatives that were considered and rejected (a separate daemon, Bash background jobs, driving tmux, an implementation in Go, and so on) and the reasons are described in [notes/design.md](notes/design.md) (Japanese).

## Limitations

- Claude Code only. Other agents such as Codex are not supported
- A sub agent belongs to the host session that started it. Several host sessions cannot share one sub agent
- When the host session ends, the sub agent stops too. Continue with `resume_last` (or `resume_session_id`) of `start`, which resumes from the conversation history
    - The conversation history stays inside the sandbox. It cannot be resumed after the sandbox is recreated
- Messages are processed one turn at a time, in order. Messages sent during a turn are queued
- A single `send` or `wait` call waits at most `SBX_RELAY_MAX_WAIT_SECONDS` seconds (600 by default). For longer turns, call `wait` repeatedly to fetch the result
- If the Agent SDK version and the Claude Code version inside the sandbox drift apart, it may stop working

## Development

This repository also has an `sbxenv.yaml` (sandbox name `sbx-claude-relay`, mounting only `workspace/`) and a `.mcp.json`. Run `npm install` and `sbx env create` at the repository root, and Claude Code can use it in this directory.

During development, `src/*.ts` runs directly with Node's type stripping (`.mcp.json` also points to the entry point `src/main.ts`).

`npm run bundle` bundles everything, dependencies included, into one file (`dist/sbx-claude-relay.js`). With Node installed, this file runs on its own.

### Tests

`tests/startup.ts` checks that the MCP server starts and responds, without using a sandbox or the API. GitHub Actions also runs it on every push to a branch.

```sh
node tests/startup.ts                            # src/main.ts
node tests/startup.ts dist/sbx-claude-relay.js   # the bundled file
```

`tests/smoke.ts` actually runs Claude Code inside the sandbox and checks each MCP tool. It incurs API usage costs. It needs sbx, so it cannot run on GitHub Actions; run it locally.

```sh
node tests/smoke.ts
SMOKE_WATCH=1 node tests/smoke.ts   # also checks the watch pane inside tmux
```

### Release

Bump `version` in `package.json`, commit it, and push a tag for the same version (for example `v0.0.2`). GitHub Actions then attaches `sbx-claude-relay-<tag>.tar.gz` to the release. The archive contains the bundled file as the `sbx-claude-relay` command, `LICENSE`, and `THIRD_PARTY_LICENSES`. It fails if the tag and `version` differ.
