// A custom PIC for local agents that declare an image alias called art.
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createRuntime,
  ephemeralRuntimeStore,
  launchPic,
  withModelAliases,
} from "@pic-protocol/core";
import { environmentCredential } from "@pic-protocol/core/credentials";
import { fileGenerationStore } from "@pic-protocol/core/generations";
import { openAICompatibleModels } from "@pic-protocol/core/providers";

/** Keep Agency context and text generation while serving art from OpenRouter. */
export async function launch(input) {
  const id = input.modelAliases.art ?? process.env.PIC_ART_MODEL;
  if (!id)
    throw new Error("Set PIC_ART_MODEL to your OpenRouter image model ID.");
  const provider = openAICompatibleModels({
    gateway: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    credential: environmentCredential("OPENROUTER_API_KEY"),
  });
  const catalog = await provider.catalog(
    { requestId: "launch", signal: AbortSignal.timeout(30_000) },
    new Set(["image"]),
  );
  const model = catalog.find(
    (entry) => entry.type === "image" && entry.id === id,
  );
  if (!model) throw new Error("The selected image model is unavailable.");
  const primary = await input.openProfile("agency", { exceptModels: ["art"] });
  const runtime = createRuntime({
    runtimeVersion: input.runtimeVersion,
    store: ephemeralRuntimeStore(),
    generations: fileGenerationStore(
      join(process.env.AEX_HOME ?? join(homedir(), ".aex"), "art"),
    ),
    models: new Map([["router", provider]]),
  });
  const images = await launchPic(runtime, {
    ownerId: "local",
    agentId: input.agentId,
    conversationId: input.conversationId,
    grants: [],
    aliases: { art: { provider: "router", type: "image", model } },
  });
  try {
    return withModelAliases(primary, images);
  } catch (error) {
    await images.dispose();
    throw error;
  }
}
