// `aex publish` — pack (if needed), verify locally, and publish a bundle to the
// platform via the backend publish RPCs.
//
// Publishing is AUTHENTICATED: the RPCs are called with the credential from
// `aex login` (see rpcClient.ts) and the backend resolves the owner from it —
// there is no owner field on the wire. An unauthenticated run fails up front
// with a "run `aex login`" message before any packing or uploading.
//
// Flow:
//   1. Confirm identity (WhoAmI) — fail fast when not logged in.
//   2. Resolve the input to an `.axe` file: a directory is packed first (to a temp
//      file); an existing `.axe` is used as-is.
//   3. Verify locally with the streaming validator so obvious problems are caught
//      before any upload, and refuse a bundle that lacks a file its entrypoint
//      runs (entrypointFiles.ts).
//   4. InitiatePublish → presigned PUT → upload the bytes directly to storage
//      (the backend never sees them) → FinalizePublish.
//   5. Render the result: the stored agent, or the validator's typed issues.

import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleepMs } from "node:timers/promises";
import {
  AGENT_FILE_EXTENSION,
  fileSource,
  type ValidateBundleResult,
  validateBundle,
} from "@axe-protocol/core";
import { invalidHandleReason, normalizeHandle } from "@axe-protocol/core/refs";
import { openBrowser } from "./auth";
import { formatBundleIssueLines } from "./bundleIssues";
import {
  missingEntrypointFiles,
  missingEntrypointMessage,
} from "./entrypointFiles";
import { hashFile } from "./fileHash";
import { runPack } from "./pack";
import { Code, PlatformError, PublishStatus } from "./platformApi";
import { createAuthenticatedAppClient, NotLoggedInError } from "./rpcClient";
import { approvalWebOrigin } from "./run";
import { style } from "./termUi";

export interface PublishCommandOptions {
  /** Directory to pack, or a path to an existing `.axe` bundle. */
  input: string;
  /** Publish as a public (discoverable) agent. Defaults to private. */
  public?: boolean;
  /** Publish as open: public, and anyone may download the bundle. Wins over `public`. */
  open?: boolean;
  /**
   * Target namespace handle (`--to <handle>`). Defaults to the personal
   * namespace. Membership is validated server-side; the flag is checked
   * against WhoAmI's namespace list up front for a fast, friendly error.
   */
  to?: string;
  /** Optional "what's new" note for this version (`--note <text>`). */
  note?: string;
  /** Base URL of the Agency platform (e.g. https://app.agency). */
  platformUrl: string;
}

export interface PublishOutcome {
  agentId: string;
  name: string;
  version: string;
  visibility: "public" | "private" | "open";
  /** The agent's page on the platform (`/@<namespace>/<name>`). */
  pageUrl: string;
  /** Where the agent's owner manages it: the agent's page with `edit=1`, which opens the owner's editor on the host. */
  webUrl: string;
  /** The publishing account's handle (from WhoAmI), for the success output. */
  ownerUsername: string;
  /** The namespace the agent was published into (`@handle`). */
  namespaceHandle: string;
  /** A link that lets someone skip the waitlist; set only when the platform returned one. */
  inviteUrl?: string;
  /** Invites the agent has left; set together with `inviteUrl`. */
  invitesLeft?: number;
}

/**
 * The lines `aex publish` prints after the manage link. A private publish
 * gets a hint on how to get an invite link (no number: the CLI does not know
 * the agent's limit). A public or open publish gets the invite link and how
 * many are left when the platform returned one, and nothing otherwise.
 */
export function inviteLines(
  outcome: Pick<PublishOutcome, "visibility" | "inviteUrl" | "invitesLeft">,
): string[] {
  if (outcome.visibility === "private") {
    return [
      style.dim(
        "  Publish with --public or --open to get an invite link: whoever signs up with it skips the waitlist",
        process.stdout,
      ),
    ];
  }
  if (!outcome.inviteUrl) return [];
  const lines = [`  invite:     ${outcome.inviteUrl}`];
  if (outcome.invitesLeft !== undefined) {
    lines.push(
      style.dim(
        `  ${outcome.invitesLeft} left · whoever signs up with it skips the waitlist`,
        process.stdout,
      ),
    );
  }
  return lines;
}

