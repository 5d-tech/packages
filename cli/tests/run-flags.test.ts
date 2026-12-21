// Tests for the `aex run` command line itself (index.ts), run as a child
// process: what commander accepts and what the help text shows. The run
// stops early (no login in the temp config home), before any sandbox or
// network work.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INDEX = join(import.meta.dir, "..", "index.ts");

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "aex-run-flags-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** What one `aex` child process printed. */
interface AexOutput {
  stdout: string;
  stderr: string;
}

/** Runs `aex <args>` from source with a config and cache home in `home`. */
function aex(...args: string[]): AexOutput {
  const result = Bun.spawnSync(["bun", INDEX, ...args], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      AEX_PLATFORM_URL: "http://127.0.0.1:9",
    },
  });
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test("--always-allow still parses, warns once that it is ignored, and is hidden from help", () => {
  // Nothing is remembered: every grant belongs to one chat. Old scripts that
  // pass the flag keep working.
  const { stderr } = aex("run", join(home, "missing"), "--always-allow");
  expect(stderr).not.toContain("unknown option");
  const warnings = stderr
    .split("\n")
    .filter((line) => line.includes("--always-allow is deprecated"));
  expect(warnings).toEqual([
    "warning: --always-allow is deprecated and ignored; this launch is allow-once (grants last for one chat; nothing is remembered)",
  ]);

  const help = aex("run", "--help").stdout;
  expect(help).not.toContain("--always-allow");
  // Nothing is remembered, so there is nothing to reuse.
  expect(help).not.toContain("--use-previous-permission");
});

test("Portal URLs route directly to terminal chat without local setup", () => {
  const url = "https://bank.examples.agency";
  expect(
    aex("run", url, "--tui", "--scene-renderer", "window").stderr,
  ).toContain("needs an interactive terminal");
  for (const flags of [
    ["--serve"],
    ["--no-cache"],
    ["--pic", "agency"],
    ["--mount", "/tmp:/work"],
  ]) {
    expect(aex("run", url, ...flags).stderr).toContain(
      `${flags[0]} cannot be used with a Portal URL`,
    );
  }
  expect(aex("run", ".", "--token-env", "TOKEN").stderr).toContain(
    "--token-env requires a Portal URL",
  );
});

test("run and chat validate the URL and named credential before connecting", () => {
  for (const command of ["chat", "run"]) {
    const secret = aex(command, "https://user:secret@example.org/").stderr;
    expect(secret).toContain("without credentials");
    expect(secret).not.toContain("secret");
    expect(
      aex(
        command,
        "https://example.org",
        "--token-env",
        "MISSING_PORTAL_TEST_TOKEN",
      ).stderr,
    ).toContain("Set MISSING_PORTAL_TEST_TOKEN");
    expect(
      aex(command, "http://example.org", "--token-env", "MY_TOKEN").stderr,
    ).toContain("requires HTTPS or a loopback agent");
  }
});
