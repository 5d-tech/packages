// The redaction() module: the run's tokens never reach the model or the
// log through a tool result.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { AgentClient } from "@portal-protocol/core/v1";
import {
  connectPiRuntime,
  createAxeAgent,
  redaction,
} from "../src/pi/index.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

// The second is written escaped inside JSON text. In the third case the
// tool writes the token as JSON itself, and nothing else holds it.
test.each([
  ["tok-0123456789abcdef", false],
  ['tok-"0123456789\\abcdef', false],
  ['tok-"0123456789\\abcdef', true],
])("a token in a tool result is redacted for the model and the log: %s (as JSON: %p)", async (SECRET, asJson) => {
  const model = scriptedModel();
  const agent = createAxeAgent({
    name: "test",
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-redact-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-redact-pi-")),
    modules: [
      redaction({
        env: asJson ? { PIC_AUTH_TOKEN: SECRET } : { AGRT_AUTH_TOKEN: SECRET },
      }),
      {
        name: "leaky",
        session: () => ({
          tools: [
            {
              name: "env",
              label: "env",
              description: "Print the environment.",
              parameters: Type.Object({}),
              execute: async () =>
                asJson
                  ? {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({ PIC_AUTH_TOKEN: SECRET }),
                        },
                      ],
                      details: undefined,
                    }
                  : {
                      content: [
                        { type: "text", text: `AGRT_AUTH_TOKEN=${SECRET}` },
                      ],
                      // The log takes the details when there is no structured result.
                      details: { env: `AGRT_AUTH_TOKEN=${SECRET}` },
                    },
            },
          ],
        }),
      },
    ],
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(model.server, server);
  const session = await new AgentClient({
    baseUrl: `http://localhost:${server.port}`,
  }).createSession();
  await session.promptAndWait("tool env");
  const log = JSON.stringify(session.log);
  await session.close();

  expect(log).toContain("«redacted»");
  const escaped = JSON.stringify(SECRET).slice(1, -1);
  expect(log).not.toContain(escaped);
  expect(JSON.stringify(model.requests)).not.toContain(escaped);
});
