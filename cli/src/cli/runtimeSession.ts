// Platform runtime sessions for `aex run` — minting and wire mapping.
//
// In platform mode the run asks the backend (CreateLocalChatSession) for a
// runtime capability session: the revocable `AGRT_AUTH_TOKEN` bearer plus the
// guest env contract (token-broker URL, runtime URL). The
// backend validates permissions/model/MCP exactly like a hosted launch; this
// module only assembles the request, converts wire enums to the CLI's plain
// string grants, and maps RPC failures to actionable CLI errors.
//
// Deliberately decoupled from the run command's TTY and sandbox handle: a
// future daemon launcher imports the same functions and the same generic
// Touch/Release lifecycle RPCs.

import {
  type AppServiceClient,
  Code,
  PermissionChoiceMode,
  PlatformError,
  RuntimeMemoryPermission,
  RuntimePayPermission,
  type RuntimePermissionSet,
  RuntimeUserSummaryPermission,
  RuntimeWebPermission,
  timestampDate,
} from "./platformApi";
import {
  cliErrorMessage,
  createAuthenticatedAppClient,
  isLoginDead,
} from "./rpcClient";

/** The memory grant vocabulary, mirrored from the backend's permission set.
 * At most one applies: `owned` (read + write this agent's own memories) or
 * `shared` (owned, plus read every agent's memories for this user). */
export type MemoryGrant = "owned" | "shared";

/** The web grant vocabulary, mirrored from the backend's permission set. */
export type WebGrant = "search" | "fetch";

/** The userSummary grant vocabulary, mirrored from the backend's permission set. */
export type UserSummaryGrant = "read";
/** The pay grant vocabulary, mirrored from the backend's permission set. */
export type PayGrant = "spend";

const MEMORY_GRANT_TO_WIRE = {
  owned: RuntimeMemoryPermission.OWNED,
  shared: RuntimeMemoryPermission.SHARED,
} satisfies Record<MemoryGrant, RuntimeMemoryPermission>;

/**
 * The reverse mapping, as a Map rather than an object.
 *
 * It is looked up with whatever the wire carried, including enum values this
 * CLI has no grant for, so the lookup must accept the full enum and answer
 * `undefined` — which `Map.get` states in its type instead of relying on an
 * index signature to paper over the missing keys.
 */
const MEMORY_GRANT_FROM_WIRE = new Map<RuntimeMemoryPermission, MemoryGrant>([
  [RuntimeMemoryPermission.OWNED, "owned"],
  [RuntimeMemoryPermission.SHARED, "shared"],
]);

const WEB_GRANT_TO_WIRE = {
  search: RuntimeWebPermission.SEARCH,
  fetch: RuntimeWebPermission.FETCH,
} satisfies Record<WebGrant, RuntimeWebPermission>;

const WEB_GRANT_FROM_WIRE = new Map<RuntimeWebPermission, WebGrant>([
  [RuntimeWebPermission.SEARCH, "search"],
  [RuntimeWebPermission.FETCH, "fetch"],
]);

const USER_SUMMARY_GRANT_TO_WIRE = {
  read: RuntimeUserSummaryPermission.READ,
} satisfies Record<UserSummaryGrant, RuntimeUserSummaryPermission>;

/** Converts a wire permission set's userSummary list into plain grant strings. */
export function userSummaryGrantsFromWire(
  permissions: RuntimePermissionSet | undefined,
): UserSummaryGrant[] {
  return (permissions?.userSummary ?? []).flatMap((permission) =>
    permission === RuntimeUserSummaryPermission.READ ? (["read"] as const) : [],
  );
}
const PAY_GRANT_TO_WIRE = {
  spend: RuntimePayPermission.SPEND,
} satisfies Record<PayGrant, RuntimePayPermission>;

/** Converts a wire permission set's web list into plain grant strings. */
export function webGrantsFromWire(
  permissions: RuntimePermissionSet | undefined,
): WebGrant[] {
  return (permissions?.web ?? []).flatMap((permission) => {
    const grant = WEB_GRANT_FROM_WIRE.get(permission);
    return grant === undefined ? [] : [grant];
  });
}

/** Converts a wire permission set's pay list into plain grant strings. */
export function payGrantsFromWire(
  permissions: RuntimePermissionSet | undefined,
): PayGrant[] {
  return (permissions?.pay ?? []).flatMap((permission) =>
    permission === RuntimePayPermission.SPEND ? (["spend"] as const) : [],
  );
}

