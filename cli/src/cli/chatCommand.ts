// `aex chat` command handler: wires one chat session to the terminal UI.
//
// Kept apart from chat.ts (session logic, no UI) and chatUi.tsx (the Ink
// components) so neither of those imports the other: this module is the one
// place that knows both. The UI module is imported on demand, so commands
// that never draw a screen do not load React and the TUI library at startup.

import { PortalError } from "@portal-protocol/core/v1";
import type { ApprovalFeed } from "./approvalPoller";
import { openBrowser } from "./auth";
import {
  ChatSessionController,
  normalizeAgentUrl,
  PortalDebugClient,
  parseAgentUrl,
  type ResumedSession,
  renderApprovalBanner,
} from "./chat";
import { toolCaption } from "./chatActivity";
import { ChatOAuthHttpError } from "./chatOAuth";
import { ChatScenes, type SceneRendererMode } from "./chatScenes";
import { probeKittyGraphics } from "./terminalGraphics";

const DEFAULT_CLIENT_UUID_PREFIX = "aex-chat";

export interface ChatCommandOptions {
  workspaceFiles?: () => Promise<string[]>;
  /** Base URL for the Portal server. */
  url: string;
  sceneRenderer?: SceneRendererMode;
  sceneRestriction?: string;
  /** Stable client UUID to send when creating a session. */
  clientUuid?: string;
  /** Input stream for the TUI. Defaults to stdin; must be a TTY. */
  input?: NodeJS.ReadStream;
  /** Output stream for the TUI. Defaults to stdout. */
  output?: NodeJS.WriteStream;
  /** Fetch implementation used for Portal calls. Defaults to global fetch. */
  fetch?: typeof fetch;
  openBrowser?: (url: string) => void;
  /** Bearer token for the agent at `url` (`aex run` sets one per run). It is
   * sent to that agent only, never to another URL the chat switches to. */
  bearerToken?: string;
  /** Pending MCP approvals for this run (platform mode), resolvable inline. */
  approvals?: ApprovalFeed;
  /** A session the agent already holds, to attach to instead of creating
   * one (`aex run --from-export`). */
  resume?: ResumedSession;
  /** Active model display and live switching (`/model`). */
  modelControl?: ChatModelControl;
}

export interface ChatModelOption {
  model: string;
  capabilities: readonly string[];
}

export interface ChatModelControl {
  /** Initial active model id (platform mint or BYO `--model`). */
  initialModel?: string;
  /** Lists models available for this session (platform mode). */
  list?(): Promise<readonly ChatModelOption[]>;
  /** Switches the `default` alias to `model` (or `"auto"`). Returns the pinned model id. */
  switch?(model: string): Promise<string>;
}

/**
 * Refuses streams that are not a terminal. Both must be a TTY: keys are read
 * in raw mode, and the screen is drawn with cursor and erase sequences that
 * would be garbage in a pipe or a file. Says so up front instead of
 * surfacing the TUI library's raw-mode error.
 */
function assertTerminal(
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
): void {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error(
      "the chat TUI needs an interactive terminal (stdin and stdout must be a TTY)",
    );
  }
}

/** Read only the named agent credential. Keep bearer tokens off plaintext remote connections. */
export function portalBearer(
  url: string,
  tokenEnv?: string,
): string | undefined {
  const agent = parseAgentUrl(url);
  if (tokenEnv === undefined) return;
  if (
    agent.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(agent.hostname)
  )
    throw new Error("--token-env requires HTTPS or a loopback agent");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv))
    throw new Error("--token-env expects an environment variable name");
  const token = Object.hasOwn(process.env, tokenEnv)
    ? process.env[tokenEnv]?.trim()
    : undefined;
  if (!token) throw new Error(`Set ${tokenEnv} to the Portal bearer token`);
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token))
    throw new Error(`Invalid Portal bearer token in ${tokenEnv}`);
  return token;
}

/**
 * The hint for an agent URL that refused the connection (401 or 403), where
 * signing in to the platform does not help. `tokenEnv` is the variable's name,
 * never the token. Other errors keep the hint `errorHint` gives.
 */
