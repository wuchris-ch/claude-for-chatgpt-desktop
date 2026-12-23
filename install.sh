#!/bin/bash
# Installs or updates Claude for ChatGPT Desktop: Claude Fable, Opus, Sonnet and
# Haiku in the ChatGPT desktop app's model picker, next to GPT.
#
#   curl -fsSL https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.sh | bash
#
# Run it again to update; an update keeps the picker or the separate window.
# Options, after `bash -s --` when piped:
#   --window     use a separate ChatGPT window for Claude instead of the normal picker
#   --picker     put Claude in the normal picker (the default for a new install)
#   --uninstall  take Claude out of the picker and remove the background service
set -euo pipefail

REPO=https://github.com/wuchris-ch/claude-for-chatgpt-desktop.git
RUNTIME="${CLAUDE_BRIDGE_RUNTIME:-$HOME/Library/Application Support/Claude for ChatGPT Desktop}"
APP=/Applications/ChatGPT.app
MODE=""
for arg in "$@"; do
  case "$arg" in
    --window) MODE=window ;;
    --picker) MODE=picker ;;
    --uninstall) MODE=uninstall ;;
    -h|--help) echo "Usage: install.sh [--window | --picker | --uninstall]"; exit 0 ;;
    *) echo "Unknown option $arg. Use --window, --picker or --uninstall." >&2; exit 2 ;;
  esac
done
# Without an option, an update keeps a separate-window setup as it is: the
# window has been opened (its app state exists) and picker mode is off.
if [ -z "$MODE" ]; then
  if [ ! -f "$RUNTIME/picker.json" ] && [ -n "$(ls -A "$RUNTIME/user-data" 2>/dev/null)" ]; then MODE=window; else MODE=picker; fi
fi

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
# Asks on the terminal, which still works when the script itself arrives
# through a pipe. Without a terminal the answer is no.
ask() {
  (exec </dev/tty) 2>/dev/null || return 1
  local reply
  printf '%s [Y/n] ' "$1" >/dev/tty
  read -r reply </dev/tty || return 1
  case "$reply" in ''|y|Y|yes|Yes|YES) return 0 ;; *) return 1 ;; esac
}
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

[ "$(uname -s)" = Darwin ] || fail "Claude for ChatGPT Desktop runs on macOS only."
if ! { git --version && python3 --version; } >/dev/null 2>&1; then
  fail "git and python3 come with Apple's command line tools. Run xcode-select --install, then run this again."
fi

# A copy of the repository runs its own files. Through curl, the installer
# keeps a copy in the runtime folder and updates it on each run.
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/scripts/install.py" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [ "$MODE" = uninstall ]; then
  # A copy installed from a clone has no source folder here, but the service
  # keeps its own copy of the scripts.
  for dir in "$SRC" "$RUNTIME/source" "$RUNTIME/app"; do
    if [ -n "$dir" ] && [ -f "$dir/scripts/uninstall.py" ]; then SRC="$dir"; break; fi
  done
  if [ ! -f "${SRC:-}/scripts/uninstall.py" ]; then
    # With the runtime folder gone, only the setting and the service are left.
    removed=""
    config="${CODEX_HOME:-$HOME/.codex}/config.toml"
    if grep -qs '^# Added by claude-for-chatgpt-desktop' "$config"; then
      python3 - "$config" "$(dirname "$config")/models_cache.json" <<'PY'
import os, re, sys
path = os.path.realpath(sys.argv[1])
with open(path, newline='') as f:
    lines = f.read().split('\n')
# The marker, and the picker's setting wherever it is in the root table.
ours = lambda line: re.match(r'[ \t]*openai_base_url[ \t]*=', line) and '127.0.0.1' in line and '/g/' in line
quotes = lambda line, inside: re.findall(r'"""|\'\'\'', line.split('#')[0] if inside is None else line)
kept, inside, root, dropped = [], None, True, None
for i, line in enumerate(lines):
    if inside is None and line.lstrip().startswith('['):
        root = False
    if root and inside is None:
        if line.startswith('# Added by claude-for-chatgpt-desktop'):
            continue
        if ours(line):
            dropped = i
            continue
        # The blank line the picker put between its setting and a table.
        if dropped == i-1 and line == '' and i+1 < len(lines) and lines[i+1].lstrip().startswith('['):
            continue
    for quote in quotes(line, inside):
        inside = quote if inside is None else None if quote == inside else inside
    kept.append(line)
