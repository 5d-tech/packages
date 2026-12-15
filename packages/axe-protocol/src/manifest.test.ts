// Unit tests for the agent manifest schema and parser.
//
// Covers `parseManifest` (JSON parsing + zod validation, error surfaces), the
// current-shape rules in `AgentManifestSchema` (identity, presentation, the
// flat runtime grant lists, entrypoint/setup, protocol, env, meta, network),
// and the legacy normalizer: every row of the reshape plan's §5 table, the
// mixed-shape rejection, and the repo's own legacy fixtures.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import resourceVectors from "../../../vendor/protocols/axe/specs/resource-vectors.json";
import targetVectors from "../../../vendor/protocols/axe/specs/target-vectors.json";
import {
  AgentManifestSchema,
  defaultModelSlot,
  invalidDocumentationReason,
  invalidFilesPatternReason,
  invalidRepoReason,
  isSemVer,
  LEGACY_MANAGED_HARNESS_MESSAGE,
  LegacyManifestMarkerSchema,
  MANIFEST_LIMITS,
  MISSING_ENTRYPOINT_MESSAGE,
  type ModelSlotInput,
  manifestWarnings,
  modelAliasesOfType,
  modelSlotToInput,
  nonDefaultModelAliases,
  normalizeManifestMcpUrls,
  parseManifest,
  RETIRED_NETWORK_LIST_WARNING,
  removedVisualsWarning,
  SPEECH_LANGUAGE_PATTERN,
  stdioMcpWarning,
} from "./manifest";
import { normalizeMcpHttpUrl } from "./mcp-url";

/** Serializes an object to manifest JSON, as it would live on disk. */
function toJson(value: unknown): string {
  return JSON.stringify(value);
}

/** The identity keys every manifest carries. */
const IDENTITY = { name: "wiz", version: "0.1.0", manifestVersion: 1 } as const;

/** The required keys every current-shape fixture starts from. */
const BASE = { ...IDENTITY, entrypoint: "bun agent.js" } as const;

/** Whether a raw manifest object is in the legacy shape. */
const isLegacyManifest = (raw: object) =>
  LegacyManifestMarkerSchema.safeParse(raw).success;

