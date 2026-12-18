// Tests for the aex configuration directory (src/cli/configHome.ts): the move
// from `~/.config/silver` to `~/.config/aex`. Each test uses its own temp
// $XDG_CONFIG_HOME, so nothing touches the real configuration.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configPath, getConfiguredPlatform } from "../src/cli/config";
import {
  aexConfigDir,
  legacyConfigDir,
  prepareConfigDir,
} from "../src/cli/configHome";
import {
  credentialsPath,
  deleteCredentials,
  loadCredentials,
  saveCredentials,
} from "../src/cli/credentials";

const platform = "https://app.agency";

/** Writes a legacy (`silver`) config and one credential, as an old aex did. */
async function writeLegacyFiles(configDir: string): Promise<void> {
  const legacy = join(configDir, "silver");
  await mkdir(join(legacy, "credentials"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(legacy, "config.json"),
    JSON.stringify({ version: 1, platform }),
  );
  await writeFile(
    join(legacy, "credentials", `${encodeURIComponent(platform)}.json`),
    JSON.stringify({ kind: "oauth2", refreshToken: "legacy-refresh" }),
    { mode: 0o600 },
  );
}

/** Returns the permission bits of `path`. */
async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

describe("aex config directory", () => {
  let configDir: string;
  let originalXdg: string | undefined;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "aex-config-home-test-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
  });

  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(configDir, { recursive: true, force: true });
  });

  test("paths live under $XDG_CONFIG_HOME/aex", () => {
    expect(aexConfigDir()).toBe(join(configDir, "aex"));
    expect(legacyConfigDir()).toBe(join(configDir, "silver"));
    expect(configPath()).toBe(join(configDir, "aex", "config.json"));
    expect(credentialsPath(platform)).toBe(
      join(configDir, "aex", "credentials", "https%3A%2F%2Fapp.agency.json"),
    );
  });

  test("a fresh machine creates nothing until something is written", async () => {
    await prepareConfigDir();
    expect(await getConfiguredPlatform()).toBeNull();
    expect(await loadCredentials(platform)).toBeNull();
    expect(await readdir(configDir)).toEqual([]);
  });

  test("the first read copies a legacy login, keeps the old files, and sets owner-only modes", async () => {
    await writeLegacyFiles(configDir);

    expect((await loadCredentials(platform))?.refreshToken).toBe(
      "legacy-refresh",
    );
    expect(await getConfiguredPlatform()).toBe(platform);

    expect(await modeOf(aexConfigDir())).toBe(0o700);
    expect(await modeOf(join(aexConfigDir(), "credentials"))).toBe(0o700);
    expect(await modeOf(credentialsPath(platform))).toBe(0o600);
    expect(await modeOf(configPath())).toBe(0o600);

    // The legacy directory is copied, never deleted.
    const legacyCredential = join(
      legacyConfigDir(),
      "credentials",
      `${encodeURIComponent(platform)}.json`,
    );
    expect(await readFile(legacyCredential, "utf8")).toContain(
      "legacy-refresh",
    );
    // No staging directory is left behind.
    expect((await readdir(configDir)).sort()).toEqual(["aex", "silver"]);
  });

  test("after the copy, the legacy directory is never read again", async () => {
    await writeLegacyFiles(configDir);
    await prepareConfigDir();
    await writeFile(
      join(legacyConfigDir(), "config.json"),
      JSON.stringify({ version: 1, platform: "https://changed.example" }),
    );
    expect(await getConfiguredPlatform()).toBe(platform);
  });

  test("an existing aex directory wins over the legacy one", async () => {
    await writeLegacyFiles(configDir);
    await mkdir(aexConfigDir(), { recursive: true });
    expect(await loadCredentials(platform)).toBeNull();
    expect(await getConfiguredPlatform()).toBeNull();
  });

  test("logout without an earlier read does not bring the legacy login back", async () => {
    await writeLegacyFiles(configDir);
    await deleteCredentials(platform);
    expect(await loadCredentials(platform)).toBeNull();
  });

  test("a first login writes beside the copied files", async () => {
    await writeLegacyFiles(configDir);
    await saveCredentials("http://localhost:3000", {
      kind: "oauth2",
      refreshToken: "new-refresh",
    });
    expect((await loadCredentials(platform))?.refreshToken).toBe(
      "legacy-refresh",
    );
    expect((await loadCredentials("http://localhost:3000"))?.refreshToken).toBe(
      "new-refresh",
    );
  });

  test("temporary files and links in the legacy directory are not copied", async () => {
    await writeLegacyFiles(configDir);
    const legacyCredentials = join(legacyConfigDir(), "credentials");
    await writeFile(join(legacyCredentials, "x.json.tmp-123"), "{}");
    const outside = join(configDir, "outside.json");
    await writeFile(outside, "{}");
    await symlink(outside, join(legacyCredentials, "link.json"));

    await prepareConfigDir();
    expect(await readdir(join(aexConfigDir(), "credentials"))).toEqual([
      `${encodeURIComponent(platform)}.json`,
    ]);
  });

  test("concurrent first reads end with one complete copy", async () => {
    await writeLegacyFiles(configDir);
    await Promise.all(Array.from({ length: 6 }, () => prepareConfigDir()));
    expect((await loadCredentials(platform))?.refreshToken).toBe(
      "legacy-refresh",
    );
    expect((await readdir(configDir)).sort()).toEqual(["aex", "silver"]);
  });
});
