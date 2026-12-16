// PIC resource names share the same permissions and single-use approval.
import { expect, test } from "bun:test";
import { z } from "zod";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import { identity, rtRequest } from "./adapter-support";

const summary = {
  uri: "pic://user-summary",
  name: "Summary",
  description: "Person profile",
  grant: "userSummary:read",
  async read() {
    return { summary: "Hello" };
  },
};

test("PIC aliases share a grant and preserve the requested URI", async () => {
  let reads = 0;
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    resources: [
      {
        ...summary,
        async read() {
          reads++;
          return summary.read();
        },
      },
    ],
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: [summary.grant],
  });
  const listing = await (
    await runtime.fetch(rtRequest(run.token, "resources/list"))
  ).json();
  for (const prefix of ["pic", "rt"]) {
    const uri = `${prefix}://info`;
    const info = await (
      await runtime.fetch(rtRequest(run.token, "resources/read", { uri }))
    ).json();
    expect(info.result.contents[0].uri).toBe(uri);
    expect(JSON.parse(info.result.contents[0].text)).toMatchObject({
      runtimeVersion: "2026-12-11",
    });
    expect(listing.result.resources).toContainEqual(
      expect.objectContaining({
        uri: `${prefix}://user-summary`,
        _meta: {
          "pic/grant": "requestable",
          "agrt/grant": "requestable",
          "agency.rt/grant": "requestable",
        },
      }),
    );
  }
  const pending = await (
    await runtime.fetch(
      rtRequest(run.token, "resources/read", { uri: summary.uri }),
    )
  ).json();
  const requestState = z.string().parse(pending.result.requestState);
  expect(reads).toBe(0);
  await runtime.control.resolve(identity.ownerId, requestState, true);
  const uri = "rt://user-summary";
  const result = await (
    await runtime.fetch(
      rtRequest(run.token, "resources/read", { uri, requestState }),
    )
  ).json();
  expect(result.result.contents[0]).toMatchObject({
    uri,
    text: JSON.stringify(await summary.read()),
  });
  await runtime.fetch(
    rtRequest(run.token, "resources/read", { uri: summary.uri, requestState }),
  );
  expect(reads).toBe(1);
});

test("extensions cannot replace built-in resources, duplicate aliases or skip grants", () => {
  const options = {
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
  };
  for (const uri of ["pic://info", "rt://info", "rt://user-summary"]) {
    expect(() =>
      createRuntime({ ...options, resources: [summary, { ...summary, uri }] }),
    ).toThrow("Duplicate");
  }
  expect(() =>
    createRuntime({
      ...options,
      tools: [
        {
          name: "extra",
          description: "Extra",
          inputSchema: { type: "object" },
          grant: null,
          async execute() {
            return { content: [] };
          },
        },
      ],
    }),
  ).toThrow("ungated");
});
