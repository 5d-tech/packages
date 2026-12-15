// Fixed names in the agent file format: the extension of a packed agent file
// and the reserved entries inside it (axe/specs/file-format.md).

/** The extension of a packed agent file, with its leading dot. */
export const AGENT_FILE_EXTENSION = ".axe";

/**
 * Returns the default file name of a packed agent: `<name>.axe`. `aex pack`
 * writes this name, and `aex run` stages the file under it.
 */
export function agentFileName(name: string): string {
  return `${name}${AGENT_FILE_EXTENSION}`;
}

export const RESERVED_FILES = {
  manifest: "agent.json",
  lockfile: "ai.lock.json",
  // Reserved for the future signing project. No bundle carries one today, but
  // the name stays reserved (and excluded from the lockfile) so a bundle that
  // ships one isn't treated as an undeclared stowaway.
  signature: "SIGNATURE.sigstore",
} as const;

export const EXCLUDED_FROM_LOCK = new Set<string>([
  RESERVED_FILES.lockfile,
  RESERVED_FILES.signature,
]);

export const LOCKFILE_VERSION = 1;
