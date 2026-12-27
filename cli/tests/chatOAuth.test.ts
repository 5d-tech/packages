// Drive the real Portal chat controller against Example Bank, including browser consent and loopback.
//
// Example Bank is `bank-auth` in 5d-tech/agents. The tests load it from an
// installed checkout of that repository: the one AGENTS names, or one beside
// this repository. Without one, only the loopback discovery tests run.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { renderPromptPlaceholder } from "../src/cli/chat";
import { toolSummary } from "../src/cli/chatActivity";
import { agentRefusalHint, createChatController } from "../src/cli/chatCommand";
import { cliErrorMessage } from "../src/cli/rpcClient";
import { formatCliError } from "../src/cli/termUi";

const AGENTS = process.env.AGENTS ?? join(import.meta.dir, "../../../agents");
const BANK = join(AGENTS, "bank-auth/src");
const haveBank = existsSync(join(BANK, "server.ts"));

/** The parts of bank-auth these tests call. */
interface BankModules {
  createHostedBank(opts: {
    origin: string;
    localOrigin: string;
    required: boolean;
    database: string;
  }): Promise<{ fetch: (r: Request) => Response | Promise<Response> }>;
  headlessUser(
    email: string,
    password: string,
  ): (url: string) => Promise<string>;
}

async function bankModules(): Promise<BankModules> {
  const [server, user] = await Promise.all([
    import(join(BANK, "server.ts")),
    import(join(BANK, "headless-user.ts")),
  ]);
  return {
    createHostedBank: server.createHostedBank,
    headlessUser: user.headlessUser,
  };
}

/** Serve a local bank with the same issuer and resource discovery as its hosted deployment. */
async function bank(required = false) {
  let handle: (r: Request) => Response | Promise<Response> = () =>
    new Response(null, { status: 503 });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (r) => handle(r),
  });
  const origin = `http://localhost:${server.port}`;
  const { createHostedBank, headlessUser } = await bankModules();
  const app = await createHostedBank({
    origin,
    localOrigin: origin,
    required,
    database: ":memory:",
  });
  handle = app.fetch;
  const browser = headlessUser("alice@example.com", "alice-password");
  const scopes: string[] = [];
  const callbacks: Promise<number>[] = [];
  const controller = createChatController({
    url: origin,
    openBrowser(url) {
      const params = new URL(url).searchParams;
      expect(params.get("resource")).toBe(`${origin}/portal.v1`);
      expect(params.get("code_challenge_method")).toBe("S256");
      scopes.push(params.get("scope") ?? "");
      callbacks.push(
        browser(url).then(async (redirect) => (await fetch(redirect)).status),
      );
    },
  });
  let allow = true;
  const welcome = Promise.withResolvers<void>();
  const stop = controller.subscribe(({ signIn, isStreaming, messages }) => {
    if (
      !isStreaming &&
      messages.some((m) => m.text.includes("Welcome to Example Bank"))
    )
      welcome.resolve();
    if (signIn && !signIn.waiting) controller.answerSignIn(signIn.id, allow);
  });
  return {
    welcome: welcome.promise,
    controller,
    scopes,
    callbacks,
    decline() {
      allow = false;
    },
    accept() {
      allow = true;
    },
    close() {
      stop();
      controller.dispose();
      server.stop(true);
    },
  };
}

