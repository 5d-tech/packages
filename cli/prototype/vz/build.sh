#!/bin/bash
# Compile and ad-hoc sign the local helper with only Apple's virtualization entitlement.
set -euo pipefail
cd "$(dirname "$0")"
: "${AEX_VZ_HOME:?Set AEX_VZ_HOME}"
mkdir -p "$AEX_VZ_HOME"
swiftc -O -target arm64-apple-macos13 -module-cache-path "$AEX_VZ_HOME/modules" vm.swift -o "$AEX_VZ_HOME/aex-vz"
codesign --force --sign - --entitlements entitlements.plist "$AEX_VZ_HOME/aex-vz"
