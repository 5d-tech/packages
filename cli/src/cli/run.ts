// `aex run` — run an agent locally. The opt-in Apple VM uses the same guest contract.
//
// The generic agrt OCI image (Agency's agrt daemon) is booted via the
// microsandbox SDK, which starts its own `msb` process per VM; there is no
// separate daemon to run. The developer's `.axe` bundle is staged into a temp
// dir and copied into the guest; agrt reads it from inside the guest via a
// `file://` URL, verifies/extracts it, and serves the agent's portal.v1
// endpoint (the process the bundle's `entrypoint` starts).
// We publish the guest port onto a host port, probe the Portal card, then hold
// the process open until Ctrl+C, tearing the VM down on exit.
//
// This deliberately mirrors the proven boot sequence of the Agency platform's
// hosted microsandbox provider but
// is self-contained: it sources the model config from CLI flags / env instead
// of backend config, and delivers the bundle by guest copy instead of a
// presigned object-store URL. The shared helpers are duplicated rather than
// imported, because the platform's provider is not a package aex can use.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, rename, rm, stat } from "node:fs/promises";
import { createServer, isIP } from "node:net";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
// NOTE: `microsandbox` is imported lazily (dynamic import inside bootSandbox)
// rather than statically. Its entry module eagerly loads a native NAPI addon
// (`require("../../native/index.cjs")`) at module-eval time. A static import
// here would pull that into every command's startup — and break the
// `bun build --compile` standalone binary, where the relative native require
// can't resolve inside the bunfs virtual filesystem. Loading it only when a
// sandbox is actually booted keeps all other commands (and the compiled
// binary's startup) free of the native dependency.
import {
  type AgentManifest,
  defaultModelSlot,
  PIC_VERSION,
} from "@axe-protocol/core";
import {
  connectPic,
  type PicLaunch,
  type PicSession,
} from "@pic-protocol/core";
// Type only: erased at build time, so it loads nothing (see the note below).
import type { NetworkPolicy, Sandbox } from "microsandbox";
import {
  type ApprovalClient,
  type ApprovalFeed,
  type ApprovalSurface,
  createApprovalFeed,
  createTerminalApprovalSurface,
  startApprovalPolling,
} from "./approvalPoller";
import { runLogin } from "./auth";
import { BUNDLE_GUEST_DIR, guestBundleUrl, stageBundle } from "./bundleStaging";
import {
  type ChatCommandOptions,
  type ChatModelControl,
  loadChatUi,
  runChat,
} from "./chatCommand";
import {
  type ChatExport,
  readChatExport,
  writeExportIntoGuest,
} from "./chatExport";
import type { SceneRendererMode } from "./chatScenes";
import {
  AGENCY_PIC,
  DEFAULT_PLATFORM_URL,
  getConfigValue,
  resolveConfiguredChatUrl,
  resolveConfiguredImage,
  resolvePlatformUrl,
  runtimeConfigStore,
} from "./config";
import {
  type ConnectorRef,
  listOwnedConnectors,
  otherConnectorsForManifest,
  resolveConnectorArgs,
} from "./connectors";
import { launchCustomPic } from "./customPic";
import { hashFile } from "./fileHash";
import { pollHealth } from "./health";
import { isHostLocalUrl } from "./hostLocal";
import { newEphemeralId } from "./ids";
import { recordImageCheck, refreshImageInBackground } from "./imageRefresh";
import { localGuest, localGuestOptions } from "./localGuest";
import {
  checkKvm,
  type LocalRunResources,
  localRunResources,
  unsupportedLocalMemory,
} from "./localResources";
import { servePicSession, startLocalRuntime } from "./localRuntime";
import {
  defaultPromptIO,
  type PromptIO,
  resolveLaunchPermissions,
} from "./permissionPrompt";
import {
  type AppServiceClient,
  Code,
  ModelPinMode,
  PlatformError,
} from "./platformApi";
import { offerPortableCopy } from "./portableCopy";
import {
  type RemoteBundleOptions,
  type ResolvedRemoteBundle,
  resolveAndFetchRemoteBundle,
} from "./remoteBundle";
import { parseRemoteRef } from "./remoteRef";
import { cliErrorMessage, createAuthenticatedAppClient } from "./rpcClient";
import {
  type RunMode,
  resolveRunMode,
  unauthenticatedRunError,
} from "./runMode";
import {
  chooseRunSession,
  type OpenRunSession,
  openRunSession,
  type RunSession,
} from "./runSession";
import {
  configureRuntime,
  loadRuntimeProviders,
  runtimeSetupIO,
} from "./runtimeConfig";
import {
  type LocalModelSlot,
  type LocalRuntimeSession,
  type MintRuntimeSessionRequest,
  type ModelOverrides,
  mintLocalRuntimeSession,
  releaseRuntimeSession,
  startRuntimeKeepalive,
} from "./runtimeSession";
import { sceneMountRestriction } from "./sceneRuntime";
import {
  lockSession,
  makeSessionFolders,
  readSessionMeta,
  recordAgentSessionId,
  type SessionFolders,
  type SessionMeta,
  sessionFolders,
  writeSessionMeta,
} from "./sessionFolders";
import { terminalSafeLog, terminalSafeMetadata } from "./terminalText";
import { createSpinner, formatBytes, type Spinner, style } from "./termUi";

// Port the bundled agent (Angie) listens on inside the guest. Forwarded via the
// guest env (see buildGuestEnv) and published onto a host port.
const ANGIE_GUEST_PORT = 8082;

// Range used when picking a free host port to publish the agent on.
const HOST_PORT_MIN = 18000;
const HOST_PORT_MAX = 19000;

// Plain-HTTP Docker registry used for `local://` image references: a
// registry:2 on this port that holds a locally built agrt image, for people
// who work on agrt itself.
const LOCAL_REGISTRY_HOST = "localhost:5050";
const LOCAL_IMAGE_PREFIX = "local://";

// Default agrt image for `aex run`: the public guest image Agency runs agents
// in (linux/amd64 and linux/arm64). It needs no registry login. Pass --image to
// pin a tag or to use a `local://` image instead.
export const DEFAULT_AGRT_IMAGE = "ghcr.io/5d-tech/silver/agrt:latest";

// agrt's path inside the image and the guest log file. The guest bundle path
// (BUNDLE_GUEST_DIR) is imported from bundleStaging so the copy destination and
// the `file://` URL agrt receives stay in sync.
const AGRT_GUEST_PATH = "/app/agrt";
const AGRT_LOG_PATH = "/tmp/agrt.log";
const LOG_BYTES = 64 * 1024;

// Host address the guest port is published on. Loopback, so only this
// machine can reach the agent.
const PUBLISH_BIND_ADDRESS = "127.0.0.1";

// Keep the download and extraction on the guest disk. The default /tmp
// is a small tmpfs and native harness binaries can exceed it.
const GUEST_BUNDLE_SCRATCH = "/var/tmp/aex";
const GUEST_BUNDLE_ROOT = `${GUEST_BUNDLE_SCRATCH}/bundle`;
// The guest paths of the two agent folders. Each is a host folder of the
// session (sessionFolders.ts) bind-mounted into the guest, so they are not
// under `/tmp`: the guest init mounts a tmpfs over `/tmp` after it attaches
// its mounts, which would hide them (see BUNDLE_GUEST_DIR).
const GUEST_STATE_ROOT = "/mnt/state";
// The guest's FILES_ROOT, also named by the deprecated ARTIFACTS_ROOT.
const GUEST_FILES_ROOT = "/mnt/files";

// Guest env var the launch command reads the bundle's `file://` URL from, and
// the safely-quoted shell reference to it. The URL is handed to agrt via the
// environment instead of being interpolated into the command string, so an
// untrusted bundle file name can never break out of the shell command.
const BUNDLE_URL_ENV = "BUNDLE_URL";
const BUNDLE_URL_REF = `"$${BUNDLE_URL_ENV}"`;

// Guest env var carrying the per-run bearer the agent's Portal listener
// requires on every route but the card. The listener is published on loopback,
// but any local account can reach loopback, so each run gets its own random
// token. An older guest image ignores the variable (its listener stays open),
// and a newer image started without it stays open too.
const AGENT_BEARER_ENV = "PORTAL_BEARER_TOKEN";
/** The deprecated name of the same variable. `aex run` sets it too, equal
 * to the new one, for agents built before the rename to Portal. */
const LEGACY_AGENT_BEARER_ENV = "AGENTRPC_BEARER_TOKEN";

/** A fresh random bearer token for one run (256 bits, hex). */
function newRunBearer(): string {
  return randomBytes(32).toString("hex");
}

// Angie requires a non-empty TOKENS_API_KEY (it throws at startup otherwise).
// When the developer points at a no-auth local endpoint and omits --api-token,
// we send this placeholder so the agent still boots; most local servers ignore
// the Authorization header.
const PLACEHOLDER_API_KEY = "local-dev";

// The literal value visible inside the guest when a real model credential is
// configured. microsandbox substitutes the secret only on outbound requests
// to the configured API host, so untrusted agent code cannot read or exfiltrate
// the actual token from its environment.
const API_TOKEN_PLACEHOLDER = "$MSB_AGRT_AUTH_TOKEN";

// Angie's default model, mirrored here so --model can stay optional while still
// always forwarding a concrete TOKENS_MODEL (apps/angie/src/config.ts).
const DEFAULT_MODEL = "deepseek-v4-flash";

// Health-check budget. Grace phase (~8s) is polled first; if the agent is not
// up we dump the agrt log once (so a startup crash is visible promptly) then
// keep polling for the remainder (~38s total), matching the backend cadence.
const HEALTH_GRACE_ATTEMPTS = 80;
const HEALTH_MAX_ATTEMPTS = 384;
const HEALTH_DELAY_MS = 100;

// Local Vite dev server for the Agency web app. A local platform (backend on
// :3000) serves its web app from here, so `--chat` and approval links open this
// origin instead of the platform URL.
const LOCAL_WEB_CHAT_URL = "http://localhost:5173/";

/** Options for {@link runLocalAgent}. The `bundleOrDir` is the positional arg. */
export interface RunLocalAgentOptions {
  /** Force translation for an unmarked bundle on an opted-in Apple silicon host. */
  appleVz?: boolean;
  runtimeProfile?: string;
  mounts?: string[];
  workspace?: string;
  /** Local source/bundle path or a trusted remote agent reference. */
  bundleOrDir: string;
  /** Agency platform override used to resolve remote refs. */
  platform?: string;
  /** Skip the content-addressed cache for a remote bundle. */
  noCache?: boolean;
  /** OpenAI v1-compatible base URL, from --api-url only. Selects BYO
   * mode when present; otherwise a stored login selects platform mode. */
  apiUrl?: string;
  /** Model name. BYO: falls back to $TOKENS_MODEL, then a sensible default.
   * Platform: the explicit catalog model passed to the mint. */
  model?: string;
  /** API token (BYO only). Falls back to $TOKENS_API_KEY. */
  apiToken?: string;
  /**
   * Explicit catalog models for the manifest's other model aliases, as
   * `alias=model` pairs (platform mode only; `--model` sets `default`).
   */
  modelAlias?: string[];
  /** Runtime grants for platform mode: comma-separated `owned`, `shared`,
   * `web:search`, `web:fetch`, `userSummary:read`, `pay:spend`, or `none`.
   * Absent falls through to --yes / the interactive prompt. */
  grants?: string;
  /** Turn internet on for an agent whose manifest says `network: "none"`.
   * In platform mode, absent asks in a TTY on the interactive path. */
  internet?: boolean;
  /** Manifest MCP requirement keys to enable (platform mode, @handle runs). */
  mcp?: string;
  /**
   * Owner-added connectors to attach (platform mode): names or ids of your
   * own connectors the manifest did not name. Resolved against your connector
   * list before the prompt; an unknown or ambiguous name fails fast.
   */
  connector?: string[];
  /** Grant everything the manifest requests without prompting. */
  yes?: boolean;
  /** Prompt interactively for optional pre-grants, extra connectors, and internet. */
  configure?: boolean;
  /** Print detailed session, capability, and boot output. */
  verbose?: boolean;
  /** Run as a local HTTP server without opening the terminal chat. */
  serve?: boolean;
  /** Enable every manifest-declared MCP connector without prompting. */
  allowManifestMcps?: boolean;
  /** agrt OCI image override. Supports `local://<tag>`. */
  image?: string;
  /** `--pull`: check the registry for a newer image before booting. */
  pull?: boolean;
  /** Test seam: resolves configured default image (`$AEX_IMAGE` / config). */
  imageResolver?: typeof resolveConfiguredImage;
  /** Test seam: triggers the hourly background image refresh. */
  imageRefresher?: typeof refreshImageInBackground;
  /** Host port to publish the agent on. A free port is picked when omitted. */
  port?: number;
  /** Attach the interactive chat TUI once the agent is healthy. */
  tui?: boolean;
  sceneRenderer?: SceneRendererMode;
  /** Open the Agency web chat once the agent is healthy. */
  web?: boolean;
  /** Open the agent in the Agency web chat once it is healthy. */
  chat?: boolean;
  /**
   * A chat export (`.tar.gz`) to resume: its state and session files are
   * copied into the agent folders, the agent is hydrated with its event log, and the
   * terminal chat opens on that session. The run gets no files scope.
   */
  fromExport?: string;
  /** The most bytes the unpacked `fromExport` may hold. Default:
   * `MAX_TAR_BYTES`, which fits the default quotas. */
  fromExportMaxBytes?: number;
  /** Test seam: runs the terminal chat. Defaults to the Ink TUI. */
  chatRunner?: typeof runChat;
  /** Test seam: invoked with the agent URL once the Portal card is ready. */
  onReady?: (url: string) => void;
  /** Test seam: opens the generated web chat URL. Defaults to the OS opener. */
  openWebUrl?: (url: string) => Promise<void>;
  /**
   * Test seam: resolves to release the held-open process (non-TUI path).
   * Defaults to a SIGINT/SIGTERM wait.
   */
  waitForShutdown?: () => Promise<void>;
  /**
   * Optional sandbox backend. Defaults to the microsandbox builder.
   * Lets tests drive the lifecycle without a daemon.
   */
  sandboxFactory?: (spec: SandboxSpec) => Promise<SandboxLike>;
  /**
   * Test seam: the memory this machine can give, in MiB. Defaults to the
   * machine's total memory (localResources.ts).
   */
  availableMemoryMiB?: number;
  /**
   * Test seam: polls agent health. Defaults to the real HTTP poller.
   * Lets tests cover failure cleanup without waiting for the full retry budget.
   */
  healthPoller?: typeof pollHealth;
  /** Test seams for remote resolution, download, and cache locations. */
  remoteBundleOptions?: Omit<RemoteBundleOptions, "platform" | "noCache">;
  /** Test seam for the complete remote resolve/download lifecycle. */
  remoteBundleResolver?: typeof resolveAndFetchRemoteBundle;
  /** Where the session folders go (sessionFolders.ts); default `~/.aex`. */
  aexHome?: string;
  /** `--resume`: resume a saved session (an id), or the latest (true). */
  resume?: string | true;
  /** `--new-session`: start a new session without offering a saved one. */
  newSession?: boolean;
  /** Test seam for run-mode resolution (BYO vs platform vs unauthenticated). */
  runModeResolver?: typeof resolveRunMode;
  /** Test seam for opening the run's session on the agent. */
  runSessionOpener?: typeof openRunSession;
  /** Test seam for platform runtime-session minting. */
  runtimeSessionMinter?: typeof mintLocalRuntimeSession;
  /** Test seam for the permission prompt / inline-login terminal. */
  promptIO?: PromptIO;
  /** Test seam for the inline browser login. */
  loginRunner?: typeof runLogin;
  /** Test seam for the keepalive/release lifecycle RPC client. */
  lifecycleClientFactory?: typeof createAuthenticatedAppClient;
  /** Test seam for the MCP approval list/resolve RPC client. */
  approvalClientFactory?: (platformUrl: string) => ApprovalClient;
  /** Test seam for the terminal approval surface (non-TUI path). */
  approvalSurface?: ApprovalSurface;
}

