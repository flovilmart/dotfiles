# background-agents (pi only)

Non-blocking sub-agents and saved workflows for pi. Claude Code is unaffected: nothing shared under `~/.claude` changes.

| Tool | Purpose |
| --- | --- |
| `Agent` | Claude-compatible `{ description, prompt, subagent_type, run_in_background }`. In the background it returns at once; the session is woken with the report when the child finishes. |
| `Workflow` | `{ scriptPath, args, resumeFromRunId }`. Runs `~/.claude/workflows/*.js` unchanged (`args`, `agent`, `parallel`, `phase`, `log`). Always background. Finished stages are cached per run id. |
| `AgentJobs` | `list`, `status <id>`, `wait [id]`, `cancel <id>`, `result <id>`. |
| `/bg` | jump into a running job (see below). `/bg list` prints every job. |

Why: pi's inline `subagent` tool blocks the caller's turn, and every wait longer than the prompt-cache TTL makes the next turn rewrite the whole context. Measured on two coordinator sessions: 36 and 146 minutes blocked in `subagent`.

## Jump into a running agent

Open the overlay with `/bg`, or press `←` on an empty prompt (the gesture of `rex-agents`, which lists background jobs next to its panes). One job opens at once. More than one job shows a list first.

The overlay shows the live transcript of the child: its task, its text, each tool call with its output. A workflow has one tab for each stage. Use `Tab` to change stage.

| Key | Action |
| --- | --- |
| `Enter` | Send the typed text to the agent. The agent reads it after the tool calls of its current turn. |
| `↑` `↓` `PgUp` `PgDn` `Home` | Scroll. The view stays where it is while new output arrives. |
| `End` | Follow the live output again. |
| `Tab` | Next stage of a workflow. |
| `Ctrl+X` twice | Cancel the whole job. |
| `Esc` | Back to the list. The agent keeps running. |

When the job ends, its report to the parent session lists the messages that a human sent. The parent model then knows that the agent did not work alone.

How it works
- A background child runs as `pi --mode rpc` and the parent keeps its stdin. Foreground `Agent` calls still run one-shot in JSON mode.
- `live-agent.ts` turns the child's events into a transcript and sends `steer` commands. `transcript.ts` formats it. `agent-view.ts` draws the overlay.
- The runner ends the child when it sends `agent_settled`, by closing stdin. After that no message can reach it.
- RPC mode turns extension dialogs (`confirm`, `select`, ...) into requests that wait for an answer. The runner answers them with `cancelled`. JSON mode did the same, because it had no UI.
- Other extensions reach the jobs through the event bus: `bg-agents:list` (`{ reply(jobs) }`, answered at once) and `bg-agents:open` (`{ ctx, id? }`).

Details
- Agents, model aliases (`sonnet`, `opus`, per-agent pi overrides) and tool names come from `../lib/agents.ts`.
- Structured output (`schema`): the agent is asked for one fenced JSON block, which is parsed and checked for required keys and enums; one tool-less repair pass runs if it does not parse. A stage that still fails returns `null`, which the scripts treat as `FAILED`.
- At most `PI_BG_CONCURRENCY` (4) children run at once; each is killed after `PI_BG_AGENT_TIMEOUT_MIN` (60) minutes.
- Results and stage caches live in `~/.pi/agent/background-agents/<id>/` (`result.md`, `meta.json`, `stages.json`).
- Children set `PI_BG_AGENTS_CHILD=1` and do not load this extension, so they cannot recurse.
- Children load no hooks, so the runner times each bash call from the child's event stream and appends one line to `~/.claude/agent-workflow/timing.jsonl` (`timing-log.ts`; `PI_BG_TIMING_LOG` overrides the path). `nu ~/.claude/skills/agent-workflow/scripts/timing.nu` turns it into time per stage and per kind of check.
- Jobs are killed on `session_shutdown`. After a restart, resume a workflow with `resumeFromRunId`.

Install: `install.sh` links every `pi/<name>/` folder into `~/.pi/agent/extensions/<name>`.
Test: `node --test pi/background-agents/test/*.test.mjs`. The runner tests start `test/fake-pi.mjs`, a fake RPC child, through `PI_BG_PI_BIN`. The overlay itself needs a real pi: run `pi`, start an `Agent` with `run_in_background`, then use `/bg`.