/** Converts a wire permission set into plain grant strings, dropping unknowns. */
export function memoryGrantsFromWire(
  permissions: RuntimePermissionSet | undefined,
): MemoryGrant[] {
  return (permissions?.memory ?? [])
    .map((permission) => MEMORY_GRANT_FROM_WIRE.get(permission))
    .filter((grant): grant is MemoryGrant => grant !== undefined);
}

/** What to launch: a resolved published agent, or a local unpublished bundle. */
export type RuntimeSessionTarget =
  | {
      kind: "agent";
      agentId: string;
      /** The released bundle actually staged (from the download contract).
       * The backend fails the mint when it is no longer the current release,
       * so a stale version ref or a publish racing the launch can never grant
       * against a different manifest than the code about to run. */
      bundleId: string;
    }
  | {
      kind: "local";
      name: string;
      /** The `default` alias's first recommendation, for older backends. */
      recommendedModel?: string;
      /** The `default` alias's capabilities, for older backends. */
      modelCapabilities: string[];
      /** Every alias of the local manifest's `runtime.model`. */
      modelSlots: LocalModelSlot[];
      /** The local manifest's HTTP MCP declarations (url per key), so the
       * backend can resolve consented keys against the caller's own grants. */
      mcp: Record<string, { url: string }>;
    };

/** One alias of a local manifest's `runtime.model`, in wire shape. */
export interface LocalModelSlot {
  alias: string;
  type: string;
  recommendedModels: string[];
  capabilities: string[];
  optional: boolean;
  /** What the alias is for, in the author's words. */
  description?: string;
  /**
   * The languages a speech alias requires, as BCP 47 tags; absent for an
   * alias of another type, or one that requires none. The platform pins only
   * a model that speaks each one.
   */
  languages?: string[];
}

/** Inputs for one mint call. */
export interface MintRuntimeSessionRequest {
  target: RuntimeSessionTarget;
  /** Memory grants the user selected (validated server-side). */
  memory: MemoryGrant[];
  /** Web grants the user selected (validated server-side). */
  web: WebGrant[];
  /** User-summary grants the user selected (validated server-side). */
  userSummary: UserSummaryGrant[];
  /** Pay grants the user selected (validated server-side). */
  pay: PayGrant[];
  /** Manifest MCP requirement keys selected (published agents only). */
  mcpKeys: string[];
  /** Owner-added connector ids (the caller's own, resolved server-side); omitted = none. */
  connectorIds?: string[];
  /** Explicit catalog model id, if the user passed --model. */
  model?: string;
  /** Explicit catalog model ids for other aliases (`--model-alias`). */
  modelOverrides?: ModelOverrides;
  /** Ask for a run with no files scope (`--from-export`): the platform keeps
   * no copy of the agent folders and never touches the saved ones. */
  localFilesOnly?: boolean;
  /** The owner turned internet on for a `"none"` agent (`--internet`). A
   * launch setting, not a grant. */
  internet?: boolean;
}

/** Model alias name → the explicit catalog model id chosen for it. */
export type ModelOverrides = Record<string, string>;

/** One model alias the mint resolved, as the platform pinned it. */
export interface ResolvedModelPin {
  alias: string;
  /** `llm`, `systemone` or `image`. */
  type: string;
  /** Unset for a declared optional alias the platform could not resolve. */
  model?: string;
  /**
   * Why the platform could not resolve the alias, when `model` is unset and
   * the platform says (for example a recommended id that is not in its
   * catalog). An older platform never sends it.
   */
  unavailableReason?: string;
}

/** A minted runtime session: the token plus the guest env contract. */
export interface LocalRuntimeSession {
  chatSessionId: string;
  /** The `AGRT_AUTH_TOKEN` bearer. Secret — inject via secretEnv, never print. */
  runtimeToken: string;
  /** Sliding expiry; extended via TouchChatSession while the run is alive. */
  expiresAt?: Date;
  tokensUrl: string;
  runtimeUrl: string;
  grantedMemory: MemoryGrant[];
  grantedWeb: WebGrant[];
  grantedUserSummary: UserSummaryGrant[];
  grantedPay: PayGrant[];
  connectors: { id: string; name: string }[];
  /** The platform-resolved model pinned to the session, if one resolved. */
  model?: string;
  /** Every declared alias; an unresolved optional one has no `model`. */
  resolvedModels: ResolvedModelPin[];
  /** True when the platform stored the run as having no files scope. */
  localFilesOnly: boolean;
}

/**
 * Mints a platform runtime session for a local run. `client` is a test seam;
 * the default authenticates with the stored login for `platformUrl`.
 */
