// Launch permission selection for platform-mode `aex run` — the CLI
// counterpart of the web's permission preview dialog.
//
// Resolution order (first match wins):
//   1. Explicit `--grants` / `--mcp` flags — non-interactive, exact.
//   2. `--yes` — grant everything the manifest requests and enable every
//      optional MCP requirement. Never anything the manifest did not request.
//   3. A TTY: the connector prompts (optional MCP requirements, then an
//      "other connectors" gate for the owner's connectors the manifest did not
//      name), then ONE gate, "Give access before the agent asks?", default no.
//      It is the CLI's Advanced section: a yes opens a [y/N] prompt per
//      requested grant (default no), then an "also available" gate for the
//      grants the manifest did NOT request.
//   4. No TTY and no flags — model tokens and owned memory (plus any
//      connectors named by `--connector`), with a stderr note.
//
// A capability the launch does not grant is still requestable: the agent asks
// the first time it needs it, and the run shows the request (the terminal
// prompt, or with no TTY a link to the web chat). So the common launch grants
// only the base, and pre-granting is the opt-in step.
//
// Every launch is allow-once, and nothing is remembered: each grant belongs to
// the run's own chat, so a later run asks again.
//
// Internet access is a launch setting, not a grant (axe/specs/file-format.md
// §5.1): a `"none"` agent runs with internet off unless the owner turns it on
// with `--internet`, or answers yes to its own question in a TTY (asked on the
// same interactive path as the grants, default no). A `"*"` agent has
// internet already, so nothing is asked or sent.
//
// `--connector <name-or-id>` (already resolved to ids by the caller) rides
// every path: explicit flags, --yes, the prompt (which skips connectors the
// flag already named), and the no-TTY fallback.
//
// The manifest's request is the agent's disclosure and sets the defaults; it is
// not a ceiling: the owner may add capabilities it did not request.
// The backend normalizes every selection; this module is UX, not a permission
// boundary. All I/O rides an injectable seam so tests can script the
// conversation.

import { createInterface } from "node:readline/promises";
import type { AgentMcpRequirements } from "@axe-protocol/core";
import type {
  MemoryGrant,
  PayGrant,
  UserSummaryGrant,
  WebGrant,
} from "./runtimeSession";
import { type PickItem, pickInteractive } from "./termUi";

/** Injectable terminal seam for the prompt. */
export interface PromptIO {
  isTTY: boolean;
  /** Asks one question and resolves with the raw line the user typed. */
  ask(question: string): Promise<string>;
  /** Optional arrow-key selector on interactive TTYs. */
  pick?(
    title: string,
    items: readonly PickItem[],
    options?: { searchable?: boolean },
  ): Promise<string | undefined>;
  say(message: string): void;
  warn(message: string): void;
  /** Releases the underlying readline, when one was opened. */
  close(): void;
}

/** The real terminal: readline over stdin/stdout, opened lazily. */
export function defaultPromptIO(): PromptIO {
  let readline: ReturnType<typeof createInterface> | null = null;
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const io: PromptIO = {
    isTTY,
    ask(question) {
      readline ??= createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      return readline.question(question);
    },
    say(message) {
      console.log(message);
    },
    warn(message) {
      console.warn(message);
    },
    close() {
      readline?.close();
      readline = null;
    },
  };
  if (isTTY) {
    io.pick = async (title, items, options) => {
      // Close readline if open so raw-mode keypresses don't fight it.
      if (readline) {
        readline.close();
        readline = null;
      }
      return pickInteractive(title, items, options);
    };
  }
  return io;
}

