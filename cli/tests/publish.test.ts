// Tests for `aex publish`.
//
// - The content-addressing contract: the CLI computes a bundle's SHA-256 to
//   declare at InitiatePublish, and the backend recomputes it over the same
//   bytes, so the streaming hash must agree with `@axe-protocol/core`'s `hashBytes`.
// - The pure helpers: the `--to` target, the agent links, the release note,
//   and the bundle path.
// - `runPublish` when the host asks the person to approve the publish, end to
//   end against a fake platform over real HTTP (`Bun.serve` on port 0). Real:
//   packing, the local verify, the RPC client and its saved login, the upload.
//   Injected: the browser opener, the clock and the sleep.
//   Accepted: no approve link (one finalize, as before); a link on the web
//   app's origin (printed and opened after the upload, then a finalize every
//   3 s until the outcome); a dropped call during the wait (asked again).
//   Refused: the wait past 15 minutes; any other error during the wait; a
//   refusal after a dropped call (worded as "may have finished"); a link on
//   another origin (printed, never opened); an upload failure (no link).
// - The invite line: the outcome carries `inviteUrl`/`invitesLeft` only when
//   the platform sent them, and `inviteLines` prints them (or nothing).
// - Which approve links aex opens (`isOpenableVerifyUrl`), and the wire fields.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hashBytes, packBundle } from "@axe-protocol/core";
import { saveCredentials } from "../src/cli/credentials";
import { hashFile } from "../src/cli/fileHash";
import { createAppServiceClient, PublishStatus } from "../src/cli/platformApi";
import {
  inviteLines,
  isOpenableVerifyUrl,
  publishedAgentUrls,
  resolveBundlePath,
  resolvePublishTarget,
  resolveReleaseNote,
  runPublish,
} from "../src/cli/publish";
import { stubFetch } from "./support/fetch";

describe("hashFile", () => {
  test("streaming file hash matches hashBytes over the same bytes", async () => {
    const bytes = await packBundle([
      { path: "agent.json", bytes: new TextEncoder().encode('{"name":"x"}\n') },
      {
        path: "SOUL.md",
        bytes: new TextEncoder().encode("hello".repeat(5000)),
      },
    ]);
    const path = join(tmpdir(), `aex-publish-hash-${crypto.randomUUID()}.axe`);
    await Bun.write(path, bytes);
    try {
      const { sha256, size } = await hashFile(path);
      expect(size).toBe(bytes.byteLength);
      expect(sha256).toBe(hashBytes(bytes));
    } finally {
      await rm(path, { force: true });
    }
  });
});

describe("resolvePublishTarget", () => {
  const identity = {
    username: "erik",
    namespaces: [{ handle: "erik" }, { handle: "acme" }],
  };

  test("defaults to the personal namespace when --to is absent", () => {
    expect(resolvePublishTarget(identity, undefined)).toEqual({
      ownerUsername: "erik",
      namespaceHandle: "erik",
    });
  });

  test("normalizes an @-prefixed, mixed-case --to to the canonical handle", () => {
    expect(resolvePublishTarget(identity, "@Acme")).toEqual({
      ownerUsername: "erik",
      namespaceHandle: "acme",
    });
  });

  test("--to the caller's own handle needs no special case", () => {
    expect(resolvePublishTarget(identity, "erik").namespaceHandle).toBe("erik");
  });

  test("rejects a malformed handle before any pack/upload work", () => {
    expect(() => resolvePublishTarget(identity, "bad handle!")).toThrow(
      /invalid namespace handle/,
    );
  });

  test("rejects a namespace the account doesn't belong to, listing options", () => {
    expect(() => resolvePublishTarget(identity, "strangers")).toThrow(
      /not a member of "@strangers".*@erik, @acme/,
    );
  });
});

describe("published agent links", () => {
  test("the page is /@namespace/name and the manage link is the page with ?edit=1", () => {
    expect(
      publishedAgentUrls("https://app.agency/", {
        name: "angie",
        namespaceHandle: "agency",
      }),
    ).toEqual({
      pageUrl: "https://app.agency/@agency/angie",
      webUrl: "https://app.agency/@agency/angie?edit=1",
    });
  });
});

