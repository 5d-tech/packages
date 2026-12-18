// File memory and credential persistence, isolation and concurrency contract tests.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeConfigurationStore } from "../src/configuration";
import { fileCredentialStore } from "../src/credentials";
import { fileMemory } from "../src/files";
import { assertMemoryContract } from "../src/testing";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});
/** Isolates each case from real credentials and memory. */
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "pic-kit-"));
  directories.push(path);
  return path;
}

test("file memory satisfies the public backend contract", async () => {
  await assertMemoryContract(fileMemory({ directory: await directory() }));
});
test("concurrent writers persist across new backend instances", async () => {
  const path = await directory();
  const one = fileMemory({ directory: path });
  const two = fileMemory({ directory: path });
  const context = { signal: AbortSignal.timeout(5000), requestId: "write" };
  const scope = { ownerId: "../../owner", agentId: "agent" };
  await Promise.all(
    Array.from({ length: 12 }, (_, id) =>
      (id % 2 ? one : two).capture(context, scope, {
        id: String(id),
        content: "saved",
        occurredAt: "2026-01-01T00:00:00Z",
      }),
    ),
  );
  const page = await fileMemory({ directory: path }).list(
    context,
    { ...scope, visibility: "owned" },
    { order: "oldest_first", limit: 50 },
  );
  expect(page.memories).toHaveLength(12);
});
test("credentials are private, rotate live bindings and reject stale writes", async () => {
  const path = await directory();
  const store = fileCredentialStore({ directory: path });
  const resolver = store.bind("account");
  const first = await store.write("account", "first-secret", null);
  expect(await resolver.resolve()).toBe("first-secret");
  await expect(
    store.write("account", "界".repeat(12000), first.version),
  ).rejects.toThrow("size limit");
  expect(await resolver.resolve()).toBe("first-secret");
  const results = await Promise.allSettled([
    store.write("account", "second", first.version),
    store.write("account", "third", first.version),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(await resolver.resolve()).not.toBe("first-secret");
  expect(JSON.stringify(await store.list())).not.toContain("secret");
  expect((await stat(path)).mode & 0o777).toBe(0o700);
  const current = await store.read("account");
  if (!current) throw new Error("missing record");
  await store.remove("account", current.metadata.version);
  await expect(resolver.resolve()).rejects.toThrow("missing");
});
test("configuration compare-and-set prevents lost updates", async () => {
  const path = await directory();
  const store = runtimeConfigurationStore(path);
  const before = await store.read();
  await store.write({
    ...before,
    providers: [
      {
        name: "memory",
        adapter: "file-memory",
        settings: { directory: "/tmp/memory" },
      },
    ],
  });
  await expect(store.write(before)).rejects.toThrow("changed");
  const current = await store.read();
  const settings = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [String(i), "界".repeat(4000)]),
  );
  await expect(
    store.write({
      ...current,
      providers: [{ name: "custom", adapter: "extra", settings }],
    }),
  ).rejects.toThrow("size limit");
  expect(await store.read()).toEqual(current);
  expect(
    JSON.parse(await readFile(join(path, "runtime.json"), "utf8")).revision,
  ).toBe(1);
});

test("a runtime.json that is not JSON names the file and how to fix it", async () => {
  const path = await directory();
  const file = join(path, "runtime.json");
  // A parser message can quote the text; none of it may reach the error.
  await writeFile(file, 'SECRET{"apiKey": "sk-example"}');
  await expect(runtimeConfigurationStore(path).read()).rejects.toThrow(
    new Error(
      `${file} is not valid JSON. Fix the file, or move it aside and set up your profile again.`,
    ),
  );
});

test("a missing runtime.json is still an empty first-use configuration", async () => {
  const store = runtimeConfigurationStore(await directory());
  expect(await store.read()).toEqual({
    version: 1,
    revision: 0,
    providers: [],
    profiles: [],
  });
});

test("a runtime.json that is JSON but the wrong shape keeps its validation error", async () => {
  const path = await directory();
  await writeFile(join(path, "runtime.json"), '{"version": 2}');
  await expect(runtimeConfigurationStore(path).read()).rejects.not.toThrow(
    "not valid JSON",
  );
});
