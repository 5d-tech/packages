// Live check that `aex run` enforces the agent's internet setting in a real
// microsandbox VM, through the same network wiring a run uses
// (configureSandboxNetwork). It boots an `alpine` image, so it needs the
// microsandbox runtime and a registry: run it with
//
//   AEX_LIVE_MICROSANDBOX=1 bun test tests/network-live.test.ts
//
// Without that variable the tests are skipped.

import { expect, test } from "bun:test";
import {
  configureSandboxNetwork,
  pickFreePort,
  type SandboxSpec,
} from "../src/cli/run";

const live = process.env.AEX_LIVE_MICROSANDBOX === "1";
const BOOT_TIMEOUT_MS = 180_000;

/** Boots a VM with the run's network wiring and reports which URLs answer. */
async function reachable(
  internetOff: SandboxSpec["internetOff"],
  urls: readonly string[],
): Promise<Record<string, boolean>> {
  const { Sandbox } = await import("microsandbox");
  const hostPort = await pickFreePort();
  const sandbox = await Sandbox.builder(`aex-network-check-${Date.now()}`)
    .image("alpine")
    .cpus(1)
    .memory(512)
    .network((network) =>
      configureSandboxNetwork(network, {
        hostPort,
        guestPort: 8082,
        internetOff,
      }),
    )
    .create();
  try {
    const result: Record<string, boolean> = {};
    for (const url of urls) {
      const output = await sandbox.shell(
        `wget -q -T 8 -O /dev/null '${url}' && echo reached`,
      );
      result[url] = output.stdout().trim() === "reached";
    }
    return result;
  } finally {
    await sandbox.kill().catch(() => undefined);
  }
}

test.skipIf(!live)(
  "internet off: the guest reaches the allowed hosts and nothing else",
  async () => {
    expect(
      await reachable(
        // Stand-ins for the token broker and RT URLs of a platform run.
        { allowedUrls: ["https://example.com/api/tokens/v1"] },
        [
          "https://example.com/",
          "https://www.google.com/",
          "http://example.com/",
          "http://1.1.1.1/",
        ],
      ),
    ).toEqual({
      "https://example.com/": true,
      "https://www.google.com/": false,
      // Only the allowed URL's port: plain http to the same host is refused.
      "http://example.com/": false,
      "http://1.1.1.1/": false,
    });
  },
  BOOT_TIMEOUT_MS,
);

test.skipIf(!live)(
  "internet on: the guest reaches the public internet",
  async () => {
    expect(
      await reachable(undefined, [
        "https://example.com/",
        "https://www.google.com/",
      ]),
    ).toEqual({
      "https://example.com/": true,
      "https://www.google.com/": true,
    });
  },
  BOOT_TIMEOUT_MS,
);
