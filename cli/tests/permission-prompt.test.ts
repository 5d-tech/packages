// Tests for the launch permission selection (src/cli/permissionPrompt.ts):
// flag parsing, the flags → --yes → prompt (one Advanced gate) → tokens-only
// resolution order, the agent-less cap, and the scripted interactive walk.

import { expect, test } from "bun:test";
import type { AgentMcpRequirements } from "@axe-protocol/core";
import {
  type LaunchPermissionInputs,
  type PromptIO,
  parseGrantsFlag,
  parseMcpFlag,
  resolveLaunchPermissions,
} from "../src/cli/permissionPrompt";

/** A scripted terminal: answers questions in order, records everything. */
function scriptedIO(
  answers: string[],
  isTTY = true,
): PromptIO & {
  asked: string[];
  said: string[];
  warned: string[];
  closeCalls: string[];
} {
  const asked: string[] = [];
  const said: string[] = [];
  const warned: string[] = [];
  const closeCalls: string[] = [];
  return {
    isTTY,
    asked,
    said,
    warned,
    closeCalls,
    async ask(question) {
      asked.push(question);
      const answer = answers.shift();
      if (answer === undefined) {
        throw new Error(`unexpected question: ${question}`);
      }
      return answer;
    },
    say(message) {
      said.push(message);
    },
    warn(message) {
      warned.push(message);
    },
    close() {
      closeCalls.push("close");
    },
  };
}

const MCP_REQUIREMENTS: AgentMcpRequirements = {
  docs: {
    type: "http",
    url: "https://docs.example/mcp",
    required: true,
    auth: "none",
  },
  search: {
    type: "http",
    url: "https://search.example/mcp",
    required: false,
    auth: "oauth",
  },
  local: { type: "stdio", command: "mcp-local", required: false },
};

function inputs(
  overrides: Partial<LaunchPermissionInputs> = {},
): LaunchPermissionInputs {
  return {
    requestedMemory: ["owned"],
    requestedWeb: [],
    requestedUserSummary: [],
    requestedPay: [],
    mcpRequirements: {},
    agentless: false,
    // `"*"` asks no internet question, so the grant scripts stay as they are;
    // the internet tests below set `"none"`.
    network: "*",
    flags: {},
    ...overrides,
  };
}

test("parseGrantsFlag distinguishes absent, none, lists, and rejects unknowns", () => {
  expect(parseGrantsFlag(undefined)).toBeNull();
  expect(parseGrantsFlag("  ")).toBeNull();
  expect(parseGrantsFlag("none")).toEqual({
    memory: [],
    web: [],
    userSummary: [],
    pay: [],
  });
  expect(parseGrantsFlag("owned")).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
  });
  expect(parseGrantsFlag("shared")).toEqual({
    memory: ["shared"],
    web: [],
    userSummary: [],
    pay: [],
  });
  expect(() => parseGrantsFlag("read:everything")).toThrow(/unknown grant/);
  // web:search routes to the web family, apart from the memory tiers.
  expect(parseGrantsFlag("owned,web:search")).toEqual({
    memory: ["owned"],
    web: ["search"],
    userSummary: [],
    pay: [],
  });
  // userSummary:read routes to the userSummary family the same way.
  expect(parseGrantsFlag("owned,userSummary:read")).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: ["read"],
    pay: [],
  });
  // pay:spend routes to the pay family the same way.
  expect(parseGrantsFlag("owned,pay:spend")).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: ["spend"],
  });
});

test("parseGrantsFlag rejects the legacy memory vocabulary by name", () => {
  // The old read:own/read:shared/read:all/write tiers are gone; a legacy
  // string must fail fast with an error that names the new values.
  for (const legacy of ["read:own", "read:shared", "read:all", "write"]) {
    expect(() => parseGrantsFlag(`${legacy},web:search`)).toThrow(
      new RegExp(
        `unknown grant "${legacy}"; valid: owned, shared, web:search, web:fetch, userSummary:read, pay:spend \\(or "none"\\)`,
      ),
    );
  }
  expect(() => parseGrantsFlag("read:all,write")).toThrow(
    /unknown grant "read:all"/,
  );
});

