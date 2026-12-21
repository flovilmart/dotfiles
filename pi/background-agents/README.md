# background-agents (pi only)

Non-blocking sub-agents and saved workflows for pi. Claude Code is unaffected: nothing shared under `~/.claude` changes.

| Tool | Purpose |
| --- | --- |
| `Agent` | Claude-compatible `{ description, prompt, subagent_type, run_in_background }`. In the background it returns at once; the session is woken with the report when the child finishes. `resume` continues a finished agent (see below). |
| `Workflow` | `{ scriptPath, args, resumeFromRunId }`. Runs `~/.claude/workflows/*.js` unchanged (`args`, `agent`, `parallel`, `phase`, `log`). Always background. Finished stages are cached per run id. |
| `AgentJobs` | `list`, `status <id>`, `wait [id]`, `cancel <id>`, `result <id>`. |
| `/bg` | jump into a running job (see below). `/bg list` prints every job. `/bg pop <id>` moves an agent to a Rex pane. |

Why: pi's inline `subagent` tool blocks the caller's turn, and every wait longer than the prompt-cache TTL makes the next turn rewrite the whole context. Measured on two coordinator sessions: 36 and 146 minutes blocked in `subagent`.

## Jump into a running agent

Open the agent view with `/bg`, or press `←` on an empty prompt (the gesture of `rex-agents`, which lists background jobs next to its panes). One job opens at once. More than one job shows a list first.

The viewer opens as a full-screen view covering pi's screen (100% × 100%, no box border, working in both fullscreen and regular TUI modes) and renders the child's live transcript with pi's own chat components: its task, its messages, each tool call with its output. A workflow has one tab for each stage in the header. Use `Tab` to change stage.

| Key | Action |
| --- | --- |
| `Enter` | Send the typed text to the agent. The agent reads it after the tool calls of its current turn. |
| `↑` `↓` `PgUp` `PgDn` `Home` | Scroll. The view stays where it is while new output arrives. |
| `End` | Follow the live output again. |
| `Tab` | Next stage of a workflow. |
| `Ctrl+O` | Pop the agent out into a Rex pane (see below). |
| `Ctrl+X` twice | Cancel the whole job. |
| `Esc` | Back to the job list (or close when there was no list). The agent keeps running. |
| `←` (on empty input) | Return directly to the parent session. The agent keeps running. |

When the job ends, its report to the parent session lists the messages that a human sent. The parent model then knows that the agent did not work alone.

## Pop an agent out into a Rex pane

`/bg pop <id>`, or `Ctrl+O` in the viewer, continues a background `Agent` as a normal interactive pi session in a Rex pane next to yours, with its full context. You take it over there.

- A running agent is stopped first: the runner sends it the RPC `abort`, waits until it is idle, closes its stdin and waits for it to exit. The job ends as `popped`, never `failed`. The parent session is woken with the session file and the agent's last output, and is told that the agent no longer reports back.
- The pane runs `pi --session <file> --name <agent>` with the agent's model, tools and system prompt, in the agent's working directory. A popped running agent gets one first message that tells it the owner took over. A finished agent (done, failed or cancelled) resumes without one.
- One writer per session file: the pane starts only after the headless child has exited, and a job opens at most one pane. To reopen it later, run `pi --session <file>` yourself. To hand the agent back to the background, see the next section.
- Each background agent keeps its session in `~/.pi/agent/background-agents/<id>/session/`. `meta.json` (`session`) and `AgentJobs status <id>` show the file.

Limits: it needs pi inside Rex (`REX_SESSION`, `REX_BLOCK`). Only `Agent` jobs pop out; workflow stages and foreground agents keep `--no-session`. pi writes the session file after the first message, so an agent that has not started yet cannot pop out.

## Hand a popped agent back (`/bg attach`)

A popped agent no longer reports to the conductor. `/bg attach <id> [message]` starts it again as a background job on the same session, with its full context, so its next report wakes the conductor.

1. Work in the pane. You can change the model there with `/model`.
2. Quit pi in the pane (`/quit` or `Ctrl+D`). `/bg attach` refuses while a pi process still uses the session file, because two processes must not write one session. `ps` decides this. If `ps` fails, pi assumes the pane is open.
3. In the conductor session, run `/bg attach <id>` or `/bg attach <id> <what the agent must do next>`.

