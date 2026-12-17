// Source checkouts read these files on demand. The build embeds the same files in aex.mjs.
import { readFile } from "node:fs/promises";

/** Load the setup scripts and the locked source fallback for kits without the native helper. */
export async function appleAssets() {
  const names = [
    "build.sh",
    "prepare.sh",
    "install.sh",
    "entitlements.plist",
    "init.c",
    "guest.py",
    "vm.swift",
    "network/Cargo.toml",
    "network/Cargo.lock",
    "network/network.rs",
  ];
  return Promise.all(
    names.map(async (name) => ({
      name,
      text: await readFile(
        new URL("../../prototype/vz/" + name, import.meta.url),
        "utf8",
      ),
    })),
  );
}