/** The minimal sandbox surface run.ts uses, so a test fake can stand in. */
export interface SandboxLike {
  shell(command: string): Promise<{ stdout(): string; stderr(): string }>;
  /** Copies a host file into the guest before the agent starts. */
  copyFromHost(hostPath: string, guestPath: string): Promise<void>;
  /** Writes bytes to a guest file. */
  write(guestPath: string, data: Uint8Array | string): Promise<void>;
  /** Makes a guest folder and its parents. */
  mkdir(guestPath: string): Promise<void>;
  /** Result is ignored — teardown is best-effort. */
  kill(): Promise<void>;
}

/** Declarative inputs a sandbox factory needs to boot the agent. */
export interface SandboxSpec extends LocalRunResources {
  localRuntimePort?: number;
  name: string;
  image: string;
  /** Absent when the sandbox can choose its native guest. */
  target?: AgentManifest["env"]["target"];
  insecure: boolean;
  /** When to fetch the image from its registry (see resolveImage). */
  pull: ImagePull;
  hostPort: number;
  guestPort: number;
  /**
   * Canonical (symlink-free) host directory holding the staged `.axe`, and the
   * guest directory it is delivered to. Today the bundle is copied in after
   * boot; `run --dev` will bind-mount `bundleHostDir` at `bundleGuestDir`
   * instead, which is why both must stay mount-safe (see BUNDLE_GUEST_DIR).
   */
  bundleHostDir: string;
  bundleGuestDir: string;
  /** Host folders bind-mounted into the guest: the session's STATE_ROOT and
   * FILES_ROOT (sessionFolders.ts). */
  mounts: { hostPath: string; guestPath: string }[];
  env: GuestEnv;
  /** Host-scoped model credential injected outside the untrusted guest. */
  authSecret?: {
    value: string;
    placeholder: string;
    /** Every host the secret substitutes on (platform mode: tokens + rt.v1). */
    allowedHosts: string[];
    /** Exact HTTPS ports microsandbox must intercept for secret substitution. */
    tlsPorts: number[];
  };
  /**
   * Internet off: the host APIs and any session-file storage origin,
   * the only places the guest may reach. Absent means internet on.
   */
  internetOff?: { allowedUrls: string[] };
}

/**
 * Boots the bundle, health-checks it, prints the agent URL, and holds the
 * process open until shutdown (Ctrl+C), tearing the VM down and removing the
 * staged bundle on exit. Throws (after dumping the agrt log) if the agent does
 * not become healthy.
 */
export async function runLocalAgent(opts: RunLocalAgentOptions): Promise<void> {
  const io = opts.promptIO ?? defaultPromptIO();
  try {
    await runLocalAgentWithIO(opts, io);
  } finally {
    // Whatever path the run took (flags-only, inline login, prompt, or an
    // early throw), the prompt's readline must not outlive the run — a
    // dangling readline holds stdin and can stall shutdown.
    io.close();
  }
}

export function checkProjectPath(guestPath: string, previous: string[]) {
  if (guestPath.includes("\0") || posix.resolve("/", guestPath) !== guestPath)
    throw new Error("Expected a normalized absolute guest path");
  const reserved = [
    "/app",
    "/tmp",
    GUEST_BUNDLE_SCRATCH,
    "/bin",
    "/sbin",
    "/etc",
    "/lib",
    "/lib64",
    "/dev",
    "/proc",
    "/sys",
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/lib64",
    GUEST_STATE_ROOT,
    GUEST_FILES_ROOT,
    BUNDLE_GUEST_DIR,
  ];
  const conflicts = [...reserved, ...previous].some(
    (path) =>
      guestPath === "/" ||
      path === guestPath ||
      path.startsWith(`${guestPath}/`) ||
      guestPath.startsWith(`${path}/`),
  );
  if (conflicts)
    throw new Error(
      `Guest mount ${guestPath} overlaps a runtime directory or another mount`,
    );
}

/** Resolve writable project mounts before starting a session or booting the VM. */
export async function resolveProjectMounts(
  opts: Pick<RunLocalAgentOptions, "workspace" | "mounts">,
): Promise<SandboxSpec["mounts"]> {
  const mounts: SandboxSpec["mounts"] = [];
  const specs = [
    ...(opts.workspace ? [`${opts.workspace}:/workspace`] : []),
    ...(opts.mounts ?? []),
  ];
  for (const spec of specs) {
    const split = spec.indexOf(":/");
    if (split <= 0)
      throw new Error(
        "Expected --mount <host-directory>:<absolute-guest-path>",
      );
    const host = spec.slice(0, split);
    const guestPath = posix.resolve("/", spec.slice(split + 1));
    checkProjectPath(
      guestPath,
      mounts.map((mount) => mount.guestPath),
    );
    const hostPath = await realpath(host);
    if (!(await stat(hostPath)).isDirectory())
      throw new Error(`Mount source must be a directory: ${host}`);
    mounts.push({ hostPath, guestPath });
  }
  return mounts;
}

/**
 * Determines whether `aex run` opens the interactive terminal chat:
 * - `--serve` and `--tui` conflict and throw.
 * - `--from-export` always opens the terminal chat (conflicts with `--serve`).
 * - `--tui` forces TUI; `--serve`, `--chat`, and `--web` keep server/web mode.
 * - Otherwise, interactive TTYs default to TUI and non-TTYs stay headless.
 */
export function resolveEffectiveTui(
  opts: {
    tui?: boolean;
    serve?: boolean;
    chat?: boolean;
    web?: boolean;
    fromExport?: string;
  },
  isTTY: boolean,
): boolean {
  if (opts.serve && opts.tui) {
    throw new Error("cannot use --serve and --tui together");
  }
  if (opts.serve && opts.fromExport) {
    throw new Error(
      "cannot use --serve with --from-export (resumed exports open the terminal chat)",
    );
  }
  if (opts.fromExport) return true;
  if (opts.tui) return true;
  if (opts.serve || opts.chat || opts.web) return false;
  return isTTY;
}

/** The run body, with the prompt terminal's lifetime owned by the caller. */
async function runLocalAgentWithIO(
  opts: RunLocalAgentOptions,
  io: PromptIO,
): Promise<void> {
  const spinner = createSpinner();
  const projectMounts = await resolveProjectMounts(opts);
  const exported = await readExportForRun(opts);
  if (exported) await refuseSavedSession(exported.sessionId, opts.aexHome);
  // A resumed chat is shown in the terminal chat, attached to its session.
  const runOpts = exported ? { ...opts, tui: true } : opts;
  // Source runs must finish loading chat code before an agent can edit the checkout.
  if (runOpts.tui && projectMounts.length) await loadChatUi();
  const { mode, apiToken } = await resolveLaunchMode(runOpts, io);
  const selected =
    mode.kind === "local"
      ? await selectProfile(mode.profile, runOpts)
      : undefined;
  const hybrid = selected?.hybrid;
  const platformUrl =
    mode.kind === "platform" ? mode.platformUrl : hybrid?.platformUrl;
  // In platform mode, kick off the connector lookup now so it runs in parallel
  // with remote bundle resolution, staging, and session selection.
  const lifecycleClient = platformUrl
    ? (runOpts.lifecycleClientFactory ?? createAuthenticatedAppClient)(
        platformUrl,
      )
    : undefined;
  const connectorsPromise = lifecycleClient
    ? hybrid?.provides === "models"
      ? Promise.resolve([])
      : loadConnectorsForLaunch(runOpts, lifecycleClient)
    : undefined;
  // Prevent an unhandled rejection if staging or session selection throws
  // before startPlatformSession awaits connectorsPromise.
  connectorsPromise?.catch(() => {});

  spinner.start(
    parseRemoteRef(runOpts.bundleOrDir)
      ? `Resolving ${runOpts.bundleOrDir}…`
      : "Staging bundle…",
  );
  let remote: ResolvedRemoteBundle | undefined;
  let staged: Awaited<ReturnType<typeof stageRunBundle>>["staged"];
  try {
    ({ remote, staged } = await stageRunBundle(runOpts));
  } catch (err) {
    spinner.stop();
    throw err;
  }
  spinner.stop();
  try {
    const copy =
      remote?.sha256 &&
      !opts.sandboxFactory &&
      localGuest(staged.manifest.env.target, false) === "amd64"
        ? await offerPortableCopy(runOpts, staged, remote.sha256, io)
        : undefined;
    if (copy) {
      // A derived copy is always a local agent, including PIC minting and grant selection.
      remote = undefined;
      staged = { ...staged, manifest: copy.manifest };
    }
    const launch = await localGuestOptions(runOpts, staged.manifest);
    if (mode.kind === "byo" && !launch.sandboxFactory)
      warnIfHostLocalApiUrl(mode.apiUrl);
    const agent: RunAgent = copy
      ? {
          name: copy.manifest.name,
          version: copy.manifest.version,
          sha256: copy.sha256,
          source: `local-copy:sha256:${copy.sha256}`,
        }
      : await describeRunAgent(runOpts, staged, remote);
    const runSession: RunSession = exported
      ? {
          sessionId: exported.sessionId,
          events: exported.events,
          resumed: true,
        }
      : await chooseRunSession(
          {
            resume: runOpts.resume,
            newSession: runOpts.newSession,
            yes: runOpts.yes,
            agent: { name: agent.name, sha256: agent.sha256 },
            source: agent.source,
            home: runOpts.aexHome,
          },
          io,
        );
    const release = await lockSession(
      sessionFolders(runSession.sessionId, runOpts.aexHome),
    );
    try {
      const pic = await openRunPic({
        mode,
        selected,
        runOpts: launch,
        platformUrl,
        lifecycleClient,
        connectorsPromise,
        remote,
        staged,
        io,
        exported: !!exported,
        agentId: agent.source,
        conversationId: runSession.sessionId,
      });
      try {
        await bootAndServe(
          launch,
          {
            projectMounts,
            sceneRestriction: runOpts.tui
              ? await sceneMountRestriction(
                  projectMounts.map((m) => m.hostPath),
                  runOpts.sceneRenderer,
                )
              : undefined,
            mode,
            apiToken,
            staged,
            internet:
              pic?.internet ??
              runInternet(staged.manifest, runOpts.internet === true),
            session: pic?.session,
            localRuntimePort: pic?.port,
            approvals: pic?.approvals,
            exported,
            agent,
            runSession,
          },
          spinner,
        );
      } finally {
        spinner.stop();
        await pic?.dispose();
      }
    } finally {
      await release();
    }
  } finally {
    await staged.cleanup();
  }
}

/**
 * Refuses a chat export whose session is saved here already (an export
 * imported before, and maybe continued since): importing it again would
 * replace the newer history and files with the export's.
 */
async function refuseSavedSession(
  sessionId: string,
  home: string | undefined,
): Promise<void> {
  const saved = await readSessionMeta(sessionFolders(sessionId, home));
  if (saved === undefined) return;
  throw new Error(
    `session ${sessionId} is saved here already (last run ${saved.updatedAt}); continue it with \`aex run <agent> --resume ${sessionId}\`, or remove ${sessionFolders(sessionId, home).root} to import the export again`,
  );
}

/**
 * Reads and checks `--from-export` before anything else runs, so a broken
 * export fails before a login, a mint, or a boot. The web chat cannot attach
 * to an existing session yet, so `--chat` and `--web` are refused here.
 */
