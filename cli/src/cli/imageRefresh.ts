// Hourly background image refresh for `aex run`.
//
// `aex run` boots non-local images with `if-missing` so startup never stalls on
// a registry round-trip. Once per hour per image reference, it triggers a
// fire-and-forget pull in the background so the next run picks up republished
// tags (such as `:latest`) without slowing down the current run.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Minimum time between background registry checks for the same image tag. */
export const IMAGE_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

/** Test seams and overrides for image freshness tracking. */
export interface ImageRefreshOptions {
  /** Current epoch milliseconds; defaults to `Date.now()`. */
  now?: number;
  /** Minimum interval between checks; defaults to 1 hour. */
  intervalMs?: number;
  /** Override for the per-image timestamp cache directory (used by tests). */
  cacheDir?: string;
  /** Pull implementation; defaults to microsandbox's `always` pull. */
  pullImage?: (image: string, signal: AbortSignal) => Promise<void>;
}

/** Handle returned by {@link refreshImageInBackground} to cancel on teardown. */
export interface BackgroundImageRefresh {
  /** Cancels any in-flight pull and prevents late cleanup work. */
  stop(): void;
  /** Resolves once the background check finishes (or is skipped/cancelled). */
  done: Promise<void>;
}

/** Returns the XDG-aware directory storing per-image last-check timestamps. */
export function imageChecksDir(): string {
  const cacheHome =
    process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(cacheHome, "aex", "image-checks");
}

function imageCheckFile(image: string, cacheDir?: string): string {
  const digest = createHash("sha256").update(image).digest("hex");
  return join(cacheDir ?? imageChecksDir(), `${digest}.txt`);
}

async function readImageCheck(
  image: string,
  cacheDir?: string,
): Promise<number | undefined> {
  try {
    const text = (
      await readFile(imageCheckFile(image, cacheDir), "utf8")
    ).trim();
    const parsed = Number(text);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records the current timestamp for an image check in a per-image file
 * (best-effort, atomic), so concurrent runs for different images never clobber
 * each other's timestamps.
 */
export async function recordImageCheck(
  image: string,
  opts: Pick<ImageRefreshOptions, "now" | "cacheDir"> = {},
): Promise<void> {
  const dir = opts.cacheDir ?? imageChecksDir();
  const file = imageCheckFile(image, dir);
  const now = opts.now ?? Date.now();
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tempPath = `${file}.tmp-${randomUUID()}`;
    await writeFile(tempPath, `${now}\n`);
    await rename(tempPath, file);
  } catch {
    // Best-effort cache metadata; never disrupt a run.
  }
}

/**
 * Returns whether an image tag is due for a background registry check.
 * Digest-pinned images (`@sha256:`) are immutable and never need refreshing.
 */
export async function shouldRefreshImage(
  image: string,
  opts: Pick<ImageRefreshOptions, "now" | "intervalMs" | "cacheDir"> = {},
): Promise<boolean> {
  if (image.includes("@sha256:")) return false;
  const now = opts.now ?? Date.now();
  const intervalMs = opts.intervalMs ?? IMAGE_REFRESH_INTERVAL_MS;
  const lastChecked = await readImageCheck(image, opts.cacheDir);
  return lastChecked === undefined || now - lastChecked >= intervalMs;
}

/**
 * Pulls an image into microsandbox's local cache using a throwaway sandbox and
 * destroys it immediately so no sandbox row is left behind.
 */
async function defaultPullImage(
  image: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const { Sandbox } = await import("microsandbox");
  if (signal.aborted) return;

  const name = `aex-refresh-${randomUUID()}`;
  const pending = await Sandbox.builder(name)
    .image(image)
    .cpus(1)
    .memory(256)
    .pullPolicy("always")
    .createWithPullProgress();

  const onAbort = () => {
    pending.cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) {
      pending.cancel();
      await Sandbox.remove(name).catch(() => {});
      return;
    }
    const sandbox = await pending.awaitSandbox();
    await sandbox.destroy().catch(() => {});
  } catch {
    // Offline, registry down, or cancelled on shutdown. Remove any partial
    // sandbox record left behind when cancellation raced creation.
    await Sandbox.remove(name).catch(() => {});
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Kicks off a non-blocking hourly registry refresh for a tagged image.
 * All errors are swallowed silently so background work never disrupts `aex run`.
 */
export function refreshImageInBackground(
  image: string,
  opts: ImageRefreshOptions = {},
): BackgroundImageRefresh {
  const controller = new AbortController();
  const pull = opts.pullImage ?? defaultPullImage;

  const done = (async () => {
    if (!(await shouldRefreshImage(image, opts))) return;
    if (controller.signal.aborted) return;
    // Record before pulling so concurrent `aex run` invocations don't all
    // stampede the registry at the same time.
    await recordImageCheck(image, opts);
    if (controller.signal.aborted) return;
    await pull(image, controller.signal);
  })().catch(() => {});

  return {
    stop() {
      controller.abort();
    },
    done,
  };
}
