// Provider wizard and profile tests use isolated XDG homes and scripted input only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getConfigValue,
  setConfiguredPlatform,
  setConfigValue,
  unsetConfigValue,
} from "../src/cli/config";
import { modelPicker } from "../src/cli/modelPicker";
import { resolveRunMode } from "../src/cli/runMode";
import {
  addRuntimeProvider,
  configureRuntime,
  configureRuntimeCredential,
  configureRuntimeCredentials,
  type RuntimeSetupIO,
  runtimeConfigStore,
  runtimeCredentials,
} from "../src/cli/runtimeConfig";

import { searchItems } from "../src/cli/termUi";

/** Require the staged test key while serving a local setup catalog. */
function catalogServer() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (request.headers.get("authorization") !== "Bearer test-secret")
        return new Response(null, { status: 401 });
      return Response.json({
        data: [{ id: "test/model" }, { id: "alternate" }],
      });
    },
  });
}
let temporary = "";
let previous: string | undefined;
beforeEach(async () => {
  previous = process.env.XDG_CONFIG_HOME;
  temporary = await mkdtemp(join(tmpdir(), "aex-providers-"));
  process.env.XDG_CONFIG_HOME = temporary;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  await rm(temporary, { recursive: true, force: true });
});
/** Scripts a wizard and records public output separately from hidden secrets. */
function scripted(answers: string[], secret = "test-secret", tty = true) {
  const output: string[] = [];
  const io: RuntimeSetupIO = {
    isTTY: tty,
    async ask() {
      const value = answers.shift();
      if (value === undefined) throw new Error("Unexpected question");
      return value;
    },
    async secret() {
      return secret;
    },
    say(message) {
      output.push(message);
    },
    warn(message) {
      output.push(message);
    },
    close() {},
  };
  return { io, output };
}

test("profile setup asks only for the local half of a hybrid profile", async () => {
  const store = await runtimeConfigStore();
  const first = scripted(["models", "local-files", "yes"]);
  await configureRuntime(first.io, "work");
  expect((await store.read()).profiles[0]).toMatchObject({
    name: "work",
    agency: "models",
    memory: "local-files",
  });
  expect(await (await runtimeCredentials()).list()).toEqual([]);
  using gateway = catalogServer();
  const second = scripted([
    "context",
    "openai-compatible",
    "router",
    gateway.url.href,
    "files",
    "test/model",
  ]);
  await configureRuntime(second.io, "work", true);
  expect((await store.read()).profiles[0]).toMatchObject({
    name: "work",
    agency: "context",
    models: "router",
    model: "test/model",
  });
  const third = scripted([
    "local",
    "router",
    "alternate",
    "none",
    "local-files",
  ]);
  await configureRuntime(third.io, "work", true);
  const profile = (await store.read()).profiles[0];
  expect(profile?.agency).toBeUndefined();
  expect(profile?.model).toBe("alternate");
});

test("wizard creates a profile with file memory and keeps the secret out of config/output", async () => {
  using gateway = catalogServer();
  const script = scripted([
    "personal",
    "local",
    "openai-compatible",
    "personal",
    gateway.url.href,
    "files",
    "test/model",
    "none",
    "local-files",
    "yes",
  ]);
  await configureRuntime(script.io);
  const config = await (await runtimeConfigStore()).read();
  expect(config.defaultProfile).toBe("personal");
  expect(config.profiles[0]?.memory).toBe("local-files");
  expect(JSON.stringify(config)).not.toContain("test-secret");
  expect(script.output.join("\n")).not.toContain("test-secret");
  expect(
    await (await runtimeCredentials()).bind("provider/personal").resolve(),
  ).toBe("test-secret");
  expect(
    (await stat(join(temporary, "aex", "provider-credentials"))).mode & 0o777,
  ).toBe(0o700);
});
test("the wizard and config share one default, independently of platform login", async () => {
  expect(await getConfigValue("pic")).toBe("agency");
  using gateway = catalogServer();
  const script = scripted([
    "personal",
    "local",
    "openai-compatible",
    "router",
    gateway.url.href,
    "files",
    "test/model",
    "default",
    "local-files",
    "yes",
  ]);
  expect(await configureRuntime(script.io)).toBe("personal");
  expect(await getConfigValue("pic")).toBe("personal");
  await setConfiguredPlatform("https://other.example");
  expect(await getConfigValue("pic")).toBe("personal");
  await expect(setConfigValue("pic", "missing")).rejects.toThrow(
    "PIC profile not found",
  );
  expect(await unsetConfigValue("pic")).toBe("personal");
  expect(await getConfigValue("pic")).toBe("agency");
  expect(await setConfigValue("pic", " personal ")).toEqual({
    value: "personal",
    previous: "agency",
  });
  const store = await runtimeConfigStore();
  expect((await store.read()).defaultProfile).toBe("personal");
  await setConfigValue("pic", "agency");
  expect((await store.read()).defaultProfile).toBeUndefined();
  expect((await store.read()).profiles[0]?.name).toBe("personal");
  expect(await getConfigValue("platform")).toBe("https://other.example");
});

