import { describe, expect, test } from "bun:test";
import {
  entrypointFiles,
  missingEntrypointFiles,
  missingEntrypointMessage,
} from "../src/cli/entrypointFiles";

describe("entrypointFiles", () => {
  test("finds the script a runtime runs", () => {
    expect(entrypointFiles("bun dist/agent.js")).toEqual(["dist/agent.js"]);
    expect(entrypointFiles("node ./server.mjs --port 8080")).toEqual([
      "server.mjs",
    ]);
    expect(entrypointFiles("python3 -u app/main.py")).toEqual(["app/main.py"]);
  });

  test("finds a command given as a relative path", () => {
    expect(entrypointFiles("./run-fixture-agent.sh")).toEqual([
      "run-fixture-agent.sh",
    ]);
    expect(entrypointFiles("bin/serve --verbose")).toEqual(["bin/serve"]);
  });

  test("reads each command of a list", () => {
    expect(entrypointFiles("cd app && bun src/index.ts; ./bin/after")).toEqual([
      "src/index.ts",
      "bin/after",
    ]);
    expect(entrypointFiles('sh -c "bun dist/agent.js"')).toEqual([
      "dist/agent.js",
    ]);
  });

  test("skips words that are not plain bundle paths", () => {
    expect(
      entrypointFiles(
        "/usr/bin/env PORT=1 bun $HOME/x.js ~/y.js ../z.js dist/*.js https://a.b/c.js",
      ),
    ).toEqual([]);
    expect(entrypointFiles("bun run start")).toEqual([]);
    expect(entrypointFiles("uvx some-tool")).toEqual([]);
  });
});

describe("missingEntrypointFiles", () => {
  const manifest = { entrypoint: "bun dist/agent.js" };

  test("names the script when the bundle lacks it", () => {
    expect(missingEntrypointFiles(manifest, ["agent.json"])).toEqual([
      "dist/agent.js",
    ]);
  });

  test("is empty when the bundle holds it", () => {
    expect(
      missingEntrypointFiles(manifest, ["agent.json", "dist/agent.js"]),
    ).toEqual([]);
  });

  test("is empty when setup may build it in the guest", () => {
    expect(
      missingEntrypointFiles({ ...manifest, setup: "bun run build" }, []),
    ).toEqual([]);
  });

  test("the message names the file and the fix", () => {
    const message = missingEntrypointMessage(manifest.entrypoint, [
      "dist/agent.js",
    ]);
    expect(message).toContain("dist/agent.js");
    expect(message).toContain("bun run build");
  });
});