- The new job has a new id and `resumedFrom: <id>`. The old job stays `popped` and its flag in memory is cleared, so the new job can pop out again.
- The agent keeps the model and the thinking level that its session ended on (the last `model_change` and `thinking_level_change` entries). A model that you chose in the pane stays, and the agent file does not override it. This is the only difference from `Agent({ resume })`, which resolves the model as for a fresh run.
- The agent gets one first message: the owner is done, read what changed, continue, report as usual. Your text is added to it.
- It works after a restart of pi too: the job is read from its `meta.json`.

## Resume a finished agent

`Agent({ resume: "<job id>", prompt: "<next message>", description, run_in_background: true })` sends a finished background agent back to work with its full context. A new job (new id) runs `pi --mode rpc --session <file>` on the first agent's session file and sends `prompt` as the next message, as given. The result wakes the session like any background job, and says which job it resumes. The resumed job can itself pop out or be resumed.

- The agent type, its system prompt and tools, and the working directory come from the first job (`subagent_type` and `cwd` are ignored). The model is resolved as for a fresh run.
- The first job is found in memory, else in its `meta.json` (`session`, `cwd`, `agentType`, `model`, `resumedFrom`), so it can be resumed after a restart of pi.
- One writer per session file. `resume` is refused when: the job is unknown; it is a workflow; it still runs; it was popped and its pane still runs pi on the session (a popped job whose pane is closed can be resumed: see `/bg attach`); another running job or a pane of this session uses the same session file; it has no saved session (it ran before sessions were kept); or the file is gone. Pop-out is refused while another job uses the file.

Limits: it needs `run_in_background`. pi checks only the jobs of its own session: do not resume the same job from two pi sessions at once.

How it works
- A background child runs as `pi --mode rpc` and the parent keeps its stdin. Foreground `Agent` calls still run one-shot in JSON mode.
- `live-agent.ts` retains the child's messages and tool states and sends `steer` commands. `transcript.ts` formats status/duration. `agent-view.ts` renders the full-screen viewer with pi's chat components.
- The runner ends the child when it sends `agent_settled`, by closing stdin. After that no message can reach it.
- RPC mode turns extension dialogs (`confirm`, `select`, ...) into requests that wait for an answer. The runner answers them with `cancelled`. JSON mode did the same, because it had no UI.
- Other extensions reach the jobs through the event bus: `bg-agents:list` (`{ reply(jobs) }`, answered at once) and `bg-agents:open` (`{ ctx, id? }`).

Details
- Agents, model aliases (`sonnet`, `opus`, per-agent pi overrides) and tool names come from `../lib/agents.ts`.
- Structured output (`schema`): the agent is asked for one fenced JSON block, which is parsed and checked for required keys and enums; one tool-less repair pass runs if it does not parse. A stage that still fails returns `null`, which the scripts treat as `FAILED`.
- At most `PI_BG_CONCURRENCY` (4) children run at once; each is killed after `PI_BG_AGENT_TIMEOUT_MIN` (60) minutes.
- Results, stage caches and agent sessions live in `~/.pi/agent/background-agents/<id>/` (`result.md`, `meta.json`, `stages.json`, `session/`).
- Children set `PI_BG_AGENTS_CHILD=1` and do not load this extension, so they cannot recurse.
- Children load no hooks, so the runner times each bash call from the child's event stream and appends one line to `~/.claude/agent-workflow/timing.jsonl` (`timing-log.ts`; `PI_BG_TIMING_LOG` overrides the path). `nu ~/.claude/skills/agent-workflow/scripts/timing.nu` turns it into time per stage and per kind of check.
- Jobs are killed on `session_shutdown`. After a restart, resume a workflow with `resumeFromRunId`.

Install: `install.sh` links every `pi/<name>/` folder into `~/.pi/agent/extensions/<name>`.
Test: `node --test pi/background-agents/test/*.test.mjs`. The runner tests start `test/fake-pi.mjs`, a fake RPC child, through `PI_BG_PI_BIN`. The viewer tests resolve the locally installed pi package (or `PI_PACKAGE_DIR`) and skip when pi is not installed.
