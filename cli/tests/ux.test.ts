// Unit tests for CLI UX improvements: default TUI / --serve resolution,
// terminal UI helpers, sessions command, doctor formatting, and completions.

import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PortalError } from "@portal-protocol/core/v1";
import { agentRefusalHint } from "../src/cli/chatCommand";
import {
  generateCompletionScript,
  parseCompletionShell,
} from "../src/cli/completion";
import { formatDoctorReport } from "../src/cli/doctor";
import type { PromptIO } from "../src/cli/permissionPrompt";
import { resolveEffectiveTui } from "../src/cli/run";
import { unauthenticatedRunError } from "../src/cli/runMode";
import { chooseRunSession } from "../src/cli/runSession";
import {
  makeSessionFolders,
  sessionFolders,
  writeSessionMeta,
} from "../src/cli/sessionFolders";
import {
  formatSessionTable,
  listSavedSessions,
  pruneSavedSessions,
  removeSavedSession,
  resolveSessionByIdOrPrefix,
} from "../src/cli/sessionsCommand";
import {
  createSpinner,
  errorHint,
  formatBytes,
  formatCliError,
  formatRelativeTime,
} from "../src/cli/termUi";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aex-ux-"));
  dirs.push(dir);
  return dir;
}

test("resolveEffectiveTui defaults to TUI on a TTY unless --serve or --chat/--web is set", () => {
  expect(resolveEffectiveTui({}, true)).toBe(true);
  expect(resolveEffectiveTui({}, false)).toBe(false);
  expect(resolveEffectiveTui({ serve: true }, true)).toBe(false);
  expect(resolveEffectiveTui({ chat: true }, true)).toBe(false);
  expect(resolveEffectiveTui({ web: true }, true)).toBe(false);
  expect(resolveEffectiveTui({ tui: true }, false)).toBe(true);
  expect(resolveEffectiveTui({ fromExport: "chat.tar.gz" }, false)).toBe(true);
  expect(() => resolveEffectiveTui({ serve: true, tui: true }, true)).toThrow(
    /--serve and --tui/,
  );
  expect(() =>
    resolveEffectiveTui({ serve: true, fromExport: "chat.tar.gz" }, true),
  ).toThrow(/--serve with --from-export/);
});

test("formatBytes and formatRelativeTime produce compact human-readable strings", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(2048)).toBe("2.00 KB");
  expect(formatBytes(15 * 1024 * 1024)).toBe("15.0 MB");

  const now = new Date("2026-11-28T12:00:00Z").getTime();
  expect(formatRelativeTime("2026-11-28T11:59:40Z", now)).toBe("just now");
  expect(formatRelativeTime("2026-11-28T11:45:00Z", now)).toBe("15m ago");
  expect(formatRelativeTime("2026-11-28T09:00:00Z", now)).toBe("3h ago");
  expect(formatRelativeTime("2026-11-25T12:00:00Z", now)).toBe("3d ago");
  expect(formatRelativeTime("2026-10-01T12:00:00Z", now)).toBe("Oct 1");
});

test("createSpinner animates on a TTY and stays silent on non-TTY", () => {
  const ttyWrites: string[] = [];
  const ttySpinner = createSpinner(
    { isTTY: true, write: (chunk) => ttyWrites.push(chunk) },
    {},
  );
  ttySpinner.start("Booting…");
  ttySpinner.update("Starting…");
  ttySpinner.stop();
  expect(ttyWrites.some((w) => w.includes("Booting…"))).toBe(true);
  expect(ttyWrites.some((w) => w.includes("Starting…"))).toBe(true);
  expect(ttyWrites.at(-1)).toBe("\r\x1b[2K");

  const pipeWrites: string[] = [];
  const pipeSpinner = createSpinner(
    { isTTY: false, write: (chunk) => pipeWrites.push(chunk) },
    {},
  );
  pipeSpinner.start("Booting…");
  pipeSpinner.stop();
  expect(pipeWrites).toEqual([]);
});

test("errorHint and formatCliError add actionable next-step guidance", () => {
  expect(
    errorHint(unauthenticatedRunError("https://app.example").message),
  ).toBeUndefined();
  expect(errorHint("401 Unauthorized")).toContain("aex login");
  expect(errorHint("ENOENT: agent.json not found")).toContain("aex init");
  expect(errorHint("fetch failed: ECONNREFUSED")).toContain("aex config");
  expect(errorHint("something unrelated")).toBeUndefined();

  const formatted = formatCliError("run", "not logged in", {
    isTTY: false,
  });
  expect(formatted).toContain("run failed: not logged in");
  expect(formatted).toContain("hint: Run `aex login`");
});

/** The line under the failure that `chat <url>` and `run <url>` print. */
function refusalLine(status: number, tokenEnv?: string): string | undefined {
  const error = new PortalError(status, "http-error", `${status} Refused`);
  const hint = agentRefusalHint(error, tokenEnv);
  return formatCliError("chat", error.message, { isTTY: false }, hint).split(
    "\n",
  )[1];
}

test("a 401 from an agent URL without --token-env says how to pass one", () => {
  expect(refusalLine(401)).toBe(
    "hint: This agent refused the connection. Sign in when the chat asks, or put a bearer token in an environment variable and pass its name with `--token-env <name>`.",
  );
});