describe("parseManifest — current shape", () => {
  test("decision input requirements survive editing an alias", () => {
    const judge: ModelSlotInput = {
      type: "systemone",
      capabilities: ["vision", "video_input"],
    };
    const slot = parseManifest(
      toJson({ ...BASE, runtime: { model: { judge } } }),
    ).runtime?.model?.judge;
    expect(slot && modelSlotToInput(slot)).toEqual(judge);
  });
  test("accepts a minimal manifest and applies the environment defaults", () => {
    const manifest = parseManifest(toJson(BASE));
    expect(manifest.name).toBe("wiz");
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.runtime).toBeUndefined();
    expect(manifest.about).toBeUndefined();
    expect(manifest.visuals).toBeUndefined();
    expect(manifest.entrypoint).toBe("bun agent.js");
    expect(manifest.setup).toBeUndefined();
    expect(manifest.meta).toBeUndefined();
    expect(manifest.displayName).toBeUndefined();
    // Defaults from §3.1 of the reshape plan.
    expect(manifest.protocol).toBe("portal.v1");
    expect(manifest.env).toEqual({
      requires: [],
    });
    expect(manifest.network).toBe("none");
  });

  test("parses the full reference shape", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        displayName: "  Wiz the Wizard  ",
        about: { summary: "a summary", description: "a description" },
        visuals: {
          creatorColor: "rgba(58,241,96,1)",
          icon: "./icon.png",
        },
        runtime: {
          model: {
            recommended: ["anthropic/claude-opus-4", "openai/gpt-5"],
            capabilities: ["tool_use"],
          },
          memory: ["shared"],
          mcp: {
            github: {
              type: "http",
              url: "https://mcp.github.example/mcp",
              required: true,
            },
            local: {
              type: "stdio",
              command: "npx",
              args: ["-y", "local-mcp"],
              env: ["LOG_LEVEL", "API_KEY"],
            },
          },
          web: ["search"],
          userSummary: ["read"],
          pay: ["spend"],
        },
        network: "*",
        setup: "chmod +x ./bin/*",
        entrypoint: "bun agent.js",
        protocol: "portal.v1",
        env: { target: "linux/amd64-glibc", requires: ["node@22", "python"] },
        meta: { harness: "pi", tags: ["Personal Assistant"], x: 1 },
      }),
    );
    expect(manifest.env.target).toBe("linux/amd64-glibc");
    expect(manifest.displayName).toBe("Wiz the Wizard");
    expect(manifest.about?.summary).toBe("a summary");
    expect(manifest.visuals?.icon).toBe("./icon.png");
    expect(defaultModelSlot(manifest.runtime?.model)?.recommended).toEqual([
      "anthropic/claude-opus-4",
      "openai/gpt-5",
    ]);
    expect(manifest.runtime?.memory).toEqual(["shared"]);
    expect(manifest.runtime?.mcp.github).toEqual({
      auth: "oauth",
      required: true,
      type: "http",
      url: "https://mcp.github.example/mcp",
    });
    expect(manifest.runtime?.mcp.local).toEqual({
      args: ["-y", "local-mcp"],
      command: "npx",
      env: ["LOG_LEVEL", "API_KEY"],
      required: false,
      type: "stdio",
    });
    expect(manifest.runtime?.web).toEqual(["search"]);
    expect(manifest.runtime?.userSummary).toEqual(["read"]);
    expect(manifest.runtime?.pay).toEqual(["spend"]);
    expect(manifest.network).toBe("*");
    expect(manifest.setup).toBe("chmod +x ./bin/*");
    expect(manifest.entrypoint).toBe("bun agent.js");
    expect(manifest.env.requires).toEqual(["node@22", "python"]);
    // Unknown meta keys are preserved; everything else is stripped or strict.
    expect(manifest.meta).toEqual({
      harness: "pi",
      tags: ["Personal Assistant"],
      x: 1,
    });
  });

  test("defaults the runtime grant lists to empty containers", () => {
    const manifest = parseManifest(toJson({ ...BASE, runtime: {} }));
    expect(manifest.runtime?.memory).toEqual([]);
    expect(manifest.runtime?.mcp).toEqual({});
    expect(manifest.runtime?.web).toEqual([]);
    expect(manifest.runtime?.userSummary).toEqual([]);
    expect(manifest.runtime?.pay).toEqual([]);
    expect(manifest.runtime?.model).toBeUndefined();
  });

  test("dedupes the recommended model list in order and caps it at 8", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        runtime: { model: { recommended: ["b", "a", "b"] } },
      }),
    );
    expect(defaultModelSlot(manifest.runtime?.model)?.recommended).toEqual([
      "b",
      "a",
    ]);
    expect(defaultModelSlot(manifest.runtime?.model)?.capabilities).toEqual([]);
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: {
            model: {
              recommended: Array.from({ length: 9 }, (_, i) => `m${i}`),
            },
          },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("rejects a recommended model given as a bare string in the current shape", () => {
    // The one-string form is legacy-only; the normalizer maps it when the
    // rest of the manifest is legacy, and the current shape is a list.
    expect(() =>
      parseManifest(
        toJson({ ...BASE, runtime: { model: { recommended: "a/b" } } }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("rejects an unknown model capability", () => {
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: { model: { capabilities: ["telepathy"] } },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("stdio env is a list of variable NAMES", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        runtime: {
          mcp: { local: { type: "stdio", command: "npx", env: ["A_1", "_B"] } },
        },
      }),
    );
    expect(manifest.runtime?.mcp.local).toMatchObject({ env: ["A_1", "_B"] });
    // Lowercase, a value map, or a non-name entry is not a name list.
    for (const env of [["lower"], { KEY: "value" }, ["1ABC"], ["A-B"]]) {
      expect(() =>
        parseManifest(
          toJson({
            ...BASE,
            runtime: { mcp: { local: { type: "stdio", command: "npx", env } } },
          }),
        ),
      ).toThrow(/agent\.json/);
    }
  });

  test("a manifest with no entrypoint is rejected with a clear message", () => {
    expect(() => parseManifest(toJson(IDENTITY))).toThrow(
      MISSING_ENTRYPOINT_MESSAGE,
    );
    expect(() => parseManifest(toJson({ ...IDENTITY, setup: "make" }))).toThrow(
      MISSING_ENTRYPOINT_MESSAGE,
    );
    expect(() => parseManifest(toJson({ ...BASE, entrypoint: "  " }))).toThrow(
      MISSING_ENTRYPOINT_MESSAGE,
    );
    expect(() => parseManifest(toJson({ ...BASE, entrypoint: 1 }))).toThrow(
      "entrypoint must be a string",
    );
    expect(
      parseManifest(toJson({ ...BASE, entrypoint: "./run" })),
    ).toMatchObject({ entrypoint: "./run" });
  });

  test("protocol accepts portal.v1 and its deprecated name agentrpc.v1", () => {
    expect(
      parseManifest(toJson({ ...BASE, protocol: "portal.v1" })).protocol,
    ).toBe("portal.v1");
    expect(
      parseManifest(toJson({ ...BASE, protocol: "agentrpc.v1" })).protocol,
    ).toBe("agentrpc.v1");
    expect(() =>
      parseManifest(toJson({ ...BASE, protocol: "portal.v2" })),
    ).toThrow(/agent\.json/);
  });

  for (const vector of targetVectors.valid) {
    test(`env.target preserves ${vector.name}`, () => {
      const manifest = parseManifest(toJson({ ...BASE, ...vector.manifest }));
      expect<unknown>(manifest.env).toEqual(vector.expectedEnv);
    });
  }

  for (const vector of targetVectors.invalid) {
    test(`env.target rejects ${vector.name}`, () => {
      expect(() =>
        parseManifest(toJson({ ...BASE, ...vector.manifest })),
      ).toThrow(/target/);
    });
  }

  test("env.requires validates tool names and versions", () => {
    const manifest = parseManifest(
      toJson({ ...BASE, env: { requires: ["node@22.4", "bun", "go@1.22"] } }),
    );
    expect(manifest.env).toEqual({
      requires: ["node@22.4", "bun", "go@1.22"],
    });
    for (const bad of ["Node", "node@", "@22", "node@22 x", "-node"]) {
      expect(() =>
        parseManifest(toJson({ ...BASE, env: { requires: [bad] } })),
      ).toThrow(/agent\.json/);
    }
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          env: { requires: Array.from({ length: 33 }, (_, i) => `t${i}`) },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("env.resources stays absent when omitted", () => {
    expect("resources" in parseManifest(toJson(BASE)).env).toBe(false);
  });

  for (const vector of resourceVectors.valid) {
    test(`env.resources preserves ${vector.name}`, () => {
      const env = { resources: vector.resources };
      expect(parseManifest(toJson({ ...BASE, env })).env).toEqual({
        requires: [],
        ...env,
      });
    });
  }

  for (const vector of resourceVectors.invalid) {
    test(`env.resources rejects ${vector.name}`, () => {
      const env = { resources: vector.resources };
      expect(() => parseManifest(toJson({ ...BASE, env }))).toThrow(
        /resources/,
      );
    });
  }

  test("meta validates harness and tags and keeps unknown keys", () => {
    const manifest = parseManifest(
      toJson({ ...BASE, meta: { harness: "my-harness.v2", extra: [1] } }),
    );
    expect(manifest.meta).toEqual({ harness: "my-harness.v2", extra: [1] });
    expect(() =>
      parseManifest(toJson({ ...BASE, meta: { harness: "Angie" } })),
    ).toThrow(/agent\.json/);
    expect(() =>
      parseManifest(toJson({ ...BASE, meta: { tags: [""] } })),
    ).toThrow(/agent\.json/);
    expect(() =>
      parseManifest(toJson({ ...BASE, meta: { tags: ["x".repeat(33)] } })),
    ).toThrow(/agent\.json/);
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          meta: { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("network is * or none, and refuses any other string", () => {
    expect(parseManifest(toJson({ ...BASE, network: "*" })).network).toBe("*");
    expect(parseManifest(toJson({ ...BASE, network: "none" })).network).toBe(
      "none",
    );
    for (const bad of ["any", "all", "", 1, null, { allow: ["a.b"] }]) {
      expect(() => parseManifest(toJson({ ...BASE, network: bad }))).toThrow(
        /agent\.json/,
      );
    }
  });

  test("a retired network host list still parses, as *, with a warning", () => {
    const json = toJson({ ...BASE, network: ["a.b", "*.c.d"] });
    expect(parseManifest(json).network).toBe("*");
    expect(parseManifest(toJson({ ...BASE, network: [] })).network).toBe("*");
    expect(manifestWarnings(json)).toEqual([RETIRED_NETWORK_LIST_WARNING]);
    expect(manifestWarnings(toJson({ ...BASE, network: "*" }))).toEqual([]);
    expect(manifestWarnings(toJson(BASE))).toEqual([]);
    expect(manifestWarnings("{not json")).toEqual([]);
  });

  test("a stdio MCP requirement parses, with a warning that no host supports it", () => {
    const json = toJson({
      ...BASE,
      runtime: {
        mcp: {
          docs: { type: "http", url: "https://docs.example.com/mcp" },
          local: { type: "stdio", command: "npx", args: ["-y", "local-mcp"] },
        },
      },
    });
    expect(parseManifest(json).runtime?.mcp.local).toMatchObject({
      type: "stdio",
    });
    expect(manifestWarnings(json)).toEqual([stdioMcpWarning("local")]);
    // A malformed list was refused before the form was retired, and still is.
    for (const bad of [
      ["https://a.b"],
      ["a.b/path"],
      ["a.b:443"],
      ["a.*.b"],
      ["-a.b"],
    ]) {
      expect(() => parseManifest(toJson({ ...BASE, network: bad }))).toThrow(
        /agent\.json/,
      );
    }
  });

  test("runtime.web accepts search and fetch, and refuses any other verb", () => {
    expect(
      parseManifest(toJson({ ...BASE, runtime: { web: ["search", "fetch"] } }))
        .runtime?.web,
    ).toEqual(["search", "fetch"]);
    expect(
      parseManifest(toJson({ ...BASE, runtime: { web: ["fetch"] } })).runtime
        ?.web,
    ).toEqual(["fetch"]);
    for (const bad of ["browse", "Fetch", "*"]) {
      expect(() =>
        parseManifest(toJson({ ...BASE, runtime: { web: [bad] } })),
      ).toThrow(/agent\.json/);
    }
  });

  test("displayName is 1 to 80 characters after trim", () => {
    expect(
      parseManifest(toJson({ ...BASE, displayName: " Wiz " })).displayName,
    ).toBe("Wiz");
    expect(() =>
      parseManifest(toJson({ ...BASE, displayName: "   " })),
    ).toThrow(/agent\.json/);
    expect(() =>
      parseManifest(toJson({ ...BASE, displayName: "x".repeat(81) })),
    ).toThrow(/agent\.json/);
  });

  test("rejects unknown top-level keys and unknown runtime keys", () => {
    expect(() => parseManifest(toJson({ ...BASE, harness: "x" }))).toThrow(
      /agent\.json/,
    );
    // A leftover legacy key in a current-shape runtime is an error, not a
    // silently ignored config block.
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: { memory: [], harnessConfig: { skillsRoot: "s" } },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("upgrades legacy memory grant strings in the current shape too", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        runtime: { memory: ["read:all", "read:shared", "write"] },
      }),
    );
    expect(manifest.runtime?.memory).toEqual(["shared", "owned"]);
  });

  test("still rejects a memory grant outside the vocabulary", () => {
    expect(() =>
      parseManifest(
        toJson({ ...BASE, runtime: { memory: ["read:everything"] } }),
      ),
    ).toThrow();
  });

  test("accepts valid visual colors and paths", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        visuals: {
          creatorColor: "#3af160ff",
          icon: "https://example.com/icon.png",
        },
      }),
    );
    expect(manifest.visuals?.creatorColor).toBe("#3af160ff");
    expect(manifest.visuals?.icon).toBe("https://example.com/icon.png");
  });

  test("rejects a pay verb outside the vocabulary", () => {
    expect(() =>
      parseManifest(toJson({ ...BASE, runtime: { pay: ["mint"] } })),
    ).toThrow(/agent\.json/);
  });

  test("rejects the legacy flat MCP list shape", () => {
    expect(() =>
      parseManifest(toJson({ ...BASE, runtime: { mcp: ["github"] } })),
    ).toThrow(/agent\.json/);
  });

  test("rejects invalid MCP requirement shapes", () => {
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: {
            mcp: { invalid: { type: "http", url: "file:///tmp/mcp" } },
          },
        }),
      ),
    ).toThrow(/must use http or https/);
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: { mcp: { invalid: { type: "stdio", command: "" } } },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("rejects MCP keys that launch selection cannot send", () => {
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: {
            mcp: {
              "bad key": { type: "http", url: "https://mcp.example.test/mcp" },
            },
          },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("rejects HTTP MCP URLs with embedded credentials", () => {
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          runtime: {
            mcp: {
              unsafe: {
                type: "http",
                url: "https://user:pass@mcp.example.test/mcp",
              },
            },
          },
        }),
      ),
    ).toThrow(/must not embed credentials/);
  });

  test("normalizes HTTP MCP URLs for packed manifests", () => {
    expect(normalizeMcpHttpUrl("https://MCP.LINEAR.APP:443/mcp/")).toBe(
      "https://mcp.linear.app/mcp",
    );
    expect(normalizeMcpHttpUrl("http://example.com:80/mcp?token=nope#x")).toBe(
      "http://example.com/mcp",
    );
  });

  test("normalizes every HTTP MCP URL in a manifest copy", () => {
    const manifest = parseManifest(
      toJson({
        ...BASE,
        runtime: {
          mcp: {
            linear: { type: "http", url: "https://MCP.LINEAR.APP:443/mcp/" },
            local: { type: "stdio", command: "npx" },
          },
        },
      }),
    );
    const normalized = normalizeManifestMcpUrls(manifest);
    expect(normalized.runtime?.mcp.linear).toMatchObject({
      url: "https://mcp.linear.app/mcp",
    });
    expect(normalized.runtime?.mcp.local).toEqual(manifest.runtime?.mcp.local);
    expect(normalizeManifestMcpUrls(parseManifest(toJson(BASE)))).toEqual(
      parseManifest(toJson(BASE)),
    );
  });

  test("rejects malformed JSON with an agent.json-prefixed error", () => {
    expect(() => parseManifest("{ not json")).toThrow(
      /agent\.json: invalid JSON/,
    );
  });

  test("rejects a manifest missing required fields", () => {
    expect(() => parseManifest(toJson({ name: "wiz" }))).toThrow(/agent\.json/);
  });

  test("rejects a non-integer or unknown manifestVersion", () => {
    expect(() =>
      parseManifest(toJson({ ...BASE, manifestVersion: 1.5 })),
    ).toThrow(/agent\.json/);
    expect(() =>
      parseManifest(toJson({ ...BASE, manifestVersion: 2 })),
    ).toThrow(/agent\.json/);
  });

  test("is lenient about the version string (SemVer is a pack/publish rule)", () => {
    expect(parseManifest(toJson({ ...BASE, version: "1" })).version).toBe("1");
  });

  test("accepts a partial visuals block", () => {
    const manifest = parseManifest(
      toJson({ ...BASE, visuals: { icon: "icon.png" } }),
    );
    expect(manifest.visuals).toEqual({ icon: "icon.png" });
  });

  test("accepts exactly the colours the backtracking regex accepted", () => {
    // "rgb(1,1,1" followed by every string of up to 5 of the pieces the
    // regex branches on, compared with the regex it replaced.
    const oldRegex =
      /^(rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+))?\s*\)|#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8}))$/;
    let tails = [""];
    let all = [""];
    for (let length = 1; length <= 5; length += 1) {
      tails = tails.flatMap((tail) =>
        [" ", ",", "1", "0", ".", "5", ")"].map((piece) => tail + piece),
      );
      all = all.concat(tails);
    }
    let accepted = 0;
    for (const tail of all) {
      const color = `rgb(1,1,1${tail}`;
      const parsed = AgentManifestSchema.safeParse({
        ...BASE,
        visuals: { creatorColor: color },
      }).success;
      expect({ color, parsed }).toEqual({
        color,
        parsed: oldRegex.test(color),
      });
      if (parsed) accepted += 1;
    }
    expect(accepted).toBeGreaterThan(0);
  });

  test("refuses a long run of spaces in a colour in linear time", () => {
    const started = performance.now();
    expect(() =>
      parseManifest(
        toJson({
          ...BASE,
          visuals: { creatorColor: `rgba(1,1,1${" ".repeat(200_000)},1.0` },
        }),
      ),
    ).toThrow();
    // The replaced regex took over 10 s for this input.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("keeps visuals.creatorColor through a round trip", () => {
    const manifest = parseManifest(
      toJson({ ...BASE, visuals: { creatorColor: "#9146ff" } }),
    );
    expect(manifest.visuals?.creatorColor).toBe("#9146ff");
  });

  // The cut visuals keys (5D-994). A manifest written before the cut, with
  // values the old schema accepted or refused, still parses; the keys are
  // dropped, `icon` and `creatorColor` are kept, and `manifestWarnings` names
  // the keys present in one line.
  const REMOVED_VISUALS = {
    agentTextColor: "rgba(43, 45, 43, 1)",
    agentChatBubbleColor: "rgba(58, 241, 96, 0.8)",
    agentBackgroundColor: "rgba(244, 230, 240, 1)",
    coverSeed: 2714,
  };

  test("drops the removed visuals keys from an old manifest, with a warning", () => {
    const json = toJson({
      ...BASE,
      visuals: {
        icon: "icon.png",
        creatorColor: "#9146ff",
        ...REMOVED_VISUALS,
      },
    });
    expect(parseManifest(json).visuals).toEqual({
      icon: "icon.png",
      creatorColor: "#9146ff",
    });
    expect(manifestWarnings(json)).toEqual([
      "agent.json: visuals.agentTextColor, visuals.agentChatBubbleColor, visuals.agentBackgroundColor, visuals.coverSeed are removed and ignored; a host makes its colours from visuals.creatorColor. Delete them",
    ]);
  });

  test("the removed visuals warning names only the keys present", () => {
    expect(
      manifestWarnings(
        toJson({ ...BASE, visuals: { coverSeed: 1, creatorColor: "#000" } }),
      ),
    ).toEqual([
      "agent.json: visuals.coverSeed is removed and ignored; a host makes its colours from visuals.creatorColor. Delete it",
    ]);
    expect(
      manifestWarnings(
        toJson({
          ...BASE,
          visuals: { icon: "icon.png", creatorColor: "#000" },
        }),
      ),
    ).toEqual([]);
    // A removed key outside `visuals` is not one of them.
    expect(manifestWarnings(toJson({ ...BASE, coverSeed: 1 }))).toEqual([]);
  });

  test("drops and warns about the removed visuals keys whatever their values", () => {
    const json = toJson({
      ...BASE,
      visuals: { agentTextColor: "blue", coverSeed: "7" },
    });
    expect(parseManifest(json).visuals).toEqual({});
    expect(manifestWarnings(json)).toEqual([
      removedVisualsWarning(["agentTextColor", "coverSeed"]),
    ]);
  });

  test("drops and warns about the removed visuals keys in a legacy-shape manifest", () => {
    const json = toJson({
      ...IDENTITY,
      visuals: { creatorColor: "#9146ff", ...REMOVED_VISUALS },
      runtime: {
        harness: "custom",
        capabilities: {},
        customConfig: { entrypoint: "./run" },
      },
    });
    expect(parseManifest(json).visuals).toEqual({ creatorColor: "#9146ff" });
    expect(manifestWarnings(json)).toEqual([
      removedVisualsWarning(Object.keys(REMOVED_VISUALS)),
    ]);
  });

  for (const creatorColor of ["purple", "hsl(120, 50%, 50%)"]) {
    test(`rejects visuals.creatorColor ${creatorColor}`, () => {
      expect(() =>
        parseManifest(toJson({ ...BASE, visuals: { creatorColor } })),
      ).toThrow(/must be rgba\(\) or #hex/);
    });
  }

  test("rejects a visuals.icon with an unsupported scheme", () => {
    expect(() =>
      parseManifest(
        toJson({ ...BASE, visuals: { icon: "ftp://example.com/icon.png" } }),
      ),
    ).toThrow(/must be a local path or remote URL/);
  });
});

