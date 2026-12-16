// The SDK versions aex pins, and `aex sdk update` (src/cli/sdk.ts).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_PACKAGES, sdkVersion, updateAgentSdk } from "../src/cli/sdk";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-sdk-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("every SDK package has its version in this workspace", () => {
  const packages = join(import.meta.dir, "../../packages");
  const versions = new Map(
    ["portal-protocol", "axe-protocol", "agent-core", "scene-loop"].map(
      (folder) => {
        const pkg = JSON.parse(
          readFileSync(join(packages, folder, "package.json"), "utf8"),
        );
        return [pkg.name, pkg.version];
      },
    ),
  );
  for (const name of SDK_PACKAGES) {
    expect(sdkVersion(name)).toBe(versions.get(name));
    expect(sdkVersion(name)).toMatch(/^\d+\.\d+\.\d+$/);
  }
});

test("sdk update moves vendored tarballs to npm versions and removes them", async () => {
  await mkdir(join(dir, "vendor"));
  for (const file of [
    "portal-protocol-0.1.0-kit.abc.tgz",
    "axe-kit-0.1.0-kit.abc.tgz",
    "axe-protocol-0.1.0-kit.abc.tgz",
  ]) {
    await writeFile(join(dir, "vendor", file), "");
  }
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "agent",
      dependencies: {
        "@portal-protocol/core":
          "file:vendor/portal-protocol-0.1.0-kit.abc.tgz",
        "@5d-tech/agent-core": "file:vendor/axe-kit-0.1.0-kit.abc.tgz",
        "@axe-protocol/core": "file:vendor/axe-protocol-0.1.0-kit.abc.tgz",
        zod: "^4.0.0",
      },
    }),
  );

  const result = await updateAgentSdk(dir);
  expect(result.dependencies).toEqual({
    "@portal-protocol/core": sdkVersion("@portal-protocol/core"),
    "@axe-protocol/core": sdkVersion("@axe-protocol/core"),
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
  });
  expect(result.removed.sort()).toEqual([
    "axe-kit-0.1.0-kit.abc.tgz",
    "axe-protocol-0.1.0-kit.abc.tgz",
    "portal-protocol-0.1.0-kit.abc.tgz",
  ]);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  expect(pkg.dependencies).toEqual({
    "@portal-protocol/core": sdkVersion("@portal-protocol/core"),
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
    "@axe-protocol/core": sdkVersion("@axe-protocol/core"),
    zod: "^4.0.0",
  });
  // The folder held only SDK tarballs, so it goes too.
  expect(await readdir(dir)).toEqual(["package.json"]);
});

test("sdk update keeps the agent's own files in vendor/", async () => {
  await mkdir(join(dir, "vendor"));
  await writeFile(join(dir, "vendor", "axe-kit-0.1.0.tgz"), "");
  await writeFile(join(dir, "vendor", "notes.txt"), "mine");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      devDependencies: { "@5d-tech/agent-core": "workspace:*" },
    }),
  );
  await updateAgentSdk(dir);
  expect(await readdir(join(dir, "vendor"))).toEqual(["notes.txt"]);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  expect(pkg.devDependencies).toEqual({
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
  });
});

test("sdk update refuses an agent that names no SDK package", async () => {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ dependencies: { zod: "^4.0.0" } }),
  );
  await expect(updateAgentSdk(dir)).rejects.toThrow(/names no SDK package/);
});

test("sdk update renames the SDK's earlier package names", async () => {
  await mkdir(join(dir, "vendor"));
  await writeFile(join(dir, "vendor", "portal-protocol-0.1.0-kit.abc.tgz"), "");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      dependencies: {
        "axe-kit": "file:vendor/axe-kit-0.1.0-kit.abc.tgz",
        "portal-protocol": "file:vendor/portal-protocol-0.1.0-kit.abc.tgz",
        zod: "^4.0.0",
      },
    }),
  );
  const result = await updateAgentSdk(dir);
  expect(result.renamed).toEqual([
    ["axe-kit", "@5d-tech/agent-core"],
    ["portal-protocol", "@portal-protocol/core"],
  ]);
  expect(result.removed).toEqual(["portal-protocol-0.1.0-kit.abc.tgz"]);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  expect(pkg.dependencies).toEqual({
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
    "@portal-protocol/core": sdkVersion("@portal-protocol/core"),
    zod: "^4.0.0",
  });
});