async function readExportForRun(
  opts: RunLocalAgentOptions,
): Promise<ChatExport | undefined> {
  if (!opts.fromExport) return undefined;
  if (opts.chat || opts.web) {
    throw new Error(
      "--from-export opens the terminal chat (as --tui does) on the resumed session; the web chat (--chat, --web) cannot show a resumed chat yet",
    );
  }
  const exported = await readChatExport(opts.fromExport, {
    maxTarBytes: opts.fromExportMaxBytes,
  });
  console.log(
    `Resuming chat ${exported.sessionId}: ${exported.events.length} events, ` +
      `${exported.state.length} state file(s), ${exported.files.length} session file(s)`,
  );
  if (exported.skippedFiles > 0) {
    console.warn(
      `warning: skipped ${exported.skippedFiles} session file(s) whose path clashes with another file`,
    );
  }
  return exported;
}

/**
 * Resolves the run mode (offering the inline login on a TTY when needed) and
 * the BYO credential that goes with it.
 */
async function resolveLaunchMode(
  opts: RunLocalAgentOptions,
  io: PromptIO,
): Promise<{
  mode: Exclude<RunMode, { kind: "unauthenticated" }>;
  apiToken?: string;
}> {
  const defaultRuntimeProfile =
    opts.runModeResolver ||
    opts.runtimeProfile !== undefined ||
    opts.apiUrl?.trim()
      ? undefined
      : ((await getConfigValue("pic")) ?? undefined);
  const resolved = await (opts.runModeResolver ?? resolveRunMode)({
    apiUrl: opts.apiUrl,
    platform: opts.platform,
    runtimeProfile: opts.runtimeProfile,
    defaultRuntimeProfile,
  });
  const mode: Exclude<RunMode, { kind: "unauthenticated" }> =
    resolved.kind === "unauthenticated"
      ? await offerPicSetup(resolved.platformUrl, opts, io)
      : resolved;
  if (mode.kind !== "byo") {
    return { mode };
  }
  if (opts.modelAlias && opts.modelAlias.length > 0) {
    // A BYO endpoint has no token broker, so nothing can pin or resolve an
    // alias; failing here beats silently ignoring the flag.
    throw new Error(
      "--model-alias needs platform mode or --pic: a BYO --api-url endpoint has no token broker to resolve model aliases",
    );
  }
  return {
    mode,
    apiToken: (opts.apiToken ?? process.env.TOKENS_API_KEY)?.trim(),
  };
}

/**
 * Resolves a remote ref (when the positional is one) and stages the bundle
 * into the temporary staging dir, releasing the disposable download source as
 * soon as the staged copy exists. Every failure path leaves nothing behind.
 */
async function stageRunBundle(opts: RunLocalAgentOptions): Promise<{
  remote?: ResolvedRemoteBundle;
  staged: Awaited<ReturnType<typeof stageBundle>>;
}> {
  const remoteRef = parseRemoteRef(opts.bundleOrDir);
  const remote = remoteRef
    ? await (opts.remoteBundleResolver ?? resolveAndFetchRemoteBundle)(
        remoteRef,
        {
          ...opts.remoteBundleOptions,
          platform: opts.platform,
          noCache: opts.noCache,
        },
      )
    : undefined;
  let staged: Awaited<ReturnType<typeof stageBundle>>;
  try {
    staged = await stageBundle(remote?.bundlePath ?? opts.bundleOrDir, {
      verified: Boolean(remote),
    });
  } catch (error) {
    // Preserve the staging error if disposable-source cleanup also fails.
    await remote?.cleanup().catch(() => {});
    throw error;
  }
  try {
    // stageBundle owns an independent copy, so release a --no-cache source
    // before the potentially long-lived sandbox run.
    await remote?.cleanup();
  } catch (error) {
    // A cleanup failure must not strand the successfully-created staged copy.
    await staged.cleanup().catch(() => {});
    throw error;
  }
  return { remote, staged };
}

/** Only the selected profile decides whether to open an upstream session. */
async function selectProfile(name: string, opts: RunLocalAgentOptions) {
  const config = await (await runtimeConfigStore()).read();
  const custom = config.customProfiles?.find((entry) => entry.name === name);
  if (custom) return { custom };
  const profile = config.profiles.find((entry) => entry.name === name);
  if (!profile) throw new Error(`PIC profile not found: ${name}`);
  const provides = profile.agency;
  if (provides !== "models" && !profile.models)
    throw new Error(
      `No local model provider. Configure one first with aex pic edit ${name}.`,
    );
  if (!provides) return {};
  if (provides === "models" && opts.connector?.length)
    throw new Error(
      "--connector needs Agency context. For local connectors use --mcp.",
    );
  return {
    hybrid: { provides, platformUrl: await resolvePlatformUrl(opts.platform) },
  };
}

/** The single session consumed by sandbox boot, the approval UI and shutdown. */
interface RunPic {
  session: LocalRuntimeSession;
  internet: boolean;
  port?: number;
  approvals(surface: ApprovalSurface): () => void;
  dispose(): Promise<void>;
}

