# Load secrets from Varlock into the current shell.
#
#   vl                every profile: each ~/.config/varlock/<name>.env
#   vl personal       one profile
#   vl personal work  several profiles
#
# A profile is one file with the schema and the references to the secrets.
export def --env vl [...profiles: string] {
  let dir = ($nu.home-dir | path join ".config" "varlock")
  let files = if ($profiles | is-empty) {
    glob ($dir | path join "*.env") | sort
  } else {
    $profiles | each {|n| $dir | path join $"($n).env" }
  }

  if ($files | is-empty) { error make {msg: $"no profile file in ($dir)"} }
  let missing = ($files | where {|f| not ($f | path exists) })
  if ($missing | is-not-empty) { error make {msg: $"no such profile file: ($missing | str join ', ')"} }

  let paths = ($files | each {|f| ["--path" $f] } | flatten)
  ^varlock load ...$paths --format json | from json | load-env

  if "GITHUB_TOKEN" in $env { $env.HOMEBREW_GITHUB_API_TOKEN = $env.GITHUB_TOKEN }
}