describe("parseManifest — repo", () => {
  // Every value here must parse, and come back exactly as written.
  const ACCEPTED = [
    "https://github.com/5d-tech/protocols",
    "https://github.com/5d-tech/protocols.git",
    "https://github.com/5d-tech/protocols/tree/main/examples/croaker",
    "https://gitlab.example.test:8443/group/sub/agent?ref=main#readme",
    "https://codeberg.org/someone/agent/",
    "https://xn--bcher-kva.example/agent",
    `https://example.test/${"a".repeat(MANIFEST_LIMITS.maxRepoLength - 21)}`,
  ];
  // Every value here must be refused, with the reason the message names.
  const REFUSED: readonly (readonly [string, RegExp])[] = [
    ["", /absolute https: URL/],
    ["github.com/5d-tech/protocols", /absolute https: URL/],
    ["/5d-tech/protocols", /absolute https: URL/],
    ["http://github.com/5d-tech/protocols", /https: URL/],
    ["git@github.com:5d-tech/protocols.git", /absolute https: URL/],
    ["ssh://git@github.com/5d-tech/protocols", /https: URL/],
    ["git+https://github.com/5d-tech/protocols", /https: URL/],
    ["file:///home/me/agent", /https: URL/],
    ["javascript:alert(1)", /https: URL/],
    ["HTTPS://user:token@github.com/x/y", /must not embed credentials/],
    ["https://token@github.com/x/y", /must not embed credentials/],
    [" https://github.com/x/y", /whitespace or control/],
    ["https://github.com/x/y\n", /whitespace or control/],
    ["https://github.com/x\ty", /whitespace or control/],
    ["https://github.com/x/y z", /whitespace or control/],
    ["https://github.com/x/y\x7f", /whitespace or control/],
    [
      `https://example.test/${"a".repeat(MANIFEST_LIMITS.maxRepoLength - 20)}`,
      /2048 characters or fewer/,
    ],
  ];
  // A repo that is not a string at all.
  const REFUSED_TYPES = [42, null, { url: "https://github.com/x/y" }];

  test("is absent by default", () => {
    expect(parseManifest(toJson(BASE)).repo).toBeUndefined();
  });

  test("accepts an https URL and keeps it as written", () => {
    for (const repo of ACCEPTED) {
      expect(invalidRepoReason(repo)).toBeNull();
      expect(parseManifest(toJson({ ...BASE, repo })).repo).toBe(repo);
    }
  });

  test("refuses anything else, and says why", () => {
    for (const [repo, reason] of REFUSED) {
      expect(() => parseManifest(toJson({ ...BASE, repo }))).toThrow(reason);
      expect(invalidRepoReason(repo)).toMatch(reason);
    }
    for (const repo of REFUSED_TYPES) {
      expect(() => parseManifest(toJson({ ...BASE, repo }))).toThrow(
        /agent\.json/,
      );
    }
  });

  test("the longest accepted value is exactly at the limit", () => {
    const atLimit = ACCEPTED.at(-1) ?? "";
    expect(atLimit.length).toBe(MANIFEST_LIMITS.maxRepoLength);
  });

  test("a legacy-shape manifest keeps its repo", () => {
    const manifest = parseManifest(
      toJson({
        ...IDENTITY,
        repo: "https://github.com/5d-tech/protocols",
        runtime: {
          harness: "custom",
          customConfig: { entrypoint: "bun agent.js" },
        },
      }),
    );
    expect(manifest.repo).toBe("https://github.com/5d-tech/protocols");
    expect(manifest.entrypoint).toBe("bun agent.js");
  });
});

