// CLI entrypoint for aex commands.
//
// No shebang here: the source is run with `bun run index.ts`, and the Node
// build (`bun run build`, see scripts/build.sh) prepends the node shebang to
// the bundled `dist/aex.mjs` that `bin` points at.
//
// Defines the top-level command tree and delegates command behavior to the
// implementation modules under src/cli.

import { resolve } from "node:path";
import { Command, type Help, Option } from "commander";
import { openBrowser, runLogin, runLogout, runWhoami } from "./src/cli/auth";
import { isRemoteUrl } from "./src/cli/bundleSource";
import { agentRefusalHint, portalBearer, runChat } from "./src/cli/chatCommand";
import { exportMaxBytes } from "./src/cli/chatExport";
import type { SceneRendererMode } from "./src/cli/chatScenes";
import { checkSummaryLines, runCheck } from "./src/cli/check";
import {
  generateCompletionScript,
  parseCompletionShell,
} from "./src/cli/completion";
import {
  CONFIG_KEYS,
  type ConfigKey,
  configPath,
  getConfigValue,
  parseConfigKey,
  resolvePlatformUrl,
  resolveSceneRenderer,
  setConfigValue,
  unsetConfigValue,
} from "./src/cli/config";
import { DEFAULT_DOCS_PORT, findDocsDir, runDocs } from "./src/cli/docs";
import { formatDoctorReport, runDoctor } from "./src/cli/doctor";
import { formatInitOutput, initNeedsLogin, runInit } from "./src/cli/init";
import { runInspect } from "./src/cli/inspect";
import { aexVersionText } from "./src/cli/kit";
import { kitDeprecationNotice } from "./src/cli/kitNotice";
import { runPack } from "./src/cli/pack";
import { formatPackReport } from "./src/cli/pack-report";
import { inviteLines, runPublish } from "./src/cli/publish";
import {
  cliErrorMessage,
  createAuthenticatedAppClient,
} from "./src/cli/rpcClient";
import { resolveEffectiveTui, runLocalAgent } from "./src/cli/run";
import { registerRuntimeConfiguration } from "./src/cli/runtimeConfig";
import { SCENE_RENDERER_MODES } from "./src/cli/sceneRendererMode";
import {
  installSceneBrowser,
  selectKitSceneRuntime,
} from "./src/cli/sceneRuntime";
import { updateAgentSdk } from "./src/cli/sdk";
import {
  formatSessionTable,
  listSavedSessions,
  pruneSavedSessions,
  removeSavedSession,
} from "./src/cli/sessionsCommand";
import { formatBytes, formatCliError, style } from "./src/cli/termUi";
import { checkForUpdate } from "./src/cli/updateCheck";
import { NPM_UPDATE_MESSAGE, runUpgrade } from "./src/cli/upgrade";
import { fetchWelcomeNotice } from "./src/cli/welcomeNotice";

/** The CLI's own version; `aex --version` adds the installed kit's. */
const CLI_VERSION = "0.1.6";

// Commander handles help and version before normal action options are available.
const jsonMeta = process.argv.slice(2).includes("--json");

/** Expose the same visible commands and options as terminal help. */
function jsonHelp(cmd: Command, helper: Help) {
  return (
    JSON.stringify(
      {
        usage: helper.commandUsage(cmd),
        description: helper.commandDescription(cmd),
        arguments: helper.visibleArguments(cmd).map((arg) => ({
          name: helper.argumentTerm(arg),
          description: helper.argumentDescription(arg),
        })),
        options: helper.visibleOptions(cmd).map((option) => ({
          flags: option.flags,
          description: helper.optionDescription(option),
        })),
        commands: helper.visibleCommands(cmd).map((command) => ({
          name: command.name(),
          description: helper.commandDescription(command),
        })),
      },
      null,
      2,
    ) + "\n"
  );
}

const program = new Command();
if (jsonMeta) program.configureHelp({ formatHelp: jsonHelp });

program
  .name("aex")
  .description("Create, pack, check, run, and publish axe agents")
  .version(await aexVersionText(CLI_VERSION, process.argv[1], jsonMeta));

// Fix the runtime location before any VM can write into a mounted directory.
program.hook("preAction", async (_program, command) => {
  if (["run", "chat", "doctor"].includes(command.name()))
    await selectKitSceneRuntime();
});

/** Select the terminal scene renderer without affecting plain chat. */
function sceneRendererOption() {
  return new Option(
    "--scene-renderer <mode>",
    "Scene renderer: auto prefers PixelGUI, and opens a window when the terminal has no Kitty graphics (default: the `aex config` scene-renderer value, else auto)",
  )
    .choices(SCENE_RENDERER_MODES)
    .env("AEX_SCENE_RENDERER");
}

/** Keep explicit Portal credentials separate from model and index credentials. */
function portalTokenOption() {
  return new Option(
    "--token-env <name>",
    "Read a Portal bearer token from this environment variable (agent URLs only)",
  );
}

interface PortalChatFlags {
  uuid?: string;
  tokenEnv?: string;
  sceneRenderer?: SceneRendererMode;
}

