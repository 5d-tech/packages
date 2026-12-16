// Loopback browser consent for connector accounts; callbacks never enter an agent process.
import { createServer } from "node:http";
import { join } from "node:path";
import {
  authorizeConnectorOAuth,
  fileConnectorOAuthStore,
} from "@pic-protocol/core/connector-oauth";
import { z } from "zod";
import { aexConfigDir, prepareConfigDir } from "./configHome";
import type { PromptIO } from "./permissionPrompt";

/** Uses the same private account store for interactive login and background refresh. */
export async function connectorOAuthStore(account: string) {
  await prepareConfigDir();
  return fileConnectorOAuthStore(
    join(aexConfigDir(), "connector-oauth"),
    account,
  );
}

/** Waits for one state-bound loopback callback, closing the listener on every exit. */
export async function loginConnectorOAuth(
  options: {
    account: string;
    endpoint: string;
    clientId?: string;
    issuer?: string;
    callbackPort?: number;
    fetch?: Parameters<typeof authorizeConnectorOAuth>[0]["fetch"];
  },
  io: PromptIO,
): Promise<void> {
  io.close();
  const abort = new AbortController();
  /** Cancels consent without leaving the account lock behind. */
  const cancel = () => abort.abort(new Error("OAuth sign-in cancelled"));
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const path = "/oauth/callback";
  let expectedState: string | null = null;
  let origin = "";
  let completed = false;
  let finish: ((url: URL) => void) | undefined;
  const callback = new Promise<URL>((resolve) => {
    finish = resolve;
  });
  const server = createServer((request, response) => {
    const parsed = z
      .url()
      .safeParse(
        URL.canParse(request.url ?? "/", origin)
          ? new URL(request.url ?? "/", origin).href
          : undefined,
      );
    if (!parsed.success) {
      response.writeHead(400).end("Invalid callback URL.");
      return;
    }
    const url = new URL(parsed.data);
    if (
      request.method !== "GET" ||
      request.headers.host !== new URL(origin).host ||
      url.origin !== origin ||
      url.pathname !== path ||
      !expectedState ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.get("state") !== expectedState ||
      completed
    ) {
      response.writeHead(400, { "content-type": "text/plain" });
      response.end("Invalid authorization callback.");
      return;
    }
    completed = true;
    response.writeHead(200, {
      "content-type": "text/plain",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    response.end(
      "Authorization response received. Return to AEX to see whether sign-in succeeded.",
    );
    finish?.(url);
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxConnections = 8;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.callbackPort ?? 0, "127.0.0.1", resolve);
    });
    const address = z
      .object({ port: z.number().int().positive() })
      .parse(server.address());
    origin = `http://127.0.0.1:${address.port}`;
    await authorizeConnectorOAuth({
      signal: abort.signal,
      endpoint: options.endpoint,
      store: await connectorOAuthStore(options.account),
      redirectUrl: `${origin}${path}`,
      fetch: options.fetch,
      clientId: options.clientId,
      issuer: options.issuer,
      async authorizationResponse(url) {
        expectedState = url.searchParams.get("state");
        io.say(
          `Open this URL in your browser to authorize ${options.account}:\n${url.href}`,
        );
        io.say(
          `Callback listens at ${origin}. For a remote terminal, forward this port to your browser's computer.`,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancelled: (() => void) | undefined;
        try {
          return await Promise.race([
            callback,
            new Promise<never>((_resolve, reject) => {
              cancelled = () => reject(new Error("OAuth sign-in cancelled"));
              if (abort.signal.aborted) {
                cancelled();
                return;
              }
              abort.signal.addEventListener("abort", cancelled, { once: true });
              timer = setTimeout(
                () =>
                  reject(
                    new Error("OAuth sign-in timed out after five minutes"),
                  ),
                300_000,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          if (cancelled) abort.signal.removeEventListener("abort", cancelled);
        }
      },
    });
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
