// Grant approvals in `aex run` ("ask on first use"): the agent asks, mid-run,
// for a capability its launch did not grant, and the owner answers from the
// terminal or the chat TUI: allow it for this chat, or deny it. A grant never
// lasts beyond the chat, so there is no "only this time", "for a time" or
// "always" choice. Pure: both surfaces read the same labels and map the same
// answers onto a resolution, so they cannot disagree.

/**
 * How long an approved grant lasts, as the backend names the choices. This
 * CLI sends only "session" (this chat). A host may list other kinds; they
 * are read, never sent.
 */
export type GrantDurationKind = "once" | "session" | "for" | "always";

/** What a grant-carrying approval asks for, reduced for a terminal. */
export interface ApprovalGrantView {
  capability: string;
  allowedDurations: GrantDurationKind[];
  /** Set for a request to attach a connector for a manifest MCP server. */
  connectorRequest?: {
    key: string;
    url: string;
    candidates: { connectorId: string; name: string }[];
  };
}

/** The owner's grant choice, as the resolve RPC takes it. */
export interface GrantDecision {
  duration: "session";
  /** For a connector request: the connector to attach. */
  connectorId?: string;
}

/** A choice the owner can type: allow for this chat. */
export type GrantAnswer = "allow";

const CAPABILITY_LABELS = new Map<string, string>([
  ["web:search", "search the web"],
  ["web:fetch", "read web pages"],
  ["userSummary:read", "read your profile summary"],
  ["pay:spend", "spend money on paid services"],
  ["memory:shared", "read what your other agents remember about you"],
  ["schedule:resume", "set reminders that start this chat again"],
]);

/** The plain-language line for what the agent asks for. */
export function grantLabel(grant: ApprovalGrantView): string {
  if (grant.connectorRequest) {
    return `connect the "${grant.connectorRequest.key}" MCP server (${grant.connectorRequest.url})`;
  }
  return CAPABILITY_LABELS.get(grant.capability) ?? grant.capability;
}

/**
 * Maps the allow answer onto a grant decision: this chat, the one duration
 * this CLI sends. It explains why it cannot be used when the host does not
 * offer "this chat" for the approval, or when a connector request has no
 * connector of the owner's to attach yet.
 */
export function grantDecisionFor(
  grant: ApprovalGrantView,
  _answer: GrantAnswer,
): GrantDecision | { unavailable: string } {
  const request = grant.connectorRequest;
  const connectorId = request?.candidates[0]?.connectorId;
  if (request && !connectorId) {
    return {
      unavailable:
        "you have no connector for this server yet — connect it in the web app, then answer again",
    };
  }
  if (!grant.allowedDurations.includes("session")) {
    return {
      unavailable: 'this host does not offer "this chat" for this request',
    };
  }
  return { duration: "session", connectorId };
}

/** The typed choices a grant prompt offers, in the order it shows them. */
export function grantChoiceHint(_grant: ApprovalGrantView): string {
  return "y = allow for this chat / N = deny";
}

/**
 * The chat TUI commands a grant card offers, each with what it means, in the
 * order the banner shows them: `/approve` allows the capability for this
 * chat, `/deny` refuses it.
 */
export function grantCommandChoices(_grant: ApprovalGrantView): string[] {
  return ["/approve (this chat)", "/deny"];
}