describe("parseManifest — documentation", () => {
  test("is absent by default", () => {
    expect(parseManifest(toJson(BASE)).documentation).toBeUndefined();
  });

  test("accepts an https URL and keeps it as written", () => {
    for (const documentation of [
      "https://example.test/docs/agent",
      "https://example.test/docs/agent?tab=1#start",
    ]) {
      expect(invalidDocumentationReason(documentation)).toBeNull();
      expect(
        parseManifest(toJson({ ...BASE, documentation })).documentation,
      ).toBe(documentation);
    }
  });

  test("refuses anything else with the repo rules, and names the key", () => {
    const refused: readonly (readonly [string, RegExp])[] = [
      ["", /documentation must be an absolute https: URL/],
      ["http://example.test/docs", /documentation must be an https: URL/],
      [
        "https://u:p@example.test/docs",
        /documentation must not embed credentials/,
      ],
      ["https://example.test/a b", /documentation must not contain whitespace/],
      [
        `https://example.test/${"a".repeat(MANIFEST_LIMITS.maxDocumentationLength - 20)}`,
        /documentation must be 2048 characters or fewer/,
      ],
    ];
    for (const [documentation, reason] of refused) {
      expect(() => parseManifest(toJson({ ...BASE, documentation }))).toThrow(
        reason,
      );
      expect(invalidDocumentationReason(documentation)).toMatch(reason);
    }
  });

  test("a legacy-shape manifest keeps its documentation", () => {
    const manifest = parseManifest(
      toJson({
        ...IDENTITY,
        documentation: "https://example.test/docs",
        runtime: {
          harness: "custom",
          customConfig: { entrypoint: "bun agent.js" },
        },
      }),
    );
    expect(manifest.documentation).toBe("https://example.test/docs");
  });
});

