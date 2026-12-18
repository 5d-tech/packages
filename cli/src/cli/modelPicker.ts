// Interactive selection uses a single provider snapshot for both setup choices.
import type { ModelDescriptor, ModelProvider } from "@pic-protocol/core";
import type { PromptIO } from "./permissionPrompt";
import { terminalSafeMetadata } from "./terminalText";
import type { PickItem } from "./termUi";

/** Offer an explicit choice even when there is only one result. */
export async function choose(
  io: PromptIO,
  title: string,
  values: PickItem[],
  searchable = false,
): Promise<string | undefined> {
  if (!io.isTTY)
    throw new Error(
      "Interactive setup requires a terminal. Use aex providers add, aex credentials configure and aex providers use with --model for scripts.",
    );
  if (io.pick) return io.pick(title, values, { searchable });
  io.say(values.map((value) => value.label).join("\n"));
  const answer = (await io.ask(`${title} (blank to cancel): `)).trim();
  if (!answer) return undefined;
  if (!values.some((value) => value.value === answer))
    throw new Error("Choose one of the listed values");
  return answer;
}

/** Query only the requested model type and keep recommendations within the eligible set. */
export async function modelPicker(
  io: PromptIO,
  provider: ModelProvider,
  type: ModelDescriptor["type"] = "llm",
  capabilities: string[] = [],
) {
  const catalog = await provider.catalog(
    { signal: AbortSignal.timeout(30_000), requestId: "setup" },
    new Set([type]),
  );
  const models = catalog.filter(
    (model) =>
      model.type === type &&
      capabilities.every((capability) =>
        model.capabilities.includes(capability),
      ),
  );
  if (!models.length)
    throw new Error(
      `No matching ${type} models in the provider catalog. Check the account, model type and capabilities.`,
    );
  const recommended = (purpose: "default" | "maintenance") => {
    const id = provider.recommend?.(models, purpose);
    return models.find((model) => model.id === id)?.id;
  };
  return {
    recommended,
    has: (id: string) => models.some((model) => model.id === id),
    select(
      title: string,
      purpose: "default" | "maintenance",
      current?: string,
    ) {
      const suggestion = recommended(purpose);
      const priority = (model: ModelDescriptor) =>
        model.id === current ? 0 : model.id === suggestion ? 1 : 2;
      const items = [...models]
        .sort((a, b) => priority(a) - priority(b))
        .map((model) => {
          const status =
            model.id === current
              ? " (current)"
              : model.id === suggestion
                ? " (recommended)"
                : "";
          const price = model.pricing
            ? ` · $${Number(model.pricing.input.toPrecision(5))}/$${Number(model.pricing.output.toPrecision(5))} per 1M in/out`
            : "";
          const name =
            model.name && model.name !== model.id ? ` · ${model.name}` : "";
          return {
            value: model.id,
            label: terminalSafeMetadata(`${model.id}${status}${price}${name}`),
          };
        });
      return choose(io, title, items, true);
    },
  };
}
