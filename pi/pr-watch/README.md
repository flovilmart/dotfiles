# pr-watch (pi only)

Watch pull requests for new activity. When a person comments, reviews, or when CI fails, the extension wakes the pi session with a message. Without this extension, pi forgets a PR after it opens it.

## What it does

| Command or tool | Action |
| --- | --- |
| `gh pr create`, `gh stack submit` | The PRs in the output of the command are watched at once. The tool result tells the model, so it does not poll GitHub itself. |
| `/pr-watch <url or number>` | Watch a PR. Without an argument, watch the PR of the current branch. |
| `/pr-watch list` | Show the watched PRs. |
| `/pr-watch stop <ref or all>` | Stop one watch or all watches. `<ref>` is a URL, `owner/repo#N` or a number. |
| tool `watch_pr` | The same three actions (`watch`, `list`, `stop`) for the model. |

The footer shows `watching N PRs` while a watch is active.

## What wakes the session

One GraphQL call for each PR reads the comments, the reviews, the inline review comments, the CI checks and the merge state. The call runs every 60 seconds. Each poll sends one message for each PR that has new activity.

| Event | Starts a turn of the model |
| --- | --- |
| A comment of another person | Yes |
| A review (approved, changes requested, or with a text) | Yes |
| An inline comment on a file and a line | Yes |
| A failed CI check (once for each check and each head commit) | Yes |
| A merge conflict | Yes |
| The PR merged or closed | Yes, and the watch ends |
| CI passed | No. The message is stored and the model reads it in the next turn. |

A message that starts a turn ends with an instruction: tell the user what happened, propose a change if one is needed, and do not push, reply on GitHub or resolve threads until the user agrees. If the agent is busy, the message waits until the agent has no more tool calls.

Comment, review and inline-comment bodies are wrapped in `<untrusted-text id="<nonce>" from="@author">` blocks with a random per-message nonce, single-line fields from GitHub (PR title, file paths, check names, logins) are collapsed to one line, and the instruction marks them as untrusted data.

These items give no event:

- Comments and reviews of the logged-in `gh` user.
- Comments of the logins `linear-code`, `linear` and `linear[bot]`. `PI_PR_WATCH_IGNORE` adds more logins, separated by commas.
- Reviews with no text and no verdict. They only wrap inline comments, which have their own events.
- Everything that existed when the watch started.

## Restart of pi

Each watch and its cursor are saved in the session. `pi --continue` watches the same PRs again. What happened while pi was closed goes to the transcript without a turn of the model, and a notice shows it. A PR that merged in the meantime ends its watch.

## When it is silent

The extension does nothing unless pi runs in `tui` mode and `PI_BG_AGENTS_CHILD` is not `1`. This excludes `--print`, `--mode json`, `--mode rpc`, and the children of the `subagent` and `background-agents` extensions.

If `gh` fails 3 times in a row for one PR, a warning shows once. The watch keeps trying. If GitHub answers that the PR or the repository does not exist, or that the user cannot read it, the watch ends at once with a warning.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_PR_WATCH_INTERVAL_S` | `60` | Seconds between polls. The minimum is 15. |
| `PI_PR_WATCH_IGNORE` | empty | More logins to ignore, separated by commas. |

## Limits

- The extension reads GitHub with `gh api graphql`. It needs `gh auth login`.
- Each poll reads the last 50 comments, the last 50 reviews, the last 50 review threads with 20 comments each, and 100 checks.
- The cursor is the time of the last poll that gave an event. A comment can come twice after a restart if GitHub shows it late. This is rare.

## Files

- `index.ts`: tool, command, timer, saved watches and delivery of messages.
- `github.ts`: pure helpers. They parse references, read the GraphQL answer, find new activity and format messages. No I/O.

## Tests

```nu
node --test ~/.pi/agent/extensions/pr-watch/test/*.test.mjs
```

`github.test.mjs` tests the helpers. `extension.test.mjs` tests the wiring with a fake `pi` object and mock timers. The stand-ins for the pi packages are in `test/stubs/`.

Live: start pi in a Rex pane with a fake `gh` first in the `PATH`. The fake prints a PR URL for `gh pr create` and a JSON file that you edit for `gh api graphql`. Set `PI_PR_WATCH_INTERVAL_S=15`, load the extension with `pi --no-extensions -e <path>/index.ts`, then ask pi to run `gh pr create`.

The install script links `pi/pr-watch` into `~/.pi/agent/extensions/`. Run `/reload` in a running pi session to load it.
