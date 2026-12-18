#!/bin/bash
# Builds the Node entry of the CLI and installs it on the PATH as `aex`.
#
# `bun run build` (scripts/build.ts) bundles index.ts and everything it imports
# into dist/aex.mjs with a `#!/usr/bin/env node` shebang, the same file the
# package's `bin` points at. Only microsandbox stays external: it loads a
# native N-API addon that must live in a real node_modules. ~/.local/bin/aex
# is a symlink, so Node resolves it from cli/node_modules via the
# bundle's real path and a rebuild is picked up without reinstalling.

set -euo pipefail

CLI_DIR="$(cd -- "$(dirname -- "$0")/.." && pwd)"
(cd "$CLI_DIR" && bun run build)
mkdir -p "$HOME/.local/bin"
ln -sfn "$CLI_DIR/dist/aex.mjs" "$HOME/.local/bin/aex"
echo "installed $HOME/.local/bin/aex -> $CLI_DIR/dist/aex.mjs"
