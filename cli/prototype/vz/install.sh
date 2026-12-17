#!/bin/bash
# Prepare only the private staging directory. The CLI commits it after success.
set -euo pipefail
umask 077
image=$1
kernel=$2
if [[ -n "$kernel" ]]; then
  cp "$kernel" vmlinux
else
  echo "Downloading the Kata Containers 3.32.0 ARM64 kernel archive (697 MB)"
  curl -fL --proto '=https' --retry 2 -o kernel.tar.zst \
    https://github.com/kata-containers/kata-containers/releases/download/3.32.0/kata-static-3.32.0-arm64.tar.zst
  echo '8736c054d9223974735394f822000823baef509e1c33405ec798240fa9b6e4b5  kernel.tar.zst' | shasum -a 256 -c -
  tar -xOf kernel.tar.zst ./opt/kata/share/kata-containers/vmlinux-6.18.35-197 > vmlinux
  echo 'f437320bab94f19105d12b932aa29735f0d54d2588218872254367f312c1027c  vmlinux' | shasum -a 256 -c -
fi
test -s vmlinux
if [[ ! -f aex-vz ]]; then
  echo "Building the Apple VM helper from the packaged sources"
  bash build.sh
fi
chmod 700 aex-vz
codesign --verify --strict aex-vz
bash prepare.sh "$image"