/** Acquire a provider only after the bundle is staged and its Portal session is locked. */
async function openRunPic(input: {
  mode: BootContext["mode"];
  selected?: Awaited<ReturnType<typeof selectProfile>>;
  runOpts: RunLocalAgentOptions;
  platformUrl?: string;
  lifecycleClient?: AppServiceClient;
  connectorsPromise?: Promise<ConnectorRef[]>;
  remote?: ResolvedRemoteBundle;
  staged: BootContext["staged"];
  io: PromptIO;
  exported: boolean;
  agentId: string;
  conversationId: string;
}): Promise<RunPic | undefined> {
  const {
    mode,
    selected,
    runOpts,
    remote,
    staged,
    io,
    agentId,
    conversationId,
  } = input;
  if (mode.kind === "byo") return;
  const { hybrid, custom } = selected ?? {};
  let platformUrl = input.platformUrl;
  let upstream: Promise<PlatformRunSession> | undefined;
  let relay: PicSession | undefined;
  let local: Awaited<ReturnType<typeof startLocalRuntime>> | undefined;
  let closed = false;
  const dispose = async () => {
    if (closed) return;
    closed = true;
    try {
      await local?.dispose();
    } finally {
      const agency = await upstream?.catch(() => undefined);
      try {
        await relay?.dispose();
      } finally {
        await agency?.dispose();
      }
    }
  };
  try {
    if (platformUrl && input.lifecycleClient && input.connectorsPromise) {
      upstream = startPlatformSession(
        runOpts,
        platformUrl,
        input.lifecycleClient,
        input.connectorsPromise,
        remote,
        staged,
        io,
        input.exported || !!runOpts.appleVz || !!hybrid,
        hybrid?.provides,
      );
      await upstream;
    }
    if (mode.kind === "local") {
      const launch = {
        agentId,
        conversationId,
        manifest: staged.manifest,
        internet: runInternet(
          staged.manifest,
          (await upstream)?.internet ?? runOpts.internet === true,
        ),
        interactive: io.isTTY,
        grants: runOpts.grants,
        mcp: runOpts.mcp,
        model: runOpts.model,
        modelAliases: parseModelAliasArgs(runOpts.modelAlias ?? []),
      };
      if (custom) {
        const openProfile: PicLaunch["openProfile"] = async (name, options) => {
          if (name !== AGENCY_PIC)
            throw new Error(
              "Only the built-in agency profile can be opened as an upstream.",
            );
          if (closed || upstream)
            throw new Error(
              "Only one Agency session can be opened per launch.",
            );
          upstream = (async () => {
            platformUrl = await resolvePlatformUrl(runOpts.platform);
            const client = (
              runOpts.lifecycleClientFactory ?? createAuthenticatedAppClient
            )(platformUrl);
            return startPlatformSession(
              runOpts,
              platformUrl,
              client,
              loadConnectorsForLaunch(runOpts, client),
              remote,
              staged,
              io,
              true,
              "custom",
              options?.exceptModels,
            );
          })();
          const { session } = await upstream;
          relay = await connectPic({
            token: session.runtimeToken,
            modelsUrl: session.tokensUrl,
            runtimeUrl: session.runtimeUrl,
            models: session.resolvedModels,
          });
          return relay;
        };
        const implementation = await launchCustomPic(custom, {
          ...launch,
          manifest: structuredClone(launch.manifest),
          runtimeVersion: PIC_VERSION,
          openProfile,
        });
        const agency = await upstream;
        local = await servePicSession(
          implementation,
          conversationId,
          [],
          agency?.session,
        );
      } else {
        const agency = await upstream;
        local = await startLocalRuntime({
          ...launch,
          profile: mode.profile,
          home: runOpts.aexHome,
          upstream:
            hybrid && agency
              ? { ...hybrid, session: agency.session }
              : undefined,
        });
      }
    }
    const agency = await upstream;
    const session = local?.session ?? agency?.session;
    if (!session) throw new Error("The selected PIC did not open a session.");
    if (hybrid || custom) {
      console.log(
        hybrid
          ? `PIC: Agency ${hybrid.provides}, local ${hybrid.provides === "models" ? "context" : "models"}`
          : `PIC: custom profile ${custom?.name}`,
      );
      printCapabilityBanner(session, runOpts.verbose);
    }
    return {
      session,
      port: local?.port,
      dispose,
      internet: runInternet(
        staged.manifest,
        agency?.internet ?? runOpts.internet === true,
      ),
      approvals(surface) {
        if (agency && platformUrl && hybrid?.provides !== "models") {
          const client = (
            runOpts.approvalClientFactory ?? createAuthenticatedAppClient
          )(platformUrl);
          return startApprovalPolling(
            client,
            agency.session.chatSessionId,
            surface,
          );
        }
        return local?.approvals(surface) ?? (() => {});
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** A live platform session and the teardown that must always run. */
interface PlatformRunSession {
  session: LocalRuntimeSession;
  /** The owner turned internet on for a `"none"` agent at launch. */
  internet: boolean;
  /** Stops the keepalive and best-effort releases the runtime session. */
  dispose(): Promise<void>;
}

/**
 * Mints the platform runtime session and starts its lifecycle. The mint
 * happens AFTER staging so the local manifest is in hand for the agent-less
 * descriptor; the permission selection (flags or the interactive preview) happens just before the mint, mirroring the web's
 * preview-then-launch order. The keepalive starts immediately so even a slow
 * boot cannot eat into the sliding expiry unattended, and `dispose` releases
 * the session on every path — including mint-succeeded-but-boot-failed.
 */
async function startPlatformSession(
  opts: RunLocalAgentOptions,
  platformUrl: string,
  lifecycleClient: AppServiceClient,
  connectorsPromise: Promise<ConnectorRef[]>,
  remote: ResolvedRemoteBundle | undefined,
  staged: { manifest: AgentManifest },
  io: PromptIO,
  localFilesOnly: boolean,
  agency?: "models" | "context" | "custom",
  exceptModels: string[] = [],
): Promise<PlatformRunSession> {
  const connectors = await connectorsPromise;
  const request =
    agency === "models"
      ? agencyModelRequest(opts, remote, staged.manifest)
      : await mintRequestForRun(
          agency === "context"
            ? { ...opts, model: undefined, modelAlias: [] }
            : opts,
          remote,
          staged.manifest,
          connectors,
          io,
        );
  // The local model provider owns these requirements. Released manifests
  // remain authoritative server-side, including their required aliases.
  if (agency === "context" && request.target.kind === "local") {
    request.target.modelSlots = [];
    request.target.modelCapabilities = [];
    delete request.target.recommendedModel;
  }
  if (exceptModels.length) {
    if (request.target.kind !== "local")
      throw new Error(
        "Agency validates published manifests. Use a local bundle to delegate aliases.",
      );
    const target = request.target;
    for (const alias of exceptModels) {
      if (!target.modelSlots.some((slot) => slot.alias === alias))
        throw new Error(`Unknown delegated alias: ${alias}`);
      if (alias === "default")
        throw new Error(
          "Keep the default model on Agency or supply the whole broker.",
        );
      if (request.modelOverrides) delete request.modelOverrides[alias];
    }
    target.modelSlots = target.modelSlots.filter(
      (slot) => !exceptModels.includes(slot.alias),
    );
  }
  if (localFilesOnly) request.localFilesOnly = true;
  const session = await (opts.runtimeSessionMinter ?? mintLocalRuntimeSession)(
    platformUrl,
    request,
  );
  if (localFilesOnly && !session.localFilesOnly) {
    // An older platform ignores the request and would give the run a files
    // scope, which restores over the export and saves it over the user's
    // files. Fail closed.
    await releaseRuntimeSession(lifecycleClient, session.chatSessionId);
    throw new Error(
      opts.appleVz
        ? "Apple VM requires an Agency session with local files only. Upgrade the platform or use --api-url."
        : agency
          ? "Hybrid PIC requires an Agency session with local files only. Upgrade the platform."
          : `${platformUrl} cannot run an exported chat without its files scope; upgrade the platform, or use --api-url`,
    );
  }
  const stopKeepalive = startRuntimeKeepalive(
    lifecycleClient,
    session.chatSessionId,
  );
  if (!agency) {
    printCapabilityBanner(session, opts.verbose);
    noteHostLocalPlatformUrl(session.tokensUrl);
  }
  return {
    session,
    internet: request.internet === true,
    async dispose() {
      stopKeepalive();
      await releaseRuntimeSession(lifecycleClient, session.chatSessionId);
    },
  };
}

/** The agent a run serves, as the session's `session.json` records it. */
interface RunAgent {
  name: string;
  version: string;
  /** SHA-256 of the staged agent file. */
  sha256: string;
  /** An absolute path for a local agent; `agency://agents/<id>` for a
   * published one, or the content hash for a temporary local copy. */
  source: string;
}

/** Describes the staged agent for the run's session. */
async function describeRunAgent(
  opts: RunLocalAgentOptions,
  staged: Awaited<ReturnType<typeof stageBundle>>,
  remote: ResolvedRemoteBundle | undefined,
): Promise<RunAgent> {
  const sha256 =
    remote?.sha256 ??
    (await hashFile(join(staged.hostDir, staged.fileName))).sha256;
  return {
    name: staged.manifest.name,
    version: staged.manifest.version,
    sha256,
    source: remote
      ? `agency://agents/${remote.agentId}`
      : await realpath(opts.bundleOrDir),
  };
}

/** Everything bootAndServe needs beyond the CLI options. */
interface BootContext {
  approvals?: RunPic["approvals"];
  localRuntimePort?: number;
  sceneRestriction?: string;
  projectMounts: SandboxSpec["mounts"];
  mode: Exclude<RunMode, { kind: "unauthenticated" }>;
  apiToken?: string;
  staged: Awaited<ReturnType<typeof stageBundle>>;
  /** Whether the guest has internet: the manifest's `network`, or the
   * owner's launch choice for a `"none"` agent. */
  internet: boolean;
  session?: LocalRuntimeSession;
  /** The chat export to resume, when `--from-export` was given. */
  exported?: ChatExport;
  /** The agent the run serves, for the session's `session.json`. */
  agent: RunAgent;
  /** The one Portal session the run serves. */
  runSession: RunSession;
  /** This run's Portal bearer, set by bootAndServe once it is minted. */
  agentBearer?: string;
}

/**
 * Boots the sandbox, copies in the staged bundle, and serves it until shutdown,
 * always tearing the VM down on the way out.
 */
async function bootAndServe(
  opts: RunLocalAgentOptions,
  ctx: BootContext,
  spinner: Spinner,
): Promise<void> {
  const rawImage =
    opts.image ??
    (await (opts.imageResolver ?? resolveConfiguredImage)()) ??
    DEFAULT_AGRT_IMAGE;
  if (!opts.sandboxFactory) {
    await checkKvm();
    await ensureImageReady(rawImage);
  }
  const { image, insecure, pull } = resolveImage(rawImage, {
    pull: opts.pull,
  });
  const { target, resources: minimums } = ctx.staged.manifest.env;
  const resources = localRunResources(minimums);
  const hostPort = opts.port ?? (await pickFreePort());
  const agentBearer = newRunBearer();
  const env: GuestEnv = {
    ...buildGuestEnvForMode(ctx.mode, ctx.session, opts, Boolean(ctx.apiToken)),
    // The listener's bearer travels in the guest env, like the bundle URL.
    [AGENT_BEARER_ENV]: agentBearer,
    [LEGACY_AGENT_BEARER_ENV]: agentBearer,
    // Hand agrt the bundle URL via the environment, not via the shell command
    // string, so the (validated) bundle file name is never interpolated into
    // a command.
    [BUNDLE_URL_ENV]: guestBundleUrl(ctx.staged.fileName),
  };

  const project = ctx.projectMounts[0];
  if (project) env.AEX_PROJECT_DIR = project.guestPath;
  const internetOff = ctx.internet
    ? undefined
    : { allowedUrls: runtimeUrls(ctx, env) };

  // The session's folders live on this computer under the session's own id
  // (sessionFolders.ts), so its files and log outlive the sandbox.
  const folders = sessionFolders(ctx.runSession.sessionId, opts.aexHome);
  await makeSessionFolders(folders);
  const meta: Omit<SessionMeta, "createdAt" | "updatedAt"> = {
    sessionId: ctx.runSession.sessionId,
    agent: {
      name: ctx.agent.name,
      version: ctx.agent.version,
      sha256: ctx.agent.sha256,
    },
    source: ctx.agent.source,
  };
  if (ctx.runSession.agentSessionId !== undefined)
    meta.agentSessionId = ctx.runSession.agentSessionId;
  await writeSessionMeta(folders, meta);
  if (opts.verbose || !opts.tui) {
    console.log(
      `${ctx.runSession.resumed ? "Resuming" : "New"} session ${ctx.runSession.sessionId}: ${folders.root}`,
    );
    const disk =
      resources.diskMiB === undefined ? "" : `, ${resources.diskMiB} MiB disk`;
    console.log(
      `Booting ${image} (${resources.vcpus} vCPU, ${resources.memoryMiB} MiB${disk}, port ${hostPort})…`,
    );
    console.log(internetLine(internetOff));
  }

  spinner.start(
    pull === "always" ? `Pulling ${image}…` : `Booting ${ctx.agent.name}…`,
  );
  const sandbox = await bootSandbox(
    opts,
    {
      name: `aex-run-${newEphemeralId()}`,
      image,
      target,
      insecure,
      pull,
      hostPort,
      guestPort: ANGIE_GUEST_PORT,
      ...resources,
      bundleHostDir: ctx.staged.hostDir,
      bundleGuestDir: BUNDLE_GUEST_DIR,
      mounts: [
        ...ctx.projectMounts,
        // microsandbox refuses a bind path that crosses a symlink, and
        // AEX_HOME or ~/.aex may.
        {
          hostPath: await realpath(folders.stateRoot),
          guestPath: env.STATE_ROOT,
        },
        {
          hostPath: await realpath(folders.filesRoot),
          guestPath: env.FILES_ROOT,
        },
      ],
      env,
      authSecret: runAuthSecret(ctx),
      localRuntimePort: ctx.localRuntimePort,
      internetOff,
    },
    (status) => spinner.update(status),
  );
  let bgRefresh: ReturnType<typeof refreshImageInBackground> | undefined;
  if (!insecure && !image.includes("@sha256:")) {
    if (pull === "always") {
      void recordImageCheck(image).catch(() => {});
    } else if (!opts.sandboxFactory || opts.imageRefresher) {
      bgRefresh = (opts.imageRefresher ?? refreshImageInBackground)(image);
    }
  }
  try {
    if (target) {
      spinner.update(`Checking guest for ${target}…`);
      await checkGuestTarget(sandbox, target);
    }
    spinner.update(`Starting ${ctx.agent.name}…`);
    // Every substrate provisions the two agent folders it names in the
    // environment (axe/specs/agent-process.md, "The agent folders"). Here they are
    // the session's host folders, mounted at boot, so they exist already.
    await sandbox.shell(
      `mkdir -p ${BUNDLE_GUEST_DIR} ${env.STATE_ROOT} ${env.FILES_ROOT} ${GUEST_BUNDLE_SCRATCH}`,
    );
    // A resumed chat's files go in before agrt starts. The run has no files
    // scope, so agrt restores nothing over them.
    if (ctx.exported) {
      await writeExportIntoGuest(sandbox, ctx.exported, {
        stateRoot: env.STATE_ROOT,
        filesRoot: env.FILES_ROOT,
      });
    }
    await sandbox.copyFromHost(
      join(ctx.staged.hostDir, ctx.staged.fileName),
      join(BUNDLE_GUEST_DIR, ctx.staged.fileName),
    );
    await startAgrt(sandbox);
    await serveUntilShutdown(
      opts,
      { ...ctx, agentBearer },
      sandbox,
      `http://${PUBLISH_BIND_ADDRESS}:${hostPort}`,
      folders,
      spinner,
    );
  } finally {
    spinner.stop();
    bgRefresh?.stop();
    await sandbox.kill().catch(() => undefined);
  }
}

/**
 * Check the actual VM, including custom images. The local microsandbox SDK
 * selects a native image and has no guest architecture switch.
 */
async function checkGuestTarget(
  sandbox: SandboxLike,
  target: "linux/amd64-glibc",
): Promise<void> {
  const requirement = `agent.json env.target "${target}" requires Linux x86_64 with glibc 2.36 or newer.`;
  let report: string;
  try {
    const result = await sandbox.shell("uname -sm; getconf GNU_LIBC_VERSION");
    report = result.stdout().trim();
  } catch (cause) {
    throw new Error(
      `${requirement} Could not check the guest with uname and getconf.`,
      { cause },
    );
  }
  const [system, libc] = report.split("\n");
  if (system !== "Linux x86_64") {
    const found =
      system && /^[\w.-]+ [\w.-]+$/.test(system)
        ? system
        : "an unknown OS or CPU";
    throw new Error(
      `${requirement} The sandbox reported ${found}. Use aex apple-vm install on Apple silicon or run this agent on an x86-64 machine.`,
    );
  }
  const version = /^glibc (\d+)\.(\d+)(?:\.\d+)?$/.exec(libc ?? "");
  if (!version)
    throw new Error(
      `${requirement} Could not verify glibc with getconf GNU_LIBC_VERSION. Choose a compatible --image.`,
    );
  const major = Number(version[1]);
  if (major < 2 || (major === 2 && Number(version[2]) < 36)) {
    throw new Error(
      `${requirement} The guest has ${version[0]}. Choose a newer --image.`,
    );
  }
}

/**
 * Starts approval polling for a platform run, choosing the surface for the
 * serve mode: the terminal prompt in banner mode, a push feed for the chat
 * TUI. Every platform run polls: besides confirmation-gated connector calls,
 * payments and mid-run grant requests (the agent asking for a capability the
 * launch left unchecked) can appear in any session. Returns undefined when
 * the run is not a platform run. Both surfaces show
 * the same pending set as the web app; the first decision wins server-side.
 *
 * Banner mode with no TTY (a backgrounded or scripted run) cannot ask, so the
 * terminal surface is given this run's web deep link to print and open — the
 * chat page is the only surface that polls approvals, and it needs the session
 * id to find them.
 */
function startRunApprovals(
  opts: RunLocalAgentOptions,
  ctx: BootContext,
  agentUrl: string,
): { feed?: ApprovalFeed; stop: () => void } | undefined {
  if (!ctx.approvals) return;
  if (opts.tui) {
    const { surface, feed } = createApprovalFeed();
    return { feed, stop: ctx.approvals(surface) };
  }
  const surface =
    opts.approvalSurface ??
    (ctx.mode.kind === "platform" && ctx.session
      ? createTerminalApprovalSurface(undefined, {
          approvalUrl: buildWebChatUrl(
            agentUrl,
            ctx.session.chatSessionId,
            approvalWebOrigin(ctx.mode.platformUrl),
            ctx.agentBearer,
          ),
          openUrl: opts.openWebUrl ?? openUrlInBrowser,
        })
      : createTerminalApprovalSurface());
  return { stop: ctx.approvals(surface) };
}

/**
 * Picks the host-scoped sandbox secret for the run: the platform runtime
 * token in platform mode, the BYO model token when one was configured, or
 * none (no-auth local endpoints).
 */
function runAuthSecret(ctx: BootContext): SandboxSpec["authSecret"] {
  if (ctx.session) {
    return platformRuntimeSecret(
      ctx.session.tokensUrl,
      ctx.session.runtimeUrl,
      ctx.session.runtimeToken,
    );
  }
  if (ctx.mode.kind === "byo" && ctx.apiToken) {
    return modelApiSecret(ctx.mode.apiUrl, ctx.apiToken);
  }
  return undefined;
}

/**
 * Waits for the booted agent to become healthy, then serves it until the
 * user is done: the chat TUI when requested, else the ready banner + a
 * signal wait, optionally opening the Agency web chat.
 */
async function serveUntilShutdown(
  opts: RunLocalAgentOptions,
  ctx: BootContext,
  sandbox: SandboxLike,
  url: string,
  folders: SessionFolders,
  spinner: Spinner,
): Promise<void> {
  const stopTail = opts.tui ? () => {} : tailAgentLog(sandbox);
  const approvals = startRunApprovals(opts, ctx, url);
  let opened: OpenRunSession | undefined;
  try {
    await waitForHealthy(sandbox, url, opts.healthPoller);
    spinner.stop();
    opts.onReady?.(url);
    // The run's session exists on the agent before any client sees the
    // agent: under aex's id, or under the agent's own, which the session
    // folder then records.
    opened = await (opts.runSessionOpener ?? openRunSession)(
      url,
      ctx.runSession,
      folders,
      ctx.agentBearer,
    );
    const sessionId = opened.sessionId;
    if (sessionId !== ctx.runSession.sessionId) {
      await recordAgentSessionId(folders, sessionId);
      console.log(`The agent named the session ${sessionId}`);
    }
    const webUrl =
      opts.chat || opts.web
        ? await openWebChatPage(
            url,
            opts,
            ctx.mode.kind === "platform"
              ? ctx.session?.chatSessionId
              : undefined,
            await webChatOrigin(ctx.mode, opts.platform),
            ctx.agentBearer,
            sessionId,
          )
        : undefined;
    if (opts.tui) {
      stopTail();
      // The terminal chat attaches to the run's session, showing its
      // history when it has one.
      const chat: ChatCommandOptions = {
        url,
        sceneRestriction: ctx.sceneRestriction,
        workspaceFiles: async () => {
          const result = await sandbox.shell(
            `cd "${ctx.projectMounts.length ? "$AEX_PROJECT_DIR" : GUEST_BUNDLE_ROOT}" && find . -type d '(' -name .git -o -name node_modules ')' -prune -o -type f -print0`,
          );
          const output = result.stdout();
          if (!output && result.stderr().trim())
            throw new Error(result.stderr().trim());
          return output
            .split("\0")
            .filter(Boolean)
            .map((path) => path.slice(2));
        },
        bearerToken: ctx.agentBearer,
        approvals: approvals?.feed,
        modelControl: buildModelControl(ctx, opts),
        resume: {
          sessionId,
          events: ctx.runSession.events,
        },
      };
      if (opts.sceneRenderer) chat.sceneRenderer = opts.sceneRenderer;
      await (opts.chatRunner ?? runChat)(chat);
    } else {
      printReadyBanner(url, webUrl, Boolean(ctx.agentBearer));
      await (opts.waitForShutdown ?? waitForSignal)();
    }
  } finally {
    await opened?.close();
    approvals?.stop();
    stopTail();
  }
}

/**
 * Wires the TUI's active model display and `/model` switcher. Platform mode
 * queries `ListAvailableModels` and switches via `SwitchChatModel`; BYO mode
 * reports the configured model and asks the user to restart with `--model`.
 */
function buildModelControl(
  ctx: BootContext,
  opts: Pick<RunLocalAgentOptions, "model">,
): ChatModelControl {
  if (ctx.mode.kind === "byo") {
    const initialModel = (
      opts.model ??
      process.env.TOKENS_MODEL ??
      DEFAULT_MODEL
    ).trim();
    return { initialModel };
  }
  const session = ctx.session;
  if (!session) return {};
  if (ctx.mode.kind === "local") return { initialModel: session.model };
  const client = createAuthenticatedAppClient(ctx.mode.platformUrl);
  let currentModel = session.model;
  return {
    initialModel: currentModel,
    list: async () => {
      try {
        const res = await client.listAvailableModels({
          chatSessionId: session.chatSessionId,
          alias: "default",
        });
        return res.models;
      } catch (error) {
        if (error instanceof PlatformError && error.code === Code.NotFound) {
          const res = await client.listAvailableModels({ type: "llm" });
          return res.models;
        }
        throw error;
      }
    },
    switch: async (target) => {
      const automatic = target.toLowerCase() === "auto";
      try {
        const res = await client.switchChatModel({
          chatSessionId: session.chatSessionId,
          alias: "default",
          expectedModel: currentModel,
          mode: automatic ? ModelPinMode.AUTOMATIC : ModelPinMode.MANUAL,
          model: automatic ? undefined : target,
        });
        currentModel = res.model;
        return res.model;
      } catch (error) {
        if (error instanceof PlatformError && error.code === Code.NotFound) {
          throw new Error(
            "live model switching requires a published agent; restart with --model <id> for a local folder",
          );
        }
        throw error;
      }
    },
  };
}

/** The network builder microsandbox hands to `SandboxBuilder.network`. */
export type SandboxNetwork = Parameters<
  Parameters<ReturnType<typeof Sandbox.builder>["network"]>[0]
>[0];

/**
 * Configures the sandbox network in the one `network` call the builder
 * allows (the SDK replaces network config wholesale on each invocation): the
 * published Portal port, the egress policy, TLS interception, and the
 * host-scoped secret. The real model token is registered as a network secret
 * and never enters the guest environment.
 */
export function configureSandboxNetwork(
  network: SandboxNetwork,
  spec: Pick<
    SandboxSpec,
    "hostPort" | "guestPort" | "authSecret" | "internetOff" | "localRuntimePort"
  >,
): SandboxNetwork {
  // Loopback only, named here rather than left to the SDK default, so
  // the port is not reachable from other machines. Other local accounts
  // can still reach loopback; the per-run bearer (AGENT_BEARER_ENV)
  // keeps them out.
  network.portBind(PUBLISH_BIND_ADDRESS, spec.hostPort, spec.guestPort);
  const authSecret = spec.authSecret;
  // Internet off: deny by default, and allow only the host's own APIs.
  // With internet on, microsandbox's default policy applies (the public
  // internet, not this machine or its network).
  const egress = spec.internetOff
    ? internetOffPolicy(spec.internetOff.allowedUrls)
    : undefined;
  if (spec.localRuntimePort) {
    network.policy(
      localRuntimeNetworkPolicy(spec.localRuntimePort, !spec.internetOff),
    );
  } else if (egress) network.policy(egress.policy);
  // One TLS call: an allowed https host is matched by name only when its
  // port is intercepted, and the secret needs its own ports.
  const tlsPorts = [
    ...new Set([...(authSecret?.tlsPorts ?? []), ...(egress?.tlsPorts ?? [])]),
  ];
  if (tlsPorts.length > 0) {
    network.tls((tls) => tls.interceptedPorts(tlsPorts));
  }
  if (authSecret) {
    // One secret scoped to every allowed host: in platform mode the token
    // must substitute on both the tokens-broker host and the rt.v1 host.
    network.secret((secret) => {
      const scoped = secret
        .env("AGRT_AUTH_TOKEN")
        .value(authSecret.value)
        .placeholder(authSecret.placeholder);
      if (spec.localRuntimePort) {
        // This listener is on the host-only HTTP route. Remote services retain TLS identity checks.
        scoped
          .requireTlsIdentity(false)
          .substituteInHeaderFields(["authorization"]);
      }
      return authSecret.allowedHosts.reduce(
        (builder, host) =>
          builder.allow(
            spec.localRuntimePort ? new URL(`http://${host}`).hostname : host,
          ),
        scoped,
      );
    });
  }
  return network;
}

/**
 * Builds the microsandbox sandbox from a spec, or delegates to a test factory.
 * Mirrors the backend's builder chain: generic agrt image, the guest's size
 * from the manifest (see localResources.ts), the guest port published, and
 * the staged bundle copied in after boot. A memory minimum larger than this
 * machine can give fails here, before the image is pulled or the VM starts.
 */
async function bootSandbox(
  opts: RunLocalAgentOptions,
  spec: SandboxSpec,
  onProgress?: (status: string) => void,
): Promise<SandboxLike> {
  const memoryProblem = unsupportedLocalMemory(
    spec.memoryMiB,
    opts.availableMemoryMiB,
  );
  if (memoryProblem) throw new Error(memoryProblem);
  if (opts.sandboxFactory) {
    return opts.sandboxFactory(spec);
  }

  // Lazy-load the native-backed SDK only when really booting a VM (see the
  // import note at the top of this file). The SDK's native NAPI addon cannot
  // be loaded from a `bun build --compile` standalone binary (the addon is
  // dlopen'd from disk via a relative path that doesn't exist in the bunfs
  // virtual filesystem), so surface an actionable error instead of a cryptic
  // "Cannot find module '../../native/index.cjs'". `aex run` is a dev command
  // (it also needs a local microsandbox daemon), so running from source is the
  // expected path.
  let Sandbox: typeof import("microsandbox")["Sandbox"];
  try {
    ({ Sandbox } = await import("microsandbox"));
  } catch (err) {
    throw new Error(
      "could not load the microsandbox native SDK.\n" +
        "  `aex run` is not supported from the compiled standalone binary; " +
        "run it from source instead:\n" +
        "      bun run start run <bundle-or-dir>\n" +
        `  (underlying error: ${cliErrorMessage(err)})`,
    );
  }

  const create = (name: string, pull: ImagePull) => {
    const builder = Sandbox.builder(name)
      .image(spec.image)
      .cpus(spec.vcpus)
      .memory(spec.memoryMiB)
      // One network call owns every setting: the SDK replaces network config
      // wholesale on each invocation. The real model token is registered as a
      // host-scoped network secret and never enters the guest environment.
      .network((network) => configureSandboxNetwork(network, spec))
      .envs({ ...spec.env });
    if (spec.diskMiB !== undefined) builder.rootDisk(spec.diskMiB);
    for (const mount of spec.mounts) {
      builder.volume(mount.guestPath, (volume) => volume.bind(mount.hostPath));
    }

    // Local registries are served over plain HTTP, so TLS verification is
    // waived for them.
    if (spec.insecure) builder.registry((r) => r.insecure());
    builder.pullPolicy(pull);
    if (!onProgress) {
      return builder.create();
    }
    return createWithLiveProgress(builder, onProgress);
  };

  let sandbox: Awaited<ReturnType<typeof create>>;
  try {
    sandbox = await create(spec.name, spec.pull);
  } catch (err) {
    const message = cliErrorMessage(err);
    if (isMicrosandboxDbCorruption(message)) {
      const { dbDir, backupPath } = await backupAndResetMicrosandboxDb();
      console.warn(
        `Microsandbox database in ${dbDir} was corrupted; moved it to ${backupPath ?? "backup"} and retrying.\n` +
          `  (underlying error: ${message})`,
      );
      sandbox = await create(`${spec.name}-recovered`, spec.pull);
    } else if (isMicrosandboxSchemaMismatch(message)) {
      const msbHome =
        process.env.MSB_HOME?.trim() || join(homedir(), ".microsandbox");
      throw new Error(
        `microsandbox database in ${join(msbHome, "db")} uses a different schema version.\n` +
          "  Upgrade `aex` (or the microsandbox CLI) so both use the same version, or\n" +
          "  set MSB_HOME to a separate directory for `aex run`.\n" +
          `  (underlying error: ${message})`,
      );
    } else if (spec.pull === "always" && !spec.insecure) {
      // Offline, or when the registry is down, boot the copy already cached instead.
      console.warn(
        `Could not check ${spec.image} for updates; using the cached copy.\n` +
          `  (underlying error: ${message})`,
      );
      sandbox = await create(`${spec.name}-cached`, "if-missing");
    } else {
      throw err;
    }
  }
  return {
    shell: (command) => sandbox.shell(command),
    copyFromHost: (hostPath, guestPath) =>
      sandbox.fs().copyFromHost(hostPath, guestPath),
    write: (guestPath, data) => sandbox.fs().write(guestPath, data),
    mkdir: (guestPath) => sandbox.fs().mkdir(guestPath),
    kill: () => sandbox.kill(),
  };
}

/**
 * Creates a sandbox using microsandbox's pull-progress stream so first-run
 * downloads and `--pull` runs display live layer/byte progress on the spinner.
 */
async function createWithLiveProgress<T>(
  builder: {
    createWithPullProgress(): Promise<{
      readonly progress: AsyncIterable<{
        readonly kind: string;
        readonly layerCount?: number;
        readonly layerIndex?: number;
        readonly downloadedBytes?: number;
        readonly totalBytes?: number;
        readonly completedBytes?: number;
        readonly totalDownloadBytes?: number;
      }>;
      awaitSandbox(): Promise<T>;
    }>;
  },
  onProgress: (status: string) => void,
): Promise<T> {
  const pending = await builder.createWithPullProgress();
  let totalLayers = 0;
  let totalDownloadBytes = 0;
  const doneLayers = new Set<number>();

  const drain = (async () => {
    try {
      for await (const ev of pending.progress) {
        if (ev.layerCount && ev.layerCount > 0) totalLayers = ev.layerCount;
        if (ev.totalDownloadBytes && ev.totalDownloadBytes > 0) {
          totalDownloadBytes = ev.totalDownloadBytes;
        }
        if (ev.layerIndex !== undefined && ev.kind.includes("complete")) {
          doneLayers.add(ev.layerIndex);
        }
        if (
          ev.completedBytes !== undefined &&
          totalDownloadBytes > 0 &&
          ev.completedBytes > 0
        ) {
          const pct = Math.min(
            100,
            Math.round((ev.completedBytes / totalDownloadBytes) * 100),
          );
          const layers =
            totalLayers > 0 ? `${doneLayers.size}/${totalLayers} layers, ` : "";
          onProgress(
            `Pulling runtime image (${layers}${formatBytes(ev.completedBytes)}/${formatBytes(totalDownloadBytes)}, ${pct}%)…`,
          );
        } else if (
          ev.downloadedBytes !== undefined &&
          ev.totalBytes &&
          ev.totalBytes > 0
        ) {
          const pct = Math.min(
            100,
            Math.round((ev.downloadedBytes / ev.totalBytes) * 100),
          );
          const layer =
            ev.layerIndex !== undefined && totalLayers > 0
              ? `layer ${ev.layerIndex + 1}/${totalLayers}, `
              : "";
          onProgress(`Pulling runtime image (${layer}${pct}%)…`);
        } else if (totalLayers > 0 && doneLayers.size > 0) {
          onProgress(
            `Preparing runtime image (${doneLayers.size}/${totalLayers} layers)…`,
          );
        }
      }
    } catch {
      // Progress stream errors are surfaced by awaitSandbox().
    }
  })();

  try {
    return await pending.awaitSandbox();
  } finally {
    await drain;
  }
}

/**
 * Starts agrt in the background. Both sandbox.exec and sandbox.shell block until
 * the command exits, which would deadlock because agrt execs the long-running
 * agent; redirecting stdio and backgrounding makes the shell return after
 * launch. agrt reads the copied bundle via the `file://` URL in $BUNDLE_URL
 * (set in the guest env) — no untrusted value is interpolated into the command;
 * the only interpolated tokens are fixed constants. No --downloadFolder here:
 * the flag would make agrt ignore the BUNDLE_ROOT env var,
 * breaking the hosted env contract.
 */
async function startAgrt(sandbox: SandboxLike): Promise<void> {
  await sandbox.shell(
    // Agents also invoke the guest binary by name to publish their scene assets.
    `TMPDIR=${GUEST_BUNDLE_SCRATCH} PATH="$PATH:/app" nohup ${AGRT_GUEST_PATH} ${BUNDLE_URL_REF} > ${AGRT_LOG_PATH} 2>&1 < /dev/null &`,
  );
}

/**
 * Builds the Agency web chat URL that previews a running Portal server.
 * The route is the current chat page route; `remoteUrl` carries the agent URL.
 * A platform run also passes its backend `chatSessionId` so the web page can
 * poll and resolve this run's MCP approvals (the id is not a secret — the
 * approvals list is owner-scoped server-side). `origin` defaults to the
 * production platform's web app. The run's `agentBearer` rides in the URL
 * fragment (`#agentBearer=`), which a browser never sends to any server, so
 * only the page's own script can read it.
 */
export function buildWebChatUrl(
  remoteUrl: string,
  chatSessionId?: string,
  origin: string = DEFAULT_PLATFORM_URL,
  agentBearer?: string,
  sessionId?: string,
): string {
  const webUrl = new URL(origin);
  webUrl.searchParams.set("remoteUrl", remoteUrl);
  if (chatSessionId) {
    webUrl.searchParams.set("chatSessionId", chatSessionId);
  }
  // The run's Portal session, for the page to attach to instead of
  // creating one of its own.
  if (sessionId) {
    webUrl.searchParams.set("sessionId", sessionId);
  }
  if (agentBearer) {
    webUrl.hash = new URLSearchParams({ agentBearer }).toString();
  }
  return webUrl.toString();
}

/**
 * The web origin that can resolve this run's MCP approvals. The platform serves
 * its own web app (the same origin `publish` links agent pages on), so that is
 * the answer everywhere except local development, where the backend runs on
 * :3000 and the web dev server on :5173.
 */
export function approvalWebOrigin(platformUrl: string): string {
  return isHostLocalUrl(platformUrl) ? LOCAL_WEB_CHAT_URL : platformUrl;
}

/** Test seams for {@link webChatOrigin}. */
export interface WebChatOriginResolvers {
  platformResolver?: typeof resolvePlatformUrl;
  chatResolver?: typeof resolveConfiguredChatUrl;
}

/**
 * The web chat page `--chat` opens: `$AEX_CHAT_URL` or the `aex config` `chat`
 * key when set, else the platform's own web app. A BYO run has no platform
 * session, so it resolves one the usual way (`--platform`,
 * `$AEX_PLATFORM_URL`, config, then https://app.agency).
 */
export async function webChatOrigin(
  mode: RunMode,
  platform?: string,
  resolvers: WebChatOriginResolvers = {},
): Promise<string> {
  const configured = await (
    resolvers.chatResolver ?? resolveConfiguredChatUrl
  )();
  if (configured) {
    return configured;
  }
  return approvalWebOrigin(
    mode.kind === "byo" || mode.kind === "local"
      ? await (resolvers.platformResolver ?? resolvePlatformUrl)(platform)
      : mode.platformUrl,
  );
}

/**
 * Opens the Agency web chat for a running agent. Browser-open failures are
 * reported as warnings so the already-booted local agent stays alive.
 */
export async function openWebChatPage(
  agentUrl: string,
  opts: Pick<RunLocalAgentOptions, "openWebUrl">,
  chatSessionId?: string,
  origin?: string,
  agentBearer?: string,
  sessionId?: string,
): Promise<string> {
  const webUrl = buildWebChatUrl(
    agentUrl,
    chatSessionId,
    origin,
    agentBearer,
    sessionId,
  );
  try {
    await (opts.openWebUrl ?? openUrlInBrowser)(webUrl);
    // The whole URL, run bearer included: it is this run's own token, in the
    // user's own terminal, and the link is useless without it.
    console.log(`Opened Agency web chat: ${webUrl}`);
  } catch (err) {
    console.warn(
      `Could not open Agency web chat automatically: ${cliErrorMessage(err)}`,
    );
    console.warn(`  web: ${webUrl}`);
  }
  return webUrl;
}

/**
 * Opens a URL with the host OS default browser command.
 *
 * Known risk, accepted: the URL is a spawn argument, so for the length of the
 * spawn another local user can read it in the process list, and it can carry
 * the run's `#agentBearer` token. The token only opens this run's loopback
 * port and dies with the run, so the exposure is small.
 */
async function openUrlInBrowser(url: string): Promise<void> {
  const [file, ...args] = browserOpenCommand(url);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${file} exited with status ${code ?? signal}`));
    });
  });
}

/**
 * Returns the platform-specific command used to hand a URL to the default
 * browser.
 */
export function browserOpenCommand(url: string): [string, ...string[]] {
  if (process.platform === "darwin") {
    return ["open", url];
  }
  if (process.platform === "win32") {
    return ["cmd", "/c", "start", "", url];
  }
  return ["xdg-open", url];
}

/**
 * Two-phase health wait, mirroring the backend deploy(): poll a short grace
 * window first, and if the agent is not up dump the agrt log so a startup crash
 * is visible, then poll the remainder. Throws (after a final log dump) if the
 * agent never serves a valid Portal card. Teardown (kill + cleanup) is the
 * caller's job.
 */
export async function waitForHealthy(
  sandbox: SandboxLike,
  url: string,
  healthPoller: typeof pollHealth = pollHealth,
): Promise<void> {
  let healthy = await healthPoller(url, {
    maxAttempts: HEALTH_GRACE_ATTEMPTS,
    delayMs: HEALTH_DELAY_MS,
  });

  if (!healthy) {
    await dumpAgentLog(sandbox, `Agent not healthy yet (${url}); log so far:`);
    healthy = await healthPoller(url, {
      maxAttempts: HEALTH_MAX_ATTEMPTS - HEALTH_GRACE_ATTEMPTS,
      delayMs: HEALTH_DELAY_MS,
    });
  }

  if (!healthy) {
    await dumpAgentLog(sandbox, "Agent failed to come up; agrt log:");
    throw new Error(`agent Portal card did not respond at ${url}`);
  }
}

/**
 * Prints the agrt log from the guest as a diagnostic, best-effort, with
 * terminal control sequences escaped (the log is guest-controlled text).
 * Takes only the `shell` capability, so diagnostics stay callable with a
 * minimal fake.
 */
export async function dumpAgentLog(
  sandbox: Pick<SandboxLike, "shell">,
  header: string,
): Promise<void> {
  const log = await sandbox
    .shell(`tail -c ${LOG_BYTES} ${AGRT_LOG_PATH} 2>/dev/null || true`)
    .catch(() => null);
  const body = log?.stdout()?.trim();
  console.warn(
    `\n${header}\n${body && body.length > 0 ? terminalSafeLog(body) : "(no output)"}\n`,
  );
}

/**
 * Periodically prints newly-appended bytes of the agrt log to the developer's
 * terminal so they see Angie startup and per-turn output, with terminal
 * control sequences escaped (the log is guest-controlled text). Best-effort and
 * cancelable; gated off in the TUI path (which owns the alternate screen).
 * Returns a `stop` function that halts the loop.
 */
// fallow-ignore-next-line unused-export
export function tailAgentLog(sandbox: SandboxLike): () => void {
  let stopped = false;
  let offset = 1; // `tail -c +N` is 1-indexed (byte 1 = start of file).

  const decoder = new TextDecoder();
  // Keep the cursor in raw bytes. A read can end inside a UTF-8 character.
  const loop = async () => {
    while (!stopped) {
      const encoded = await sandbox
        .shell(
          `tail -c +${offset} ${AGRT_LOG_PATH} 2>/dev/null | head -c ${LOG_BYTES} | base64 -w0`,
        )
        .then((r) => r.stdout())
        .catch(() => "");
      if (stopped) return;
      const chunk = Buffer.from(encoded, "base64").subarray(0, LOG_BYTES);
      if (chunk.length) {
        process.stdout.write(
          terminalSafeLog(decoder.decode(chunk, { stream: true })),
        );
        offset += chunk.length;
      }
      await sleep(chunk.length === LOG_BYTES ? 0 : 500);
    }
  };
  void loop();

  return () => {
    stopped = true;
  };
}

/**
 * Prints the ready banner for the non-TUI path. With a run bearer, standalone
 * `aex chat` has no token and would get 401, so the banner points to
 * `aex run --tui` instead. The token never appears in a command or in the
 * `web:` line.
 */
export function printReadyBanner(
  url: string,
  webUrl?: string,
  hasBearer = false,
): void {
  const chat = hasBearer
    ? "chat:  rerun with `aex run --tui` (this agent needs a run token)"
    : `chat:  aex chat ${url}`;
  console.log(
    `\nAgent ready at ${url}\n  ${chat}${webUrl ? `\n  web:   ${webUrl}` : ""}\n  stop:  Ctrl+C\n`,
  );
}

/**
 * Builds the guest environment. The agrt image is generic, so this sets
 * everything the harness needs: its listen address/port, the OpenAI-compatible
 * Tokens config, and — in platform mode — the runtime endpoint returned by
 * the mint.
 * No BUNDLE_URL here — runLocalAgent adds it to the env separately, so the
 * bundle's `file://` URL is kept out of this generic builder.
 */
/**
 * The environment handed to the agent process inside the guest.
 *
 * Named key by key rather than as an open `Record<string, string>`: this is a
 * contract with agrt and Angie, not an arbitrary bag, so a typo in a key is a
 * compile error and the set a reader must account for is written down. The two
 * optional keys are genuinely absent when unset — the token broker pins the
 * model server-side when TOKENS_MODEL is missing, which an empty string would
 * not express.
 */
export interface GuestEnv {
  PIC_VERSION: typeof PIC_VERSION;
  AGRT_VERSION: typeof PIC_VERSION;
  PIC_URL?: string;
  PIC_AUTH_TOKEN: string;
  PIC_TOKENS_URL: string;
  HOST: string;
  PORT: string;
  /** agrt installs the bundle here, matching the hosted sandbox contract. */
  BUNDLE_ROOT: string;
  /** The same directory under its canonical name (see axe/packages/ts runtime-env). */
  WORKSPACE_ROOT: string;
  /** Opt-in aex project mount, distinct from the extracted bundle. */
  AEX_PROJECT_DIR?: string;
  /** Files the agent keeps across runs, for the scope rt://info names (see axe/packages/ts runtime-env). */
  STATE_ROOT: string;
  /** The chat session's files: uploads under `uploads/`, the agent's own
   * files elsewhere (see axe/specs/agent-process.md, "The agent folders"). */
  FILES_ROOT: string;
  /** The deprecated name of FILES_ROOT, set to the same path for one
   * release, for agents built before the rename. */
  ARTIFACTS_ROOT: string;
  TOKENS_URL: string;
  /** The single sandbox auth carrier Angie reads; never empty. */
  AGRT_AUTH_TOKEN: string;
  TOKENS_MODEL?: string;
  AGENCY_RUNTIME_URL?: string;
  /** Canonical twin of AGENCY_RUNTIME_URL; always set together. */
  RT_URL?: string;
  /**
   * Where agrt fetches the bundle from. Added by the launcher, not by
   * `buildGuestEnv`, and carried in the environment rather than the shell
   * command so the file name is never interpolated into a command string.
   */
  BUNDLE_URL?: string;
  /**
   * The per-run bearer the agent's listener requires. Added by the launcher,
   * not by `buildGuestEnv`; an agent that does not know it ignores it.
   */
  PORTAL_BEARER_TOKEN?: string;
  /** The deprecated name of `PORTAL_BEARER_TOKEN`, set equal to it. */
  AGENTRPC_BEARER_TOKEN?: string;
}

export function buildGuestEnv(inputs: {
  apiUrl: string;
  /** TOKENS_MODEL value; omitted entirely when undefined (platform mode with
   * no resolved model — the token broker pins the model server-side anyway). */
  model?: string;
  /** True when a real credential rides as a host-scoped network secret. */
  hasAuthSecret: boolean;
  runtimeUrl?: string;
}): GuestEnv {
  // Both names carry the same placeholder. Register the secret only once.
  const bearer = inputs.hasAuthSecret
    ? API_TOKEN_PLACEHOLDER
    : PLACEHOLDER_API_KEY;
  const env: GuestEnv = {
    PIC_VERSION,
    AGRT_VERSION: PIC_VERSION,
    PIC_TOKENS_URL: inputs.apiUrl,
    PIC_AUTH_TOKEN: bearer,
    HOST: "0.0.0.0",
    PORT: String(ANGIE_GUEST_PORT),
    // Same extraction-dir contract as hosted sandboxes: agrt installs the
    // bundle at BUNDLE_ROOT.
    BUNDLE_ROOT: GUEST_BUNDLE_ROOT,
    WORKSPACE_ROOT: GUEST_BUNDLE_ROOT,
    STATE_ROOT: GUEST_STATE_ROOT,
    FILES_ROOT: GUEST_FILES_ROOT,
    ARTIFACTS_ROOT: GUEST_FILES_ROOT,
    TOKENS_URL: inputs.apiUrl,
    // The single sandbox auth carrier Angie reads (AGRT_AUTH_TOKEN): the
    // secret placeholder when a real credential is registered, else a benign
    // constant for no-auth local endpoints (Angie requires it non-empty).
    AGRT_AUTH_TOKEN: bearer,
  };
  // Absent means the variable is not set at all, not set to "": the token
  // broker pins the model server-side when TOKENS_MODEL is missing.
  if (inputs.model) env.TOKENS_MODEL = inputs.model;
  if (inputs.runtimeUrl) {
    env.AGENCY_RUNTIME_URL = inputs.runtimeUrl;
    env.PIC_URL = inputs.runtimeUrl;
    env.RT_URL = inputs.runtimeUrl;
  }
  return env;
}

/**
 * Chooses the guest env inputs for the resolved run mode: BYO keeps today's
 * behavior byte-for-byte (explicit endpoint, model default fallback), while
 * platform mode forwards the mint response verbatim so the env contract stays
 * defined server-side in one place.
 */
function buildGuestEnvForMode(
  mode: Exclude<RunMode, { kind: "unauthenticated" }>,
  session: LocalRuntimeSession | undefined,
  opts: Pick<RunLocalAgentOptions, "model">,
  hasApiToken: boolean,
): GuestEnv {
  if (mode.kind === "byo") {
    const model = (
      opts.model ??
      process.env.TOKENS_MODEL ??
      DEFAULT_MODEL
    ).trim();
    return buildGuestEnv({
      apiUrl: mode.apiUrl,
      model,
      hasAuthSecret: hasApiToken,
    });
  }
  if (!session) {
    throw new Error("Platform or local PIC mode requires a runtime session");
  }
  return buildGuestEnv({
    apiUrl: session.tokensUrl,
    // The alias name, not the pinned id: a switch can move the alias to
    // another model while the agent runs (ModelBroker.md, "Model switches").
    model: session.model === undefined ? undefined : "default",
    hasAuthSecret: true,
    runtimeUrl: session.runtimeUrl,
  });
}

/**
 * Builds the mint request for this run: the resolved published agent when the
 * positional was an @handle/agency:// ref, else an agent-less descriptor from
 * the staged bundle's manifest. The permission selection resolves through the
 * launch prompt module (flags → --yes → TTY prompt with one Advanced gate →
 * tokens and owned memory only), mirroring the web's launch review.
 */
async function mintRequestForRun(
  opts: Pick<
    RunLocalAgentOptions,
    | "grants"
    | "internet"
    | "mcp"
    | "connector"
    | "model"
    | "modelAlias"
    | "yes"
    | "configure"
    | "allowManifestMcps"
  >,
  remote: ResolvedRemoteBundle | undefined,
  manifest: AgentManifest,
  connectors: readonly ConnectorRef[],
  io: PromptIO,
): Promise<MintRuntimeSessionRequest> {
  const selection = await resolveLaunchPermissions(
    launchPermissionInputs(opts, remote, manifest, connectors),
    io,
  );
  const request: MintRuntimeSessionRequest = {
    target: mintTargetForRun(remote, manifest),
    memory: selection.memory,
    web: selection.web,
    userSummary: selection.userSummary,
    pay: selection.pay,
    mcpKeys: selection.mcpKeys,
    connectorIds: selection.connectorIds,
    model: opts.model?.trim() || undefined,
    modelOverrides: parseModelAliasArgs(opts.modelAlias ?? []),
  };
  // Sent only when the owner turned it on: a `"*"` agent's internet comes
  // from its manifest, and an older platform knows no such field.
  if (selection.internet) request.internet = true;
  return request;
}

/** Only mint model access. Local grants and connector selections stay local. */
function agencyModelRequest(
  opts: RunLocalAgentOptions,
  remote: ResolvedRemoteBundle | undefined,
  manifest: AgentManifest,
): MintRuntimeSessionRequest {
  const target = mintTargetForRun(remote, manifest);
  if (target.kind === "local") target.mcp = {};
  else if (
    Object.values(manifest.runtime?.mcp ?? {}).some((entry) => entry.required)
  )
    throw new Error(
      "Agency enforces the published agent's required connectors. Use Agency context or run the local bundle.",
    );
  return {
    target,
    memory: [],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    model: opts.model?.trim() || undefined,
    modelOverrides: parseModelAliasArgs(opts.modelAlias ?? []),
    internet: opts.internet === true,
  };
}

/**
 * Parses repeatable `--model-alias alias=model` values into the mint's
 * `model_overrides` map. Rejects a malformed pair, a repeated alias, and
 * `default` (which `--model` owns), so a typo fails before the mint instead of
 * being dropped; whether the alias exists in the manifest and the model fits
 * its type is checked server-side like a hosted launch.
 */
export function parseModelAliasArgs(values: readonly string[]): ModelOverrides {
  const overrides: ModelOverrides = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    const alias = separator === -1 ? "" : value.slice(0, separator).trim();
    const model = separator === -1 ? "" : value.slice(separator + 1).trim();
    if (alias.length === 0 || model.length === 0) {
      throw new Error(
        `--model-alias: expected alias=model, got ${JSON.stringify(value)}`,
      );
    }
    if (alias === "default") {
      throw new Error("--model-alias: use --model to choose the default model");
    }
    if (alias in overrides) {
      throw new Error(`--model-alias: ${alias} is given more than once`);
    }
    overrides[alias] = model;
  }
  return overrides;
}

/**
 * Loads the owner's connectors for the launch — the "other connectors" group
 * and `--connector` resolution. A list that cannot be loaded (connectors
 * disabled on this deployment, a network fault) degrades to "none known" with
 * a note, unless `--connector` was passed: then the name cannot be resolved
 * and the launch fails rather than guessing.
 */
async function loadConnectorsForLaunch(
  opts: Pick<RunLocalAgentOptions, "connector">,
  client: Pick<AppServiceClient, "listConnectors">,
): Promise<ConnectorRef[]> {
  try {
    return await listOwnedConnectors(client);
  } catch (error) {
    if (opts.connector && opts.connector.length > 0) {
      throw new Error(
        `--connector: could not list your connectors: ${cliErrorMessage(error)}`,
      );
    }
    console.warn(
      `note: could not list your connectors (${cliErrorMessage(error)}); launching with the manifest's connectors only.`,
    );
    return [];
  }
}

/**
 * Builds the permission-selection inputs from the manifest and flags.
 * Exported for its unit test; nothing outside this module calls it.
 */
export function launchPermissionInputs(
  opts: Pick<
    RunLocalAgentOptions,
    | "grants"
    | "internet"
    | "mcp"
    | "connector"
    | "yes"
    | "configure"
    | "allowManifestMcps"
  >,
  remote: ResolvedRemoteBundle | undefined,
  manifest: AgentManifest,
  connectors: readonly ConnectorRef[],
): Parameters<typeof resolveLaunchPermissions>[0] {
  const requested = manifestRequests(manifest);
  return {
    ...requested,
    // Published runs resolve against the RELEASED manifest server-side;
    // agent-less runs send the LOCAL manifest's declarations with the mint
    // and the prompt collects explicit per-connector consent first.
    otherConnectors: otherConnectorsForManifest(
      connectors,
      requested.mcpRequirements,
    ),
    agentless: !remote,
    network: manifest.network,
    flags: permissionFlags(opts, connectors),
  };
}

/** The permission requests the manifest declares, each defaulting to none. */
function manifestRequests(
  manifest: AgentManifest,
): Pick<
  Parameters<typeof resolveLaunchPermissions>[0],
  | "requestedMemory"
  | "requestedWeb"
  | "requestedUserSummary"
  | "requestedPay"
  | "mcpRequirements"
> {
  const runtime = manifest.runtime;
  return {
    requestedMemory: runtime?.memory ?? [],
    requestedWeb: runtime?.web ?? [],
    requestedUserSummary: runtime?.userSummary ?? [],
    requestedPay: runtime?.pay ?? [],
    mcpRequirements: runtime?.mcp ?? {},
  };
}

/**
 * The launch flags as the prompt reads them. Connector names are resolved
 * here, before the prompt: an unknown or ambiguous name fails fast instead of
 * surfacing as a refused launch later.
 */
function permissionFlags(
  opts: Parameters<typeof launchPermissionInputs>[0],
  connectors: readonly ConnectorRef[],
): Parameters<typeof resolveLaunchPermissions>[0]["flags"] {
  return {
    internet: opts.internet,
    grants: opts.grants,
    mcp: opts.mcp,
    connector: resolveConnectorArgs(opts.connector ?? [], connectors),
    yes: opts.yes,
    configure: opts.configure,
    allowManifestMcps: opts.allowManifestMcps,
  };
}

/** The mint target: the resolved published agent, else the local descriptor. */
function mintTargetForRun(
  remote: ResolvedRemoteBundle | undefined,
  manifest: AgentManifest,
): MintRuntimeSessionRequest["target"] {
  if (remote) {
    return {
      kind: "agent",
      agentId: remote.agentId,
      bundleId: remote.bundleId,
    };
  }
  // Every alias travels in `modelSlots`; the `default` alias's first
  // recommendation and capabilities also go in the older single fields, so
  // a backend that predates aliases still resolves the text model.
  const model = defaultModelSlot(manifest.runtime?.model);
  return {
    kind: "local",
    name: manifest.name,
    recommendedModel: model?.recommended?.[0],
    modelCapabilities: model?.capabilities ?? [],
    modelSlots: localModelSlots(manifest),
    mcp: localMcpDeclarations(manifest),
  };
}

/**
 * The local manifest's model aliases in the wire shape the descriptor mint
 * carries. A speech alias's `languages` go with it, so the platform checks
 * them as it does for a published agent.
 */
export function localModelSlots(manifest: AgentManifest): LocalModelSlot[] {
  return Object.entries(manifest.runtime?.model ?? {}).map(([alias, slot]) => {
    const encoded: LocalModelSlot = {
      alias,
      type: slot.type,
      recommendedModels: [...(slot.recommended ?? [])],
      capabilities: [...slot.capabilities],
      optional: slot.optional,
    };
    if (slot.description !== undefined) {
      encoded.description = slot.description;
    }
    if (slot.type === "speech" && slot.languages.length > 0) {
      encoded.languages = [...slot.languages];
    }
    return encoded;
  });
}

/**
 * The local manifest's HTTP MCP declarations in the wire shape the descriptor
 * mint carries (url only — the backend re-validates and resolves each against
 * the caller's own connector grants). stdio requirements never cross the wire.
 */
function localMcpDeclarations(
  manifest: AgentManifest,
): Record<string, { url: string }> {
  return Object.fromEntries(
    Object.entries(manifest.runtime?.mcp ?? {}).flatMap(([key, requirement]) =>
      requirement.type === "http" ? [[key, { url: requirement.url }]] : [],
    ),
  );
}

/** A signed-out run can continue with Agency, a saved profile or a new one. */
async function offerPicSetup(
  platformUrl: string,
  opts: Pick<RunLocalAgentOptions, "loginRunner" | "runtimeProfile">,
  io: PromptIO,
): Promise<Extract<RunMode, { kind: "platform" | "local" }>> {
  if (!io.isTTY) throw unauthenticatedRunError(platformUrl);
  if (io.pick && opts.runtimeProfile === undefined) {
    const config = await (await runtimeConfigStore()).read();
    const profiles = [
      ...config.profiles,
      ...(config.customProfiles ?? []),
    ].filter((profile) => profile.name !== AGENCY_PIC);
    const choice = await io.pick(
      profiles.length
        ? "Choose a PIC for this run"
        : "Sign in to Agency, or bring your own providers",
      [
        { value: "login", label: `Sign in to Agency (${platformUrl})` },
        { value: "setup", label: "Bring your own providers" },
        ...profiles.map((profile) => ({
          value: `profile:${profile.name}`,
          label: profile.name,
          detail:
            "kind" in profile
              ? "Custom PIC"
              : profile.agency === "models"
                ? "Agency models"
                : terminalSafeMetadata(
                    `${profile.model ?? ""}${profile.agency === "context" ? " · Agency context" : ""}`,
                  ),
        })),
      ],
    );
    const saved = profiles.find(
      (profile) => choice === `profile:${profile.name}`,
    );
    if (saved) return { kind: "local", profile: saved.name };
    if (choice === "setup") {
      await loadRuntimeProviders();
      const profile = await configureRuntime(runtimeSetupIO(io));
      if (!profile) throw new Error("PIC setup cancelled.");
      return { kind: "local", profile };
    }
    if (choice !== "login") throw new Error("Sign-in cancelled.");
  } else {
    io.say("Sign in to Agency, or bring your own providers with `aex setup`.");
    const answer = await io.ask(`Sign in to ${platformUrl} now? [Y/n] `);
    if (!/^(y|yes|)$/i.test(answer.trim()))
      throw unauthenticatedRunError(platformUrl);
  }
  await (opts.loginRunner ?? runLogin)({ platformUrl });
  return { kind: "platform", platformUrl };
}

/**
 * Prints what the minted runtime session grants this run. In default mode,
 * prints a compact single-line summary only when non-default grants, model,
 * or connectors are active; `--verbose` prints the full breakdown.
 */
function printCapabilityBanner(
  session: LocalRuntimeSession,
  verbose = false,
): void {
  const connectors = session.connectors.map((connector) => connector.name);
  if (verbose) {
    const list = (values: readonly string[]): string =>
      values.length > 0 ? values.join(", ") : "none";
    console.log(
      `Platform runtime session ${session.chatSessionId}\n` +
        `  model:      ${session.model ?? "(platform default)"}\n` +
        aliasBannerLine(session) +
        `  memory:     ${list(session.grantedMemory)}\n` +
        `  web:        ${list(session.grantedWeb)}\n` +
        `  summary:    ${list(session.grantedUserSummary)}\n` +
        `  pay:        ${list(session.grantedPay)}\n` +
        `  mcp:        ${list(connectors)}`,
    );
    return;
  }
  const parts: string[] = [];
  if (session.model) parts.push(session.model);
  const grants = [
    ...session.grantedMemory.filter((m) => m !== "owned"),
    ...session.grantedWeb.map((w) => `web:${w}`),
    ...session.grantedUserSummary.map((u) => `userSummary:${u}`),
    ...session.grantedPay.map((p) => `pay:${p}`),
  ];
  if (grants.length > 0) parts.push(`grants: ${grants.join(", ")}`);
  if (connectors.length > 0) parts.push(`mcp: ${connectors.join(", ")}`);
  if (parts.length > 0) {
    console.log(style.dim(parts.join(" · ")));
  }
}

/**
 * The banner lines for the session's non-default model aliases (`fast=…,
 * triage=… (systemone)`), or nothing when only `default` resolved. Each
 * unavailable alias the platform gave a reason for gets one more line with
 * that reason, so an author sees why (for example a recommended model id
 * that the platform's catalog does not have) instead of a bare
 * "unavailable".
 */
function aliasBannerLine(session: LocalRuntimeSession): string {
  const others = session.resolvedModels.filter(
    (pin) => pin.alias !== "default",
  );
  if (others.length === 0) return "";
  const pins = others.map(
    (pin) =>
      `${pin.alias}=${pin.model ?? "unavailable"}${pin.type === "llm" ? "" : ` (${pin.type})`}`,
  );
  const reasons = others.flatMap((pin) =>
    pin.model === undefined && pin.unavailableReason
      ? [`              ${pin.alias}: ${pin.unavailableReason}\n`]
      : [],
  );
  return `  aliases:    ${pins.join(", ")}\n${reasons.join("")}`;
}

/**
 * Platform mode counterpart of {@link warnIfHostLocalApiUrl}: a host-local
 * platform URL is expected in local dev (the backend on localhost:3000), and
 * requests to the secret's allowed host are proxied by the microsandbox
 * network layer — so this is an informational note, not the BYO warning.
 */
function noteHostLocalPlatformUrl(tokensUrl: string): void {
  if (!isHostLocalUrl(tokensUrl)) {
    return;
  }
  console.log(
    `note: platform tokens URL ${tokensUrl} is host-local; if model calls ` +
      "fail inside the sandbox, point --platform at a LAN-reachable URL.",
  );
}

/**
 * Whether a run's guest has internet: always for a `"*"` agent, and for a
 * `"none"` agent only when the owner turned it on at launch.
 */
export function runInternet(
  manifest: Pick<AgentManifest, "network">,
  ownerTurnedOn: boolean,
): boolean {
  return manifest.network === "*" || ownerTurnedOn;
}

// Agency returns signed session-file URLs on its own storage account.
// This is an egress destination only. Never add it to the bearer hosts.
const AGENCY_FILE_ORIGIN =
  "https://ca341dc4ce9540c52e0f7ae5b2e29dab.r2.cloudflarestorage.com";

function runtimeUrls(ctx: BootContext, env: GuestEnv): string[] {
  const urls = [env.TOKENS_URL];
  if (env.RT_URL) urls.push(env.RT_URL);
  if (
    ctx.mode.kind === "platform" &&
    ctx.mode.platformUrl === DEFAULT_PLATFORM_URL &&
    ctx.session?.localFilesOnly === false
  )
    urls.push(AGENCY_FILE_ORIGIN);
  return urls;
}

/** The boot line that says whether the agent has internet. */
function internetLine(internetOff: SandboxSpec["internetOff"]): string {
  if (!internetOff) return "Internet: on";
  const hosts = [
    ...new Set(internetOff.allowedUrls.map((raw) => new URL(raw).host)),
  ];
  return `Internet: off (the agent reaches only ${hosts.join(", ")})`;
}

/** What a sandbox with internet off needs from microsandbox. */
export interface InternetOffEgress {
  policy: NetworkPolicy;
  /** The https ports to intercept, so allowed hosts are matched by name. */
  tlsPorts: number[];
}

/** Allows the runtime's host port and gateway DNS; public access remains an explicit launch choice. */
export function localRuntimeNetworkPolicy(
  port: number,
  internet: boolean,
): NetworkPolicy {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid local runtime port");
  const policy = internetOffPolicy([]).policy;
  const rules: NetworkPolicy["rules"][number][] = [
    ...policy.rules,
    {
      direction: "egress",
      destination: { kind: "group", group: "host" },
      protocols: ["tcp"],
      ports: [{ start: port, end: port }],
      action: "allow",
    },
  ];
  if (internet)
    rules.push({
      direction: "egress",
      destination: { kind: "group", group: "public" },
      protocols: ["tcp", "udp"],
      ports: [],
      action: "allow",
    });
  return { ...policy, rules };
}

/**
 * The microsandbox policy for a guest with internet off
 * (axe/specs/agent-process.md, "Internet access"): every egress is denied
 * except DNS to the sandbox's own resolver and TCP to each allowed URL's host
 * and port. `tlsPorts` are the https ports to intercept: microsandbox matches
 * an https connection to a host name only when it can read the name, so an
 * allowed https host on a port it does not intercept would be refused.
 * Ingress stays allowed, so the published Portal port answers.
 */
export function internetOffPolicy(
  allowedUrls: readonly string[],
): InternetOffEgress {
  const rules: NetworkPolicy["rules"][number][] = [
    {
      direction: "egress",
      destination: { kind: "group", group: "host" },
      protocols: ["udp", "tcp"],
      ports: [{ start: 53, end: 53 }],
      action: "allow",
    },
  ];
  const tlsPorts = new Set<number>();
  for (const raw of allowedUrls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(
        `cannot limit the agent's network to an invalid URL: ${raw}`,
      );
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(
        `cannot limit the agent's network to a non-http URL: ${raw}`,
      );
    }
    const https = url.protocol === "https:";
    const port = url.port ? Number(url.port) : https ? 443 : 80;
    if (https) tlsPorts.add(port);
    // URL keeps an IPv6 host in brackets.
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIP(host);
    rules.push({
      direction: "egress",
      destination:
        family === 0
          ? { kind: "domain", domain: host }
          : { kind: "cidr", cidr: `${host}/${family === 4 ? 32 : 128}` },
      protocols: ["tcp"],
      ports: [{ start: port, end: port }],
      action: "allow",
    });
  }
  return {
    policy: { defaultEgress: "deny", defaultIngress: "allow", rules },
    tlsPorts: [...tlsPorts],
  };
}

/**
 * Builds the host-scoped microsandbox secret for the platform runtime token.
 * The allowed hosts come from BOTH the mint's tokens URL and its rt.v1 runtime
 * URL: they share a host on today's deployments, but deriving from only one
 * would silently send the unsubstituted placeholder to the other if the hosts
 * ever diverge. For https platforms each URL's port pins TLS interception; for
 * plain-http local dev the default interception port is kept, mirroring the
 * backend's own microsandbox provider (substitution there rides the network
 * proxy, not TLS MITM).
 */
export function platformRuntimeSecret(
  tokensUrl: string,
  runtimeUrl: string | undefined,
  token: string,
): NonNullable<SandboxSpec["authSecret"]> {
  const urls = [tokensUrl, ...(runtimeUrl ? [runtimeUrl] : [])].map((raw) => {
    try {
      return new URL(raw);
    } catch {
      throw new Error(`platform returned an invalid URL: ${raw}`);
    }
  });
  const allowedHosts = [...new Set(urls.map((url) => url.host))];
  const tlsPorts = [
    ...new Set(
      urls.map((url) =>
        url.protocol === "https:" && url.port ? Number(url.port) : 443,
      ),
    ),
  ];
  return {
    value: token,
    placeholder: API_TOKEN_PLACEHOLDER,
    allowedHosts,
    tlsPorts,
  };
}

/**
 * Builds the host-scoped microsandbox secret for a model endpoint. The URL's
 * host (including a non-default port) is the complete substitution boundary.
 */
export function modelApiSecret(
  apiUrl: string,
  token: string,
): NonNullable<SandboxSpec["authSecret"]> {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error(`--api-url must be an absolute http(s) URL: ${apiUrl}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(
      `--api-token requires an https --api-url so microsandbox can inject it securely: ${apiUrl}`,
    );
  }
  if (url.username || url.password) {
    throw new Error(`--api-url must not embed credentials: ${apiUrl}`);
  }
  return {
    value: token,
    placeholder: API_TOKEN_PLACEHOLDER,
    allowedHosts: [url.host],
    tlsPorts: [url.port ? Number(url.port) : 443],
  };
}

/**
 * Translates an image reference into the form microsandbox expects, plus a flag
 * for whether the registry uses plain HTTP. `local://<tag>` is rewritten to the
 * local registry host (a locally built agrt image); anything else is
 * passed through and treated as a secure registry.
 */
/**
 * When microsandbox fetches an image: `always` checks the registry for a newer
 * image behind the tag; `if-missing` uses the cached copy when there is one.
 */
export type ImagePull = "always" | "if-missing";

/**
 * An image reference, whether its registry is served without TLS, and when to
 * pull it.
 */
export interface ResolvedImage {
  image: string;
  insecure: boolean;
  pull: ImagePull;
}

export function resolveImage(
  rawImage: string,
  opts: { pull?: boolean } = {},
): ResolvedImage {
  if (rawImage.startsWith(LOCAL_IMAGE_PREFIX)) {
    const tag = rawImage.slice(LOCAL_IMAGE_PREFIX.length);
    return {
      image: `${LOCAL_REGISTRY_HOST}/${tag}`,
      insecure: true,
      pull: "always",
    };
  }
  // Boot non-local images from cache (`if-missing`) so startup never stalls on
  // a registry round-trip. Pass `--pull` to force an upfront registry check;
  // otherwise tagged images refresh in the background once per hour.
  const pull: ImagePull = opts.pull ? "always" : "if-missing";
  return { image: rawImage, insecure: false, pull };
}

/**
 * Recognizes confirmed SQLite corruption errors from microsandbox's state
 * database (`msb.db`). Intentionally excludes schema/migration mismatches so
 * an older binary never resets a valid database written by a newer client.
 */
export function isMicrosandboxDbCorruption(message: string): boolean {
  return /database disk image is malformed|file is not a database|sqlite.*corrupt/i.test(
    message,
  );
}

/**
 * Recognizes microsandbox database schema or migration mismatches (for example
 * when another client with a newer microsandbox version shares `$MSB_HOME`).
 */
export function isMicrosandboxSchemaMismatch(message: string): boolean {
  return /database schema|applied migration|migration.*(?:failed|mismatch|error)/i.test(
    message,
  );
}

/**
 * Moves a corrupted `msb.db` (and its `-wal` journal, if present) aside to
 * `msb.db.corrupt-<timestamp>` (preserving a complete backup in case another
 * microsandbox client stored sandboxes in it) and removes stale `-shm`
 * sidecars so the next create starts cleanly.
 */
export async function backupAndResetMicrosandboxDb(
  msbHome?: string,
  now: number = Date.now(),
): Promise<{ dbDir: string; backupPath?: string }> {
  const home =
    msbHome?.trim() ||
    process.env.MSB_HOME?.trim() ||
    join(homedir(), ".microsandbox");
  const dbDir = join(home, "db");
  const dbPath = join(dbDir, "msb.db");
  const walPath = join(dbDir, "msb.db-wal");
  const candidate = join(dbDir, `msb.db.corrupt-${now}`);
  let backupPath: string | undefined;
  try {
    await rename(dbPath, candidate);
    backupPath = candidate;
  } catch {
    await rm(dbPath, { force: true }).catch(() => {});
  }
  try {
    await rename(walPath, `${candidate}-wal`);
  } catch {
    await rm(walPath, { force: true }).catch(() => {});
  }
  await rm(join(dbDir, "msb.db-shm"), { force: true }).catch(() => {});
  return { dbDir, backupPath };
}

/**
 * Verifies the local registry image exists before asking microsandbox to pull
 * it, so local setup issues produce a direct, actionable CLI error.
 */
export async function ensureImageReady(rawImage: string): Promise<void> {
  if (!rawImage.startsWith(LOCAL_IMAGE_PREFIX)) {
    return;
  }

  const ref = parseLocalImageRef(rawImage);
  const manifestUrl = `http://${LOCAL_REGISTRY_HOST}/v2/${ref.repository}/manifests/${ref.tag}`;
  let response: Response;
  try {
    response = await fetch(manifestUrl, {
      headers: {
        Accept: [
          "application/vnd.oci.image.manifest.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
        ].join(", "),
      },
    });
  } catch (err) {
    throw new Error(
      `local agrt image ${rawImage} requires a registry at ${LOCAL_REGISTRY_HOST}, but it is not reachable.\n` +
        "  Start the registry and push a locally built agrt image to it, or omit\n" +
        "  --image to use the public image.\n" +
        `  (underlying error: ${cliErrorMessage(err)})`,
    );
  }

  if (response.status === 404) {
    throw new Error(
      `local agrt image ${rawImage} was not found in ${LOCAL_REGISTRY_HOST}.\n` +
        "  Push a locally built agrt image to it, or omit --image to use the\n" +
        "  public image.",
    );
  }
  if (!response.ok) {
    throw new Error(
      `local agrt image ${rawImage} could not be checked in ${LOCAL_REGISTRY_HOST}: HTTP ${response.status}.\n` +
        "  Rebuild the local image or pass --image <ref> explicitly.",
    );
  }
}

/**
 * Parses a local:// image reference into registry API repository and tag parts.
 */
/** A local image reference split into its repository and tag. */
export interface LocalImageRef {
  repository: string;
  tag: string;
}

export function parseLocalImageRef(rawImage: string): LocalImageRef {
  const ref = rawImage.slice(LOCAL_IMAGE_PREFIX.length);
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return {
      repository: ref.slice(0, lastColon),
      tag: ref.slice(lastColon + 1),
    };
  }
  return { repository: ref, tag: "latest" };
}

/** Warns when `--api-url` is a host-local address the guest cannot reach. */
export function warnIfHostLocalApiUrl(apiUrl: string): void {
  if (!isHostLocalUrl(apiUrl)) {
    return;
  }
  console.warn(
    `⚠ --api-url ${apiUrl} is a host-local address, but the microsandbox ` +
      `guest's network is the VM, not your machine. A model server on your host ` +
      `(e.g. Ollama) will NOT be reachable from inside the guest. Use a publicly ` +
      `reachable URL, or your host's LAN IP if the server binds 0.0.0.0.`,
  );
}

/**
 * Finds a free TCP port in [HOST_PORT_MIN, HOST_PORT_MAX) by opening and
 * immediately closing a listener. Racy but fine for local dev — boot fails fast
 * if the port is taken and the caller can retry.
 */
export async function pickFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate =
      HOST_PORT_MIN +
      Math.floor(Math.random() * (HOST_PORT_MAX - HOST_PORT_MIN));
    if (await isPortFree(candidate)) return candidate;
  }
  throw new Error("Could not find a free port for the agent");
}

/**
 * True when a listener can bind `port` on every interface right now. The
 * probe listener is closed again before this resolves, so the port is free
 * for the sandbox to publish onto (modulo the race documented on
 * {@link pickFreePort}).
 */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, () => server.close(() => resolve(true)));
  });
}

/** Resolves when the process receives SIGINT or SIGTERM (the hold-open wait). */
// fallow-ignore-next-line unused-export
export function waitForSignal(): Promise<void> {
  return new Promise<void>((resolve) => {
    const onSignal = () => resolve();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}
