// Launch the browser with desktop and locale settings. Agent credentials belong to the CLI.
import { env } from "node:process";

/** Environment used by Chromium and Electron, including the Linux display and macOS temp dir. */
export function browserEnv() {
  const kept: Record<string, string> = {};
  for (const name of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "SystemRoot",
    "WINDIR",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
  ]) {
    const value = env[name];
    if (value !== undefined) kept[name] = value;
  }
  return kept;
}

/** The integrated viewer serves all approved bytes through the CLI's request handler. */
export const offlineBrowserArgs = [
  "--disable-background-networking",
  "--dns-prefetch-disable",
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
];
