// A `fetch` stand-in for tests (a copy of silver's @silver/testkit/fetch).
//
// Tests that replace `globalThis.fetch`, or that inject a `fetchImpl` dependency,
// need a value whose type is `typeof fetch`. A plain function is NOT enough:
// Bun's `fetch` also carries a `preconnect` method, so TypeScript rejects a bare
// arrow function. Every call site used to work around this with
// `(handler) as unknown as typeof fetch`, which throws away the handler's type
// and hides real signature mistakes.
//
// `stubFetch` attaches an inert `preconnect`, so the result satisfies
// `typeof fetch` with NO type assertion. The handler keeps the real fetch
// parameter types, so a wrong argument list is now a compile error.

/**
 * The request handler backing a fetch stub.
 *
 * It takes the same arguments as `fetch` and may answer synchronously, which
 * keeps simple cases short (`() => new Response("ok")`).
 */
export type FetchStubHandler = (
  ...args: Parameters<typeof fetch>
) => Response | Promise<Response>;

/**
 * Wraps `handler` into a value that is assignable to `typeof fetch`.
 *
 * The returned stub also exposes an inert `preconnect` that resolves without
 * touching the network — nothing under test should call it, and a test that
 * does gets a no-op rather than a real connection.
 */
export function stubFetch(handler: FetchStubHandler): typeof fetch {
  const impl = async (...args: Parameters<typeof fetch>): Promise<Response> =>
    handler(...args);
  return Object.assign(impl, {
    preconnect: async (_url: string | URL): Promise<void> => {},
  });
}

/**
 * Reads the request URL out of any of the three shapes `fetch` accepts.
 *
 * Handlers frequently branch on the URL. Doing it by hand invites
 * `typeof input === "string"` checks, which is exactly the representation
 * sniffing the lint rules reject.
 */
export function fetchUrl(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input.toString();
}