test("an old local profile named agency cannot silently redirect a run to the platform", async () => {
  const store = await runtimeConfigStore();
  const config = await store.read();
  config.providers.push(
    { name: "router", adapter: "openrouter", settings: {} },
    {
      name: "files",
      adapter: "file-memory",
      settings: { directory: temporary },
    },
  );
  config.profiles.push({
    name: "agency",
    models: "router",
    memory: "files",
    model: "test/model",
    aliases: {},
  });
  config.defaultProfile = "agency";
  await store.write(config);
  await expect(getConfigValue("pic")).rejects.toThrow("reserved name");
  await unsetConfigValue("pic");
  expect(await getConfigValue("pic")).toBe("agency");
  expect((await store.read()).profiles[0]?.name).toBe("agency");
});

test("the wizard reserves the built-in profile name", async () => {
  const script = scripted(["agency"]);
  await expect(configureRuntime(script.io)).rejects.toThrow("reserved");
  expect((await (await runtimeConfigStore()).read()).profiles).toEqual([]);
});

test("accounts and gateways coexist, and configuring credentials never changes defaults", async () => {
  await addRuntimeProvider("openrouter", "personal", {});
  await addRuntimeProvider("openrouter", "second", {});
  await addRuntimeProvider("vercel-ai-gateway", "work", {});
  const { io } = scripted([], "", false);
  await configureRuntimeCredential("personal", { env: "PERSONAL_KEY" }, io);
  await configureRuntimeCredential("work", { env: "WORK_KEY" }, io);
  const config = await (await runtimeConfigStore()).read();
  expect(config.providers).toHaveLength(3);
  expect(config.defaultProfile).toBeUndefined();
  expect(config.providers[2]?.credential).toEqual({
    kind: "environment",
    name: "WORK_KEY",
  });
});
test("all-services credential wizard allows every missing service to be skipped", async () => {
  const script = scripted(["no", "no", "no", "no", "no", "no", "no"]);
  await configureRuntimeCredentials({ all: true }, script.io);
  expect((await (await runtimeConfigStore()).read()).providers).toEqual([]);
});
test("non-TTY setup fails instead of silently creating partial credentials", async () => {
  await addRuntimeProvider("openrouter", "personal", {});
  const { io } = scripted([], "", false);
  await expect(configureRuntimeCredentials({}, io)).rejects.toThrow("Specify");
  await expect(
    configureRuntimeCredential("personal", { env: "bad-name" }, io),
  ).rejects.toThrow();
  expect(await (await runtimeCredentials()).list()).toEqual([]);
});
test("explicit profiles reject BYO conflicts and defaults preserve an explicit BYO override", async () => {
  await expect(
    resolveRunMode({
      runtimeProfile: "personal",
      apiUrl: "https://example.com",
    }),
  ).rejects.toThrow("cannot be combined");
  await expect(resolveRunMode({ runtimeProfile: "  " })).rejects.toThrow(
    "--pic requires",
  );
  expect(await resolveRunMode({ runtimeProfile: " personal " })).toEqual({
    kind: "local",
    profile: "personal",
  });
  expect(await resolveRunMode({ defaultRuntimeProfile: "work" })).toEqual({
    kind: "local",
    profile: "work",
  });
  expect(
    await resolveRunMode({
      defaultRuntimeProfile: "work",
      apiUrl: "https://example.com",
    }),
  ).toEqual({ kind: "byo", apiUrl: "https://example.com" });
});
test("config commits contain no provider credential values", async () => {
  await addRuntimeProvider("openrouter", "personal", {});
  await configureRuntimeCredential(
    "personal",
    { store: "files" },
    scripted([]).io,
  );
  const text = await readFile(join(temporary, "aex", "runtime.json"), "utf8");
  expect(text).toContain("provider/personal");
  expect(text).not.toContain("test-secret");
});

