// Ollama's native model metadata supplies capabilities missing from its OpenAI list.
import { z } from "zod";
import type { ModelDescriptor, ModelProvider } from "./contracts";
import { boundedText } from "./http";

export const OLLAMA_URL = "http://127.0.0.1:11434";
const ModelId = z.string().min(1).max(256);
const Tags = z.object({
  models: z
    .array(z.union([z.object({ model: ModelId }), z.object({ name: ModelId })]))
    .max(10_000),
});
const Details = z.object({ capabilities: z.array(z.string()) });

/** Bound metadata reads and keep upstream errors and model templates private. */
async function metadata<T>(
  response: Response,
  schema: z.ZodType<T>,
  label: string,
) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Ollama ${label} request failed (${response.status})`);
  }
  const text = await boundedText(response, 8 * 1024 * 1024);
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new Error(`Invalid Ollama ${label} response`);
  }
}

/** Omit non-chat models and tags removed between listing and inspection. */
async function describe(
  base: string,
  id: string,
  signal: AbortSignal,
): Promise<ModelDescriptor | undefined> {
  const response = await fetch(`${base}/api/show`, {
    method: "POST",
    redirect: "error",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: id }),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return;
  }
  const { capabilities } = await metadata(response, Details, "model details");
  if (!capabilities.includes("completion")) return;
  return {
    id,
    type: "llm",
    capabilities: [
      ...(capabilities.includes("tools") ? ["tool_use"] : []),
      ...(capabilities.includes("vision") ? ["vision"] : []),
    ],
  };
}

/** Inspect a few models at a time and preserve the server's tag order. */
export function ollamaCatalog(base: string): ModelProvider["catalog"] {
  return async (context, requested) => {
    if (requested && !requested.has("llm")) return [];
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(30_000),
    ]);
    const response = await fetch(`${base}/api/tags`, {
      signal,
      redirect: "error",
    });
    const { models } = await metadata(response, Tags, "catalog");
    const entries: ModelDescriptor[] = [];
    for (let i = 0; i < models.length; i += 4) {
      const batch = await Promise.all(
        models
          .slice(i, i + 4)
          .map((tag) =>
            describe(base, "model" in tag ? tag.model : tag.name, signal),
          ),
      );
      for (const entry of batch) if (entry) entries.push(entry);
    }
    return entries;
  };
}
