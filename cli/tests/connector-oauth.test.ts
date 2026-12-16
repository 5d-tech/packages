// Exercises the actual loopback callback listener while the OAuth service remains a fixture.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorOAuthCredential } from "@pic-protocol/core/connector-oauth";
import {
  connectorOAuthStore,
  loginConnectorOAuth,
} from "../src/cli/connectorOAuth";
import type { PromptIO } from "../src/cli/permissionPrompt";
import { endpoint, fixture } from "./fixtures/oauth-fixture";

test("OAuth loopback rejects a wrong state and accepts one browser callback without exposing tokens", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aex-oauth-cli-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = directory;
  const remote = fixture();
  const messages: string[] = [];
  let browser: Promise<void> | undefined;
  let callback: URL | undefined;
  const io: PromptIO = {
    isTTY: false,
    async ask() {
      throw new Error("Unexpected prompt");
    },
    say(message) {
      messages.push(message);
      if (!message.startsWith("Open this URL")) return;
      browser = (async () => {
        const authorization = new URL(message.split("\n")[1] ?? "");
        callback = await remote.callback(authorization);
        const wrong = new URL(callback);
        wrong.searchParams.set("state", "wrong-state");
        expect((await fetch(wrong)).status).toBe(400);
        expect((await fetch(callback)).status).toBe(200);
      })();
    },
    warn(message) {
      messages.push(message);
    },
    close() {},
  };
  try {
    await loginConnectorOAuth(
      { account: "calendar", endpoint, fetch: remote.request },
      io,
    );
    await browser;
    const credential = connectorOAuthCredential({
      endpoint,
      store: await connectorOAuthStore("calendar"),
      fetch: remote.request,
    });
    expect(await credential.resolve()).toBe("access-0");
    expect(messages.join("\n")).not.toContain("access-0");
    expect(messages.join("\n")).not.toContain("refresh-0");
    if (!callback) throw new Error("Missing callback");
    await expect(fetch(callback)).rejects.toThrow();
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