export async function mintLocalRuntimeSession(
  platformUrl: string,
  request: MintRuntimeSessionRequest,
  client: Pick<
    AppServiceClient,
    "createLocalChatSession"
  > = createAuthenticatedAppClient(platformUrl),
): Promise<LocalRuntimeSession> {
  let response: Awaited<ReturnType<typeof client.createLocalChatSession>>;
  try {
    response = await client.createLocalChatSession({
      target:
        request.target.kind === "agent"
          ? { case: "agentId", value: request.target.agentId }
          : {
              case: "local",
              value: {
                name: request.target.name,
                recommendedModel: request.target.recommendedModel,
                modelCapabilities: request.target.modelCapabilities,
                modelSlots: request.target.modelSlots,
                mcp: request.target.mcp,
              },
            },
      bundleId:
        request.target.kind === "agent" ? request.target.bundleId : undefined,
      selectedPermissions: {
        memory: request.memory.map((grant) => MEMORY_GRANT_TO_WIRE[grant]),
        web: request.web.map((grant) => WEB_GRANT_TO_WIRE[grant]),
        userSummary: request.userSummary.map(
          (grant) => USER_SUMMARY_GRANT_TO_WIRE[grant],
        ),
        pay: request.pay.map((grant) => PAY_GRANT_TO_WIRE[grant]),
      },
      // Always allow-once: a grant belongs to this run's chat. Nothing is
      // remembered for later runs.
      permissionChoiceMode: PermissionChoiceMode.ALLOW_ONCE,
      selectedMcpKeys: request.mcpKeys,
      selectedConnectorIds: request.connectorIds ?? [],
      model: request.model,
      modelOverrides: request.modelOverrides ?? {},
      localFilesOnly: request.localFilesOnly,
      internet: request.internet,
    });
  } catch (error) {
    throw mapMintError(error, platformUrl);
  }

  if (!response.runtimeToken || !response.tokensUrl) {
    throw new Error("platform returned an incomplete runtime session");
  }
  return {
    chatSessionId: response.chatSessionId,
    runtimeToken: response.runtimeToken,
    expiresAt: response.expiresAt
      ? timestampDate(response.expiresAt)
      : undefined,
    tokensUrl: response.tokensUrl,
    runtimeUrl: response.runtimeUrl,
    grantedMemory: memoryGrantsFromWire(response.grantedPermissions),
    grantedWeb: webGrantsFromWire(response.grantedPermissions),
    grantedUserSummary: userSummaryGrantsFromWire(response.grantedPermissions),
    grantedPay: payGrantsFromWire(response.grantedPermissions),
    connectors: response.connectors.map((connector) => ({
      id: connector.id,
      name: connector.name,
    })),
    model: response.model,
    resolvedModels: response.resolvedModels.map((pin) => ({
      alias: pin.alias,
      type: pin.type,
      // An empty id is no model: the banner then says "unavailable" and why.
      model: pin.model || undefined,
      unavailableReason: pin.model ? undefined : pin.unavailableReason,
    })),
    localFilesOnly: response.localFilesOnly,
  };
}

/** Default spacing between keepalive touches (well inside the 1h TTL). */
const KEEPALIVE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Deadline for one keepalive touch. Without one, a platform request that
 * hangs (instead of rejecting) would leave the loop's in-flight latch set
 * forever, silently suppressing every later tick until the session expired.
 * Well under the tick interval, so a timed-out touch always retries next tick.
 */
const KEEPALIVE_TOUCH_TIMEOUT_MS = 30_000;

/** Timeout for the best-effort teardown release call. */
const RELEASE_TIMEOUT_MS = 5_000;

/** Options and seams for {@link startRuntimeKeepalive}. */
export interface KeepaliveOptions {
  intervalMs?: number;
  /** Per-touch RPC deadline; defaults to {@link KEEPALIVE_TOUCH_TIMEOUT_MS}. */
  touchTimeoutMs?: number;
  /** Sink for keepalive warnings; defaults to console.warn. */
  onWarning?: (message: string) => void;
  /** Test seam: schedules the periodic tick. Defaults to setInterval. */
  scheduler?: (tick: () => void, intervalMs: number) => () => void;
}

/**
 * Keeps a runtime session alive while its local sandbox runs, by touching the
 * chat session on an interval (the runtime-session expiry is a sliding ~1h
 * window only the launcher extends). Transient failures warn and keep going;
 * NotFound/Unauthenticated mean the session is gone for good (released,
 * revoked server-side, or the login died), so the loop warns once and stops.
 * Returns a `stop` function. Keyed only by client + chat session id, so a
 * daemon launcher can drive the identical loop.
 */
