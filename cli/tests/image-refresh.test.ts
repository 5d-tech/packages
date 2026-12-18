// Unit tests for the hourly background image refresh helper.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IMAGE_REFRESH_INTERVAL_MS,
  recordImageCheck,
  refreshImageInBackground,
  shouldRefreshImage,
} from "../src/cli/imageRefresh";

describe("imageRefresh", () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "aex-image-refresh-test-"));
  });

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  test("shouldRefreshImage skips digest-pinned images", async () => {
    const pinned = `ghcr.io/5d-tech/silver/agrt@sha256:${"a".repeat(64)}`;
    expect(await shouldRefreshImage(pinned, { cacheDir })).toBe(false);
  });

  test("shouldRefreshImage enforces the hourly interval per image", async () => {
    const image = "ghcr.io/5d-tech/silver/agrt:latest";
    const t0 = 1_700_000_000_000;
    expect(await shouldRefreshImage(image, { cacheDir, now: t0 })).toBe(true);

    await recordImageCheck(image, { cacheDir, now: t0 });
    expect(
      await shouldRefreshImage(image, {
        cacheDir,
        now: t0 + IMAGE_REFRESH_INTERVAL_MS - 1,
      }),
    ).toBe(false);
    expect(
      await shouldRefreshImage(image, {
        cacheDir,
        now: t0 + IMAGE_REFRESH_INTERVAL_MS,
      }),
    ).toBe(true);
  });

  test("concurrent recordImageCheck calls for different images do not clobber each other", async () => {
    const imgA = "ghcr.io/5d-tech/silver/agrt:latest";
    const imgB = "ghcr.io/5d-tech/silver/agrt:canary";
    const t0 = 1_700_000_000_000;

    await Promise.all([
      recordImageCheck(imgA, { cacheDir, now: t0 }),
      recordImageCheck(imgB, { cacheDir, now: t0 }),
    ]);

    expect(await shouldRefreshImage(imgA, { cacheDir, now: t0 + 1000 })).toBe(
      false,
    );
    expect(await shouldRefreshImage(imgB, { cacheDir, now: t0 + 1000 })).toBe(
      false,
    );
  });

  test("refreshImageInBackground pulls once per hour and swallows errors", async () => {
    const image = "ghcr.io/5d-tech/silver/agrt:latest";
    const t0 = 1_700_000_000_000;
    const calls: string[] = [];

    const first = refreshImageInBackground(image, {
      cacheDir,
      now: t0,
      pullImage: async (ref) => {
        calls.push(ref);
        throw new Error("offline");
      },
    });
    await first.done;
    expect(calls).toEqual([image]);

    // Within the hour: skipped without calling pullImage again.
    const second = refreshImageInBackground(image, {
      cacheDir,
      now: t0 + 1000,
      pullImage: async (ref) => {
        calls.push(ref);
      },
    });
    await second.done;
    expect(calls).toEqual([image]);

    // After an hour: pulls again.
    const third = refreshImageInBackground(image, {
      cacheDir,
      now: t0 + IMAGE_REFRESH_INTERVAL_MS,
      pullImage: async (ref) => {
        calls.push(ref);
      },
    });
    await third.done;
    expect(calls).toEqual([image, image]);
  });

  test("stop() aborts an in-flight background pull", async () => {
    const image = "ghcr.io/5d-tech/silver/agrt:latest";
    let aborted = false;
    let started!: () => void;
    const pullStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const handle = refreshImageInBackground(image, {
      cacheDir,
      pullImage: async (_ref, signal) => {
        started();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    await pullStarted;
    handle.stop();
    await handle.done;
    expect(aborted).toBe(true);
  });
});
