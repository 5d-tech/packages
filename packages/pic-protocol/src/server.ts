// Node HTTP adapter for an assembled runtime; socket ownership and shutdown are explicit.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { PicEndpoint } from "./hybrid";

/** Serves only the runtime data plane, with bounded bodies, sockets and shutdown. */
export async function serveRuntime(
  runtime: PicEndpoint,
  options: {
    host: string;
    port: number;
    trustedOrigins?: readonly string[];
    loopbackOnly?: boolean;
  },
) {
  if (options.loopbackOnly && options.host !== "127.0.0.1")
    throw new Error("Local PIC requires loopback");
  const server = createServer(async (incoming, outgoing) => {
    const abort = new AbortController();
    outgoing.on("close", () => abort.abort());
    try {
      if (options.loopbackOnly) {
        const port = incoming.socket.localPort;
        const host = incoming.headers.host;
        const target = incoming.url ?? "";
        if (
          incoming.rawHeaders.filter(
            (name, index) => index % 2 === 0 && name.toLowerCase() === "host",
          ).length !== 1 ||
          (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
          incoming.headers.origin !== undefined ||
          incoming.headers["sec-fetch-site"] !== undefined ||
          !/^\/pic\/[a-z/]+$/u.test(target)
        ) {
          outgoing.writeHead(403).end();
          return;
        }
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) headers.set(name, value.join(", "));
        else if (value !== undefined) headers.set(name, value);
      }
      // Check before reading the body or forwarding to a composed provider.
      const origin = headers.get("origin");
      if (
        origin !== null &&
        new URL(incoming.url ?? "/", "http://runtime.invalid").pathname ===
          "/rt/mcp"
      ) {
        if (!options.trustedOrigins?.includes(origin)) {
          outgoing.writeHead(403).end();
          return;
        }
        // Only the public listener knows which browser origins the host permits.
        headers.delete("origin");
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of incoming) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += part.length;
        if (bytes > 2 * 1024 * 1024) {
          outgoing.writeHead(413).end();
          return;
        }
        chunks.push(part);
      }
      const response = await runtime.fetch(
        new Request(`http://runtime.invalid${incoming.url ?? "/"}`, {
          method: incoming.method,
          headers,
          body: bytes ? Buffer.concat(chunks) : undefined,
          signal: abort.signal,
        }),
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        const reader = response.body.getReader();
        async function* chunks() {
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              yield part.value;
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        await pipeline(Readable.from(chunks()), outgoing);
      } else outgoing.end();
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });
  server.maxConnections = 64;
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const bound = z.object({ port: z.number() }).parse(address);
  return {
    port: bound.port,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
