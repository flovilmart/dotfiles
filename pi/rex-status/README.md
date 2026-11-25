# rex-status (pi only)

Report the activity of a Pi session to the Rex terminal, through the Program Status Protocol (OSC 7501). Rex shows the state in its session picker and on the headers of unfocused tabs.

Spec: https://www.superlogical.com/rex/docs/build/program-status.md

## Event mapping

| Pi event | Report |
| --- | --- |
| `session_start` | `idle` |
| `agent_start` | `working` |
| `agent_settled`, the run failed | `error`, `msg` is the error text |
| `agent_settled`, the run lasted 60 seconds or more | `done`, `msg` is `Finished in 1m 05s` |
| `agent_settled`, other | `idle` |
| `ui_prompt_start` during a run | `blocked`: `kind=permission` for `confirm`, `kind=question` for `select`, `input`, `editor` and `custom`. `msg` is the title of the prompt. |
| `ui_prompt_end` | `working`, or `idle` if no run is active |
| `session_shutdown` | `clear` |

Every report has `app=pi`.

## When it is silent

The extension writes only if all of these are true:

- stdout is a TTY.
- `REX_SESSION` is set.
- Pi runs in `tui` mode. This excludes `--print`, `--mode json` and `--mode rpc`.
- `PI_BG_AGENTS_CHILD` is not `1`. The `background-agents` extension sets it in its children.

The children of the `subagent` extension run with `--mode json -p` and a pipe, so they are silent too.

## Limits

- Pi writes OSC 133;A at the start of each user message and each assistant message without tool calls. Rex reads it as a new shell prompt and drops the `working` and `blocked` records. During a run, the extension sends the current report again every second. After a drop, the record comes back within 1 second.
- A prompt that the user opens at an idle Pi (for example from a command) does not report `blocked`. No run waits on it.
- `done` depends on the length of the run only. Pi does not tell the extension if the user looks at the terminal.
- After a suspend (`ctrl+z`) and a resume, the record returns at the next state change.

## Tests

Unit: `node --test ~/.pi/agent/extensions/rex-status/test/*.test.mjs`

Live: start Pi in a Rex pane with the fixtures, then read the state with `rex block call -s $REX_SESSION -b $BLOCK program_status`.

```nu
pi --no-session -e ~/.pi/agent/extensions/rex-status/test/fixtures/live-fixtures.ts
```

The fixtures add the tool `ask_confirm` (a confirm dialog) and the model `rex-status-bad/bad-model` (a closed port, so the run fails).