/** The host's limit on a release note, in characters (code points). */
const MAX_RELEASE_NOTE_CHARS = 2000;

/**
 * Normalizes `--note` into the InitiatePublish `releaseNote`: trimmed, and
 * undefined when absent or blank so the field is never sent empty. A note over
 * the host's limit fails here, before any pack or upload work.
 */
export function resolveReleaseNote(
  note: string | undefined,
): string | undefined {
  const trimmed = note?.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("\u0000")) {
    throw new Error("--note must be plain text (it contains a NUL character)");
  }
  const length = [...trimmed].length;
  if (length > MAX_RELEASE_NOTE_CHARS) {
    throw new Error(
      `--note must be plain text of at most ${MAX_RELEASE_NOTE_CHARS} characters; it is ${length}`,
    );
  }
  return trimmed;
}

/** Bytes read from the bundle per upload chunk. */
const UPLOAD_CHUNK_BYTES = 1024 * 1024;

/**
 * Upload a file to a presigned PUT URL, printing coarse byte progress. The
 * body streams from an open file handle one chunk at a time; the explicit
 * `content-length` is what object stores require of a presigned PUT, and both
 * Node's fetch and Bun's send it as given for a streamed body.
 */
async function uploadBundle(
  url: string,
  path: string,
  size: number,
): Promise<void> {
  const handle = await open(path, "r");
  let closed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  let sent = 0;
  let lastPct = -1;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = new Uint8Array(UPLOAD_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        await closeHandle();
        controller.close();
        return;
      }
      sent += bytesRead;
      const pct = Math.floor((sent / size) * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        process.stdout.write(`\r  uploading… ${pct}%`);
      }
      controller.enqueue(chunk.subarray(0, bytesRead));
    },
    cancel: () => closeHandle(),
  });
  try {
    // SAFETY: `duplex` is required by the Fetch standard for a streaming
    // request body and is implemented by Node (undici) and Bun, but lib.dom's
    // RequestInit predates it, so the option has to be attached where the
    // type cannot express it.
    const res = await fetch(url, {
      method: "PUT",
      body,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(size),
      },
      // Streaming request bodies require the half-duplex hint.
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    if (!res.ok) {
      process.stdout.write("\n");
      // Drain the error body so the connection isn't held open until GC.
      await res.body?.cancel().catch(() => {});
      throw new Error(`upload failed: ${res.status} ${res.statusText}`);
    }
    process.stdout.write("\r  uploading… done   \n");
  } finally {
    await closeHandle();
  }
}

/**
 * Resolves the publish input to an `.axe` file: a directory is packed into a
 * new private temp directory (returned for cleanup), an existing bundle file
 * is used as-is. `mkdtemp` makes the directory with mode 0700, so other local
 * accounts cannot read the packed copy of the agent's files whatever the
 * umask, and its random name means no one can plant a file or link there
 * first. Exported for tests.
 */