describe("parseManifest — files allowlist", () => {
  test("is absent by default and passes through as written", () => {
    expect(parseManifest(toJson(BASE)).files).toBeUndefined();
    const files = ["SOUL.md", "AGENTS.md", ".agents/**", "!**/*.tmp"];
    expect(parseManifest(toJson({ ...BASE, files })).files).toEqual(files);
  });

  test("accepts an empty list (only the always-included files ship)", () => {
    expect(parseManifest(toJson({ ...BASE, files: [] })).files).toEqual([]);
  });

  test("accepts the broad opt-out idiom and glob syntax", () => {
    const files = ["**", "!.claude/**", "docs/{a,b}/*.md", "src/[a-z]?.ts"];
    expect(parseManifest(toJson({ ...BASE, files })).files).toEqual(files);
  });

  const invalid: [string, RegExp][] = [
    ["", /must not be empty/],
    ["!", /must not be empty/],
    ["/SOUL.md", /relative to the bundle root/],
    ["!/SOUL.md", /relative to the bundle root/],
    // zod's error text JSON-escapes the quotes around `..`.
    ["../SOUL.md", /\.\.\\?" segment/],
    ["docs/../SOUL.md", /\.\.\\?" segment/],
    ["..", /\.\.\\?" segment/],
    ["docs\\SOUL.md", /no backslash/],
    ["SOUL\u0000.md", /NUL/],
  ];
  for (const [pattern, reason] of invalid) {
    test(`rejects the pattern ${JSON.stringify(pattern)}`, () => {
      expect(invalidFilesPatternReason(pattern)).toMatch(reason);
      expect(() =>
        parseManifest(toJson({ ...BASE, files: [pattern] })),
      ).toThrow(reason);
    });
  }

  test("does not reject a ..-looking name that is not a segment", () => {
    expect(invalidFilesPatternReason("..hidden/x")).toBeNull();
    expect(invalidFilesPatternReason("a/...b")).toBeNull();
  });

  test("caps the list at the documented limit", () => {
    const max = Array.from(
      { length: MANIFEST_LIMITS.maxFiles },
      (_, i) => `f${i}`,
    );
    expect(parseManifest(toJson({ ...BASE, files: max })).files).toHaveLength(
      MANIFEST_LIMITS.maxFiles,
    );
    expect(() =>
      parseManifest(toJson({ ...BASE, files: [...max, "one-more"] })),
    ).toThrow(/files/);
  });

  test("rejects a non-string entry", () => {
    expect(() => parseManifest(toJson({ ...BASE, files: [1] }))).toThrow(
      /files/,
    );
  });

  test("a legacy-shape manifest keeps its files list", () => {
    const manifest = parseManifest(
      toJson({
        ...IDENTITY,
        files: ["dist/**"],
        runtime: {
          harness: "custom",
          capabilities: {},
          customConfig: { entrypoint: "./run" },
        },
      }),
    );
    expect(manifest.files).toEqual(["dist/**"]);
    expect(manifest.entrypoint).toBe("./run");
  });
});

describe("parseManifest — legacy shape (reshape plan §5)", () => {
  /** A legacy custom-harness manifest with the given capabilities block. */
  const legacyCustom = (capabilities: unknown, extra: object = {}) =>
    toJson({
      ...IDENTITY,
      runtime: {
        harness: "custom",
        capabilities,
        customConfig: { entrypoint: "./run" },
        ...extra,
      },
    });

  test("the marker detects runtime.capabilities or runtime.harness", () => {
    expect(isLegacyManifest({ runtime: { capabilities: {} } })).toBe(true);
    expect(isLegacyManifest({ runtime: { harness: "angie" } })).toBe(true);
    expect(isLegacyManifest({ runtime: { memory: [] } })).toBe(false);
    expect(isLegacyManifest({})).toBe(false);
  });

  test("runtime.capabilities.memory (incl. legacy grant strings) -> runtime.memory", () => {
    const manifest = parseManifest(
      legacyCustom({ memory: ["read:all", "read:shared", "write"] }),
    );
    expect(manifest.runtime?.memory).toEqual(["shared", "owned"]);
    expect(
      parseManifest(legacyCustom({ memory: ["owned"] })).runtime?.memory,
    ).toEqual(["owned"]);
  });

  test("runtime.capabilities.mcp -> runtime.mcp", () => {
    const manifest = parseManifest(
      legacyCustom({
        mcp: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
      }),
    );
    expect(manifest.runtime?.mcp.linear).toEqual({
      auth: "oauth",
      required: false,
      type: "http",
      url: "https://mcp.linear.app/mcp",
    });
  });

  test("legacy stdio env map -> its keys; values dropped", () => {
    const manifest = parseManifest(
      legacyCustom({
        mcp: {
          local: {
            type: "stdio",
            command: "npx",
            env: { LOG_LEVEL: "debug", API_KEY: "hunter2" },
          },
        },
      }),
    );
    expect(manifest.runtime?.mcp.local).toEqual({
      command: "npx",
      env: ["LOG_LEVEL", "API_KEY"],
      required: false,
      type: "stdio",
    });
    expect(toJson(manifest)).not.toContain("hunter2");
  });

  test("legacy stdio env keys that are not env var names are dropped", () => {
    const manifest = parseManifest(
      legacyCustom({
        mcp: {
          local: {
            type: "stdio",
            command: "npx",
            env: { apiKey: "x", "with-dash": "y", TOKEN: "z" },
          },
        },
      }),
    );
    expect(manifest.runtime?.mcp.local).toMatchObject({ env: ["TOKEN"] });
  });

  test("runtime.capabilities.web / userSummary / pay -> runtime.*", () => {
    const manifest = parseManifest(
      legacyCustom({ web: ["search"], userSummary: ["read"], pay: ["spend"] }),
    );
    expect(manifest.runtime?.web).toEqual(["search"]);
    expect(manifest.runtime?.userSummary).toEqual(["read"]);
    expect(manifest.runtime?.pay).toEqual(["spend"]);
  });

  test("runtime.model.recommended string -> one-element list; capabilities unchanged", () => {
    const manifest = parseManifest(
      legacyCustom(
        {},
        {
          model: {
            recommended: "anthropic/claude-opus-4",
            capabilities: ["tool_use", "vision"],
          },
        },
      ),
    );
    expect(manifest.runtime?.model).toEqual({
      default: {
        type: "llm",
        recommended: ["anthropic/claude-opus-4"],
        capabilities: ["tool_use", "vision"],
        optional: false,
      },
    });
    expect(
      parseManifest(legacyCustom({}, { model: {} })).runtime?.model,
    ).toEqual({ default: { type: "llm", capabilities: [], optional: false } });
  });

  test('runtime.harness "angie" (the managed harness) is refused with a clear message', () => {
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: { harness: "angie", capabilities: {} },
        }),
      ),
    ).toThrow(LEGACY_MANAGED_HARNESS_MESSAGE);
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: {
            harness: "angie",
            capabilities: {},
            customConfig: { entrypoint: "./run" },
          },
        }),
      ),
    ).toThrow(LEGACY_MANAGED_HARNESS_MESSAGE);
  });

  test("a legacy custom manifest gets the current defaults", () => {
    const manifest = parseManifest(legacyCustom({}));
    expect(manifest.entrypoint).toBe("./run");
    expect(manifest.setup).toBeUndefined();
    expect(manifest.meta).toBeUndefined();
    expect(manifest.protocol).toBe("portal.v1");
    expect(manifest.network).toBe("none");
  });

  test('runtime.harness "custom" + customConfig -> entrypoint and setup', () => {
    const manifest = parseManifest(
      toJson({
        ...IDENTITY,
        runtime: {
          harness: "custom",
          capabilities: { memory: [], mcp: {}, web: [], userSummary: [] },
          customConfig: {
            buildCommand: "chmod +x ./angie",
            entrypoint: "./angie",
          },
        },
      }),
    );
    expect(manifest.entrypoint).toBe("./angie");
    expect(manifest.setup).toBe("chmod +x ./angie");
    expect(manifest.meta).toBeUndefined();
    expect(manifest.runtime?.memory).toEqual([]);
  });

  test("runtime.harnessConfig is dropped", () => {
    const manifest = parseManifest(
      legacyCustom(
        { memory: ["owned"] },
        {
          harnessConfig: {
            skillsRoot: "skills",
            soulPromptPath: "SOUL.md",
            systemPromptPath: "SYSTEM.md",
          },
        },
      ),
    );
    expect(manifest).not.toHaveProperty("harnessConfig");
    expect(manifest.runtime).not.toHaveProperty("harnessConfig");
    expect(manifest.runtime?.memory).toEqual(["owned"]);
  });

  test("a legacy capabilities block with no keys yields the empty defaults", () => {
    const manifest = parseManifest(legacyCustom({}));
    expect(manifest.runtime).toEqual({
      memory: [],
      mcp: {},
      web: [],
      userSummary: [],
      pay: [],
    });
  });

  test("a mixed shape is rejected", () => {
    // Legacy runtime keys beside current runtime keys …
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: {
            harness: "custom",
            capabilities: {},
            customConfig: { entrypoint: "./run" },
            memory: ["owned"],
          },
        }),
      ),
    ).toThrow(/Unrecognized key.*memory/);
    // … or beside current top-level keys.
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: {
            harness: "custom",
            capabilities: {},
            customConfig: { entrypoint: "./run" },
          },
          entrypoint: "./run",
        }),
      ),
    ).toThrow(/Unrecognized key.*entrypoint/);
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: {
            harness: "custom",
            capabilities: {},
            customConfig: { entrypoint: "./run" },
          },
          meta: { harness: "pi" },
        }),
      ),
    ).toThrow(/Unrecognized key.*meta/);
  });

  test("keeps the old harness/customConfig agreement rules", () => {
    expect(() =>
      parseManifest(
        toJson({ ...IDENTITY, runtime: { harness: "wiz", capabilities: {} } }),
      ),
    ).toThrow(/runtime\.harness/);
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: { harness: "custom", capabilities: {} },
        }),
      ),
    ).toThrow(/customConfig/);
    expect(() =>
      parseManifest(
        toJson({
          ...IDENTITY,
          runtime: {
            harness: "custom",
            capabilities: {},
            customConfig: { buildCommand: "make" },
          },
        }),
      ),
    ).toThrow(/agent\.json/);
  });

  test("a legacy manifest re-serializes as the current shape and parses again unchanged", () => {
    const first = parseManifest(
      legacyCustom(
        { memory: ["owned"], web: ["search"] },
        { model: { recommended: "a/b" } },
      ),
    );
    const second = parseManifest(toJson(first));
    expect(second).toEqual(first);
    expect(isLegacyManifest(JSON.parse(toJson(first)))).toBe(false);
  });
});