describe("release note", () => {
  const sentBody = async (releaseNote: string | undefined) => {
    let sent = "{}";
    const fetchImpl = stubFetch(
      (_input: Parameters<typeof fetch>[0], init?) => {
        sent = String(init?.body);
        return Response.json({ publishId: "p1", uploadUrl: "https://u" });
      },
    );
    const client = createAppServiceClient(
      "https://host.test",
      async () => "token",
      fetchImpl,
    );
    await client.initiatePublish({
      name: "a",
      version: "1.0.0",
      sha256: "0".repeat(64),
      sizeBytes: 1n,
      releaseNote,
    });
    return JSON.parse(sent);
  };

  test("is sent as releaseNote when given", async () => {
    expect((await sentBody("Faster replies")).releaseNote).toBe(
      "Faster replies",
    );
  });

  test("is absent from the request when not given", async () => {
    expect("releaseNote" in (await sentBody(undefined))).toBe(false);
  });

  test("resolveReleaseNote trims, and treats absent or blank as none", () => {
    expect(resolveReleaseNote("  hi \n")).toBe("hi");
    expect(resolveReleaseNote(undefined)).toBeUndefined();
    expect(resolveReleaseNote("   ")).toBeUndefined();
  });

  test("resolveReleaseNote accepts the limit, counting characters", () => {
    expect(resolveReleaseNote("x".repeat(2000))).toHaveLength(2000);
    expect(resolveReleaseNote("🙂".repeat(2000))).toBeDefined();
  });

  test("resolveReleaseNote refuses a NUL character before any upload", () => {
    expect(() => resolveReleaseNote("a\u0000b")).toThrow(/plain text.*NUL/);
  });

  test("resolveReleaseNote refuses a note over the limit before any upload", () => {
    expect(() => resolveReleaseNote("x".repeat(2001))).toThrow(
      /at most 2000 characters; it is 2001/,
    );
  });
});