# A Claude model the app saved as the default would make new chats fail.
inside = None
for i, line in enumerate(kept):
    if inside is None and line.lstrip().startswith('['):
        break
    if inside is None and re.match(r'[ \t]*model[ \t]*=[ \t]*"claude-(fable|opus|sonnet|haiku)(-[0-9]+)*"', line):
        del kept[i]
        break
    for quote in quotes(line, inside):
        inside = quote if inside is None else None if quote == inside else inside
temporary = path + '.picker-tmp'
if os.path.exists(temporary):
    os.unlink(temporary)
with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', newline='') as f:
    f.write('\n'.join(kept))
os.chmod(temporary, os.stat(path).st_mode & 0o777)
os.replace(temporary, path)
# The app's saved model list still has the Claude entries; it downloads a new one.
cache = sys.argv[2]
if os.path.exists(cache) and '"claude-' in open(cache, errors='replace').read():
    os.unlink(cache)
PY
      say "Removed the picker setting from $config. Restart ChatGPT."
      removed=1
    fi
    label=io.github.wuchris-ch.claude-for-chatgpt-desktop
    plist="$HOME/Library/LaunchAgents/$label.plist"
    # The service names the runtime folder it runs from. One installed with a
    # different CLAUDE_BRIDGE_RUNTIME is another copy, and keeps running.
    owner=$(plutil -extract EnvironmentVariables.CLAUDE_BRIDGE_RUNTIME raw -o - "$plist" 2>/dev/null || true)
    if [ -f "$plist" ] && [ "${owner%/}" = "${RUNTIME%/}" ]; then
      launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
      rm -f "$plist"
      say "Removed the background service."
      removed=1
    elif [ -f "$plist" ]; then
      say "Left the background service in place: it runs the copy in ${owner:-another folder}."
    fi
    [ -n "$removed" ] || fail "Nothing to uninstall: no copy of Claude for ChatGPT Desktop was found in $RUNTIME."
    exit 0
  fi
  cd "$SRC"
  # Copies from before 0.3.6 remove the service without turning picker mode
  # off, which would leave GPT pointing at a bridge that is gone.
  python3 scripts/picker.py uninstall
  python3 scripts/uninstall.py
  say "Removed. Your Claude profile, history and logs stay in $RUNTIME."
  echo "To delete them too: python3 \"$SRC/scripts/uninstall.py\" --delete-data"
  exit 0
fi

[ -d "$APP" ] || fail "The ChatGPT desktop app is not in /Applications. Install it from https://chatgpt.com/download, then run this again."
# Setup builds Claude's picker entries from the model list the app downloads
# into its profile when it first opens.
[ -f "${CODEX_HOME:-$HOME/.codex}/models_cache.json" ] \
  || fail "Open the ChatGPT app once and sign in, then run this again."

if [ "$(node_major)" -lt 24 ]; then
  if command -v brew >/dev/null && ask "Node.js 24 or later is needed. Install or upgrade it with Homebrew now?"; then
    if brew list node >/dev/null 2>&1; then brew upgrade node; else brew install node; fi
    hash -r
  fi
  [ "$(node_major)" -ge 24 ] || fail "Node.js 24 or later is needed. Install it from https://nodejs.org (or brew install node), then run this again."
fi

command -v claude >/dev/null \
  || fail "Claude Code is not installed. Install it (https://code.claude.com/docs/en/setup), run claude once to sign in, then run this again."
