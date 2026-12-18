#!/bin/bash
# Compile and ad-hoc sign the local helper with only Apple's virtualization entitlement.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${AEX_VZ_HOME:?Set AEX_VZ_HOME}"
[[ "$AEX_VZ_HOME" = /* ]] || { echo "Use an absolute AEX_VZ_HOME" >&2; exit 1; }
mkdir -p "$AEX_VZ_HOME"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$AEX_VZ_HOME/target}"
export MACOSX_DEPLOYMENT_TARGET=13.0
cargo build --locked --release --manifest-path network/Cargo.toml
swiftc -O -target arm64-apple-macos13 -module-cache-path "$AEX_VZ_HOME/modules" vm.swift \
  "$CARGO_TARGET_DIR/release/libaex_network.a" -framework Security -framework Hypervisor \
  -framework SystemConfiguration -liconv -Xlinker -dead_strip -o "$AEX_VZ_HOME/aex-vz"
codesign --force --sign - --entitlements entitlements.plist "$AEX_VZ_HOME/aex-vz"
