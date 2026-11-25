# Start pi without the secrets of this shell.
#
# pi and every command that its tools run inherit the environment of the shell,
# so the agent can read each secret with `env`. This wrapper removes the
# variables whose names look like secrets (KEY, TOKEN, SECRET, PASSWORD,
# CREDENTIAL, AUTH, and every OP_ variable) before pi starts.
#
#   pi                                      wrapper: clean environment
#   ^pi                                     real program: full environment
#   pi hidden-env                           names that the wrapper removes
#   $env.PI_KEEP_ENV = [ANTHROPIC_API_KEY]  names that the wrapper keeps
#
# Give pi its own provider keys in ~/.pi/agent/auth.json (/login in pi), not in
# the environment.

const SECRET_NAME = '(?i)(^|_)(key|token|secret|password|passwd|credentials?|auth)(_|$)|^op_'

# Names that look like a secret but that pi and its tools need.
const ALWAYS_KEEP = [SSH_AUTH_SOCK]

# List the environment variables that `pi` removes before it starts.
export def hidden-env []: nothing -> list<string> {
  let keep = $ALWAYS_KEEP ++ ($env | get -o PI_KEEP_ENV | default [])
  $env | columns | where {|name| ($name =~ $SECRET_NAME) and ($name not-in $keep) }
}

# Run pi with the secrets of this shell removed from its environment.
export def --wrapped main [...args: string] {
  let clean = hidden-env | reduce --fold {} {|name, acc| $acc | insert $name null }
  with-env $clean { ^pi ...$args }
}