/** Everything the selection needs to know about this launch. */
export interface LaunchPermissionInputs {
  /** Memory grants the bundle's manifest requests. */
  requestedMemory: MemoryGrant[];
  /** Web grants the bundle's manifest requests. */
  requestedWeb: WebGrant[];
  /** User-summary grants the bundle's manifest requests. */
  requestedUserSummary: UserSummaryGrant[];
  /** Pay grants the bundle's manifest requests. */
  requestedPay: PayGrant[];
  /** Manifest MCP requirements (published or local manifest alike). */
  mcpRequirements: AgentMcpRequirements;
  /**
   * The owner's active connectors the manifest did not name, for the "other
   * connectors" group. Omitted = none known (the list could not be loaded).
   */
  otherConnectors?: Array<{ id: string; name: string }>;
  /**
   * True for agent-less local runs. The manifest is unverified, so EVERY
   * declared connector needs explicit per-run consent (required ones too),
   * and `--allow-manifest-mcps` is the only prompt bypass for MCP.
   */
  agentless: boolean;
  /** The manifest's `network`: `"*"` (internet on) or `"none"` (off). */
  network: "*" | "none";
  flags: {
    /** `--internet`: turn internet on for a `"none"` agent. */
    internet?: boolean;
    grants?: string;
    mcp?: string;
    yes?: boolean;
    allowManifestMcps?: boolean;
    /** `--connector` arguments, already resolved to connector ids. */
    connector?: string[];
    /** `--configure`: interactively prompt for optional pre-grants, other connectors, and internet. */
    configure?: boolean;
  };
}

/** The resolved launch selection, ready for the mint request. */
export interface LaunchPermissionSelection {
  memory: MemoryGrant[];
  web: WebGrant[];
  userSummary: UserSummaryGrant[];
  pay: PayGrant[];
  mcpKeys: string[];
  /** Owner-added connector ids (flag + prompted, deduped). */
  connectorIds: string[];
  /** True when the owner turned internet on for a `"none"` agent. Always
   * false for a `"*"` agent, whose internet comes from its manifest. */
  internet: boolean;
}

const VALID_GRANTS: ReadonlySet<string> = new Set([
  "owned",
  "shared",
  "web:search",
  "web:fetch",
  "userSummary:read",
  "pay:spend",
]);

const GRANT_DESCRIPTIONS = {
  owned: "Remember things from its own chats with you.",
  shared:
    "Read everything your agents remember, including each other's memories.",
} satisfies Record<MemoryGrant, string>;

/** The memory grants in increasing breadth — the two-value ladder. */
const MEMORY_GRANT_LADDER: MemoryGrant[] = ["owned", "shared"];

/** One verb the owner may add beyond the manifest's request, with its copy. */
interface OwnerAddableVerb {
  /** The `--grants` spelling (`shared`, `web:search`, …). */
  label: string;
  description: string;
  apply(selection: ParsedGrants): void;
}

/**
 * The verbs the manifest did not request — what "Give this agent more" offers.
 * Memory lists only the ladder grants ABOVE the requested one; the other
 * families are a plain difference. Same rule as the web dialog's
 * `ownerAddableGrants`.
 */
function ownerAddableVerbs(inputs: LaunchPermissionInputs): OwnerAddableVerb[] {
  const requestedTier = Math.max(
    -1,
    ...inputs.requestedMemory.map((grant) =>
      MEMORY_GRANT_LADDER.indexOf(grant),
    ),
  );
  const verbs: OwnerAddableVerb[] = [];
  for (const grant of MEMORY_GRANT_LADDER) {
    if (
      grant === "shared" &&
      MEMORY_GRANT_LADDER.indexOf(grant) > requestedTier
    ) {
      verbs.push({
        label: grant,
        description: GRANT_DESCRIPTIONS[grant],
        apply: (selection) => selection.memory.push(grant),
      });
    }
  }
  if (!inputs.requestedWeb.includes("search")) {
    verbs.push({
      label: "web:search",
      description: "search the web during this conversation",
      apply: (selection) => selection.web.push("search"),
    });
  }
  if (!inputs.requestedWeb.includes("fetch")) {
    verbs.push({
      label: "web:fetch",
      description:
        "read web pages through Agency (each site still needs your approval)",
      apply: (selection) => selection.web.push("fetch"),
    });
  }
  if (!inputs.requestedUserSummary.includes("read")) {
    verbs.push({
      label: "userSummary:read",
      description: "share your user summary (a short summary about you)",
      apply: (selection) => selection.userSummary.push("read"),
    });
  }
  if (!inputs.requestedPay.includes("spend")) {
    verbs.push({
      label: "pay:spend",
      description:
        "buy paid services with Agency funds (each vendor still needs your approval)",
      apply: (selection) => selection.pay.push("spend"),
    });
  }
  return verbs;
}