test("parseMcpFlag splits keys and drops empties", () => {
  expect(parseMcpFlag(undefined)).toEqual([]);
  expect(parseMcpFlag("docs, search,")).toEqual(["docs", "search"]);
});

test("explicit flags win without prompting", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      flags: { grants: "owned", mcp: "search" },
    }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: ["search"],
    connectorIds: [],
    internet: false,
  });
  expect(io.asked).toEqual([]);
});

test("--grants alone never widens into MCP connectors", async () => {
  // Explicit flags are exact: naming memory grants must not silently enable
  // the manifest's optional connectors (published or agent-less alike).
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      mcpRequirements: MCP_REQUIREMENTS,
      flags: { grants: "owned" },
    }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
});

test("--grants with --allow-manifest-mcps selects every declared connector", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      mcpRequirements: MCP_REQUIREMENTS,
      flags: { grants: "owned", allowManifestMcps: true },
    }),
    io,
  );
  expect(selection.mcpKeys.sort()).toEqual(["docs", "search"]);
});

test("--mcp alone keeps owned memory", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({ flags: { mcp: "search" } }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: ["search"],
    connectorIds: [],
    internet: false,
  });
});

test("--yes grants the manifest's requests and every optional MCP key", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      mcpRequirements: MCP_REQUIREMENTS,
      flags: { yes: true },
    }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    // Only the optional HTTP requirement is selectable; required is implicit
    // and stdio requirements are sandbox-local.
    mcpKeys: ["search"],
    connectorIds: [],
    internet: false,
  });
});

test("agent-less runs grant the requested memory", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: ["shared"],
      agentless: true,
      flags: { yes: true },
    }),
    io,
  );
  expect(selection).toEqual({
    // The explicit selection is the consent record — no client-side ceiling.
    memory: ["shared"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
});

test("agent-less --yes grants no MCP without --allow-manifest-mcps", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      mcpRequirements: MCP_REQUIREMENTS,
      agentless: true,
      flags: { yes: true },
    }),
    io,
  );
  expect(selection.mcpKeys).toEqual([]);
});

test("--allow-manifest-mcps selects every declared HTTP connector", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      mcpRequirements: MCP_REQUIREMENTS,
      agentless: true,
      flags: { yes: true, allowManifestMcps: true },
    }),
    io,
  );
  expect(selection.mcpKeys.sort()).toEqual(["docs", "search"]);
});

test("default TTY launch skips Advanced, other-connectors, and internet prompts", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: ["shared"],
      requestedWeb: ["search"],
      requestedUserSummary: ["read"],
      requestedPay: ["spend"],
      otherConnectors: [{ id: "c-extra", name: "extra" }],
      network: "none",
      flags: {},
    }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
  expect(io.asked).toEqual([]);
});