/** Connect directly to a running agent without resolving a bundle or starting a VM. */
async function chatAtUrl(url: string, opts: PortalChatFlags) {
  await runChat({
    url,
    clientUuid: opts.uuid,
    bearerToken: portalBearer(url, opts.tokenEnv),
    sceneRenderer: await resolveSceneRenderer(opts.sceneRenderer),
  });
}

program
  .command("chat")
  .description("Open an interactive Portal chat for debugging an agent")
  .argument("<url>", "Base URL or protocol root of a running Portal server")
  .addOption(portalTokenOption())
  .option("--uuid <uuid>", "Client UUID to send when creating the session")
  .addOption(sceneRendererOption())
  .action(async (url: string, opts: PortalChatFlags) => {
    try {
      await chatAtUrl(url, opts);
      // Chat has restored the terminal and closed the session. Node can
      // keep the aborted SSE socket alive until the server sends again.
      process.exit(0);
    } catch (err) {
      const hint = agentRefusalHint(err, opts.tokenEnv);
      console.error(
        formatCliError("chat", cliErrorMessage(err), process.stderr, hint),
      );
      process.exit(1);
    }
  });

/** Option group layout for `aex run --help`. */
const RUN_OPTION_GROUPS: ReadonlyArray<{
  title: string;
  flags: readonly string[];
}> = [
  {
    title: "Session & Interface",
    flags: [
      "--token-env",
      "--serve",
      "--tui",
      "--chat",
      "--web",
      "--resume",
      "--new-session",
      "--verbose",
    ],
  },
  {
    title: "Workspace & Mounts",
    flags: ["--workspace", "--mount"],
  },
  {
    title: "Model & Permissions",
    flags: [
      "--pic",
      "--model",
      "--model-alias",
      "--grants",
      "--mcp",
      "--connector",
      "--internet",
      "--configure",
      "--yes",
      "--allow-manifest-mcps",
    ],
  },
  {
    title: "Runtime & Sandbox",
    flags: [
      "--apple-vz",
      "--image",
      "--pull",
      "--port",
      "--platform",
      "--no-cache",
    ],
  },
  {
    title: "BYO & Advanced",
    flags: [
      "--api-url",
      "--api-token",
      "--scene-renderer",
      "--from-export",
      "--export-max-bytes",
    ],
  },
];

function formatGroupedRunHelp(cmd: Command, helper: Help): string {
  const termWidth = helper.padWidth(cmd, helper);
  const helpWidth = helper.helpWidth ?? 80;
  const itemIndentWidth = 2;
  const itemSeparatorWidth = 2;
  const formatItem = (term: string, description: string) => {
    if (!description) return term;
    const fullText = `${term.padEnd(termWidth + itemSeparatorWidth)}${description}`;
    return helper.wrap(
      fullText,
      helpWidth - itemIndentWidth,
      termWidth + itemSeparatorWidth,
    );
  };
  const formatList = (items: string[]) =>
    items.join("\n").replace(/^/gm, " ".repeat(itemIndentWidth));

  const output: string[] = [
    `Usage: ${helper.commandUsage(cmd)}`,
    "",
    helper.commandDescription(cmd),
    "",
  ];

  const args = helper
    .visibleArguments(cmd)
    .map((arg) =>
      formatItem(helper.argumentTerm(arg), helper.argumentDescription(arg)),
    );
  if (args.length > 0) {
    output.push("Arguments:", formatList(args), "");
  }

  const allOptions = helper.visibleOptions(cmd);
  const grouped = new Set<Option>();
  for (const group of RUN_OPTION_GROUPS) {
    const matched = allOptions.filter(
      (opt) => opt.long && group.flags.includes(opt.long),
    );
    if (matched.length === 0) continue;
    for (const opt of matched) grouped.add(opt);
    output.push(
      `${group.title}:`,
      formatList(
        matched.map((opt) =>
          formatItem(helper.optionTerm(opt), helper.optionDescription(opt)),
        ),
      ),
      "",
    );
  }
  const rest = allOptions.filter((opt) => !grouped.has(opt));
  if (rest.length > 0) {
    output.push(
      "Other Options:",
      formatList(
        rest.map((opt) =>
          formatItem(helper.optionTerm(opt), helper.optionDescription(opt)),
        ),
      ),
      "",
    );
  }

  return output.join("\n");
}

