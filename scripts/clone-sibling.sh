#!/bin/sh
# Clones a sibling 5D repository beside this one, where meta puts it
# (../<name>): on the branch this build is for if the sibling has one with the
# same name, otherwise on its default branch. Prints the commit it used, so a
# CI log shows what the build ran against. A folder already there is used as is.
#
#   scripts/clone-sibling.sh <name> [dest]
#
# BRANCH overrides the branch; by default it is the pull request's branch
# (GITHUB_HEAD_REF) or the pushed branch (GITHUB_REF_NAME).
set -eu

name="$1"
dest="${2:-../$name}"
url="https://github.com/5d-tech/$name.git"
branch="${BRANCH:-${GITHUB_HEAD_REF:-${GITHUB_REF_NAME:-}}}"

if [ -e "$dest" ]; then
  echo "$name: using $dest as it is, at $(git -C "$dest" rev-parse HEAD)"
  exit 0
fi

ref=""
if [ -n "$branch" ] && git ls-remote --exit-code --heads "$url" "$branch" >/dev/null 2>&1; then
  ref="$branch"
fi
if [ -n "$ref" ]; then
  git clone -q --depth 1 --branch "$ref" "$url" "$dest"
else
  git clone -q --depth 1 "$url" "$dest"
fi
echo "$name: $(git -C "$dest" rev-parse HEAD) (${ref:-default branch}) in $dest"