/** The grant families `--grants` can name, split for the mint request. */
export interface ParsedGrants {
  memory: MemoryGrant[];
  web: WebGrant[];
  userSummary: UserSummaryGrant[];
  pay: PayGrant[];
}

/**
 * Parses `--grants`: a comma-separated grant list (memory tiers `owned` /
 * `shared` plus `web:search`, `web:fetch`, `userSummary:read`, and
 * `pay:spend`), or `none`
 * for no optional grants (owned memory remains available). Absent means "not specified" (null), which
 * lets the caller fall through to the prompt. Unknown names fail fast with the
 * valid vocabulary.
 */
export function parseGrantsFlag(raw: string | undefined): ParsedGrants | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") {
    return null;
  }
  if (trimmed === "none") {
    return { memory: [], web: [], userSummary: [], pay: [] };
  }
  const grants = trimmed.split(",").map((grant) => grant.trim());
  for (const grant of grants) {
    if (!VALID_GRANTS.has(grant)) {
      throw new Error(
        `--grants: unknown grant ${JSON.stringify(grant)}; valid: owned, shared, web:search, web:fetch, userSummary:read, pay:spend (or "none")`,
      );
    }
  }
  return {
    memory: grants.filter(
      (grant): grant is MemoryGrant => grant === "owned" || grant === "shared",
    ),
    web: [
      ...(grants.includes("web:search") ? (["search"] as const) : []),
      ...(grants.includes("web:fetch") ? (["fetch"] as const) : []),
    ],
    userSummary: grants.includes("userSummary:read") ? ["read"] : [],
    pay: grants.includes("pay:spend") ? ["spend"] : [],
  };
}

/** Parses `--mcp` into manifest requirement keys (comma-separated). */
export function parseMcpFlag(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  return trimmed
    .split(",")
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
}

/** The manifest's optional HTTP MCP requirement keys (the selectable set). */
function optionalHttpMcpKeys(requirements: AgentMcpRequirements): string[] {
  return Object.entries(requirements)
    .filter(
      ([, requirement]) => requirement.type === "http" && !requirement.required,
    )
    .map(([key]) => key);
}

/** The manifest's required HTTP MCP requirement keys (always enforced). */
function requiredHttpMcpKeys(requirements: AgentMcpRequirements): string[] {
  return Object.entries(requirements)
    .filter(
      ([, requirement]) => requirement.type === "http" && requirement.required,
    )
    .map(([key]) => key);
}

/** Every HTTP MCP requirement key (the --allow-manifest-mcps selection). */
function allHttpMcpKeys(requirements: AgentMcpRequirements): string[] {
  return Object.entries(requirements)
    .filter(([, requirement]) => requirement.type === "http")
    .map(([key]) => key);
}

/**
 * The MCP selection for the explicit-flags path. Explicit flags are EXACT:
 * `--grants` alone must never widen into MCP connectors the user did not
 * name. Only the dedicated `--allow-manifest-mcps` bypass adds the manifest's
 * declarations here.
 */
function explicitMcpSelection(
  explicitMcp: string[],
  inputs: LaunchPermissionInputs,
): string[] {
  if (explicitMcp.length > 0) {
    return explicitMcp;
  }
  return inputs.flags.allowManifestMcps
    ? allHttpMcpKeys(inputs.mcpRequirements)
    : [];
}

/**
 * The MCP selection when no key is asked interactively: everything declared
 * with `--allow-manifest-mcps`; otherwise the manifest's optional keys for a
 * published run (required ones are enforced server-side) and NOTHING for an
 * agent-less run, whose unverified manifest gets no key without explicit
 * consent.
 */