program
  .command("run")
  .description(
    "Run an agent in a local VM or connect to a Portal URL in the terminal. URL connections accept --tui, --scene-renderer and --token-env.",
  )
  .argument(
    "[agent]",
    "Local path, @owner/name[@version], agency://agents/<id>[@version], or http(s):// Portal URL",
    ".",
  )
  .configureHelp({ formatHelp: jsonMeta ? jsonHelp : formatGroupedRunHelp })
  .addOption(portalTokenOption())
  .option(
    "--platform <url>",
    "Agency backend base URL used for remote refs (normal config precedence applies)",
  )
  .option("--no-cache", "Don't retain downloaded remote bundles")
  .option(
    "--pic <profile>",
    "Choose Agency, a configured profile or a custom PIC for this run (see aex pic list)",
  )
  .addOption(new Option("--runtime-profile <name>").hideHelp().conflicts("pic"))
  .option(
    "--api-url <url>",
    "OpenAI v1-compatible endpoint. Bypasses PIC and conflicts with --pic",
  )
  .option(
    "--model <model>",
    "Choose the default model. Direct endpoints fall back to $TOKENS_MODEL or deepseek-v4-flash",
  )
  .option(
    "--model-alias <alias=model>",
    "Request a model for a declared PIC alias (repeatable or comma-separated)",
    collectConnectorArgs,
    [],
  )
  .option("--api-token <token>", "BYO API token (else $TOKENS_API_KEY)")
  .option(
    "--grants <list>",
    'Choose owned,shared,web:search,web:fetch,userSummary:read,pay:spend or "none" for no optional grants. Agency context includes owned memory.',
  )
  .option(
    "--internet",
    'Turn internet on for an agent whose manifest says network "none" (otherwise the VM reaches only the model endpoint and the runtime)',
    false,
  )
  .option(
    "--mcp <keys>",
    "Enable manifest MCP requirements by key (comma-separated)",
  )
  .option(
    "--connector <name-or-id>",
    "Attach an extra connector with Agency context (repeatable or comma-separated)",
    collectConnectorArgs,
    [],
  )
  .option(
    "--configure",
    "With Agency context, prompt for optional grants, extra connectors and internet before launch",
    false,
  )
  .option(
    "-y, --yes",
    "Grant everything the manifest requests without prompting",
    false,
  )
  // Deprecated and ignored: every aex launch is allow-once (see
  // ALWAYS_ALLOW_DEPRECATION). Kept hidden so a script that passes it still
  // launches, with a warning, instead of failing on an unknown option.
  .addOption(new Option("--always-allow").default(false).hideHelp())
  .option(
    "--allow-manifest-mcps",
    "Enable every MCP connector the manifest declares without prompting",
    false,
  )
  .option(
    "--apple-vz",
    "Use Apple Virtualization with Rosetta (see aex apple-vm install)",
    false,
  )
  .option(
    "--image <ref>",
    "agrt OCI image ($AEX_IMAGE, `aex config` image, or default; supports local://<tag>)",
  )
  .option(
    "--pull",
    "Check the registry for a newer runtime image before booting",
    false,
  )
  .option("--port <n>", "Host port to publish the agent on")
  .option(
    "--mount <host-dir:guest-path>",
    "Bind a writable local folder at an absolute VM path (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option(
    "--workspace <host-dir>",
    "Mount the project at /workspace and use it as the coding directory",
  )
  .option(
    "--serve",
    "Run as a local HTTP Portal server without opening the terminal chat",
    false,
  )
  .option(
    "--tui",
    "Open chat and scenes in the terminal (default on a TTY unless --serve or --chat is set)",
    false,
  )
  .addOption(sceneRendererOption())
  .option("--web", "Alias for --chat", false)
  .option(
    "--chat",
    "Open the agent in a web chat once it is healthy ($AEX_CHAT_URL, the `aex config` chat value, or the index's web app)",
    false,
  )
  .option(
    "--resume [session]",
    "Resume a saved session of this agent (~/.aex/sessions): the one named, or the latest. Without it, a terminal run of an agent with saved sessions asks",
  )
  .option(
    "--new-session",
    "Start a new session without offering a saved one",
    false,
  )
  .option(
    "-v, --verbose",
    "Show detailed session, capability, and boot output",
    false,
  )
  .option(
    "--from-export <file>",
    "Resume a chat from a chat export (.tar.gz): write in its files, hydrate the agent with its history, and open the terminal chat on it. The run has no files scope",
  )
  .option(
    "--export-max-bytes <size>",
    "The most bytes the unpacked --from-export may hold, such as 4GiB ($AEX_EXPORT_MAX_BYTES; default 1.375 GiB, which fits the default state and session files quotas). Raise it for an export from a host with larger quotas",
  )
  .action(async (agent: string, opts: RunCommandFlags, command: Command) => {
    try {
      if (isRemoteUrl(agent)) {
        // Check only flags the person supplied, ignoring local launch defaults.
        const unsupported = command.options.find(
          (option) =>
            command.getOptionValueSource(option.attributeName()) === "cli" &&
            !["--tui", "--scene-renderer", "--token-env"].includes(
              option.long ?? "",
            ),
        );
        if (unsupported)
          throw new Error(
            `${unsupported.long} cannot be used with a Portal URL. Use --tui, --scene-renderer or --token-env to configure terminal chat.`,
          );
        await chatAtUrl(agent, opts);
      } else {
        if (opts.tokenEnv !== undefined)
          throw new Error("--token-env requires a Portal URL");
        if (opts.alwaysAllow) console.warn(ALWAYS_ALLOW_DEPRECATION);
        await runLocalAgent({
          ...runOptionsFromFlags(agent, opts),
          sceneRenderer: await resolveSceneRenderer(opts.sceneRenderer),
        });
      }
      process.exit(0);
    } catch (err) {
      const hint = isRemoteUrl(agent)
        ? agentRefusalHint(err, opts.tokenEnv)
        : undefined;
      console.error(
        formatCliError("run", cliErrorMessage(err), process.stderr, hint),
      );
      process.exit(1);
    }
  });

