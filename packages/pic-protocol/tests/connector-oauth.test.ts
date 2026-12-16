// Real SDK OAuth flows against deterministic metadata and token endpoints, with no external credentials.
import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeConnectorOAuth,
  connectorOAuthCredential,
  fileConnectorOAuthStore,
} from "../src/connector-oauth";

import { endpoint, fixture, redirectUrl } from "./oauth-fixture";

test("OAuth PKCE login survives restart; concurrent 401 refreshes rotate exactly once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connector-oauth-"));
  const remote = fixture();
  try {
    const store = fileConnectorOAuthStore(directory, "calendar");
    await authorizeConnectorOAuth({
      endpoint,
      store,
      redirectUrl,
      authorizationResponse: remote.callback,
      fetch: remote.request,
    });
    const resolver = connectorOAuthCredential({
      endpoint,
      store: fileConnectorOAuthStore(directory, "calendar"),
      fetch: remote.request,
    });
    expect(await resolver.resolve()).toBe("access-0");
    expect(
      await Promise.all([
        resolver.refresh?.("access-0"),
        resolver.refresh?.("access-0"),
      ]),
    ).toEqual(["access-1", "access-1"]);
    expect(remote.refreshes).toBe(1);
    expect(await resolver.resolve()).toBe("access-1");
    const root = join(directory, (await readdir(directory))[0] ?? "missing");
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, "oauth.json"))).mode & 0o777).toBe(0o600);
    const stored = await readFile(join(root, "oauth.json"), "utf8");
    expect(stored).not.toContain("code_verifier");
    expect(stored).not.toContain("approved-code");
    await expect(
      connectorOAuthCredential({
        endpoint: "https://other.example/mcp",
        store,
        fetch: remote.request,
      }).resolve(),
    ).rejects.toThrow("this endpoint");
    await store.transaction(async (session, save) => {
      if (session) {
        session.expiresAt = 0;
        await save(session);
      }
    });
    expect(await resolver.resolve()).toBe("access-2");
    await store.transaction(async (session, save) => {
      if (session) {
        delete session.tokens;
        await save(session);
      }
    });
    await expect(resolver.resolve()).rejects.toThrow("OAuth login");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("OAuth rejects wrong state, callback issuer, metadata issuer and missing PKCE before code exchange", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connector-oauth-refused-"));
  try {
    for (const fault of [
      "state",
      "callback-issuer",
      "metadata-issuer",
      "pkce",
    ]) {
      const remote = fixture();
      if (fault === "pkce") remote.noPkce();
      if (fault === "metadata-issuer") remote.wrongIssuer();
      await expect(
        authorizeConnectorOAuth({
          endpoint,
          store: fileConnectorOAuthStore(directory, fault),
          redirectUrl,
          fetch: remote.request,
          async authorizationResponse(url) {
            const callback = await remote.callback(url);
            if (fault === "state")
              callback.searchParams.set("state", "attacker");
            if (fault === "callback-issuer")
              callback.searchParams.set("iss", "https://attacker.example");
            return callback;
          },
        }),
      ).rejects.toThrow();
      expect(remote.exchanges).toBe(0);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a revoked refresh token is removed without replay or provider error disclosure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "connector-oauth-revoked-"));
  try {
    const remote = fixture();
    const store = fileConnectorOAuthStore(directory, "calendar");
    await authorizeConnectorOAuth({
      endpoint,
      store,
      redirectUrl,
      authorizationResponse: remote.callback,
      fetch: remote.request,
    });
    let attempts = 0;
    const credential = connectorOAuthCredential({
      endpoint,
      store,
      async fetch(input, init) {
        if (new URL(input).pathname === "/token") {
          attempts++;
          return Response.json(
            {
              error: "invalid_grant",
              error_description: "secret-provider-detail",
            },
            { status: 400 },
          );
        }
        return remote.request(input, init);
      },
    });
    await expect(credential.refresh?.("access-0")).rejects.toThrow(
      "authorization failed",
    );
    await expect(credential.resolve()).rejects.toThrow("OAuth login");
    expect(attempts).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