describe("resolveBundlePath", () => {
  test("packs a directory into a private temp directory", async () => {
    // A shared, world-writable temp root, as on a multi-user host.
    const root = await mkdtemp(join(tmpdir(), "aex-shared-tmp-"));
    await chmod(root, 0o777);
    const sourceDir = join(root, "src");
    await mkdir(sourceDir);
    await writeFile(
      join(sourceDir, "agent.json"),
      `{"name":"private-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
    );
    await writeFile(join(sourceDir, "SOUL.md"), "a private prompt\n");
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = root;
    try {
      const { bundlePath, tempDir } = await resolveBundlePath(sourceDir);
      expect(tempDir).toBeDefined();
      expect(dirname(bundlePath)).toBe(tempDir ?? "");
      expect(dirname(tempDir ?? "")).toBe(root);
      // Only the owner can list or open anything inside the directory.
      expect((await stat(tempDir ?? "")).mode & 0o777).toBe(0o700);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("uses an existing bundle file as-is", async () => {
    expect(await resolveBundlePath("/no/such/agent.axe")).toEqual({
      bundlePath: "/no/such/agent.axe",
    });
  });
});

// ---------------------------------------------------------------------------
// runPublish when the host asks the person to approve the publish
// ---------------------------------------------------------------------------

/** The approve link the fake platform sends: the local web app, the origin
 * aex trusts for a platform on localhost (`approvalWebOrigin`). */
const VERIFY_URL = "http://localhost:5173/publish/p1";
const FINISHED = {
  status: "PUBLISH_STATUS_COMPLETE",
  publishId: "p1",
  agent: { id: "a1", name: "demo", version: "0.1.0" },
};
/** The InitiatePublish reply; `verifyUrl` is absent from an older backend. */
interface InitiateReply {
  publishId: string;
  uploadUrl: string;
  verifyUrl?: string;
}

const AWAITING = {
  status: "PUBLISH_STATUS_AWAITING_VERIFICATION",
  publishId: "p1",
};

/** A FinalizePublish answer that is an error: the HTTP status and the Connect code. */
interface FinalizeError {
  httpStatus: number;
  code: string;
}

/** A FinalizePublish that never answers (a stalled platform). */
const STALL = { stall: true } as const;
/** A FinalizePublish that sends its headers and part of its body, then stops. */
const STALL_BODY = { stallBody: true } as const;

/** A FinalizePublish reply the fake platform sends, as JSON. */
interface FinalizeReply {
  status: string;
  publishId: string;
  agent?: { id: string; name: string; version: string };
  issues?: string[];
  inviteUrl?: string;
  /** A number; a string lets a test send a malformed value. */
  invitesLeft?: number | string;
}

/** One scripted FinalizePublish answer: a reply, an error, or no answer. */
type FinalizeAnswer =
  | FinalizeReply
  | FinalizeError
  | typeof STALL
  | typeof STALL_BODY;

/** Whether a scripted FinalizePublish answer is an error. */
function isFinalizeError(body: FinalizeAnswer): body is FinalizeError {
  return "httpStatus" in body;
}

/** What one publish sends the fake platform, and how it answers. */
interface PlatformScript {
  verifyUrl?: string;
  uploadStatus?: number;
  finalizeBodies: FinalizeAnswer[];
  /** How far each sleep moves the clock; default the time asked for. */
  clockStepMs?: number;
  events: string[];
  initiateBodies: string[];
  finalizeCalls: number;
}

let script: PlatformScript = {
  finalizeBodies: [],
  events: [],
  initiateBodies: [],
  finalizeCalls: 0,
};

/** The fake platform, over real HTTP: WhoAmI, InitiatePublish, FinalizePublish
 * and the object store's upload URL, answering from the current `script`. */
const platformServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/upload") {
      await req.arrayBuffer();
      script.events.push("upload");
      return new Response(null, { status: script.uploadStatus ?? 200 });
    }
    if (path.endsWith("/WhoAmI")) {
      return Response.json({
        userId: "u1",
        username: "erik",
        displayUsername: "erik",
        email: "e@x.test",
        namespaces: [{ handle: "erik", displayName: "Erik", kind: "personal" }],
      });
    }
    if (path.endsWith("/InitiatePublish")) {
      script.initiateBodies.push(await req.text());
      const reply: InitiateReply = {
        publishId: "p1",
        uploadUrl: `${platformUrl}/upload`,
      };
      if (script.verifyUrl) reply.verifyUrl = script.verifyUrl;
      return Response.json(reply);
    }
    if (path.endsWith("/FinalizePublish")) {
      script.events.push("finalize");
      const body =
        script.finalizeBodies[
          Math.min(script.finalizeCalls, script.finalizeBodies.length - 1)
        ];
      script.finalizeCalls += 1;
      if (body && "stall" in body) return new Promise<Response>(() => {});
      if (body && "stallBody" in body) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"status":'));
          },
        });
        return new Response(stream, {
          headers: { "content-type": "application/json" },
        });
      }
      if (body && isFinalizeError(body)) {
        return Response.json(
          { code: body.code, message: "fake failure" },
          { status: body.httpStatus },
        );
      }
      return Response.json(body);
    }
    return new Response("not found", { status: 404 });
  },
});
const platformUrl = `http://127.0.0.1:${platformServer.port}`;

afterAll(() => {
  platformServer.stop(true);
});

/** A bundle folder that passes the local verify. */
async function writeDemoBundle(dir: string): Promise<void> {
  await writeFile(
    join(dir, "agent.json"),
    `{"name":"demo","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(dir, "agent.js"), "console.log('hi');\n");
  await writeFile(join(dir, "SOUL.md"), "a demo\n");
}

/**
 * Runs `runPublish` against the fake platform with a saved login, in its own
 * config folder and its own temp folder (so the packed bundle is the only
 * thing aex writes there). `events` records the order of effects.
 */
async function publishWith(options: {
  verifyUrl?: string;
  uploadStatus?: number;
  finalizeBodies: FinalizeAnswer[];
  clockStepMs?: number;
}) {
  const root = await mkdtemp(join(tmpdir(), "aex-publish-run-"));
  const bundleDir = join(root, "bundle");
  const configDir = join(root, "config");
  const ownTmp = join(root, "tmp");
  await Promise.all(
    [bundleDir, configDir, ownTmp].map((d) => mkdir(d, { recursive: true })),
  );
  await writeDemoBundle(bundleDir);
  script = { ...options, events: [], initiateBodies: [], finalizeCalls: 0 };
  const saved = { xdg: process.env.XDG_CONFIG_HOME, tmp: process.env.TMPDIR };
  process.env.XDG_CONFIG_HOME = configDir;
  process.env.TMPDIR = ownTmp;
  await saveCredentials(platformUrl, {
    kind: "oauth2",
    refreshToken: "refresh-1",
    accessToken: "access-1",
    accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
  });
  /** Whether the packed bundle was still in the temp folder when the wait began. */
  let packedDuringWait: boolean | undefined;
  let clock = 0;
  const log = spyOn(console, "log").mockImplementation(() => {});
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const result = await runPublish(
      { input: bundleDir, platformUrl },
      {
        openUrl: (url) => script.events.push(`open ${url}`),
        sleep: async (ms) => {
          // A deadline that never fires must fail the test, not hang it.
          if (script.events.length > 2000) throw new Error("runaway wait");
          packedDuringWait ??= (await readdir(ownTmp)).length > 0;
          clock += options.clockStepMs ?? ms;
          script.events.push(`sleep ${ms}`);
        },
        now: () => clock,
      },
    ).then(
      (outcome) => ({ outcome, error: undefined }),
      (error: Error) => ({ outcome: undefined, error }),
    );
    return {
      ...result,
      events: script.events,
      initiateBodies: script.initiateBodies,
      packedDuringWait,
      printed: log.mock.calls.map((c) => String(c[0])),
    };
  } finally {
    log.mockRestore();
    stdout.mockRestore();
    for (const [key, value] of [
      ["XDG_CONFIG_HOME", saved.xdg],
      ["TMPDIR", saved.tmp],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

describe("aex publish when the host asks for an approve", () => {
  test("initiate always says this aex can wait for verification", async () => {
    const run = await publishWith({ finalizeBodies: [FINISHED] });
    expect(JSON.parse(run.initiateBodies[0] ?? "{}")).toMatchObject({
      supportsVerification: true,
    });
  });

  test("an empty verifyUrl finalizes once and opens nothing", async () => {
    const run = await publishWith({ finalizeBodies: [FINISHED] });
    expect(run.error).toBeUndefined();
    expect(run.outcome?.name).toBe("demo");
    expect(run.events).toEqual(["upload", "finalize"]);
  });

  test("a set verifyUrl is printed and opened after the upload, finalize repeats while awaiting, then the outcome is rendered", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING, AWAITING, FINISHED],
    });
    expect(run.error).toBeUndefined();
    expect(run.outcome?.agentId).toBe("a1");
    expect(run.events).toEqual([
      "upload",
      `open ${VERIFY_URL}`,
      "finalize",
      "sleep 3000",
      "finalize",
      "sleep 3000",
      "finalize",
    ]);
    expect(run.printed).toContain(
      `Approve this publish in your browser: ${VERIFY_URL}`,
    );
    expect(
      run.printed.filter((l) => l.includes("waiting for approval")),
    ).toHaveLength(1);
  });

  test("a publish that is rejected after the approve renders the rejection", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [
        AWAITING,
        { status: "PUBLISH_STATUS_FAILED", publishId: "p1", issues: [] },
      ],
    });
    expect(run.error?.message).toMatch(/publish rejected/);
  });

  test("the wait stops after 15 minutes and says to run aex publish again", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING],
    });
    expect(run.outcome).toBeUndefined();
    expect(run.error?.message).toBe(
      "not approved in time; run aex publish again",
    );
    // 15 minutes at 3 s a poll: 300 finalizes and 300 sleeps, no more. The
    // last sleep reaches the deadline, so no finalize starts with no time left.
    expect(run.events.filter((e) => e === "finalize")).toHaveLength(300);
    expect(run.events.filter((e) => e === "sleep 3000")).toHaveLength(300);
    expect(run.events.at(-1)).toBe("sleep 3000");
  });

  test("a dropped connection during the wait is asked again, and the publish finishes", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [
        AWAITING,
        { httpStatus: 503, code: "unavailable" },
        FINISHED,
      ],
    });
    expect(run.error).toBeUndefined();
    expect(run.outcome?.agentId).toBe("a1");
    expect(run.events.filter((e) => e === "finalize")).toHaveLength(3);
  });

  test("a dropped first call after the link opens is asked again", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [{ httpStatus: 503, code: "unavailable" }, FINISHED],
    });
    expect(run.error).toBeUndefined();
    expect(run.events).toEqual([
      "upload",
      `open ${VERIFY_URL}`,
      "finalize",
      "sleep 3000",
      "finalize",
    ]);
  });

  test("a stalled platform cannot hold the wait past the deadline", async () => {
    // The first sleep moves the clock to 100 ms before the deadline, so the
    // stalled call must give up after about 100 ms of real time.
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING, STALL],
      clockStepMs: 15 * 60_000 - 100,
    });
    expect(run.error?.message).toBe(
      "not approved in time; run aex publish again",
    );
    // The last sleep is cut to the time left, not the full 3 s.
    expect(run.events).toContain("sleep 100");
  });

  test("a body that stalls after the headers also ends at the deadline", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING, STALL_BODY],
      clockStepMs: 15 * 60_000 - 100,
    });
    expect(run.error?.message).toBe(
      "not approved in time; run aex publish again",
    );
  });

  test("any other failure during the wait ends the publish", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [
        AWAITING,
        { httpStatus: 403, code: "permission_denied" },
        FINISHED,
      ],
    });
    expect(run.outcome).toBeUndefined();
    expect(run.error?.message).toMatch(/fake failure/);
    expect(run.events.filter((e) => e === "finalize")).toHaveLength(2);
  });

  test("a refusal after a dropped connection says the publish may have finished", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [
        AWAITING,
        { httpStatus: 503, code: "unavailable" },
        { httpStatus: 400, code: "failed_precondition" },
      ],
    });
    expect(run.outcome).toBeUndefined();
    expect(run.error?.message).toBe(
      `the publish may have finished; check the agent's page: ${platformUrl}/@erik/demo`,
    );
  });

  test("a link on another origin is printed and not opened", async () => {
    const other = "https://evil.test/publish/p1";
    const run = await publishWith({
      verifyUrl: other,
      finalizeBodies: [AWAITING, FINISHED],
    });
    expect(run.error).toBeUndefined();
    expect(run.printed).toContain(
      `Approve this publish in your browser: ${other}`,
    );
    expect(run.events.some((e) => e.startsWith("open"))).toBe(false);
  });

  test("validating… is shown only when there is no link to approve", async () => {
    const withLink = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING, FINISHED],
    });
    const withoutLink = await publishWith({ finalizeBodies: [FINISHED] });
    const says = (printed: string[]) =>
      printed.some((l) => l.includes("validating"));
    expect(says(withLink.printed)).toBe(false);
    expect(says(withoutLink.printed)).toBe(true);
  });

  test("the packed bundle is deleted before the wait, so a Ctrl-C leaves nothing", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      finalizeBodies: [AWAITING, FINISHED],
    });
    expect(run.error).toBeUndefined();
    expect(run.packedDuringWait).toBe(false);
  });

  test("an upload failure never opens the link", async () => {
    const run = await publishWith({
      verifyUrl: VERIFY_URL,
      uploadStatus: 500,
      finalizeBodies: [AWAITING],
    });
    expect(run.error?.message).toMatch(/upload failed: 500/);
    expect(run.events).toEqual(["upload"]);
  });
});

