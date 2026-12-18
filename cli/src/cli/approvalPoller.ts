// Approval surface for `aex run` — polls the user's pending runtime approvals
// (the platform app service, user-authed), filters them to this run's chat session, and hands
// them to a surface (terminal prompt or the chat TUI) to resolve. Three kinds:
// a connector tool call, a payment, and a grant (the agent asking mid-run for
// a capability its launch did not grant; see ./approvalGrants.ts).
//
// The backend's resolve is a single atomic owner-scoped UPDATE, so when the
// web app and this poller both show the same approval the first decision wins
// server-side; the loser sees NotFound and reports "resolved elsewhere". The
// cadence matches the web's approvals store so neither surface lags the other.

import {
  type ApprovalGrantView,
  type GrantAnswer,
  type GrantDecision,
  type GrantDurationKind,
  grantChoiceHint,
  grantDecisionFor,
  grantLabel,
} from "./approvalGrants";
import { defaultPromptIO, type PromptIO } from "./permissionPrompt";
import {
  type AppServiceClient,
  Code,
  PlatformError,
  type RuntimeApproval,
  RuntimeApprovalDecision,
  RuntimeApprovalKind,
  RuntimeApprovalStatus,
  RuntimeGrantDuration,
} from "./platformApi";
import { cliErrorMessage, isLoginDead, NotLoggedInError } from "./rpcClient";

/** Poll cadence, mirroring the web approvals store (POLL_MS). */
const APPROVAL_POLL_MS = 2500;

/** The client surface the poller needs. Test seam-friendly. */
export type ApprovalClient = Pick<
  AppServiceClient,
  "listPendingRuntimeApprovals" | "resolveRuntimeApproval"
>;

/** One pending approval, reduced to what a decision surface shows. */
export interface ApprovalView {
  id: string;
  kind: "connector" | "pay" | "grant" | "fetch";
  destructive?: boolean;
  fetch?: { host: string };
  connectorName: string;
  connectorHost: string;
  toolName: string;
  argsSummary: string;
  /** Pay approvals: the money that would move, from the seller's challenge. */
  payment?: { amountUsd: string; origin: string };
  /** Set when approving also grants a capability (grant, or a first payment). */
  grant?: ApprovalGrantView;
}

/** A decision for one approval. */
export interface ApprovalResolution {
  decision: "approve" | "deny";
  /** Session+connector+tool-scoped standing allowance (never user-wide). */
  alwaysAllow?: boolean;
  /** The backend's rule for non-destructive tools on this connector in this chat. */
  rule?: "connector";
  /** For a grant-carrying approval: how long, and which connector. */
  grant?: GrantDecision;
}

/**
 * Resolves one approval. `already-resolved` means another surface (the web
 * app, or an expiry) settled it first — an expected outcome, not an error.
 */
export type ResolveApproval = (
  id: string,
  resolution: ApprovalResolution,
) => Promise<"resolved" | "already-resolved">;

/** A decision surface fed by the poller on every tick. */
export interface ApprovalSurface {
  /** Discard pending prompts when the run ends. */
  stop?(): void;
  /** Receives the full current pending list for this run's chat session. */
  update(pending: ApprovalView[], resolve: ResolveApproval): void;
}

/** Options and seams for {@link startApprovalPolling}. */
export interface ApprovalPollingOptions {
  intervalMs?: number;
  /** Sink for degraded-mode warnings; defaults to console.warn. */
  onWarning?: (message: string) => void;
  /** Test seam: schedules the periodic tick. Defaults to setInterval. */
  scheduler?: (tick: () => void, intervalMs: number) => () => void;
}

/**
 * Polls the user's pending MCP approvals and feeds the ones belonging to
 * `chatSessionId` to the surface. Transient list failures warn once and keep
 * polling; Unimplemented (connector broker disabled server-side) and a dead
 * login (see `isLoginDead`) stop the loop for good, the login case with a
 * warning that says how to sign in again. Returns a `stop` function.
 */
