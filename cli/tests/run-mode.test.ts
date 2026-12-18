// Tests for the `aex run` model-access mode resolution (src/cli/runMode.ts):
// the BYO flag/env precedence, the credential-based platform selection, and
// the unauthenticated fallthrough. All lookups ride injected seams so no test
// touches the user's real config or credentials.

import { expect, test } from "bun:test";
import type { OAuthCredential } from "../src/cli/credentials";
import { resolveRunMode, unauthenticatedRunError } from "../src/cli/runMode";

const CREDENTIAL: OAuthCredential = {
  kind: "oauth2",
  refreshToken: "refresh-token",
  scope: "agent:publish agent:read agent:run",
};

/** Seams that fail loudly if an unexpected lookup happens. */
function rejectingSeams() {
  return {
    platformResolver: async (): Promise<string> => {
      throw new Error("platform lookup not expected");
    },
    credentialLoader: async (): Promise<OAuthCredential | null> => {
      throw new Error("credential lookup not expected");
    },
  };
}

test("an explicit --api-url short-circuits to BYO before any platform lookup", async () => {
  const mode = await resolveRunMode({
    apiUrl: "https://api.example/v1",
    ...rejectingSeams(),
  });
  expect(mode).toEqual({ kind: "byo", apiUrl: "https://api.example/v1" });
});

test("TOKENS_URL and PIC_TOKENS_URL in the shell never select a direct endpoint", async () => {
  const saved = {
    TOKENS_URL: process.env.TOKENS_URL,
    PIC_TOKENS_URL: process.env.PIC_TOKENS_URL,
  };
  process.env.TOKENS_URL = "https://env.example/v1";
  process.env.PIC_TOKENS_URL = "https://env.example/v1";
  try {
    for (const credential of [CREDENTIAL, null]) {
      const mode = await resolveRunMode({
        platformResolver: async () => "https://app.example",
        credentialLoader: async () => credential,
      });
      expect(mode).toEqual({
        kind: credential ? "platform" : "unauthenticated",
        platformUrl: "https://app.example",
      });
    }
    expect(await resolveRunMode({ runtimeProfile: "personal" })).toEqual({
      kind: "local",
      profile: "personal",
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a stored login for the resolved platform selects platform mode", async () => {
  const lookups: string[] = [];
  const mode = await resolveRunMode({
    platform: "https://app.example",
    platformResolver: async (override) => {
      lookups.push(`platform:${override}`);
      return "https://app.example";
    },
    credentialLoader: async (platformUrl) => {
      lookups.push(`credential:${platformUrl}`);
      return CREDENTIAL;
    },
  });
  expect(mode).toEqual({
    kind: "platform",
    platformUrl: "https://app.example",
  });
  expect(lookups).toEqual([
    "platform:https://app.example",
    "credential:https://app.example",
  ]);
});

test("Agency uses the selected platform even with a local default", async () => {
  for (const credential of [CREDENTIAL, null]) {
    const mode = await resolveRunMode({
      runtimeProfile: "agency",
      defaultRuntimeProfile: "personal",
      platformResolver: async () => "https://custom.example",
      credentialLoader: async () => credential,
    });
    expect(mode).toEqual({
      kind: credential ? "platform" : "unauthenticated",
      platformUrl: "https://custom.example",
    });
  }
  expect(
    await resolveRunMode({
      defaultRuntimeProfile: "agency",
      runtimeProfile: "personal",
      ...rejectingSeams(),
    }),
  ).toEqual({ kind: "local", profile: "personal" });
  await expect(
    resolveRunMode({
      apiUrl: "https://example.com",
      runtimeProfile: "agency",
      ...rejectingSeams(),
    }),
  ).rejects.toThrow("cannot be combined");
});

test("no endpoint and no credential resolves to unauthenticated", async () => {
  const mode = await resolveRunMode({
    platformResolver: async () => "https://app.example",
    credentialLoader: async () => null,
  });
  expect(mode).toEqual({
    kind: "unauthenticated",
    platformUrl: "https://app.example",
  });
  const error = unauthenticatedRunError("https://app.example");
  expect(error.message).toContain("aex login");
  expect(error.message).toContain("--api-url");
  expect(error.message).toContain("bring your own providers");
  expect(error.message).toContain("aex setup");
});
