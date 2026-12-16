// Regression coverage for file mentions and terminal tool output.
import { expect, test } from "bun:test";
import {
  applyTool,
  plainLabel,
  toolSummary,
  transcriptText,
} from "../src/cli/chatActivity";
import {
  completeChoice,
  completionToken,
  fileChoices,
} from "../src/cli/chatCompletion";
import { lineOf } from "../src/cli/chatInput";

test("terminal labels stay on one line and the transcript preserves only text layout controls", () => {
  expect(plainLabel("left\nright\u202e")).toBe("left right ");
  expect(transcriptText("first\r\n\tsecond\b")).toBe("first\n\tsecond ");
});

test("file selection preserves surrounding text, Unicode caret, and a typed range", () => {
  const prefix = lineOf("👩‍💻 read @app:L8-L12");
  const draft = { ...prefix, value: prefix.value + " please" };
  const token = completionToken(draft);
  if (!token) throw new Error("missing mention");
  const [choice] = fileChoices(
    [{ path: "src/My App.ts", source: "workspace" }],
    token,
  );
  if (!choice) throw new Error("missing candidate");
  const selected = completeChoice(draft, token, choice);
  expect(selected.value).toBe('👩‍💻 read @"src/My App.ts":8-12 please');
  expect(selected.cursor).toBe(lineOf(selected.value.slice(0, -7)).cursor);
  expect(
    fileChoices([{ path: "uploads/app.ts", source: "session" }], token)[0]
      ?.value,
  ).toBe("files:uploads/app.ts (lines 8-12)");
  expect(completionToken(lineOf("mail@example.org"))).toBeUndefined();
});

test("a blocked shell tool keeps its command, exit code and stderr through unblock", () => {
  const call = { toolName: "bash", toolCallId: "c", turnId: "t" };
  const first = applyTool(
    undefined,
    {
      ...call,
      type: "toolCall",
      status: "inProgress",
      input: { command: "bun test" },
    },
    1,
    1000,
  );
  const blocked = applyTool(
    first,
    { ...call, type: "blocked", kind: "approval", blockId: "b" },
    1,
    3000,
  );
  if (!first) throw new Error("missing tool");
  expect(toolSummary(first, first.start, first.name)).toBe("Running bash");
  const failed = applyTool(
    blocked,
    {
      ...call,
      type: "unblocked",
      kind: "approval",
      blockId: "b",
      outcome: "failed",
      result: { output: { stderr: "test failed", exitCode: 1 } },
    },
    1,
    5000,
  );
  if (!failed) throw new Error("missing tool");
  expect(toolSummary(failed)).toBe("Failed bun test · 4s · exit 1");
  expect(failed.output).toBe("test failed");
  expect(failed.input).toContain("bun test");
  const resumed = applyTool(
    failed,
    { ...call, type: "toolCall", status: "inProgress" },
    1,
    6000,
  );
  expect(resumed?.end).toBeUndefined();
  expect(resumed?.status).toBe("inProgress");
});

test("completing before a quoted path replaces its range and preserves the next word", () => {
  const draft = { ...lineOf("read @"), value: 'read @"My app.ts":4-8 please' };
  const token = completionToken(draft);
  if (!token) throw new Error("missing file token");
  expect(
    completeChoice(draft, token, { value: "@src/app.ts:4-8", detail: "" })
      .value,
  ).toBe("read @src/app.ts:4-8 please");
});
