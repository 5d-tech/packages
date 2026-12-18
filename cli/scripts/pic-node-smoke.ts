// @pic-protocol/core's runtime adapters under Node, as aex runs them. A copy of
// tests/node-smoke.ts in @pic-protocol/core (5d-tech/packages), run by smoke-node.ts.
// Exercises runtime dependencies under Node; the CLI smoke driver bundles and runs this file.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, ephemeralRuntimeStore } from "@pic-protocol/core";
import {
  authorizeConnectorOAuth,
  connectorOAuthCredential,
  fileConnectorOAuthStore,
} from "@pic-protocol/core/connector-oauth";
import { remoteMcpClient } from "@pic-protocol/core/connectors";
import { fileGenerationStore } from "@pic-protocol/core/generations";
import { gatewayMedia } from "@pic-protocol/core/media";
import { x402EvmWallet } from "@pic-protocol/core/payments";
import { z } from "zod";
import {
  endpoint,
  fixture,
  redirectUrl,
} from "../tests/fixtures/oauth-fixture";

const directory = await mkdtemp(join(tmpdir(), "aex-adapters-node-"));
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const body = z
    .object({ id: z.number().optional(), method: z.string() })
    .parse(JSON.parse(Buffer.concat(chunks).toString()));
  if (body.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  const result =
    body.method === "initialize"
      ? {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        }
      : body.method === "tools/list"
        ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "node" }] };
  response
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const address = z.object({ port: z.number() }).parse(server.address());
  const context = { signal: AbortSignal.timeout(10_000), requestId: "node" };
  const connector = remoteMcpClient({
    url: `http://127.0.0.1:${address.port}/mcp`,
  });
  assert.equal((await connector.list(context))[0]?.name, "echo");
  assert.deepEqual((await connector.call(context, "echo", {})).content, [
    { type: "text", text: "node" },
  ]);
  const oauth = fixture();
  const oauthStore = fileConnectorOAuthStore(directory, "node-oauth");
  await authorizeConnectorOAuth({
    endpoint,
    redirectUrl,
    store: oauthStore,
    fetch: oauth.request,
    authorizationResponse: oauth.callback,
  });
  const oauthCredential = connectorOAuthCredential({
    endpoint,
    store: oauthStore,
    fetch: oauth.request,
  });
  assert.equal(await oauthCredential.resolve(), "access-0");
  assert.equal(await oauthCredential.refresh?.("access-0"), "access-1");
  const wallet = x402EvmWallet({
    chainId: 31337,
    asset: `0x${"2".repeat(40)}`,
    domain: { name: "Fixture USD", version: "1" },
    credential: {
      async resolve() {
        return `0x${"1".repeat(64)}`;
      },
    },
  });
  const offer = {
    network: wallet.network,
    scheme: "exact",
    amount: "10000",
    asset: `0x${"2".repeat(40)}`,
    payTo: `0x${"3".repeat(40)}`,
    maxTimeoutSeconds: 60,
    extra: { name: "Fixture USD", version: "1" },
  };
  assert.equal(wallet.quote(offer)?.amountUsd, 0.01);
  const signed = await wallet.sign({
    url: "https://fixture.example/item",
    method: "GET",
    wallet: wallet.network,
    offer,
    amountUsd: 0.01,
  });
  assert.ok(signed["PAYMENT-SIGNATURE"]);
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkX8AAAAASUVORK5CYII=";
  const media = gatewayMedia("openrouter", async (path, _signal, body) =>
    body
      ? Response.json({ data: [{ b64_json: png }] })
      : Response.json({
          data:
            path === "images/models"
              ? [
                  {
                    id: "fixture/image",
                    supported_parameters: {
                      input_references: { type: "range", min: 0, max: 1 },
                    },
                  },
                ]
              : [],
        }),
  );
  const model = (await media.catalog(context))[0];
  assert.ok(model);
  const runtime = createRuntime({
    runtimeVersion: "2026-12-12",
    store: ephemeralRuntimeStore(),
    generations: fileGenerationStore(directory),
    models: new Map([["fixture", media]]),
  });
  const run = await runtime.control.launch({
    ownerId: "node",
    agentId: "node",
    conversationId: "node",
    grants: [],
    aliases: { art: { provider: "fixture", type: "image", model } },
  });
  const form = new FormData();
  form.set("model", "art");
  form.set("prompt", "edit");
  form.set(
    "image",
    new Blob([Buffer.from(png, "base64")], { type: "image/png" }),
    "fixture.png",
  );
  const edited = await runtime.fetch(
    new Request("http://runtime/tokens/images/edits", {
      method: "POST",
      headers: {
        authorization: `Bearer ${run.token}`,
        "Idempotency-Key": "node-image",
      },
      body: form,
    }),
  );
  assert.equal(edited.status, 200);
  assert.equal(
    z.object({ size: z.string() }).parse(await edited.json()).size,
    "1x1",
  );
  process.stdout.write("runtime Node adapters passed\n");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await rm(directory, { recursive: true, force: true });
}
