// Interactive Portal chat debugger for agents that speak portal.v1.
//
// The debug client is a thin adapter over the portable @portal-protocol/core/v1
// `AgentClient`. The v1 session owns the one long-lived SSE subscription per
// session, cursor-based resume across reconnects, and command idempotency;
// this adapter only maps a turn's event cascade (textDelta / catchUp /
// messageEnd / turnEnd) onto the streamed-text `PortalDebugClientLike`
// surface the controller and TUI render — which lets submitPrompt feel like
// one-prompt-at-a-time even though the transport multiplexes everything onto
// one stream.

import {
  AgentClient,
  type AgentClientOptions,
  type AgentEvent,
  type AgentSession,
  contentText,
  OPENING_TURN_ID,
  parseAuthorizationRequest,
  type RequestEvent,
  type TurnEndEvent,
  type TurnOutcome,
} from "@portal-protocol/core/v1";
import {
  type GrantAnswer,
  grantCommandChoices,
  grantDecisionFor,
  grantLabel,
} from "./approvalGrants";
import {
  type ApprovalResolution,
  type ApprovalView,
  callLine,
} from "./approvalPoller";
import {
  applyTool,
  type ChatTool,
  plainLabel,
  type ToolEvent,
} from "./chatActivity";
import type { ChatFile } from "./chatCompletion";
import { ChatOAuth, type SignInPrompt } from "./chatOAuth";
import { cliErrorMessage } from "./rpcClient";

export interface PortalDebugClientOptions {
  /** Base URL for the Portal server (the client appends /portal.v1). */
  baseUrl: string;
  /** Fetch implementation used for Portal calls. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Bearer token the agent requires on every route but its card. */
  bearerToken?: string;
  openBrowser?: (url: string) => void;
}

export interface InvokePromptOptions {
  /** Deliver text in SSE order beside tool events observed on the same session. */
  onReply?: (reply: ChatReply) => void;
  /** Message/turn ID to use. A fresh one is generated when absent. */
  messageId?: string;
  /** Existing Portal session ID. */
  sessionId: string;
  /** Prompt text to send to the agent. */
  prompt: string;
  /** Optional parent message ID. Unused on the new protocol but kept for callers. */
  parentId?: string;
  /** Abort signal that, when fired, sends a CancelTurn frame to the agent. */
  signal?: AbortSignal;
}

export interface AgentCardSummary {
  hasFiles?: boolean;
  supportsSteering?: boolean;
  name?: string;
  /** Description from the agent's AgentCard. */
  description?: string;
}

/** Current visible text for one Portal message, including canonical corrections. */
export interface ChatReply {
  messageId: string;
  text: string;
}

export type ChatMessageRole =
  | "assistant"
  | "error"
  | "system"
  | "user"
  | "tool";

export interface ChatMessage {
  tool?: ChatTool;
  /** Stable message ID for rendering and test assertions. */
  id: string;
  /** Role used to label the message in the chat transcript. */
  role: ChatMessageRole;
  /** Plain text message body. */
  text: string;
}

export interface ChatSessionState extends AgentCardSummary {
  signIn?: SignInPrompt;
  signInStatus?: string;
  /** Agent service URL being debugged. */
  url: string;
  /** Portal session ID from CreateSession, when available. */
  sessionId?: string;
  /** Human-readable status line for the TUI header. */
  status: string;
  /** True while Details or CreateSession are in flight. */
  isConnecting: boolean;
  /** True while a turn is streaming. */
  isStreaming: boolean;
  /** Ordered chat transcript. */
  messages: ChatMessage[];
  queue: { id: number; text: string }[];
  fileRevision: number;
}

export type ChatStateListener = (state: ChatSessionState) => void;

/** A session the agent already holds, and the log it was hydrated with. */
export interface ResumedSession {
  sessionId: string;
  events: readonly AgentEvent[];
}

/** One line of a resumed session's history. */
interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
}

/**
 * Shape the chat controller needs from any Portal client. Implemented by
 * PortalDebugClient for real connections and by stubs in tests.
 */
export interface PortalDebugClientLike {
  readonly oauth?: ChatOAuth;
  session?(id: string): AgentSession | undefined;
  details(): Promise<AgentCardSummary>;
  createSession(clientUuid: string): Promise<string>;
  /**
   * Attaches to a session the agent already holds. Optional: only
   * `aex run --from-export` uses it.
   */
  attachSession?(sessionId: string): Promise<void>;
  invokePrompt(options: InvokePromptOptions): AsyncIterable<ChatReply>;
  /** Optional cleanup hook for clients that hold long-lived subscriptions. */
  dispose?(): void;
}

export type PortalDebugClientFactory = (url: string) => PortalDebugClientLike;

export interface ChatSessionControllerOptions {
  workspaceFiles?: () => Promise<string[]>;
  /** Base URL displayed in the chat header. */
  url: string;
  /** Client UUID to send to CreateSession. */
  clientUuid: string;
  /** Portal client implementation. */
  client?: PortalDebugClientLike;
  /** Creates Portal clients when the TUI switches to a new URL. */
  clientFactory?: PortalDebugClientFactory;
  /** ID generator for transcript messages. */
  idGenerator?: () => string;
  /** An existing session to attach to, instead of creating one. */
  resume?: ResumedSession;
}

