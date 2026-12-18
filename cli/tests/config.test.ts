// Unit tests for the CLI config store and the platform-URL resolution chain:
// flag > $AEX_PLATFORM_URL > configured default > built-in fallback. Uses a
// temp $XDG_CONFIG_HOME per test so nothing touches the real config file.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configPath,
  DEFAULT_PLATFORM_URL,
  getConfiguredPlatform,
  getConfigValue,
  parseConfigKey,
  resolveConfiguredChatUrl,
  resolveConfiguredImage,
  resolvePlatformUrl,
  resolveSceneRenderer,
  setConfiguredPlatform,
  setConfigValue,
  unsetConfigValue,
} from "../src/cli/config";

describe("CLI config", () => {
  let configDir: string;
  let originalXdg: string | undefined;
  let originalPlatformEnv: string | undefined;
  let originalChatEnv: string | undefined;
  let originalImageEnv: string | undefined;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "aex-config-test-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    originalPlatformEnv = process.env.AEX_PLATFORM_URL;
    originalChatEnv = process.env.AEX_CHAT_URL;
    originalImageEnv = process.env.AEX_IMAGE;
    process.env.XDG_CONFIG_HOME = configDir;
    delete process.env.AEX_PLATFORM_URL;
    delete process.env.AEX_CHAT_URL;
    delete process.env.AEX_IMAGE;
  });

  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    if (originalPlatformEnv === undefined) delete process.env.AEX_PLATFORM_URL;
    else process.env.AEX_PLATFORM_URL = originalPlatformEnv;
    if (originalChatEnv === undefined) delete process.env.AEX_CHAT_URL;
    else process.env.AEX_CHAT_URL = originalChatEnv;
    if (originalImageEnv === undefined) delete process.env.AEX_IMAGE;
    else process.env.AEX_IMAGE = originalImageEnv;
    await rm(configDir, { recursive: true, force: true });
  });

  test("a config.json that is not JSON is ignored with one warning per process", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    await writeFile(configPath(), "{ not json");
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await getConfiguredPlatform()).toBeNull();
      expect(await getConfigValue("chat")).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe(
        `warning: ignoring ${configPath()}: it is not valid JSON`,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("set and unset refuse to overwrite a config.json that is not JSON", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    const broken = "{ not json, but mine";
    await writeFile(configPath(), broken);
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      const message = `${configPath()} is not valid JSON, so aex won't overwrite it. Fix or remove the file, then try again.`;
      await expect(setConfigValue("image", "img:1")).rejects.toThrow(message);
      await expect(unsetConfigValue("image")).rejects.toThrow(message);
      expect(await readFile(configPath(), "utf8")).toBe(broken);
    } finally {
      warn.mockRestore();
    }
  });

  test("the config command exits non-zero and leaves a broken config.json alone", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    await writeFile(configPath(), "{ nope");
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "..", "index.ts"),
        "config",
        "set",
        "image",
        "img:1",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, XDG_CONFIG_HOME: configDir },
      },
    );
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited).not.toBe(0);
    expect(err).toContain("is not valid JSON, so aex won't overwrite it");
    expect(await readFile(configPath(), "utf8")).toBe("{ nope");
  });

  test.skipIf(process.getuid?.() === 0)(
    "set refuses to overwrite a config.json it cannot read",
    async () => {
      await mkdir(join(configDir, "aex"), { recursive: true });
      await writeFile(configPath(), '{"version":1,"image":"mine"}');
      await chmod(configPath(), 0o000);
      try {
        await expect(setConfigValue("image", "img:1")).rejects.toThrow(
          `aex can't read ${configPath()} (EACCES), so it won't overwrite it.`,
        );
      } finally {
        await chmod(configPath(), 0o600);
      }
      expect(await readFile(configPath(), "utf8")).toBe(
        '{"version":1,"image":"mine"}',
      );
    },
  );

  test("set refuses a broken config.json copied from the legacy directory", async () => {
    await mkdir(join(configDir, "silver"), { recursive: true });
    await writeFile(join(configDir, "silver", "config.json"), "{ legacy");
    await expect(setConfigValue("image", "img:1")).rejects.toThrow(
      "is not valid JSON, so aex won't overwrite it",
    );
    expect(await readFile(configPath(), "utf8")).toBe("{ legacy");
  });

  test("set still saves when config.json is missing", async () => {
    expect(await setConfigValue("image", "img:1")).toEqual({
      value: "img:1",
      previous: null,
    });
    expect(await getConfigValue("image")).toBe("img:1");
  });

  test("set and unset refuse a config.json that is valid JSON of another shape", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    for (const body of [
      "[1,2]",
      "null",
      '"text"',
      '{"version":2,"image":"x"}',
      '{"image":"x"}',
    ]) {
      await writeFile(configPath(), body);
      const message = `${configPath()} is not an aex config this version understands (expected an object with "version": 1), so aex won't overwrite it. Fix or remove the file, then try again.`;
      await expect(setConfigValue("image", "img:1")).rejects.toThrow(message);
      await expect(unsetConfigValue("image")).rejects.toThrow(message);
      expect(await readFile(configPath(), "utf8")).toBe(body);
    }
  });

  test("the config command exits non-zero and leaves a config.json of another shape alone", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    for (const body of ["[]", "null", '{"version":2,"chat":"c"}']) {
      await writeFile(configPath(), body);
      const proc = Bun.spawn(
        [
          "bun",
          join(import.meta.dir, "..", "index.ts"),
          "config",
          "set",
          "image",
          "img:1",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, XDG_CONFIG_HOME: configDir },
        },
      );
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited).not.toBe(0);
      expect(err).toContain("is not an aex config this version understands");
      expect(await readFile(configPath(), "utf8")).toBe(body);
    }
  });

  test("set and unset keep keys this version does not know", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    await writeFile(
      configPath(),
      '{"version":1,"chat":"https://c.example/","future":{"a":[1]}}',
    );
    expect(await setConfigValue("image", "img:1")).toEqual({
      value: "img:1",
      previous: null,
    });
    expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({
      version: 1,
      chat: "https://c.example/",
      future: { a: [1] },
      image: "img:1",
    });
    expect(await unsetConfigValue("image")).toBe("img:1");
    expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({
      version: 1,
      chat: "https://c.example/",
      future: { a: [1] },
    });
  });

  test("set still saves when config.json is empty or only whitespace", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    for (const body of ["", " \n"]) {
      await writeFile(configPath(), body);
      await setConfigValue("image", "img:1");
      expect(await getConfigValue("image")).toBe("img:1");
    }
  });

  test("a known key with a non-string value is kept by set, ignored by reads, and removed by unset", async () => {
    await mkdir(join(configDir, "aex"), { recursive: true });
    await writeFile(configPath(), '{"version":1,"image":5}');
    await setConfigValue("chat", "https://c.example/");
    expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({
      version: 1,
      image: 5,
      chat: "https://c.example/",
    });
    expect(await getConfigValue("image")).toBeNull();
    expect(await unsetConfigValue("image")).toBeNull();
    expect(JSON.parse(await readFile(configPath(), "utf8"))).toEqual({
      version: 1,
      chat: "https://c.example/",
    });
  });

  test("a missing config.json, or valid JSON of another shape, stays silent", async () => {
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await getConfiguredPlatform()).toBeNull();
      await mkdir(join(configDir, "aex"), { recursive: true });
      await writeFile(configPath(), '{"version": 2}');
      expect(await getConfiguredPlatform()).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("set normalizes to the origin and reports the previous value", async () => {
    expect(await getConfiguredPlatform()).toBeNull();
    const first = await setConfiguredPlatform("https://app.agency/some/path");
    expect(first).toEqual({ origin: "https://app.agency", previous: null });
    const second = await setConfiguredPlatform("http://localhost:3000/");
    expect(second).toEqual({
      origin: "http://localhost:3000",
      previous: "https://app.agency",
    });
    expect(await getConfiguredPlatform()).toBe("http://localhost:3000");
  });

  test("set rejects an unparsable URL without touching the file", async () => {
    await setConfiguredPlatform("https://app.agency");
    await expect(setConfiguredPlatform("not a url")).rejects.toThrow();
    expect(await getConfiguredPlatform()).toBe("https://app.agency");
  });

  test("an unrecognized file shape reads as unset", async () => {
    await Bun.write(configPath(), JSON.stringify({ platform: "https://x.y" }));
    expect(await getConfiguredPlatform()).toBeNull();
  });

  test("resolvePlatformUrl follows flag > env > config > default", async () => {
    // Nothing set: the built-in local-dev fallback.
    expect(await resolvePlatformUrl()).toBe(DEFAULT_PLATFORM_URL);

    // Config beats the fallback.
    await setConfiguredPlatform("https://configured.example");
    expect(await resolvePlatformUrl()).toBe("https://configured.example");

    // Env beats config.
    process.env.AEX_PLATFORM_URL = "https://env.example";
    expect(await resolvePlatformUrl()).toBe("https://env.example");

    // The flag beats everything (and trailing slashes are stripped).
    expect(await resolvePlatformUrl("https://flag.example///")).toBe(
      "https://flag.example",
    );
  });

  test("chat keeps its path and sits beside platform", async () => {
    await setConfiguredPlatform("https://app.agency");
    const result = await setConfigValue("chat", "http://localhost:5173/chat");
    expect(result).toEqual({
      value: "http://localhost:5173/chat",
      previous: null,
    });
    expect(await getConfigValue("chat")).toBe("http://localhost:5173/chat");
    expect(await getConfiguredPlatform()).toBe("https://app.agency");
    await expect(setConfigValue("chat", "not a url")).rejects.toThrow();
  });

  test("unset clears one key and leaves the others", async () => {
    await setConfiguredPlatform("https://app.agency");
    await setConfigValue("chat", "https://chat.example/");
    expect(await unsetConfigValue("chat")).toBe("https://chat.example/");
    expect(await getConfigValue("chat")).toBeNull();
    expect(await getConfiguredPlatform()).toBe("https://app.agency");
    expect(await unsetConfigValue("chat")).toBeNull();
  });

  test("resolveConfiguredChatUrl follows env > config > unset", async () => {
    expect(await resolveConfiguredChatUrl()).toBeNull();
    await setConfigValue("chat", "https://configured.example/");
    expect(await resolveConfiguredChatUrl()).toBe(
      "https://configured.example/",
    );
    process.env.AEX_CHAT_URL = "https://env.example/";
    expect(await resolveConfiguredChatUrl()).toBe("https://env.example/");
  });

  test("image stores an OCI ref and rejects blank or whitespace values", async () => {
    expect(await getConfigValue("image")).toBeNull();
    const first = await setConfigValue(
      "image",
      "  ghcr.io/5d-tech/silver/agrt:v1  ",
    );
    expect(first).toEqual({
      value: "ghcr.io/5d-tech/silver/agrt:v1",
      previous: null,
    });
    expect(await getConfigValue("image")).toBe(
      "ghcr.io/5d-tech/silver/agrt:v1",
    );
    await expect(setConfigValue("image", "   ")).rejects.toThrow();
    await expect(setConfigValue("image", "bad image ref")).rejects.toThrow();
  });

  test("resolveConfiguredImage follows env > config > unset", async () => {
    expect(await resolveConfiguredImage()).toBeNull();
    await setConfigValue("image", "local://silver/agrt:dev");
    expect(await resolveConfiguredImage()).toBe("local://silver/agrt:dev");
    process.env.AEX_IMAGE = "ghcr.io/5d-tech/silver/agrt:pinned";
    expect(await resolveConfiguredImage()).toBe(
      "ghcr.io/5d-tech/silver/agrt:pinned",
    );
  });

  test("scene-renderer stores a renderer name and rejects others", async () => {
    expect(await getConfigValue("scene-renderer")).toBeNull();
    expect(await setConfigValue("scene-renderer", " window ")).toEqual({
      value: "window",
      previous: null,
    });
    expect(await getConfigValue("scene-renderer")).toBe("window");
    await expect(setConfigValue("scene-renderer", "kitty")).rejects.toThrow(
      "choices: auto, raw, png, pixel, window",
    );
  });

  test("resolveSceneRenderer follows flag > config > auto", async () => {
    expect(await resolveSceneRenderer()).toBe("auto");
    await setConfigValue("scene-renderer", "window");
    expect(await resolveSceneRenderer()).toBe("window");
    expect(await resolveSceneRenderer("png")).toBe("png");
    await unsetConfigValue("scene-renderer");
    expect(await resolveSceneRenderer()).toBe("auto");
  });

  test("parseConfigKey rejects an unknown key", () => {
    expect(parseConfigKey("chat")).toBe("chat");
    expect(parseConfigKey("image")).toBe("image");
    expect(parseConfigKey("scene-renderer")).toBe("scene-renderer");
    expect(() => parseConfigKey("nope")).toThrow(
      "known: platform, chat, image, scene-renderer",
    );
  });
});
