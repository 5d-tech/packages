// Exa search adapter: fixed origin, fresh credentials and bounded highlight-only responses.
import { z } from "zod";
import type { CredentialResolver, SearchProvider } from "./contracts";
import { boundedText } from "./http";
import { SearchInput } from "./search";

const ExaResponse = z.object({
  results: z
    .array(
      z.object({
        url: z.string().max(8192),
        title: z.string().max(16_384).nullable().optional(),
        publishedDate: z.string().max(128).nullable().optional(),
        highlights: z
          .array(z.string().max(65_536))
          .max(100)
          .nullable()
          .optional(),
      }),
    )
    .max(100),
});

/** Maps standard search fields to Exa's search API without fetching full pages. */
export function exaSearch(options: {
  credential: CredentialResolver;
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}): SearchProvider {
  const request = options.fetch ?? fetch;
  return {
    async search(context, arguments_) {
      const input = SearchInput.parse(arguments_);
      context.signal.throwIfAborted();
      const key = await options.credential.resolve();
      const response = await request("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-api-key": key,
        },
        redirect: "error",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]),
        body: JSON.stringify({
          query: input.query,
          type: "auto",
          numResults: input.max_results,
          includeDomains: input.include_domains?.length
            ? input.include_domains
            : undefined,
          excludeDomains: input.exclude_domains?.length
            ? input.exclude_domains
            : undefined,
          startPublishedDate: input.published_after
            ? `${input.published_after}T00:00:00.000Z`
            : undefined,
          endPublishedDate: input.published_before
            ? `${input.published_before}T00:00:00.000Z`
            : undefined,
          contents: { highlights: { maxCharacters: 2000 } },
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Exa search failed (${response.status})`);
      }
      const text = await boundedText(response, 2 * 1024 * 1024);
      // Never expose parser diagnostics: upstream text can contain credentials or page data.
      let parsed: z.infer<typeof ExaResponse>;
      try {
        parsed = ExaResponse.parse(JSON.parse(text));
      } catch {
        throw new Error("Exa returned an invalid search response");
      }
      return parsed.results.map((hit) => ({
        url: hit.url,
        title: hit.title ?? undefined,
        publishedAt: hit.publishedDate ?? undefined,
        excerpts: hit.highlights ?? [],
      }));
    },
  };
}
