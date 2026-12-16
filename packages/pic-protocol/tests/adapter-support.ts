// Stateless RT requests shared by capability integration tests.
import { z } from "zod";
import type { JsonRecord } from "../src/contracts";

/** Builds an authenticated request without letting test callers omit MCP transport metadata. */
export function rtRequest(
  token: string,
  method: string,
  params: JsonRecord = {},
) {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  });
  const name = method === "tools/call" ? params.name : params.uri;
  const parsedName = z.string().safeParse(name);
  if (parsedName.success) headers.set("Mcp-Name", parsedName.data);
  return new Request("http://localhost/rt/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}
export const identity = {
  ownerId: "person",
  agentId: "agent",
  conversationId: "conversation",
};