export function agentRefusalHint(
  cause: unknown,
  tokenEnv?: string,
): string | undefined {
  // An empty override suppresses the platform login hint for agent OAuth.
  if (cause instanceof ChatOAuthHttpError && cause.status === 401) return "";
  if (!(cause instanceof PortalError)) return undefined;
  if (cause.status === 401)
    return tokenEnv === undefined
      ? "This agent refused the connection. Sign in when the chat asks, or put a bearer token in an environment variable and pass its name with `--token-env <name>`."
      : `The agent refused the token in ${tokenEnv}. Check that it is current and meant for this agent.`;
  if (cause.status === 403)
    return "The agent does not allow this request. Check what your token or sign-in can access.";
  return undefined;
}

/** Builds the session controller for one chat, with a client per agent URL.
 * Exported for the `--from-export` test, which drives it without a screen. */
export function createChatController(
  options: ChatCommandOptions,
): ChatSessionController {
  // The token belongs to the initial agent. A URL typed later in
  // the TUI is a different agent and must never receive it.
  const ownUrl = normalizeAgentUrl(options.url);
  const createDebugClient = (url: string) =>
    new PortalDebugClient({
      baseUrl: url,
      fetch: options.fetch,
      openBrowser: options.openBrowser ?? openBrowser,
      bearerToken:
        normalizeAgentUrl(url) === ownUrl ? options.bearerToken : undefined,
    });
  return new ChatSessionController({
    url: options.url,
    client: createDebugClient(options.url),
    workspaceFiles: options.workspaceFiles,
    clientFactory: createDebugClient,
    clientUuid:
      options.clientUuid ??
      `${DEFAULT_CLIENT_UUID_PREFIX}-${crypto.randomUUID()}`,
    resume: options.resume,
  });
}

let chatUi: Promise<typeof import("./chatUi")> | undefined;

/** Keep the same host UI module across the mount grant and later chat startup. */
export function loadChatUi() {
  chatUi ??= import("./chatUi");
  return chatUi;
}

/**
 * Runs the chat TUI against a Portal-compatible agent until the user
 * leaves it (Ctrl+C twice).
 */
export async function runChat(options: ChatCommandOptions): Promise<void> {
  const stdin = options.input ?? process.stdin;
  const stdout = options.output ?? process.stdout;
  assertTerminal(stdin, stdout);
  const { renderChatUi } = await loadChatUi();
  const controller = createChatController(options);
  // In auto mode, learn now whether this terminal shows Kitty graphics, so a
  // scene opens in a window from the start where it does not. Only the real
  // terminal is asked; injected streams (tests) are not.
  const kittyGraphics =
    (options.sceneRenderer ?? "auto") === "auto" &&
    stdin === process.stdin &&
    process.stdin.isTTY
      ? await probeKittyGraphics(process.stdin, stdout)
      : undefined;
  const scenes = new ChatScenes(
    async (text) => controller.sendOrQueue(text),
    options.sceneRenderer,
    options.sceneRestriction,
    kittyGraphics,
  );
  const follow = controller.subscribe((state) => {
    if (state.signIn && !state.signIn.waiting) scenes.showChat(() => {});
    scenes.attach(
      controller.portalSession(),
      normalizeAgentUrl(state.url) === normalizeAgentUrl(options.url)
        ? options.bearerToken
        : undefined,
    );
    const tools = state.messages.filter((m) => m.tool);
    const recent =
      tools.findLast((m) => !m.tool?.end) ??
      tools.reduce<(typeof tools)[number] | undefined>(
        (latest, m) =>
          (m.tool?.end ?? 0) >= (latest?.tool?.end ?? 0) ? m : latest,
        undefined,
      );
    const tool = recent?.tool;
    scenes.activity(
      tool && tool.end === undefined ? toolCaption(tool, tool.name) : "",
      state.queue.length,
      recent?.id,
      tool?.end ? undefined : tool?.start,
    );
  });
  const approvals = options.approvals?.subscribe((pending) =>
    scenes.approvals(
      pending.length > 0,
      renderApprovalBanner(pending),
      pending[0]?.id,
    ),
  );
  const ui = renderChatUi({
    scenes,
    controller,
    approvals: options.approvals,
    modelControl: options.modelControl,
    stdin,
    stdout,
  });
  try {
    const exit = ui.waitUntilExit();
    await Promise.race([controller.initialize(), exit]);
    await exit;
  } finally {
    follow();
    approvals?.();
    try {
      await scenes.close();
    } finally {
      controller.dispose();
      ui.unmount();
    }
  }
}
