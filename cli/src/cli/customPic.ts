// Trusted host modules and externally provisioned PIC sessions enter through the same listener.

import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentManifest } from "@axe-protocol/core";
import {
  connectPic,
  type PicLaunch,
  type PicLauncher,
  type PicSession,
} from "@pic-protocol/core";
import type { CustomProfile } from "@pic-protocol/core/configuration";
import { providerUrl } from "@pic-protocol/core/providers";
import { z } from "zod";

const Module = z.object({
  launch: z.custom<PicLauncher<AgentManifest>>(
    (value) => value instanceof Function,
  ),
});
const Session = z.object({
  endpoint: z.object({ fetch: z.function() }),
  token: z.string().trim().min(1),
  models: z.array(
    z.object({
      alias: z.string(),
      type: z.string(),
      model: z.string().optional(),
    }),
  ),
  grants: z.array(z.string()),
  dispose: z.function(),
});

/** Only an explicitly registered, absolute host path can supply executable code. */
export async function launchCustomPic(
  profile: CustomProfile,
  input: PicLaunch<AgentManifest>,
): Promise<PicSession> {
  if (profile.kind === "http") {
    if (
      input.grants !== undefined ||
      input.mcp !== undefined ||
      input.model !== undefined ||
      Object.keys(input.modelAliases).length
    )
      throw new Error(
        "An HTTP PIC session already has grants and model pins. Configure them on the server.",
      );
    const token = process.env[profile.tokenEnv];
    if (!token)
      throw new Error(`Set ${profile.tokenEnv} to the PIC session token.`);
    const base = providerUrl(profile.url);
    return validatePins(
      input.manifest,
      await connectPic({
        modelsUrl: `${base}/tokens`,
        runtimeUrl: `${base}/rt`,
        token,
      }),
    );
  }
  if (!isAbsolute(profile.path))
    throw new Error("A PIC module requires an absolute host path.");
  const module = Module.safeParse(
    await import(pathToFileURL(profile.path).href),
  );
  if (!module.success)
    throw new Error("The PIC module must export a launch function.");
  const session = await module.data.launch(input);
  if (!Session.safeParse(session).success) {
    if (session?.dispose instanceof Function) await session.dispose();
    throw new Error("The PIC module must return a valid PicSession.");
  }
  return validatePins(input.manifest, session);
}

/** Prevent a stale binding from silently serving the wrong agent or exposing extra aliases. */
async function validatePins(manifest: AgentManifest, session: PicSession) {
  const slots: Record<string, { type: string; optional: boolean }> = manifest
    .runtime?.model ?? {
    default: { type: "llm", optional: false },
  };
  try {
    const seen = new Set<string>();
    for (const pin of session.models) {
      if (
        seen.has(pin.alias) ||
        !Object.hasOwn(slots, pin.alias) ||
        slots[pin.alias]?.type !== pin.type
      )
        throw new Error(
          "The custom PIC returned a duplicate, undeclared or mismatched model alias.",
        );
      seen.add(pin.alias);
    }
    for (const [alias, slot] of Object.entries(slots)) {
      if (
        !slot.optional &&
        !session.models.some((pin) => pin.alias === alias && pin.model)
      )
        throw new Error(`Custom PIC did not supply required alias ${alias}.`);
    }
    return session;
  } catch (error) {
    await session.dispose();
    throw error;
  }
}