test.skipIf(!haveBank)(
  "optional Portal login can be declined, retried and used on later turns",
  async () => {
    const b = await bank();
    try {
      await b.controller.initialize();
      await b.welcome;
      expect(b.scopes).toEqual([]);
      b.decline();
      await b.controller.submitPrompt("Sign in");
      expect(b.controller.getState().messages.at(-1)?.text).toContain(
        "signed out",
      );
      expect(b.scopes).toEqual([]);
      b.accept();
      await b.controller.submitPrompt("Sign in");
      const messages = b.controller.getState().messages.map((m) => m.text);
      expect(messages.join("\n")).toContain("Welcome to Example Bank");
      expect(messages.join("\n")).toContain(
        "signed in to Example Bank as Alice",
      );
      await b.controller.submitPrompt("Who am I?");
      expect(b.controller.getState().messages.at(-1)?.text).toContain("Alice");
      expect(b.scopes).toEqual(["openid profile"]);
      expect(b.controller.grantedScope()?.split(" ")).not.toContain(
        "accounts:read",
      );
      expect(await Promise.all(b.callbacks)).toEqual([200]);
      const prompts: string[] = [];
      const stop = b.controller.subscribe((state) => {
        if (state.signIn && !state.signIn.waiting)
          prompts.push(
            `${state.signIn.additionalScope} · ${renderPromptPlaceholder(state)}`,
          );
      });
      await b.controller.submitPrompt("whats my balance?");
      stop();
      expect(prompts).toEqual([
        "accounts:read · Type /signin to review additional access",
      ]);
      const tools = b.controller
        .getState()
        .messages.flatMap((m) => (m.tool ? [m.tool] : []));
      expect(tools.map((t) => t.status)).toEqual(["failed", "completed"]);
      const refused = tools[0];
      expect(refused && toolSummary(refused)).toContain("Permission required");
      expect(refused?.output).toContain("not_authorized");
      const granted = b.controller.grantedScope();
      expect(granted?.split(" ")).toContain("accounts:read");
      expect(b.controller.getState().messages).toContainEqual(
        expect.objectContaining({
          role: "system",
          text: `Granted access · ${granted}`,
        }),
      );
      expect(b.scopes.at(-1)?.split(" ")).toContain("accounts:read");
      expect(b.scopes.at(-1)?.split(" ")).not.toContain("payments:write");
      expect(b.controller.getState().messages.at(-1)?.text).toContain(
        "Checking",
      );
      expect(b.controller.getState().signIn).toBeUndefined();
      expect(b.controller.getState().signInStatus).toContain("Signed in");
      await b.controller.signOut();
      expect(b.controller.portalSession()).toBeUndefined();
      expect(b.controller.grantedScope()).toBeUndefined();
    } finally {
      b.close();
    }
  },
  15000,
);

test.skipIf(!haveBank)(
  "a Portal challenge can require login at session creation",
  async () => {
    const b = await bank(true);
    try {
      await b.controller.initialize();
      await b.welcome;
      expect(b.scopes).toEqual(["openid"]);
      expect(await Promise.all(b.callbacks)).toEqual([200]);
      await b.controller.submitPrompt("Who am I?");
      expect(b.controller.getState().messages.at(-1)?.text).toContain("Alice");
    } finally {
      b.close();
    }
  },
  15000,
);

for (const [status, message] of [
  [200, "Portal OAuth resource mismatch"],
  [401, "Portal resource discovery failed (HTTP 401)"],
] as const) {
  test(`sign-in reports only "${message}" before opening a browser`, async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/metadata") {
          if (status === 401) return new Response("private detail", { status });
          return Response.json({
            resource: `${url.origin}/other/portal.v1`,
            authorization_servers: [url.origin],
          });
        }
        if (url.pathname.endsWith("/sessions"))
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${url.origin}/metadata"`,
            },
          });
        return new Response(null, { status: 404 });
      },
    });
    let opened = false;
    const controller = createChatController({
      url: server.url.href,
      openBrowser() {
        opened = true;
      },
    });
    const stop = controller.subscribe(({ signIn }) => {
      if (signIn && !signIn.waiting) controller.answerSignIn(signIn.id, true);
    });
    try {
      // An agent OAuth 401 used to append the platform login hint.
      const err = await controller.initialize().catch((cause) => cause);
      expect(err).toBeInstanceOf(Error);
      const hint = agentRefusalHint(err);
      for (const command of ["chat", "run"]) {
        expect(
          formatCliError(command, cliErrorMessage(err), { isTTY: false }, hint),
        ).toBe(`${command} failed: ${message}`);
      }
      expect(opened).toBe(false);
      expect(controller.getState().signIn).toBeUndefined();
    } finally {
      stop();
      controller.dispose();
      server.stop(true);
    }
  });
}