test("agent-less TTY prompt asks per declared connector, required included", async () => {
  // Consent order follows declaration order: approve docs, decline search.
  // With --configure, the Advanced gate comes after the connectors and is declined.
  const io = scriptedIO(["y", "n", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      mcpRequirements: MCP_REQUIREMENTS,
      agentless: true,
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.mcpKeys).toEqual(["docs"]);
  expect(io.asked.join("\n")).toContain('"docs"');
  expect(io.asked.join("\n")).toContain("https://");
  expect(io.asked[2]).toContain("Give access before the agent asks");
});

test("nothing is remembered: an Enter-through --configure launch sends only the base", async () => {
  // Every grant belongs to one run's chat, so there is no reuse prompt.
  const tty = scriptedIO([""]);
  const selected = await resolveLaunchPermissions(
    inputs({ requestedWeb: ["search"], flags: { configure: true } }),
    tty,
  );
  expect(selected).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
  expect(tty.asked).toHaveLength(1);
  expect(tty.asked[0]).toContain("Give access before the agent asks");
  expect(tty.asked.join("\n")).not.toContain("Reuse previous");
});

test("the --configure interactive prompt asks optional MCP first, then the one Advanced gate", async () => {
  // search yes, the Advanced gate declined; owned memory needs no consent.
  const io = scriptedIO(["yes", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({ mcpRequirements: MCP_REQUIREMENTS, flags: { configure: true } }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: ["search"],
    connectorIds: [],
    internet: false,
  });
  expect(io.asked).toHaveLength(2);
  expect(io.asked[0]).toContain('"search"');
  expect(io.asked[1]).toContain("Give access before the agent asks");
  // The required connector is announced, never asked about.
  expect(io.said.join("\n")).toContain("docs");
});

test("an Enter-through --configure TTY launch grants only the base and never opens the grant prompts", async () => {
  // Default no everywhere: the Advanced gate is one Enter, and no per-grant
  // question follows it, whatever the manifest requests.
  const io = scriptedIO(["", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: ["shared"],
      requestedWeb: ["search", "fetch"],
      requestedUserSummary: ["read"],
      requestedPay: ["spend"],
      mcpRequirements: { search: MCP_REQUIREMENTS.search as never },
      flags: { configure: true },
    }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
  expect(io.asked).toHaveLength(2);
  expect(io.asked[1]).toContain(
    "(shared, web:search, web:fetch, userSummary:read, pay:spend)",
  );
  expect(io.asked[1]).toContain("it asks you the first time it needs each one");
});

test("no TTY and no flags keeps owned memory and says the agent can still ask", async () => {
  const io = scriptedIO([], false);
  const selection = await resolveLaunchPermissions(
    inputs({ requestedWeb: ["search"], requestedPay: ["spend"] }),
    io,
  );
  expect(selection).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: [],
    mcpKeys: [],
    connectorIds: [],
    internet: false,
  });
  const note = io.warned.join("\n");
  expect(note).toContain("model tokens and owned memory");
  expect(note).toContain("can still ask for web search");
  expect(note).toContain("link to answer it in the web chat");
});

test("behind the gate, the web prompt defaults to NO: an Enter leaves search to be asked for", async () => {
  // Gate yes, web Enter, the also-available gate Enter.
  const io = scriptedIO(["y", "", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedWeb: ["search"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.web).toEqual([]);
  expect(io.asked[1]).toContain("it asks you the first time it needs it");
  expect(io.asked[2]).toContain("more than it asked for");
});

test("behind the gate, answering yes to the web prompt grants search now", async () => {
  const io = scriptedIO(["y", "y", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedWeb: ["search"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.web).toEqual(["search"]);
});

test("--yes accepts the manifest's web request", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({ requestedWeb: ["search"], flags: { yes: true } }),
    io,
  );
  expect(selection.web).toEqual(["search"]);
});

test("behind the gate, the userSummary prompt defaults to DENY: an Enter shares nothing", async () => {
  // The user summary is PII, so Enter-through must never share it.
  const io = scriptedIO(["y", "", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedUserSummary: ["read"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.userSummary).toEqual([]);
  expect(io.asked[1]).toContain("user summary");
});

test("behind the gate, accepting the userSummary prompt grants the read", async () => {
  const io = scriptedIO(["y", "y", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedUserSummary: ["read"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.userSummary).toEqual(["read"]);
});

test("--yes accepts the manifest's userSummary request", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({ requestedUserSummary: ["read"], flags: { yes: true } }),
    io,
  );
  expect(selection.userSummary).toEqual(["read"]);
});

test("parseGrantsFlag routes pay:spend to the pay family", () => {
  expect(parseGrantsFlag("owned,pay:spend")).toEqual({
    memory: ["owned"],
    web: [],
    userSummary: [],
    pay: ["spend"],
  });
  expect(parseGrantsFlag("pay:spend,web:search")).toEqual({
    memory: [],
    web: ["search"],
    userSummary: [],
    pay: ["spend"],
  });
});

test("behind the gate, the pay prompt defaults to DENY: an Enter grants nothing", async () => {
  const io = scriptedIO(["y", "", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedPay: ["spend"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.pay).toEqual([]);
  expect(io.asked[1]).toContain("pay spend");
  // Only the also-available gate followed.
  expect(io.asked).toHaveLength(3);
});

test("behind the gate, accepting the pay prompt grants spend", async () => {
  const io = scriptedIO(["y", "y", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedPay: ["spend"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.pay).toEqual(["spend"]);
});

test("the launch prompt never asks to remember the selection", async () => {
  // Every grant belongs to this run's chat; nothing is remembered. So the walk ends
  // after the also-available gate even when something was granted, and the
  // selection carries no always-allow.
  const io = scriptedIO(["y", "y", "y", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      requestedMemory: [],
      requestedUserSummary: ["read"],
      requestedPay: ["spend"],
      flags: { configure: true },
    }),
    io,
  );
  expect(selection.userSummary).toEqual(["read"]);
  expect(selection.pay).toEqual(["spend"]);
  expect(io.asked).toHaveLength(4);
  expect(io.asked.join("\n")).not.toContain("remember");
  expect(selection).not.toHaveProperty("alwaysAllow");
});

test("--yes accepts the manifest's pay request", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({ requestedPay: ["spend"], flags: { yes: true } }),
    io,
  );
  expect(selection.pay).toEqual(["spend"]);
});

test("the also-available gate, once opened, asks per unrequested verb and applies the accepted ones", async () => {
  // Manifest requests owned only, so the Advanced gate names the addable
  // verbs. Gate yes, then the also-available gate yes; accept shared and
  // pay:spend, decline the rest (web:search, web:fetch, userSummary:read).
  const io = scriptedIO(["y", "y", "y", "", "", "", "y"]);
  const selection = await resolveLaunchPermissions(
    inputs({ requestedMemory: ["owned"], flags: { configure: true } }),
    io,
  );
  expect(io.asked[0]).toContain("Give access before the agent asks");
  expect(io.asked[0]).toContain(
    "shared, web:search, web:fetch, userSummary:read, pay:spend",
  );
  expect(io.asked[1]).toContain("more than it asked for");
  expect(io.asked[2]).toContain("also allow shared");
  expect(io.asked[3]).toContain("also allow web:search");
  expect(io.asked[4]).toContain("also allow web:fetch");
  expect(io.asked[6]).toContain("also allow pay:spend");
  expect(selection.memory).toEqual(["shared"]);
  expect(selection.pay).toEqual(["spend"]);
  expect(selection.web).toEqual([]);
  expect(io.said.join("\n")).toContain("Also available");
});

test("the also-available gate offers only the memory grants above the request", async () => {
  // Gate yes; then web search, web fetch, userSummary, pay (each Enter =
  // no); then the also-available gate.
  const io = scriptedIO(["y", "", "", "", "", ""]);
  await resolveLaunchPermissions(
    inputs({
      requestedMemory: ["owned"],
      requestedWeb: ["search", "fetch"],
      requestedUserSummary: ["read"],
      requestedPay: ["spend"],
      flags: { configure: true },
    }),
    io,
  );
  // owned is not "more"; only shared remains.
  const gate = io.asked.find((question) =>
    question.includes("more than it asked for"),
  );
  expect(gate).toContain("(shared)");

  // With shared requested too, the ladder is exhausted and no gate runs:
  // gate yes, then shared, web search, web fetch, userSummary, pay.
  const ioFull = scriptedIO(["y", "", "", "", "", ""]);
  await resolveLaunchPermissions(
    inputs({
      requestedMemory: ["shared"],
      requestedWeb: ["search", "fetch"],
      requestedUserSummary: ["read"],
      requestedPay: ["spend"],
      flags: { configure: true },
    }),
    ioFull,
  );
  expect(ioFull.asked.join("\n")).not.toContain("more than it asked for");
  expect(ioFull.asked[0]).not.toContain("…");
});

test("--connector ids ride the explicit-flag path exactly", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({ flags: { grants: "none", connector: ["c1", "c1", "c2"] } }),
    io,
  );
  expect(selection.connectorIds).toEqual(["c1", "c2"]);
  expect(io.asked).toEqual([]);
});

test("--yes grants the request plus --connector, never other extras", async () => {
  const io = scriptedIO([]);
  const selection = await resolveLaunchPermissions(
    inputs({
      otherConnectors: [{ id: "c9", name: "extra" }],
      flags: { yes: true, connector: ["c1"] },
    }),
    io,
  );
  expect(selection.memory).toEqual(["owned"]);
  expect(selection.pay).toEqual([]);
  expect(selection.connectorIds).toEqual(["c1"]);
  expect(io.asked).toEqual([]);
});

test("the other-connectors gate asks per connector and skips ones --connector named", async () => {
  // The connector gate opened, attach "docs" but not "mail", then the
  // Advanced gate declined.
  const io = scriptedIO(["y", "y", "n", ""]);
  const selection = await resolveLaunchPermissions(
    inputs({
      otherConnectors: [
        { id: "c-docs", name: "docs" },
        { id: "c-mail", name: "mail" },
        { id: "c-flag", name: "flagged" },
      ],
      flags: { connector: ["c-flag"], configure: true },
    }),
    io,
  );
  expect(io.asked[0]).toContain("Attach other connectors (docs, mail)");
  expect(io.asked[1]).toContain('"docs"');
  expect(io.asked[2]).toContain('"mail"');
  expect(io.asked[3]).toContain("Give access before the agent asks");
  expect(io.asked).toHaveLength(4);
  expect(selection.connectorIds).toEqual(["c-flag", "c-docs"]);
});

test("headless --connector attaches the ids", async () => {
  // A past bug: this path used to claim "model tokens only" even when
  // --connector was passed.
  const io = scriptedIO([], false);
  const selection = await resolveLaunchPermissions(
    inputs({ flags: { connector: ["c1"] } }),
    io,
  );
  expect(selection.connectorIds).toEqual(["c1"]);
  expect(io.warned.join("\n")).toContain("1 connector from --connector");
});

test("no other connectors means no connector gate", async () => {
  const io = scriptedIO([""]);
  await resolveLaunchPermissions(inputs({ otherConnectors: [] }), io);
  expect(io.asked.join("\n")).not.toContain("Attach other connectors");
});

test("owned memory survives absent requests and --grants none", async () => {
  for (const options of [
    { requestedMemory: [] },
    { requestedMemory: [], flags: { grants: "none" } },
  ] satisfies Partial<LaunchPermissionInputs>[]) {
    const io = scriptedIO([], false);
    const selected = await resolveLaunchPermissions(inputs(options), io);
    expect(selected.memory).toEqual(["owned"]);
    expect(selected.web).toEqual([]);
    expect(selected.userSummary).toEqual([]);
    expect(selected.pay).toEqual([]);
  }
});

test("parseGrantsFlag accepts web:fetch beside web:search, and no other web verb", () => {
  expect(parseGrantsFlag("web:fetch")).toEqual({
    memory: [],
    web: ["fetch"],
    userSummary: [],
    pay: [],
  });
  expect(parseGrantsFlag("web:search,web:fetch")?.web).toEqual([
    "search",
    "fetch",
  ]);
  expect(() => parseGrantsFlag("web:browse")).toThrow(/unknown grant/);
});

test("a none agent asks about internet in a TTY when --configure is set, default no", async () => {
  for (const [answer, internet] of [
    ["", false],
    ["y", true],
  ] as const) {
    // The Advanced gate, then the internet question.
    const io = scriptedIO(["", answer]);
    const selection = await resolveLaunchPermissions(
      inputs({ network: "none", flags: { configure: true } }),
      io,
    );
    expect(selection.internet).toBe(internet);
    expect(io.asked[1]).toContain("internet");
  }
});

test("--internet turns internet on for a none agent on every path, and never for a * agent", async () => {
  for (const flags of [
    { internet: true },
    { internet: true, grants: "owned" },
    { internet: true, yes: true },
  ]) {
    const headless = await resolveLaunchPermissions(
      inputs({ network: "none", flags }),
      scriptedIO([], false),
    );
    expect(headless.internet).toBe(true);
  }
  // In a TTY the flag answers the question: only the Advanced gate is asked.
  const io = scriptedIO([""]);
  const prompted = await resolveLaunchPermissions(
    inputs({ network: "none", flags: { internet: true } }),
    io,
  );
  expect(prompted.internet).toBe(true);
  expect(io.asked.some((question) => question.includes("internet"))).toBe(
    false,
  );
  const open = await resolveLaunchPermissions(
    inputs({ network: "*", flags: { internet: true } }),
    scriptedIO([], false),
  );
  expect(open.internet).toBe(false);
});

test("without --internet, a none agent stays off on the paths that ask nothing", async () => {
  for (const flags of [{}, { grants: "owned" }, { yes: true }]) {
    const selection = await resolveLaunchPermissions(
      inputs({ network: "none", flags }),
      scriptedIO([], false),
    );
    expect(selection.internet).toBe(false);
  }
});