test("a 401 with --token-env names the variable that was refused", () => {
  expect(refusalLine(401, "AGENT_TOKEN")).toBe(
    "hint: The agent refused the token in AGENT_TOKEN. Check that it is current and meant for this agent.",
  );
});

test("a 403 from an agent URL says to check what the caller can access", () => {
  expect(refusalLine(403)).toBe(
    "hint: The agent does not allow this request. Check what your token or sign-in can access.",
  );
});

test("other errors keep their ordinary hint", () => {
  expect(refusalLine(500)).toBeUndefined();
  const error = new Error("401 Unauthorized");
  const hint = agentRefusalHint(error);
  expect(
    formatCliError("run", error.message, { isTTY: false }, hint),
  ).toContain("hint: Run `aex login`");
});

test("chooseRunSession uses io.pick when available on a TTY", async () => {
  const home = await makeTempHome();
  const sha = "a".repeat(64);
  const f1 = sessionFolders("sess-first-0001", home);
  await makeSessionFolders(f1);
  await writeSessionMeta(
    f1,
    {
      sessionId: "sess-first-0001",
      agent: { name: "morphy", version: "1.0.0", sha256: sha },
      source: "@5d/morphy",
    },
    new Date("2026-11-28T10:00:00Z"),
  );

  let seenTitle = "";
  let seenValues: string[] = [];
  const io: PromptIO = {
    isTTY: true,
    ask: async () => {
      throw new Error("should not call ask when pick is present");
    },
    pick: async (title, items) => {
      seenTitle = title;
      seenValues = items.map((i) => i.value);
      return "sess-first-0001";
    },
    say: () => {},
    warn: () => {},
    close: () => {},
  };

  const chosen = await chooseRunSession(
    { agent: { name: "morphy", sha256: sha }, source: "@5d/morphy", home },
    io,
  );
  expect(seenTitle).toContain("morphy");
  expect(seenValues).toEqual(["sess-first-0001", "__new__"]);
  expect(chosen.resumed).toBe(true);
  expect(chosen.sessionId).toBe("sess-first-0001");
});

test("sessionsCommand lists, resolves by prefix, removes, and prunes saved sessions", async () => {
  const home = await makeTempHome();
  const sha = "b".repeat(64);
  const now = new Date("2026-11-28T12:00:00Z").getTime();

  const make = async (id: string, name: string, updatedAt: string) => {
    const folders = sessionFolders(id, home);
    await makeSessionFolders(folders);
    await writeSessionMeta(
      folders,
      {
        sessionId: id,
        agent: { name, version: "1.0.0", sha256: sha },
        source: `@5d/${name}`,
      },
      new Date(updatedAt),
    );
    await writeFile(join(folders.filesRoot, "note.txt"), "hello world");
  };

  await make("01aaaa000001", "morphy", "2026-11-28T11:00:00Z");
  await make("01bbbb000002", "chess", "2026-09-01T00:00:00Z");

  const listed = await listSavedSessions(home);
  expect(listed.map((s) => s.meta.sessionId)).toEqual([
    "01aaaa000001",
    "01bbbb000002",
  ]);
  expect(formatSessionTable(listed, now)).toContain("morphy");
  expect(formatSessionTable(listed, now)).toContain("1h ago");

  // Prefix resolution works unambiguously and rejects ambiguous prefixes.
  expect(
    (await resolveSessionByIdOrPrefix("01aaaa", home)).meta.sessionId,
  ).toBe("01aaaa000001");
  await expect(resolveSessionByIdOrPrefix("01", home)).rejects.toThrow(
    /ambiguous/,
  );

  // Prune older than 30 days removes only the September session.
  const pruned = await pruneSavedSessions({ days: 30, home, now });
  expect(pruned.removed.map((s) => s.meta.sessionId)).toEqual(["01bbbb000002"]);
  expect(pruned.reclaimedBytes).toBeGreaterThan(0);

  // Remove remaining session by prefix.
  const removed = await removeSavedSession("01aaaa", home);
  expect(removed.meta.sessionId).toBe("01aaaa000001");
  expect(await listSavedSessions(home)).toEqual([]);
});

test("completion generates valid scripts for zsh, bash, and fish", () => {
  expect(parseCompletionShell("ZSH")).toBe("zsh");
  expect(parseCompletionShell("bash")).toBe("bash");
  expect(parseCompletionShell("fish")).toBe("fish");
  expect(() => parseCompletionShell("tcsh")).toThrow(/unsupported shell/);

  expect(generateCompletionScript("zsh")).toContain("compdef _aex aex");
  expect(generateCompletionScript("bash")).toContain(
    "complete -F _aex_completions aex",
  );
  expect(generateCompletionScript("fish")).toContain("complete -c aex");
  expect(generateCompletionScript("zsh")).toContain("--serve");
});

test("formatDoctorReport formats ok, warn, and fail checks with hints", () => {
  const report = formatDoctorReport([
    { label: "Runtime", status: "ok", detail: "Node v22" },
    {
      label: "Auth",
      status: "warn",
      detail: "not signed in",
      hint: "Run `aex login`",
    },
    { label: "Microsandbox", status: "fail", detail: "missing binary" },
  ]);
  expect(report).toContain("Runtime");
  expect(report).toContain("not signed in");
  expect(report).toContain("Run `aex login`");
  expect(report).toContain("missing binary");
});