describe("which approve links aex opens", () => {
  test.each([
    [
      "a link on the web app's own origin opens",
      "https://host.test/publish/p1",
      "https://host.test",
      true,
    ],
    [
      "a link on the local web app opens for a local platform",
      "http://localhost:5173/publish/p1",
      "http://localhost:3000",
      true,
    ],
    [
      "a link on the API origin does not open when the web app is elsewhere",
      "http://localhost:3000/publish/p1",
      "http://localhost:3000",
      false,
    ],
    [
      "a link on another origin does not open",
      "https://evil.test/publish/p1",
      "https://host.test",
      false,
    ],
    [
      "an http link does not open for an https platform",
      "http://host.test/publish/p1",
      "https://host.test",
      false,
    ],
    [
      "a javascript: link does not open",
      "javascript:alert(1)",
      "https://host.test",
      false,
    ],
    [
      "a file: link does not open",
      "file:///etc/passwd",
      "https://host.test",
      false,
    ],
    [
      "a link with & in its query does not open",
      "https://host.test/publish/p1?a=1&calc",
      "https://host.test",
      false,
    ],
    [
      "a link with & in its path does not open",
      "https://host.test/publish/p1&calc",
      "https://host.test",
      false,
    ],
    [
      "a link to another page does not open",
      "https://host.test/settings",
      "https://host.test",
      false,
    ],
    [
      "a link with a fragment does not open",
      "https://host.test/publish/p1#x",
      "https://host.test",
      false,
    ],
    [
      "a link with user info does not open",
      "https://user&calc&@host.test/publish/p1",
      "https://host.test",
      false,
    ],
    [
      "a link with a tab that the URL parser drops does not open",
      "https://host.test/publish/p1\t",
      "https://host.test",
      false,
    ],
    [
      "text that is not a URL does not open",
      "publish/p1",
      "https://host.test",
      false,
    ],
  ])("%s", (_sentence, link, platform, opens) => {
    expect(isOpenableVerifyUrl(link, platform)).toBe(opens);
  });
});

