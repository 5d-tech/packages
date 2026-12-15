// Checks declared egress: which origins a `setScene` may declare, that the
// wire reader keeps a valid `csp` and refuses the event for a bad one, and
// the response policy a host builds from it.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SCENE_DOCUMENT_CSP } from "./scene-bridge.ts";
import {
  parseSceneCsp,
  SCENE_CSP_DOMAIN_MAX_BYTES,
  SCENE_CSP_MAX_DOMAINS,
  sceneCspOrigins,
  sceneDocumentCsp,
  validSceneCspOrigin,
  withoutHostOrigins,
} from "./scene-csp.ts";
import type { JsonObject, JsonValue } from "./types.ts";
import { parseAgentEvent } from "./wire.ts";

test("https origins, a one-level wildcard, and a port are valid", () => {
  for (const origin of [
    "https://api.example.com",
    "https://*.example.com",
    "https://cdn.example.co.uk:8443",
    "https://xn--80ak6aa92e.com",
  ])
    expect(validSceneCspOrigin(origin)).toBe(true);
});

test("anything that is not a plain https origin of a public name is refused", () => {
  for (const origin of [
    "http://api.example.com",
    "https://api.example.com/",
    "https://api.example.com/path",
    "https://api.example.com?q=1",
    "https://user@api.example.com",
    "https://API.example.com",
    "https://*.com",
    "https://*.*.example.com",
    "https://api.*.example.com",
    "https://example",
    "https://127.0.0.1",
    "https://[::1]",
    "https://printer.local",
    "https://app.localhost",
    "https://db.internal",
    "https://1.168.192.in-addr.arpa",
    "https://api.example.com:0",
    "https://api.example.com:70000",
    "*",
    "'self'",
    "https://api.example.com 'unsafe-eval'",
    "https://api.example.com;script-src *",
    "https://-api.example.com",
    // Valid labels, but longer than SCENE_CSP_DOMAIN_MAX_BYTES in total.
    `https://${`${"a".repeat(60)}.`.repeat(5)}com`,
    42,
  ])
    expect(validSceneCspOrigin(origin)).toBe(false);
});

test("a csp keeps its two known lists and drops other keys", () => {
  expect(
    parseSceneCsp({
      connectDomains: ["https://api.example.com"],
      resourceDomains: [],
      frameDomains: ["https://frames.example.com"],
    }),
  ).toEqual({
    connectDomains: ["https://api.example.com"],
    resourceDomains: [],
  });
  expect(parseSceneCsp({})).toEqual({});
});

test("a malformed csp is refused as a whole", () => {
  const many = Array.from(
    { length: SCENE_CSP_MAX_DOMAINS + 1 },
    (_, index) => `https://host${index}.example.com`,
  );
  const malformed: JsonValue[] = [
    null,
    [],
    "https://api.example.com",
    { connectDomains: "https://api.example.com" },
    { connectDomains: ["http://api.example.com"] },
    { resourceDomains: many },
  ];
  for (const csp of malformed) expect(parseSceneCsp(csp)).toBeUndefined();
});

/** A durable `setScene` event with `csp` set to `value`. */
function setScene(csp: JsonValue): JsonObject {
  return {
    sessionId: "s1",
    sequence: 3,
    createdAt: "2026-10-08T00:00:00.000Z",
    sender: { kind: "agent" },
    payload: { type: "setScene", sceneId: "sc1", html: "<p>x</p>", csp },
  };
}

test("the wire reader keeps a valid csp and refuses the event for a bad one", () => {
  const csp = { connectDomains: ["https://api.example.com"] };
  expect(parseAgentEvent(setScene(csp))?.payload).toEqual({
    type: "setScene",
    sceneId: "sc1",
    html: "<p>x</p>",
    csp,
  });
  expect(
    parseAgentEvent(setScene({ connectDomains: ["https://localhost"] })),
  ).toBeUndefined();
});

test("without csp the policy is the fixed scene policy", () => {
  expect(sceneDocumentCsp()).toBe(SCENE_DOCUMENT_CSP);
  expect(sceneDocumentCsp({})).toBe(SCENE_DOCUMENT_CSP);
});