describe("parseManifest — the reference manifest is current-shape and parses", () => {
  const PROTOCOLS = join(import.meta.dir, "../../../vendor/protocols");
  test("the reference manifest is in the current shape", async () => {
    const raw = await Bun.file(
      join(PROTOCOLS, "axe/specs/reference-agent.json"),
    ).json();
    expect(isLegacyManifest(raw)).toBe(false);
    const manifest = parseManifest(JSON.stringify(raw));
    expect(manifest.displayName).toBe("Reference Agent");
    expect(manifest.runtime?.model).toEqual({
      default: {
        type: "llm",
        recommended: ["anthropic/claude-opus-4", "openai/gpt-5"],
        capabilities: ["tool_use"],
        optional: false,
        description: "Talks with the user and runs the tools.",
      },
      fast: {
        type: "llm",
        recommended: ["deepseek/deepseek-v4-flash"],
        capabilities: [],
        optional: false,
        description: "Short, cheap steps such as titles and summaries.",
      },
      triage: {
        type: "systemone",
        recommended: ["typesafe/jev-latest"],
        capabilities: [],
        optional: false,
        description: "Routes each request and scores how urgent it is.",
      },
    });
    expect(manifest.runtime?.mcp.linear).toMatchObject({ type: "http" });
    expect(manifestWarnings(JSON.stringify(raw))).toEqual([]);
    expect(manifest.meta?.harness).toBe("pi");
  });
});