test("explicit extension modules contribute setup metadata and factories", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { loadRuntimeProviders, runtimeProviders } = await import(
    "../src/cli/runtimeConfig"
  );
  const module = join(temporary, "provider.mjs");
  await writeFile(
    module,
    `export function register(registry) {
    registry.register({ id: "test-external-memory", name: "External memory", contractVersion: 1,
      role: "memory", fields: [{ name: "namespace", label: "Namespace", required: true }],
      credential: { label: "External key", environment: "EXTERNAL_KEY", help: "Use your own account" },
      create() { return { async capture() { throw new Error("fixture"); }, async search() { return { memories: [] }; }, async list() { return { memories: [] }; } }; }
    });
  }`,
  );
  const store = await runtimeConfigStore();
  const config = await store.read();
  config.extensions = [module];
  await store.write(config);
  await loadRuntimeProviders();
  expect(runtimeProviders.get("test-external-memory").role).toBe("memory");
  await addRuntimeProvider("test-external-memory", "external", {
    namespace: "personal",
  });
  await configureRuntimeCredential(
    "external",
    { env: "EXTERNAL_KEY" },
    scripted([], "", false).io,
  );
  expect((await store.read()).providers[0]?.credential).toEqual({
    kind: "environment",
    name: "EXTERNAL_KEY",
  });
});

test("cancelling after catalog discovery leaves no profile, account or secret", async () => {
  using gateway = catalogServer();
  const script = scripted([
    "personal",
    "local",
    "openai-compatible",
    "router",
    gateway.url.href,
    "files",
    "test/model",
    "",
  ]);
  expect(await configureRuntime(script.io)).toBeUndefined();
  expect((await (await runtimeConfigStore()).read()).providers).toEqual([]);
  expect(await (await runtimeCredentials()).list()).toEqual([]);
});

test("edit preserves advanced bindings and reuses the credential, add refuses collisions", async () => {
  using gateway = catalogServer();
  const script = scripted([
    "local",
    "openai-compatible",
    "router",
    gateway.url.href,
    "files",
    "test/model",
    "choose",
    "alternate",
    "local-files",
    "yes",
  ]);
  await configureRuntime(script.io, "personal");
  const store = await runtimeConfigStore();
  const config = await store.read();
  const profile = config.profiles[0];
  if (!profile) throw new Error("No profile");
  expect(profile.maintenance?.model).toBe("alternate");
  profile.aliases = { art: { provider: "router", model: "image" } };
  profile.maxPaymentUsd = 0.02;
  config.providers.push(
    { name: "http", adapter: "direct-http", settings: {} },
    { name: "base", adapter: "x402-base", settings: {} },
    {
      name: "calendar",
      adapter: "remote-mcp",
      settings: { url: "https://calendar.example/mcp" },
    },
  );
  profile.components = ["http"];
  profile.wallets = ["base"];
  profile.connectors = { calendar: "calendar" };
  await store.write(config);
  await expect(configureRuntime(scripted([]).io, "personal")).rejects.toThrow(
    "pic edit",
  );
  await configureRuntime(
    scripted(["local", "router", "alternate", "none", "local-files"]).io,
    "personal",
    true,
  );
  const saved = await store.read();
  expect(saved.profiles[0]).toEqual({
    ...profile,
    model: "alternate",
    maintenance: undefined,
  });
  expect(saved.defaultProfile).toBe("personal");
});