describe("the publish wire for verification", () => {
  const initiate = async (response: InitiateReply) => {
    const client = createAppServiceClient(
      "https://host.test",
      async () => "token",
      stubFetch(() => Response.json(response)),
    );
    return client.initiatePublish({
      name: "a",
      version: "1.0.0",
      sha256: "0".repeat(64),
      sizeBytes: 1n,
    });
  };

  test("a missing verifyUrl (an older backend) reads as an empty string", async () => {
    const r = await initiate({ publishId: "p1", uploadUrl: "https://u" });
    expect(r.verifyUrl).toBe("");
  });

  test("verifyUrl is read when the backend sends it", async () => {
    const r = await initiate({
      publishId: "p1",
      uploadUrl: "https://u",
      verifyUrl: VERIFY_URL,
    });
    expect(r.verifyUrl).toBe(VERIFY_URL);
  });

  test("status 4 decodes as awaiting verification", async () => {
    const client = createAppServiceClient(
      "https://host.test",
      async () => "token",
      stubFetch(() => Response.json(AWAITING)),
    );
    const r = await client.finalizePublish({ publishId: "p1" });
    expect(r.status).toBe(PublishStatus.AWAITING_VERIFICATION);
    expect(PublishStatus.AWAITING_VERIFICATION).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// The invite line after a public publish
// ---------------------------------------------------------------------------

describe("the invite line", () => {
  const INVITE = "https://platform.test/signup?invite=abc123";

  test("a response with an invite puts it on the outcome", async () => {
    const run = await publishWith({
      finalizeBodies: [{ ...FINISHED, inviteUrl: INVITE, invitesLeft: 4 }],
    });
    expect(run.error).toBeUndefined();
    expect(run.outcome?.inviteUrl).toBe(INVITE);
    expect(run.outcome?.invitesLeft).toBe(4);
  });

  test("a response without one leaves both fields off the outcome", async () => {
    const run = await publishWith({ finalizeBodies: [FINISHED] });
    expect(run.error).toBeUndefined();
    expect(run.outcome).toBeDefined();
    expect(run.outcome && "inviteUrl" in run.outcome).toBe(false);
    expect(run.outcome && "invitesLeft" in run.outcome).toBe(false);
  });

  test("an empty inviteUrl reads as none", async () => {
    const run = await publishWith({
      finalizeBodies: [{ ...FINISHED, inviteUrl: "", invitesLeft: 0 }],
    });
    expect(run.outcome && "inviteUrl" in run.outcome).toBe(false);
  });

  test("a malformed invitesLeft drops the invite and the publish still succeeds", async () => {
    const run = await publishWith({
      finalizeBodies: [{ ...FINISHED, inviteUrl: INVITE, invitesLeft: "x" }],
    });
    expect(run.error).toBeUndefined();
    expect(run.outcome?.name).toBe("demo");
    expect(run.outcome && "inviteUrl" in run.outcome).toBe(false);
    expect(run.outcome && "invitesLeft" in run.outcome).toBe(false);
  });

  test("inviteLines prints the link, then the count, aligned with the other labels", () => {
    // The count line is gray in a terminal; compare the text without color.
    const lines = inviteLines({
      visibility: "public",
      inviteUrl: INVITE,
      invitesLeft: 4,
    });
    expect(lines.map((line) => Bun.stripANSI(line))).toEqual([
      `  invite:     ${INVITE}`,
      "  4 left · whoever signs up with it skips the waitlist",
    ]);
  });

  test("inviteLines prints nothing for a public publish without an invite", () => {
    expect(inviteLines({ visibility: "public" })).toEqual([]);
  });

  test("inviteLines for an open publish with an invite shows the lines and no hint", () => {
    const lines = inviteLines({
      visibility: "open",
      inviteUrl: INVITE,
      invitesLeft: 2,
    }).map((line) => Bun.stripANSI(line));
    expect(lines).toEqual([
      `  invite:     ${INVITE}`,
      "  2 left · whoever signs up with it skips the waitlist",
    ]);
  });

  test("inviteLines for a private publish says how to get an invite link", () => {
    expect(
      inviteLines({ visibility: "private" }).map((line) => Bun.stripANSI(line)),
    ).toEqual([
      "  Publish with --public or --open to get an invite link: whoever signs up with it skips the waitlist",
    ]);
  });
});