/**
 * The one-line warning for the hidden `--always-allow` flag. aex no longer
 * asks the host to remember a launch selection: a remembered selection is an
 * agent-wide grant that hosted sessions of the agent read too, so a host may
 * refuse it from an `aex` access token. The launch goes on as allow-once.
 */
const ALWAYS_ALLOW_DEPRECATION =
  "warning: --always-allow is deprecated and ignored; this launch is allow-once (grants last for one chat; nothing is remembered)";

/** The commander option shape of `aex run`. */
interface RunCommandFlags {
  tokenEnv?: string;
  pic?: string;
  runtimeProfile?: string;
  apiUrl?: string;
  model?: string;
  modelAlias: string[];
  apiToken?: string;
  grants?: string;
  internet: boolean;
  mcp?: string;
  connector: string[];
  configure: boolean;
  yes: boolean;
  /** Hidden, deprecated, ignored; see ALWAYS_ALLOW_DEPRECATION. */
  alwaysAllow: boolean;
  allowManifestMcps: boolean;
  platform?: string;
  cache: boolean;
  image?: string;
  appleVz?: boolean;
  pull: boolean;
  port?: string;
  mount?: string[];
  workspace?: string;
  serve: boolean;
  tui: boolean;
  verbose: boolean;
  sceneRenderer?: SceneRendererMode;
  web: boolean;
  chat: boolean;
  fromExport?: string;
  exportMaxBytes?: string;
  resume?: string | true;
  newSession: boolean;
}

/**
 * Accumulates repeatable list flags (`--connector`, `--model-alias`), splitting
 * comma lists, so both `--connector a --connector b` and `--connector a,b` work.
 */
function collectConnectorArgs(value: string, previous: string[]): string[] {
  return [
    ...previous,
    ...value
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  ];
}

/** Maps the commander flags onto {@link runLocalAgent}'s options. */
function runOptionsFromFlags(
  bundleOrDir: string,
  opts: RunCommandFlags,
): Parameters<typeof runLocalAgent>[0] {
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const tui = resolveEffectiveTui(opts, isTTY);
  return {
    bundleOrDir,
    runtimeProfile: opts.pic ?? opts.runtimeProfile,
    apiUrl: opts.apiUrl,
    model: opts.model,
    modelAlias: opts.modelAlias,
    apiToken: opts.apiToken,
    grants: opts.grants,
    internet: opts.internet,
    mcp: opts.mcp,
    connector: opts.connector,
    configure: opts.configure,
    yes: opts.yes,
    allowManifestMcps: opts.allowManifestMcps,
    platform: opts.platform,
    noCache: !opts.cache,
    image: opts.image,
    appleVz: opts.appleVz,
    pull: opts.pull,
    mounts: opts.mount,
    workspace: opts.workspace,
    port: opts.port ? Number(opts.port) : undefined,
    serve: opts.serve,
    tui,
    verbose: opts.verbose,
    sceneRenderer: opts.sceneRenderer,
    web: opts.web,
    chat: opts.chat,
    fromExport: opts.fromExport,
    resume: opts.resume,
    newSession: opts.newSession,
    fromExportMaxBytes: exportMaxBytes(
      opts.exportMaxBytes ?? process.env.AEX_EXPORT_MAX_BYTES,
    ),
  };
}

