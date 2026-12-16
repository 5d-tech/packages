#!/bin/sh
# Build the opt-in offscreen bitmap to POSIX shared-memory Node-API addon.
set -eu
cd "$(dirname "$0")"
headers=${NODE_INCLUDE_DIR:-$(node -p 'require("node:path").resolve(process.execPath, "../../include/node")')}
mkdir -p dist
case "$(uname -s)" in
  Darwin) set -- -bundle -undefined dynamic_lookup ;;
  Linux) set -- -shared -fPIC -lrt ;;
  *) echo 'The raw viewer needs POSIX shared memory.' >&2; exit 1 ;;
esac
cc -std=c11 -O3 -Wall -Wextra -Werror -I"$headers" shm.c "$@" -o dist/shm.node
