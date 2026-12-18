#!/bin/sh
# Bundle the presenter for a local viewer, or prebuild every binding for the universal kit.
set -eu
cd "$(dirname "$0")"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp presenter/package.json presenter/bun.lock "$stage/"
case "${1:-}" in
  --kit) output=../pixel-platforms; set -- '--os=*' '--cpu=*' ;;
  '') output=dist; set -- ;;
  *) echo 'usage: build-pixel.sh [--kit]' >&2; exit 2 ;;
esac
(cd "$stage" && bun install --frozen-lockfile --ignore-scripts --linker hoisted "$@")
cp pixel.cjs "$stage/entry.cjs"
mkdir -p "$output"
# Bundle from inside the stage with a relative entry, so the comments Bun
# writes read node_modules/... and not the temp folder's path.
out=$(cd "$output" && pwd)
(cd "$stage" && bun build ./entry.cjs --target=node --format=cjs --outfile "$out/pixel.cjs")
cp presenter/LICENSE.pixel "$output/NOTICE.pixel"
for dep in react react-reconciler scheduler loose-envify js-tokens; do
  cp "$stage/node_modules/$dep/LICENSE" "$output/NOTICE.$dep"
done
if [ "$output" = dist ]; then
  target=$(node -p 'process.platform + "-" + process.arch')
  cp "$stage/node_modules/@zenbu-labs/pixel-native-$target/pixel.node" dist/pixel.node
else
  for target in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
    cp "$stage/node_modules/@zenbu-labs/pixel-native-$target/pixel.node" "$output/$target.node"
  done
fi