describe("model alias descriptions", () => {
  test("a composer that rewrites agent.json keeps each alias description", () => {
    const manifest = parseManifest(
      JSON.stringify({
        name: "described",
        version: "0.1.0",
        manifestVersion: 1,
        entrypoint: "bun agent.js",
        runtime: {
          model: {
            default: { description: "Talks with the user." },
            triage: {
              type: "systemone",
              optional: true,
              description: "Routes support messages.",
            },
          },
        },
      }),
    );
    const extras = nonDefaultModelAliases(manifest.runtime?.model);
    expect(extras).toEqual({
      triage: {
        type: "systemone",
        optional: true,
        description: "Routes support messages.",
      },
    });
    // `description` comes last, the order the web edit preview writes.
    expect(Object.keys(extras.triage ?? {})).toEqual([
      "type",
      "optional",
      "description",
    ]);
  });
});

describe("image model aliases", () => {
  /** A manifest whose `runtime.model` has a text alias and two image aliases. */
  function imageManifest() {
    return parseManifest(
      toJson({
        ...BASE,
        runtime: {
          model: {
            default: { capabilities: ["tool_use"] },
            art: {
              type: "image",
              recommended: ["example/image-model"],
              capabilities: ["edit"],
              optional: true,
              description: "Illustrations for the story.",
            },
            sketch: { type: "image" },
          },
        },
      }),
    );
  }

  test("a composer that rewrites agent.json keeps every key of an image alias", () => {
    const extras = nonDefaultModelAliases(imageManifest().runtime?.model);
    expect(extras).toEqual({
      art: {
        type: "image",
        recommended: ["example/image-model"],
        capabilities: ["edit"],
        optional: true,
        description: "Illustrations for the story.",
      },
      sketch: { type: "image" },
    });
    // Parsing the rewritten slots gives the same aliases back.
    const again = parseManifest(
      toJson({
        ...BASE,
        runtime: {
          model: { default: { capabilities: ["tool_use"] }, ...extras },
        },
      }),
    );
    expect(again.runtime?.model).toEqual(imageManifest().runtime?.model);
  });

  test("modelAliasesOfType lists the image aliases in declaration order", () => {
    const model = imageManifest().runtime?.model;
    expect(modelAliasesOfType(model, "image")).toEqual(["art", "sketch"]);
    expect(modelAliasesOfType(model, "llm")).toEqual(["default"]);
    expect(modelAliasesOfType(model, "systemone")).toEqual([]);
  });

  test("an image alias is never the default text model", () => {
    expect(defaultModelSlot(imageManifest().runtime?.model)?.type).toBe("llm");
    expect(
      defaultModelSlot({
        art: { type: "image", capabilities: [], optional: false },
      }),
    ).toBeUndefined();
  });
});