program
  .command("init")
  .description(
    "Scaffold a new agent with its own entrypoint (agent.json, package.json, src/agent.ts)",
  )
  .argument("<name>", "Agent directory name (also used as agent.json name)")
  .action(async (name: string) => {
    try {
      const result = await runInit({ name });
      // `aex run` refuses without a login or a model endpoint, so the next
      // steps list `aex login` only then.
      for (const line of formatInitOutput(result, await initNeedsLogin()))
        console.log(line);
    } catch (err) {
      console.error(formatCliError("init", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("docs")
  .description(
    "Open the docs: with no docs build, the hosted docs at https://dev.app.agency/docs; with one (the aex kit's, or a clone's), serve it on 127.0.0.1",
  )
  .option(
    "--port <n>",
    `Port to serve on (default ${DEFAULT_DOCS_PORT}, or any free port)`,
  )
  .option("--no-open", "Print the URL without opening a browser")
  .action(async (opts: { port?: string; open: boolean }) => {
    try {
      await runDocs(opts, {
        findDocsDir: () => findDocsDir(),
        openBrowser,
        log: (line) => console.log(line),
      });
    } catch (err) {
      console.error(formatCliError("docs", cliErrorMessage(err)));
      process.exit(1);
    }
  });

const sdk = program
  .command("sdk")
  .description("Manage the SDK packages an agent takes from npm");

sdk
  .command("update")
  .description(
    "Point an agent's SDK packages at the versions this aex was built with, and remove SDK tarballs from its vendor/",
  )
  .argument("[dir]", "Agent directory (default: the current directory)", ".")
  .action(async (dir: string) => {
    try {
      const result = await updateAgentSdk(resolve(dir));
      for (const [name, dep] of Object.entries(result.dependencies)) {
        console.log(`  ${name}: ${dep}`);
      }
      for (const file of result.removed)
        console.log(`  removed vendor/${file}`);
      for (const [before, after] of result.renamed) {
        console.log(`  renamed ${before} to ${after}`);
      }
      console.log("run `npm install` to use them");
      if (result.renamed.length > 0) {
        console.log(
          'then change imports of the earlier names to the new ones (for example `from "axe-kit"` to `from "@5d-tech/agent-core"`)',
        );
      }
    } catch (err) {
      console.error(formatCliError("sdk update", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("upgrade")
  .description(
    "Say how to update aex: npm users get the npm command, and the deprecated aex kit prints how to switch to npm",
  )
  .action(async () => {
    try {
      const result = await runUpgrade();
      console.log(
        result.status === "kit" ? result.message : NPM_UPDATE_MESSAGE,
      );
    } catch (err) {
      console.error(formatCliError("upgrade", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("pack")
  .description("Package an agent directory into an .axe bundle")
  .argument(
    "[source-dir]",
    "Directory containing agent.json and agent files",
    ".",
  )
  .option("-o, --output <path>", "Output .axe path (defaults to ./<name>.axe)")
  .option(
    "--verbose",
    "List every path with the decision the files allowlist took for it",
  )
  .action(
    async (
      sourceDir: string,
      opts: {
        output?: string;
        verbose?: boolean;
      },
    ) => {
      try {
        const result = await runPack({
          sourceDir,
          outputPath: opts.output,
        });
        console.log(`bundle written to ${result.outputPath}`);
        console.log(`  name:  ${result.bundleName}`);
        console.log(`  ver:   ${result.bundleVersion}`);
        console.log(`  files: ${result.fileCount}`);
        console.log(
          formatPackReport({
            files: result.files,
            decisions: result.decisions,
            packedCount: result.fileCount,
            verbose: opts.verbose === true,
          }),
        );
        for (const warning of result.warnings) {
          console.error(`warning: ${warning}`);
        }
      } catch (err) {
        console.error(formatCliError("pack", cliErrorMessage(err)));
        process.exit(1);
      }
    },
  );

program
  .command("login")
  .description(
    "Sign in to the platform in the browser (OAuth authorization code + PKCE)",
  )
  .option(
    "--platform <url>",
    "Agency backend base URL (else $AEX_PLATFORM_URL, else the `aex config` default, else https://app.agency)",
  )
  .option(
    "--no-browser",
    "For a machine without a browser: print the sign-in URL, then paste the login code the page shows",
  )
  .action(async (opts: { platform?: string; browser: boolean }) => {
    try {
      const platformUrl = await resolvePlatformUrl(opts.platform);
      const identity = await runLogin({
        platformUrl,
        noBrowser: !opts.browser,
      });
      console.log(`\n✓ logged in as @${identity.username} (${identity.email})`);
      const notice = await fetchWelcomeNotice({ platformUrl });
      if (notice) console.log(`\n${notice.join("\n")}`);
    } catch (err) {
      console.error(formatCliError("login", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("logout")
  .description("Revoke the stored platform session and delete credentials")
  .option(
    "--platform <url>",
    "Agency backend base URL (else $AEX_PLATFORM_URL, else the `aex config` default, else https://app.agency)",
  )
  .action(async (opts: { platform?: string }) => {
    try {
      await runLogout({ platformUrl: await resolvePlatformUrl(opts.platform) });
    } catch (err) {
      console.error(formatCliError("logout", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("clear")
  .description("Archive local development chats on the platform")
  .option(
    "--platform <url>",
    "Platform origin (default: $AEX_PLATFORM_URL, then the config, then the default platform)",
  )
  .action(async (opts: { platform?: string }) => {
    try {
      const platformUrl = await resolvePlatformUrl(opts.platform);
      const client = createAuthenticatedAppClient(platformUrl);
      const { archivedCount } = await client.archiveLocalDevChats();
      const noun = archivedCount === 1 ? "chat" : "chats";
      console.log(
        archivedCount === 0
          ? "No local chats to archive."
          : `Archived ${archivedCount} local ${noun}.`,
      );
    } catch (err) {
      console.error(formatCliError("clear", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("whoami")
  .description("Print the signed-in account")
  .option("--json", "Print the account and namespaces as JSON")
  .option(
    "--platform <url>",
    "Agency backend base URL (else $AEX_PLATFORM_URL, else the `aex config` default, else https://app.agency)",
  )
  .action(async (opts: { platform?: string; json?: boolean }) => {
    try {
      const identity = await runWhoami({
        platformUrl: await resolvePlatformUrl(opts.platform),
      });
      if (opts.json) console.log(JSON.stringify(identity, null, 2));
      else printIdentity(identity);
    } catch (err) {
      console.error(formatCliError("whoami", cliErrorMessage(err)));
      process.exit(1);
    }
  });

/** Prints the signed-in account and its namespace memberships. */
function printIdentity(identity: Awaited<ReturnType<typeof runWhoami>>): void {
  console.log(`@${identity.username} (${identity.email})`);
  if (identity.namespaces.length === 0) {
    return;
  }
  console.log("namespaces:");
  for (const ns of identity.namespaces) {
    const label = ns.kind === "personal" ? "personal" : ns.role;
    console.log(`  @${ns.handle} (${label})`);
  }
}

const CONFIG_KEY_HELP = {
  pic: {
    about:
      "default PIC profile for aex run (agency or a local name from aex pic list)",
    unset: "using agency",
  },
  platform: {
    about:
      "default backend origin when --platform and $AEX_PLATFORM_URL are not set",
    unset: "using $AEX_PLATFORM_URL or the built-in default",
  },
  chat: {
    about: "web chat page `aex run --chat` opens when $AEX_CHAT_URL is not set",
    unset: "using $AEX_CHAT_URL or the platform's web app",
  },
  image: {
    about:
      "default agrt OCI image `aex run` boots when --image and $AEX_IMAGE are not set",
    unset: "using $AEX_IMAGE or the built-in default image",
  },
  "scene-renderer": {
    about: `default --scene-renderer for \`aex chat\` and \`aex run --tui\` when $AEX_SCENE_RENDERER is not set (${SCENE_RENDERER_MODES.join(", ")})`,
    unset: "using $AEX_SCENE_RENDERER or auto",
  },
} satisfies Record<ConfigKey, { about: string; unset: string }>;

const config = program
  .command("config")
  .description("Inspect or change CLI configuration (~/.config/aex)")
  .option("--json", "Print the config values and file path as JSON", false)
  .action(async (opts: { json: boolean }) => {
    const values: Record<string, string | null> = {};
    try {
      for (const key of CONFIG_KEYS) {
        values[key] = await getConfigValue(key);
      }
    } catch (error) {
      console.error(formatCliError("config", cliErrorMessage(error)));
      process.exitCode = 1;
      return;
    }
    if (opts.json) {
      console.log(
        JSON.stringify(
          { path: configPath(), picPath: configPath("pic"), values },
          null,
          2,
        ),
      );
      return;
    }
    for (const key of CONFIG_KEYS) {
      console.log(`${key} = ${values[key] ?? "(unset)"}`);
      console.log(`  ${CONFIG_KEY_HELP[key].about}`);
    }
    console.log(`\nfile: ${configPath()}`);
    console.log(`PIC profiles: ${configPath("pic")}`);
    console.log("set a value with: aex config set <key> <value>");
    console.log("clear a value with: aex config unset <key>");
  });

config
  .command("get")
  .description(`Print a configuration value (${CONFIG_KEYS.join(", ")})`)
  .argument("[key]", "Configuration key", "platform")
  .option("--json", "Print the key and value as JSON")
  .action(async (key: string, options: { json?: boolean }) => {
    try {
      const configKey = parseConfigKey(key);
      const value = await getConfigValue(configKey);
      if (options.json || config.opts<{ json?: boolean }>().json) {
        console.log(JSON.stringify({ key: configKey, value }, null, 2));
        return;
      }
      console.log(value ?? `(unset — ${CONFIG_KEY_HELP[configKey].unset})`);
    } catch (err) {
      console.error(formatCliError("config get", cliErrorMessage(err)));
      process.exit(1);
    }
  });

config
  .command("set")
  .description(
    `Set a configuration value (${CONFIG_KEYS.join(", ")}; platform is also written by \`aex login\`)`,
  )
  .argument("<key>", "Configuration key")
  .argument("<value>", "New value")
  .action(async (key: string, value: string) => {
    try {
      const configKey = parseConfigKey(key);
      const result = await setConfigValue(configKey, value);
      console.log(`${configKey} = ${result.value}`);
    } catch (err) {
      console.error(formatCliError("config set", cliErrorMessage(err)));
      process.exit(1);
    }
  });

config
  .command("unset")
  .description(`Clear a configuration value (${CONFIG_KEYS.join(", ")})`)
  .argument("<key>", "Configuration key")
  .action(async (key: string) => {
    try {
      const configKey = parseConfigKey(key);
      await unsetConfigValue(configKey);
      console.log(
        configKey === "pic"
          ? "pic = agency (default)"
          : `${configKey} = (unset)`,
      );
    } catch (err) {
      console.error(formatCliError("config unset", cliErrorMessage(err)));
      process.exit(1);
    }
  });

registerRuntimeConfiguration(program, config);

program
  .command("publish")
  .description(
    "Pack, check, and publish an agent bundle to the platform (requires `aex login`)",
  )
  .argument(
    "[dir-or-bundle]",
    "Agent source directory or a packed .axe bundle",
    ".",
  )
  .option(
    "--public",
    "Publish as public: listed, and anyone can use it on the platform, but only your namespace can download its bundle",
    false,
  )
  .option(
    "--open",
    "Publish as open: public, and anyone can also download its bundle",
    false,
  )
  .option(
    "--to <handle>",
    "Namespace to publish into (a team handle from `aex whoami`; defaults to your personal namespace)",
  )
  .option(
    "--note <text>",
    "Release note for this version (plain text, up to 2000 characters; the index may show it on a public agent's release post)",
  )
  .option(
    "--platform <url>",
    "Agency backend base URL (else $AEX_PLATFORM_URL, else the `aex config` default, else https://app.agency)",
  )
  .action(
    async (
      input: string,
      opts: {
        public: boolean;
        open: boolean;
        to?: string;
        note?: string;
        platform?: string;
      },
    ) => {
      try {
        const result = await runPublish({
          input,
          public: opts.public,
          open: opts.open,
          to: opts.to,
          note: opts.note,
          platformUrl: await resolvePlatformUrl(opts.platform),
        });
        console.log(`\n✓ published ${result.name}@${result.version}`);
        console.log(`  namespace:  @${result.namespaceHandle}`);
        console.log(`  author:     @${result.ownerUsername}`);
        console.log(`  id:         ${result.agentId}`);
        console.log(`  visibility: ${result.visibility}`);
        console.log(`  page:       ${result.pageUrl}`);
        console.log(`  manage:     ${result.webUrl}`);
        for (const line of inviteLines(result)) console.log(line);
      } catch (err) {
        console.error(formatCliError("publish", cliErrorMessage(err)));
        process.exit(1);
      }
    },
  );

program
  .command("check")
  .description("Check a bundle's integrity (checksums vs lockfile)")
  .argument(
    "<bundle>",
    "Path or http(s):// URL to .axe bundle, or an agent folder",
  )
  .option("--json", "Print integrity results and warnings as JSON")
  .action(async (bundle: string, opts: { json?: boolean }) => {
    try {
      const result = await runCheck({ bundlePath: bundle });
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2));
        return;
      }
      for (const line of checkSummaryLines(result)) console.log(line);
      for (const warning of result.warnings) {
        console.error(`warning: ${warning}`);
      }
    } catch (err) {
      if (opts.json)
        console.log(
          JSON.stringify({ ok: false, error: cliErrorMessage(err) }, null, 2),
        );
      else console.error(formatCliError("check", cliErrorMessage(err)));
      process.exitCode = 1;
    }
  });

program
  .command("inspect")
  .description("Print lockfile contents from a bundle without checking it")
  .argument("<bundle>", "Path or http(s):// URL to .axe bundle")
  .option("--json", "Print the full lockfile as JSON")
  .action(async (bundle: string, opts: { json?: boolean }) => {
    try {
      const { lockfile } = await runInspect(bundle);
      if (opts.json) {
        console.log(JSON.stringify(lockfile, null, 2));
        return;
      }
      console.log(`${lockfile.bundle.name}@${lockfile.bundle.version}`);
      console.log(`  manifest_version: ${lockfile.bundle.manifest_version}`);
      console.log(`  lockfile_version: ${lockfile.lockfile_version}`);
      console.log(`  files:`);
      for (const f of lockfile.files) {
        console.log(
          `    ${f.sha256.slice(0, 12)}…  ${f.size.toString().padStart(8)}  ${f.path}`,
        );
      }
    } catch (err) {
      console.error(formatCliError("inspect", cliErrorMessage(err)));
      process.exit(1);
    }
  });

/** Both forms of the session listing share output and exit behavior. */
async function showSessions(opts: { json?: boolean }) {
  try {
    const list = await listSavedSessions();
    console.log(
      opts.json || sessions.opts<{ json?: boolean }>().json
        ? JSON.stringify(list, null, 2)
        : formatSessionTable(list),
    );
  } catch (err) {
    console.error(formatCliError("sessions", cliErrorMessage(err)));
    process.exitCode = 1;
  }
}

const sessions = program
  .command("sessions")
  .description("List, remove, or prune saved local sessions (~/.aex/sessions)")
  .option("--json", "Print sessions as JSON")
  .action(showSessions);

sessions
  .command("ls")
  .description("List saved local sessions")
  .option("--json", "Print sessions as JSON")
  .action(showSessions);

sessions
  .command("rm")
  .description("Delete a saved session by id or unambiguous prefix")
  .argument("<session-id>", "Session id or prefix")
  .action(async (sessionId: string) => {
    try {
      const removed = await removeSavedSession(sessionId);
      console.log(
        `${style.green("✓")} removed ${removed.meta.sessionId} (${removed.meta.agent.name}, ${formatBytes(removed.sizeBytes)})`,
      );
    } catch (err) {
      console.error(formatCliError("sessions rm", cliErrorMessage(err)));
      process.exit(1);
    }
  });

sessions
  .command("prune")
  .description("Delete saved sessions older than N days (default 30)")
  .option("--days <n>", "Delete sessions not used in the last N days", "30")
  .option("--all", "Delete all saved sessions", false)
  .action(async (opts: { days: string; all: boolean }) => {
    try {
      const days = Number(opts.days);
      if (!opts.all && (!Number.isFinite(days) || days < 0)) {
        throw new Error(
          `--days must be a non-negative number (got ${opts.days})`,
        );
      }
      const { removed, reclaimedBytes } = await pruneSavedSessions({
        days,
        all: opts.all,
      });
      if (removed.length === 0) {
        console.log("No matching sessions to prune.");
        return;
      }
      const noun = removed.length === 1 ? "session" : "sessions";
      console.log(
        `${style.green("✓")} pruned ${removed.length} ${noun} (${formatBytes(reclaimedBytes)} reclaimed)`,
      );
    } catch (err) {
      console.error(formatCliError("sessions prune", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("apple-vm")
  .description("Set up Rosetta for AMD64 agents on Apple silicon")
  .command("install")
  .description("Install the helper, ARM64 kernel and a pinned AMD64 guest disk")
  .option(
    "--kernel <path>",
    "Use a trusted local ARM64 Image instead of downloading the Kata archive (697 MB)",
  )
  .option("--image <ref>", "Multi-platform agrt index pinned by SHA-256")
  .action(async (opts: { kernel?: string; image?: string }) => {
    try {
      const { installAppleVm } = await import("./src/cli/appleInstall");
      await installAppleVm(opts);
    } catch (err) {
      console.error(formatCliError("apple-vm install", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("scenes")
  .description("Set up the browser for interactive scenes")
  .command("install")
  .description(
    "Install the Chromium version aex needs for terminal and desktop scenes",
  )
  .option(
    "--dry-run",
    "Show download URLs and installation paths without downloading",
    false,
  )
  .option(
    "--json",
    "Print the Chromium installer preview as JSON (requires --dry-run)",
  )
  .action((opts: { dryRun: boolean; json?: boolean }) => {
    try {
      if (opts.json && !opts.dryRun)
        throw new Error("Use --dry-run with --json to preview the download.");
      const preview = installSceneBrowser(opts.dryRun, opts.json);
      if (opts.json)
        console.log(JSON.stringify({ browser: "chromium", preview }, null, 2));
      if (!opts.dryRun) {
        console.log(
          "Chromium installed. Return to your chat and press Ctrl+] to retry.",
        );
        if (process.env.SCENE_CHROMIUM)
          console.log(
            "SCENE_CHROMIUM overrides this installation. Unset it before starting aex to use the installed browser.",
          );
      }
    } catch (err) {
      console.error(formatCliError("scenes install", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("skills")
  .description("Set up the build-agent skill for coding agents")
  .command("install")
  .description(
    "Link the build-agent skill into ~/.claude/skills and ~/.agents/skills",
  )
  .option(
    "--dry-run",
    "Show what would be linked without changing anything",
    false,
  )
  .option("--json", "Print the report as JSON (requires --dry-run)")
  .action(async (opts: { dryRun: boolean; json?: boolean }) => {
    try {
      if (opts.json && !opts.dryRun)
        throw new Error("Use --dry-run with --json to preview the links.");
      const { installSkills, formatSkillsReport } = await import(
        "./src/cli/skills"
      );
      const report = await installSkills({ dryRun: opts.dryRun });
      console.log(
        opts.json
          ? JSON.stringify(report, null, 2)
          : formatSkillsReport(report),
      );
    } catch (err) {
      console.error(formatCliError("skills install", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("doctor")
  .description(
    "Check local auth, config, microsandbox runtime, and scene setup",
  )
  .option(
    "--platform <url>",
    "Agency backend base URL (else $AEX_PLATFORM_URL, else config, else default)",
  )
  .option("--json", "Print diagnostics as JSON", false)
  .action(async (opts: { platform?: string; json: boolean }) => {
    try {
      const checks = await runDoctor({ platform: opts.platform });
      if (opts.json) {
        console.log(JSON.stringify(checks, null, 2));
      } else {
        console.log(formatDoctorReport(checks));
      }
      if (checks.some((c) => c.status === "fail")) {
        process.exitCode = 1;
      }
    } catch (err) {
      console.error(formatCliError("doctor", cliErrorMessage(err)));
      process.exit(1);
    }
  });

program
  .command("completion")
  .description("Print a shell completion script (zsh, bash, or fish)")
  .argument("<shell>", "Target shell: zsh, bash, or fish")
  .option("--json", "Print the shell name and completion script as JSON")
  .action((shell: string, opts: { json?: boolean }) => {
    try {
      const parsed = parseCompletionShell(shell);
      const script = generateCompletionScript(parsed);
      if (opts.json)
        console.log(JSON.stringify({ shell: parsed, script }, null, 2));
      else process.stdout.write(script);
    } catch (err) {
      console.error(formatCliError("completion", cliErrorMessage(err)));
      process.exit(1);
    }
  });

// The kit deprecation line (src/cli/kitNotice.ts): once, before parsing, so
// `--help`, `--version`, parse errors and commands that exit on their own all
// print it. It makes no request.
const kitNotice = await kitDeprecationNotice(process.argv.slice(2));
if (kitNotice) console.error(kitNotice);

// The newer-version line for an npm install (src/cli/updateCheck.ts). It also
// prints before the command: `run` and `chat` end with `process.exit`.
// Nothing in the check may stop a command (with no home folder it throws).
const update = await checkForUpdate({ version: CLI_VERSION }).catch(() => {});
if (update?.notice) console.error(update.notice);

program.parseAsync(process.argv);