test("declared origins are added to their directives and nowhere else", () => {
  const policy = sceneDocumentCsp({
    connectDomains: ["https://api.example.com"],
    resourceDomains: ["https://cdn.example.com"],
  });
  const directives = new Map(
    policy.split("; ").map((directive) => {
      const [name = "", ...sources] = directive.split(" ");
      return [name, sources];
    }),
  );
  expect(directives.get("connect-src")).toEqual([
    "'self'",
    "https://api.example.com",
  ]);
  for (const name of [
    "script-src",
    "style-src",
    "img-src",
    "font-src",
    "media-src",
  ])
    expect(directives.get(name)).toContain("https://cdn.example.com");
  for (const name of ["frame-src", "object-src", "form-action", "base-uri"])
    expect(directives.get(name)).toEqual(["'none'"]);
  expect(directives.get("worker-src")).toEqual(["blob:"]);
  expect(directives.get("connect-src")).not.toContain(
    "https://cdn.example.com",
  );
  expect(directives.get("script-src")).not.toContain("https://api.example.com");
});

test("the approval list names each origin once, sorted", () => {
  expect(
    sceneCspOrigins({
      connectDomains: ["https://b.example.com", "https://a.example.com"],
      resourceDomains: ["https://a.example.com"],
    }),
  ).toEqual(["https://a.example.com", "https://b.example.com"]);
  expect(sceneCspOrigins(undefined)).toEqual([]);
});

test("the spec states the egress bounds exactly as the SDK defines them", () => {
  const spec = readFileSync(
    new URL(
      "../../../../vendor/protocols/portal/specs/Portal.md",
      import.meta.url,
    ),
    "utf8",
  );
  expect(SCENE_CSP_MAX_DOMAINS).toBe(16);
  expect(SCENE_CSP_DOMAIN_MAX_BYTES).toBe(300);
  expect(spec).toContain("at most 16 origins\n(`SCENE_CSP_MAX_DOMAINS`)");
  expect(spec).toContain("at most 300 bytes\n(`SCENE_CSP_DOMAIN_MAX_BYTES`)");
});

test("withoutHostOrigins drops the host's own origins and wildcards over them", () => {
  const hostOrigins = [
    "https://app.example.dev",
    "https://scene.up.railway.app",
  ];
  expect(
    withoutHostOrigins(
      {
        connectDomains: [
          "https://app.example.dev",
          "https://*.example.dev",
          "https://api.example.com",
        ],
        resourceDomains: [
          "https://*.up.railway.app",
          "https://scene.up.railway.app",
          "https://cdn.example.com",
        ],
      },
      hostOrigins,
    ),
  ).toEqual({
    connectDomains: ["https://api.example.com"],
    resourceDomains: ["https://cdn.example.com"],
  });
});

test("withoutHostOrigins keeps what only looks like a host origin", () => {
  const csp = {
    connectDomains: [
      // Another port of the same name is another origin.
      "https://app.example.dev:8443",
      // A wildcard covers subdomains, never the name itself.
      "https://*.app.example.dev",
      // A longer name that ends with the host's name is another site.
      "https://notapp.example.dev",
    ],
  };
  expect(withoutHostOrigins(csp, ["https://app.example.dev"])).toEqual(csp);
});

test("withoutHostOrigins matches a default port written out, and ignores non-https host origins", () => {
  expect(
    withoutHostOrigins({ connectDomains: ["https://app.example.dev:443"] }, [
      "https://app.example.dev",
    ]),
  ).toEqual({ connectDomains: [] });
  expect(
    withoutHostOrigins({ connectDomains: ["https://app.example.dev"] }, [
      "http://app.example.dev",
      "not a url",
    ]),
  ).toEqual({ connectDomains: ["https://app.example.dev"] });
});

test("withoutHostOrigins keeps an absent csp and absent lists absent", () => {
  expect(
    withoutHostOrigins(undefined, ["https://app.example.dev"]),
  ).toBeUndefined();
  expect(withoutHostOrigins({}, ["https://app.example.dev"])).toEqual({});
});
