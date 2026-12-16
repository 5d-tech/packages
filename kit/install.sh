#!/usr/bin/env bash
# Installs the aex kit this script sits in: aex, the agent SDK, the specs,
# the docs, the examples and the build-agent skill, in one folder at
# $AEX_HOME (default ~/.aex).
#
# Download the kit zip, unzip it, and run:
#
#   bash aex-kit/install.sh
#
# Stop local aex runs before upgrading. The new kit keeps saved sessions and
# leaves the previous kit as a backup beside $AEX_HOME. Keep your own agents
# outside the installed kit.
#
# What it does:
#   1. Checks for Node 22 or later and npm, and says if Bun is missing.
#   2. Copies the kit to $AEX_HOME (the downloaded folder stays as it is)
#      and installs aex's npm dependencies and the terminal scene runtime.
#   3. Links ~/.local/bin/aex to $AEX_HOME/aex/aex.mjs.
#   4. Links the kit's skills into ~/.claude/skills and ~/.agents/skills, so
#      a coding agent (Claude Code, Codex, ...) finds them in any project.
#
# Settings (environment variables):
#   AEX_HOME       where the kit goes (default: ~/.aex)
#   AEX_BIN_DIR    where to link aex (default: ~/.local/bin)
#   AEX_YES=1      answer yes to every question (replace an existing aex link)

set -euo pipefail

AEX_HOME="${AEX_HOME:-$HOME/.aex}"
AEX_BIN_DIR="${AEX_BIN_DIR:-$HOME/.local/bin}"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'aex kit: %s\n' "$*" >&2
  exit 1
}

# Asks a yes/no question on the terminal. With no terminal the answer is no,
# unless AEX_YES=1.
confirm() {
  if [ "${AEX_YES:-}" = "1" ]; then return 0; fi
  if [ ! -r /dev/tty ]; then return 1; fi
  local answer
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r answer </dev/tty || return 1
  [ "$answer" = "y" ] || [ "$answer" = "Y" ]
}

# 1. Tools.
command -v node >/dev/null || fail "Node 22 or later is required: https://nodejs.org"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 22 ] || fail "Node 22 or later is required (found $(node --version))"
command -v npm >/dev/null || fail "npm is required (it comes with Node)"
if ! command -v bun >/dev/null; then
  say "Note: Bun is not installed. aex and the 'aex init' chat agent work without it,"
  say "but the examples and agents with a Pi harness or a scene build with Bun:"
  say "  curl -fsSL https://bun.sh/install | bash"
fi

# 2. The kit: the folder this script is in.
AEX_HOME="$(node -e 'console.log(require("node:path").resolve(process.argv[1]))' "$AEX_HOME")"
[ "$AEX_HOME" != "/" ] || fail "the root directory cannot be a kit"
kit="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
[ -f "$kit/VERSION" ] && [ -f "$kit/aex/aex.mjs" ] ||
  fail "$kit is not an unzipped aex kit; run install.sh from the aex-kit folder"
if [ "$kit" -ef "$AEX_HOME" ]; then
  fail "this is the installed kit at $AEX_HOME; run install.sh from a newly downloaded kit"
fi
if [ -e "$AEX_HOME" ] && [ ! -f "$AEX_HOME/VERSION" ]; then
  fail "$AEX_HOME exists and is not an aex kit; move it, or set AEX_HOME to another folder"
fi

parent="$(dirname "$AEX_HOME")"
# Staging inside the download would copy the kit into itself. Walk physical
# ancestors from the closest existing directory, including through aliases.
ancestor="$parent"
while [ ! -d "$ancestor" ]; do ancestor="$(dirname "$ancestor")"; done
ancestor="$(cd "$ancestor" && pwd -P)"
while [ -n "$ancestor" ]; do
  [ ! "$ancestor" -ef "$kit" ] || fail "choose an AEX_HOME outside the downloaded kit"
  ancestor="${ancestor%/*}"
done
mkdir -p "$parent"
parent="$(cd "$parent" && pwd -P)"
AEX_HOME="$parent/$(basename "$AEX_HOME")"
[ ! -L "$AEX_HOME" ] || fail "kit path is a symlink: $AEX_HOME"
lock="$AEX_HOME.install-lock"
mkdir -m 700 "$lock" || fail "another or interrupted install holds $lock"
work=""
backup=""

# Both directories are beside the kit, so these are renames, not copies.
rename_dir() {
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"
}

