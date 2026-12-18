// Select local PIC, an explicit model endpoint, or the platform for aex run.
// Explicit endpoint settings take precedence over a saved PIC default.

import { AGENCY_PIC, resolvePlatformUrl } from "./config";
import { loadCredentials } from "./credentials";

/** How `aex run` obtains model access for the sandboxed agent. */
export type RunMode =
  | { kind: "local"; profile: string }
  /** Explicit OpenAI-compatible endpoint; no platform involvement. */
  | { kind: "byo"; apiUrl: string }
  /** Logged in: mint platform runtime capabilities for the run. */
  | { kind: "platform"; platformUrl: string }
  /** No endpoint and no login — the caller must resolve or fail. */
  | { kind: "unauthenticated"; platformUrl: string };

/** Inputs and test seams for {@link resolveRunMode}. */
export interface ResolveRunModeOptions {
  runtimeProfile?: string;
  defaultRuntimeProfile?: string;
  /** `--api-url` flag value, if any. */
  apiUrl?: string;
  /** `--platform` flag value, if any (normal config precedence applies). */
  platform?: string;
  /** Test seam: platform URL resolver. */
  platformResolver?: typeof resolvePlatformUrl;
  /** Test seam: credential lookup. */
  credentialLoader?: typeof loadCredentials;
}

/**
 * Resolves the run's model-access mode. BYO short-circuits before any platform
 * or credential lookup, so `--api-url` runs behave identically whether or not
 * the user is logged in anywhere.
 */
export async function resolveRunMode(
  opts: ResolveRunModeOptions,
): Promise<RunMode> {
  // Only the --api-url flag selects a direct endpoint. TOKENS_URL and
  // PIC_TOKENS_URL in the shell are not read: they are the names a host sets
  // for its guest, and a leftover export would silently bypass PIC.
  const apiUrl = (opts.apiUrl ?? "").trim();
  const explicit = opts.runtimeProfile?.trim();
  if (explicit === "") throw new Error("--pic requires a profile name");
  if (apiUrl && explicit)
    throw new Error("--pic cannot be combined with --api-url");
  if (apiUrl) return { kind: "byo", apiUrl };
  const profile = explicit ?? opts.defaultRuntimeProfile ?? AGENCY_PIC;
  if (profile !== AGENCY_PIC) return { kind: "local", profile };
  const platformUrl = await (opts.platformResolver ?? resolvePlatformUrl)(
    opts.platform,
  );
  const credential = await (opts.credentialLoader ?? loadCredentials)(
    platformUrl,
  );
  return credential
    ? { kind: "platform", platformUrl }
    : { kind: "unauthenticated", platformUrl };
}

/** The actionable error for an unauthenticated run with no BYO endpoint. */
export function unauthenticatedRunError(platformUrl: string): Error {
  return new Error(
    `not logged in to ${platformUrl}. Sign in to Agency with \`aex login\`, or bring your own providers with \`aex setup\`. ` +
      "For a model endpoint only, pass --api-url.",
  );
}