export function startRuntimeKeepalive(
  client: Pick<AppServiceClient, "touchChatSession">,
  chatSessionId: string,
  options: KeepaliveOptions = {},
): () => void {
  const warn = options.onWarning ?? console.warn;
  const schedule =
    options.scheduler ??
    ((tick, intervalMs) => {
      const timer = setInterval(tick, intervalMs);
      // Never hold the process open just to keep the session alive.
      timer.unref?.();
      return () => clearInterval(timer);
    });

  let stopped = false;
  let inFlight = false;
  let cancel: () => void = () => {};
  let abortInFlight = new AbortController();
  const stop = () => {
    if (!stopped) {
      stopped = true;
      cancel();
      // A touch that is mid-flight when the run tears down must not delay
      // shutdown (or race the release that follows).
      abortInFlight.abort();
    }
  };

  // Deadline every touch: a hung request must become a retryable failure,
  // never a permanently-set in-flight latch.
  const touchSignal = () =>
    AbortSignal.any([
      abortInFlight.signal,
      AbortSignal.timeout(options.touchTimeoutMs ?? KEEPALIVE_TOUCH_TIMEOUT_MS),
    ]);

  const onFailure = (cause: unknown) => {
    if (isRuntimeSessionGone(cause)) {
      warn(
        "platform runtime session is no longer live " +
          `(${cliErrorMessage(cause)}); model/memory calls will start failing.`,
      );
      stop();
      return;
    }
    warn(
      `runtime session keepalive failed (will retry): ${cliErrorMessage(cause)}`,
    );
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    abortInFlight = new AbortController();
    try {
      await client.touchChatSession(
        { chatSessionId },
        { signal: touchSignal() },
      );
    } catch (error) {
      if (!stopped) onFailure(error);
    } finally {
      inFlight = false;
    }
  };

  cancel = schedule(
    () => void tick(),
    options.intervalMs ?? KEEPALIVE_INTERVAL_MS,
  );
  return stop;
}

/**
 * True when a keepalive failure means the session is gone for good — it was
 * released, revoked server-side, or the stored login died — rather than a
 * transient transport problem worth retrying.
 */
function isRuntimeSessionGone(cause: unknown): boolean {
  return (
    (cause instanceof PlatformError && cause.code === Code.NotFound) ||
    isLoginDead(cause)
  );
}

/**
 * Best-effort teardown release: revokes the runtime session and ends the chat
 * session. Errors are reduced to a warning — teardown must never mask the
 * run's own outcome, and the server's sliding expiry bounds any leak.
 */
export async function releaseRuntimeSession(
  client: Pick<AppServiceClient, "releaseChatSession">,
  chatSessionId: string,
  onWarning: (message: string) => void = console.warn,
): Promise<void> {
  try {
    await client.releaseChatSession(
      { chatSessionId },
      { signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS) },
    );
  } catch (error) {
    onWarning(
      `could not release the runtime session (it expires on its own): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Header the backend sets on a launch that failed because a connector needs
 * reconnecting. Matched instead of the message text so the hint survives any
 * rewording of the backend prose.
 */
const CONNECTOR_RECONNECT_METADATA_KEY = "silver-connector-reconnect";

/** Maps mint RPC failures to actionable CLI errors. */
function mapMintError(cause: unknown, platformUrl: string): Error {
  if (cause instanceof PlatformError) {
    if (cause.metadata.get(CONNECTOR_RECONNECT_METADATA_KEY)) {
      return new Error(
        `${cause.rawMessage}\nReconnect at ${connectorsPageUrl(platformUrl)}, then run again.\nIf prompted about an optional connector, answer no to run without it.`,
      );
    }
    if (cause.code === Code.Unimplemented) {
      return new Error(
        "this platform does not support local runtime sessions yet — " +
          "upgrade the backend, or pass --api-url for a BYO model endpoint",
      );
    }
    if (cause.code === Code.PermissionDenied) {
      return new Error(
        "your login predates local runtime launches — run `aex login` again",
      );
    }
    // Unauthenticated keeps the rpcClient's "not logged in — run `aex login`"
    // raw message; validation errors keep the backend's message.
    return new Error(cause.rawMessage);
  }
  return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * The platform's connector-management page. Joined RELATIVE to the platform
 * URL (note the forced trailing slash) so a platform served under a path
 * prefix keeps it — an absolute "/connectors" would turn
 * `https://host/proxy/app` into `https://host/connectors`, a page that does
 * not exist. A malformed platform URL degrades to string concatenation rather
 * than throwing over an error we are in the middle of reporting.
 */
function connectorsPageUrl(platformUrl: string): string {
  const base = `${platformUrl.replace(/\/+$/u, "")}/`;
  try {
    return new URL("connectors", base).toString();
  } catch {
    return `${base}connectors`;
  }
}