# Restore the previous kit on failure and release the install lock on exit.
cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  if [ "$status" -ne 0 ] && [ -n "$backup" ] && [ -d "$backup/kit" ]; then
    # A failed link or an interrupt can come after the second rename.
    if [ ! -e "$new" ]; then
      rename_dir "$AEX_HOME" "$new" || say "Could not move the new kit aside."
    fi
    [ ! -e "$AEX_HOME" ] && [ ! -L "$AEX_HOME" ] &&
      rename_dir "$backup/kit" "$AEX_HOME" ||
      say "Could not restore the previous kit. It is still at $backup/kit."
  fi
  if [ -n "$backup" ] && [ ! -e "$backup/kit" ]; then rmdir "$backup" || true; fi
  if [ -n "$work" ]; then rm -rf "$work" || true; fi
  rmdir "$lock" || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work="$(mktemp -d "$parent/.aex-stage.XXXXXXXX")"
say "Installing the aex kit $(cat "$kit/VERSION") from $kit"
new="$work/aex-kit"
cp -R "$kit" "$new"
rm -rf "$new/aex/node_modules"
say "Installing aex's dependencies"
(cd "$new/aex" && npm install --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error >/dev/null) ||
  fail "npm install failed in $new/aex"
say "Installing the terminal scene runtime"
bash "$new/aex/scenes/install-scenes.sh" || fail "could not install the scene runtime"

# A local run holds a PID in run.lock. A stale lock need not stop the upgrade.
require_idle_sessions() {
  local session file pid
  for session in "$AEX_HOME"/sessions/*; do
    [ ! -L "$session" ] || continue
    file="$session/run.lock"
    [[ -e "$file" || -L "$file" ]] || continue
    [ -f "$file" ] && [ ! -L "$file" ] && IFS= read -r pid < "$file" &&
      [[ "$pid" =~ ^[1-9][0-9]*$ ]] || fail "could not read session lock $file"
    if kill -0 "$pid" 2>/dev/null; then
      fail "stop your local aex runs before upgrading"
    fi
  done
}

# Copy saved sessions before touching the old kit. Do not follow file symlinks.
if [[ -e "$new/sessions" || -L "$new/sessions" ]]; then
  fail "the downloaded kit unexpectedly contains a sessions folder"
fi
if [[ -e "$AEX_HOME/sessions" || -L "$AEX_HOME/sessions" ]]; then
  [ -d "$AEX_HOME/sessions" ] && [ ! -L "$AEX_HOME/sessions" ] ||
    fail "cannot preserve $AEX_HOME/sessions: expected a directory, not a symlink"
  require_idle_sessions
  say "Preserving saved local sessions"
  cp -pPR "$AEX_HOME/sessions" "$new/sessions" ||
    fail "could not copy sessions; the previous kit was not changed"
  require_idle_sessions
fi
chmod +x "$new/aex/aex.mjs"
if [ -e "$AEX_HOME" ]; then
  backup="$(mktemp -d "$parent/.aex-backup.XXXXXXXX")"
  say "Keeping the previous kit at $backup/kit"
  rename_dir "$AEX_HOME" "$backup/kit" || fail "could not move the previous kit"
fi
rename_dir "$new" "$AEX_HOME" || fail "could not activate the new kit"
kit_version="$(cat "$AEX_HOME/VERSION")"

# 3. aex on PATH.
mkdir -p "$AEX_BIN_DIR"
bin="$AEX_BIN_DIR/aex"
target="$AEX_HOME/aex/aex.mjs"
if [ -L "$bin" ] && [ "$(readlink "$bin")" = "$target" ]; then
  : # Already ours.
elif [ -e "$bin" ] || [ -L "$bin" ]; then
  if confirm "$bin already exists ($(readlink "$bin" 2>/dev/null || echo 'a file')). Replace it with the kit's aex?"; then
    ln -sfn "$target" "$bin"
  else
    say "Left $bin as it is. The kit's aex is $target."
  fi
else
  ln -s "$target" "$bin"
fi

# 4. Skills, for coding agents in any project.
linked_skills=""
for skill in "$AEX_HOME"/.agents/skills/*/; do
  [ -d "$skill" ] || continue
  skill="${skill%/}"
  skill_name="$(basename "$skill")"
  for dir in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
    mkdir -p "$dir"
    link="$dir/$skill_name"
    if [ -L "$link" ] || [ ! -e "$link" ]; then
      ln -sfn "$skill" "$link"
    else
      say "Skipped $link: it exists and is not a link. Remove it to use the kit's $skill_name skill."
    fi
  done
  linked_skills="$linked_skills $skill_name"
done

say ""
say "Installed the aex kit $kit_version in $AEX_HOME"
say "  aex:     $bin -> $target"
say "  skills: ${linked_skills:- none} (in ~/.claude/skills and ~/.agents/skills)"
case ":$PATH:" in
  *":$AEX_BIN_DIR:"*) ;;
  *) say "" && say "$AEX_BIN_DIR is not on your PATH. Add it to your shell profile:" &&
    say "  export PATH=\"$AEX_BIN_DIR:\$PATH\"" ;;
esac
say ""
say "Next: read $AEX_HOME/README.md, or make your first agent:"
say "  aex init my-agent && cd my-agent && npm install && npm run build && aex run ."
