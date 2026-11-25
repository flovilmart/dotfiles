# open-links (pi only)

Open the ticket and the pull requests of the current session in the browser.

| Command | Action |
| --- | --- |
| `/open` | Linear ticket, then the PRs. |
| `/open linear`, `/linear` | Linear ticket only. |
| `/open pr`, `/pr` | PRs only. One PR opens at once. More than one shows a list, with an "Open all open PRs" row. |

Each command takes an optional ticket id, for example `/linear PROD-123`.

## Where the ticket comes from

First match wins:

1. The argument.
2. The session name: `PROD-123 · title` (the name of a coordinator session).
3. The git branch of the session directory: `prod-123-...` or `feat/prod-123-...`.
4. The worktree directory name: `tato-PROD-123`.

## Which PRs

`gh pr list` in the session directory, all states. A PR matches when its head branch or title names the ticket, or when its head branch is the current branch. Slice branches (`prod-123-...-s2-slug`) match. Open PRs come first, then the newest. The list shows `draft`, `open`, `merged` or `closed`.

`LINEAR_WORKSPACE` sets the Linear workspace in the URL (default `tatoco`).

Test: `node --test pi/open-links/test/*.test.mjs`. The install script links `pi/open-links` into `~/.pi/agent/extensions/`. Run `/reload` in a running pi session to load it.
