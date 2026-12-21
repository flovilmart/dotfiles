# Permission policy

`config.jsonc` is the policy for `@gotgenes/pi-permission-system`. `install.sh` links it to
`~/.pi/agent/extensions/pi-permission-system/config.json`. Only the file is linked. The folder `logs/` next to it holds
the bash commands that Pi ran, so it must stay out of the repo.

The policy does nothing until the 2 packages are installed. Install the classifier first, then the permission system.
Keep the versions pinned.

```nu
pi install npm:pi-permission-classifier@0.6.1
pi install npm:@gotgenes/pi-permission-system@42.2.1
open ~/.pi/agent/settings.json | get packages
```

The classifier must come before the permission system in that list.

## The judge

The policy lists `permission-judge` in `authorizerChain`. The judge decides only the asks that the policy sends to `ask`.
Its settings are machine-local. They are not in git. They live in
`~/.pi/agent/extensions/pi-permission-classifier/config.json`. The trial found one model that is both fast and safe:

```nu
{ provider: "google-vertex", model: "gemini-3.1-flash-lite", timeoutMs: 5000 } | to json | save ~/.pi/agent/extensions/pi-permission-classifier/config.json
```

The model needs the Vertex endpoint `global`, a project and a login. Put the project and the region in a machine-local file in
`$nu.user-autoload-dirs`:

```nu
let dir = ($nu.user-autoload-dirs | first)
mkdir $dir
"$env.GOOGLE_CLOUD_PROJECT = \"<project>\"\n$env.GOOGLE_CLOUD_LOCATION = \"global\"\n" | save ($dir | path join pi-judge.nu)
gcloud auth application-default login
```

The login expires. When the footer shows `call-failed` or `breaker open`, run the `gcloud` command again. While the judge
fails, each ask opens the normal dialog. No command is allowed without the judge or you.

## Human gates

The block `[DENY]` at the end of `bash` in `config.jsonc` denies what only the owner may do: mark a PR ready, approve
it, merge it with `--admin`, and force-push. The last matching rule wins, so the block must stay last. An agent that
must move a PR back to draft runs `nu ~/.claude/skills/stack-pr/scripts/to-draft.nu <n>`. The policy allows that
script. `~/.claude/settings.json` has the same gates as `permissions.deny`.

A rule matches the text of a command, not what the command does. Keep branch protection on the server.

## Background workers

A background worker (`pi -p`, started by `background-agents`) loads this policy too. It runs headless: it cannot answer a
prompt, so every `ask` is a refusal. Without the `[WORKER]` rules in `config.jsonc` a worker cannot write a file,
edit a file, keep a todo list, or run `node`, `pnpm` or `nu`. The `[WORKER]` rules allow exactly that, and the file
tools, the dev commands and reads of `~/.claude`, `~/.pi/agent`, pi's docs and `~/src/flovilmart`. The `path` rules still deny
secret files, the `external_directory` gate still stops writes and `rm` outside the repo, and network and
infrastructure tools (`curl`, `docker`, `az`, `terraform`, `ssh`) still ask, which means refused for a worker.

These allows are not the gates. The gates are the `[DENY]` block and `~/.claude/hooks/guard.nu`, which `claude-compat`
runs in workers as well. Check a change with a real worker: `PI_BG_AGENTS_CHILD=1 pi --mode json -p --no-session "<prompt>"`
in a scratch folder.

## Test

`test/policy.test.mjs` is a table of bash commands and the decision that the policy gives. It matches the rules the way
the package does (last match wins, default `ask`) and it does not need the package.

```nu
node --test pi/permission-system/test/policy.test.mjs
```

## Check

Start Pi. The footer must read `perm-judge: llm:google-vertex/gemini-3.1-flash-lite`, with no `(unresolved)`.
To turn the judge off, remove `permission-judge` from `authorizerChain` in `config.jsonc`.

The results of the trial (models, latency, risks, the corpus of 36 commands) are not in git. The scratch report was in
`~/.pi/agent/tmp/`.
