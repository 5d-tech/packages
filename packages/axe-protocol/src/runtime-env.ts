// The runtime env contract that every host — the Agency platform's hosted
// sandbox providers and the local `aex run` guest (cli) — injects for an axe agent.
// Living next to the manifest schema keeps the contract single-sourced: both
// sides' tests assert against these lists, so a key added on one path fails
// the other until it is mirrored.

/** Compatibility date of the PIC contract implemented by aex run (agent-process.md). */
export const PIC_VERSION = "2026-12-11";

/** @deprecated Use PIC_VERSION. Both names refer to the same revision. */
export const AGRT_VERSION = PIC_VERSION;

/**
 * Guest env vars EVERY host must set for an axe guest — the parity contract
 * between the platform's hosted sandbox providers and the local
 * `aex run` guest builder (cli). Both sides' tests assert against these
 * lists, so a key added on one side fails the other until it is mirrored.
 *
 * The auth carrier (`AGRT_AUTH_TOKEN`) is deliberately not in the required
 * list: it reaches the guest by host-specific mechanisms (a hosted provider
 * may inject it through its sandbox SDK; the CLI sets it explicitly), so it appears with the optional keys instead.
 */
export const GUEST_ENV_REQUIRED = [
  "AGRT_VERSION",
  "BUNDLE_ROOT",
  // The canonical name for the same directory: the harness resolves its
  // workspace from WORKSPACE_ROOT (agrt also sets it for its child), and
  // anything else in the sandbox may read it without knowing agrt. Kept beside
  // BUNDLE_ROOT, which agrt reads as its extraction root.
  "WORKSPACE_ROOT",
  // The two agent folders every substrate provisions beside the bundle:
  // STATE_ROOT holds files kept across runs (for one chat, or for one user and
  // saved agent across chats: rt://info says which), FILES_ROOT holds
  // the chat session's files (user uploads under uploads/, the agent's own
  // files elsewhere). The env is the contract; the physical path differs per
  // substrate.
  "STATE_ROOT",
  "FILES_ROOT",
  "HOST",
  "PORT",
  "TOKENS_URL",
] as const;

/** Guest env vars a host MAY set; nothing outside these two lists is allowed. */
export const GUEST_ENV_OPTIONAL = [
  // Additive aliases during the PIC rollout. Older hosts still set only
  // the original names. A host emitting both must use the same value.
  "PIC_VERSION",
  "PIC_URL",
  "PIC_TOKENS_URL",
  "PIC_AUTH_TOKEN",
  "AGRT_AUTH_TOKEN",
  "BUNDLE_URL",
  "AGENCY_RUNTIME_URL",
  // The canonical twin of AGENCY_RUNTIME_URL: the runtime root whose `/mcp`
  // is the Agency runtime MCP profile. Set together, always the same value.
  "RT_URL",
  "TOKENS_MODEL",
  // The deprecated name of FILES_ROOT. Hosts set it to the same path for one
  // release, for agents built before the rename (axe/specs/agent-process.md).
  "ARTIFACTS_ROOT",
] as const;
