// Unit tests for the grant approval answers in `aex run`: allow for this
// chat, or deny. A grant never outlasts the chat.

import { describe, expect, test } from "bun:test";
import {
  grantChoiceHint,
  grantCommandChoices,
  grantDecisionFor,
  grantLabel,
} from "./approvalGrants";

const WEB = {
  capability: "web:search",
  allowedDurations: ["session" as const],
};

describe("grantDecisionFor", () => {
  test("allow is this chat", () => {
    expect(grantDecisionFor(WEB, "allow")).toEqual({
      duration: "session",
      connectorId: undefined,
    });
  });

  test("allow is this chat even when an older host also lists lasting durations", () => {
    const older = {
      capability: "web:search",
      allowedDurations: [
        "once" as const,
        "session" as const,
        "for" as const,
        "always" as const,
      ],
    };
    expect(grantDecisionFor(older, "allow")).toEqual({
      duration: "session",
      connectorId: undefined,
    });
  });

  test("a host that does not offer this chat makes allow unavailable", () => {
    const onceOnly = {
      capability: "web:search",
      allowedDurations: ["once" as const],
    };
    expect(grantDecisionFor(onceOnly, "allow")).toHaveProperty("unavailable");
  });

  test("a connector request attaches the first candidate for this chat", () => {
    const request = {
      capability: "connectorRequirement:linear",
      allowedDurations: ["session" as const],
      connectorRequest: {
        key: "linear",
        url: "https://mcp.linear.app/mcp",
        candidates: [{ connectorId: "c-1", name: "Linear" }],
      },
    };
    expect(grantDecisionFor(request, "allow")).toEqual({
      duration: "session",
      connectorId: "c-1",
    });
  });

  test("a connector request with no candidate cannot be approved yet", () => {
    const request = {
      capability: "connectorRequirement:linear",
      allowedDurations: ["session" as const],
      connectorRequest: {
        key: "linear",
        url: "https://mcp.linear.app/mcp",
        candidates: [],
      },
    };
    expect(grantDecisionFor(request, "allow")).toHaveProperty("unavailable");
  });
});

describe("labels and hints", () => {
  test("a known capability reads in plain words", () => {
    expect(grantLabel(WEB)).toBe("search the web");
    expect(
      grantLabel({ capability: "schedule:resume", allowedDurations: [] }),
    ).toBe("set reminders that start this chat again");
  });

  test("the hint offers allow for this chat, or deny", () => {
    expect(grantChoiceHint(WEB)).toBe("y = allow for this chat / N = deny");
  });

  test("the chat commands are /approve (this chat) and /deny", () => {
    expect(grantCommandChoices(WEB)).toEqual(["/approve (this chat)", "/deny"]);
  });
});
