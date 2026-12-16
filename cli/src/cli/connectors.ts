// Owner-added connectors for platform-mode `aex run`: the CLI half of
// owner-added capabilities. The owner may attach any of their own connectors to a
// launch, not only the ones the manifest names — by `--connector <name-or-id>`
// or through the launch prompt's "other connectors" group. This module lists
// the owner's connectors (the CLI's first `ListConnectors` call), resolves
// flag arguments to ids, and picks the ones the manifest did not name. Pure
// helpers take the list; only `listOwnedConnectors` talks to the platform.

import {
  type AgentMcpRequirements,
  normalizeMcpHttpUrl,
} from "@axe-protocol/core";
import { type AppServiceClient, ConnectorGrantStatus } from "./platformApi";

/** One of the owner's connectors, as the launch needs to see it. */
export interface ConnectorRef {
  id: string;
  name: string;
  mcpUrl: string;
  /** True when the connector holds an active grant and can be attached. */
  active: boolean;
}

/**
 * Lists the signed-in owner's connectors. `limit: 0` asks for the platform's
 * full page; an owner with more connectors than that sees the newest.
 */
export async function listOwnedConnectors(
  client: Pick<AppServiceClient, "listConnectors">,
): Promise<ConnectorRef[]> {
  const { connectors } = await client.listConnectors({ limit: 0 });
  return connectors.map((connector) => ({
    id: connector.id,
    name: connector.name,
    mcpUrl: connector.mcpUrl,
    active: connector.grantStatus === ConnectorGrantStatus.ACTIVE,
  }));
}

/**
 * Resolves `--connector` arguments to connector ids: each argument matches a
 * connector by exact id, else by exact name. Zero matches, or more than one
 * name match, fail fast with the candidates — a launch must never guess which
 * credential the owner meant. Returns ids in argument order, de-duplicated.
 */
export function resolveConnectorArgs(
  args: readonly string[],
  connectors: readonly ConnectorRef[],
): string[] {
  const ids: string[] = [];
  for (const raw of args) {
    const arg = raw.trim();
    if (arg === "") continue;
    const byId = connectors.find((connector) => connector.id === arg);
    if (byId) {
      ids.push(byId.id);
      continue;
    }
    const byName = connectors.filter((connector) => connector.name === arg);
    if (byName.length === 1 && byName[0]) {
      ids.push(byName[0].id);
      continue;
    }
    if (byName.length > 1) {
      throw new Error(
        `--connector: ${JSON.stringify(arg)} names ${byName.length} connectors; pass an id instead: ${byName.map((connector) => connector.id).join(", ")}`,
      );
    }
    const known = connectors.map((connector) => connector.name).join(", ");
    throw new Error(
      `--connector: no connector named ${JSON.stringify(arg)}; you have: ${known === "" ? "(none)" : known}`,
    );
  }
  return [...new Set(ids)];
}

/**
 * The connectors the launch prompt offers as "other": active ones whose
 * canonical URL matches no HTTP requirement of the manifest (those are the
 * manifest's rows, selected by key). Order is the platform's (newest first).
 */
export function otherConnectorsForManifest(
  connectors: readonly ConnectorRef[],
  requirements: AgentMcpRequirements,
): ConnectorRef[] {
  const manifestUrls = new Set(
    Object.values(requirements)
      .filter((requirement) => requirement.type === "http")
      .map((requirement) => canonicalUrl(requirement.url)),
  );
  return connectors.filter(
    (connector) =>
      connector.active && !manifestUrls.has(canonicalUrl(connector.mcpUrl)),
  );
}

/** The canonical form both sides compare, tolerating a malformed URL. */
function canonicalUrl(value: string): string {
  try {
    return normalizeMcpHttpUrl(value);
  } catch {
    return value.trim();
  }
}
