# Nushell setup

`./install.sh nushell` links this directory into nushell's config dir
(`nu -c '$nu.default-config-dir'`, `~/.config/nushell` on Linux, `~/Library/Application Support/nushell` on macOS).
Three layers, loaded in this order:

| Layer | What | Where | In git |
|-------|------|-------|--------|
| Shared | `env.nu`, `config.nu`, `scripts/`, `modules/` | this directory, linked | yes |
| dotclaude | the agent workflow's shell commands, e.g. `linear login`, `linear issues` | `autoload/00-dotclaude.nu` → `~/.claude/nu/shell/autoload.nu` | in dotclaude |
| This machine | anything only this machine needs | your own `*.nu` files in `autoload/`; plain env vars in `~/.config/nu.env.toml`; secrets in Varlock profiles (see Secrets) | no |

Nushell sources every `*.nu` file in the user autoload directory (`$nu.user-autoload-dirs`)
after `config.nu`, in name order, in interactive sessions. So:

- **Machine-specific modules:** drop a file such as `autoload/50-work.nu` (see
  `local.example.nu`). It loads after `00-dotclaude.nu`, so it can add to or override shared commands.
  Nothing there is tracked, so work-only paths, aliases and secrets lookups stay on that machine.
- **Machine-specific environment:** `~/.config/nu.env.toml` (an `[env]` table), loaded by `env.nu`.
  Put plain values there and no secret. Quote every string. A file that is not valid TOML loads
  nothing, and `env.nu` hides the error.
- **dotclaude missing** (submodule not checked out): nushell skips an autoload link whose target
  doesn't exist, so the shell still starts, just without the `linear` command.

Autoload runs for interactive shells only; scripts (`nu script.nu`, `nu -c`) `use` what they need.

## Secrets

Secrets do not live in `nu.env.toml`. [Varlock](https://varlock.dev) reads them from the macOS
Keychain and from 1Password. The command `vl` loads them into the current shell.

A profile is one file in `~/.config/varlock/`. It holds the schema and one reference for each
secret. It never holds a value.

| Profile | Source | Where | In git |
|---------|--------|-------|--------|
| `personal.env` | macOS Keychain, with Touch ID | `varlock/personal.env`, linked by `./install.sh secrets` | yes |
| `work.env` | 1Password, through the desktop app | `~/.config/varlock/work.env`, written by hand | no, it names company vaults |

### Use

```nu
vl                  # every ~/.config/varlock/*.env file
vl personal         # one profile
vl personal work    # several profiles, in this order
```

`vl` comes from `modules/secrets.nu`. It is not a startup step, because a profile can ask for
Touch ID or a 1Password approval. Run it when you need the secrets. Each profile asks its own app,
so `vl personal` does not wake 1Password.

Every process that you start from the shell afterwards inherits the secrets. This includes coding
agents. To give the secrets to one command only, use `varlock run`. Use it in scripts too: `nu script.nu`
and `nu -c` do not load `config.nu`, so `vl` does not exist there.

```nu
varlock run --path ~/.config/varlock/work.env -- some-command
```

### Add a secret

- **Personal:** store the value in the Keychain and write the reference into the file. The command
  asks for the value.

  ```nu
  varlock keychain set NAME --profile personal --project personal --write-to ~/.config/varlock/personal.env
  ```

- **Work:** add a line to `~/.config/varlock/work.env`.

  ```
  NAME=op("op://<vault>/<item>/<field>")
  ```

Check a profile with `varlock load --path ~/.config/varlock/<profile>.env`. Exit code 0 means that
every value resolves.

### New machine

1. Run `./install.sh`. The `Brewfile` installs `varlock`, and `./install.sh secrets` links
   `personal.env`. If `brew config` shows `CLT: unknown`, update the Command Line Tools first.
   Homebrew cannot install `varlock` with outdated tools.
2. Create each Keychain item once. The references in `personal.env` name the account
   `personal:personal:NAME`, so keep both `--profile personal` and `--project personal`.

   ```nu
   varlock keychain set GITHUB_TOKEN --profile personal --project personal
   ```

3. Write `~/.config/varlock/work.env` by hand. It needs the 1Password desktop app with the CLI
   integration turned on. See the [Varlock 1Password plugin](https://varlock.dev/plugins/1password/).
   Start from this header, then add one line for each secret:

   ```
   # @plugin(@varlock/1password-plugin@<version>)
   # @initOp(allowAppAuth=true, account=<account>, cacheTtl=1h)
   # @defaultSensitive=true
   # ---
   ```