export async function resolveBundlePath(
  input: string,
): Promise<{ bundlePath: string; tempDir?: string }> {
  const info = await stat(input).catch(() => null);
  if (!info?.isDirectory()) {
    return { bundlePath: input };
  }
  const tempDir = await mkdtemp(join(tmpdir(), "aex-publish-"));
  try {
    const packed = await runPack({
      sourceDir: input,
      outputPath: join(tempDir, `bundle${AGENT_FILE_EXTENSION}`),
    });
    console.log(`packed ${packed.bundleName}@${packed.bundleVersion}`);
    return { bundlePath: packed.outputPath, tempDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Resolves the `--to` flag against the caller's WhoAmI identity into the
 * namespace the publish targets. Pure (exported for unit tests): normalizes
 * the handle to the same canonical form as every other handle surface,
 * rejects malformed handles, and rejects namespaces the account doesn't
 * belong to — listing the available ones — so the failure happens before any
 * pack/upload work. The backend re-validates membership regardless; the
 * personal namespace is always in the WhoAmI list, so `--to <own-handle>`
 * needs no special case.
 */
/** Who a publish is attributed to: the actor, and the namespace it lands in. */
export interface PublishTarget {
  ownerUsername: string;
  namespaceHandle: string;
}

export function resolvePublishTarget(
  identity: { username: string; namespaces: { handle: string }[] },
  to: string | undefined,
): PublishTarget {
  const target = to ? normalizeHandle(to.trim().replace(/^@/, "")) : undefined;
  if (target) {
    const reason = invalidHandleReason(target);
    if (reason !== null) {
      throw new Error(`invalid namespace handle "@${target}": ${reason}`);
    }
    if (!identity.namespaces.some((ns) => ns.handle === target)) {
      const available = identity.namespaces
        .map((ns) => `@${ns.handle}`)
        .join(", ");
      throw new Error(
        `you are not a member of "@${target}" (your namespaces: ${available})`,
      );
    }
  }
  return {
    ownerUsername: identity.username,
    namespaceHandle: target ?? identity.username,
  };
}

/**
 * Verifies the bundle locally with the streaming validator and returns the
 * declaration for InitiatePublish (manifest identity + content hash), so
 * obvious problems are caught before any upload.
 */
async function verifyLocalBundle(
  bundlePath: string,
): Promise<{ name: string; version: string; sha256: string; size: number }> {
  const result: ValidateBundleResult = await validateBundle(
    fileSource(bundlePath),
  );
  if (!result.ok || !result.manifest) {
    throw new Error(
      `local verification failed:\n${formatBundleIssueLines(result.issues).join("\n")}`,
    );
  }
  const { name, version, entrypoint } = result.manifest;
  const missing = missingEntrypointFiles(
    result.manifest,
    result.lockfile?.files.map((file) => file.path) ?? [],
  );
  if (missing.length > 0) {
    throw new Error(
      `local verification failed: ${missingEntrypointMessage(entrypoint, missing)}`,
    );
  }
  const { sha256, size } = await hashFile(bundlePath);
  return { name, version, sha256, size };
}

/**
 * Turns a FinalizePublish response into the command's outcome: throws the
 * rejection (with the validator's typed issues) on failure, prints non-fatal
 * warnings on success (e.g. a prompt file over the projection cap was omitted
 * from the DB, never truncated — a null soul/system projection must be
 * explainable).
 */
function renderPublishResult(
  finalized: {
    status: PublishStatus;
    agent?: { id: string; name: string; version: string };
    issues: Parameters<typeof formatBundleIssueLines>[0];
    inviteUrl?: string;
    invitesLeft?: number;
  },
  context: {
    platformUrl: string;
    visibility: "public" | "private" | "open";
    ownerUsername: string;
    namespaceHandle: string;
  },
): PublishOutcome {
  if (finalized.status !== PublishStatus.COMPLETE || !finalized.agent) {
    const lines = formatBundleIssueLines(finalized.issues);
    throw new Error(
      `publish rejected:\n${lines.join("\n") || "  (no details)"}`,
    );
  }
  if (finalized.issues.length > 0) {
    console.warn("published with warnings:");
    for (const line of formatBundleIssueLines(finalized.issues)) {
      console.warn(line);
    }
  }
  const outcome: PublishOutcome = {
    agentId: finalized.agent.id,
    name: finalized.agent.name,
    version: finalized.agent.version,
    visibility: context.visibility,
    ...publishedAgentUrls(context.platformUrl, {
      name: finalized.agent.name,
      namespaceHandle: context.namespaceHandle,
    }),
    ownerUsername: context.ownerUsername,
    namespaceHandle: context.namespaceHandle,
  };
  // An empty string is how the wire says "none".
  if (finalized.inviteUrl) {
    outcome.inviteUrl = finalized.inviteUrl;
    outcome.invitesLeft = finalized.invitesLeft;
  }
  return outcome;
}

/**
 * The two links a published agent has on the platform: its page, which
 * people open to use it (`/@<namespace>/<name>`), and the same page with
 * `edit=1`, which opens the owner's editor on the host.
 */
export function publishedAgentUrls(
  platformUrl: string,
  agent: Pick<PublishOutcome, "name" | "namespaceHandle">,
): Pick<PublishOutcome, "pageUrl" | "webUrl"> {
  const base = platformUrl.replace(/\/+$/, "");
  const pageUrl = `${base}/@${encodeURIComponent(agent.namespaceHandle)}/${encodeURIComponent(agent.name)}`;
  return { pageUrl, webUrl: `${pageUrl}?edit=1` };
}

/** How often, and for how long, `aex publish` asks again while it waits for the approve. */
const APPROVAL_POLL_MS = 3_000;
const APPROVAL_TIMEOUT_MS = 15 * 60_000;

/** Seams for tests: the browser opener, the clock and the sleep. */
export interface PublishDeps {
  openUrl?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Run the publish flow. Returns the published agent's summary, or throws with a
 * readable message (validation failure, upload error, RPC error).
 */
export async function runPublish(
  opts: PublishCommandOptions,
  deps: PublishDeps = {},
): Promise<PublishOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => sleepMs(ms));
  const now = deps.now ?? Date.now;
  const platformUrl = opts.platformUrl.replace(/\/+$/, "");
  const releaseNote = resolveReleaseNote(opts.note);

  // 1. Confirm identity + target namespace before doing any work: no
  // credential (or a dead session) fails here with the login hint instead of
  // after a pack+upload.
  const client = createAuthenticatedAppClient(platformUrl);
  let ownerUsername: string;
  let namespaceHandle: string;
  try {
    ({ ownerUsername, namespaceHandle } = resolvePublishTarget(
      await client.whoAmI({}),
      opts.to,
    ));
  } catch (error) {
    throw toLoginHintError(error);
  }

  // 2. Resolve to an .axe file (pack a directory to a temp path).
  const { bundlePath, tempDir } = await resolveBundlePath(opts.input);

  try {
    // 3. Local streaming verify.
    const { name, version, sha256, size } = await verifyLocalBundle(bundlePath);
    const visibility = opts.open ? "open" : opts.public ? "public" : "private";

    // 4. Initiate → upload → finalize.
    console.log(
      `publishing ${name}@${version} (${visibility}) to @${namespaceHandle}…`,
    );
    let initiated: Awaited<ReturnType<typeof client.initiatePublish>>;
    try {
      initiated = await client.initiatePublish({
        name,
        version,
        sha256,
        sizeBytes: BigInt(size),
        visibility,
        // Omit for the personal namespace so older backends keep working.
        targetNamespace:
          namespaceHandle === ownerUsername ? undefined : namespaceHandle,
        releaseNote,
        supportsVerification: true,
      });
    } catch (error) {
      throw toLoginHintError(error);
    }
    await uploadBundle(initiated.uploadUrl, bundlePath, size);
    // Nothing reads the packed file after the upload, so it goes now: a
    // Ctrl-C during the approval wait leaves nothing in the temp folder.
    await removeTempDir(tempDir);

    // When the host asks for an approve, the link is shown only now, once the upload
    // has succeeded, so nobody approves a publish whose upload failed.
    // Validation runs only after the approve, so "validating…" is not shown.
    if (initiated.verifyUrl) {
      console.log(
        `Approve this publish in your browser: ${initiated.verifyUrl}`,
      );
      if (isOpenableVerifyUrl(initiated.verifyUrl, platformUrl)) {
        (deps.openUrl ?? openBrowser)(initiated.verifyUrl);
      }
    } else {
      console.log("  validating…");
    }
    const finalize = (signal?: AbortSignal) =>
      client.finalizePublish({ publishId: initiated.publishId }, { signal });
    // Without an approve link there is one finalize, as before.
    let finalized = initiated.verifyUrl ? undefined : await finalize();
    if (
      !finalized ||
      finalized.status === PublishStatus.AWAITING_VERIFICATION
    ) {
      console.log("  waiting for approval…");
      const deadline = now() + APPROVAL_TIMEOUT_MS;
      let asked = finalized !== undefined;
      let dropped = false;
      while (
        !finalized ||
        finalized.status === PublishStatus.AWAITING_VERIFICATION
      ) {
        if (asked) {
          if (now() >= deadline) {
            throw new Error("not approved in time; run aex publish again");
          }
          await sleep(Math.min(APPROVAL_POLL_MS, deadline - now()));
          // A sleep that reaches the deadline ends the wait here: a call
          // started with no time left would only get a 1 ms timeout (a real
          // timer, whatever clock is injected) and abort.
          if (now() >= deadline) {
            throw new Error("not approved in time; run aex publish again");
          }
        }
        asked = true;
        try {
          // A stalled call ends at the deadline (as DeadlineExceeded), so the
          // wait never runs past it. The time left is above 0 here; the floor
          // only guards a real clock that ticks between the check and this line.
          finalized = await finalize(
            AbortSignal.timeout(Math.max(1, deadline - now())),
          );
        } catch (error) {
          // A dropped connection or a busy platform is asked again until the
          // deadline; any other failure ends the publish.
          if (isTransientCallError(error)) {
            dropped = true;
            continue;
          }
          // After a dropped call, the platform may have run the publish that
          // call started; it then refuses the next one ("already …").
          if (dropped) {
            const { pageUrl } = publishedAgentUrls(platformUrl, {
              name,
              namespaceHandle,
            });
            throw new Error(
              `the publish may have finished; check the agent's page: ${pageUrl}`,
              { cause: error },
            );
          }
          throw error;
        }
      }
    }

    // 5. Render.
    return renderPublishResult(finalized, {
      platformUrl,
      visibility,
      ownerUsername,
      namespaceHandle,
    });
  } finally {
    await removeTempDir(tempDir);
  }
}

/**
 * Whether aex may open the approve link the platform sent: exactly
 * `<web origin>/publish/<id>`, where the web origin is `approvalWebOrigin`
 * (the origin login, web chat and runtime approvals open). No user info,
 * query, fragment or other spelling passes. Anything else is only printed:
 * the opener runs through `cmd` on Windows, where a character such as `&`
 * would start another command.
 */
export function isOpenableVerifyUrl(
  verifyUrl: string,
  platformUrl: string,
): boolean {
  let link: URL;
  let web: URL;
  try {
    link = new URL(verifyUrl);
    web = new URL(approvalWebOrigin(platformUrl));
  } catch {
    return false;
  }
  return (
    /^\/publish\/[A-Za-z0-9-]+$/.test(link.pathname) &&
    verifyUrl === `${web.origin}${link.pathname}`
  );
}

/** Removes the temp folder a packed bundle was written to, if any; idempotent. */
async function removeTempDir(tempDir: string | undefined): Promise<void> {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Whether a platform call failed for a reason that may pass on its own: no
 * HTTP answer (Unavailable, also 429/502/503/504) or a timeout.
 */
function isTransientCallError(cause: unknown): boolean {
  return (
    cause instanceof PlatformError &&
    (cause.code === Code.Unavailable || cause.code === Code.DeadlineExceeded)
  );
}

/**
 * Maps auth failures to the actionable "run `aex login`" message: a missing
 * credential (NotLoggedInError) and a backend Unauthenticated both mean the
 * caller needs to (re-)login. Anything else passes through untouched.
 */
function toLoginHintError(cause: unknown): Error {
  if (cause instanceof NotLoggedInError) return cause;
  if (cause instanceof PlatformError && cause.code === Code.Unauthenticated) {
    return new NotLoggedInError();
  }
  return cause instanceof Error ? cause : new Error(String(cause));
}