test("catalog search ranks exact IDs above names and fuzzy matches", () => {
  const items = Array.from({ length: 500 }, (_, i) => ({
    value: `custom/model-${i}`,
    label: `Model ${i}`,
  }));
  items.push({ value: "deepseek/v4-flash", label: "DeepSeek Fast" });
  expect(searchItems(items, "custom/model-4")[0]?.value).toBe("custom/model-4");
  expect(searchItems(items, "FAST deep")[0]?.value).toBe("deepseek/v4-flash");
  expect(searchItems(items, "dsk4")[0]?.value).toBe("deepseek/v4-flash");
  expect(searchItems(items, "nothing")).toEqual([]);
});

test("alias search filters capabilities, escapes labels and ignores an unavailable recommendation", async () => {
  const { io } = scripted([]);
  io.pick = async (_title, items, options) => {
    expect(options?.searchable).toBe(true);
    expect(items.map((item) => item.value)).toEqual(["draw"]);
    expect(items[0]?.label).not.toContain("recommended");
    expect(items[0]?.label).not.toContain("\x1b");
    return items[0]?.value;
  };
  const picker = await modelPicker(
    io,
    {
      async catalog(_context, requested) {
        expect([...(requested ?? [])]).toEqual(["image"]);
        return [
          { id: "chat", type: "llm", capabilities: ["edit"] },
          { id: "art", type: "image", capabilities: [] },
          {
            id: "draw",
            name: "\x1b[2J",
            type: "image",
            capabilities: ["edit"],
          },
        ];
      },
      recommend: () => "art",
      async request() {
        throw new Error("Unexpected inference");
      },
    },
    "image",
    ["edit"],
  );
  expect(await picker.select("Art", "default")).toBe("draw");
});

test("Ollama setup uses loopback by default and asks for no secret", async () => {
  const provider = await addRuntimeProvider(
    "ollama",
    "local-models",
    {},
    scripted([""]).io,
  );
  expect(provider.settings).toEqual({ baseUrl: "http://127.0.0.1:11434" });
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/tags")
        return Response.json({ models: [{ name: "local:4b" }] });
      return Response.json({ capabilities: ["completion", "tools"] });
    },
  });
  const { io } = scripted([
    "local",
    "+",
    "ollama",
    "dev",
    server.url.href,
    "local:4b",
    "none",
    "local-files",
    "yes",
  ]);
  await configureRuntime(io, "offline");
  const config = await (await runtimeConfigStore()).read();
  expect(config.profiles[0]).toMatchObject({
    name: "offline",
    models: "dev",
    model: "local:4b",
  });
  expect(
    config.providers.find((entry) => entry.name === "dev")?.credential,
  ).toBeUndefined();
  expect(await (await runtimeCredentials()).list()).toEqual([]);
});

for (const command of [["pic", "list"], ["run"]]) {
  test(`aex ${command.join(" ")} on a broken runtime.json names the file`, async () => {
    const root = await mkdtemp(join(tmpdir(), "aex-broken-runtime-"));
    const xdg = join(root, "config");
    try {
      await mkdir(join(xdg, "aex"), { recursive: true });
      await mkdir(join(root, "agent"));
      await writeFile(join(xdg, "aex", "runtime.json"), "SECRET{");
      const args =
        command[0] === "run" ? [...command, join(root, "agent")] : command;
      const proc = Bun.spawn(
        ["bun", join(import.meta.dir, "..", "index.ts"), ...args],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            HOME: root,
            XDG_CONFIG_HOME: xdg,
            XDG_CACHE_HOME: join(root, "cache"),
          },
        },
      );
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited).not.toBe(0);
      expect(err).toContain(
        `${join(xdg, "aex", "runtime.json")} is not valid JSON. Fix the file`,
      );
      expect(err).not.toContain("SECRET");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
