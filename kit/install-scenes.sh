#!/usr/bin/env bash
# Provision the staged kit's renderer. The downloaded kit supplies Pixel and pins Electron.
set -euo pipefail
cd "$(dirname "$0")"
target=$(node -p 'process.platform + "-" + process.arch')
case "$target" in
  darwin-arm64|darwin-x64|linux-arm64|linux-x64) ;;
  *) echo "Pixel scenes are unavailable for $target."; exit 0 ;;
esac
# Select the official Electron release archive and its pinned SHA-256.
read -r digest archive < <(awk -v target="-$target.zip" 'index($2, target) {print $1, $2}' electron.sha256)
release=${archive#electron-}
release=${release%-$target.zip}

# Check the optional CLI dependency from the kit whose renderer will load it.
node -e "require.resolve('playwright-core', {paths: [process.cwd()]})"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/aex/electron"
mkdir -p "$cache"
# Either platform has a SHA-256 tool. Read from stdin to avoid path quoting in checksum files.
verified() {
  local sum
  if command -v sha256sum >/dev/null; then sum=$(sha256sum < "$1") || return 1
  else sum=$(shasum -a 256 < "$1") || return 1; fi
  [ "${sum%% *}" = "$digest" ]
}
if [ ! -f "$cache/$archive" ] || ! verified "$cache/$archive"; then
  download=$(mktemp "$cache/.download.XXXXXXXX")
  trap 'rm -f "$download"' EXIT
  curl --fail --location --silent --show-error --retry 2 --proto '=https' --proto-redir '=https' \
    "https://github.com/electron/electron/releases/download/$release/$archive" -o "$download"
  verified "$download" || { echo "Checksum mismatch for $archive" >&2; exit 1; }
  mv -f "$download" "$cache/$archive"
fi

mkdir -p raw/dist
unzip -q "$cache/$archive" -d raw/dist
mv pixel-platforms/pixel.cjs pixel-platforms/NOTICE.* raw/dist/
mv "pixel-platforms/$target.node" raw/dist/pixel.node
rm -rf pixel-platforms
