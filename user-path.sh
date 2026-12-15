# user-path.sh
# Sourced by run.sh, and by start.sh on a remote machine. hc starts programs with the login
# environment, which on some machines lacks what the user's own shell adds to PATH (~/.local/bin,
# Homebrew): hc, lark-cli or node are then not found. When one is missing, PATH becomes the one the
# user's interactive login shell has, followed by ~/.local/bin, where hc installs itself.
if ! { command -v hc && command -v lark-cli && command -v node; } >/dev/null 2>&1; then
  user_shell=${SHELL:-sh}
  case "${user_shell##*/}" in
    fish) user_path_cmd='printf "\n=PATH=%s\n" (string join : $PATH)' ;;
    *) user_path_cmd='printf "\n=PATH=%s\n" "$PATH"' ;;
  esac
  # The shell may print other things as it starts; the PATH is on a line of its own, marked.
  user_path=$("$user_shell" -lic "$user_path_cmd" 2>/dev/null </dev/null | sed -n 's/^=PATH=//p' | tail -n 1) || user_path=
  PATH="${user_path:-$PATH}:$HOME/.local/bin"
  export PATH
  unset user_shell user_path user_path_cmd
fi