export function startApprovalPolling(
  client: ApprovalClient,
  chatSessionId: string,
  surface: ApprovalSurface,
  options: ApprovalPollingOptions = {},
): () => void {
  const warn = options.onWarning ?? console.warn;
  const schedule =
    options.scheduler ??
    ((tick, intervalMs) => {
      const timer = setInterval(tick, intervalMs);
      // Never hold the process open just to watch for approvals.
      timer.unref?.();
      return () => clearInterval(timer);
    });

  let stopped = false;
  let inFlight = false;
  let warnedDegraded = false;
  let cancel: () => void = () => {};
  const stop = () => {
    if (!stopped) {
      stopped = true;
      cancel();
      surface.stop?.();
    }
  };

  const resolve: ResolveApproval = async (id, resolution) => {
    try {
      await client.resolveRuntimeApproval(resolveRequestOf(id, resolution));
      return "resolved";
    } catch (error) {
      if (error instanceof PlatformError && error.code === Code.NotFound) {
        return "already-resolved";
      }
      throw error;
    }
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const { approvals } = await client.listPendingRuntimeApprovals({
        limit: 0,
      });
      warnedDegraded = false;
      if (stopped) return;
      const pending = approvals
        .filter(
          (approval) =>
            approval.chatSessionId === chatSessionId &&
            approval.status === RuntimeApprovalStatus.PENDING,
        )
        .map(approvalViewOf);
      surface.update(pending, resolve);
    } catch (error) {
      if (error instanceof PlatformError && error.code === Code.Unimplemented) {
        // Connector broker disabled server-side: approvals can never appear.
        stop();
        return;
      }
      if (isLoginDead(error)) {
        // Every further tick would only refresh a dead login again.
        // A server Unauthenticated gets the same login hint as a refused refresh.
        const loginError =
          error instanceof NotLoggedInError ? error : new NotLoggedInError();
        warn(
          `stopped checking for approvals; sign in again and restart \`aex run\`: ${cliErrorMessage(loginError)}`,
        );
        stop();
        return;
      }
      if (!warnedDegraded) {
        warnedDegraded = true;
        warn(
          `could not check for MCP approvals (will keep retrying): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      inFlight = false;
    }
  };

  cancel = schedule(() => void tick(), options.intervalMs ?? APPROVAL_POLL_MS);
  return stop;
}

/** The ResolveRuntimeApproval request for one decision. */
function resolveRequestOf(id: string, resolution: ApprovalResolution) {
  return {
    approvalId: id,
    decision:
      resolution.decision === "approve"
        ? RuntimeApprovalDecision.APPROVE
        : RuntimeApprovalDecision.DENY,
    alwaysAllow: resolution.alwaysAllow ?? false,
    ...(resolution.rule === "connector" && {
      rule: "RUNTIME_APPROVAL_RULE_CONNECTOR" as const,
    }),
    ...grantFieldsOf(resolution.grant),
  };
}

/** The grant fields of a resolve request; unset (= once) with no grant. */
function grantFieldsOf(grant: GrantDecision | undefined) {
  if (!grant) {
    return {
      grantDuration: RuntimeGrantDuration.UNSPECIFIED,
      grantDurationSeconds: 0,
      grantConnectorId: "",
    };
  }
  return {
    grantDuration: GRANT_DURATION_TO_WIRE[grant.duration],
    grantDurationSeconds: 0,
    grantConnectorId: grant.connectorId ?? "",
  };
}

// Grant duration kind -> wire enum. Exhaustive.
const GRANT_DURATION_TO_WIRE = {
  once: RuntimeGrantDuration.ONCE,
  session: RuntimeGrantDuration.SESSION,
  for: RuntimeGrantDuration.FOR_DURATION,
  always: RuntimeGrantDuration.ALWAYS,
} as const satisfies Record<GrantDurationKind, RuntimeGrantDuration>;

// Wire enum -> kind; a value from a newer backend is dropped, never offered.
const GRANT_DURATION_FROM_WIRE = new Map<
  RuntimeGrantDuration,
  GrantDurationKind
>([
  [RuntimeGrantDuration.ONCE, "once"],
  [RuntimeGrantDuration.SESSION, "session"],
  [RuntimeGrantDuration.FOR_DURATION, "for"],
  [RuntimeGrantDuration.ALWAYS, "always"],
]);

/** Reduces a wire approval to what a terminal surface shows. */
function approvalViewOf(approval: RuntimeApproval): ApprovalView {
  const view: ApprovalView = {
    id: approval.id,
    kind:
      approval.kind === RuntimeApprovalKind.PAY
        ? "pay"
        : approval.kind === RuntimeApprovalKind.GRANT
          ? "grant"
          : approval.kind === RuntimeApprovalKind.FETCH
            ? "fetch"
            : "connector",
    connectorName: flattenForTerminal(approval.connectorName),
    connectorHost: flattenForTerminal(approval.connectorHost),
    toolName: flattenForTerminal(approval.toolName),
    argsSummary: flattenForTerminal(approval.argsSummary),
  };
  if (approval.destructive) view.destructive = true;
  if (approval.payment) {
    view.payment = {
      amountUsd: flattenForTerminal(approval.payment.amountUsd),
      origin: flattenForTerminal(approval.payment.origin),
    };
  }
  if (approval.grant) {
    const request = approval.grant.connectorRequest;
    view.grant = {
      capability: flattenForTerminal(approval.grant.capability),
      allowedDurations: approval.grant.allowedDurations.flatMap((d) => {
        const kind = GRANT_DURATION_FROM_WIRE.get(d);
        return kind ? [kind] : [];
      }),
      connectorRequest: request
        ? {
            key: flattenForTerminal(request.key),
            url: flattenForTerminal(request.url),
            candidates: request.candidates.map((c) => ({
              connectorId: c.connectorId,
              name: flattenForTerminal(c.name),
            })),
          }
        : undefined,
    };
  }
  return view;
}

/**
 * Flattens untrusted MCP text (tool names, arg summaries) for one-line
 * terminal rendering. The backend already strips control/zero-width/bidi
 * characters but deliberately passes tab, newline, and CR — which in a
 * terminal banner could restructure the consent prompt or hide the real tool.
 * Collapsing them to single spaces keeps the layout the surface authored.
 */
function flattenForTerminal(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ");
}

/** Seams for the headless branch of {@link createTerminalApprovalSurface}. */
export interface TerminalApprovalOptions {
  /** Web chat deep link that can resolve this run's approvals. */
  approvalUrl?: string;
  /** Opens a URL in the host browser. Injectable for tests. */
  openUrl?: (url: string) => Promise<void>;
}

/**
 * The banner-mode (non-TUI) surface: prompts on the terminal, one approval at
 * a time, in arrival order. Without a TTY there is nothing to prompt on, so the
 * run hands the decision to the web app: it prints the deep link and opens it
 * in the browser, once per run rather than once per approval. Opening is
 * best-effort — a headless host with no browser still gets the printed URL, and
 * the approval simply stays pending. A fresh PromptIO is opened per question
 * because the launch prompt closes the shared readline after minting.
 */
export function createTerminalApprovalSurface(
  promptIOFactory: () => PromptIO = defaultPromptIO,
  options: TerminalApprovalOptions = {},
): ApprovalSurface {
  // Approvals already answered (or noted) — never prompt twice for one id.
  const handled = new Set<string>();
  // Connector requests noted as "connect one first": re-queued only once a
  // candidate appears, so the note is not repeated on every poll.
  const waitingForConnector = new Set<string>();
  const queue: ApprovalView[] = [];
  let prompting = false;
  let stopped = false;
  let notedHeadless = false;

  const noteHeadlessOnce = async (io: PromptIO) => {
    if (notedHeadless) return;
    notedHeadless = true;
    const { approvalUrl, openUrl } = options;
    if (!approvalUrl) {
      io.say(
        "an MCP call is waiting for approval; no TTY here — resolve it from the web app.",
      );
      return;
    }
    // Printing the full URL, with the run bearer in its fragment, is accepted:
    // the token is per run and dies with `aex run`, and the listener it opens
    // is bound to 127.0.0.1, so the URL works only on this machine while the
    // run is live.
    io.say(
      `an MCP call is waiting for approval; no TTY here — approve it at:\n  ${approvalUrl}`,
    );
    if (!openUrl) return;
    try {
      await openUrl(approvalUrl);
    } catch (error) {
      io.warn(
        `could not open the approval page (use the URL above): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const promptOne = async (next: ApprovalView, resolve: ResolveApproval) => {
    const io = promptIOFactory();
    try {
      if (!io.isTTY) {
        await noteHeadlessOnce(io);
        return;
      }
      if (next.grant && awaitsConnector(next.grant)) {
        // Nothing to attach yet: say so once, and ask again once the owner
        // has connected one (the next poll shows it as a candidate).
        io.say(
          `the agent asks to ${grantLabel(next.grant)}; you have no connector for it yet — connect it in the web app and this prompt comes back.`,
        );
        handled.delete(next.id);
        waitingForConnector.add(next.id);
        return;
      }
      const answer = await io.ask(approvalQuestion(next));
      if (stopped) return;
      const resolution = next.fetch
        ? approvalResolutionForAnswer(answer)
        : next.grant
          ? grantResolutionForAnswer(next.grant, answer)
          : approvalResolutionForAnswer(answer);
      if (
        !("unavailable" in resolution) &&
        next.destructive &&
        resolution.alwaysAllow
      ) {
        io.say("This call requires individual approval. Please answer y or n.");
        handled.delete(next.id);
        return;
      }
      if ("unavailable" in resolution) {
        io.say(`${resolution.unavailable}; asking again.`);
        handled.delete(next.id);
        return;
      }
      io.say(outcomeMessage(await resolve(next.id, resolution), resolution));
    } catch (error) {
      // A transient resolve failure must not orphan the approval: forget the
      // id so the next poll queues it and asks again.
      handled.delete(next.id);
      io.warn(
        `could not resolve the approval (will ask again): ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      io.close();
    }
  };

  const drain = async (resolve: ResolveApproval) => {
    prompting = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) {
        await promptOne(next, resolve);
      }
    } finally {
      prompting = false;
    }
  };

  return {
    stop() {
      stopped = true;
      queue.length = 0;
    },
    update(pending, resolve) {
      if (stopped) return;
      for (const approval of pending) {
        if (handled.has(approval.id)) continue;
        if (
          waitingForConnector.has(approval.id) &&
          approval.grant &&
          awaitsConnector(approval.grant)
        ) {
          continue;
        }
        waitingForConnector.delete(approval.id);
        handled.add(approval.id);
        queue.push(approval);
      }
      if (!prompting && queue.length > 0) {
        void drain(resolve);
      }
    },
  };
}

/** Whether a connector request has no connector of the owner's to attach. */
function awaitsConnector(grant: ApprovalGrantView): boolean {
  return Boolean(
    grant.connectorRequest && grant.connectorRequest.candidates.length === 0,
  );
}

/**
 * The line that shows what a grant card would run: the screened, bounded
 * arguments of the stored call. Empty for a payment (its facts are shown) and
 * for a connector request (it runs nothing but the attach).
 */
export function callLine(approval: ApprovalView, label: string): string {
  if (approval.payment || approval.grant?.connectorRequest) return "";
  return `${label}${approval.argsSummary}\n`;
}

/** The one-question terminal prompt for a pending approval. */
function approvalQuestion(approval: ApprovalView): string {
  if (approval.fetch)
    return `\nFetch approval for ${approval.fetch.host}. Rules last for this conversation. Private addresses are always refused.\nCall: ${approval.argsSummary}\nAllow? [y = this host / a = every domain / N = deny] `;
  if (approval.grant) {
    const payment = approval.payment
      ? `  payment:   $${approval.payment.amountUsd} to ${approval.payment.origin}\n`
      : "";
    const connector = approval.grant.connectorRequest?.candidates[0];
    return (
      `\nThe agent asks to ${grantLabel(approval.grant)}.\n` +
      payment +
      callLine(approval, "  call:      ") +
      (connector ? `  connector: ${connector.name}\n` : "") +
      `Allow? [${grantChoiceHint(approval.grant)}] `
    );
  }
  if (approval.kind === "pay" && approval.payment) {
    return (
      "\nPayment needs your approval:\n" +
      `  pay:    $${approval.payment.amountUsd} to ${approval.payment.origin}\n` +
      `  what:   ${approval.argsSummary}\n` +
      (approval.destructive
        ? "Approve? [y = once / N = deny] "
        : "Approve? [y = once / a = always for this vendor+session / N = deny] ")
    );
  }
  return (
    "\nMCP call needs your approval:\n" +
    `  connector: ${approval.connectorName} (${approval.connectorHost})\n` +
    `  tool:      ${approval.toolName}\n` +
    `  args:      ${approval.argsSummary}\n` +
    (approval.destructive
      ? "Approve? [y = once / N = deny] "
      : "Approve? [y = once / a = always for this tool+session / N = deny] ")
  );
}

/** Maps the typed answer to a resolution. Anything unrecognized denies. */
function approvalResolutionForAnswer(answer: string): ApprovalResolution {
  const normalized = answer.trim().toLowerCase();
  if (normalized === "y" || normalized === "yes") {
    return { decision: "approve" };
  }
  if (normalized === "a" || normalized === "always") {
    return { decision: "approve", alwaysAllow: true };
  }
  return { decision: "deny" };
}

/** The typed letters of a grant prompt: y allows for this chat. */
const GRANT_ANSWERS = new Map<string, GrantAnswer>([
  ["y", "allow"],
  ["yes", "allow"],
]);

/**
 * Maps a typed answer on a grant prompt to a resolution. Anything
 * unrecognized denies; a choice the approval does not offer (or a connector
 * request with nothing to attach) comes back as `unavailable`.
 */
function grantResolutionForAnswer(
  grant: ApprovalGrantView,
  answer: string,
): ApprovalResolution | { unavailable: string } {
  const typed = GRANT_ANSWERS.get(answer.trim().toLowerCase());
  if (!typed) return { decision: "deny" };
  const decision = grantDecisionFor(grant, typed);
  return "unavailable" in decision
    ? decision
    : { decision: "approve", grant: decision };
}

/** The one-line confirmation printed after a decision settles. */
function outcomeMessage(
  outcome: "resolved" | "already-resolved",
  resolution: ApprovalResolution,
): string {
  if (outcome === "already-resolved") {
    return "already resolved elsewhere (web app or expiry).";
  }
  return resolution.decision === "approve" ? "approved." : "denied.";
}

/**
 * A push feed for UI surfaces (the chat TUI): the poller drives `update`,
 * subscribers render the pending list and call `resolve` on a user decision.
 */
export interface ApprovalFeed {
  /** Subscribes to pending-list changes; fires immediately with the current list. */
  subscribe(listener: (pending: ApprovalView[]) => void): () => void;
  /** Resolves one approval; see {@link ResolveApproval}. */
  resolve: ResolveApproval;
}

/**
 * Creates the surface/feed pair for a UI: hand `surface` to
 * {@link startApprovalPolling} and `feed` to the UI.
 */
/**
 * A stable signature of what the UI shows for a pending list. Views are
 * plain strings and arrays built by the poller, so their JSON is stable.
 */
function approvalsSignature(pending: ApprovalView[]): string {
  return JSON.stringify(pending);
}

/** The two halves of an approval feed: the writer and the reader. */
export interface ApprovalFeedPair {
  surface: ApprovalSurface;
  feed: ApprovalFeed;
}

export function createApprovalFeed(): ApprovalFeedPair {
  let pending: ApprovalView[] = [];
  let latestResolve: ResolveApproval | undefined;
  const listeners = new Set<(pending: ApprovalView[]) => void>();

  const surface: ApprovalSurface = {
    update(next, resolve) {
      latestResolve = resolve;
      // Content, not ids: a connector request's candidates can change under
      // the same id (the owner connects one in the web app), and the card
      // must show the new choice.
      const changed = approvalsSignature(next) !== approvalsSignature(pending);
      pending = next;
      if (changed) {
        for (const listener of listeners) listener(pending);
      }
    },
  };

  const feed: ApprovalFeed = {
    subscribe(listener) {
      listeners.add(listener);
      listener(pending);
      return () => {
        listeners.delete(listener);
      };
    },
    resolve: async (id, resolution) => {
      if (!latestResolve) return "already-resolved";
      return latestResolve(id, resolution);
    },
  };

  return { surface, feed };
}