/**
 * Debug Portal client speaking portal.v1 — a thin adapter over the
 * portable `AgentClient` that maps the controller's `PortalDebugClientLike`
 * surface (per-call client UUIDs, `messageId`-named turn ids, streamed text)
 * onto v1 sessions. Sessions created here are retained (the v1 session object
 * owns the live SSE subscription) until dispose.
 */
export class PortalDebugClient implements PortalDebugClientLike {
  readonly oauth?: ChatOAuth;
  readonly #client: AgentClient;
  readonly #sessions = new Map<string, AgentSession>();

  /**
   * Builds a debug client for one agent base URL. The URL is normalized here
   * so an invalid URL fails fast; the v1 client appends the /portal.v1
   * protocol postfix itself.
   */
  constructor(options: PortalDebugClientOptions) {
    const baseUrl = normalizeAgentUrl(options.baseUrl);
    // Passing `fetch: undefined` would override the client's own default, so
    // the key is added only when a caller actually supplied one.
    const clientOptions: AgentClientOptions = { baseUrl };
    if (options.fetch) clientOptions.fetch = options.fetch;
    if (options.bearerToken) {
      clientOptions.bearerToken = options.bearerToken;
      // Even a same-origin redirect could send this agent's token to another app.
      const transport = options.fetch ?? fetch;
      clientOptions.fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          transport(input, { ...init, redirect: "error" }),
        { preconnect: transport.preconnect },
      );
    } else if (options.openBrowser) {
      this.oauth = new ChatOAuth(options.openBrowser, options.fetch ?? fetch);
      clientOptions.fetch = this.oauth.fetch;
    }
    this.#client = new AgentClient(clientOptions);
  }

  /**
   * Fetches the agent card and reduces it to the fields the TUI shows.
   */
  async details(): Promise<AgentCardSummary> {
    const card = await this.#client.card();
    if (this.oauth)
      this.oauth.metadata = card.endpoint.auth?.methods.find(
        (m) => m.type === "oauth",
      )?.resourceMetadata;
    return {
      name: card.agent.displayName || card.agent.name,
      description: card.agent.description,
      hasFiles: card.endpoint.files !== undefined,
      // `steer` is a core command (Portal.md, "Command payloads"): every
      // agent accepts it during a turn. The card's old `steering` hint is
      // removed.
      supportsSteering: true,
    };
  }

  /**
   * Creates a v1 session and retains it for prompt turns until dispose.
   */
  async createSession(clientUuid: string): Promise<string> {
    const session = await this.#client.createSession({
      platform: "aex",
      uuid: clientUuid,
    });
    this.#sessions.set(session.id, session);
    return session.id;
  }

  /**
   * Attaches to a session the agent already holds (a plain reattach, no log
   * sent). The subscription opens with the first prompt; the replayed
   * earlier turns go to no turn queue, so the TUI does not show them again.
   */
  async attachSession(sessionId: string): Promise<void> {
    const session = await this.#client.resumeSession(sessionId);
    this.#sessions.set(session.id, session);
  }

  /**
   * Yields the latest text for each message until turnEnd. An abort sends
   * CancelTurn to the agent, and a failed or cancelled outcome rejects.
   */
  async *invokePrompt(options: InvokePromptOptions): AsyncIterable<ChatReply> {
    const session = this.#requireSession(options.sessionId);
    const turnId = options.messageId ?? session.newTurnId();
    const onAbort = () => void session.cancel(turnId).catch(() => undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const messages = new TurnText();
    const onReply = options.onReply;
    const stop =
      onReply &&
      session.onEvent((event) => {
        if ("turnId" in event.payload && event.payload.turnId === turnId) {
          for (const reply of messages.apply(event)) onReply(reply);
        }
      });
    try {
      yield* streamTurnText(
        session.prompt(options.prompt, { turnId }),
        onReply ? undefined : messages,
      );
    } finally {
      stop?.();
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Looks up a session created by createSession, throwing when the caller
   * passes an ID this client never created (or already disposed).
   */
  session(id: string) {
    return this.#sessions.get(id);
  }

  #requireSession(sessionId: string): AgentSession {
    const session = this.#sessions.get(sessionId);
    if (!session) {
      throw new Error(`unknown session ${sessionId}`);
    }
    return session;
  }

  /**
   * Tears down every retained session's SSE subscription. Called from runChat
   * on teardown and from the controller on URL switch.
   */
  dispose(): void {
    for (const session of this.#sessions.values()) {
      session.dispose();
    }
    this.#sessions.clear();
    this.oauth?.dispose();
  }
}

/** A user or agent transcript entry from the durable log. */
function historyMessage({
  payload,
  sender,
}: AgentEvent): HistoryMessage | undefined {
  if (
    payload.type === "echoCommand" &&
    payload.command.type === "prompt" &&
    sender?.kind !== "system"
  ) {
    return { role: "user", text: contentText(payload.command.content) };
  }
  if (payload.type === "messageEnd") {
    const text = contentText(payload.content);
    if (text) return { role: "assistant", text };
  }
}

/** Keeps Portal message boundaries while the turn is streaming or reconnecting. */
async function* streamTurnText(
  generator: AsyncGenerator<AgentEvent, TurnOutcome>,
  messages?: TurnText,
): AsyncIterable<ChatReply> {
  for (;;) {
    const next = await generator.next();
    if (next.done) {
      throwIfTurnFailed(next.value.turnEnd);
      return;
    }
    if (messages) yield* messages.apply(next.value);
  }
}

/**
 * Maps a terminal turnEnd onto the streamed-prompt error contract: a turn
 * that stopped as "cancelled" or "error" surfaces as a throw (carrying the
 * agent's error code/message when present); any other stop reason is a
 * successful completion and returns normally.
 */
function throwIfTurnFailed(turnEnd: TurnEndEvent): void {
  if (turnEnd.stopReason === "cancelled") {
    throw new Error("turn cancelled");
  }
  if (turnEnd.stopReason === "error") {
    throw new Error(
      turnEnd.error
        ? `[${turnEnd.error.code}] ${turnEnd.error.message}`
        : "agent reported an error",
    );
  }
}

/** Reassembles text blocks by their Portal indexes. A messageEnd is authoritative. */
export class TurnText {
  private readonly blocks = new Map<string, Map<number, string>>();

  /** Produces a separate edit for each message affected by an event. */
  *apply({ payload }: AgentEvent): Generator<ChatReply> {
    if (payload.type === "messageEnd") {
      this.blocks.delete(payload.messageId);
      yield {
        messageId: payload.messageId,
        text: contentText(payload.content),
      };
      return;
    }
    if (payload.type !== "textDelta" && payload.type !== "catchUp") return;
    const entries = payload.type === "textDelta" ? [payload] : payload.messages;
    const changed = new Map<string, Map<number, string>>();
    for (const { messageId, contentIndex, text } of entries) {
      const blocks = this.blocks.get(messageId) ?? new Map<number, string>();
      const previous = blocks.get(contentIndex) ?? "";
      if (
        !text ||
        (payload.type === "catchUp" && text.length <= previous.length)
      )
        continue;
      blocks.set(
        contentIndex,
        payload.type === "textDelta" ? previous + text : text,
      );
      this.blocks.set(messageId, blocks);
      changed.set(messageId, blocks);
    }
    for (const [messageId, blocks] of changed) {
      yield {
        messageId,
        text: [...blocks]
          .sort(([a], [b]) => a - b)
          .map(([, text]) => text)
          .join(""),
      };
    }
  }
}

/**
 * Tracks one Portal debug chat session independently from terminal rendering.
 */
export class ChatSessionController {
  private client: PortalDebugClientLike;
  private readonly clientFactory?: PortalDebugClientFactory;
  private readonly clientUuid: string;
  private readonly idGenerator: () => string;
  private readonly listeners = new Set<ChatStateListener>();
  private state: ChatSessionState;
  private stopFollowingSceneTurns?: () => void;
  private activeInvoke?: AbortController;
  private connectionGeneration = 0;
  private readonly workspaceFiles?: () => Promise<string[]>;
  private readonly initialUrl: string;
  private remoteTurnId?: string;
  private remoteBusy = false;
  private queueNumber = 0;
  private toolNumber = 0;
  /** The session to attach to on the first connect; a URL switch drops it. */
  private attachTo?: ResumedSession;

  /**
   * Creates a controller for one debug chat session.
   */
  constructor(options: ChatSessionControllerOptions) {
    const clientFactory = options.clientFactory;
    if (!options.client && !clientFactory) {
      throw new Error("ChatSessionController requires a client or factory");
    }

    this.initialUrl = normalizeAgentUrl(options.url);
    this.workspaceFiles = options.workspaceFiles;
    this.clientFactory = clientFactory;
    if (options.client) {
      this.client = options.client;
    } else if (clientFactory) {
      this.client = clientFactory(options.url);
    } else {
      throw new Error("ChatSessionController requires a client or factory");
    }
    this.clientUuid = options.clientUuid;
    this.attachTo = options.resume;
    this.idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
    this.state = {
      url: options.url,
      status: "idle",
      isConnecting: false,
      isStreaming: false,
      messages: [],
      queue: [],
      fileRevision: 0,
    };
  }

  /** Live Portal session shared by chat and its scene. */
  portalSession() {
    return this.state.sessionId
      ? this.client.session?.(this.state.sessionId)
      : undefined;
  }

  /** Lists only paths visible to this agent. The run's workspace belongs to its original URL. */
  async completeFiles(): Promise<ChatFile[]> {
    const session = this.portalSession();
    const local =
      normalizeAgentUrl(this.state.url) === this.initialUrl
        ? this.workspaceFiles
        : undefined;
    const remote = async (): Promise<ChatFile[]> => {
      if (!session || !this.state.hasFiles) return [];
      const files: ChatFile[] = [];
      let cursor: string | undefined;
      do {
        const page = await session.listFiles({ cursor });
        for (const entry of page.files)
          files.push({ path: entry.path, source: "session" });
        cursor = page.nextCursor;
      } while (cursor && session === this.portalSession());
      return files;
    };
    const sources: Promise<ChatFile[]>[] = [];
    if (local)
      sources.push(
        local().then((paths) =>
          paths.map((path): ChatFile => ({ path, source: "workspace" })),
        ),
      );
    if (session && this.state.hasFiles) sources.push(remote());
    const results = await Promise.allSettled(sources);
    if (
      results.length &&
      results.every((result) => result.status === "rejected")
    )
      throw results[0]?.reason;
    return results.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [],
    );
  }

  getState(): ChatSessionState {
    return cloneChatState(this.state);
  }

  /**
   * Subscribes to state changes and immediately receives the current snapshot.
   */
  subscribe(listener: ChatStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns true when a user prompt can be sent to the agent.
   */
  canSubmitPrompt(): boolean {
    return Boolean(
      this.state.sessionId &&
        !this.state.isConnecting &&
        !this.state.isStreaming &&
        !this.activeInvoke,
    );
  }

  /**
   * Fetches agent details and creates the Portal session.
   */
  async initialize(): Promise<void> {
    const generation = this.connectionGeneration;
    await this.initializeGeneration(generation);
  }

  /**
   * Switches to a new Portal URL and starts a fresh chat session.
   */
  async resetAgentUrl(url: string): Promise<boolean> {
    const trimmed = url.trim();
    if (!trimmed) {
      this.addMessage("error", "agent URL is required");
      this.setState({ status: "agent URL is required" });
      return false;
    }

    try {
      normalizeAgentUrl(trimmed);
    } catch (err) {
      this.addMessage("error", `invalid agent URL: ${cliErrorMessage(err)}`);
      this.setState({ status: "invalid agent URL" });
      return false;
    }

    if (!this.clientFactory) {
      this.addMessage(
        "error",
        "agent URL reset unavailable without a client factory",
      );
      this.setState({ status: "failed to switch agent" });
      return false;
    }

    const generation = this.advanceConnectionGeneration();
    this.toolNumber = 0;
    this.attachTo = undefined;
    this.stopFollowingSceneTurns?.();
    this.client.dispose?.();
    this.client = this.clientFactory(trimmed);
    this.replaceState({
      url: trimmed,
      status: "idle",
      isConnecting: false,
      isStreaming: false,
      messages: [],
      queue: [],
      fileRevision: 0,
    });

    try {
      await this.initializeGeneration(generation);
    } catch {
      // Connection errors are already reflected in state for interactive use.
    }

    return true;
  }

  /**
   * Fetches agent details and creates a session for the current generation.
   */
  private async initializeGeneration(generation: number): Promise<void> {
    if (this.state.sessionId || this.state.isConnecting) {
      return;
    }

    if (this.client.oauth) {
      this.client.oauth.onGrant = (scope) => {
        if (this.isCurrentGeneration(generation))
          this.addMessage("system", `Granted access · ${scope}`);
      };
      this.client.oauth.onPrompt = (signIn) => {
        if (this.isCurrentGeneration(generation))
          this.setState({ signIn, signInStatus: this.client.oauth?.status });
      };
    }
    this.setState({
      isConnecting: true,
      status: "loading agent details",
    });

    try {
      const card = await this.client.details();
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      this.setState({
        hasFiles: card.hasFiles,
        supportsSteering: card.supportsSteering,
        name: card.name,
        description: card.description,
        status: "creating session",
      });
    } catch (err) {
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      this.addMessage("system", `details unavailable: ${cliErrorMessage(err)}`);
      this.setState({ status: "creating session" });
    }

    try {
      const sessionId = await this.openSession(generation);
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      this.followSceneTurns(sessionId);
      this.setState({
        isConnecting: false,
        sessionId,
        isStreaming: this.remoteBusy,
        status: this.remoteBusy ? "agent is responding" : "ready",
      });
    } catch (err) {
      if (!this.isCurrentGeneration(generation)) {
        return;
      }
      this.addMessage("error", `createSession failed: ${cliErrorMessage(err)}`);
      this.setState({
        isConnecting: false,
        status: "failed to create session",
      });
      throw err;
    }
  }

  /**
   * Creates the session, or attaches to the one named at construction and
   * puts the history it was hydrated with into the transcript.
   */
  private async openSession(generation: number): Promise<string> {
    const attachTo = this.attachTo;
    if (attachTo === undefined) {
      return this.client.createSession(this.clientUuid);
    }
    if (!this.client.attachSession) {
      throw new Error("this client cannot attach to an existing session");
    }
    await this.client.attachSession(attachTo.sessionId);
    if (!this.isCurrentGeneration(generation)) return attachTo.sessionId;
    for (const event of attachTo.events) {
      this.recordActivity(event);
      const line = historyMessage(event);
      if (line) this.addMessage(line.role, line.text);
    }
    return attachTo.sessionId;
  }

  /** Report only the issuer's current grant, never the agent's requested permissions. */
  grantedScope() {
    return this.client.oauth?.grantedScope;
  }

  /** End the subject-bound session before returning to the shell. */
  async signOut() {
    const oauth = this.client.oauth;
    const revoked = oauth?.signOut();
    this.dispose();
    await revoked;
  }

  /** A decision only applies to the prompt that was on screen when typing began. */
  answerSignIn(id: string, allow: boolean) {
    this.client.oauth?.answer(id, allow);
  }

  /** Only scopes and an optional agent explanation come from an event. Discovery belongs to the connection. */
  private async authorize(
    session: AgentSession,
    event: AgentEvent & { payload: RequestEvent },
  ) {
    const request = parseAuthorizationRequest(event.payload.payload);
    let authorized = false;
    try {
      if (request && this.client.oauth?.metadata) {
        authorized = await this.client.oauth.signIn(
          request.scope,
          request.reason,
        );
      } else if (request) {
        this.addMessage(
          "system",
          "No OAuth sign-in is available for this connection.",
        );
      }
    } catch (error) {
      if (session === this.portalSession())
        this.addMessage("error", `Sign-in failed: ${cliErrorMessage(error)}`);
    }
    if (session !== this.portalSession()) return;
    try {
      await session.respond(event, {
        decision: authorized ? "authorized" : "decline",
      });
    } catch (error) {
      if (session === this.portalSession())
        this.addMessage(
          "error",
          `Could not answer sign-in request: ${cliErrorMessage(error)}`,
        );
    }
  }

  /** Include replies from scene commands in the transcript, including ones completed in scene view. */
  private followSceneTurns(sessionId: string): void {
    const session = this.client.session?.(sessionId);
    if (!session) return;
    const history = this.attachTo?.events.at(-1)?.sequence ?? 0;
    const turns = new Set<string>([OPENING_TURN_ID]);
    const receive = (event: AgentEvent) => {
      const { payload, sequence, sender } = event;
      if (sequence !== undefined && sequence > history)
        this.recordActivity(event);
      if (payload.type === "fileAdded" || payload.type === "fileRemoved")
        this.setState({ fileRevision: this.state.fileRevision + 1 });
      if (
        payload.type === "turnStart" ||
        payload.type === "turnEnd" ||
        payload.type === "sessionState"
      ) {
        this.remoteBusy =
          payload.type === "sessionState"
            ? payload.state.isStreaming
            : payload.type === "turnStart";
        if (payload.type === "turnStart") this.remoteTurnId = payload.turnId;
        if (!this.remoteBusy) this.remoteTurnId = undefined;
        if (!this.activeInvoke || payload.type === "turnStart") {
          this.setState({
            isStreaming: this.remoteBusy,
            status: this.remoteBusy ? "agent is responding" : "ready",
          });
          this.drainQueue();
        }
      }
      if (
        payload.type === "echoCommand" &&
        (payload.command.type === "custom" ||
          (payload.command.type === "prompt" && sender?.kind === "agent"))
      )
        turns.add(payload.command.turnId);
      if (payload.type === "turnEnd") turns.delete(payload.turnId);
      if (
        payload.type === "messageEnd" &&
        turns.has(payload.turnId) &&
        sequence !== undefined &&
        sequence > history
      ) {
        const text = contentText(payload.content);
        if (text) this.addMessage("assistant", text, payload.messageId);
      }
    };
    for (const event of session.log) receive(event);
    this.remoteBusy = session.state.isStreaming;
    this.stopFollowingSceneTurns = session.onEvent((event) => {
      receive(event);
      const { payload } = event;
      if (
        payload.type === "request" &&
        payload.kind === "authorization" &&
        (event.sequence === undefined || event.sequence > history)
      )
        void this.authorize(session, { ...event, payload });
    });
    if (!this.attachTo && (session.state.lastSequence > 0 || this.remoteBusy))
      void session.connect();
  }

  /** Record a tool at its first appearance and update that same transcript row. */
  private recordActivity(event: AgentEvent): void {
    const p = event.payload;
    const time = Date.parse(event.createdAt ?? "") || Date.now();
    if (p.type === "turnEnd") {
      // Blocks belong to the session and can settle after their turn ends.
      const open = (tool?: ChatTool) =>
        tool?.turnId === p.turnId &&
        tool.end === undefined &&
        tool.status !== "blocked";
      if (!this.state.messages.some((m) => open(m.tool))) return;
      const status =
        p.stopReason === "error"
          ? "failed"
          : p.stopReason === "cancelled"
            ? "cancelled"
            : "ended";
      this.state = {
        ...this.state,
        messages: this.state.messages.map((m) =>
          m.tool && open(m.tool)
            ? { ...m, tool: { ...m.tool, status, end: time } }
            : m,
        ),
      };
      this.emit();
      return;
    }
    if (p.type !== "toolCall" && p.type !== "blocked" && p.type !== "unblocked")
      return;
    const sameCall = (tool: ChatTool, update: ToolEvent) =>
      update.type === "unblocked"
        ? tool.blockId === update.blockId
        : tool.callId === update.toolCallId &&
          (!tool.turnId || !update.turnId || tool.turnId === update.turnId);
    const index = this.state.messages.findLastIndex(
      (m) => m.tool && sameCall(m.tool, p),
    );
    const old = this.state.messages[index];
    const tool = applyTool(old?.tool, p, this.toolNumber + 1, time);
    if (!tool) return;
    const row: ChatMessage = {
      id: old?.id ?? this.idGenerator(),
      role: "tool",
      text: tool.label,
      tool,
    };
    const messages = [...this.state.messages];
    if (index < 0) {
      this.toolNumber++;
      messages.push(row);
    } else messages[index] = row;
    this.state = { ...this.state, messages };
    this.emit();
  }

  /** Accepts a draft immediately, serializing follow-ups behind active Portal turns. */
  sendOrQueue(text: string): boolean {
    if (!text.trim() || !this.state.sessionId || this.state.isConnecting)
      return false;
    if (this.canSubmitPrompt()) void this.submitPrompt(text);
    else
      this.setState({
        queue: [...this.state.queue, { id: ++this.queueNumber, text }],
      });
    return true;
  }

  /** Atomically withdraws an unsent item for editing or dismissal. */
  takeQueued(id: number): string | undefined {
    const item = this.state.queue.find((entry) => entry.id === id);
    if (item)
      this.setState({
        queue: this.state.queue.filter((entry) => entry !== item),
      });
    return item?.text;
  }

  /** Starts the next waiting prompt only when this session can accept a turn. */
  private drainQueue() {
    const next = this.state.queue[0];
    if (!next || !this.canSubmitPrompt()) return;
    this.state = { ...this.state, queue: this.state.queue.slice(1) };
    void this.submitPrompt(next.text);
  }

  /**
   * Sends one user prompt and merges streamed chunks into the transcript.
   */
  // fallow-ignore-next-line complexity
  async submitPrompt(prompt: string): Promise<boolean> {
    const trimmed = prompt.trim();
    const sessionId = this.state.sessionId;
    if (!trimmed || !this.canSubmitPrompt() || !sessionId) {
      return false;
    }

    const generation = this.connectionGeneration;
    const turnId = this.portalSession()?.newTurnId();
    const replies = new Map<string, string>();
    const activeInvoke = new AbortController();

    this.activeInvoke = activeInvoke;
    this.setState({
      isStreaming: true,
      status: "agent is responding",
    });
    this.addMessage("user", trimmed);

    const onReply = ({ messageId, text }: ChatReply) => {
      if (!this.isCurrentGeneration(generation)) return;
      const row = replies.get(messageId);
      if (row !== undefined) {
        this.updateMessage(row, text);
        if (!text) replies.delete(messageId);
      } else if (text) {
        const id = this.idGenerator();
        replies.set(messageId, id);
        this.addMessage("assistant", text, id);
      }
    };
    try {
      for await (const reply of this.client.invokePrompt({
        sessionId,
        prompt: trimmed,
        messageId: turnId,
        signal: activeInvoke.signal,
        onReply,
      }))
        onReply(reply);

      if (!this.isCurrentGeneration(generation)) {
        return false;
      }
      if (!replies.size) this.addMessage("system", "(no response)");
      return true;
    } catch (err) {
      if (
        this.isCurrentGeneration(generation) &&
        this.remoteTurnId === turnId
      ) {
        this.remoteBusy = false;
        this.remoteTurnId = undefined;
      }
      if (activeInvoke.signal.aborted) {
        if (!this.isCurrentGeneration(generation)) {
          return false;
        }
        this.addMessage("system", "Response cancelled");
        return false;
      }

      if (!this.isCurrentGeneration(generation)) {
        return false;
      }
      this.addMessage("error", `invoke failed: ${cliErrorMessage(err)}`);
      return false;
    } finally {
      if (this.activeInvoke === activeInvoke) {
        this.activeInvoke = undefined;
      }
      if (this.isCurrentGeneration(generation)) {
        this.setState({
          isStreaming: this.remoteBusy,
          status: this.remoteBusy ? "agent is responding" : "ready",
        });
        this.drainQueue();
      }
    }
  }

  /** The host has an active prompt or an observed remote turn ID it can cancel. */
  canCancel(): boolean {
    return !!this.activeInvoke || !!(this.remoteBusy && this.remoteTurnId);
  }

  /** Whether the agent accepts steering and has announced an active turn. */
  canSteer(): boolean {
    return (
      this.state.supportsSteering === true && this.remoteTurnId !== undefined
    );
  }

  /** Sends input to the active turn without enqueuing another prompt. */
  async steer(text: string): Promise<void> {
    const turnId = this.remoteTurnId;
    const session = this.portalSession();
    const generation = this.connectionGeneration;
    if (!this.canSteer() || !turnId || !session) {
      this.addMessage(
        "error",
        "There is no active turn that accepts steering.",
      );
      return;
    }
    try {
      await session.steer(turnId, text);
      if (this.isCurrentGeneration(generation)) this.addMessage("user", text);
    } catch (error) {
      if (this.isCurrentGeneration(generation))
        this.addMessage("error", `steer failed: ${cliErrorMessage(error)}`);
    }
  }

  /**
   * Cancels the active prompt stream, if one is running.
   */
  abort(): void {
    if (this.activeInvoke) {
      this.activeInvoke.abort();
      return;
    }
    const turn = this.remoteTurnId;
    const generation = this.connectionGeneration;
    if (turn && this.remoteBusy)
      void this.portalSession()
        ?.cancel(turn)
        .catch((error) => {
          if (
            this.isCurrentGeneration(generation) &&
            this.remoteTurnId === turn
          )
            this.addMessage(
              "error",
              `cancel failed: ${cliErrorMessage(error)}`,
            );
        });
  }

  /**
   * Disposes the controller's client (closing any persistent subscription)
   * and clears state so subsequent operations no-op.
   */
  dispose(): void {
    this.advanceConnectionGeneration();
    this.stopFollowingSceneTurns?.();
    this.state = {
      ...this.state,
      sessionId: undefined,
      signIn: undefined,
      signInStatus: undefined,
      queue: [],
      isConnecting: false,
      isStreaming: false,
      status: "idle",
    };
    this.client.dispose?.();
  }

  /**
   * Moves to a new connection generation and cancels stale in-flight work.
   */
  private advanceConnectionGeneration(): number {
    this.connectionGeneration += 1;
    this.activeInvoke?.abort();
    this.activeInvoke = undefined;
    this.remoteBusy = false;
    this.remoteTurnId = undefined;
    return this.connectionGeneration;
  }

  /**
   * Returns true when async work still belongs to the active agent URL.
   */
  private isCurrentGeneration(generation: number): boolean {
    return generation === this.connectionGeneration;
  }

  /**
   * Adds a message to the chat transcript.
   */
  private addMessage(
    role: ChatMessageRole,
    text: string,
    id = this.idGenerator(),
  ): void {
    this.state = {
      ...this.state,
      messages: [
        ...this.state.messages,
        {
          id,
          role,
          text,
        },
      ],
    };
    this.emit();
  }

  /**
   * Updates a transcript message by ID.
   */
  private updateMessage(id: string, text: string): void {
    this.state = {
      ...this.state,
      messages: text
        ? this.state.messages.map((message) =>
            message.id === id ? { ...message, text } : message,
          )
        : this.state.messages.filter((message) => message.id !== id),
    };
    this.emit();
  }

  /**
   * Updates top-level state fields and notifies subscribers.
   */
  private setState(patch: Partial<Omit<ChatSessionState, "messages">>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.emit();
  }

  /**
   * Replaces the complete chat state and notifies subscribers.
   */
  private replaceState(state: ChatSessionState): void {
    this.state = state;
    this.emit();
  }

  /**
   * Sends an immutable state snapshot to subscribers.
   */
  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

/** Validate the agent address before displaying it or appending Portal paths. */
export function parseAgentUrl(url: string): URL {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (
    !parsed ||
    !["https:", "http:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.href.includes("?") ||
    parsed.href.includes("#")
  )
    throw new Error(
      "Use an HTTP or HTTPS Portal URL without credentials, query or fragment",
    );
  return parsed;
}

/** Normalize a Portal base URL for appending service method paths. */
export function normalizeAgentUrl(url: string): string {
  const parsed = parseAgentUrl(url);
  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

/**
 * Clones chat state before it leaves the controller.
 */
function cloneChatState(state: ChatSessionState): ChatSessionState {
  return {
    ...state,
    queue: state.queue.map((item) => ({ ...item })),
    messages: state.messages.map((message) =>
      message.tool ? { ...message, tool: { ...message.tool } } : { ...message },
    ),
  };
}

/**
 * How long the banner's head approval must have been on screen before a typed
 * command acts on it. Covers the human race where the head settles elsewhere
 * (web surface, expiry) an instant before Enter and a queued approval is
 * promoted into the banner the user was answering.
 */
export const APPROVAL_HEAD_GRACE_MS = 2000;

/**
 * The approval a typed command acts on: the banner's head, but only once the
 * head has been stable past {@link APPROVAL_HEAD_GRACE_MS}. Returns undefined
 * when there is nothing pending or the head changed too recently — the caller
 * then asks the user to review and retype instead of resolving.
 */
export function approvalCommandTarget(
  pending: ApprovalView[],
  headChangedAt: number,
  now: number,
): ApprovalView | undefined {
  const [head] = pending;
  if (!head || now - headChangedAt < APPROVAL_HEAD_GRACE_MS) {
    return undefined;
  }
  return head;
}

/**
 * Maps an approval command typed into the message box to a resolution for
 * `target`. Anything else returns undefined and flows to the agent as a
 * prompt. On a grant-carrying approval /approve allows the capability for
 * this chat; /always is not a grant choice (a grant never outlasts the chat)
 * and comes back `unavailable` with the choices the card offers. Nothing is
 * sent for an unavailable choice.
 */
export function approvalResolutionForCommand(
  value: string,
  target?: ApprovalView,
): ApprovalResolution | { unavailable: string } | undefined {
  const command = value.trim().toLowerCase();
  if (command === "/deny") return { decision: "deny" };
  if (command === "/allow-all-tools") {
    return target?.kind === "connector" && !target.destructive && !target.grant
      ? { decision: "approve", rule: "connector" }
      : {
          unavailable:
            "/allow-all-tools requires a non-destructive connector tool request.",
        };
  }
  if (target?.destructive && command === "/always")
    return { unavailable: "This tool requires approval for each call." };
  const grantAnswer = GRANT_COMMANDS.get(command);
  if (grantAnswer === undefined) return undefined;
  if (target?.fetch)
    return { decision: "approve", alwaysAllow: grantAnswer === "always" };
  if (target?.grant) {
    if (grantAnswer !== "allow") {
      return {
        unavailable: `${command} is not offered for this request; type ${joinChoices(grantCommandChoices(target.grant))}`,
      };
    }
    const decision = grantDecisionFor(target.grant, grantAnswer);
    if (!("unavailable" in decision)) {
      return { decision: "approve", grant: decision };
    }
    // A connector request with nothing to attach keeps its own reason.
    // Otherwise name the typed command and the choices the card offers,
    // which are the ones the banner lists.
    if (target.grant.connectorRequest?.candidates.length === 0) {
      return decision;
    }
    return {
      unavailable: `${command} is not offered for this request; type ${joinChoices(grantCommandChoices(target.grant))}`,
    };
  }
  return grantAnswer === "always"
    ? { decision: "approve", alwaysAllow: true }
    : { decision: "approve" };
}

/** Whether typed text is an approval command (and so never reaches the agent). */
export function isApprovalCommand(value: string): boolean {
  const command = value.trim().toLowerCase();
  return (
    command === "/deny" ||
    command === "/allow-all-tools" ||
    GRANT_COMMANDS.has(command)
  );
}

/** The approve commands: /approve allows, /always is a call approval's
 * "always" (never a grant choice). */
const GRANT_COMMANDS = new Map<string, GrantAnswer | "always">([
  ["/approve", "allow"],
  ["/always", "always"],
]);

/** Joins choices as prose: "a, b, or c" (or "a or b"). */
function joinChoices(choices: string[]): string {
  if (choices.length <= 2) return choices.join(" or ");
  return `${choices.slice(0, -1).join(", ")}, or ${choices.at(-1)}`;
}

/**
 * Renders the pending-approval banner: the oldest approval's details (the one
 * the commands act on) plus a count of any queued behind it.
 */
export function renderApprovalBanner(pending: ApprovalView[]): string {
  const [head, ...rest] = pending;
  if (!head) {
    return "";
  }
  const queued = rest.length > 0 ? ` (+${rest.length} more queued)` : "";
  if (head.fetch)
    return `Fetch from ${plainLabel(head.fetch.host)}${queued}\n${plainLabel(head.argsSummary)}\nType /approve (this host), /always (every domain in this conversation), or /deny.`;
  if (head.grant) {
    const payment = head.payment
      ? `pay $${plainLabel(head.payment.amountUsd)} to ${plainLabel(head.payment.origin)}\n`
      : "";
    return (
      `the agent asks to ${plainLabel(grantLabel(head.grant))}${queued}\n` +
      payment +
      callLine(
        { ...head, argsSummary: plainLabel(head.argsSummary) },
        "call: ",
      ) +
      `type ${joinChoices(grantCommandChoices(head.grant))} and press Enter`
    );
  }
  if (head.kind === "pay" && head.payment) {
    return (
      `the agent wants to pay $${plainLabel(head.payment.amountUsd)} to ` +
      `${plainLabel(head.payment.origin)}${queued}\n` +
      `what: ${plainLabel(head.argsSummary)}\n` +
      "type /approve (once), /always (this vendor+session), or /deny and " +
      "press Enter"
    );
  }
  return (
    `${plainLabel(head.connectorName)} (${plainLabel(head.connectorHost)}) wants to run ` +
    `${plainLabel(head.toolName)}${queued}\n` +
    `args: ${plainLabel(head.argsSummary)}\n` +
    (head.destructive
      ? "type /approve or /deny and press Enter"
      : head.kind === "connector"
        ? "type /approve, /always (this tool+session), /allow-all-tools (this connector’s non-destructive tools in this chat), or /deny"
        : "type /approve or /deny and press Enter")
  );
}

/**
 * Builds the input placeholder for the current chat state.
 */
export function renderPromptPlaceholder(state: ChatSessionState): string {
  if (state.signIn) {
    if (state.signIn.waiting)
      return "Finish in your browser or press Esc to cancel";
    return state.signIn.additionalScope
      ? "Type /signin to review additional access"
      : "Type /signin to open your browser";
  }
  if (state.isConnecting) {
    return "Creating Portal session...";
  }

  if (state.isStreaming) {
    return "Draft your next message";
  }

  if (!state.sessionId) {
    return "Session unavailable";
  }

  return "Write a message…";
}

/**
 * Detects ordinary typed text while ignoring escape/control sequences.
 */
export function isPrintableInputSequence(sequence: string): boolean {
  return (
    sequence.length > 0 &&
    !sequence.startsWith("\x1B") &&
    Array.from(sequence).every((char) => {
      const codePoint = char.codePointAt(0);
      return codePoint !== undefined && codePoint >= 32 && codePoint !== 127;
    })
  );
}
