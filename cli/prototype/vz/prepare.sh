#!/bin/bash
# Export the AMD64 member of a pinned OCI index. Keep the boot shim out of the published image.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${AEX_VZ_HOME:?Set AEX_VZ_HOME to a dedicated absolute directory}"
image=${1:?Pass a multi-platform agrt image pinned by index digest}
if [[ "$AEX_VZ_HOME" != /* || ! "$image" =~ ^(.+)@sha256:([0-9a-f]{64})$ ]]; then
  echo "Use an absolute AEX_VZ_HOME and an image like registry/repo@sha256:<index digest>." >&2
  exit 1
fi
repo=${BASH_REMATCH[1]}
digest=${BASH_REMATCH[2]}
mkdir -p "$AEX_VZ_HOME/images"
seed="$AEX_VZ_HOME/images/$digest"
work=$(mktemp -d "$AEX_VZ_HOME/prepare.XXXXXXXX")
# Only remove the temporary container and the private directory created by this invocation.
cleanup() {
  if [[ -n "${container:-}" ]]; then docker rm "$container" >/dev/null || true; fi
  rm -rf "$work"
}
container=
trap cleanup EXIT
docker buildx imagetools inspect --raw "$image" > "$work/index.json"
test "$(shasum -a 256 "$work/index.json" | cut -d' ' -f1)" = "$digest"
amd=$(jq -er '
  def member($arch): [.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest]
    | select(length == 1) | .[0] | select(test("^sha256:[0-9a-f]{64}$"));
  select(member("arm64")) | member("amd64")' "$work/index.json")
sourceImage="$repo@$amd"
if ! docker image inspect "$sourceImage" >/dev/null 2>&1; then
  docker pull --platform linux/amd64 "$sourceImage"
fi
test "$(docker image inspect "$sourceImage" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
zig cc -target aarch64-linux-musl -Os -static -s init.c -o "$work/init"
cp guest.py "$work/"
container=$(docker create --platform linux/amd64 --network none "$sourceImage")
docker export -o "$work/seed.tar" "$container"
builder=debian@sha256:1d04200c2ece1d4d75a2a6f8e11ebce7d86a2ae28b34bb2c9cbb3ee9f4953e75
docker run --rm --network none --platform linux/arm64 -v "$work:/out" "$builder" sh -ec '
mkdir /rootfs
tar -xf /out/seed.tar -C /rootfs
cp /out/init /out/guest.py /rootfs/
chmod 755 /rootfs/init
truncate -s 6G /out/guest.ext4
mkfs.ext4 -q -F -m 0 -d /rootfs /out/guest.ext4'
chmod 600 "$work/guest.ext4"
disk=$("$AEX_VZ_HOME/aex-vz" --disk-digest "$work/guest.ext4")
shim=$(cat init.c guest.py | shasum -a 256 | cut -d' ' -f1)
jq -n --arg image "$sourceImage" --arg shim "$shim" --arg disk "$disk" \
  '{image: $image, shim: $shim, disk: $disk}' > "$work/receipt.json"
mv "$work/guest.ext4" "$seed.ext4"
mv "$work/receipt.json" "$seed.receipt.json"
mv "$work/index.json" "$seed.json"
printf '%s\n' "$image" > "$work/image"
mv "$work/image" "$AEX_VZ_HOME/image"