describe("speech model aliases", () => {
  /** A manifest whose `runtime.model` has a text alias and two speech aliases. */
  function speechManifest() {
    return parseManifest(
      toJson({
        ...BASE,
        runtime: {
          model: {
            default: { capabilities: ["tool_use"] },
            narrator: {
              type: "speech",
              recommended: ["example/speech-model"],
              capabilities: ["instructions", "timestamps"],
              languages: ["en", "pt-BR", "en"],
              optional: true,
              description: "Reads replies aloud.",
            },
            plain: { type: "speech" },
          },
        },
      }),
    );
  }

  test("a composer that rewrites agent.json keeps every key of a speech alias", () => {
    const extras = nonDefaultModelAliases(speechManifest().runtime?.model);
    expect(extras).toEqual({
      narrator: {
        type: "speech",
        recommended: ["example/speech-model"],
        capabilities: ["instructions", "timestamps"],
        // Deduped in order.
        languages: ["en", "pt-BR"],
        optional: true,
        description: "Reads replies aloud.",
      },
      plain: { type: "speech" },
    });
    // Parsing the rewritten slots gives the same aliases back.
    const again = parseManifest(
      toJson({
        ...BASE,
        runtime: {
          model: { default: { capabilities: ["tool_use"] }, ...extras },
        },
      }),
    );
    expect(again.runtime?.model).toEqual(speechManifest().runtime?.model);
  });

  test("a speech slot always has languages, empty when it requires none", () => {
    const plain = speechManifest().runtime?.model?.plain;
    expect(plain).toEqual({
      type: "speech",
      capabilities: [],
      languages: [],
      optional: false,
    });
  });

  test("modelAliasesOfType lists the speech aliases in declaration order", () => {
    const model = speechManifest().runtime?.model;
    expect(modelAliasesOfType(model, "speech")).toEqual(["narrator", "plain"]);
    expect(modelAliasesOfType(model, "llm")).toEqual(["default"]);
    expect(modelAliasesOfType(model, "image")).toEqual([]);
  });

  test("a speech alias is never the default text model", () => {
    expect(defaultModelSlot(speechManifest().runtime?.model)?.type).toBe("llm");
  });

  test("languages on another type says so, and names the key", () => {
    for (const slot of [
      { languages: ["en"] },
      { type: "image", languages: ["en"] },
      { type: "systemone", languages: ["en"] },
    ]) {
      expect(() =>
        parseManifest(toJson({ ...BASE, runtime: { model: { a: slot } } })),
      ).toThrow(/only a speech slot takes languages/);
    }
  });

  test("a language tag must match SPEECH_LANGUAGE_PATTERN", () => {
    for (const tag of [
      "en",
      "yue",
      "pt-BR",
      "zh-Hant",
      "zh-Hant-TW",
      "es-419",
    ]) {
      expect(SPEECH_LANGUAGE_PATTERN.test(tag)).toBe(true);
    }
    for (const tag of [
      "EN",
      "en-us",
      "english",
      "en-US-x-twain",
      "",
      "e",
      "en_US",
    ]) {
      expect(SPEECH_LANGUAGE_PATTERN.test(tag)).toBe(false);
    }
  });
});

describe("AgentManifestSchema", () => {
  test("is exported and validates an object directly", () => {
    const result = AgentManifestSchema.safeParse(BASE);
    expect(result.success).toBe(true);
  });

  test("validates a stored legacy row the same way parseManifest does", () => {
    const result = AgentManifestSchema.safeParse({
      ...IDENTITY,
      runtime: {
        harness: "custom",
        capabilities: { memory: ["owned"] },
        customConfig: { entrypoint: "./run" },
      },
    });
    expect(result.success).toBe(true);
    expect(result.data?.runtime?.memory).toEqual(["owned"]);
    expect(result.data?.entrypoint).toBe("./run");
  });
});

describe("isSemVer", () => {
  test("accepts SemVer 2.0.0 versions", () => {
    for (const version of ["0.1.0", "1.0.0", "1.2.3-rc.1", "1.2.3+build.5"]) {
      expect(isSemVer(version)).toBe(true);
    }
  });

  test("rejects everything else", () => {
    for (const version of ["1", "1.0", "v1.0.0", "01.0.0", "1.0.0 ", ""]) {
      expect(isSemVer(version)).toBe(false);
    }
  });
});
