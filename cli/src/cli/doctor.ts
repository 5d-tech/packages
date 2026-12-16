// `aex doctor` command handler: quick preflight diagnostics for auth, config,
// microsandbox runtime & cached image, PixelGUI scene renderer, and sessions.

import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  configPath,
  resolveConfiguredImage,
  resolvePlatformUrl,
} from "./config";
import { loadCredentials } from "./credentials";
import { cliErrorMessage } from "./rpcClient";
import { DEFAULT_AGRT_IMAGE } from "./run";
import { rendererUrl, sceneBrowserPath } from "./sceneRuntime";
import { listSavedSessions } from "./sessionsCommand";
import { formatBytes, style } from "./termUi";

/** Severity of one doctor check. */
export type CheckStatus = "ok" | "warn" | "fail";

/** Result of one diagnostic check. */
export interface DoctorCheck {
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

/** Runs all local environment checks for `aex doctor`. */
export async function runDoctor(
  opts: { platform?: string } = {},
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. Node runtime
  checks.push({
    label: "Runtime",
    status: "ok",
    detail: `Node ${process.version} (${process.platform}/${process.arch})`,
  });

  // 2. Platform & Auth
  const platformUrl = await resolvePlatformUrl(opts.platform);
  const creds = await loadCredentials(platformUrl).catch(() => undefined);
  if (creds) {
    checks.push({
      label: "Auth",
      status: "ok",
      detail: `signed in on ${platformUrl}`,
    });
  } else {
    checks.push({
      label: "Auth",
      status: "warn",
      detail: `not signed in on ${platformUrl}`,
      hint: "Run `aex login` to sign in, or pass `--api-url` for BYO mode.",
    });
  }

  // 3. Config & runtime image
  const configuredImage =
    (await resolveConfiguredImage()) ?? DEFAULT_AGRT_IMAGE;
  checks.push({
    label: "Config",
    status: "ok",
    detail: `${configPath()} (image: ${configuredImage})`,
  });

  // 4. Microsandbox SDK, DB, and cached image
  try {
    const { Image } = await import("microsandbox");
    const images = await Image.list();
    const cached = images.find((img) => img.reference === configuredImage);
    const msbHome =
      process.env.MSB_HOME?.trim() || join(homedir(), ".microsandbox");
    if (cached) {
      const size =
        cached.sizeBytes !== null ? `, ${formatBytes(cached.sizeBytes)}` : "";
      checks.push({
        label: "Microsandbox",
        status: "ok",
        detail: `${configuredImage} cached (${cached.layerCount} layers${size}; home: ${msbHome})`,
      });
    } else {
      checks.push({
        label: "Microsandbox",
        status: "warn",
        detail: `SDK ready, but ${configuredImage} is not cached yet (${images.length} other image(s))`,
        hint: "It will download automatically on your first `aex run`.",
      });
    }
  } catch (err) {
    checks.push({
      label: "Microsandbox",
      status: "fail",
      detail: cliErrorMessage(err),
      hint: "Ensure microsandbox native binaries are installed and MSB_HOME is writable.",
    });
  }

  // 5. The kit ships PixelGUI. The npm distribution uses Chromium.
  const scenesDir = dirname(fileURLToPath(rendererUrl));
  const pixelAddon = join(scenesDir, "raw", "dist", "pixel.node");
  const hasPixel = await access(pixelAddon)
    .then(() => true)
    .catch(() => false);
  if (hasPixel) {
    checks.push({
      label: "Scenes",
      status: "ok",
      detail: `PixelGUI ready (${pixelAddon})`,
    });
  } else {
    try {
      const browser = await sceneBrowserPath();
      await access(browser, constants.X_OK);
      checks.push({
        label: "Scenes",
        status: "ok",
        detail: `Chromium installed (${browser})`,
      });
    } catch {
      checks.push({
        label: "Scenes",
        status: "warn",
        detail: "Chromium unavailable",
        hint: process.env.SCENE_CHROMIUM
          ? "Check SCENE_CHROMIUM or unset it and run `aex scenes install`."
          : "Run `aex scenes install` to download Chromium for interactive scenes.",
      });
    }
  }

  // 6. Local sessions footprint
  const sessions = await listSavedSessions();
  const totalBytes = sessions.reduce((sum, s) => sum + s.sizeBytes, 0);
  checks.push({
    label: "Sessions",
    status: "ok",
    detail: `${sessions.length} saved (${formatBytes(totalBytes)})`,
  });

  return checks;
}

/** Formats {@link DoctorCheck} results for terminal display. */
export function formatDoctorReport(checks: readonly DoctorCheck[]): string {
  const lines: string[] = [];
  for (const check of checks) {
    const icon =
      check.status === "ok"
        ? style.green("✓")
        : check.status === "warn"
          ? style.yellow("!")
          : style.red("✗");
    lines.push(`${icon} ${style.bold(check.label.padEnd(13))} ${check.detail}`);
    if (check.hint) {
      lines.push(`  ${style.dim(`↳ ${check.hint}`)}`);
    }
  }
  return lines.join("\n");
}