function unpromptedMcpSelection(inputs: LaunchPermissionInputs): string[] {
  if (inputs.flags.allowManifestMcps) {
    return allHttpMcpKeys(inputs.mcpRequirements);
  }
  return inputs.agentless ? [] : optionalHttpMcpKeys(inputs.mcpRequirements);
}

/** True for an empty line (accept the default) or an explicit yes. */
function isYes(line: string, defaultYes: boolean): boolean {
  const normalized = line.trim().toLowerCase();
  if (normalized === "") return defaultYes;
  return normalized === "y" || normalized === "yes";
}

/** The connector ids `--connector` names, de-duplicated. */
function flagConnectorIds(inputs: LaunchPermissionInputs): string[] {
  return uniqueIds(inputs.flags.connector ?? []);
}

/** De-duplicates ids while preserving order. */
function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/** Adds owned memory to every launch, including the flag paths. */
export async function resolveLaunchPermissions(
  inputs: LaunchPermissionInputs,
  io: PromptIO = defaultPromptIO(),
): Promise<LaunchPermissionSelection> {
  const selected = await resolveOptionalLaunchPermissions(inputs, io);
  return {
    ...selected,
    memory: selected.memory.includes("shared") ? ["shared"] : ["owned"],
  };
}

/**
 * The owner's internet choice on the paths that ask nothing: `--internet`
 * turns it on for a `"none"` agent; otherwise it stays as the manifest says.
 */
function flagInternet(inputs: LaunchPermissionInputs): boolean {
  return inputs.network === "none" && inputs.flags.internet === true;
}

/**
 * The terminal question for a `"none"` agent, default no. Skipped when
 * `--internet` already answered it or the manifest turns internet on.
 */
