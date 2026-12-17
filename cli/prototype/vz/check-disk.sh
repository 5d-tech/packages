#!/bin/bash
# Verify the signed helper rejects changed bytes and only reaps abandoned clones.
set -euo pipefail
umask 077
helper="$AEX_VZ_HOME/aex-vz"
work=$(mktemp -d "$AEX_VZ_HOME/check.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir .aex-runs
live=".aex-runs/run-$$.ext4"
touch "$live" .aex-runs/keep
true &
dead=$!
wait "$dead"
touch ".aex-runs/run-$dead.ext4"
mkfile -n 6g seed
printf abc | dd of=seed conv=notrunc 2>/dev/null
digest=$("$helper" --disk-digest seed)
printf abd | dd of=seed conv=notrunc 2>/dev/null
if "$helper" missing-kernel "$work/seed" 1 1024 . . . "$digest" none 2>error; then
  exit 1
fi
grep -q 'disk digest mismatch' error
test -f "$live"
test -f .aex-runs/keep
test ! -e ".aex-runs/run-$dead.ext4"
test "$(find .aex-runs -name '*.ext4' | wc -l)" -eq 1
echo "Rejected changed disk and preserved the live clone."