# The bridge relies on what Claude Code does since 2.1.321. Opus 5.6 and
# Sonnet 5.6 need 2.1.354; an older one runs the 5.5 models. Homebrew and npm
# copies print their own update command instead.
claude_version() { claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true; }
older() { [ -n "$1" ] && [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -1)" = "$1" ]; }
if older "$(claude_version)" 2.1.354; then
  if ask "Claude Code $(claude_version) is installed. Update it, so Opus 5.6 and Sonnet 5.6 are available?"; then
    claude update </dev/tty || true
    hash -r
  fi
  if older "$(claude_version)" 2.1.321; then
    fail "Claude Code $(claude_version) is too old for the bridge, which needs 2.1.321 or later. Update it (claude update, or the way you installed it), then run this again."
  fi
fi
# API key mode, set with setup.py --auth api-key, needs no login.
if ! grep -qs '"auth": "api_key"' "$RUNTIME/launch.json"; then
  login=$(claude auth status --json 2>/dev/null || true)
  if [[ $login =~ \"loggedIn\":\ *false ]]; then
    if ask "Claude Code is not signed in. Sign in now?"; then
      claude auth login </dev/tty
    else
      fail "Run claude once and sign in, then run this again."
    fi
  fi
fi

if [ -z "$SRC" ]; then
  SRC="$RUNTIME/source"
  if [ -d "$SRC/.git" ]; then
    say "Updating $SRC"
    git -C "$SRC" pull --ff-only --quiet || fail "Could not update $SRC. If you changed files there, undo the changes and run this again."
  else
    say "Downloading to $SRC"
    mkdir -p "$(dirname "$RUNTIME")"
    [ -d "$RUNTIME" ] || mkdir -m 700 "$RUNTIME"
    git clone --quiet --depth 1 "$REPO" "$SRC"
  fi
fi
cd "$SRC"

say "Installing dependencies"
npm ci --no-audit --no-fund --loglevel=error

say "Installing the background service"
python3 scripts/install.py

if [ "$MODE" = window ]; then
  # Switching from the picker: GPT goes straight to OpenAI again.
  if [ -f "$RUNTIME/picker.json" ]; then
    say "Taking Claude out of the ChatGPT model picker"
    python3 scripts/picker.py uninstall
  fi
  say "Opening the Claude window"
  python3 scripts/launch.py
  echo "Sign into ChatGPT once in the new window. To open it later, double-click \"Open ChatGPT with Claude.command\" in $SRC."
  exit 0
fi

picker=$(python3 scripts/picker.py status)
if [[ $picker == *"Picker mode: on"* ]]; then
  say "Claude is already in the ChatGPT model picker. Everything is up to date."
  exit 0
fi
say "Adding Claude to the ChatGPT model picker"
python3 scripts/picker.py install \
  || fail "Picker mode could not be turned on (see above). For a separate Claude window instead, run this again with --window."

# Only one ChatGPT window can be restarted safely; with more, the user does it.
# The separate Claude window runs the same app with its own --user-data-dir.
instances() { ps -axo command= | grep -E "^$APP/Contents/MacOS/ChatGPT( |\$)" || true; }
main=$(instances | grep -vc -- '--user-data-dir' || true)
others=$(instances | grep -c -- '--user-data-dir' || true)
if [ "$main" = 0 ] && [ "$others" = 0 ]; then
  open "$APP"
elif [ "$main" = 0 ]; then
  echo "Open ChatGPT to see Claude in the model picker."
elif [ "$main" = 1 ] && [ "$others" = 0 ] && ask "ChatGPT needs to reopen to show Claude. Reopen it now?"; then
  osascript -e 'tell application id "com.openai.codex" to quit' >/dev/null
  for _ in $(seq 1 100); do pgrep -xq ChatGPT || break; sleep 0.2; done
  open "$APP"
else
  echo "Quit and reopen ChatGPT to see Claude in the model picker."
fi
say "Done. In any chat, open the model picker and choose a Claude model."
echo "To update, run the same command again. To remove: curl -fsSL https://raw.githubusercontent.com/wuchris-ch/claude-for-chatgpt-desktop/main/install.sh | bash -s -- --uninstall"