async function promptInternet(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<boolean> {
  if (inputs.network !== "none") return false;
  if (inputs.flags.internet === true) return true;
  const answer = await io.ask(
    "Turn on internet access? (no = it reaches only Agency, and reads web pages through Agency) [y/N] ",
  );
  return isYes(answer, false);
}

/**
 * Resolves the launch permission selection per the module's resolution order.
 * Flags always win. An agent-less run grants MCP only through explicit
 * consent: the per-connector prompt, an explicit `--mcp` list, or
 * `--allow-manifest-mcps`.
 */
async function resolveOptionalLaunchPermissions(
  inputs: LaunchPermissionInputs,
  io: PromptIO = defaultPromptIO(),
): Promise<LaunchPermissionSelection> {
  const explicitGrants = parseGrantsFlag(inputs.flags.grants);
  const explicitMcp = parseMcpFlag(inputs.flags.mcp);

  if (explicitGrants !== null || explicitMcp.length > 0) {
    return explicitFlagSelection(explicitGrants, explicitMcp, inputs);
  }

  if (inputs.flags.yes) {
    return grantEverythingRequested(inputs);
  }

  if (io.isTTY) {
    return promptInteractively(inputs, io);
  }

  return headlessSelection(inputs, io);
}

/**
 * The no-TTY, no-flags fallback: model tokens and owned memory, plus whatever
 * `--allow-manifest-mcps` and `--connector` named explicitly. The note must
 * match the mint request: a run that attaches `--connector` ids is not
 * "model tokens only". It also says that the agent can still ask for the rest
 * during the run, and where those requests appear.
 */
function headlessSelection(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): LaunchPermissionSelection {
  const mcpKeys = inputs.flags.allowManifestMcps
    ? allHttpMcpKeys(inputs.mcpRequirements)
    : [];
  const connectorIds = flagConnectorIds(inputs);
  const connectorSuffix =
    connectorIds.length > 0
      ? ` plus ${connectorIds.length} connector${connectorIds.length === 1 ? "" : "s"} from --connector`
      : "";
  io.warn(
    "note: no TTY and no --grants/--yes — launching with model tokens and owned memory" +
      `${mcpKeys.length > 0 ? "" : " (no MCP)"}${connectorSuffix}. ` +
      "The agent can still ask for web search, shared memory, payments and the rest " +
      "during the run; each request prints a link to answer it in the web chat.",
  );
  return {
    memory: [],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys,
    connectorIds,
    internet: flagInternet(inputs),
  };
}

/** The exact selection the explicit `--grants` / `--mcp` flags name. */
function explicitFlagSelection(
  explicitGrants: ParsedGrants | null,
  explicitMcp: string[],
  inputs: LaunchPermissionInputs,
): LaunchPermissionSelection {
  return {
    memory: explicitGrants?.memory ?? [],
    web: explicitGrants?.web ?? [],
    userSummary: explicitGrants?.userSummary ?? [],
    pay: explicitGrants?.pay ?? [],
    mcpKeys: explicitMcpSelection(explicitMcp, inputs),
    connectorIds: flagConnectorIds(inputs),
    internet: flagInternet(inputs),
  };
}

/**
 * The `--yes` selection: everything the manifest requests — and nothing it
 * did not. Owner-added extras need an explicit `--grants` / `--connector`.
 */
function grantEverythingRequested(
  inputs: LaunchPermissionInputs,
): LaunchPermissionSelection {
  return {
    memory: inputs.requestedMemory,
    web: inputs.requestedWeb,
    userSummary: inputs.requestedUserSummary,
    pay: inputs.requestedPay,
    mcpKeys: unpromptedMcpSelection(inputs),
    connectorIds: flagConnectorIds(inputs),
    internet: flagInternet(inputs),
  };
}

/**
 * The terminal launch: prompts for manifest MCP connectors when declared.
 * By default, skips the pre-grant ("Advanced"), "other connectors", and
 * internet prompts because capabilities are requested just-in-time during the
 * run. Passing `--configure` opens those interactive prompts upfront.
 */
async function promptInteractively(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<LaunchPermissionSelection> {
  try {
    const mcpKeys = await promptMcpConsent(inputs, io);
    if (!inputs.flags.configure) {
      return {
        memory: [],
        web: [],
        userSummary: [],
        pay: [],
        mcpKeys,
        connectorIds: flagConnectorIds(inputs),
        internet: flagInternet(inputs),
      };
    }
    const connectorIds = uniqueIds([
      ...flagConnectorIds(inputs),
      ...(await promptOtherConnectors(inputs, io)),
    ]);
    const granted = await promptAdvancedGrants(inputs, io);
    const internet = await promptInternet(inputs, io);
    return { ...granted, mcpKeys, connectorIds, internet };
  } finally {
    io.close();
  }
}

/** The requested optional grants, as `--grants` spells them, for the gate. */
function requestedGrantLabels(inputs: LaunchPermissionInputs): string[] {
  return [
    ...inputs.requestedMemory.filter((grant) => grant === "shared"),
    ...inputs.requestedWeb.map((grant) => `web:${grant}`),
    ...inputs.requestedUserSummary.map((grant) => `userSummary:${grant}`),
    ...inputs.requestedPay.map((grant) => `pay:${grant}`),
  ];
}

/**
 * The CLI's Advanced section: one gate question, default no. A no grants
 * nothing beyond the base; the agent asks for each capability the first time
 * it needs it. A yes walks the requested grants, then the "also available"
 * group.
 */
async function promptAdvancedGrants(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<ParsedGrants> {
  const none: ParsedGrants = { memory: [], web: [], userSummary: [], pay: [] };
  const requested = requestedGrantLabels(inputs);
  const addable = ownerAddableVerbs(inputs);
  if (requested.length === 0 && addable.length === 0) {
    return none;
  }
  const offered =
    requested.length > 0
      ? `${requested.join(", ")}${addable.length > 0 ? ", …" : ""}`
      : addable.map((verb) => verb.label).join(", ");
  const gate = await io.ask(
    `Give access before the agent asks (${offered})? (no = it asks you the first time it needs each one) [y/N] `,
  );
  if (!isYes(gate, false)) {
    return none;
  }
  const chosen: ParsedGrants = {
    memory: await promptMemoryGrants(inputs, io),
    web: await promptWebGrants(inputs, io),
    userSummary: await promptUserSummaryGrants(inputs, io),
    pay: await promptPayGrants(inputs, io),
  };
  return promptOwnerAddedGrants(inputs, chosen, io);
}

/**
 * The "also available" group: one gate question over the verbs the manifest
 * did not request; when the owner opens it, one [y/N] per verb (default
 * deny). Returns the requested selection with the accepted extras applied.
 */
async function promptOwnerAddedGrants(
  inputs: LaunchPermissionInputs,
  requested: ParsedGrants,
  io: PromptIO,
): Promise<ParsedGrants> {
  const verbs = ownerAddableVerbs(inputs);
  const granted: ParsedGrants = {
    memory: [...requested.memory],
    web: [...requested.web],
    userSummary: [...requested.userSummary],
    pay: [...requested.pay],
  };
  if (verbs.length === 0) {
    return granted;
  }
  const gate = await io.ask(
    `Give this agent more than it asked for (${verbs.map((verb) => verb.label).join(", ")})? [y/N] `,
  );
  if (!isYes(gate, false)) {
    return granted;
  }
  io.say("Also available (not requested by this agent — it may not use them):");
  for (const verb of verbs) {
    const answer = await io.ask(
      `  also allow ${verb.label} — ${verb.description}? [y/N] `,
    );
    if (isYes(answer, false)) {
      verb.apply(granted);
    }
  }
  return granted;
}

/**
 * The "other connectors" group: one gate question over the owner's active
 * connectors the manifest did not name (those `--connector` already named
 * are skipped), then one [y/N] per connector.
 */
async function promptOtherConnectors(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<string[]> {
  const named = new Set(flagConnectorIds(inputs));
  const offered = (inputs.otherConnectors ?? []).filter(
    (connector) => !named.has(connector.id),
  );
  if (offered.length === 0) {
    return [];
  }
  const gate = await io.ask(
    `Attach other connectors (${offered.map((connector) => connector.name).join(", ")})? [y/N] `,
  );
  if (!isYes(gate, false)) {
    return [];
  }
  const ids: string[] = [];
  for (const connector of offered) {
    const answer = await io.ask(
      `  attach connector ${JSON.stringify(connector.name)}? [y/N] `,
    );
    if (isYes(answer, false)) {
      ids.push(connector.id);
    }
  }
  return ids;
}

/** Asks about each manifest-requested web grant. Default NO under "ask on
 * first use": an
 * empty Enter leaves search ungranted, and the agent asks the first time it
 * needs it — matching the web launch dialog, which no longer pre-checks it.
 * The selection is validated server-side either way. */
async function promptWebGrants(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<WebGrant[]> {
  const askable = inputs.requestedWeb;
  const web: WebGrant[] = [];
  if (askable.length === 0) {
    return web;
  }
  for (const grant of askable) {
    const answer = await io.ask(
      `  allow web ${grant} now? (no = it asks you the first time it needs it) [y/N] `,
    );
    if (isYes(answer, false)) {
      web.push(grant);
    }
  }
  return web;
}

/** Asks about each manifest-requested userSummary grant. Default DENY: the user
 * summary is PII, so an empty Enter must never share it — matching memory and
 * the web launch modal, which renders the userSummary box unchecked. */
async function promptUserSummaryGrants(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<UserSummaryGrant[]> {
  const askable = inputs.requestedUserSummary;
  const userSummary: UserSummaryGrant[] = [];
  if (askable.length === 0) {
    return userSummary;
  }
  for (const grant of askable) {
    const answer = await io.ask(
      `  allow userSummary ${grant} — share your user summary (a short userSummary about you)? [y/N] `,
    );
    if (isYes(answer, false)) {
      userSummary.push(grant);
    }
  }
  return userSummary;
}

/** Asks about each manifest-requested pay grant. Default DENY, like shared memory:
 * an empty Enter must never grant spending — pay is opt-in at every surface,
 * unlike web search's default-on. */
async function promptPayGrants(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<PayGrant[]> {
  const askable = inputs.requestedPay;
  const pay: PayGrant[] = [];
  if (askable.length === 0) {
    return pay;
  }
  for (const grant of askable) {
    const answer = await io.ask(
      `  allow pay ${grant} — buy paid services with Agency funds (each vendor still needs your approval)? [y/N] `,
    );
    if (isYes(answer, false)) {
      pay.push(grant);
    }
  }
  return pay;
}

/** Asks only about shared memory. Owned memory is always available. */
async function promptMemoryGrants(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<MemoryGrant[]> {
  const askable = inputs.requestedMemory.filter((grant) => grant === "shared");
  const memory: MemoryGrant[] = [];
  if (askable.length === 0) {
    return memory;
  }
  io.say("This agent requests memory permissions:");
  for (const grant of askable) {
    const answer = await io.ask(
      `  allow ${grant} — ${GRANT_DESCRIPTIONS[grant]}? [y/N] `,
    );
    if (isYes(answer, false)) {
      memory.push(grant);
    }
  }
  return memory;
}

/**
 * Resolves the MCP selection interactively. `--allow-manifest-mcps` accepts
 * everything declared without a question. A published run announces required
 * connectors (the backend enforces them) and asks about each optional one. An
 * agent-less run asks about EVERY declared connector, required or not, with
 * its URL shown — nobody vouched for this manifest, so nothing is enabled
 * without explicit per-connector consent, and nothing is remembered.
 */
async function promptMcpConsent(
  inputs: LaunchPermissionInputs,
  io: PromptIO,
): Promise<string[]> {
  const requirements = inputs.mcpRequirements;
  if (inputs.flags.allowManifestMcps) {
    return acceptAllManifestMcps(requirements, io);
  }
  if (inputs.agentless) {
    return promptAgentlessMcpConsent(requirements, io);
  }
  return promptPublishedMcpConsent(requirements, io);
}

/** The --allow-manifest-mcps path: announce and select everything declared. */
function acceptAllManifestMcps(
  requirements: AgentMcpRequirements,
  io: PromptIO,
): string[] {
  const all = allHttpMcpKeys(requirements);
  if (all.length > 0) {
    io.say(
      `Enabling every manifest MCP connector (--allow-manifest-mcps): ${all.join(", ")}`,
    );
  }
  return all;
}

/** Asks about EVERY declared connector of an unpublished bundle, URL shown. */
async function promptAgentlessMcpConsent(
  requirements: AgentMcpRequirements,
  io: PromptIO,
): Promise<string[]> {
  const keys = allHttpMcpKeys(requirements);
  if (keys.length > 0) {
    io.say(
      "This UNPUBLISHED bundle declares MCP connectors. Each one you allow " +
        "can reach that service with your already-connected credentials:",
    );
  }
  const mcpKeys: string[] = [];
  for (const key of keys) {
    const requirement = requirements[key];
    const url = requirement?.type === "http" ? requirement.url : "";
    const answer = await io.ask(
      `  allow MCP connector "${key}" (${url})? [y/N] `,
    );
    if (isYes(answer, false)) {
      mcpKeys.push(key);
    }
  }
  return mcpKeys;
}

/** Announces required connectors and asks about each optional one. */
async function promptPublishedMcpConsent(
  requirements: AgentMcpRequirements,
  io: PromptIO,
): Promise<string[]> {
  const required = requiredHttpMcpKeys(requirements);
  if (required.length > 0) {
    io.say(`Required MCP connectors (always on): ${required.join(", ")}`);
  }
  const mcpKeys: string[] = [];
  for (const key of optionalHttpMcpKeys(requirements)) {
    const answer = await io.ask(
      `  enable optional MCP connector "${key}"? [y/N] `,
    );
    if (isYes(answer, false)) {
      mcpKeys.push(key);
    }
  }
  return mcpKeys;
}
