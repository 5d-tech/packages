// Tests for the owner-added connector helpers (src/cli/connectors.ts):
// `--connector` resolution by id or exact name with fail-fast ambiguity, and
// the "other connectors" selection against a manifest's HTTP requirements.

import { expect, test } from "bun:test";
import type { AgentMcpRequirements } from "@axe-protocol/core";
import {
  type ConnectorRef,
  otherConnectorsForManifest,
  resolveConnectorArgs,
} from "../src/cli/connectors";

const CONNECTORS: ConnectorRef[] = [
  {
    id: "id-docs",
    name: "docs",
    mcpUrl: "https://docs.example/mcp",
    active: true,
  },
  {
    id: "id-mail-1",
    name: "mail",
    mcpUrl: "https://mail.example/mcp",
    active: true,
  },
  {
    id: "id-mail-2",
    name: "mail",
    mcpUrl: "https://mail2.example/mcp",
    active: true,
  },
  {
    id: "id-pending",
    name: "pending",
    mcpUrl: "https://pending.example/mcp",
    active: false,
  },
];

test("resolveConnectorArgs matches by id, then by unique name, and dedupes", () => {
  expect(
    resolveConnectorArgs(["id-docs", "docs", " id-pending "], CONNECTORS),
  ).toEqual(["id-docs", "id-pending"]);
  expect(resolveConnectorArgs([], CONNECTORS)).toEqual([]);
});

test("resolveConnectorArgs fails fast on an ambiguous name and on an unknown one", () => {
  expect(() => resolveConnectorArgs(["mail"], CONNECTORS)).toThrow(
    /names 2 connectors.*id-mail-1, id-mail-2/,
  );
  expect(() => resolveConnectorArgs(["calendar"], CONNECTORS)).toThrow(
    /no connector named "calendar"; you have: docs, mail, mail, pending/,
  );
  expect(() => resolveConnectorArgs(["docs"], [])).toThrow(
    /you have: \(none\)/,
  );
});

test("otherConnectorsForManifest keeps active connectors no manifest URL matches", () => {
  const requirements: AgentMcpRequirements = {
    docs: {
      type: "http",
      // A trailing slash and a different casing still canonicalize to the
      // docs connector's URL.
      url: "HTTPS://docs.example/mcp/",
      required: true,
      auth: "none",
    },
    local: { type: "stdio", command: "mcp-local", required: false },
  };
  expect(
    otherConnectorsForManifest(CONNECTORS, requirements).map((c) => c.id),
  ).toEqual(["id-mail-1", "id-mail-2"]);
  // No requirements: every active connector is "other".
  expect(otherConnectorsForManifest(CONNECTORS, {}).map((c) => c.id)).toEqual([
    "id-docs",
    "id-mail-1",
    "id-mail-2",
  ]);
});
