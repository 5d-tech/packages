// Parser for trusted remote-agent references accepted by `aex run`.
//
// Only arguments beginning with `@` or `agency://` enter this parser. Every
// other argument remains a local path, including the documented `./@name`
// escape for local files whose names begin with `@`.

import {
  AGENT_REF_NAME_PATTERN,
  AGENT_REF_VERSION_PATTERN,
  invalidHandleReason,
  normalizeHandle,
} from "@axe-protocol/core/refs";
import { isUuid } from "./ids";

const AGENT_URI_PREFIX = "agency://agents/";

/** A parsed handle or stable-id reference sent structurally to the backend. */
export type RemoteRef =
  | {
      kind: "handle";
      owner: string;
      name: string;
      version?: string;
      display: string;
    }
  | {
      kind: "agent-id";
      agentId: string;
      version?: string;
      display: string;
    };

/**
 * Parses an `aex run` argument as a remote ref, returns `null` for a local
 * path, and throws an actionable error when a remote-looking ref is malformed.
 */
export function parseRemoteRef(input: string): RemoteRef | null {
  if (input.startsWith("@")) {
    return parseHandleRef(input);
  }
  if (input.startsWith("agency://")) {
    return parseAgentIdRef(input);
  }
  return null;
}

/** Parses the `@owner/name[@version]` grammar. */
function parseHandleRef(input: string): RemoteRef {
  const slash = input.indexOf("/");
  if (slash <= 1 || slash === input.length - 1) {
    throw new Error(
      `invalid remote ref "${input}": expected @owner/name[@version]`,
    );
  }

  const rawOwner = input.slice(1, slash);
  const owner = normalizeHandle(rawOwner);
  const ownerProblem = invalidHandleReason(owner);
  if (ownerProblem) {
    throw new Error(`invalid owner @${rawOwner}: ${ownerProblem}`);
  }

  const remainder = input.slice(slash + 1);
  if (remainder.includes("/")) {
    throw new Error(
      `invalid remote ref "${input}": agent names cannot contain "/"`,
    );
  }
  const split = splitVersion(remainder, input);
  if (!AGENT_REF_NAME_PATTERN.test(split.name)) {
    throw new Error(
      `invalid agent name "${split.name}": use letters, digits, ".", "_", or "-"`,
    );
  }
  return {
    kind: "handle",
    owner,
    name: split.name,
    version: split.version,
    display: input,
  };
}

/** Parses the `agency://agents/<uuid>[@version]` grammar. */
function parseAgentIdRef(input: string): RemoteRef {
  if (!input.startsWith(AGENT_URI_PREFIX)) {
    throw new Error(
      `invalid Agency agent ref "${input}": expected agency://agents/<id>[@version]`,
    );
  }
  const remainder = input.slice(AGENT_URI_PREFIX.length);
  if (
    remainder.includes("/") ||
    remainder.includes("?") ||
    remainder.includes("#")
  ) {
    throw new Error(
      `invalid Agency agent ref "${input}": expected agency://agents/<id>[@version]`,
    );
  }
  const split = splitVersion(remainder, input);
  if (!isUuid(split.name)) {
    throw new Error(`invalid agent id "${split.name}": expected a UUID`);
  }
  return {
    kind: "agent-id",
    agentId: split.name.toLowerCase(),
    version: split.version,
    display: input,
  };
}

/** Splits the final version delimiter and validates its opaque key charset. */
/** An agent name with the optional opaque version key that followed it. */
interface NameAndVersion {
  name: string;
  version?: string;
}

function splitVersion(value: string, input: string): NameAndVersion {
  const versionAt = value.lastIndexOf("@");
  if (versionAt < 0) {
    return { name: value };
  }
  const name = value.slice(0, versionAt);
  const version = value.slice(versionAt + 1);
  if (!name || !AGENT_REF_VERSION_PATTERN.test(version)) {
    throw new Error(
      `invalid remote ref "${input}": versions use letters, digits, ".", "_", "+", or "-"`,
    );
  }
  return { name, version };
}
